import type { DeckOp, ShapeOp } from "../ops"
import type { Deck, PlaceholderType, Run, ShapeNode, Xfrm } from "../../model"
import type { SlideRender } from "../../output"
import { oneStep } from "./batch"
import { nextShapeIdOf } from "./insert"
import { FOOTER_TYPES, LAST_FOOTER_IDX, LAYOUT_FOOTERS, PLACEHOLDER_NAMES, TITLE_TYPES } from "../placeholders"

// The Slide Master view's commands as ops, from what the page holds (the layout's render, the deck's size): Insert
// Placeholder, and the Title and Footers checkboxes of a layout (PowerPoint's Master Layout group), and the Title, Text
// and Footers of a master (its Master Layout dialog). A placeholder made on a layout has no box or formatting of its
// own where its master has one (it inherits them), else the default master's, and an index no other placeholder of the
// layout has. A placeholder hidden (the Selection Pane) is still the layout's: a checkbox shows it again rather than
// adding a second one.

export type MasterPlaceholderKind = "content" | "text" | "picture" | "chart" | "table" | "smartart" | "media"

export const MASTER_PLACEHOLDER_KINDS: readonly MasterPlaceholderKind[] = [
	"content",
	"text",
	"picture",
	"chart",
	"table",
	"smartart",
	"media"
]

const PLACEHOLDER_TYPES: Readonly<Record<MasterPlaceholderKind, PlaceholderType>> = {
	content: "obj",
	text: "body",
	picture: "pic",
	chart: "chart",
	table: "tbl",
	smartart: "dgm",
	media: "media"
}

interface LayoutPlaceholder {
	readonly id: number
	readonly type: PlaceholderType
	readonly idx: number
	// Not drawn (hidden in the Selection Pane).
	readonly hidden?: true
	// Neither it nor what it inherits from has a box.
	readonly unplaced?: true
}

// The layout's own placeholders: those its render's boxes name, then the hidden ones it carries.
export function layoutPlaceholders(render: SlideRender): LayoutPlaceholder[] {
	const out = new Map<number, LayoutPlaceholder>()

	for (const layer of render.layers) {
		const box = layer.box

		if (box?.placeholder !== undefined && !out.has(box.id)) out.set(box.id, { id: box.id, ...box.placeholder })
	}

	for (const hidden of render.hiddenPlaceholders ?? []) if (!out.has(hidden.id)) out.set(hidden.id, { ...hidden, hidden: true })

	return [...out.values()]
}

function shapeIds(render: SlideRender): number[] {
	return [
		...render.layers.flatMap(layer => (layer.box === undefined ? [] : [layer.box.id])),
		...(render.hiddenPlaceholders ?? []).map(hidden => hidden.id)
	]
}

// The placeholders of a checkbox: shown when any is drawn; else the hidden ones shown again (one that would show
// without a box given the default one in `deck`), or none (put back).
function shownOrHidden(
	render: SlideRender,
	matching: readonly LayoutPlaceholder[],
	deck: MasterDeck | undefined
): { readonly kind: "delete" | "show"; readonly ops: readonly ShapeOp[] } | undefined {
	if (matching.length === 0) return undefined

	const shown = matching.filter(placeholder => placeholder.hidden !== true)

	// Unchecked: every one goes, the hidden ones with the drawn.
	if (shown.length > 0)
		return { kind: "delete", ops: [{ family: "shape", kind: "delete", slide: render.ref, shapes: matching.map(each => each.id) }] }

	const boxes = matching.flatMap((each): ShapeOp[] => {
		const xfrm = each.unplaced !== true || deck === undefined ? undefined : defaultBox(deck, each.type)

		return xfrm === undefined ? [] : [{ family: "shape", kind: "setXfrm", target: { slide: render.ref, id: each.id }, xfrm }]
	})

	return {
		kind: "show",
		ops: [...boxes, { family: "shape", kind: "setHidden", slide: render.ref, shapes: matching.map(each => each.id), hidden: false }]
	}
}

function nextIdx(placeholders: readonly LayoutPlaceholder[]): number {
	let idx = LAST_FOOTER_IDX

	for (const placeholder of placeholders) if (placeholder.idx > idx) idx = placeholder.idx

	return idx + 1
}

// A placeholder of `kind` on the layout: `box` where drawn, else half the slide's width and height in its middle.
export function insertPlaceholderOp(deck: Pick<Deck, "size">, render: SlideRender, kind: MasterPlaceholderKind, box?: Xfrm): DeckOp {
	const id = nextShapeIdOf(shapeIds(render))
	const cx = Math.round(deck.size.cx / 2)
	const cy = Math.round(deck.size.cy / 2)
	const shape: ShapeNode = {
		id,
		name: `${PLACEHOLDER_NAMES[PLACEHOLDER_TYPES[kind]] ?? "Placeholder"} ${String(Math.max(1, id - 1))}`,
		hidden: false,
		kind: "sp",
		ph: { type: PLACEHOLDER_TYPES[kind], idx: nextIdx(layoutPlaceholders(render)), idxWritten: true },
		xfrm: box ?? {
			x: Math.round((deck.size.cx - cx) / 2),
			y: Math.round((deck.size.cy - cy) / 2),
			cx,
			cy,
			rot: 0,
			flipH: false,
			flipV: false
		},
		text: { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [] }] }
	}

	return { family: "shape", kind: "insert", slide: render.ref, shape }
}

