import type { MacroCallResult, MacroDeckBox, MacroDeckShape, MacroDeckSlide, MacroRunInit } from "@filen/office/core/macros/bridge/protocol"
import {
	ITEM_INTS,
	ItemFlag,
	ItemInt,
	ItemKind,
	type DrawingText,
	type Paint,
	type Stroke,
	type TextRun
} from "@filen/office/core/drawingml"
import type { DeckOp, InsertDeck, ShapeRef, SlideRef, TextBody, TextPage, Xfrm } from "@filen/office/core/presentation"
import { FRAGMENT_INTS, FRAGMENT_KIND_MASK, FragmentInt, FragmentKind, LINE_INTS, LineInt } from "@filen/office/core/text"
import type {
	CommandResult,
	MacroDeckShapeInfo,
	MacroDeckSlideInfo,
	PresentationLayoutInfo,
	PresentationSessionApi,
	SlideLayer
} from "@filen/office/dom/presentation"
import { clipOpacity, imageAlpha } from "@/features/office/macros/drawnAlpha"
import {
	MacroBridgeRefusal,
	macroRefusal,
	type MacroDeckBridgeHost,
	type MacroDeckView,
	type MacroDeckViewLayout
} from "@/features/office/macros/bridge"
import {
	MACRO_TRIGGER_MIN_ALPHA,
	type MacroGroupEnd,
	type MacroHostAdapter,
	type MacroTriggerShape
} from "@/features/office/macros/runController"
import { DEFAULT_SLIDE_SIZE } from "@/features/presentation/components/deckChrome.logic"
import type { PreviewKey } from "@/lib/i18n"

// The deck's side of a macro run: the bridge's view of the deck and the ops it applies, the run's history group, the
// autosave pause, the chrome made inert, and the save and undo the post-run prompt answers with. Every op of a run goes
// through the session's command with the run's group, so the run is one undo step; the deck as the sandbox reads it
// comes from the session's model (macroDeck), refreshed after every op it applied: the one slide the op changed, or
// the whole deck after an op on the slides themselves, slides it did not change unread. The model is let go of when
// the run ends.

const EMU_PER_PX = 9525
const EMU_PER_DEGREE = 60_000

// What the deck adapter needs of the editor, read at each use (the editor re-renders under a run).
export interface DeckMacroEditor {
	session(): PresentationSessionApi | undefined
	// The deck's size and format, for a new text box.
	deck(): InsertDeck | undefined
	// The layouts a new slide can take, in the master's order.
	layouts(): readonly PresentationLayoutInfo[]
	// Commands may change the deck now.
	editable(): boolean
	// The history's revision now: the store's, which a command's "changed" event moves before its answer arrives.
	revision(): number
	// The id of the step that made the deck's state now (0: none), from the same store.
	step(): number
	// Sends text typed in the open body before a command of the run.
	flushText(): Promise<void>
	// A command of the run in its history group, naming the body open in the text editor when one is (an answer that
	// changed it reseeds the view, so the next keystroke does not write the old text back).
	command(op: DeckOp, group: string | undefined): Promise<CommandResult>
	// One undo, through the body open in the text editor when one is (it reseeds from the answer). `top`: only of that
	// step (step()), refused "stale" while another is on top.
	undo(top?: number): Promise<CommandResult>
	fileName(): string
	pauseAutosave(): void
	resumeAutosave(): void
	setChromeInert(inert: boolean): void
	// Keyboard focus to the slide, the text open in it or the running show.
	focusDocument(): void
	// Saves through the editor's save path; rejects when the save could not start or failed.
	save(): Promise<void>
}

interface IndexedSlide {
	readonly revision: number
	readonly name: string
	readonly shapes: readonly MacroDeckShapeInfo[]
	readonly ids: ReadonlySet<number>
}

const REFUSALS: Readonly<Partial<Record<string, PreviewKey>>> = {
	viewOnly: "previewOfficeMacroRefusedDeckViewOnly",
	locked: "previewOfficeMacroRefusedShapeLocked",
	notFound: "previewOfficeMacroRefusedSlideOrShapeMissing",
	stale: "previewOfficeMacroRefusedSlideOrShapeMissing",
	tooLarge: "previewOfficeMacroRefusedTooLarge",
	tooDeep: "previewOfficeMacroRefusedTooLarge",
	unsupported: "previewOfficeMacroRefusedUnsupported",
	notImplemented: "previewOfficeMacroRefusedUnsupported",
	invalidValue: "previewOfficeMacroRefusedInvalidValue",
	malformed: "previewOfficeMacroRefusedShapeMalformed"
}

