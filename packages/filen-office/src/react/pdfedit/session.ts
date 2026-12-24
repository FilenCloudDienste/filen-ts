import type { PdfCommandResult, PdfEditState, PdfWidgetSummary } from "../../core/pdfedit/state"
import { TEXT_LAYOUT_STALE } from "../../dom/pdfedit/annotations/textAppearance"
import { PdfEngineError } from "../../dom/pdfedit/client"
import type { PdfTextLayoutCommand } from "../../dom/pdfedit/commands/annotations"
import type { PdfCommandArgs, PdfCommandName } from "../../dom/pdfedit/commands/index"
import { PDF_STEP_WIDGET_PAGES, type PdfCommandOp, type PdfSaveEnded } from "../../dom/pdfedit/protocol"
import { MupdfPdfDocument, type PdfEditEngine } from "./mupdfDocument"

// An editing session on the page, headless: the engine's snapshot of the document, the widgets of the pages shown, and
// the document revision the page column draws. Every change goes through the engine (one at a time, in order); its
// answer brings the next snapshot and the touched pages' widgets, and the next document revision redraws exactly those
// pages. A view subscribes (useSyncExternalStore: subscribe / getSnapshot).

export interface PdfEditSnapshot {
	readonly document: MupdfPdfDocument
	readonly state: PdfEditState
	// Widgets of the pages read so far, by 0-based page.
	readonly widgets: ReadonlyMap<number, readonly PdfWidgetSummary[]>
	// Changes sent and not yet answered.
	readonly pending: number
	// The pages the change that made this revision of the document touched (every page after a save that started a
	// new history), for a view that reads more of a page than its rendering (its annotations).
	readonly touched: readonly number[]
}

// Commands that can change the outline: bookmark edits, a deletion (bookmarks of deleted pages go) and pages inserted
// from another file (its bookmarks come with them).
function changesOutline(command: PdfCommandName): boolean {
	return command.startsWith("outline.") || command === "pages.delete" || command === "pages.insertFrom"
}

// Commands with a text layout that leave the text as it was.
const KEEPS_TEXT: ReadonlySet<PdfTextLayoutCommand> = new Set(["annotations.style", "annotations.resize"])

export class PdfEditSessionModel {
	readonly engine: PdfEditEngine
	// Told once new or changed text went into the document with characters no font here can draw. dispatchText tells it;
	// so does who lays text out for a command of its own.
	readonly onMissingGlyphs: (() => void) | undefined
	private snapshot: PdfEditSnapshot
	// A command that can change the outline ran: an undo or redo may change it too.
	private outlineChanged = false
	// The gesture whose steps so far were applied, and the pages they touched.
	private gesture: { readonly id: string; readonly pages: Set<number> } | null = null
	private readonly listeners = new Set<() => void>()
	// Pages whose widgets were asked for (answered or not).
	private readonly asked = new Set<number>()
	// Pages whose widgets are held, least recently read or shown first: an undo or redo reads again the latest of them
	// (the pages shown), so a shown page never goes without widgets and the cost stays bounded.
	private readonly held = new Set<number>()
	private wanted: number[] = []
	private flushing = false

