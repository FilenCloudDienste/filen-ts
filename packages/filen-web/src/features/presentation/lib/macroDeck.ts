import type { MacroDeckShape, MacroDeckSlide, MacroRunInit } from "@filen/office/core/macros/bridge/protocol"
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
import { MacroBridgeRefusal, type MacroDeckBridgeHost, type MacroDeckView, type MacroDeckViewLayout } from "@/features/office/macros/bridge"
import {
	MACRO_TRIGGER_MIN_ALPHA,
	type MacroGroupEnd,
	type MacroHostAdapter,
	type MacroTriggerShape
} from "@/features/office/macros/runController"
import { DEFAULT_SLIDE_SIZE } from "@/features/presentation/components/deckChrome.logic"

// The deck's side of a macro run: the bridge's view of the deck and the ops it applies, the run's history group, the
// autosave pause, the chrome made inert, and the save and undo the post-run prompt answers with. Every op of a run goes
// through the session's command with the run's group, so the run is one undo step; the deck as the sandbox reads it
// comes from the session's model (macroDeck), refreshed after every op it applied, slides it did not change unread.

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
	// Sends text typed in the open body before a command of the run.
	flushText(): Promise<void>
	// A command of the run in its history group, naming the body open in the text editor when one is (an answer that
	// changed it reseeds the view, so the next keystroke does not write the old text back).
	command(op: DeckOp, group: string | undefined): Promise<CommandResult>
	// One undo, through the body open in the text editor when one is (it reseeds from the answer).
	undo(): Promise<CommandResult>
	fileName(): string
	pauseAutosave(): void
	resumeAutosave(): void
	setChromeInert(inert: boolean): void
	// Saves through the editor's save path; rejects when the save could not start or failed.
	save(): Promise<void>
}

interface IndexedSlide {
	readonly revision: number
	readonly name: string
	readonly shapes: readonly MacroDeckShapeInfo[]
	readonly ids: ReadonlySet<number>
}

const REFUSALS: Readonly<Partial<Record<string, string>>> = {
	viewOnly: "This presentation can't be changed here",
	locked: "The shape is locked",
	notFound: "The slide or shape does not exist",
	stale: "The slide or shape does not exist",
	tooLarge: "The change is too large",
	tooDeep: "The change is too large",
	unsupported: "This change is not supported",
	notImplemented: "This change is not supported",
	invalidValue: "The value is not valid",
	malformed: "The shape can't be changed"
}

function refusalOf(result: Extract<CommandResult, { ok: false }>): MacroBridgeRefusal {
	return new MacroBridgeRefusal(REFUSALS[result.refusal] ?? "The presentation refused the change")
}

function macroShape(shape: MacroDeckShapeInfo): MacroDeckShape {
	const xfrm = shape.xfrm

	return {
		id: shape.id,
		name: shape.name,
		kind: shape.kind,
		x: xfrm?.x ?? 0,
		y: xfrm?.y ?? 0,
		width: xfrm?.cx ?? 0,
		height: xfrm?.cy ?? 0,
		rotation: (xfrm?.rot ?? 0) / EMU_PER_DEGREE,
		visible: !shape.hidden,
		text: shape.text
	}
}

const NO_SESSION = new MacroBridgeRefusal("The presentation is not open")

export class DeckMacroHost {
	private readonly editor: DeckMacroEditor
	private order: readonly SlideRef[] = []
	private readonly slides = new Map<SlideRef, IndexedSlide>()
	// The run's history group, while one is open.
	private group: string | undefined = undefined
	private overflow: (() => void) | undefined = undefined
	// Commands of the group that changed the deck and started a step of their own; more than one: the run is not one
	// step (a save in flight split it).
	private started = 0
	// The revision the group's last command answered (or a grouped refusal left).
	private lastRevision: number | undefined = undefined
	// The run's step as the prompt undoes it: the revision it left, when it is exactly one step.
	private runStep: number | undefined = undefined
	private flushed = false

	constructor(editor: DeckMacroEditor) {
		this.editor = editor
	}

	// -----------------------------------------------------------------------------------------------------------
	// The deck as the sandbox reads it

