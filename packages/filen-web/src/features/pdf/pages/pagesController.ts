import type { TFunction } from "i18next"
import type { AnyFile } from "@filen/sdk-rs"
import { deleteOrder, isIdentityOrder, moveBeforeOrder, rangesToPages, shiftOrder } from "@filen/office/core/pdfedit/pageOrder"
import type { PageRange } from "@filen/office/core/pdfedit/pageRanges"
import { preparedPassword } from "@filen/office/core/pdfedit/security"
import type { PdfCommandResult, PdfMemoryProfile, PdfPageImageFormat, PdfPageMarks, PdfReduceLevel } from "@filen/office/core/pdfedit"
import type { CropMargins, CropRect, CropScope } from "@filen/office/core/pdfedit/crop"
import {
	createSyncRangeBuffer,
	PdfEngineError,
	serveSyncRange,
	type PdfByteChannel,
	type PdfEngineArgs,
	type PdfExtractBegun
} from "@filen/office/dom/pdfedit"
import type { PdfEditSessionModel } from "@filen/office/react/pdfedit"
import { BLOCK_BYTES } from "@filen/shared/videos"
import type { DriveItem } from "@/features/drive/lib/item"
import type { PreviewAccessMode } from "@/features/preview/lib/accessMode"
import type { PdfEngine } from "@/features/pdf/session/engineWorker"
import type { PdfChange, PdfChangeKind } from "@/features/pdf/session/swap"
import { checkHeldOutput, serveHeldOutput, uploadHeldOutput } from "@/features/pdf/save/pdfSave"
import { followPages, pagePositions } from "@/features/pdf/pages/followPages"
import { actionPages, pageChangeAnnouncement, remapSelection, type PageChange } from "@/features/pdf/pages/organise.logic"
import { extractSuffix, type CopySuffix } from "@/features/pdf/pages/names"
import { openSyncRange, syncRangeSlots } from "@/lib/media/syncRange"
import type { ActionOutcome } from "@/lib/actions/outcome"
import { log } from "@/lib/log"
import { singleOrCountKey } from "@/lib/i18n"

// The pages rail's and Organise grid's state (stable page ids, the current page, the selection, the live region's
// sentence, thumbnails to draw again), and the page operations the tools run: each change one engine command through
// the editor session (started on first use), on the pages it was asked for, wherever they are once it runs; new files
// of pages (split, one file per page) made one at a time in the engine, checked by a verifying engine and uploaded
// beside the PDF; extracted pages opened as a new unsaved document (a draft: a second editing engine reads it from the
// first one's heap; saved as a copy beside the PDF, or dropped); and second PDFs read for inserting through their own
// sync range channel (from the drive, or a file on this device read in slices). A view subscribes
// (useSyncExternalStore).

export interface PdfPagesView {
	// Per page, an id kept across moves (a moved page keeps its thumbnail).
	readonly ids: readonly string[]
	// 0-based.
	readonly current: number
	readonly selected: ReadonlySet<number>
	// The page last chosen or toggled, or a range's first: where a range extends from (rangeAnchor).
	readonly anchor: string | null
	readonly announcement: string
	// Ids whose thumbnails are to be drawn again.
	readonly changed: readonly string[]
	// The tags notice is due (shown once per session).
	readonly taggedNotice: boolean
	// A second PDF asks for its password.
	readonly password: { readonly attempt: "initial" | "retry" } | null
	// New files being saved: done of all.
	readonly progress: { readonly done: number; readonly count: number } | undefined
	// The crop drawn on a page (points, as the view shows the page), null before one is drawn.
	readonly crop: PdfCropDraft | null
	// What the crop bar has chosen, kept apart from the crop drawn (chosen before one is, too).
	readonly cropOptions: PdfCropOptions
	// A change of the pages was asked for and has not ended: the page shown may be about to turn or move.
	readonly changing: boolean
	// The extracted pages open as a new document, null when none is.
	readonly draft: PdfDraft | null
}

// Extracted pages as a new document, saved nowhere yet: the engine that made it holds its bytes (the one copy) and
// serves them to the draft's own editing engine until the draft is saved (as a copy beside the PDF) or dropped.
export interface PdfDraft {
	readonly id: number
	readonly size: number
	readonly pageCount: number
	// The new file's name: the PDF's with this suffix ("report (pages 3-5).pdf").
	readonly suffix: CopySuffix
	// What the new document opens with (undefined: it is not encrypted).
	readonly password: string | undefined
	// Opens the draft's editing engine (again after a failed start).
	readonly open: (onPoisoned: (message: string) => void) => Promise<PdfEngine>
}

// A crop being drawn: its page, the page's box and the crop in points, as the view shows the page, and the view's turn
// it was drawn in.
export interface PdfCropDraft {
	readonly page: number
	readonly bounds: CropRect
	readonly rect: CropRect
	readonly viewRotation: number
}

// The crop bar's choices: the pages, the text of a typed range, and whether what lies outside is deleted too.
export interface PdfCropOptions {
	readonly scope: CropScope["kind"]
	readonly range: string
	readonly removeOutside: boolean
}

export const PDF_CROP_DEFAULTS: PdfCropOptions = { scope: "current", range: "", removeOutside: false }

// A second PDF to insert.
export type PdfInsertSource = { readonly kind: "drive"; readonly file: AnyFile } | { readonly kind: "device"; readonly file: File }