function refusalOf(result: Extract<CommandResult, { ok: false }>): MacroBridgeRefusal {
	return macroRefusal(REFUSALS[result.refusal] ?? "previewOfficeMacroRefusedDeck")
}

function macroBox({ xfrm }: MacroDeckShapeInfo): Omit<MacroDeckBox, "slide" | "shape"> {
	return {
		x: xfrm?.x ?? 0,
		y: xfrm?.y ?? 0,
		width: xfrm?.cx ?? 0,
		height: xfrm?.cy ?? 0,
		rotation: (xfrm?.rot ?? 0) / EMU_PER_DEGREE
	}
}

function macroShape(shape: MacroDeckShapeInfo): MacroDeckShape {
	return {
		id: shape.id,
		name: shape.name,
		kind: shape.kind,
		...macroBox(shape),
		visible: !shape.hidden,
		text: shape.text,
		...(shape.lockAspect === true ? { lockAspect: true } : {})
	}
}

// The boxes of `slide`'s shapes that differ between two reads of it; a shape only one of them has is none of them.
function changedBoxes(slide: SlideRef, before: readonly MacroDeckShapeInfo[], after: readonly MacroDeckShapeInfo[]): MacroDeckBox[] {
	const held = new Map(before.map(shape => [shape.id, shape.xfrm]))
	const out: MacroDeckBox[] = []

	for (const shape of after) {
		if (!held.has(shape.id)) continue

		const old = held.get(shape.id)
		const now = shape.xfrm

		if (old?.x !== now?.x || old?.y !== now?.y || old?.cx !== now?.cx || old?.cy !== now?.cy || old?.rot !== now?.rot) {
			out.push({ slide, shape: shape.id, ...macroBox(shape) })
		}
	}

	return out
}

// The one slide an op of a run changes, for the read after it; undefined for an op that changes the slides themselves
// (their order or membership) or one not known here, after which the whole deck is read.
export function opSlide(op: DeckOp): SlideRef | undefined {
	switch (op.family) {
		case "text":
			return op.kind === "setText" ? op.target.slide : undefined
		case "shape":
			switch (op.kind) {
				case "insert":
				case "delete":
				case "setHidden":
					return op.slide
				case "setXfrm":
				case "setName":
					return op.target.slide
				default:
					return undefined
			}
		default:
			return undefined
	}
}

export class DeckMacroHost {
	private readonly editor: DeckMacroEditor
	private order: readonly SlideRef[] = []
	private readonly slides = new Map<SlideRef, IndexedSlide>()
	// The presentation's own slide ids as the last read of the whole deck gave them: a save can change one and leave the
	// slide's revision.
	private slideIds: ReadonlyMap<SlideRef, number> = new Map()
	// Moved when the model is let go of, so a read in flight then does not fill it again.
	private generation = 0
	// The run's history group, while one is open.
	private group: string | undefined = undefined
	private overflow: (() => void) | undefined = undefined
	// Commands of the group that changed the deck and started a step of their own; more than one: the run is not one
	// step (a save in flight split it).
	private started = 0
	// The revision the group's last command answered (or a grouped refusal left).
	private lastRevision: number | undefined = undefined
	// The step on top of the history before the run's first one.
	private stepBefore = 0
	// The run's step as the prompt undoes it, when it is exactly one step: its id, and the step under it.
	private runStep: { readonly id: number; readonly before: number } | undefined = undefined
	private flushed = false
	// The op being applied: a Stop or the host-time limit answers the sandbox while it still awaits the session, and the
	// run's end waits for it before it reads the group's counters.
	private applying: Promise<unknown> | undefined = undefined

	constructor(editor: DeckMacroEditor) {
		this.editor = editor
	}

	// -----------------------------------------------------------------------------------------------------------
	// The deck as the sandbox reads it

