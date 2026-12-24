import * as Comlink from "comlink"
import {
	AssistantAbortError,
	type AssistantGenerateRequest,
	type AssistantGenerateResult,
	type AssistantModel,
	type AssistantPromptProgress,
	type AssistantSignal,
	EXTRACTION_CPU_MAX_CHUNKS,
	EXTRACTION_MAX_CHUNKS,
	QUARANTINE_CONTEXT_TOKENS,
	ROUTER_CONTEXT_TOKENS,
	ROUTER_SYSTEM_PROMPT
} from "@filen/shared/assistant"
import type { AssistantModelInfo, AssistantModelState } from "@/features/assistant/types"
import { DEFAULT_MODEL_BASE_URL, manifestBytes, parseManifest, type AssistantModelManifest } from "@/features/assistant/runtime/manifest"
import { QWEN35_4B } from "@/features/assistant/runtime/models"
import { probeDevice, recommendRuntime, type AssistantBackend, type RuntimeRecommendation } from "@/features/assistant/runtime/deviceCheck"
import { MODEL_LOCK } from "@/features/assistant/runtime/modelStore"
import {
	deleteModelDirectory,
	deleteModels,
	fallBackToWorker,
	inspectModel,
	nativeEngineActive,
	otherModels,
	selectEngine,
	spawnEngine,
	type EngineHandle
} from "@/features/assistant/runtime/engineHost"
import { NATIVE_UNAVAILABLE } from "@/features/assistant/runtime/nativeEngine"
import { autoStartIntent, readDownloadIntent, writeDownloadIntent } from "@/features/assistant/runtime/downloadIntent"
import type { ModelDownloadProgress } from "@/features/assistant/runtime/download"
import { ENGINE_CRASHED, type GenerationUpdate } from "@/features/assistant/runtime/engineMessages"
import { buildDeployment, recoverIfNewerBuild, showUpdateReadyToast, updateToNewerBuild, type BuildDeployment } from "@/lib/appUpdate"
import { accountQueryRead } from "@/queries/account"
import { log } from "@/lib/log"
import { settleGuard } from "@/lib/workers/settleGuard"

// The page side of the on-device model: decides the model state, owns the worker (spawned only to
// download or to run the model, terminated otherwise, so an idle app holds none of its memory), and holds
// a Web Lock while it does either, so only one tab ever downloads or loads the model. The model loads only
// on an explicit request (a sent message or the Load action), never because the panel shows.

export const ASSISTANT_CONTEXT_TOKENS = 8192

// The engine's cache holds the router's and the content extraction's prompts beside the main loop's, so it
// is sized to all three: one that overflows clears idle slots and loses what they cached (~32 KiB a token).
export const ENGINE_CONTEXT_TOKENS = ASSISTANT_CONTEXT_TOKENS + ROUTER_CONTEXT_TOKENS + QUARANTINE_CONTEXT_TOKENS

const LOCK = MODEL_LOCK

// Unused this long, the model leaves memory, panel open or not. It holds ~4 GB of RAM/VRAM while a reload
// costs ~4-6 s: 10 min keeps it through a working session's follow-ups, where 5 min would reload between
// ordinary pauses and 50 min would hold a quarter of a 16 GB machine for most of an hour after one question.
export const IDLE_UNLOAD_MS = 10 * 60_000

// Long enough for the engine to exit cleanly; terminating the worker frees everything either way.
const EXIT_GRACE_MS = 1000

// After Stop, how long a generation may take to wind down before its engine counts as stuck and the worker
// is replaced: a stop lands only between prompt batches, which take seconds on either backend (~4 s for 512
// tokens on an M1 Max's GPU), and replacing a worker that would have settled costs a full reload. At least
// this long, and at least STOP_BATCH_FACTOR times the slowest batch this engine took, so a slower GPU waits
// for its own batches.
const STOP_WATCHDOG_MS: Readonly<Record<AssistantBackend, number>> = { webgpu: 10_000, cpu: 60_000 }
const STOP_BATCH_FACTOR = 3
// A gap a sleeping machine or a throttled tab put between two updates is no batch time.
const STOP_WATCHDOG_MAX_MS = 180_000

type Settled = AssistantModelState["kind"]

// The page's worker, or the desktop app's native engine (engineHost.ts).
type WorkerHandle = EngineHandle

const WORKER_CLOSED = "WorkerClosedError"

function workerClosedError(): Error {
	const error = new Error("The assistant worker stopped")

	error.name = WORKER_CLOSED

	return error
}

// A call to the worker, rejected once the worker is gone: Comlink drops a call's listener when its proxy is
// released, and a worker that failed to start never answers at all.
function untilClosed<T>(handle: WorkerHandle, call: Promise<T>): Promise<T> {
	const { signal } = handle.closed

	if (signal.aborted) {
		return Promise.reject(workerClosedError())
	}

	return new Promise((resolve, reject) => {
		const onClosed = () => {
			reject(workerClosedError())
		}

		signal.addEventListener("abort", onClosed, { once: true })
		void call.then(resolve, reject).finally(() => {
			signal.removeEventListener("abort", onClosed)
		})
	})
}