// A new file to make: its pages (1-based ranges) and the suffix its name gets.
export interface PdfCopyFile {
	readonly ranges: readonly PageRange[]
	readonly suffix: CopySuffix
}

export type PdfCopyWrite = (
	content: { readonly port: MessagePort; readonly size: number },
	suffix: CopySuffix
) => Promise<{ outcome: ActionOutcome<DriveItem>; name: string } | null>

// Uploads a file that is not a PDF beside it (a page drawn as a picture), named "<name> (<suffix>).<extension>".
export type PdfFileWrite = (
	blob: Blob,
	extension: string,
	suffix: CopySuffix
) => Promise<{ outcome: ActionOutcome<DriveItem>; name: string } | null>

// How a smaller copy ended.
export type PdfReduceOutcome = "saved" | "notSmaller" | "failed"

const PAGE_IMAGE_TYPES: Readonly<Record<PdfPageImageFormat, { readonly extension: string; readonly mime: string }>> = {
	png: { extension: "png", mime: "image/png" },
	jpeg: { extension: "jpg", mime: "image/jpeg" }
}

// Where pages move: so many places on (back when negative) as one block, or before the page now at `before` (the page
// count: to the end).
export type PdfPageMove = { readonly by: number } | { readonly before: number }

// What the controller works with, bound by the viewer on every render.
export interface PdfPagesHost {
	readonly t: TFunction<"preview">
	// Runs a change on the editor session (starting the editor first; a failure is reported by the host); `dropped` runs
	// instead when it never will (the editor did not start). "read": it changes nothing in this PDF ("change" otherwise).
	readonly edit: (change: PdfChange, dropped?: () => void, kind?: PdfChangeKind) => void
	readonly access: PreviewAccessMode
	// The password the PDF was opened with (memory only), undefined without one.
	readonly password: () => string | undefined
	readonly memory: () => PdfMemoryProfile
	readonly openVerifier: (channel: PdfByteChannel, password: string | undefined) => Promise<PdfEngine>
	// Opens an editing engine on a new document another engine serves (a draft).
	readonly openEditor: (
		channel: PdfByteChannel,
		password: string | undefined,
		onPoisoned: (message: string) => void
	) => Promise<PdfEngine>
	// Uploads a new file beside the PDF (writeEditedCopy).
	readonly write: PdfCopyWrite
	readonly writeFile: PdfFileWrite
	readonly fileSize: number
	readonly onCopied: (names: readonly string[], items: readonly DriveItem[]) => void
	// A smaller copy was saved: its name, its size and the size of the file it was made from (bytes).
	readonly onReduced: (name: string, item: DriveItem, size: number, original: number) => void
	readonly onFailed: (
		key:
			| "previewPdfExtractFailed"
			| "previewPdfSplitFailed"
			| "previewPdfPagesInsertFileFailed"
			| "previewPdfPagesInsertImageFailed"
			| "previewPdfPagesLastPage"
			| "previewPdfOverBudget"
			| "previewPdfReduceFailed"
			| "previewPdfReduceNotSmaller"
			| "previewPdfExportImagesFailed"
	) => void
}

// The engine refused a change that would grow the document past what this browser edits.
function overBudget(error: unknown): boolean {
	return error instanceof PdfEngineError && error.failure === "overBudget"
}

// The largest picture inserted as a page (bytes).
export const PDF_INSERT_IMAGE_MAX_BYTES = 64 * 1024 * 1024

let nextId = 0
let nextDraft = 0

function newIds(count: number): string[] {
	return Array.from({ length: count }, () => `p${String(++nextId)}`)
}

// Per page of the result, the old index it came from (-1: new).
function insertFrom(count: number, at: number, added: number): number[] {
	const from = Array.from({ length: count }, (_, index) => index)

	from.splice(at, 0, ...Array.from({ length: added }, () => -1))

	return from
}

function duplicateFrom(count: number, pages: readonly number[]): number[] {
	const duplicated = new Set(pages)
	const from: number[] = []

	for (let page = 0; page < count; page++) {
		from.push(page)

		if (duplicated.has(page)) from.push(-1)
	}

	return from
}

interface HeldChannel {
	readonly channel: PdfByteChannel
	close(): void
}

// A file on this device served to the engine in slices (never read whole on the page).
function deviceChannel(file: File): HeldChannel {
	const buffer = createSyncRangeBuffer(syncRangeSlots(), BLOCK_BYTES)
	const { port1, port2 } = new MessageChannel()
	const lifetime = new AbortController()

	serveSyncRange(
		buffer,
		port2,
		{
			length: file.size,
			read: (start, end) =>
				file
					.slice(start, end)
					.arrayBuffer()
					.then(bytes => new Uint8Array(bytes))
		},
		{
			lifetime: lifetime.signal,
			readAhead: 2,
			onReaderClose: () => {
				lifetime.abort()
			}
		}
	)

	return {
		channel: { buffer, port: port1, length: file.size },
		close: () => {
			lifetime.abort()
			port2.close()
		}
	}
}