	// With `only`, reads just that slide again (an op that changed one slide); without, every slide and their order.
	private async refresh(only?: SlideRef): Promise<void> {
		const session = this.editor.session()

		if (session === undefined) {
			return
		}

		const generation = this.generation
		const known = new Map<SlideRef, number>()

		if (only === undefined) {
			for (const [ref, slide] of this.slides) {
				known.set(ref, slide.revision)
			}
		} else {
			const held = this.slides.get(only)

			if (held !== undefined) {
				known.set(only, held.revision)
			}
		}

		const read: readonly MacroDeckSlideInfo[] = await session.macroDeck(known, only)

		// The run ended while the read was in flight: its model is let go of, not filled again.
		if (generation !== this.generation) {
			return
		}

		for (const slide of read) {
			if (slide.unchanged === true && this.slides.has(slide.ref)) {
				continue
			}

			const shapes = slide.shapes ?? []

			this.slides.set(slide.ref, {
				revision: slide.revision,
				name: slide.name ?? "",
				shapes,
				ids: new Set(slide.ids ?? shapes.map(shape => shape.id))
			})
		}

		if (only !== undefined) {
			// The deck no longer has the slide.
			if (read.length === 0) {
				this.slides.delete(only)
				this.order = this.order.filter(ref => ref !== only)
			}

			return
		}

		const present = new Set<SlideRef>()

		for (const slide of read) {
			present.add(slide.ref)
		}

		for (const ref of [...this.slides.keys()]) {
			if (!present.has(ref)) {
				this.slides.delete(ref)
			}
		}

		this.order = read.map(slide => slide.ref)
		this.slideIds = new Map(read.flatMap(({ ref, slideId }): [SlideRef, number][] => (slideId === undefined ? [] : [[ref, slideId]])))
	}

	// The model a run read, let go of when it ends: the next run lists the deck again.
	private release(): void {
		this.generation++
		this.slides.clear()
		this.slideIds = new Map()
		this.order = []
	}

	// The deck's size and format, read when a text box is built.
	private insertDeck(): InsertDeck {
		const editor = (): DeckMacroEditor => this.editor

		return {
			get size() {
				return editor().deck()?.size ?? DEFAULT_SLIDE_SIZE
			},
			get format() {
				return editor().deck()?.format ?? "pptx"
			}
		}
	}

	private shapeInfo(target: ShapeRef): MacroDeckShapeInfo | undefined {
		return this.slides.get(target.slide)?.shapes.find(shape => shape.id === target.id)
	}

	readonly view: MacroDeckView = {
		deck: this.insertDeck(),
		slides: () => this.order,
		layouts: (): readonly MacroDeckViewLayout[] =>
			this.editor.layouts().map(layout => ({ ref: layout.ref, type: layout.type, name: layout.name })),
		shapeIds: slide => this.slides.get(slide)?.ids,
		xfrm: (target): Xfrm | undefined => {
			const xfrm = this.shapeInfo(target)?.xfrm

			return xfrm === undefined ? undefined : { ...xfrm }
		},
		textBody: async (target): Promise<TextBody | undefined> => {
			const session = this.editor.session()

			return session === undefined ? undefined : ((await session.macroText(target)) ?? undefined)
		}
	}

	// The bridge's host: the deck list and one op at a time.
	readonly bridge: MacroDeckBridgeHost = {
		view: this.view,
		list: async () => {
			if (this.editor.session() === undefined) {
				return macroRefusal("previewOfficeMacroRefusedDeckClosed")
			}

			await this.refresh()

			const slides: MacroDeckSlide[] = this.order.map(ref => {
				const slide = this.slides.get(ref)
				const slideId = this.slideIds.get(ref)

				return {
					id: ref,
					...(slideId === undefined ? {} : { slideId }),
					name: slide?.name ?? "",
					shapes: (slide?.shapes ?? []).map(macroShape)
				}
			})

			return { slides }
		},
		apply: async op => {
			const applying = this.apply(op)

			this.applying = applying

			try {
				return await applying
			} finally {
				if (this.applying === applying) {
					this.applying = undefined
				}
			}
		}
	}