	constructor(engine: PdfEditEngine, document: MupdfPdfDocument, state: PdfEditState, onMissingGlyphs?: () => void) {
		this.engine = engine
		this.onMissingGlyphs = onMissingGlyphs
		this.snapshot = { document, state, widgets: new Map(), pending: 0, touched: [] }
	}

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener)

		return () => {
			this.listeners.delete(listener)
		}
	}

	getSnapshot = (): PdfEditSnapshot => this.snapshot

	private set(next: PdfEditSnapshot): void {
		// Restrictions the owner password lifted no longer hold for printing either.
		this.snapshot = next.state.restrictions.owner ? { ...next, document: next.document.unrestricted() } : next

		for (const listener of this.listeners) listener()
	}

	private pending(delta: number): void {
		this.set({ ...this.snapshot, pending: this.snapshot.pending + delta })
	}

	// The answer to a pending change: a newer snapshot replaces the held one, and the touched pages' widgets theirs.
	private apply(result: PdfCommandResult, outline: boolean): void {
		const current = this.snapshot
		const widgets = new Map(current.widgets)

		const answered = new Set(result.widgets.map(entry => entry.page))

		for (const page of result.pages) {
			if (!answered.has(page)) {
				widgets.delete(page)
				this.asked.delete(page)
				this.held.delete(page)
			}
		}

		for (const entry of result.widgets) {
			widgets.set(entry.page, entry.widgets)
			this.hold(entry.page)
		}

		// Pages past a shortened document's end hold nothing.
		if (result.state.pageCount < current.state.pageCount) {
			for (const page of this.held) {
				if (page >= result.state.pageCount) {
					widgets.delete(page)
					this.asked.delete(page)
					this.held.delete(page)
				}
			}
		}

		this.set({
			document: current.document.next(result.pages, result.state.pageCount, outline),
			state: result.state.revision >= current.state.revision ? result.state : current.state,
			widgets,
			pending: current.pending - 1,
			touched: result.pages
		})
	}

	private hold(page: number): void {
		this.held.delete(page)
		this.held.add(page)
	}

	// The pages a change of the whole document answers widgets for: the latest read or shown; the others are read again when they show.
	private shown(): number[] {
		return Array.from(this.held).slice(-PDF_STEP_WIDGET_PAGES)
	}

	// `refused`: what to show after a change that failed, null when nothing changed.
	private async run(
		call: () => Promise<PdfCommandResult>,
		outline: boolean,
		refused?: () => Promise<PdfCommandResult | null>
	): Promise<PdfCommandResult> {
		this.pending(1)

		let result: PdfCommandResult

		try {
			result = await call()
		} catch (error) {
			const after = refused === undefined ? null : await refused()

			if (after === null) this.pending(-1)
			else this.apply(after, outline)

			throw error
		}

		// Its state shows with it no longer pending.
		this.apply(result, outline)

		return result
	}

	// One command as one undo step; a gesture's steps share `op.id`, the last with `final`. `transfer` moves buffers in
	// `args` to the engine instead of copying them: the caller must not read them afterwards.
	dispatch<K extends PdfCommandName>(
		command: K,
		args: PdfCommandArgs[K],
		op?: PdfCommandOp,
		transfer?: Transferable[]
	): Promise<PdfCommandResult> {
		const outline = changesOutline(command)

		if (outline) this.outlineChanged = true

		const send = (): Promise<PdfCommandResult> =>
			this.engine.call("dispatch", { command, args, ...(op === undefined ? {} : { op }), pages: this.shown() }, transfer)

		return op === undefined
			? this.run(send, outline)
			: this.run(
					() => this.step(op, send),
					outline,
					() => this.rolledBack(op)
				)
	}

	// A gesture's step, its touched pages kept while the gesture goes on.
	private async step(op: PdfCommandOp, send: () => Promise<PdfCommandResult>): Promise<PdfCommandResult> {
		const result = await send()

		if (op.final) {
			this.gesture = null

			return result
		}

		if (this.gesture?.id !== op.id) this.gesture = { id: op.id, pages: new Set() }

		for (const page of result.pages) this.gesture.pages.add(page)

		return result
	}

	// A refused step takes its gesture's earlier ones back: the pages they touched as the engine now has them. Null when
	// there were none, or the engine does not answer.
	private async rolledBack(op: PdfCommandOp): Promise<PdfCommandResult | null> {
		const { gesture } = this

		if (gesture?.id !== op.id) return null

		this.gesture = null

		const held = this.shown().filter(page => gesture.pages.has(page))

		try {
			const [state, widgets] = await Promise.all([this.engine.call("state", {}), this.engine.call("widgets", { pages: held })])

			return { pages: [...gesture.pages], state, widgets }
		} catch {
			return null
		}
	}

	// A command that makes or changes text boxes, their text laid out first where embedded fonts draw it
	// (annotationTextPrepare). A layout another change overtook between the two is made again once. `transfer` moves
	// buffers of `args` with a command that takes no layout (one that does keeps them for that retry).
	dispatchText<K extends PdfTextLayoutCommand>(
		command: K,
		args: PdfCommandArgs[K],
		transfer?: Transferable[]
	): Promise<PdfCommandResult> {
		return this.laidOutDispatch(command, args, transfer, true)
	}

	private async laidOutDispatch<K extends PdfTextLayoutCommand>(
		command: K,
		args: PdfCommandArgs[K],
		transfer: Transferable[] | undefined,
		retry: boolean
	): Promise<PdfCommandResult> {
		const prepared = await this.engine.call("annotationTextPrepare", { command, args })

		if (prepared === null) return this.dispatch(command, args, undefined, transfer)

		const { missing, ...layout } = prepared

		try {
			const result = await this.dispatch(command, { ...args, layout }, undefined, [layout.bytes.buffer])

			if (missing && !KEEPS_TEXT.has(command)) this.onMissingGlyphs?.()

			return result
		} catch (error) {
			if (retry && error instanceof PdfEngineError && error.message === TEXT_LAYOUT_STALE)
				return this.laidOutDispatch(command, args, transfer, false)

			throw error
		}
	}

	// `steps` back at once (one rebuild at most where the journal cannot take them back).
	undo(steps?: number): Promise<PdfCommandResult> {
		return this.run(
			() => this.engine.call("undo", { ...(steps === undefined ? {} : { steps }), pages: this.shown() }),
			this.outlineChanged
		)
	}

	redo(): Promise<PdfCommandResult> {
		return this.run(() => this.engine.call("redo", { pages: this.shown() }), this.outlineChanged)
	}

	// A snapshot from a request that is not a change (new protection chosen, owner rights unlocked).
	refresh(state: PdfEditState): void {
		if (state.revision >= this.snapshot.state.revision) this.set({ ...this.snapshot, state })
	}

	// A placed certificate signature that was not signed or not kept goes (signDiscard).
	discardSignature(): Promise<PdfCommandResult> {
		return this.run(() => this.engine.call("signDiscard", { pages: this.shown() }), false)
	}

	// The widgets of these pages, read once each (batched). A view calls it whenever its page shows: a held page is not
	// read again, only marked as the latest shown.
	want(pages: readonly number[]): void {
		for (const page of pages) {
			if (this.held.has(page)) {
				this.hold(page)
			} else if (!this.asked.has(page)) {
				this.asked.add(page)
				this.wanted.push(page)
			}
		}

		if (!this.flushing && this.wanted.length > 0) {
			this.flushing = true
			queueMicrotask(() => {
				void this.flush()
			})
		}
	}

	private async flush(): Promise<void> {
		const pages = this.wanted

		this.wanted = []
		this.flushing = false

		const read = await this.engine.call("widgets", { pages }).catch(() => null)

		if (read === null) {
			for (const page of pages) this.asked.delete(page)

			return
		}

		const widgets = new Map(this.snapshot.widgets)

		for (const entry of read) {
			widgets.set(entry.page, entry.widgets)
			this.hold(entry.page)
		}

		this.set({ ...this.snapshot, widgets })
	}

	// A save ended: its snapshot; a new history (the written file opened in place) redraws every page.
	saved(ended: PdfSaveEnded): void {
		const current = this.snapshot

		if (ended.history === "kept") {
			this.set({ ...current, state: ended.state })

			return
		}

		const all = Array.from({ length: ended.state.pageCount }, (_, index) => index)

		this.asked.clear()
		this.held.clear()
		this.set({
			// The written file opened in place: its objects (the pages an outline read before refers to) are its own.
			document: current.document.next(all, ended.state.pageCount, true),
			state: ended.state,
			widgets: new Map(),
			pending: current.pending,
			touched: all
		})
	}
}