export class PdfPagesController {
	private host: PdfPagesHost | null = null
	private navigator: ((index: number) => void) | null = null
	// The current page was chosen (in the rail, by a page change) rather than scrolled to.
	private chosen = false
	// The selection changed in this task: a page chosen with it keeps it.
	private extended = false
	private view: PdfPagesView = {
		ids: [],
		current: 0,
		selected: new Set(),
		anchor: null,
		announcement: "",
		changed: [],
		taggedNotice: false,
		password: null,
		progress: undefined,
		crop: null,
		cropOptions: PDF_CROP_DEFAULTS,
		changing: false,
		draft: null
	}
	// Ends the open draft: whether it was saved.
	private draftEnd: ((saved: boolean) => void) | null = null
	private readonly listeners = new Set<() => void>()
	// Page changes asked for and not ended.
	private changes = 0
	// Changes of the page count at the engine, their ids not moved yet, and the count the view showed meanwhile.
	private counting = 0
	private shownCount: number | null = null
	// Ids to redraw asked for meanwhile, of another change too (an undo waits for no other).
	private uncounted: string[] = []
	private taggedShown = false
	private passwordAnswer: ((password: string | null) => void) | null = null
	// Channels of the second PDFs the engine holds open, closed with the session they belong to.
	private sources: { readonly session: PdfEditSessionModel; readonly channel: HeldChannel }[] = []

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener)

		return () => {
			this.listeners.delete(listener)
		}
	}

	getSnapshot = (): PdfPagesView => this.view

	private set(patch: Partial<PdfPagesView>): void {
		this.view = { ...this.view, ...patch }

		for (const listener of this.listeners) listener()
	}

	bind(host: PdfPagesHost): void {
		this.host = host
	}

	// How the viewer shows a page (0-based), set by the viewer while it shows the document.
	setNavigator(navigate: ((index: number) => void) | null): void {
		this.navigator = navigate
	}

	private navigate(index: number): void {
		this.navigator?.(index)
	}

	// Brings a page into view for a tool's list (a redaction mark), the rail's selection left as it is.
	show(index: number): void {
		this.navigate(index)
	}

	// The document's page count as the view shows it: ids follow it (new ones when it changed some other way than
	// through this controller, an undo or redo). The session shows a change of this controller's before its ids moved:
	// they are left to it.
	sync(count: number): void {
		if (this.counting > 0) {
			this.shownCount = count

			return
		}

		if (this.view.ids.length === count) return

		this.set({
			ids: newIds(count),
			selected: new Set([...this.view.selected].filter(page => page < count)),
			current: Math.min(this.view.current, Math.max(0, count - 1)),
			// The pages changed (the ids first made say nothing about them).
			...(this.view.ids.length === 0 ? {} : { crop: null })
		})
	}

	// The editor's session ended or changed (a new engine): the second PDFs it held are gone with it.
	sessionChanged(session: PdfEditSessionModel | null): void {
		const keep = this.sources.filter(source => source.session === session)

		for (const source of this.sources) if (source.session !== session) source.channel.close()

		this.sources = keep

		// Without the editor the file's own pages show again, as they were before its changes.
		if (session === null) this.setCrop(null)
	}

	// The viewer is gone (after its engines were closed): the open draft ends unsaved and every second PDF's channel is
	// released.
	dispose(): void {
		this.closeDraft(false)
		this.sessionChanged(null)
	}

	setCurrent(index: number): void {
		this.chosen = false

		if (index !== this.view.current) this.set({ current: index })
	}

	// The page the viewer shows most of. A page just chosen in the rail stays current while it is still in view: near
	// the end of a document the view cannot bring it to the top, so another page shows more of itself.
	viewerPage(index: number, visible: (page: number) => boolean): void {
		if (this.chosen && index !== this.view.current && visible(this.view.current)) return

		this.setCurrent(index)
	}

	// The selection as the rail or the grid changed it (a range or a toggle, which may make its page the current one).
	select(selected: ReadonlySet<number>): void {
		this.extended = true
		this.set({ selected })
		queueMicrotask(() => {
			this.extended = false
		})
	}

	// A thumbnail chosen: it becomes the current page, alone unless the selection was just extended to it (Shift with a
	// click or an arrow).
	choose(index: number): void {
		const extended = this.extended

		const kept = extended && this.view.selected.has(index)

		this.extended = false
		this.chosen = true
		this.set({
			current: index,
			selected: kept ? this.view.selected : new Set(),
			// A range extended keeps where it started.
			anchor: kept ? this.view.anchor : (this.view.ids[index] ?? null)
		})
		this.navigate(index)
	}

	// Where ranges extend from: the page one started at, or one toggled.
	setAnchor(index: number): void {
		this.set({ anchor: this.view.ids[index] ?? null })
	}

	// While a change of the page count is under way they wait for it. Its own pages come here under the ids from before
	// it, which are off by the pages it added or removed: all of them pages it redraws itself.
	invalidate(ids: readonly string[]): void {
		if (this.counting > 0) this.uncounted.push(...ids)
		else if (ids.length > 0) this.set({ changed: ids })
	}

	setCrop(crop: PdfCropDraft | null): void {
		if (crop !== this.view.crop) this.set({ crop })
	}

	setCropOptions(cropOptions: PdfCropOptions): void {
		this.set({ cropOptions })
	}

	// The crop tool closed: nothing of it carries over to the next crop.
	endCrop(): void {
		this.set({ crop: null, cropOptions: PDF_CROP_DEFAULTS })
	}

	dismissTagged(): void {
		this.set({ taggedNotice: false })
	}

	answerPassword(password: string | null): void {
		const answer = this.passwordAnswer

		this.passwordAnswer = null
		this.set({ password: null })
		answer?.(password)
	}

	// The pages a page action applies to: the selection, or the current page.
	targets(): number[] {
		return actionPages(this.view.selected, this.view.current)
	}

	// After a change: ids moved with their pages (`from`), the selection with them, the touched pages' thumbnails
	// redrawn, the sentence for the live region, the tags notice once. A crop drawn before it goes: its page may have
	// turned, moved or gone.
	private changed(result: PdfCommandResult, from: readonly number[], change: PageChange, current?: number): void {
		const fresh = newIds(from.length)
		const ids = from.map((old, index) => (old >= 0 ? (this.view.ids[old] ?? fresh[index] ?? "") : (fresh[index] ?? "")))
		const redrawn = new Set(result.pages.map(page => ids[page]).concat(this.uncounted))
		const changed = ids.filter(id => redrawn.has(id))
		const host = this.host
		const tagged = result.state.tagged && !this.taggedShown

		this.uncounted = []

		if (tagged) this.taggedShown = true
		if (current !== undefined) this.chosen = true

		this.set({
			ids,
			selected: remapSelection(this.view.selected, from),
			changed,
			current: current ?? Math.min(this.view.current, Math.max(0, ids.length - 1)),
			announcement: host === null ? "" : pageChangeAnnouncement(host.t, change),
			crop: null,
			...(tagged ? { taggedNotice: true } : {})
		})
	}

	private run(change: PdfChange, dropped?: () => void, kind?: PdfChangeKind): void {
		this.host?.edit(this.onAnswered(change), dropped, kind)
	}

	// `change` once an undo or redo sent straight to the session is answered, as it waits for no change: the pages it adds
	// or removes are numbered anew here first, so page numbers from before it are not taken for theirs.
	private onAnswered(change: PdfChange): PdfChange {
		return session => (session.getSnapshot().pending > 0 ? this.answered(session).then(() => change(session)) : change(session))
	}

	private answered(session: PdfEditSessionModel): Promise<void> {
		return new Promise(resolve => {
			const unsubscribe = session.subscribe(() => {
				const { pending, state } = session.getSnapshot()

				if (pending > 0) return

				unsubscribe()
				this.sync(state.pageCount)
				resolve()
			})
		})
	}

	// A tool's change, asked for now: it runs on the pages its page numbers mean now, wherever the changes before it take
	// them, and ends without being made when its page is gone by then (its commands reject for it to clean up).
	follow(change: PdfChange): PdfChange {
		return this.onAnswered(followPages(change, this.view.ids, () => this.view.ids))
	}

	// Where pages numbered now stand when it is asked later, those gone left out. Throws when an undo or redo numbered
	// the pages anew meanwhile.
	private later(): (pages: readonly number[]) => number[] {
		const asked = this.view.ids

		return pages => {
			const at = pagePositions(asked, this.view.ids)

			return at === null ? [...pages] : pages.map(at).filter(page => page !== null)
		}
	}

	// Sends a command that changes the page count and moves the ids with it (`from`: per page of the result, the old
	// index it came from) before the view's own count can replace them. A null answer: nothing was made.
	private async recount(
		session: PdfEditSessionModel,
		send: () => Promise<PdfCommandResult | null>,
		from: (count: number) => readonly number[],
		change: PageChange,
		current?: number
	): Promise<boolean> {
		const { pageCount } = session.getSnapshot().state

		this.counting++

		try {
			const result = await send()

			if (result !== null) this.changed(result, from(pageCount), change, current)

			return result !== null
		} finally {
			this.counting--

			if (this.counting === 0) {
				const shown = this.shownCount
				const uncounted = this.uncounted

				this.shownCount = null
				this.uncounted = []

				if (shown !== null) this.sync(shown)

				// Nothing was made: no change of the ids has taken them.
				this.invalidate(uncounted)
			}
		}
	}

	// Runs a change that turns, moves, adds, removes or crops pages, which may wait for the editor (its start, a save).
	private runChange(change: PdfChange): void {
		const host = this.host

		if (host === null) return

		const ended = (): void => {
			this.changes--

			if (this.changes === 0) this.set({ changing: false })
		}

		this.changes++

		if (!this.view.changing) this.set({ changing: true })

		const answered = this.onAnswered(change)

		host.edit(session => answered(session).finally(ended), ended)
	}

	rotate(pages: readonly number[], degrees: 90 | -90): void {
		const now = this.later()

		this.runChange(async session => {
			const turned = now(pages)

			if (turned.length === 0) return

			const result = await session.dispatch("pages.rotate", { pages: turned, degrees })

			this.changed(
				result,
				this.view.ids.map((_, index) => index),
				{ kind: "rotated", pages: turned }
			)
		})
	}

	remove(pages: readonly number[]): void {
		if (pages.length >= this.view.ids.length) {
			this.host?.onFailed("previewPdfPagesLastPage")

			return
		}

		const now = this.later()

		this.runChange(async session => {
			await this.removeNow(session, now(pages))
		})
	}

	private async removeNow(session: PdfEditSessionModel, pages: readonly number[]): Promise<void> {
		if (pages.length === 0) return

		if (pages.length >= session.getSnapshot().state.pageCount) {
			this.host?.onFailed("previewPdfPagesLastPage")

			return
		}

		await this.recount(
			session,
			() => session.dispatch("pages.delete", { pages }),
			count => deleteOrder(count, pages),
			{ kind: "deleted", pages }
		)
	}

	duplicate(pages: readonly number[]): void {
		const now = this.later()

		this.runChange(async session => {
			const doubled = now(pages)

			if (doubled.length === 0) return

			await this.recount(
				session,
				() => session.dispatch("pages.duplicate", { pages: doubled }),
				count => duplicateFrom(count, doubled),
				{ kind: "duplicated", pages: doubled }
			)
		})
	}

	// Moves `pages` (keeping their relative order); nothing where they already stand there.
	move(pages: readonly number[], to: PdfPageMove): void {
		const now = this.later()
		const count = this.view.ids.length
		// The page to stand before, and those after it in its place should it be gone.
		const targets = "before" in to ? Array.from({ length: Math.max(0, count - to.before) }, (_, index) => to.before + index) : []
		const order = (): readonly number[] | null => {
			const total = this.view.ids.length
			const moving = now(pages)

			if ("by" in to) return shiftOrder(total, moving, to.by)

			const moved = moveBeforeOrder(total, moving, now(targets)[0] ?? total)

			return isIdentityOrder(moved) ? null : moved
		}

		// Nothing to do, unless a change before it is still to make room.
		if (this.changes === 0 && order() === null) return

		this.runChange(async session => {
			const next = order()

			if (next === null) return

			const moved = now(pages)
			const result = await session.dispatch("pages.move", { order: next })
			const position = next.indexOf(moved[0] ?? 0)
			const current = Math.max(0, next.indexOf(this.view.current))

			// The current page goes on being the one in view, where it now stands.
			this.changed(result, next, { kind: "moved", pages: moved, position }, current)
			this.navigate(current)
		})
	}

	// Crops `pages` by `margins` (points off each side of each page as it shows); `removeOutside` also deletes what
	// lies outside.
	crop(pages: readonly number[], margins: CropMargins, removeOutside: boolean): void {
		const now = this.later()

		this.runChange(async session => {
			const cropped = now(pages)

			if (cropped.length === 0) return

			const result = removeOutside
				? await session.dispatch("crop.removeOutside", { pages: cropped, margins })
				: await session.dispatch("crop.set", { pages: cropped, margins })

			this.cropped(result)
		})
	}

	// Crops each page to what it draws.
	cropToContent(pages: readonly number[]): void {
		const now = this.later()

		this.runChange(async session => {
			const cropped = now(pages)

			if (cropped.length > 0) this.cropped(await session.dispatch("crop.toContent", { pages: cropped, padding: 0 }))
		})
	}

	private cropped(result: PdfCommandResult): void {
		const host = this.host
		const count = result.pages.length

		this.changed(
			result,
			this.view.ids.map((_, index) => index),
			{ kind: "rotated", pages: result.pages }
		)
		this.set({
			announcement:
				host === null || count === 0
					? ""
					: host.t(singleOrCountKey(count, "previewPdfPagesCroppedSingle", "previewPdfPagesCropped"), {
							count,
							page: (result.pages[0] ?? 0) + 1
						})
		})
	}

	// Lays out page marks (a watermark, a header and footer, Bates numbers) for `pages` in the engine and adds them as
	// one step. Resolves whether they were added (a failure is the editor's to report; no page left is none).
	addMarks(pages: readonly number[], spec: PdfPageMarks): Promise<boolean> {
		if (this.host === null) return Promise.resolve(false)

		const done = Promise.withResolvers<boolean>()
		const now = this.later()

		this.run(
			async session => {
				try {
					// In document order, which numbers them.
					const marked = now(pages).sort((a, b) => a - b)

					if (marked.length === 0) {
						done.resolve(false)

						return
					}

					const { bytes, missing } = await session.engine.call("marksPrepare", { pages: marked, spec })
					const result = await session.dispatch("pageMarks.add", { pages: marked, overlay: bytes, kind: spec.kind }, undefined, [
						bytes.buffer
					])

					if (missing) session.onMissingGlyphs?.()

					this.changed(
						result,
						this.view.ids.map((_, index) => index),
						{ kind: "marked", pages: result.pages }
					)
					done.resolve(true)
				} catch (error) {
					done.resolve(false)

					throw error
				}
			},
			() => {
				done.resolve(false)
			}
		)

		return done.promise
	}

	// New pages go after the page current now, where it stands once they are added (gone by then: after the nearest page
	// left before it; none known any more: after the page current then).
	private insertAt(): () => number {
		const { ids: asked, current: after } = this.view

		return () => {
			const { ids, current } = this.view

			for (let page = after; page >= 0; page--) {
				const at = ids.indexOf(asked[page] ?? "")

				if (at !== -1) return at + 1
			}

			return asked.some(id => ids.includes(id)) ? 0 : Math.min(ids.length, current + 1)
		}
	}

	// Sends the command that adds `count` pages at `at` and shows the first of them.
	private async insert(
		session: PdfEditSessionModel,
		at: number,
		added: number,
		send: () => Promise<PdfCommandResult | null>
	): Promise<boolean> {
		const inserted = await this.recount(
			session,
			send,
			count => insertFrom(count, at, added),
			{ kind: "inserted", count: added, position: at },
			at
		)

		if (inserted) this.navigate(at)

		return inserted
	}

	insertBlank(): void {
		const position = this.insertAt()

		this.runChange(async session => {
			const at = position()

			await this.insert(session, at, 1, () => session.dispatch("pages.insertBlank", { at, count: 1 }))
		})
	}

	insertImage(file: File): void {
		if (file.size > PDF_INSERT_IMAGE_MAX_BYTES || file.size === 0) {
			this.host?.onFailed("previewPdfPagesInsertImageFailed")

			return
		}

		const position = this.insertAt()

		this.runChange(async session => {
			const bytes = new Uint8Array(await file.arrayBuffer())
			const at = position()

			// Moved to the engine, not copied (up to PDF_INSERT_IMAGE_MAX_BYTES): nothing here reads it again.
			await this.insert(session, at, 1, () =>
				session.dispatch("pages.insertImage", { at, bytes }, undefined, [bytes.buffer]).catch((error: unknown) => {
					log.warn("pdf", "inserting a picture failed", { error })
					this.host?.onFailed(overBudget(error) ? "previewPdfOverBudget" : "previewPdfPagesInsertImageFailed")

					return null
				})
			)
		})
	}

	private askPassword(attempt: "initial" | "retry"): Promise<string | null> {
		this.passwordAnswer?.(null)

		return new Promise(resolve => {
			this.passwordAnswer = resolve
			this.set({ password: { attempt } })
		})
	}

	private async openChannel(source: PdfInsertSource): Promise<HeldChannel> {
		if (source.kind === "device") return deviceChannel(source.file)

		const host = this.host

		if (host === null) throw new Error("no host")

		const handle = await openSyncRange(source.file, host.access, crypto.randomUUID())

		return {
			channel: handle.channel,
			close: () => {
				handle.close()
			}
		}
	}

	// Every page of a second PDF, after the current page. An encrypted one asks for its password (again after a wrong
	// one); cancelling inserts nothing.
	insertPdf(source: PdfInsertSource): void {
		const position = this.insertAt()

		this.runChange(async session => {
			let password: string | undefined

			for (let attempt = 0; ; attempt++) {
				const held = await this.openChannel(source)
				const args: PdfEngineArgs<"attachSource"> = { channel: held.channel, ...(password === undefined ? {} : { password }) }
				const attached = await session.engine.call("attachSource", args, [held.channel.port]).catch((error: unknown) => {
					held.close()
					log.warn("pdf", "opening a PDF to insert failed", { error })
					this.host?.onFailed(overBudget(error) ? "previewPdfOverBudget" : "previewPdfPagesInsertFileFailed")

					return null
				})

				if (attached === null) return

				if (attached.status === "open") {
					this.sources.push({ session, channel: held })

					const at = position()
					const pages = Array.from({ length: attached.pageCount }, (_, index) => index)
					const inserted = await this.insert(session, at, pages.length, () =>
						session.dispatch("pages.insertFrom", { at, source: attached.source, pages }).catch((error: unknown) => {
							log.warn("pdf", "inserting pages failed", { error })
							this.host?.onFailed(overBudget(error) ? "previewPdfOverBudget" : "previewPdfPagesInsertFileFailed")

							return null
						})
					)

					if (!inserted) void session.engine.call("detachSource", { source: attached.source }).catch(() => undefined)

					return
				}

				held.close()

				const answer = await this.askPassword(attempt === 0 ? "initial" : "retry")

				if (answer === null) return

				password = answer
			}
		})
	}

	// The password new files would carry cannot be (an AES-256 file takes SASLprep'd passwords only).
	passwordUnsupported(): boolean {
		const password = this.host?.password()

		return password !== undefined && !preparedPassword(password).ok
	}

	// New files of pages beside the PDF, one at a time: written in the engine, checked by a verifying engine, uploaded.
	// Then the pages in `deletes` go from this PDF (only when every file was saved).
	makeCopies(
		files: readonly PdfCopyFile[],
		options: {
			readonly protect: boolean
			readonly deletes: readonly number[]
			readonly failedKey: "previewPdfExtractFailed" | "previewPdfSplitFailed"
		}
	): Promise<boolean> {
		// Without a host nothing runs (run() does nothing).
		if (this.host === null) return Promise.resolve(false)

		const done = Promise.withResolvers<boolean>()
		const now = this.later()

		this.set({ progress: { done: 0, count: files.length } })
		this.run(
			async session => {
				const { saved, failed } = await this.copies(session, files, now, options.protect)

				this.set({ progress: undefined })

				// The files made before a failure exist: recorded as this tab's own saves before the failure is said.
				if (saved.length > 0) {
					this.host?.onCopied(
						saved.map(entry => entry.name),
						saved.map(entry => entry.item)
					)
				}

				if (failed) {
					this.host?.onFailed(options.failedKey)
					done.resolve(false)

					return
				}

				// The files exist whatever the delete does: a failed delete is the editor's to report (onChangeFailed).
				try {
					await this.removeNow(session, now(options.deletes))
				} finally {
					done.resolve(true)
				}
			},
			() => {
				// The editor did not start: nothing was made.
				this.set({ progress: undefined })
				this.host?.onFailed(options.failedKey)
				done.resolve(false)
			},
			options.deletes.length === 0 ? "read" : "change"
		)

		return done.promise
	}

	// A smaller copy of the whole document beside the PDF (its images downsampled for `level`): written in the engine,
	// checked by a verifying engine and uploaded, only when it is smaller than the file.
	reduceCopy(level: PdfReduceLevel, protect: boolean, suffix: CopySuffix): Promise<PdfReduceOutcome> {
		if (this.host === null) return Promise.resolve("failed")

		const done = Promise.withResolvers<PdfReduceOutcome>()
		const fail = (
			key: "previewPdfReduceFailed" | "previewPdfReduceNotSmaller" | "previewPdfOverBudget",
			outcome: PdfReduceOutcome
		): void => {
			this.set({ progress: undefined })
			this.host?.onFailed(key)
			done.resolve(outcome)
		}

		this.set({ progress: { done: 0, count: 1 } })
		this.run(
			async session => {
				const host = this.host

				if (host === null) {
					fail("previewPdfReduceFailed", "failed")

					return
				}

				const { engine } = session
				const pages = Array.from({ length: session.getSnapshot().state.pageCount }, (_, index) => index)
				let begun: PdfExtractBegun

				try {
					begun = await engine.call("extractBegin", {
						pages,
						protect,
						inputBytes: host.fileSize,
						memory: host.memory(),
						reduce: level
					})
				} catch (error) {
					log.warn("pdf", "making a smaller copy failed", { error })

					fail("previewPdfReduceFailed", "failed")

					return
				}

				if (begun.status === "refused") {
					fail(begun.reason === "overBudget" ? "previewPdfOverBudget" : "previewPdfReduceFailed", "failed")

					return
				}

				if (begun.size >= host.fileSize) {
					await engine.call("saveEnd", { outcome: "failed", next: "continue" }).catch(() => undefined)

					fail("previewPdfReduceNotSmaller", "notSmaller")

					return
				}

				const saved = await this.uploadHeld(session, begun, suffix).catch((error: unknown) => {
					log.warn("pdf", "saving a smaller copy failed", { error })

					return null
				})

				if (saved === null) {
					fail("previewPdfReduceFailed", "failed")

					return
				}

				this.set({ progress: undefined })
				host.onReduced(saved.name, saved.item, begun.size, host.fileSize)
				done.resolve("saved")
			},
			() => {
				// The editor did not start: nothing was made.
				fail("previewPdfReduceFailed", "failed")
			},
			"read"
		)

		return done.promise
	}

	// Pages (0-based) drawn as picture files beside the PDF, one at a time, each saved before the next is drawn.
	// Resolves whether every page was saved (one gone meanwhile left out); those saved before a failure stay.
	exportImages(pages: readonly number[], format: PdfPageImageFormat, dpi: number): Promise<boolean> {
		if (this.host === null) return Promise.resolve(false)

		const done = Promise.withResolvers<boolean>()
		const type = PAGE_IMAGE_TYPES[format]
		const now = this.later()

		this.set({ progress: { done: 0, count: pages.length } })
		this.run(
			async session => {
				const host = this.host
				const names: string[] = []
				const items: DriveItem[] = []
				let failed = false

				if (host === null) {
					this.set({ progress: undefined })
					done.resolve(false)

					return
				}

				for (const asked of pages) {
					try {
						const page = now([asked])[0]

						if (page === undefined) continue

						const drawn = await session.engine.call("pageImage", { page, format, dpi, memory: host.memory() })
						const written = await host.writeFile(
							new Blob([drawn.bytes], { type: type.mime }),
							type.extension,
							extractSuffix(host.t, [{ first: page + 1, last: page + 1 }])
						)

						if (written?.outcome.status !== "success") throw new Error("the upload failed")

						names.push(written.name)
						items.push(written.outcome.item)
					} catch (error) {
						log.warn("pdf", "exporting a page as an image failed", {
							error,
							page: asked,
							made: names.length,
							count: pages.length
						})
						failed = true

						break
					}

					this.set({ progress: { done: names.length, count: pages.length } })
				}

				this.set({ progress: undefined })

				if (names.length > 0) host.onCopied(names, items)
				else failed = true

				if (failed) host.onFailed("previewPdfExportImagesFailed")

				done.resolve(!failed)
			},
			() => {
				this.set({ progress: undefined })
				this.host?.onFailed("previewPdfExportImagesFailed")
				done.resolve(false)
			},
			"read"
		)

		return done.promise
	}

	// Extracted pages as a new unsaved document (the draft view shows it): written in the engine and checked by a
	// verifying engine, then held there while the draft is open. The pages in `deletes` go from this PDF only once the
	// draft was saved. Resolves whether the draft opened.
	openDraft(file: PdfCopyFile, options: { readonly protect: boolean; readonly deletes: readonly number[] }): Promise<boolean> {
		const opened = Promise.withResolvers<boolean>()
		const now = this.later()

		this.set({ progress: { done: 0, count: 1 } })
		this.run(
			async session => {
				const saved = await this.heldDraft(session, file, now, options.protect, () => {
					opened.resolve(true)
				}).catch((error: unknown) => {
					log.warn("pdf", "extracting pages failed", { error })

					return null
				})

				this.set({ progress: undefined, draft: null })

				if (saved === null) {
					this.host?.onFailed("previewPdfExtractFailed")
					opened.resolve(false)

					return
				}

				if (saved) await this.removeNow(session, now(options.deletes))
			},
			() => {
				// The editor did not start: nothing was made.
				this.set({ progress: undefined })
				this.host?.onFailed("previewPdfExtractFailed")
				opened.resolve(false)
			},
			options.deletes.length === 0 ? "read" : "change"
		)

		return opened.promise
	}

	// The open draft ends: saved (as a copy beside the PDF), or dropped.
	closeDraft(saved: boolean): void {
		const end = this.draftEnd

		this.draftEnd = null
		end?.(saved)
	}

	// Makes the draft of `file`'s pages (`now`: where they stand) and holds it until it ends; resolves whether it was
	// saved.
	private async heldDraft(
		session: PdfEditSessionModel,
		file: PdfCopyFile,
		now: (pages: readonly number[]) => number[],
		protect: boolean,
		onOpen: () => void
	): Promise<boolean> {
		const host = this.host

		if (host === null) throw new Error("no host")

		const pages = now(rangesToPages(file.ranges))

		if (pages.length === 0) throw new Error("the pages are gone")

		const { engine } = session
		const begun = await engine.call("extractBegin", { pages, protect, inputBytes: host.fileSize, memory: host.memory() })

		if (begun.status === "refused") throw new Error(begun.reason)

		// Encrypted whenever the engine says (without owner access it always is): opened with the document's password.
		const password = begun.encryption === "None" ? undefined : host.password()
		// The draft's editing engines, closed before the bytes they read go.
		const editors: PdfEngine[] = []
		let saved = false

		try {
			const check = await checkHeldOutput(engine, host.openVerifier, password, begun.size, {
				pageCount: begun.pageCount,
				versions: 1,
				encryption: begun.encryption
			})

			if (!check.ok) throw new Error(`the new file failed its check: ${"reason" in check ? check.reason : "redaction"}`)

			const ended = Promise.withResolvers<boolean>()

			this.draftEnd = ended.resolve
			this.set({
				progress: undefined,
				draft: {
					id: ++nextDraft,
					size: begun.size,
					pageCount: begun.pageCount,
					suffix: file.suffix,
					password,
					open: async onPoisoned => {
						const editor = await host.openEditor(await serveHeldOutput(engine, begun.size), password, onPoisoned)

						editors.push(editor)

						return editor
					}
				}
			})
			onOpen()
			saved = await ended.promise
		} finally {
			await Promise.all(editors.map(editor => editor.close()))
			await engine.call("saveEnd", { outcome: saved ? "copied" : "failed", next: "continue" }).catch(() => undefined)
		}

		return saved
	}

	// The files made, in order, and whether one failed (the run stops at the first failure; those made before it stay).
	private async copies(
		session: PdfEditSessionModel,
		files: readonly PdfCopyFile[],
		now: (pages: readonly number[]) => number[],
		protect: boolean
	): Promise<{ readonly saved: readonly { readonly name: string; readonly item: DriveItem }[]; readonly failed: boolean }> {
		const saved: { readonly name: string; readonly item: DriveItem }[] = []

		try {
			await this.copyEach(session, files, now, protect, saved)
		} catch (error) {
			log.warn("pdf", "making new files of pages failed", { error, made: saved.length, count: files.length })

			return { saved, failed: true }
		}

		return { saved, failed: false }
	}

	// Pushes each file onto `saved` once it was uploaded; throws on the first failure. `now`: where the files' pages stand
	// (one with none left is skipped; without any file it fails).
	private async copyEach(
		session: PdfEditSessionModel,
		files: readonly PdfCopyFile[],
		now: (pages: readonly number[]) => number[],
		protect: boolean,
		saved: { readonly name: string; readonly item: DriveItem }[]
	): Promise<void> {
		const host = this.host

		if (host === null) throw new Error("no host")

		const { engine } = session

		for (const file of files) {
			const pages = now(rangesToPages(file.ranges))

			if (pages.length === 0) continue

			const begun = await engine.call("extractBegin", { pages, protect, inputBytes: host.fileSize, memory: host.memory() })

			if (begun.status === "refused") throw new Error(begun.reason)

			saved.push(await this.uploadHeld(session, begun, file.suffix))
			this.set({ progress: { done: saved.length, count: files.length } })
		}

		if (saved.length === 0) throw new Error("the pages are gone")
	}

	// The engine's held new file checked by a verifying engine and uploaded beside the PDF; the held file is ended
	// ("copied", or "failed" when this throws).
	private async uploadHeld(
		session: PdfEditSessionModel,
		begun: Extract<PdfExtractBegun, { readonly status: "written" }>,
		suffix: CopySuffix
	): Promise<{ readonly name: string; readonly item: DriveItem }> {
		const host = this.host

		if (host === null) throw new Error("no host")

		const { engine } = session
		let made = false

		try {
			// Encrypted whenever the engine says (without owner access it always is): opened with the document's password.
			const check = await checkHeldOutput(
				engine,
				host.openVerifier,
				begun.encryption === "None" ? undefined : host.password(),
				begun.size,
				{
					pageCount: begun.pageCount,
					versions: 1,
					encryption: begun.encryption
				}
			)

			if (!check.ok) throw new Error(`the new file failed its check: ${"reason" in check ? check.reason : "redaction"}`)

			// A refused upload (over quota) never reads the port: the helper frees the engine's write, so saveEnd below runs.
			const { written, made: uploaded } = await uploadHeldOutput(engine, port => host.write({ port, size: begun.size }, suffix))

			if (!written.ok) throw written.error

			const value = written.value

			if (!uploaded || value?.outcome.status !== "success") throw new Error("the upload failed")

			made = true

			return { name: value.name, item: value.outcome.item }
		} finally {
			await engine.call("saveEnd", { outcome: made ? "copied" : "failed", next: "continue" }).catch(() => undefined)
		}
	}
}