	private async apply(op: DeckOp): Promise<MacroCallResult<"deck.apply"> | MacroBridgeRefusal> {
		if (this.editor.session() === undefined) {
			return macroRefusal("previewOfficeMacroRefusedDeckClosed")
		}

		if (!this.editor.editable()) {
			return macroRefusal("previewOfficeMacroRefusedDeckViewOnly")
		}

		// Text typed before the run went in first, as a step of its own before the group's.
		if (!this.flushed) {
			this.flushed = true
			await this.editor.flushText()
		}

		if (this.started === 0) {
			this.stepBefore = this.editor.step()
		}

		const group = this.group
		const result = await this.editor.command(op, group).catch((): CommandResult => ({ ok: false, refusal: "failed" }))

		if (!result.ok) {
			if (result.revision !== undefined) {
				this.lastRevision = result.revision
			}

			if (result.refusal === "tooLarge" && group !== undefined) {
				this.overflow?.()
			}

			return refusalOf(result)
		}

		if (result.group === "started") {
			this.started++
		}

		if (result.group !== undefined) {
			this.lastRevision = result.revision
		}

		// An op on one slide reads that slide again; one that adds, removes or moves slides (or a model never listed)
		// reads the deck's order too.
		const slide = this.order.length === 0 ? undefined : opSlide(op)
		const held = slide === undefined ? undefined : this.slides.get(slide)

		if (slide === undefined || held === undefined) {
			await this.refresh()

			return {}
		}

		await this.refresh(slide)

		// What the op moved or resized on it: also shapes it does not name.
		const read = this.slides.get(slide)
		const boxes = read === undefined || read === held ? [] : changedBoxes(slide, held.shapes, read.shapes)

		return boxes.length === 0 ? {} : { boxes }
	}

	// -----------------------------------------------------------------------------------------------------------
	// The run's host adapter

	readonly adapter: MacroHostAdapter = {
		kind: "deck",
		deck: this.bridge,
		init: (caller): MacroRunInit => ({
			host: "deck",
			...(caller === undefined ? {} : { caller }),
			workbookName: this.editor.fileName()
		}),
		pauseAutosave: () => {
			this.editor.pauseAutosave()
		},
		resumeAutosave: () => {
			this.editor.resumeAutosave()
		},
		setChromeInert: inert => {
			this.editor.setChromeInert(inert)
		},
		focusDocument: () => {
			this.editor.focusDocument()
		},
		beginGroup: overflow => {
			this.group = `macro:${crypto.randomUUID()}`
			this.overflow = overflow
			this.started = 0
			this.lastRevision = undefined
			this.runStep = undefined
			this.flushed = false
		},
		endGroup: async action => this.endGroup(action),
		save: () => this.editor.save(),
		undoRun: () => this.undoRun()
	}

	// Whether the run's changes are exactly one undo step, still the last thing done.
	private oneStepOnTop(revision: number | undefined): revision is number {
		return this.started === 1 && revision !== undefined && this.editor.revision() === revision
	}

	private async undoStep(revision: number | undefined): Promise<void> {
		if (this.editor.session() === undefined || !this.oneStepOnTop(revision)) {
			throw new Error("the macro's changes are no longer the last step to undo")
		}

		const result = await this.editor.undo()

		if (!result.ok) {
			throw new Error(`undoing the macro's changes was refused: ${result.refusal}`)
		}
	}

	// [Undo run]: the run's step taken back while it is on top, as the session finds it after everything sent before;
	// nothing left to do where the user's own undo took it back already and the step before it is on top again.
	private async undoRun(): Promise<void> {
		const run = this.runStep
		const step = this.editor.step()

		if (this.editor.session() === undefined || run === undefined || (step !== run.id && step !== run.before)) {
			throw new Error("the macro's changes are no longer the last step to undo")
		}

		const result = await this.editor.undo(run.id)

		if (!result.ok && (result.refusal !== "stale" || this.editor.step() !== run.before)) {
			throw new Error(`undoing the macro's changes was refused: ${result.refusal}`)
		}

		this.runStep = undefined
	}

	private async endGroup(action: "commit" | "rollback"): Promise<MacroGroupEnd> {
		// An op still in the session counts with the run (its command can still start the group's step).
		await this.applying?.catch(() => undefined)

		const revision = this.lastRevision
		const started = this.started

		this.group = undefined
		this.overflow = undefined
		this.release()

		if (started === 0) {
			return "unchanged"
		}

		if (action === "rollback") {
			try {
				await this.undoStep(revision)

				return "unchanged"
			} catch {
				// The changes could not be taken back as one step: they stay, and the prompt asks about them.
				this.runStep = undefined

				return "changed"
			}
		}

		this.runStep = this.oneStepOnTop(revision) ? { id: this.editor.step(), before: this.stepBefore } : undefined

		return "changed"
	}
}

// ---------------------------------------------------------------------------------------------------------------
// A trigger's shape as drawn

const ALPHA_MAX = 255

function alphaOf(color: number): number {
	return (color & 0xff) / ALPHA_MAX
}