// Read through a call: TypeScript would keep `aborted` narrowed across the awaits in between.
function isAborted(signal: AssistantSignal): boolean {
	return signal.aborted
}

function errorName(e: unknown): string {
	return e instanceof Error ? e.name : ""
}

function delay(ms: number): Promise<void> {
	return new Promise(resolve => {
		setTimeout(resolve, ms)
	})
}

// Everything the worker held goes with it: the engine's own worker and its thread pool are nested workers,
// so their wasm memory and the WebGPU device are released too (the desktop app's native engine: its process).
function stopWorker(handle: WorkerHandle): void {
	handle.stop()
}

// The signed-in account the download's opt-in belongs to. The shell reads the account anyway, so this
// shares its cached or in-flight read; offline with nothing held it is null at once.
async function signedInAccount(): Promise<string | null> {
	const account = await accountQueryRead()

	return account === undefined ? null : String(account.id)
}

// A dev build without a configured host serves the GGUF named by FILEN_ASSISTANT_DEV_GGUF (vite/assistant-model.ts).
async function resolveModel(): Promise<{ manifest: AssistantModelManifest; baseUrl: string }> {
	const configured = import.meta.env.VITE_ASSISTANT_MODEL_BASE_URL

	if (import.meta.env.DEV && (configured === undefined || configured === "")) {
		try {
			const response = await fetch("/__assistant-model/manifest.json")

			// Without the plugin the dev server answers with the app's index.html.
			if (response.ok && (response.headers.get("Content-Type") ?? "").includes("application/json")) {
				return {
					manifest: parseManifest(await response.json()),
					baseUrl: new URL("/__assistant-model/", location.origin).href
				}
			}
		} catch (e) {
			log.warn("assistant", "dev model manifest unavailable", e)
		}
	}

	return { manifest: QWEN35_4B, baseUrl: configured === undefined || configured === "" ? DEFAULT_MODEL_BASE_URL : configured }
}

// Also the AssistantModel the loop drives: generate() runs in the worker while the state is "ready".
export class AssistantRuntime implements AssistantModel {
	readonly contextTokens = ASSISTANT_CONTEXT_TOKENS

	private state: AssistantModelState
	private readonly listeners = new Set<(state: AssistantModelState) => void>()
	private manifest: AssistantModelManifest = QWEN35_4B
	private baseUrl = DEFAULT_MODEL_BASE_URL
	private recommendation: RuntimeRecommendation | null = null
	private ready: Promise<void> | null = null
	// The startup check itself failed (not its verdict): Retry runs it again.
	private checkFailed = false
	private handle: WorkerHandle | null = null
	private releaseLock: (() => void) | null = null
	private watchingLock = false
	private tokenList: readonly string[] = []
	// What the loaded model runs on.
	private backend: AssistantBackend = "webgpu"
	private idleTimer: ReturnType<typeof setTimeout> | undefined
	// Wall-clock time of the last activity: it keeps counting while the machine sleeps, so the first check
	// after waking unloads a model that sat unused across the sleep.
	private lastActivity = 0
	private watchingVisibility = false
	private panelOpen = false
	private busy = 0
	private downloading: Promise<void> | null = null
	private loading: Promise<void> | null = null
	private unloading: Promise<void> | null = null
	private redownload = false
	// Whether an interrupted download continues is decided once, at this page's start.
	private resumeDecided = false
	private nextGeneration = 1
	// WebGPU failed to load the model on this page while the CPU path loaded it: later loads go straight there.
	private gpuFailed = false
	// The longest the loaded engine took for one prompt batch, for the Stop watchdog: its pace at the load's
	// priming, then the longest gap between two prompt-reading updates (one per batch).
	private slowestBatchMs = 0
	// Signed out: nothing starts again on this page.
	private shutDown = false

	// Nothing is known until the startup check ran: the panel shows neither the opt-in nor the conversation.
	constructor() {
		this.state = { kind: "checking", model: this.info() }
	}

	get specialTokens(): readonly string[] {
		return this.tokenList
	}

	get model(): AssistantModel {
		return this
	}

	// Each chunk of a long document's extraction is a full prompt read: the CPU path reads fewer.
	get extractionChunkCap(): number {
		return this.backend === "cpu" ? EXTRACTION_CPU_MAX_CHUNKS : EXTRACTION_MAX_CHUNKS
	}

	getState(): AssistantModelState {
		return this.state
	}

	subscribe(listener: (state: AssistantModelState) => void): () => void {
		this.listeners.add(listener)

		return () => {
			this.listeners.delete(listener)
		}
	}

	private info(): AssistantModelInfo {
		return { id: this.manifest.id, name: this.manifest.label, sizeBytes: manifestBytes(this.manifest) }
	}

	private setState(state: AssistantModelState): void {
		this.state = state

		for (const listener of this.listeners) {
			listener(state)
		}
	}

