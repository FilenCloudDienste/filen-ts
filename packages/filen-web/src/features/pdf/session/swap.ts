import { PDF_TILE_DESKTOP, PDF_TILE_MOBILE } from "@filen/office/dom/pdfedit"
import type { PdfDomDocument } from "@filen/office/react/pdf"
import {
	engineDocumentPermissions,
	MupdfPdfDocument,
	PdfEditSessionModel,
	readPdfDocumentFacts,
	type PdfDocumentFacts
} from "@filen/office/react/pdfedit"
import type { AnyFile } from "@filen/sdk-rs"
import type { PdfEngine } from "@/features/pdf/session/engineWorker"
import { prefetchPdfEngine, prefetchPdfEngineIdle } from "@/features/pdf/session/engineModule"
import { log } from "@/lib/log"

// The silent swap from the viewer (pdf.js) to the editor (MuPDF in its worker). The first change asks for the editor:
// the engine starts (its wasm usually prefetched), opens the file ranged with the password the viewer accepted, and
// the change runs once it is ready, followed by any made meanwhile, in order. The viewer keeps showing pdf.js until
// then and hands its page column to the editor's document (react/pdfedit), keeping page, zoom, scroll and the painted
// pages. A failure to start leaves the viewer as it was ("failed", with a retry); a poisoned engine is gone with its
// unsaved changes, and the viewer goes back to pdf.js on the file ("poisoned"). While a save holds the document (the
// engine refuses changes until it ends, a fresh engine opening on the saved file included) changes wait, and run after
// it in order; a fresh engine that does not open leaves the saved file in the viewer ("reopenFailed", with a retry
// that keeps those changes). Every change counts as unsaved from the moment it is asked for until it ended (`waiting`).

export type PdfEditPhase =
	| { readonly kind: "view" }
	| { readonly kind: "starting" }
	| {
			readonly kind: "editing"
			readonly engine: PdfEngine
			readonly session: PdfEditSessionModel
			readonly startedMs: number
			// The engine was opened on a file a save here wrote (a respawn), which the viewer's parser never read.
			readonly respawned: boolean
			// A save holds the document: changes wait for it.
			readonly saving: boolean
	  }
	| { readonly kind: "failed" }
	| { readonly kind: "poisoned" }
	// A save made the file, and the fresh engine meant to go on on it did not open.
	| { readonly kind: "reopenFailed" }

export type PdfEngineOpener = (password: string | undefined, onPoisoned: (message: string) => void) => Promise<PdfEngine>

export interface PdfSwapDeps {
	// Opens the editing engine on `file`; `onPoisoned` once if it is poisoned.
	open(file: AnyFile, password: string | undefined, onPoisoned: (message: string) => void): Promise<PdfEngine>
	mobile: boolean
	// A change the engine refused (shown to the user).
	onChangeFailed(error: unknown): void
	// Text went into the document with characters no font here can draw (shown to the user).
	onMissingGlyphs?(): void
	// `change` with its page numbers following their pages until it runs (PdfPagesController.follow).
	follow?(change: PdfChange): PdfChange
}

export type PdfChange = (session: PdfEditSessionModel) => Promise<unknown>

// What runs on the editor: a change of the document (unsaved until it ended), or a read of it, or of its session.
export type PdfChangeKind = "change" | "read"

// A change waiting for the editor, and who hears when it is dropped instead (the editor did not start, was poisoned or
// closed first).
interface Queued {
	readonly change: PdfChange
	readonly dropped: (() => void) | undefined
}

// The viewer's facts a session starts with. No outline: it is the engine's to read (null: the viewer read none).
type KeptFacts = Omit<PdfDocumentFacts, "permissions" | "outline"> & Partial<Pick<PdfDocumentFacts, "outline">>

interface Opened {
	readonly engine: PdfEngine
	readonly session: PdfEditSessionModel
}