function maxAlpha(colors: Uint32Array): number {
	let max = 0

	for (const color of colors) {
		max = Math.max(max, alphaOf(color))
	}

	return max
}

// The most opaque colour a paint shows; a picture fill its picture's alpha, through the table its image indexes (none:
// it shows nothing).
function paintAlpha(paint: Paint, images: readonly { readonly alpha: number }[]): number {
	switch (paint.kind) {
		case "solid":
			return alphaOf(paint.color)
		case "linear":
		case "path":
		case "gradient":
			return maxAlpha(paint.stops.colors)
		case "pattern":
			return Math.max(alphaOf(paint.foreground), alphaOf(paint.background))
		case "shaded":
			return maxAlpha(paint.colors)
		case "image":
			return imageAlpha(images, paint.image)
	}
}

// The paint at an index of a table; an index out of range draws nothing.
function paintAt(paints: readonly Paint[], index: number | undefined, images: readonly { readonly alpha: number }[]): number {
	const paint = index === undefined || index < 0 ? undefined : paints[index]

	return paint === undefined ? 0 : paintAlpha(paint, images)
}

// A text page has no picture table: a picture fill on its text shows nothing.
const NO_IMAGES: readonly { readonly alpha: number }[] = []

// A stroke's alpha; 0 for none, a zero-width one or one out of range.
function strokeAlpha(
	strokes: readonly Stroke[],
	paints: readonly Paint[],
	index: number | undefined,
	images: readonly { readonly alpha: number }[]
): number {
	const stroke = index === undefined || index < 0 ? undefined : strokes[index]

	return stroke === undefined || !(stroke.width > 0) ? 0 : paintAt(paints, stroke.paint, images)
}

// An opacity in [0, 1]; absent is opaque, anything not a finite number draws nothing.
function opacity(alpha: number | undefined): number {
	if (alpha === undefined) return 1

	return Number.isFinite(alpha) ? Math.min(1, Math.max(0, alpha)) : 0
}

// The most opaque glyphs of the text page: only text fragments that show non-whitespace characters, each in its own
// style's fill (its paint, else its colour at its opacity) or outline; hidden text draws nothing.
function pageTextAlpha(text: TextPage): number {
	const { page, styles, paints, strokes } = text
	const fragments = Math.min(page.fragmentCount, Math.floor(page.fragmentInts.length / FRAGMENT_INTS))
	const lines = Math.min(page.lineCount, Math.floor(page.lineInts.length / LINE_INTS))
	let max = 0

	for (let line = 0; line < lines; line++) {
		const li = line * LINE_INTS
		const first = Math.max(0, page.lineInts[li + LineInt.FIRST_FRAGMENT] ?? 0)
		const last = Math.min(first + Math.max(0, page.lineInts[li + LineInt.FRAGMENT_COUNT] ?? 0), fragments)
		const source = page.sourceTexts[page.lineInts[li + LineInt.SOURCE] ?? -1] ?? ""

		for (let fragment = first; fragment < last; fragment++) {
			const fi = fragment * FRAGMENT_INTS

			if (((page.fragmentInts[fi + FragmentInt.INFO] ?? 0) & FRAGMENT_KIND_MASK) !== FragmentKind.TEXT) continue

			const shown = source.slice(
				page.fragmentInts[fi + FragmentInt.TEXT_START] ?? 0,
				page.fragmentInts[fi + FragmentInt.TEXT_END] ?? 0
			)

			if (shown.trim() === "") continue

			const style = styles[page.fragmentInts[fi + FragmentInt.STYLE] ?? -1]

			if (style === undefined || style.hidden === true) continue

			const fill = style.paint === undefined ? opacity(style.alpha) : paintAt(paints, style.paint, NO_IMAGES)

			max = Math.max(max, fill, strokeAlpha(strokes, paints, style.outline, NO_IMAGES))
		}
	}

	return max
}

function runAlpha(run: TextRun, paints: readonly Paint[], fill: number | undefined, images: readonly { readonly alpha: number }[]): number {
	if (run.text.trim() === "") return 0

	const color = fill === undefined ? alphaOf(run.color) : paintAt(paints, fill, images)
	const outline = run.outline !== undefined && run.outline.width > 0 ? alphaOf(run.outline.color) : 0

	return Math.max(color, outline)
}