	private settle(kind: Exclude<Settled, "unavailable" | "error" | "downloading" | "loading" | "downloaded">): void {
		this.setState({ kind, model: this.info() })
	}

	// Not on disk, or only part of it: what a stopped or failed download left, which Remove can still free, as
	// it can an earlier model version's files (`staleBytes`).
	private settleNotDownloaded(presentBytes = 0, staleBytes = 0): void {
		this.setState({
			kind: "not-downloaded",
			model: this.info(),
			...(presentBytes > 0 ? { partialBytes: presentBytes } : {}),
			...(staleBytes > 0 ? { staleBytes } : {})
		})
	}

	private async presentBytes(): Promise<number> {
		return (await inspectModel(this.manifest).catch(() => null))?.presentBytes ?? 0
	}

	private settleDownloaded(idleUnloaded = false): void {
		this.setState({ kind: "downloaded", model: this.info(), idleUnloaded })
	}

	// The cheap startup check: device probe, OPFS sizes and the verified record; no shard content is read.
	init(): Promise<void> {
		this.ready ??= this.refresh().catch((e: unknown) => {
			log.error("assistant", "model check failed", e)
			this.checkFailed = true
			this.setState({ kind: "error", error: "load-failed", model: this.info() })
		})

		return this.ready
	}

	private async refresh(): Promise<void> {
		this.checkFailed = false

		await selectEngine()

		const resolved = await resolveModel()

		this.manifest = resolved.manifest
		this.baseUrl = resolved.baseUrl
		// At startup only whether the model can run at all, which threads alone decide on every engine this
		// app runs in (it is cross-origin isolated); the GPU is asked only when there are none, or at load.
		// Only a verdict a GPU could change asks for an adapter; a mobile or low-memory device is refused either way.
		if (this.recommendation === null) {
			const withoutGpu = recommendRuntime(await probeDevice({ gpu: false }))

			this.recommendation =
				withoutGpu.supported || !withoutGpu.gpuCouldHelp ? withoutGpu : recommendRuntime(await probeDevice({ gpu: true }))
		}

		if (!this.recommendation.supported) {
			this.setState({ kind: "unavailable", reason: this.recommendation.reason, model: this.info() })

			return
		}

		if (this.releaseLock === null && (await this.lockHeldElsewhere())) {
			this.inUseElsewhere()

			return
		}

		const inspection = await inspectModel(this.manifest)

		if (inspection.complete) {
			// Cut off after its last byte (pruning older versions): there is nothing left to continue.
			if (readDownloadIntent()?.modelId === this.manifest.id) {
				writeDownloadIntent(null)
			}

			await this.pruneEarlierVersions()
			this.settleDownloaded()
		} else if (inspection.presentBytes > 0) {
			this.settleNotDownloaded(inspection.presentBytes)
		} else {
			this.settleNotDownloaded(0, await this.checkOutdated())
		}
	}

	// None of this build's model is on disk but another model is: either this build was replaced, and a newer
	// build in another tab downloaded its own model, so this tab updates; or this build is the deployed one
	// and the other is an earlier version, whose bytes Remove can free. Returns those bytes.
	private async checkOutdated(): Promise<number> {
		const other = await this.otherModel()

		if (other.deployment === "replaced") {
			updateToNewerBuild()
		}

		return other.stale ? other.bytes : 0
	}

	// With this build's model complete, another model left beside it (its download started while the server
	// could not be asked) is freed once the server says this build is deployed. Never while a tab runs it.
	private async pruneEarlierVersions(): Promise<void> {
		const owned = this.releaseLock !== null

		if (!(await this.otherModel()).stale || !(owned || (await this.tryLock()))) {
			return
		}

		try {
			await this.pruneOtherModels()
		} finally {
			if (!owned) {
				this.unlock()
			}
		}
	}

	// The models on disk other than this build's. They are an earlier version (`stale`), which this build may
	// free, only while the server deploys this build: from a replaced one they may be the newer build's, which
	// another tab runs. The server is asked only when there are any, or when `always` (a download from nothing,
	// which a replaced build must not start).
	private async otherModel(always = false): Promise<{ present: boolean; bytes: number; stale: boolean; deployment: BuildDeployment }> {
		const other = await otherModels(this.manifest.id).catch(() => ({ present: false, bytes: 0 }))

		if (!other.present && !always) {
			return { present: false, bytes: 0, stale: false, deployment: "unknown" }
		}

		const deployment = await buildDeployment()

		return { present: other.present, bytes: other.bytes, stale: other.present && deployment === "deployed", deployment }
	}

	private async lockHeldElsewhere(): Promise<boolean> {
		const { held = [] } = await navigator.locks.query()

		return held.some(lock => lock.name === LOCK)
	}

	private tryLock(): Promise<boolean> {
		if (this.releaseLock !== null) {
			return Promise.resolve(true)
		}

		return new Promise((resolve, reject) => {
			navigator.locks
				.request(LOCK, { ifAvailable: true }, lock => {
					if (lock === null) {
						resolve(false)

						return
					}

					resolve(true)

					return new Promise<void>(release => {
						this.releaseLock = release
					})
				})
				.catch(reject)
		})
	}

