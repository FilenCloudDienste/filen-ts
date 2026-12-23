import { type } from "arktype"
import { createReadStream, createWriteStream } from "node:fs"
import { copyFile, link, mkdir, open, readdir, rename, rm, stat, unlink, utimes, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import {
	callIdSchema,
	type FromNative,
	isMountsOp,
	isOfflineOp,
	isTransfersOp,
	type MountsOp,
	type NativeError,
	type NativeFatalReason,
	type NativeCall,
	type NativeInit,
	type NativeMountsError,
	type NativeOpArgs,
	type NativeOpResult,
	type OfflineOp,
	type SyncOp,
	type ToNative,
	toNativeSchema,
	type TransfersOp
} from "../shared/nativeProtocol.ts"
import { offlineFilePath } from "../shared/offlineLayout.ts"
import type { JsClient } from "@filen/sdk-rs"
import { loadAddon, type NativeSdk, type SyncEngine } from "./addon.ts"
import { clientsFromSession } from "./client.ts"
import { createConvergence } from "./convergence.ts"
import { cloningCopyFile, createCopyRange } from "./copyRange.ts"
import { openEngine } from "./engine.ts"
import { classify } from "./errors.ts"
import { createBinaryCheck, runProgram } from "./mounts/binaryCheck.ts"
import { classifyMounts } from "./mounts/errors.ts"
import { createNotifier } from "./notifications.ts"
import { createMountsHost, type MountsHost, type MountsOpHandlers } from "./mounts/host.ts"
import { mountedAt } from "./mounts/mountedAt.ts"
import { createHostEngine, type HostEngine, type OpHandlers, toNativePair } from "./ops.ts"
import { createOfflineEngine, type OfflineEngine } from "./offline/engine.ts"
import { type OfflineOpHandlers, offlineOps } from "./offline/ops.ts"
import { offlineBindings, type OfflineSdk } from "./offline/sdk.ts"
import { createPlanRegistry } from "./plans.ts"
import { createReachability } from "./reachability.ts"
import { createRuntimeFeed, type RuntimeFeed } from "./reducer.ts"
import { remoteRootGone } from "./rootCheck.ts"
import { createQuarantine, type MacAddon, type Quarantine } from "./quarantine.ts"
import { closeWithin } from "./shutdown.ts"
import { createSpeedApplier, type SpeedApplier } from "./speed.ts"
import { classifyTransfer, type TransferErrorSdk } from "./transferErrors.ts"
import {
	createTransferRegistry,
	transferBindings,
	type TransferOpHandlers,
	transferOps,
	type TransferRegistry,
	type TransferSdk
} from "./transfers.ts"

// The native host: a utility process that owns the account's two SDK clients (sync; drive transfers and rclone, each
// with its own speed) and its sync engine, and runs every engine call main asks for. Everything crossing to main is
// validated there; what comes in is validated here.

// How long a shutdown waits for the engine to close (a transfer in flight finishes first, then the account's
// drive-write lock is released, else it blocks other devices until it expires) and rclone to stop; main kills at 25 s.
const CLOSE_TIMEOUT_MS = 20_000

// The app's version, which scripts/build.ts bakes in; rclone sends it as its user agent.
declare const __FILEN_DESKTOP_VERSION__: string | undefined

const USER_AGENT = `filen-desktop/${typeof __FILEN_DESKTOP_VERSION__ === "undefined" ? "0.0.0-dev" : __FILEN_DESKTOP_VERSION__}`

// The part of Electron's parentPort the host uses.
export interface HostPort {
	on(event: "message", listener: (message: { data: unknown }) => void): unknown
	postMessage(message: FromNative): void
}

function run<K extends SyncOp>(ops: OpHandlers, op: K, args: NativeOpArgs<K>): Promise<NativeOpResult<K>> {
	return ops[op](args)
}

function runMounts<K extends MountsOp>(ops: MountsOpHandlers, op: K, args: NativeOpArgs<K>): Promise<NativeOpResult<K>> {
	return ops[op](args)
}

function runTransfers<K extends TransfersOp>(ops: TransferOpHandlers, op: K, args: NativeOpArgs<K>): Promise<NativeOpResult<K>> {
	return ops[op](args)
}

function runOffline<K extends OfflineOp>(ops: OfflineOpHandlers, op: K, args: NativeOpArgs<K>): Promise<NativeOpResult<K>> {
	return ops[op](args)
}

type TransfersCall = Extract<NativeCall, { op: TransfersOp }>

function isTransfersCall(message: NativeCall): message is TransfersCall {
	return isTransfersOp(message.op)
}

type OfflineCall = Extract<NativeCall, { op: OfflineOp }>

function isOfflineCall(message: NativeCall): message is OfflineCall {
	return isOfflineOp(message.op)
}

// The id of a call that failed validation, so it still gets its one reply.
const malformedCallSchema = type({ t: "'call'", id: callIdSchema })

// Loaded once, at init; a load failure (logged) leaves downloads unmarked and copies of the offline store uncloned.
function loadMacAddon(macAddonPath: string | null): MacAddon | null {
	if (macAddonPath === null) {
		return null
	}

	try {
		return createRequire(import.meta.url)(macAddonPath) as MacAddon
	} catch (error) {
		console.error(`filen-mac.node not loaded: ${error instanceof Error ? error.message : String(error)}`)

		return null
	}
}

function quarantineWith(macAddon: MacAddon | null): Quarantine {
	return createQuarantine({
		platform: process.platform,
		macAddon,
		fs: { stat, utimes, writeFile },
		log: {
			warn: message => {
				console.error(message)
			}
		}
	})
}

export function startHost(port: HostPort, exit: (code: number) => void): void {
	let phase: "waiting" | "starting" | "ready" | "stopping" = "waiting"
	let sdk: NativeSdk | null = null
	let feed: RuntimeFeed | null = null
	let engine: SyncEngine | null = null
	let host: HostEngine | null = null
	// The sync engine's client: the cache, the engine and the socket.
	let client: JsClient | null = null
	let speed: SpeedApplier | null = null
	// The engine open in flight, to the engine it opens: a shutdown waits for it, so an engine that opens late is closed.
	let opening: Promise<SyncEngine | null> | null = null
	let mounts: MountsHost | null = null
	// Set with the client, before the engine opens: transfers need no engine and start no watches.
	let transfers: { registry: TransferRegistry; ops: TransferOpHandlers; sdk: TransferSdk } | null = null
	// Set with the transfers, before the engine opens; null when the addon has no offline exports.
	let offline: { engine: OfflineEngine; ops: OfflineOpHandlers; sdk: OfflineSdk } | null = null
	let subscribed = false
	let mountsSubscribed = false
	// Main's word on the device's network (`network`): the SDK starts online.
	let networkOnline = true
	let revoked = false
	const plans = createPlanRegistry()
	const abort = new AbortController()
	const log = {
		info: (message: string) => {
			console.log(message)
		},
		warn: (message: string) => {
			console.error(message)
		}
	}

	// The server reachable again, from the socket, a sync pass or main's nudge: the mounts in error are re-applied,
	// once per outage.
	const reachability = createReachability(() => {
		void mounts?.retryFailed()
	})

	// Chat and contact notifications from the sync client's socket, as main configures them.
	const notifier = createNotifier({
		post,
		log,
		describe: error => (sdk === null ? String(error) : describe(classify(sdk, error))),
		onSocketDown: reachability.lost,
		onSocketUp: reachability.returned
	})

	// Read through a call: the phase changes in other handlers while init awaits.
	function stopping(): boolean {
		return phase === "stopping"
	}

	function post(message: FromNative): void {
		port.postMessage(message)
	}

	function fatal(reason: NativeFatalReason, error?: unknown): void {
		const detail = error === undefined || sdk === null ? "" : `: ${describe(classify(sdk, error))}`

		console.error(`fatal (${reason})${detail}`)
		post({ t: "fatal", reason })
	}

	function describe(error: NativeError | "unauthenticated"): string {
		return error === "unauthenticated" ? error : error.message === undefined ? error.code : `${error.code}: ${error.message}`
	}

	// The server no longer takes the session: main signs out and stops the host; nothing new starts meanwhile.
	function authRevoked(): void {
		if (!revoked) {
			revoked = true
			notifier.stop()
			console.error("the server rejected the session")
			post({ t: "authRevoked" })
		}
	}

	// The network may be back: main says so (a resume, the page's online event), and so does a sync pair reaching the
	// server after an outage, the only sign there is while no window is open; the reachability hub takes both too. The
	// SDK ignores it while the socket is connected or connecting and before the cache opened one, and never rejects.
	function reconnectSocket(): void {
		// A parked offline queue runs again; the store runs before the engine is ready.
		if (!stopping() && !revoked) {
			offline?.engine.resume()
		}

		if (phase === "ready" && !revoked) {
			client?.reconnectSocket().catch((error: unknown) => {
				log.warn(`reconnectSocket failed: ${error instanceof Error ? error.message : String(error)}`)
			})
		}
	}

	// Process-global: both clients' transfers hear it. An addon that predates it (a development override) hears nothing.
	function applyNetwork(addon: NativeSdk): void {
		if (typeof addon.setNetworkOnline === "function") {
			addon.setNetworkOnline(networkOnline)
		}
	}

	async function init(message: NativeInit): Promise<void> {
		phase = "starting"

		let addon: NativeSdk

		try {
			addon = loadAddon(message.addonPath)
			addon.init()
		} catch (error) {
			console.error(`addon not loaded: ${error instanceof Error ? error.message : String(error)}`)
			fatal("addonLoad")

			return
		}

		sdk = addon

		if (!networkOnline) {
			applyNetwork(addon)
		}

		const initialSpeed = { speed: message.speed, filesAtOnce: message.filesAtOnce }
		const clients = clientsFromSession(addon, message.session, message.logLevel, initialSpeed)

		if (clients === null) {
			fatal("session")

			return
		}

		const sessionClient = clients.sync

		client = sessionClient
		notifier.attach(sessionClient)
		speed = createSpeedApplier(clients, initialSpeed, log)

		const macAddon = loadMacAddon(message.macAddonPath)
		const copy = cloningCopyFile(macAddon, copyFile)
		const offlineClients = offlineBindings(addon, clients.sync, clients.transfers)

		if (offlineClients === null) {
			log.warn("the addon has no offline exports: offline is unavailable")
		} else {
			const store = createOfflineEngine({
				sdk: offlineClients.sdk,
				sync: offlineClients.sync,
				transfers: offlineClients.transfers,
				dir: message.offlineDir,
				fs: { copyFile: copy, link, mkdir, readdir, rename, rm, stat, utimes },
				post,
				onAuthFailed: authRevoked,
				now: Date.now,
				log
			})

			// A store that cannot open (a newer schema, a failed migration) answers hostUnavailable for this run, wiping
			// nothing.
			offline = { engine: store, ops: offlineOps(store, store.start(), log), sdk: offlineClients.sdk }
		}

		const bindings = transferBindings(addon, clients.transfers)

		if (bindings === null) {
			log.warn("the addon has no transfer exports: transfers are unavailable")
		} else {
			const registry = createTransferRegistry({
				client: bindings.client,
				sdk: bindings.sdk,
				fs: {
					link,
					mkdir,
					open,
					rename,
					stat,
					unlink,
					copyRange: createCopyRange({ copyFile: copy, stat, utimes, createReadStream, createWriteStream })
				},
				quarantine: quarantineWith(macAddon),
				offline: offline?.engine.exporter() ?? null,
				openCopiesDir: message.openCopiesDir,
				offlineFile:
					offline === null
						? null
						: {
								path: uuid => offlineFilePath(message.offlineDir, uuid),
								missing: uuid => {
									offline?.engine.missing(uuid)
								}
							},
				platform: process.platform,
				post,
				onAuthFailed: authRevoked,
				log
			})

			transfers = { registry, ops: transferOps(registry, bindings.client), sdk: bindings.sdk }
		}

		mounts = createMountsHost({
			sdk: addon,
			client: clients.transfers,
			platform: process.platform,
			userAgent: USER_AGENT,
			verifyBinary: createBinaryCheck({
				platform: process.platform,
				execPath: process.execPath,
				run: runProgram,
				log: message => {
					console.log(message)
				}
			}),
			mountedAt,
			post,
			now: Date.now,
			onAuthFailed: authRevoked,
			log
		})
		mounts.subscribe(mountsSubscribed)

		const runtime = createRuntimeFeed(addon, {
			post,
			log,
			onAuthFailed: authRevoked,
			onPassEnded: (pairId, report) => {
				host?.passEnded(pairId, report).catch((error: unknown) => {
					console.error(`the delete guard was not restored: ${describe(classify(addon, error))}`)
				})
			},
			onReachable: () => {
				reconnectSocket()
				reachability.returned()
			},
			onUnreachable: reachability.lost,
			checkRootGone: async root => {
				const gone = await remoteRootGone(sessionClient, root)

				if (gone === null) {
					log.warn("sync: deleted-root check failed")
				}

				return gone
			},
			countProblems: async pairId => {
				if (engine === null) {
					throw new Error("the sync engine is not open")
				}

				return engine.listProblems(pairId, undefined, 0n, 0n)
			}
		})
		const convergence = createConvergence(roots => {
			runtime.rootsDeleted(roots)
		})

		feed = runtime
		runtime.subscribe(subscribed)

		try {
			const pending = openEngine(addon, sessionClient, message.dir, {
				cache: convergence,
				sync: {
					onEvents: events => {
						runtime.events(events)
					},
					onWatchStatus: (pairId, status) => {
						runtime.watchStatus(pairId, status)

						if (status.state === addon.WatchState.Stopped || status.state === addon.WatchState.PairRemoved) {
							host?.watchEnded(pairId)
						}
					}
				}
			})

			opening = pending.then(
				result => ("engine" in result ? result.engine : null),
				() => null
			)

			const opened = await pending

			opening = null

			if ("fatal" in opened) {
				fatal(opened.fatal, opened.error)

				return
			}

			engine = opened.engine

			// A shutdown may have come in while the engine opened.
			if (stopping()) {
				return
			}

			const current = createHostEngine({
				sdk: addon,
				engine: opened.engine,
				client: sessionClient,
				feed: runtime,
				plans,
				onPrepareProgress: (requestId, entries) => {
					post({ t: "prepareProgress", requestId, entries })
				},
				convergence,
				signal: abort.signal,
				log
			})

			host = current

			const pairs = await current.watchAll(message.holdRemotes, error => {
				const failure = classify(addon, error)

				if (failure === "unauthenticated") {
					authRevoked()
				} else {
					console.error(`a watch did not start: ${describe(failure)}`)
				}
			})

			if (stopping()) {
				return
			}

			phase = "ready"
			console.log(`ready (${String(pairs.length)} pairs${opened.reset ? ", baseline reset" : ""})`)
			post({ t: "ready", pairs: pairs.map(info => toNativePair(addon, info)), reset: opened.reset })
		} catch (error) {
			if (classify(addon, error) === "unauthenticated") {
				authRevoked()
			} else {
				fatal("open", error)
			}
		}
	}

	async function call(message: Extract<ToNative, { t: "call" }>): Promise<void> {
		const reply = (error: NativeError | NativeMountsError) => {
			post({ t: "reply", id: message.id, ok: false, error })
		}

		// Transfers run as soon as the client exists, whether or not the engine opened.
		if (isTransfersCall(message)) {
			await callGroup(message.id, transfers, group => runTransfers(group.ops, message.op, message.args))

			return
		}

		// The offline store too.
		if (isOfflineCall(message)) {
			await callGroup(message.id, offline, group => runOffline(group.ops, message.op, message.args))

			return
		}

		if (phase !== "ready" || host === null || mounts === null || sdk === null) {
			reply({ code: "hostUnavailable" })

			return
		}

		if (revoked) {
			reply({ code: "unauthenticated" })

			return
		}

		if (isMountsOp(message.op)) {
			try {
				post({ t: "reply", id: message.id, ok: true, value: await runMounts(mounts.ops, message.op, message.args) })
			} catch (error) {
				const failure = classifyMounts(sdk, error)

				if (failure === "unauthenticated") {
					authRevoked()
					reply({ code: "unauthenticated" })
				} else {
					reply(failure)
				}
			}

			return
		}

		try {
			post({ t: "reply", id: message.id, ok: true, value: await run(host.ops, message.op, message.args) })
		} catch (error) {
			const failure = classify(sdk, error)

			if (failure === "unauthenticated") {
				authRevoked()
				reply({ code: "unauthenticated" })
			} else {
				reply(failure)
			}
		}
	}

	// A transfers or offline call: answered as soon as its group exists, whether or not the engine opened; failures as
	// transfer errors.
	async function callGroup<T extends { sdk: TransferErrorSdk }>(
		id: number,
		group: T | null,
		run: (group: T) => Promise<unknown>
	): Promise<void> {
		if (group === null || stopping()) {
			post({ t: "reply", id, ok: false, error: { code: "hostUnavailable" } })

			return
		}

		if (revoked) {
			post({ t: "reply", id, ok: false, error: { code: "unauthenticated" } })

			return
		}

		try {
			post({ t: "reply", id, ok: true, value: await run(group) })
		} catch (error) {
			const failure = classifyTransfer(group.sdk, error, process.platform)

			if (failure.code === "unauthenticated") {
				authRevoked()
			}

			post({ t: "reply", id, ok: false, error: failure })
		}
	}

	async function shutdown(): Promise<void> {
		if (phase === "stopping") {
			return
		}

		phase = "stopping"
		console.log("shutting down")
		notifier.stop()
		abort.abort()
		transfers?.registry.abortAll()
		feed?.stop()
		plans.releaseAll()

		await closeWithin(
			{ opening: () => opening, engine: () => engine, mounts: () => mounts, offline: () => offline?.engine ?? null },
			CLOSE_TIMEOUT_MS,
			{
				warn: log.warn,
				describe: error => (sdk === null ? String(error) : describe(classify(sdk, error)))
			}
		)

		console.log("stopped")
		post({ t: "stopped" })
		setImmediate(() => {
			exit(0)
		})
	}

	port.on("message", ({ data }) => {
		const message = toNativeSchema(data)

		if (message instanceof type.errors) {
			// Never the validation summary: it can quote the values, the session among them.
			console.error("rejected a malformed message")

			const malformedCall = malformedCallSchema(data)

			if (!(malformedCall instanceof type.errors)) {
				post({ t: "reply", id: malformedCall.id, ok: false, error: { code: "unknown", message: "invalid call" } })
			}

			return
		}

		switch (message.t) {
			case "init":
				if (phase === "waiting") {
					void init(message)
				}

				return
			case "call":
				void call(message)

				return
			case "subscribe":
				subscribed = message.overview
				mountsSubscribed = message.mounts
				feed?.subscribe(message.overview)
				mounts?.subscribe(message.mounts)

				return
			case "reconnectSocket":
				reconnectSocket()
				reachability.nudged()

				return
			// Kept until init loaded the addon, then applied to it. Always forwarded: the SDK may have flipped itself online
			// after a probe answered, so main's word is never a repeat to it.
			case "network":
				networkOnline = message.online

				if (sdk !== null) {
					applyNetwork(sdk)
				}

				return
			// Before init built the clients there is nothing to apply it to: main sends it only after init.
			case "speed":
				void speed?.apply(message)

				return
			// Kept until init built the client, then applied to it.
			case "notifications":
				notifier.configure(message.config)

				return
			case "notificationsStale":
				notifier.stale()

				return
			case "shutdown":
				void shutdown()

				return
		}
	})
}