// The checkboxes are checked while a placeholder of theirs is drawn (a hidden one is not seen).
export function hasTitle(render: SlideRender): boolean {
	return layoutPlaceholders(render).some(placeholder => placeholder.hidden !== true && TITLE_TYPES.has(placeholder.type))
}

export function hasFooters(render: SlideRender): boolean {
	return layoutPlaceholders(render).some(placeholder => placeholder.hidden !== true && FOOTER_TYPES.has(placeholder.type))
}

// A master's text placeholder (its Master Layout's Text checkbox).
export function hasText(render: SlideRender): boolean {
	return layoutPlaceholders(render).some(placeholder => placeholder.hidden !== true && placeholder.type === "body")
}

// A master's placeholders inherit nothing: one put back takes the box PowerPoint's default master gives it (its
// 16:9 master, 12192000 × 6858000 EMU), scaled to the deck's size. A layout's take their master's instead, and this
// one only where the master has none.
export type MasterDeck = Pick<Deck, "size">

const DEFAULT_MASTER_SIZE = { cx: 12_192_000, cy: 6_858_000 }

type MasterBox = "title" | "body" | "dt" | "ftr" | "sldNum"

const MASTER_BOXES: Readonly<Record<MasterBox, readonly [number, number, number, number]>> = {
	title: [838_200, 365_125, 10_515_600, 1_325_563],
	body: [838_200, 1_825_625, 10_515_600, 4_351_338],
	dt: [838_200, 6_356_350, 2_743_200, 365_125],
	ftr: [4_038_600, 6_356_350, 4_114_800, 365_125],
	sldNum: [8_610_600, 6_356_350, 2_743_200, 365_125]
}

// A master's footers with the indices PowerPoint's default master gives them, and their alignment (its text 12 pt).
const MASTER_FOOTERS: readonly { readonly type: PlaceholderType; readonly idx: number }[] = [
	{ type: "dt", idx: 2 },
	{ type: "ftr", idx: 3 },
	{ type: "sldNum", idx: 4 }
]

interface FooterLook {
	readonly box: MasterBox
	readonly algn: "l" | "ctr" | "r"
}

const MASTER_FOOTER_LOOKS: ReadonlyMap<PlaceholderType, FooterLook> = new Map<PlaceholderType, FooterLook>([
	["dt", { box: "dt", algn: "l" }],
	["ftr", { box: "ftr", algn: "ctr" }],
	["sldNum", { box: "sldNum", algn: "r" }]
])

const MASTER_FOOTER_SIZE = 1200

function masterBox(deck: MasterDeck, which: MasterBox): Xfrm {
	const [x, y, cx, cy] = MASTER_BOXES[which]
	const sx = deck.size.cx / DEFAULT_MASTER_SIZE.cx
	const sy = deck.size.cy / DEFAULT_MASTER_SIZE.cy

	return {
		x: Math.round(x * sx),
		y: Math.round(y * sy),
		cx: Math.round(cx * sx),
		cy: Math.round(cy * sy),
		rot: 0,
		flipH: false,
		flipV: false
	}
}

function defaultBox(deck: MasterDeck, type: PlaceholderType): Xfrm | undefined {
	const which = TITLE_TYPES.has(type) ? "title" : type === "body" ? "body" : MASTER_FOOTER_LOOKS.get(type)?.box

	return which === undefined ? undefined : masterBox(deck, which)
}

// The Title checkbox: the title placeholder removed, a hidden one shown again, or one put back that takes the master's
// box and style (on a layout; the default master's in `deck` where the master has none), or the default master's box
// (on the master, `master` its deck).
export function toggleTitleOp(render: SlideRender, master?: MasterDeck, deck?: MasterDeck): DeckOp {
	const [decided] = oneStep(
		shownOrHidden(
			render,
			layoutPlaceholders(render).filter(placeholder => TITLE_TYPES.has(placeholder.type)),
			master ?? deck
		)?.ops ?? []
	)

	if (decided !== undefined) return decided

	const own = master ?? (render.unplacedTypes?.includes("title") === true ? deck : undefined)
	const id = nextShapeIdOf(shapeIds(render))

	return {
		family: "shape",
		kind: "insert",
		slide: render.ref,
		shape: {
			id,
			name: `Title ${String(Math.max(1, id - 1))}`,
			hidden: false,
			kind: "sp",
			ph: { type: "title", idx: 0 },
			...(own === undefined ? {} : { xfrm: masterBox(own, "title") }),
			text: { bodyPr: own === undefined ? {} : { anchor: "ctr" }, paragraphs: [{ pPr: {}, runs: [] }] }
		},
		index: 0
	}
}

