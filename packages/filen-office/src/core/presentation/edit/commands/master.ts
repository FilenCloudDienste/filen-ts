import type { DeckOp, ShapeOp } from "../ops"
import type { Deck, PlaceholderType, Run, ShapeNode, Xfrm } from "../../model"
import type { SlideRender } from "../../output"
import { oneStep } from "./batch"
import { nextShapeIdOf } from "./insert"
import { FOOTER_TYPES, LAST_FOOTER_IDX, LAYOUT_FOOTERS, PLACEHOLDER_NAMES, TITLE_TYPES } from "../placeholders"

// The Slide Master view's commands as ops, from what the page holds (the layout's render, the deck's size): Insert
// Placeholder, and the Title and Footers checkboxes of a layout (PowerPoint's Master Layout group), and the Title, Text
// and Footers of a master (its Master Layout dialog). A placeholder made on a layout has no box or formatting of its
// own where its master has one (it inherits them), and an index no other placeholder of the layout has.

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
}

// The layout's own placeholders, as its render's boxes name them.
export function layoutPlaceholders(render: SlideRender): LayoutPlaceholder[] {
	const out = new Map<number, LayoutPlaceholder>()

	for (const layer of render.layers) {
		const box = layer.box

		if (box?.placeholder !== undefined && !out.has(box.id)) out.set(box.id, { id: box.id, ...box.placeholder })
	}

	return [...out.values()]
}

function shapeIds(render: SlideRender): number[] {
	return render.layers.flatMap(layer => (layer.box === undefined ? [] : [layer.box.id]))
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

export function hasTitle(render: SlideRender): boolean {
	return layoutPlaceholders(render).some(placeholder => TITLE_TYPES.has(placeholder.type))
}

export function hasFooters(render: SlideRender): boolean {
	return layoutPlaceholders(render).some(placeholder => FOOTER_TYPES.has(placeholder.type))
}

// A master's text placeholder (its Master Layout's Text checkbox).
export function hasText(render: SlideRender): boolean {
	return layoutPlaceholders(render).some(placeholder => placeholder.type === "body")
}

// A master's placeholders inherit nothing: one put back takes the box PowerPoint's default master gives it (its
// 16:9 master, 12192000 × 6858000 EMU), scaled to the deck's size. A layout's take their master's instead.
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

// The Title checkbox: the title placeholder removed, or one put back that takes the master's box and style (on a
// layout), or the default master's box (on the master, `master` its deck).
export function toggleTitleOp(render: SlideRender, master?: MasterDeck): DeckOp {
	const titles = layoutPlaceholders(render).filter(placeholder => TITLE_TYPES.has(placeholder.type))

	if (titles.length > 0) return { family: "shape", kind: "delete", slide: render.ref, shapes: titles.map(title => title.id) }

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
			...(master === undefined ? {} : { xfrm: masterBox(master, "title") }),
			text: { bodyPr: master === undefined ? {} : { anchor: "ctr" }, paragraphs: [{ pPr: {}, runs: [] }] }
		},
		index: 0
	}
}

// The Text checkbox of a master: its text placeholder removed, or one put back in the default master's box (its
// levels styled by the master's body style).
export function toggleTextOp(render: SlideRender, master: MasterDeck): DeckOp {
	const bodies = layoutPlaceholders(render).filter(placeholder => placeholder.type === "body")

	if (bodies.length > 0) return { family: "shape", kind: "delete", slide: render.ref, shapes: bodies.map(each => each.id) }

	const id = nextShapeIdOf(shapeIds(render))
	const titles = layoutPlaceholders(render).filter(placeholder => TITLE_TYPES.has(placeholder.type)).length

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

// The Footers checkbox: the date, footer and slide number placeholders removed, or put back: on a layout each takes
// the master's box and style, on the master (`master` its deck) the default master's box and alignment.
// `fieldId` makes a field's {GUID}.
export function toggleFootersOps(render: SlideRender, fieldId: () => string, master?: MasterDeck): readonly DeckOp[] {
	const placeholders = layoutPlaceholders(render)
	const footers = placeholders.filter(placeholder => FOOTER_TYPES.has(placeholder.type))

	if (footers.length > 0) return [{ family: "shape", kind: "delete", slide: render.ref, shapes: footers.map(footer => footer.id) }]

	let id = nextShapeIdOf(shapeIds(render))
	const used = new Set(placeholders.map(placeholder => placeholder.idx))
	let idx = 0
	const ops: ShapeOp[] = []

	for (const { type, idx: preferred } of master === undefined ? LAYOUT_FOOTERS : MASTER_FOOTERS) {
		idx = Math.max(idx, preferred)

		while (used.has(idx)) idx++

		used.add(idx)

		const look = master === undefined ? undefined : MASTER_FOOTER_LOOKS.get(type)
		const own =
			master === undefined || look === undefined
				? undefined
				: {
						xfrm: masterBox(master, look.box),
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