	private unlock(): void {
		this.releaseLock?.()
		this.releaseLock = null
	}

	// A sign-out that came while a download or load awaited: it lets go of a lock taken after shutdown let go,
	// and leaves the state alone, as the page is being torn down.
	private abandonedAtSignOut(): boolean {
		if (!this.shutDown) {
			return false
		}

		this.unlock()

		return true
	}

	// Another tab downloads or runs the model. Waits in the lock's queue and re-checks once that tab lets go.
	private inUseElsewhere(): void {
		this.setState({ kind: "unavailable", reason: "in-use-elsewhere", model: this.info() })

		if (this.watchingLock) {
			return
		}

		this.watchingLock = true
		void navigator.locks
			.request(LOCK, () => undefined)
			.then(() => {
				this.watchingLock = false

				if (this.shutDown) {
					return
				}

				this.ready = null

				return this.init()
			})
	}

	private worker(): WorkerHandle {
		if (this.handle === null) {
			// A worker that failed to start (a deploy removed its old file, appUpdate.ts) or threw at the top level
			// answers nothing more: whatever it was doing fails now, rather than waiting forever with the lock held.
			const handle: WorkerHandle = spawnEngine(() => {
				if (!nativeEngineActive()) {
					recoverIfNewerBuild()
				}

				this.workerLost(handle)
			})

			this.handle = handle
		}

		return this.handle
	}

	// The worker died, crashed its engine or got stuck: a pending call rejects (its own catch settles the state);
	// a loaded model is gone, and the next request loads it again from disk.
	private workerLost(handle: WorkerHandle): void {
		if (this.handle !== handle) {
			return
		}

		this.stopWorker()

		if (this.state.kind === "ready") {
			this.tokenList = []
			clearTimeout(this.idleTimer)
			this.idleTimer = undefined
			this.unlock()
			this.settleDownloaded()
			this.syncVisibilityWatch()
		}
	}

	// Signing out: the worker and its memory go now, the lock with it, and nothing starts again on this page.
	shutdown(): void {
		this.shutDown = true
		writeDownloadIntent(null)
		this.stopWorker()
		this.unlock()
		clearTimeout(this.idleTimer)
		this.idleTimer = undefined
		this.tokenList = []
		this.watchVisibility(false)
	}

	private stopWorker(): void {
		const handle = this.handle

		this.handle = null

		if (handle !== null) {
			stopWorker(handle)
		}
	}

	// Opening the panel runs the cheap check early and counts as activity; it never loads the model.
	setPanelOpen(open: boolean): void {
		this.panelOpen = open
		this.syncVisibilityWatch()

		if (!open) {
			return
		}

		this.touch()

		// The first check asks the lock itself; a later opening only re-asks what another tab did since.
		if (this.ready === null) {
			void this.init()
		} else {
			void this.ready.then(() => this.checkElsewhere())
		}
	}

	// A model on disk reads as loadable only while no other tab runs it: the startup check saw the lock once,
	// and another tab may have loaded the model since. One that is not on disk may be another tab's download by now.
	private async checkElsewhere(): Promise<void> {
		if (this.state.kind === "not-downloaded") {
			await this.checkDownloadedElsewhere(this.state)

			return
		}

		if (!this.idleOnDisk()) {
			return
		}

		if ((await this.lockHeldElsewhere()) && this.idleOnDisk()) {
			this.inUseElsewhere()
		}
	}

	// The lock and the sizes on disk only, never the server. Whatever starts or settles here in between wins.
	private async checkDownloadedElsewhere(state: Extract<AssistantModelState, { kind: "not-downloaded" }>): Promise<void> {
		const current = () => this.state === state && this.idle() && !this.shutDown

		if (!current()) {
			return
		}

		const elsewhere = await this.lockHeldElsewhere()

		if (!current()) {
			return
		}

		if (elsewhere) {
			this.inUseElsewhere()

			return
		}

		// An unreadable disk says nothing new.
		const inspection = await inspectModel(this.manifest).catch(() => null)

		if (inspection === null || !current()) {
			return
		}

		if (inspection.complete) {
			this.settleDownloaded()
		} else if (inspection.presentBytes !== (state.partialBytes ?? 0)) {
			// As at the startup check, `staleBytes` is only reported while none of this build's model is on disk.
			this.settleNotDownloaded(inspection.presentBytes)
		}
	}

	private idleOnDisk(): boolean {
		return this.state.kind === "downloaded" && this.idle()
	}

	// No download, load, unload or removal runs here.
	private idle(): boolean {
		return this.releaseLock === null && this.loading === null && this.unloading === null && this.downloading === null
	}

	// The user is doing something with the assistant (typing). Called per keystroke, so it only moves the
	// deadline; the pending timer reads it when it fires.
	touch(): void {
		this.lastActivity = Date.now()
	}