// The Text checkbox of a master: its text placeholder removed, a hidden one shown again, or one put back in the default
// master's box (its levels styled by the master's body style).
export function toggleTextOp(render: SlideRender, master: MasterDeck): DeckOp {
	const placeholders = layoutPlaceholders(render)
	const [decided] = oneStep(
		shownOrHidden(
			render,
			placeholders.filter(placeholder => placeholder.type === "body"),
			master
		)?.ops ?? []
	)

	if (decided !== undefined) return decided

	const id = nextShapeIdOf(shapeIds(render))
	const titles = placeholders.filter(placeholder => TITLE_TYPES.has(placeholder.type)).length

	return {
		family: "shape",
		kind: "insert",
		slide: render.ref,
		shape: {
			id,
			name: `${PLACEHOLDER_NAMES.body ?? "Placeholder"} ${String(Math.max(1, id - 1))}`,
			hidden: false,
			kind: "sp",
			ph: { type: "body", idx: 1, idxWritten: true },
			xfrm: masterBox(master, "body"),
			text: { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [] }] }
		},
		// Over the title, under everything else (PowerPoint's master order).
		index: titles > 0 ? 1 : 0
	}
}

// A field run of a new footer: the slide number, or the date as PowerPoint's master shows it.
function footerRuns(type: PlaceholderType, fieldId: () => string): Run[] {
	if (type === "sldNum") return [{ kind: "fld", type: "slidenum", id: fieldId(), text: "‹#›", rPr: {} }]
	if (type === "dt") return [{ kind: "fld", type: "datetimeFigureOut", id: fieldId(), text: "", rPr: {} }]

	return []
}

// The Footers checkbox: the date, footer and slide number placeholders removed (hidden ones too), or put back: the
// hidden ones shown again, and each type the layout has none of made: on a layout each takes the master's box and
// style (the default master's in `deck` for a type the master has none for), on the master (`master` its deck) the
// default master's box and alignment. `fieldId` makes a field's {GUID}.
export function toggleFootersOps(render: SlideRender, fieldId: () => string, master?: MasterDeck, deck?: MasterDeck): readonly DeckOp[] {
	const placeholders = layoutPlaceholders(render)
	const footers = placeholders.filter(placeholder => FOOTER_TYPES.has(placeholder.type))
	const decided = shownOrHidden(render, footers, master ?? deck)

	if (decided?.kind === "delete") return decided.ops

	let id = nextShapeIdOf(shapeIds(render))
	const used = new Set(placeholders.map(placeholder => placeholder.idx))
	const present = new Set(footers.map(footer => footer.type))
	let idx = 0
	const ops: ShapeOp[] = []

	if (decided !== undefined) ops.push(...decided.ops)

	for (const { type, idx: preferred } of master === undefined ? LAYOUT_FOOTERS : MASTER_FOOTERS) {
		if (present.has(type)) continue

		idx = Math.max(idx, preferred)

		while (used.has(idx)) idx++

		used.add(idx)

		const placed = master ?? (render.unplacedTypes?.includes(type) === true ? deck : undefined)
		const look = placed === undefined ? undefined : MASTER_FOOTER_LOOKS.get(type)
		const own =
			placed === undefined || look === undefined
				? undefined
				: {
						xfrm: masterBox(placed, look.box),
						lstStyle: { levels: [{ algn: look.algn, defRPr: { sz: MASTER_FOOTER_SIZE } }] }
					}

		ops.push({
			family: "shape",
			kind: "insert",
			slide: render.ref,
			shape: {
				id,
				name: `${PLACEHOLDER_NAMES[type] ?? "Placeholder"} ${String(Math.max(1, id - 1))}`,
				hidden: false,
				kind: "sp",
				ph: { type, idx, idxWritten: true, ...(type === "dt" ? { sz: "half" as const } : { sz: "quarter" as const }) },
				...(own === undefined ? {} : { xfrm: own.xfrm }),
				text: {
					bodyPr: own === undefined ? {} : { anchor: "ctr" },
					...(own === undefined ? {} : { lstStyle: own.lstStyle }),
					paragraphs: [{ pPr: {}, runs: footerRuns(type, fieldId) }]
				}
			}
		})
		id++
	}

	return oneStep(ops)
}

// A copy's name as PowerPoint gives it ("1_Title Slide", then "2_Title Slide"…), unused among `taken`.
export function copyLayoutName(name: string, taken: Iterable<string>): string {
	const names = new Set(taken)

	for (let n = 1; ; n++) {
		const candidate = `${String(n)}_${name}`

		if (!names.has(candidate)) return candidate
	}
}

// A new layout's name ("Custom Layout", then "1_Custom Layout"…), unused among `taken`.
export function newLayoutName(name: string, taken: Iterable<string>): string {
	const names = new Set(taken)

	return names.has(name) ? copyLayoutName(name, names) : name
}