	private async refresh(): Promise<void> {
		const session = this.editor.session()

		if (session === undefined) {
			return
		}

		const known = new Map<SlideRef, number>()

		for (const [ref, slide] of this.slides) {
			known.set(ref, slide.revision)
		}

		const read: readonly MacroDeckSlideInfo[] = await session.macroDeck(known)
		const present = new Set<SlideRef>()

		for (const slide of read) {
			present.add(slide.ref)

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

		for (const ref of [...this.slides.keys()]) {
			if (!present.has(ref)) {
				this.slides.delete(ref)
			}
		}

		this.order = read.map(slide => slide.ref)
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
				return NO_SESSION
			}

			await this.refresh()

			const slides: MacroDeckSlide[] = this.order.map(ref => {
				const slide = this.slides.get(ref)

				return { id: ref, name: slide?.name ?? "", shapes: (slide?.shapes ?? []).map(macroShape) }
			})

			return { slides }
		},
		apply: async op => this.apply(op)
	}

	private async apply(op: DeckOp): Promise<object | MacroBridgeRefusal> {
		if (this.editor.session() === undefined) {
			return NO_SESSION
		}

		if (!this.editor.editable()) {
			return new MacroBridgeRefusal(REFUSALS["viewOnly"] ?? "")
		}

		// Text typed before the run went in first, as a step of its own before the group's.
		if (!this.flushed) {
			this.flushed = true
			await this.editor.flushText()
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

		await this.refresh()

		return {}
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
		undoRun: async () => {
			await this.undoStep(this.runStep)
			this.runStep = undefined
		}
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

	private async endGroup(action: "commit" | "rollback"): Promise<MacroGroupEnd> {
		const revision = this.lastRevision
		const started = this.started

		this.group = undefined
		this.overflow = undefined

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

		this.runStep = started === 1 ? revision : undefined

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

// The alpha a picture shows: its a:alphaModFix; a missing picture, or one whose alpha is not a number, shows nothing.
function imageAlpha(images: readonly { readonly alpha: number }[], index: number): number {
	const image = index < 0 ? undefined : images[index]

	return image === undefined || !Number.isFinite(image.alpha) ? 0 : Math.min(1, Math.max(0, image.alpha))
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
// line, picture or text; hidden items and whitespace drawn in any colour show nothing), each at the opacity the layer
// shows at (the slide show's animated state; 1 as drawn), in slide px. A layer is drawn only for a shown shape, so
// `hidden` is false; its box is its drawing's frame through its matrix.
export function deckTriggerShape(
	layer: SlideLayer,
	slide: { readonly cx: number; readonly cy: number },
	shownOpacity = 1
): MacroTriggerShape {
	const [a = Number.NaN, b = Number.NaN, c = Number.NaN, d = Number.NaN, e = Number.NaN, f = Number.NaN] = layer.matrix
	const data = layer.drawing
	const { width, height } = data
	const xs = [e, a * width + e, c * height + e, a * width + c * height + e]
	const ys = [f, b * width + f, d * height + f, b * width + d * height + f]
	const x = Math.min(...xs)
	const y = Math.min(...ys)
	const items = Math.min(data.itemCount, Math.floor(data.itemInts.length / ITEM_INTS))
	const shown = opacity(shownOpacity)
	let fill: number | undefined
	let line: number | undefined
	let picture = 0
	let drawnText = 0

	for (let item = 0; item < items; item++) {
		const i = item * ITEM_INTS

		if (((data.itemInts[i + ItemInt.FLAGS] ?? 0) & ItemFlag.HIDDEN) !== 0) continue

		switch (data.itemInts[i + ItemInt.KIND]) {
			case ItemKind.PATH: {
				if ((data.itemInts[i + ItemInt.COMMAND_COUNT] ?? 0) <= 0) break

				const fillIndex = data.itemInts[i + ItemInt.FILL] ?? -1

				if (fillIndex >= 0) {
					const alpha = paintAt(data.paints, fillIndex, data.images)

					if (data.paints[fillIndex]?.kind === "image") picture = Math.max(picture, alpha)
					else fill = Math.max(fill ?? 0, alpha)
				}

				const strokeIndex = data.itemInts[i + ItemInt.STROKE] ?? -1

				if (strokeIndex >= 0) line = Math.max(line ?? 0, strokeAlpha(data.strokes, data.paints, strokeIndex, data.images))

				break
			}
			case ItemKind.IMAGE:
				picture = Math.max(picture, imageAlpha(data.images, data.itemInts[i + ItemInt.REF] ?? -1))
				break
			case ItemKind.TEXT:
				drawnText = Math.max(
					drawnText,
					drawingTextAlpha(data.texts[data.itemInts[i + ItemInt.REF] ?? -1], data.paints, data.images)
				)
				break
			default:
				break
		}
	}

	const text = Math.max(drawnText, layer.text === undefined ? 0 : pageTextAlpha(layer.text)) * shown

	return {
		hidden: false,
		x,
		y,
		width: Math.max(...xs) - x,
		height: Math.max(...ys) - y,
		area: { x: 0, y: 0, width: slide.cx / EMU_PER_PX, height: slide.cy / EMU_PER_PX },
		fillAlpha: fill === undefined ? undefined : fill * shown,
		lineAlpha: line === undefined ? undefined : line * shown,
		visibleText: text >= MACRO_TRIGGER_MIN_ALPHA,
		picture: picture * shown >= MACRO_TRIGGER_MIN_ALPHA
	}
}