	// Turns (including one waiting on a confirmation card) and confirmed actions keep the model; the idle
	// countdown starts once the last one ends. A release that follows no user activity (a card that expired
	// unanswered) leaves the deadline where the user last was, so the model unloads on time, and primes
	// nothing for a model about to go.
	hold(): (options?: { activity?: boolean }) => void {
		this.busy++
		clearTimeout(this.idleTimer)
		this.idleTimer = undefined

		let released = false

		return ({ activity = true } = {}) => {
			if (released) {
				return
			}

			released = true
			this.busy--

			if (activity) {
				this.touch()
			}

			// Between turns: the router's cached prompt is read again if a request found it gone.
			if (activity && this.busy === 0 && this.state.kind === "ready" && this.handle !== null) {
				this.reprime(this.handle)
			}

			this.armIdle()
		}
	}

	// An engine that crashed while priming is gone: the model reads as unloaded at once and the lock goes,
	// instead of a "ready" whose next message fails.
	private reprime(handle: WorkerHandle): void {
		void handle.remote.reprime().catch((e: unknown) => {
			if (errorName(e) === ENGINE_CRASHED) {
				log.error("assistant", "the engine crashed while priming", e)
				this.workerLost(handle)
			}
		})
	}

	// Hidden tabs fire timers late (at most once a minute in Chrome) and a sleeping machine not at all, so the
	// timer only prompts a check of the wall-clock deadline, and a visibility change (waking, switching back)
	// checks it too. Coming back to an open panel also re-checks what another tab did with the model meanwhile.
	private readonly onVisibilityChange = () => {
		this.armIdle()

		if (this.panelOpen && document.visibilityState === "visible") {
			void this.checkElsewhere()
		}
	}

	private syncVisibilityWatch(): void {
		this.watchVisibility(this.panelOpen || this.state.kind === "ready")
	}

	private watchVisibility(on: boolean): void {
		if (on === this.watchingVisibility || typeof document === "undefined") {
			return
		}

		this.watchingVisibility = on

		if (on) {
			document.addEventListener("visibilitychange", this.onVisibilityChange)
		} else {
			document.removeEventListener("visibilitychange", this.onVisibilityChange)
		}
	}

	private armIdle(): void {
		clearTimeout(this.idleTimer)
		this.idleTimer = undefined

		if (this.state.kind !== "ready" || this.busy > 0) {
			return
		}

		const now = Date.now()

		// A clock set back must not postpone the unload past one full period.
		this.lastActivity = Math.min(this.lastActivity, now)

		const remaining = this.lastActivity + IDLE_UNLOAD_MS - now

		if (remaining <= 0) {
			void this.unloadModel(true)

			return
		}

		this.idleTimer = setTimeout(() => {
			this.idleTimer = undefined
			this.armIdle()
		}, remaining)
	}

	// From a click: the opt-in download. A loaded model is complete on disk, so there is nothing to fetch, and
	// winding the download down would take the model's worker with it.
	download(): void {
		// Asked first, while the click's user activation lasts (Firefox prompts for it). Without it the
		// browser may evict the 2.7 GB under storage pressure; with or without, the download proceeds.
		void navigator.storage.persist().catch(() => false)
		this.startDownload(false)
	}

	// From the signed-in app once it shows, never from the logged-out page: continues a download the user started
	// that a reload, crash or closed tab cut off. Asks nothing and shows nothing by itself; the state says so.
	// Without a recorded opt-in (nearly every start) it costs one synchronous read and leaves the startup
	// check to the idle callback.
	resumeInterruptedDownload(): void {
		if (this.resumeDecided || this.shutDown) {
			return
		}

		this.resumeDecided = true

		if (readDownloadIntent() === null) {
			return
		}

		void this.init().then(() => {
			this.maybeResume()
		})
	}

	// Only the download the user asked for, only while part of it is on disk; the account, the room for the
	// rest and the count of fruitless starts are checked under the lock as it starts. A lock held elsewhere
	// with an opt-in recorded is that tab's download: it stays there, and closing that tab never restarts it
	// here before this page's next start. Persistence is not required: the click's download runs without it
	// too, and the room check is the same.
	private maybeResume(): void {
		if (this.shutDown || this.state.kind !== "not-downloaded" || (this.state.partialBytes ?? 0) === 0) {
			return
		}

		if (readDownloadIntent()?.modelId === this.manifest.id) {
			this.startDownload(true)
		}
	}

	private startDownload(resumed: boolean): void {
		if (this.shutDown || this.downloading !== null || this.loading !== null || this.unloading !== null || this.state.kind === "ready") {
			return
		}

		this.downloading = this.runDownload(resumed).finally(() => {
			this.downloading = null
		})
	}