// The most opaque non-whitespace run of a drawing's own text; a story another layout places is not judged here.
function drawingTextAlpha(text: DrawingText | undefined, paints: readonly Paint[], images: readonly { readonly alpha: number }[]): number {
	if (text === undefined) return 0

	switch (text.kind) {
		case "glyphs":
		case "block":
			return runAlpha(text.run, paints, text.fill, images)
		case "body": {
			let max = 0

			for (const paragraph of text.paragraphs) {
				for (const run of paragraph.runs) max = Math.max(max, runAlpha(run, paints, undefined, images))
			}

			return max
		}
		case "story":
			return 0
	}
}

// A layer as macroTriggerHidden judges it, from what its drawn items and text fragments show (each item's own fill,
// line, picture or text, at its clips' group opacity; hidden items and whitespace drawn in any colour show nothing),
// each at the opacity the layer shows at (the slide show's animated state; 1 as drawn), in slide px. A layer is drawn
// only for a shown shape, so `hidden` is false; its box is its drawing's frame through its matrix. A group drawn on
// several layers (`parts`) shows what any of them shows.
export function deckTriggerShape(
	layer: SlideLayer,
	slide: { readonly cx: number; readonly cy: number },
	shownOpacity = 1
): MacroTriggerShape {
	const [a = Number.NaN, b = Number.NaN, c = Number.NaN, d = Number.NaN, e = Number.NaN, f = Number.NaN] = layer.matrix
	const { width, height } = layer.drawing
	const xs = [e, a * width + e, c * height + e, a * width + c * height + e]
	const ys = [f, b * width + f, d * height + f, b * width + d * height + f]
	const x = Math.min(...xs)
	const y = Math.min(...ys)
	const shown = opacity(shownOpacity)
	let fill: number | undefined
	let line: number | undefined
	let picture = 0
	let glyphs = 0

	for (const { drawing, text } of layer.parts ?? [layer]) {
		const items = Math.min(drawing.itemCount, Math.floor(drawing.itemInts.length / ITEM_INTS))

		if (text !== undefined) glyphs = Math.max(glyphs, pageTextAlpha(text))

		for (let item = 0; item < items; item++) {
			const i = item * ITEM_INTS

			if (((drawing.itemInts[i + ItemInt.FLAGS] ?? 0) & ItemFlag.HIDDEN) !== 0) continue

			// The item's clips draw it at their group opacity (an expanded metafile picture keeps its alpha there); a clip
			// that hides it draws nothing.
			const clipped = clipOpacity(drawing, item)

			if (clipped <= 0) continue

			switch (drawing.itemInts[i + ItemInt.KIND]) {
				case ItemKind.PATH: {
					if ((drawing.itemInts[i + ItemInt.COMMAND_COUNT] ?? 0) <= 0) break

					const fillIndex = drawing.itemInts[i + ItemInt.FILL] ?? -1

					if (fillIndex >= 0) {
						const alpha = paintAt(drawing.paints, fillIndex, drawing.images) * clipped

						if (drawing.paints[fillIndex]?.kind === "image") picture = Math.max(picture, alpha)
						else fill = Math.max(fill ?? 0, alpha)
					}

					const strokeIndex = drawing.itemInts[i + ItemInt.STROKE] ?? -1

					if (strokeIndex >= 0)
						line = Math.max(line ?? 0, strokeAlpha(drawing.strokes, drawing.paints, strokeIndex, drawing.images) * clipped)

					break
				}
				case ItemKind.IMAGE:
					picture = Math.max(picture, imageAlpha(drawing.images, drawing.itemInts[i + ItemInt.REF] ?? -1) * clipped)
					break
				case ItemKind.TEXT:
					glyphs = Math.max(
						glyphs,
						drawingTextAlpha(drawing.texts[drawing.itemInts[i + ItemInt.REF] ?? -1], drawing.paints, drawing.images) * clipped
					)
					break
				default:
					break
			}
		}
	}

	return {
		hidden: false,
		x,
		y,
		width: Math.max(...xs) - x,
		height: Math.max(...ys) - y,
		area: { x: 0, y: 0, width: slide.cx / EMU_PER_PX, height: slide.cy / EMU_PER_PX },
		fillAlpha: fill === undefined ? undefined : fill * shown,
		lineAlpha: line === undefined ? undefined : line * shown,
		visibleText: glyphs * shown >= MACRO_TRIGGER_MIN_ALPHA,
		picture: picture * shown >= MACRO_TRIGGER_MIN_ALPHA
	}
}