export class PdfEditSwap {
	private phase: PdfEditPhase = { kind: "view" }
	private readonly listeners = new Set<() => void>()
	private readonly deps: PdfSwapDeps
	private queue: Queued[] = []
	private running: Promise<void> = Promise.resolve()
	// The changes (reads aside) asked for and not ended: waiting for the editor or a save, or running.
	private readonly unsettled = new Set<Queued>()
	// The viewer's document (what it knows that the engine does not serve is read from it before it closes) and the
	// password it accepted (memory only, for the engine's open).
	private viewer: PdfDomDocument | null = null
	private file: AnyFile | null = null
	private accepted: string | undefined
	private generation = 0
	// The viewer is gone: no change starts the editor again.
	private disposed = false
	// The saves holding the document now (each releases its own).
	private readonly holds = new Set<object>()
	// What a retry after "reopenFailed" opens (the saved file), and the facts it keeps.
	private reopen: { readonly open: PdfEngineOpener; readonly facts: KeptFacts } | null = null

	constructor(deps: PdfSwapDeps) {
		this.deps = deps
	}

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener)

		return () => {
			this.listeners.delete(listener)
		}
	}

	getSnapshot = (): PdfEditPhase => this.phase

	// A change was asked for and has not ended: unsaved, though the document does not know of it yet.
	waiting = (): boolean => this.unsettled.size > 0

	private notify(): void {
		for (const listener of this.listeners) listener()
	}

	private set(phase: PdfEditPhase): void {
		this.phase = phase
		this.notify()
	}

	// The file the editor opens (the slot's current version, or the one a save here just wrote).
	setFile(file: AnyFile): void {
		this.file = file
	}

	currentFile(): AnyFile | null {
		return this.file
	}

	// The viewer's document shown now, or null when it went.
	setViewer(document: PdfDomDocument | null, password: string | null): void {
		this.viewer = document

		// The editor still opens and checks the file with the password (a signed version shown over it, a retry).
		if (document === null && (this.phase.kind === "starting" || this.phase.kind === "editing" || this.phase.kind === "reopenFailed")) {
			return
		}

		this.accepted = password ?? undefined
	}

	// The password the document opens with (a verifying engine opens a written file with it too).
	password(): string | undefined {
		return this.accepted
	}

	// The document opens with another password from now on: the owner password that unlocked it, or the new one a save
	// protected it with (undefined: it has none).
	setPassword(password: string | undefined): void {
		this.accepted = password
	}

	private facts(): Promise<KeptFacts> {
		return this.viewer === null ? Promise.resolve({ info: null, signatures: null }) : readPdfDocumentFacts(this.viewer)
	}

	// Fetches and compiles the engine ahead of its first use.
	prefetch(): void {
		prefetchPdfEngine()
	}

	// The same while the reader is idle, as far as the device allows (prefetchPdfEngineIdle).
	prefetchIdle(): void {
		prefetchPdfEngineIdle()
	}

	// Runs `change` on the editor, starting it first if needed; `dropped` runs instead when it never will (the editor is
	// poisoned, or the viewer is gone). A read runs as it is: it may answer with the session itself.
	edit(change: PdfChange, dropped?: () => void, kind: PdfChangeKind = "change"): void {
		this.enqueue(change, dropped, kind, kind === "change")
	}

	// edit() for the page operations' own changes, which move the pages the others follow.
	editPages(change: PdfChange, dropped?: () => void, kind: PdfChangeKind = "change"): void {
		this.enqueue(change, dropped, kind, false)
	}

	private enqueue(change: PdfChange, dropped: (() => void) | undefined, kind: PdfChangeKind, follows: boolean): void {
		const phase = this.phase

		if (this.disposed || phase.kind === "poisoned") {
			dropped?.()

			return
		}

		const queued: Queued = { change: follows ? (this.deps.follow?.(change) ?? change) : change, dropped }

		this.queue.push(queued)

		if (kind === "change") {
			this.unsettled.add(queued)

			if (this.unsettled.size === 1) this.notify()
		}

		if (phase.kind === "editing") {
			if (this.holds.size === 0) this.drain(phase.session)
		} else if (phase.kind !== "starting") void this.start()
	}

	// A save holds the document until the returned release (called once, any way it ends): changes wait meanwhile, then
	// run in order on whichever session the save left.
	hold(): () => void {
		const token = {}

		this.holds.add(token)
		this.savingChanged()

		return () => {
			if (!this.holds.delete(token)) return

			this.savingChanged()

			if (this.holds.size === 0 && this.phase.kind === "editing") this.drain(this.phase.session)
		}
	}

	// Once the changes handed to the editor ended (a hold keeps the others waiting); at once when only reads run.
	settled(): Promise<void> {
		return this.waiting() ? this.running : Promise.resolve()
	}

	// `changes` ended or never run.
	private settle(changes: readonly Queued[]): void {
		const waited = this.waiting()

		for (const queued of changes) this.unsettled.delete(queued)

		if (waited && !this.waiting()) this.notify()
	}

	private savingChanged(): void {
		const phase = this.phase
		const saving = this.holds.size > 0

		if (phase.kind === "editing" && phase.saving !== saving) this.set({ ...phase, saving })
	}

	// Starts the editor ahead of a change about to come (the first key typed into a field: its edit commits later).
	warm(): void {
		if (this.phase.kind === "view") void this.start()
	}

	// The session once the editor has the document (now, or when it is starting, once started); null when it does not
	// (it failed, was poisoned or closed). Never starts it.
	started(): Promise<PdfEditSessionModel | null> {
		const settled = (phase: PdfEditPhase): PdfEditSessionModel | null | undefined =>
			phase.kind === "editing" ? phase.session : phase.kind === "starting" ? undefined : null
		const now = settled(this.phase)

		if (now !== undefined) return Promise.resolve(now)

		return new Promise(resolve => {
			const unsubscribe = this.subscribe(() => {
				const next = settled(this.phase)

				if (next === undefined) return

				unsubscribe()
				resolve(next)
			})
		})
	}

	// Runs `apply` on the session when the editor already has the document; never starts it.
	withSession(apply: (session: PdfEditSessionModel) => void): void {
		if (this.phase.kind === "editing") apply(this.phase.session)
	}

	retry(): void {
		if (this.phase.kind === "failed" || this.phase.kind === "reopenFailed") void this.start()
	}

	private async start(): Promise<void> {
		const generation = ++this.generation
		const started = performance.now()
		const reopen = this.reopen

		this.set({ kind: "starting" })

		const opened = await (reopen === null ? this.open(generation) : this.openOn(generation, reopen.open, reopen.facts)).catch(
			(error: unknown) => {
				log.warn("pdf", "the editor did not start", { error })

				return null
			}
		)

		if (generation !== this.generation) {
			void opened?.engine.close()

			return
		}

		if (opened === null) {
			// A retry of a reopen keeps the changes made since the save for the next one.
			if (reopen === null) {
				this.drop()
				this.set({ kind: "failed" })
			} else this.set({ kind: "reopenFailed" })

			return
		}

		const startedMs = performance.now() - started

		this.reopen = null
		log.info("pdf", "editor ready", { startedMs: Math.round(startedMs) })
		this.set({ kind: "editing", ...opened, startedMs, respawned: reopen !== null, saving: this.holds.size > 0 })

		if (this.holds.size === 0) this.drain(opened.session)
	}

	private async open(generation: number): Promise<Opened> {
		const file = this.file

		if (file === null) throw new Error("no file to edit")

		const [engine, facts] = await Promise.all([this.deps.open(file, this.accepted, this.onPoisoned(generation)), this.facts()])

		return this.ready(engine, facts)
	}

	private async openOn(generation: number, open: PdfEngineOpener, facts: KeptFacts): Promise<Opened> {
		return this.ready(await open(this.accepted, this.onPoisoned(generation)), facts)
	}

	private onPoisoned(generation: number): (message: string) => void {
		return () => {
			if (generation === this.generation) this.poisoned()
		}
	}

	// The session on an opened engine (closed when it cannot be had). The document's restrictions are the engine's
	// reading of the file it opened, with the password it holds (a protection a save changed included).
	private async ready(engine: PdfEngine, { outline, ...facts }: KeptFacts): Promise<Opened> {
		try {
			if (engine.opened.status !== "open") throw new Error("the editor could not unlock the document")

			const permissions = engineDocumentPermissions(engine.opened)
			const state = await engine.client.call("state", {})
			const document = MupdfPdfDocument.open(engine.client, {
				pageCount: state.pageCount,
				tileSize: this.deps.mobile ? PDF_TILE_MOBILE : PDF_TILE_DESKTOP,
				facts: { ...facts, outline: outline ?? null, permissions }
			})

			return {
				engine,
				session: new PdfEditSessionModel(
					engine.client,
					// A next revision reads its outline from the engine once a view wants it.
					outline === undefined ? document.next([], state.pageCount, true) : document,
					state,
					() => {
						this.deps.onMissingGlyphs?.()
					}
				)
			}
		} catch (error) {
			void engine.close()

			throw error
		}
	}

	// Changes that will not run now: each waiting one's caller hears it.
	private drop(): void {
		const dropped = this.queue.splice(0)

		for (const queued of dropped) queued.dropped?.()

		this.settle(dropped)
	}

	// Changes run one after another; one the engine refuses is reported and the next runs.
	private drain(session: PdfEditSessionModel): void {
		const changes = this.queue

		this.queue = []

		for (const queued of changes) {
			this.running = this.running
				.then(() => queued.change(session))
				.then(
					() => {
						this.settle([queued])
					},
					(error: unknown) => {
						this.settle([queued])
						this.deps.onChangeFailed(error)
					}
				)
		}
	}

	private poisoned(): void {
		this.generation++
		this.reopen = null
		this.drop()
		// Those running went with the engine.
		this.unsettled.clear()
		this.set({ kind: "poisoned" })
	}

	// The viewer is there (again: effects run twice in development).
	attach(): void {
		this.disposed = false
	}

	// The viewer was closed: the engine goes with it, and a change made on the way out is dropped.
	dispose(): void {
		this.disposed = true
		this.close()
	}

	// Back to the viewer: the engine closes with whatever is unsaved (Discard).
	close(): void {
		const phase = this.phase

		this.generation++
		this.reopen = null
		this.holds.clear()
		this.drop()
		this.unsettled.clear()

		if (phase.kind === "editing") void phase.engine.close()

		this.set({ kind: "view" })
	}

	// The engine is replaced by a fresh one on the file a save made (its heap returns to the working set; the history
	// starts again), opened by `open`, which reads the new file. True once it has the document; false when it did not
	// open (the phase says "reopenFailed", and a retry opens it again) or the editor went meanwhile.
	async respawn(open: PdfEngineOpener): Promise<boolean> {
		const phase = this.phase

		if (phase.kind !== "editing") return false

		const generation = ++this.generation
		const { facts } = phase.session.getSnapshot().document
		// The bookmarks may have changed since the viewer read them: the fresh engine reads the saved file's.
		const kept = { info: facts.info, signatures: facts.signatures }

		void phase.engine.close()

		const opened = await this.openOn(generation, open, kept).catch((error: unknown) => {
			log.warn("pdf", "the editor did not open the saved file", { error })

			return null
		})

		if (generation !== this.generation) {
			void opened?.engine.close()

			return false
		}

		if (opened === null) {
			this.reopen = { open, facts: kept }
			this.set({ kind: "reopenFailed" })

			return false
		}

		this.set({ kind: "editing", ...opened, startedMs: phase.startedMs, respawned: true, saving: this.holds.size > 0 })

		if (this.holds.size === 0) this.drain(opened.session)

		return true
	}
}