	private async runDownload(resumed: boolean): Promise<void> {
		await this.init()

		if (this.recommendation?.supported !== true) {
			return
		}

		if (!(await this.tryLock())) {
			this.inUseElsewhere()

			return
		}

		if (this.abandonedAtSignOut()) {
			return
		}

		// Another model kept because the server could not be asked as the download started: asked again at its end.
		let undecided = false

		try {
			const before = await inspectModel(this.manifest)

			if (!before.complete) {
				// An earlier model version is dead weight this build never loads: it goes (under the lock, so no tab
				// runs it) before this download fetches anything. A replaced build fetches nothing the deployed one no
				// longer uses, and leaves that build's model alone. A click that would download from nothing asks even
				// with no other model on disk: one small request against gigabytes of a model the deployed build may no
				// longer use.
				const other = await this.otherModel(before.presentBytes === 0 && !resumed)

				undecided = other.present && other.deployment === "unknown"

				if (other.deployment === "replaced") {
					this.unlock()
					this.settleNotDownloaded(before.presentBytes)
					showUpdateReadyToast()

					return
				}

				const account = await signedInAccount()
				const intent = resumed
					? autoStartIntent(readDownloadIntent(), { modelId: this.manifest.id, account, presentBytes: before.presentBytes })
					: account === null
						? null
						: { modelId: this.manifest.id, account, autoStarts: 0, presentBytes: before.presentBytes }

				// Unasked, nothing starts once the part on disk is gone, for another account, or after starts that
				// kept finding no progress (the opt-in goes; a click records it anew). An account that could not be
				// read keeps the opt-in for the next start; offline that read fails at once (queryNow), so the
				// download lock is never held waiting for the connection. Free space is never judged up front: browsers
				// report it unreliably (Brave a fixed figure), so a full disk shows as the write that fails.
				if (resumed && (intent === null || before.presentBytes === 0)) {
					if ((intent === null && account !== null) || before.presentBytes === 0) {
						writeDownloadIntent(null)
					}

					this.unlock()
					this.settleNotDownloaded(before.presentBytes)

					return
				}

				if (this.abandonedAtSignOut()) {
					return
				}

				if (other.stale) {
					await this.pruneOtherModels()
				}

				if (this.abandonedAtSignOut()) {
					return
				}

				const sizeBytes = manifestBytes(this.manifest)
				const handle = this.worker()

				writeDownloadIntent(intent)
				this.setState({ kind: "downloading", model: this.info(), receivedBytes: before.presentBytes, waiting: false, resumed })

				// A report that arrives after the download ended would take the bar back while pruning, or show it waiting.
				const progress = settleGuard(({ receivedBytes, waiting }: ModelDownloadProgress) => {
					if (this.state.kind === "downloading") {
						this.setState({
							kind: "downloading",
							model: this.info(),
							receivedBytes: Math.min(sizeBytes, Math.max(0, receivedBytes)),
							waiting,
							resumed
						})
					}
				})

				try {
					await untilClosed(handle, handle.remote.download(this.manifest, this.baseUrl, Comlink.proxy(progress.callback)))
				} finally {
					progress.settle()
				}

				if (this.state.kind === "downloading" && (this.state.receivedBytes < sizeBytes || this.state.waiting)) {
					this.setState({ kind: "downloading", model: this.info(), receivedBytes: sizeBytes, waiting: false, resumed })
				}
			}
		} catch (e) {
			// Stopped or failed, it is over: only a download the page died under continues by itself.
			writeDownloadIntent(null)
			this.stopWorker()
			this.unlock()

			const name = errorName(e)

			const partial = await this.presentBytes()

			if (name === "AbortError") {
				this.settleNotDownloaded(partial)
			} else {
				log.error("assistant", "model download failed", e)
				// A full disk: the worker's write failed (download.ts names it), or creating the model's directory did.
				this.setState({
					kind: "error",
					error: name === "ModelDownloadError:storage-full" || name === "QuotaExceededError" ? "storage-full" : "download-failed",
					model: this.info(),
					...(partial > 0 ? { partialBytes: partial } : {})
				})
			}

			return
		}

		// Downloading is not a request to run it: the first message (or the Load action) loads it. The worker
		// and the lock go before "downloaded" shows (pruning reads as the download finishing), so a load can
		// never start in this worker and be cut off with it.
		writeDownloadIntent(null)
		this.stopWorker()

		if (undecided) {
			await this.pruneEarlierVersions()
		}

		this.unlock()
		this.settleDownloaded()
	}

	private async pruneOtherModels(): Promise<void> {
		await deleteModels(this.manifest.id).catch((e: unknown) => {
			log.warn("assistant", "pruning old models failed", e)
		})
	}

	cancelDownload(): void {
		void this.handle?.remote.cancelDownload()
	}

	// From the Load action, or a turn that found the model unloaded. Settles in "ready" or in the state that
	// says why not.
	load(): Promise<void> {
		this.loading ??= (async () => {
			// An unload in flight finishes first: the old worker must be gone before a new one starts.
			await this.unloading
			await this.runLoad()
		})().finally(() => {
			this.loading = null

			// A load that never started a worker (refused, or nothing to load) may still hold the lock an unload
			// kept for it; the lock is only ever held alongside a worker.
			if (this.handle === null && this.downloading === null) {
				this.unlock()
			}

			if (this.redownload) {
				this.redownload = false
				this.download()
			}
		})

		return this.loading
	}

	private async loadIn(recommendation: Extract<RuntimeRecommendation, { supported: true }>): Promise<readonly string[]> {
		const handle = this.worker()
		const {
			specialTokens,
			promptBatchMs = 0,
			backend = recommendation.backend
		} = await untilClosed(
			handle,
			handle.remote.load(
				this.manifest,
				{
					backend: recommendation.backend,
					threads: recommendation.threads,
					contextTokens: ENGINE_CONTEXT_TOKENS,
					primeSystem: ROUTER_SYSTEM_PROMPT
				},
				Comlink.proxy(() => {
					if (this.state.kind === "loading") {
						this.setState({ kind: "loading", model: this.info(), verifying: true })
					}
				})
			)
		)

		this.backend = backend
		// A turn's first batch is never timed (a gap needs two updates), and the first turn after a load reads
		// a long prompt: without the priming's pace a slower GPU would wait only the floor there.
		this.slowestBatchMs = promptBatchMs

		return specialTokens
	}

	// WebGPU first; when the GPU cannot take the model (its memory, its driver), the CPU path in a fresh
	// worker, once, and from then on for this page.
	private async loadWithFallback(recommendation: Extract<RuntimeRecommendation, { supported: true }>): Promise<readonly string[]> {
		try {
			return await this.loadIn(recommendation)
		} catch (e) {
			const name = errorName(e)

			if (
				nativeEngineActive() ||
				recommendation.backend !== "webgpu" ||
				name === "ModelLoadError:missing" ||
				name === WORKER_CLOSED
			) {
				throw e
			}

			const cpu = recommendRuntime(await probeDevice({ gpu: false }))

			if (!cpu.supported) {
				throw e
			}

			log.warn("assistant", "WebGPU load failed, trying the CPU path", e)
			this.stopWorker()

			const tokens = await this.loadIn(cpu)

			// Only now was it the GPU's fault; a CPU path that failed too (a damaged shard, memory) leaves the next
			// load to try WebGPU again.
			this.gpuFailed = true

			return tokens
		}
	}

	private async runLoad(): Promise<void> {
		// Only a model on disk, or one whose load failed: nothing to load mid-download or in another tab's hands.
		if (this.shutDown || this.recommendation?.supported !== true || (this.state.kind !== "downloaded" && this.state.kind !== "error")) {
			return
		}

		// The backend: WebGPU when the adapter is up to it, unless it already failed here.
		const recommendation = recommendRuntime(await probeDevice({ gpu: !this.gpuFailed }))

		if (!recommendation.supported) {
			this.setState({ kind: "unavailable", reason: recommendation.reason, model: this.info() })

			return
		}

		if (!(await this.tryLock())) {
			this.inUseElsewhere()

			return
		}

		if (this.abandonedAtSignOut()) {
			return
		}

		this.setState({ kind: "loading", model: this.info(), verifying: false })

		try {
			this.tokenList = await this.loadWithFallback(recommendation)
			this.settle("ready")
			this.touch()
			this.syncVisibilityWatch()
			this.armIdle()
		} catch (e) {
			this.stopWorker()
			this.unlock()
			log.error("assistant", "model load failed", e)

			const name = errorName(e)

			// The desktop app's native engine runs on no backend here: this page's own engine takes over, from its own
			// copy of the model when there is one.
			if (name === NATIVE_UNAVAILABLE && fallBackToWorker()) {
				await this.refresh()

				if (this.state.kind === "downloaded") {
					await this.runLoad()
				}

				return
			}

			if (name === "ModelLoadError:missing" && (await this.settleMissing())) {
				return
			}

			this.setState({
				kind: "error",
				error: name === "ModelLoadError:out-of-memory" ? "out-of-memory" : "load-failed",
				model: this.info()
			})
		}
	}

	// A load that found shards missing or damaged settles on what the disk holds now. False when the disk
	// could not be read either (storage pressure, eviction): the load then simply failed, and Retry is offered.
	private async settleMissing(): Promise<boolean> {
		try {
			const inspection = await inspectModel(this.manifest)

			if (inspection.complete) {
				this.settleDownloaded()
			} else if (inspection.presentBytes > 0) {
				this.settleNotDownloaded(inspection.presentBytes)
			} else {
				this.settleNotDownloaded(0, await this.checkOutdated())
			}

			// Some shards are gone or were damaged, the rest are still verified: the user opted in already, so
			// only the missing ones are fetched again, right after this load has wound down.
			this.redownload = !inspection.complete && inspection.verifiedBytes > 0

			return true
		} catch (e) {
			log.error("assistant", "model check after a failed load failed", e)

			return false
		}
	}

	// Retry from the error state: the step that failed again. A failed startup check runs again first; one
	// still running is awaited by the download itself.
	retry(): void {
		if (this.checkFailed) {
			this.ready = null
			void this.init()

			return
		}

		if (this.state.kind === "error" && this.state.error !== "download-failed" && this.state.error !== "storage-full") {
			void this.load()

			return
		}

		this.download()
	}

	unload(): Promise<void> {
		return this.unloadModel(false)
	}

	// `idle`: the countdown ran out, which the panel mentions.
	private unloadModel(idle: boolean): Promise<void> {
		this.unloading ??= this.runUnload(idle).finally(() => {
			this.unloading = null
		})

		return this.unloading
	}

	private async runUnload(idle: boolean): Promise<void> {
		await this.loading

		if (this.state.kind !== "ready") {
			return
		}

		const handle = this.handle

		// Detached before anything awaits, so no turn can reach the old engine and nothing here keeps it alive.
		this.handle = null
		this.tokenList = []
		clearTimeout(this.idleTimer)
		this.idleTimer = undefined
		this.settleDownloaded(idle)
		this.syncVisibilityWatch()

		if (handle !== null) {
			await Promise.race([
				handle.remote.unload().catch((e: unknown) => {
					log.warn("assistant", "model unload failed", e)
				}),
				delay(EXIT_GRACE_MS)
			])
			stopWorker(handle)
		}

		// A load requested meanwhile keeps the lock, so no other tab takes the model in between.
		if (this.loading === null) {
			this.unlock()
		}
	}

	// Cancels a download, unloads, and removes this build's model and every other one that is an earlier version; in
	// the desktop app every copy, the page's own and the native engine's (engineHost.ts).
	async deleteModel(): Promise<void> {
		writeDownloadIntent(null)
		this.cancelDownload()
		await this.downloading
		await this.unload()

		if (!(await this.tryLock())) {
			this.inUseElsewhere()

			throw new Error("The model is in use in another tab")
		}

		try {
			if ((await this.otherModel()).stale) {
				await deleteModels()
			} else {
				await deleteModelDirectory(this.manifest.id)
			}
		} finally {
			this.stopWorker()
			this.unlock()
		}

		this.settle("not-downloaded")
	}

	async generate(
		request: AssistantGenerateRequest,
		{
			signal,
			onText,
			onProgress,
			onToolCall
		}: {
			signal: AssistantSignal
			onText?: (text: string) => void
			onProgress?: (progress: AssistantPromptProgress) => void
			onToolCall?: (call: { index: number; name: string }) => void
		}
	): Promise<AssistantGenerateResult> {
		const handle = this.handle

		if (handle === null || this.state.kind !== "ready") {
			throw new Error("The model is not loaded")
		}

		if (signal.aborted) {
			throw new AssistantAbortError()
		}

		const id = this.nextGeneration++
		let stuck: ReturnType<typeof setTimeout> | undefined
		const cancel = () => {
			void handle.remote.cancel(id).catch(() => undefined)
			// The worker answers a stop only between engine steps; one that never answers is replaced.
			stuck = setTimeout(
				() => {
					log.warn("assistant", "a stopped generation did not wind down")
					this.workerLost(handle)
				},
				Math.max(STOP_WATCHDOG_MS[this.backend], Math.min(STOP_WATCHDOG_MAX_MS, STOP_BATCH_FACTOR * this.slowestBatchMs))
			)
		}

		// One port for every kind of update, opened only when someone listens. Updates travel on that port and
		// the result on the worker's own, in no guaranteed order: one that lands after the result is stale.
		let lastProgressAt: number | null = null
		const updates = settleGuard((update: GenerationUpdate) => {
			switch (update.type) {
				case "text":
					onText?.(update.text)
					break
				case "progress": {
					const at = performance.now()

					if (lastProgressAt !== null && handle === this.handle) {
						this.slowestBatchMs = Math.max(this.slowestBatchMs, at - lastProgressAt)
					}

					lastProgressAt = at
					onProgress?.({ processed: update.processed, total: update.total })
					break
				}
				case "call":
					onToolCall?.({ index: update.index, name: update.name })
					break
			}
		})
		const onUpdate =
			onText === undefined && onProgress === undefined && onToolCall === undefined ? undefined : Comlink.proxy(updates.callback)

		signal.addEventListener("abort", cancel)

		const call = untilClosed(handle, handle.remote.generate(id, request, onUpdate))

		// Stop ends the turn at once; the worker winds the generation down on its own, and runs the next one only
		// after it (the worker serializes them).
		void call.then(
			() => {
				clearTimeout(stuck)
			},
			() => {
				clearTimeout(stuck)
			}
		)

		try {
			return await new Promise<AssistantGenerateResult>((resolve, reject) => {
				const onAbort = () => {
					reject(new AssistantAbortError())
				}

				signal.addEventListener("abort", onAbort, { once: true })
				void call.then(resolve, reject).finally(() => {
					signal.removeEventListener("abort", onAbort)
				})
			})
		} catch (e) {
			if (errorName(e) === ENGINE_CRASHED) {
				log.error("assistant", "the engine crashed", e)
				this.workerLost(handle)
			}

			throw errorName(e) === "AbortError" || isAborted(signal) ? new AssistantAbortError() : e
		} finally {
			updates.settle()
			signal.removeEventListener("abort", cancel)
		}
	}
}
