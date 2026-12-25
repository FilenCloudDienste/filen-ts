import { EMU_PER_PX, type TextBodyProps } from "../../../drawingml/index"
import { colorXml, fontRefXml, runPropsMarkup, type RunPaint } from "../../../presentation/render/markup"
import {
	refused,
	type Action,
	type Bullet,
	type Deck,
	type ListStyle,
	type Paragraph,
	type ParaProps,
	type Refused,
	type Run,
	type RunProps,
	type ShapeNode,
	type SlideRef,
	type Spacing,
	type TableModel,
	type TextBody
} from "../../../presentation/model"
import { partKey, Relationships } from "../../../opc/index"
import { classifyHyperlink } from "../../../presentation/actions"
import { DeckTally, DEFAULT_PRESENTATION_BUDGETS } from "../../../presentation/budget"
import { A14_NAMESPACE, canonicalOmml, declaredOmml } from "../../../presentation/math"
import { MC_NAMESPACE, NodeKind, escapeText } from "../../../xml/index"
import { fillChild, fillOf, readEffects, readFill, readLine, readTextBody, type ReadContext } from "../../read/drawing"
import { G, type PartReader } from "../../read/xml"
import type { EmitPiece, EmitResult, PptxEmitFamily } from "../types"
import {
	IMAGE_RELATIONSHIP,
	Pieces,
	URIS,
	actionPieces,
	attr,
	childElements,
	fillMarkup,
	lineMarkup,
	mergeChildren,
	readerOf,
	registerTextBody,
	sameModel,
	sourceNode,
	splicing,
	unmodeledAttributes,
	type EmitContext,
	type Pristine
} from "./shape"
import { isRefused } from "../../../presentation/refusal"

// The text family's PresentationML: p:txBody of a shape (ECMA-376 Part 1 §21.1.2: a:bodyPr, a:lstStyle, a:p with
// a:r, a:br, a:fld and a:endParaRPr). Paragraphs, runs and their properties are written from the model; whatever the
// model does not hold of a property element (an attribute or child it does not read: dirty flags, a:rtl, extension
// lists) is kept from the source element in the same place. In splice mode a paragraph, its pPr, a run or its a:rPr
// that reads back as the model holds it is its source span. A run's paints the model holds in part and its links are
// kept from the source run that has them, wherever an edit put the run.

// Characters XML 1.0 cannot hold (§2.2): a body holding one is refused, never written broken.
function invalidXml(text: string): boolean {
	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index)

		if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0xfffe || code === 0xffff) return true
	}

	return false
}

function spacingXml(tag: string, spacing: Spacing | undefined): string {
	if (spacing === undefined) return ""

	return "pct" in spacing
		? `<a:${tag}><a:spcPct${attr("val", spacing.pct)}/></a:${tag}>`
		: `<a:${tag}><a:spcPts${attr("val", spacing.pts)}/></a:${tag}>`
}

const RUN_ATTRIBUTES: ReadonlySet<string> = new Set([
	"sz",
	"b",
	"i",
	"u",
	"strike",
	"baseline",
	"cap",
	"spc",
	"kern",
	"lang",
	"altLang",
	"noProof"
])
const RUN_CHILDREN: ReadonlySet<string> = new Set([
	"ln",
	"noFill",
	"solidFill",
	"gradFill",
	"blipFill",
	"pattFill",
	"grpFill",
	"effectLst",
	"highlight",
	"uLnTx",
	"uLn",
	"uFillTx",
	"uFill",
	"latin",
	"ea",
	"cs",
	"sym",
	"hlinkClick",
	"hlinkMouseOver"
])

// a:rPr / a:defRPr / a:endParaRPr (CT_TextCharacterProperties, §21.1.2.3.2) from the model; `source` is the element
// it replaces (its unmodeled attributes and children stay), `place` where the run they are of stood in the source.
export function runPropsXml(
	context: TextContext,
	tag: string,
	props: RunProps,
	source: number,
	place?: RunPlace
): readonly EmitPiece[] | Refused {
	const modelled = runPropsMarkup<EmitPiece>(props, {
		fill: fill => fillMarkup(context, fill),
		line: (line, lineTag) => lineMarkup(context, line, lineTag),
		kept: paint => {
			const kept = paintSource(context, paint, props[paint], source, place)

			return kept < 0 ? undefined : { hole: kept }
		}
	})

	if (isRefused(modelled)) return modelled

	const out = new Pieces().text(`<${tag}${modelled.attributes}${unmodeledAttributes(context, source, RUN_ATTRIBUTES)}`)
	const children = new Pieces()

	children.append(modelled.children)

	for (const [name, action] of [
		["hlinkClick", props.hlinkClick],
		["hlinkMouseOver", props.hlinkMouseOver]
	] as const) {
		if (action === undefined) continue

		const kept = actionSource(context, name, action, source, place)
		const markup = actionPieces(context, `a:${name}`, action, kept, true)

		if (markup !== undefined) children.append(markup)
		else if (kept >= 0) children.hole(kept)
		else return refused("unsupported", `A ${action.kind} text action cannot be written from the model`)
	}

	// What the model does not read (a:rtl, a:extLst…) stays, after what it writes (both are last in the sequence).
	const document = context.document

	if (document !== undefined && source >= 0) {
		const r = readerOf(context)

		for (const child of childElements(document, source)) {
			if (r?.group(child) === G.A && RUN_CHILDREN.has(document.localName(child))) continue

			children.hole(child)
		}
	}

	if (children.out.length === 0) return out.text("/>").out

	return out.text(">").append(children.out).text(`</${tag}>`).out
}

const PARA_ATTRIBUTES: ReadonlySet<string> = new Set([
	"lvl",
	"algn",
	"marL",
	"marR",
	"indent",
	"defTabSz",
	"rtl",
	"eaLnBrk",
	"latinLnBrk",
	"hangingPunct",
	"fontAlgn"
])

function bulletXml(context: EmitContext, bullet: Bullet | undefined): string {
	if (bullet === undefined) return ""

	switch (bullet.kind) {
		case "none":
			return "<a:buNone/>"
		case "char":
			return `<a:buChar${attr("char", bullet.char)}/>`
		case "autoNum":
			return `<a:buAutoNum${attr("type", bullet.scheme)}${attr("startAt", bullet.startAt)}/>`
		case "blip":
			return `<a:buBlip><a:blip${attr("r:embed", context.parts.relate(bullet.part, IMAGE_RELATIONSHIP))}/></a:buBlip>`
	}
}

// a:pPr / a:lvlNpPr / a:defPPr (CT_TextParagraphProperties, §21.1.2.2.7) from the model; `source`'s unmodeled
// attributes and its extension list stay.
export function paraPropsXml(context: EmitContext, tag: string, props: ParaProps, source: number): readonly EmitPiece[] | Refused {
	const out = new Pieces().text(
		`<${tag}${attr("marL", props.marL)}${attr("marR", props.marR)}${attr("lvl", props.lvl)}` +
			`${attr("indent", props.indent)}${attr("algn", props.algn)}${attr("defTabSz", props.defTabSz)}${attr("rtl", props.rtl)}` +
			`${attr("eaLnBrk", props.eaLnBrk)}${attr("fontAlgn", props.fontAlgn)}${attr("latinLnBrk", props.latinLnBrk)}` +
			`${attr("hangingPunct", props.hangingPunct)}` +
			unmodeledAttributes(context, source, PARA_ATTRIBUTES)
	)
	const children = new Pieces()

	children.text(spacingXml("lnSpc", props.lnSpc) + spacingXml("spcBef", props.spcBef) + spacingXml("spcAft", props.spcAft))

	if (props.buClr === "text") children.text("<a:buClrTx/>")
	else if (props.buClr !== undefined) children.text(`<a:buClr>${colorXml(props.buClr)}</a:buClr>`)

	if (props.buSz === "text") children.text("<a:buSzTx/>")
	else if (props.buSz !== undefined)
		children.text("pct" in props.buSz ? `<a:buSzPct${attr("val", props.buSz.pct)}/>` : `<a:buSzPts${attr("val", props.buSz.pts)}/>`)

	if (props.buFont === "text") children.text("<a:buFontTx/>")
	else children.text(fontRefXml("buFont", props.buFont))

	children.text(bulletXml(context, props.bullet))

	if (props.tabs !== undefined) {
		children.text(
			props.tabs.length === 0
				? "<a:tabLst/>"
				: `<a:tabLst>${props.tabs.map(tab => `<a:tab${attr("pos", tab.pos)}${attr("algn", tab.algn)}/>`).join("")}</a:tabLst>`
		)
	}

	if (props.defRPr !== undefined) {
		const r = readerOf(context)
		const sourceDef = r === undefined || source < 0 ? -1 : r.child(source, G.A, "defRPr")
		const def = runPropsXml(context, "a:defRPr", props.defRPr, sourceDef)

		if (isRefused(def)) return def

		children.append(def)
	}

	const r = readerOf(context)
	const extLst = r === undefined || source < 0 ? -1 : r.child(source, G.A, "extLst")

	if (extLst >= 0) children.hole(extLst)
	if (children.out.length === 0) return out.text("/>").out

	return out.text(">").append(children.out).text(`</${tag}>`).out
}

// a:lstStyle (CT_TextListStyle): a:defPPr, a:lvl1pPr…a:lvl9pPr, from the model; the source's extension list kept.
export function listStyleXml(context: EmitContext, list: ListStyle, source: number, tag = "a:lstStyle"): readonly EmitPiece[] | Refused {
	const out = new Pieces().text(`<${tag}>`)
	const r = readerOf(context)
	const sourceLevel = (local: string): number => (r === undefined || source < 0 ? -1 : r.child(source, G.A, local))

	if (list.def !== undefined) {
		const def = paraPropsXml(context, "a:defPPr", list.def, sourceLevel("defPPr"))

		if (isRefused(def)) return def

		out.append(def)
	}

	for (let level = 0; level < 9; level++) {
		const props = list.levels[level]

		if (props === undefined) continue

		const written = paraPropsXml(context, `a:lvl${String(level + 1)}pPr`, props, sourceLevel(`lvl${String(level + 1)}pPr`))

		if (isRefused(written)) return written

		out.append(written)
	}

	const extLst = sourceLevel("extLst")

	if (extLst >= 0) out.hole(extLst)

	return out.text(`</${tag}>`).out
}

const BODY_ATTRIBUTES: ReadonlySet<string> = new Set([
	"lIns",
	"tIns",
	"rIns",
	"bIns",
	"anchor",
	"anchorCtr",
	"vert",
	"wrap",
	"rot",
	"upright",
	"numCol",
	"spcCol",
	"vertOverflow",
	"horzOverflow"
])
const AUTOFIT: ReadonlySet<string> = new Set(["noAutofit", "normAutofit", "spAutoFit"])

function inset(value: number | undefined): number | undefined {
	return value === undefined || Number.isNaN(value) ? undefined : Math.round(value * EMU_PER_PX)
}

// a:bodyPr (CT_TextBodyProperties, §21.1.2.1.1) from the model's attributes as written; the source's unmodeled
// attributes and children (prstTxWarp, scene3d, sp3d, flatTx, extLst) stay in place, except on a placeholder Reset
// Slide put back to its layout's formatting (`reset`, model.ts formatReset), which drops all but the fit and extLst.
export function bodyPrXml(context: EmitContext, props: Partial<TextBodyProps>, source: number, reset = false): readonly EmitPiece[] {
	const kept = reset ? () => "" : () => "keep"
	const insets = props.insets
	const out = new Pieces().text(
		`<a:bodyPr${attr("rot", props.rotation === undefined ? undefined : props.rotation * 60000)}${attr("vert", props.vertical)}` +
			`${attr("wrap", props.wrap === undefined ? undefined : props.wrap ? "square" : "none")}` +
			`${attr("lIns", inset(insets?.left))}${attr("tIns", inset(insets?.top))}${attr("rIns", inset(insets?.right))}${attr("bIns", inset(insets?.bottom))}` +
			`${attr("numCol", props.columns)}${attr("spcCol", props.columnSpacing === undefined ? undefined : props.columnSpacing * EMU_PER_PX)}` +
			`${attr("anchor", props.anchor)}${attr("anchorCtr", props.anchorCenter)}${attr("upright", props.upright)}` +
			`${attr("vertOverflow", props.verticalOverflow)}${attr("horzOverflow", props.horizontalOverflow)}` +
			(reset ? "" : unmodeledAttributes(context, source, BODY_ATTRIBUTES)) +
			">"
	)
	const autofit =
		props.autofit === "shape"
			? "<a:spAutoFit/>"
			: props.autofit === "normal"
				? `<a:normAutofit${props.fontScale === undefined || props.fontScale === 1 ? "" : attr("fontScale", props.fontScale * 100000)}` +
					`${props.lineSpacingReduction === undefined || props.lineSpacingReduction === 0 ? "" : attr("lnSpcReduction", props.lineSpacingReduction * 100000)}/>`
				: props.autofit === "none"
					? "<a:noAutofit/>"
					: ""

	mergeChildren(
		context,
		source,
		[
			{ match: (local, g) => g === G.A && local === "prstTxWarp", write: kept },
			{ match: (local, g) => g === G.A && AUTOFIT.has(local), write: () => autofit },
			{ match: (local, g) => g === G.A && local === "scene3d", write: kept },
			{ match: (local, g) => g === G.A && (local === "sp3d" || local === "flatTx"), write: kept },
			{ match: (local, g) => g === G.A && local === "extLst", write: () => "keep" }
		],
		out
	)

	return out.text("</a:bodyPr>").out
}

// The run elements of a source paragraph, in the order the reader models them (r, br, fld, a14:m,
// mc:AlternateContent).
function sourceRuns(context: EmitContext, paragraph: number): number[] {
	const r = readerOf(context)

	if (r === undefined || paragraph < 0) return []

	const out: number[] = []

	for (let child = r.first(paragraph); child >= 0; child = r.next(child)) {
		const group = r.group(child)
		const local = r.local(child)

		if (
			(group === G.MC && local === "AlternateContent") ||
			(group === G.A14 && local === "m") ||
			(group === G.A && (local === "r" || local === "br" || local === "fld"))
		)
			out.push(child)
	}

	return out
}

// Where the run being written stood in the source: its source paragraph as it reads (undefined: not known), whether
// that read holds its actions, and its index there.
interface RunPlace {
	readonly paragraph: Paragraph | undefined
	readonly actions: boolean
	readonly index: number
}

type ActionName = "hlinkClick" | "hlinkMouseOver"

// The properties the source run at a place reads with; undefined for none, or for content without its own a:rPr.
function placeProps(place: RunPlace): RunProps | undefined {
	const run = place.paragraph?.runs[place.index]

	return run === undefined || run.kind === "opaque" || run.kind === "math" ? undefined : run.rPr
}

function* tableParagraphs(table: TableModel): Generator<Paragraph> {
	for (const row of table.rows) for (const cell of row.cells) yield* cell.text.paragraphs
}

// The slide as its source reads; without that read (a copy), the table a cell is written for.
function heldSource(context: TextContext): Pristine | TableModel | undefined {
	return context.pristine ?? (context.relationships === undefined ? undefined : context.table)
}

// The paragraphs of a held source, those of its tables' cells too.
function* heldParagraphs(held: Pristine | TableModel): Generator<Paragraph> {
	if (!("shapes" in held)) {
		yield* tableParagraphs(held)

		return
	}

	for (const shape of held.shapes.values()) {
		yield* shape.text?.paragraphs ?? []

		if (shape.frame?.kind === "table") yield* tableParagraphs(shape.frame.table)
	}
}

const HELD_PARAGRAPHS = new WeakMap<object, ReadonlyMap<number, Paragraph>>()

// The source paragraph a paragraph was, as it reads: in its body, else where an edit took it from on the slide.
function originOf(context: TextContext, node: number): Paragraph | undefined {
	const held = heldSource(context)
	const own = node < 0 ? undefined : context.basis?.paragraphs.get(node)

	if (own !== undefined || node < 0 || held === undefined) return own

	let paragraphs = HELD_PARAGRAPHS.get(held)

	if (paragraphs === undefined) {
		const found = new Map<number, Paragraph>()

		for (const paragraph of heldParagraphs(held)) if (paragraph.src?.format === "pptx") found.set(paragraph.src.node, paragraph)

		HELD_PARAGRAPHS.set(held, (paragraphs = found))
	}

	return paragraphs.get(node)
}

// A model value as a string, equal for two values sameModel calls equal.
function modelKey(value: unknown): string {
	return JSON.stringify(value, (name, item: unknown) => {
		if (name === "src") return undefined
		if (typeof item === "number" && Number.isNaN(item)) return "NaN"
		if (item === null || typeof item !== "object" || Array.isArray(item)) return item

		return Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
	})
}

// What a run looks for a source element of: a paint or an action, an action in any colour of its link or in its own.
interface Wanted {
	readonly name: RunPaint | ActionName
	readonly value: RunProps[RunPaint | ActionName]
	readonly anyColour?: boolean
}

function uncoloured(action: Action): Action {
	const { color: _color, ...target } = action

	return target
}

// Whether two actions do the same, whatever colour their link is drawn in.
function sameAction(a: Action | undefined, b: Action): boolean {
	return a !== undefined && sameModel(uncoloured(a), uncoloured(b))
}

// What run properties have of what is wanted, comparable with its value; undefined for a paint the model holds whole.
function wantedOf(props: RunProps, { name, anyColour }: Wanted): Wanted["value"] {
	if (name !== "hlinkClick" && name !== "hlinkMouseOver") return heldInPart(props[name]) ? props[name] : undefined

	const action = props[name]

	return action === undefined || anyColour !== true ? action : uncoloured(action)
}

function wantedElement(r: PartReader, rPr: number, name: Wanted["name"]): number {
	return name === "fill" ? fillChild(r, rPr) : r.child(rPr, G.A, name === "effects" ? "effectLst" : name)
}

// Whether the prefixes an element of the source uses mean at `context.into` what they mean where it stands.
function bindsHere(context: TextContext, r: PartReader, element: number): boolean {
	const { document, namespaces } = r
	const into = context.into

	// A copier writes its own prefixes.
	if (into === undefined || context.copier !== undefined) return true

	const scope = namespaces.inScope(into)

	if (namespaces.inScope(element) === scope) return true

	const declares = (node: number, prefix: string): boolean => {
		for (let at = node; at >= element; at = document.parent(at))
			if (namespaces.declarations().get(at)?.has(prefix) === true) return true

		return false
	}

	for (let node = element; node < document.count && document.start(node) < document.end(element); node++) {
		if (document.kinds[node] !== NodeKind.Element) continue

		const prefixes = [document.prefix(node)]

		for (const { name } of document.attributes(node)) {
			const colon = name.indexOf(":")

			if (colon > 0 && !name.startsWith("xmlns:") && !name.startsWith("xml:")) prefixes.push(name.slice(0, colon))
		}

		for (const prefix of prefixes) {
			if ((namespaces.inScope(node).get(prefix) ?? "") !== (scope.get(prefix) ?? "") && !declares(node, prefix)) return false
		}
	}

	return true
}

const DONORS = new WeakMap<object, Map<string, ReadonlyMap<string, number>>>()

// The first a:rPr of each value (modelKey) the runs of a held source have of what is wanted, collected once per
// source: a style put on every run looks for its paints from each of them.
function donorsOf(
	context: TextContext,
	r: PartReader,
	held: object,
	paragraphs: Iterable<Paragraph>,
	wanted: Wanted
): ReadonlyMap<string, number> {
	const groups = DONORS.get(held) ?? new Map<string, ReadonlyMap<string, number>>()
	const group = `${wanted.name}${wanted.anyColour === true ? " in any colour" : ""}`
	const known = groups.get(group)

	if (known !== undefined) return known

	const found = new Map<string, number>()
	const add = (props: RunProps | undefined, rPr: () => number): void => {
		const value = props === undefined ? undefined : wantedOf(props, wanted)
		const key = value === undefined ? undefined : modelKey(value)

		if (key !== undefined && !found.has(key)) found.set(key, rPr())
	}

	for (const paragraph of paragraphs) {
		if (paragraph.src?.format !== "pptx") continue

		const node = paragraph.src.node
		let runs: readonly number[] | undefined

		paragraph.runs.forEach((run, index) => {
			if (run.kind === "opaque" || run.kind === "math") return

			add(run.rPr, () => r.child((runs ??= sourceRuns(context, node))[index] ?? -1, G.A, "rPr"))
		})
		add(paragraph.endRPr, () => r.child(node, G.A, "endParaRPr"))
	}

	DONORS.set(held, groups.set(group, found))

	return found
}

// The element of a source run that has what is wanted: of the run's own paragraph the nearest its place (else its
// a:endParaRPr, whose properties words typed there take), else the first of its body, else (`wide`) of its slide; -1
// when none. A run split, moved or shifted by an edit no longer stands where its source run does.
function donorElement(context: TextContext, place: RunPlace | undefined, wanted: Wanted, wide: boolean): number {
	const r = readerOf(context)

	if (r === undefined) return -1

	const element = (rPr: number): number => {
		const found = rPr < 0 ? -1 : wantedElement(r, rPr, wanted.name)

		return found >= 0 && bindsHere(context, r, found) ? found : -1
	}
	const own = place?.paragraph

	if (own?.src?.format === "pptx" && place !== undefined) {
		const matches = (props: RunProps): boolean => sameModel(wantedOf(props, wanted), wanted.value)
		let best = -1
		let found = -1

		own.runs.forEach((run, at) => {
			if (run.kind === "opaque" || run.kind === "math" || !matches(run.rPr)) return
			if (best < 0 || Math.abs(at - place.index) < Math.abs(best - place.index)) best = at
		})

		if (best >= 0) found = element(r.child(sourceRuns(context, own.src.node)[best] ?? -1, G.A, "rPr"))
		else if (own.endRPr !== undefined && matches(own.endRPr)) found = element(r.child(own.src.node, G.A, "endParaRPr"))

		if (found >= 0) return found
	}

	const key = modelKey(wanted.value)
	const body = context.basis?.body
	const slide = wide ? heldSource(context) : undefined
	const found = body === undefined ? -1 : element(donorsOf(context, r, body, body.paragraphs, wanted).get(key) ?? -1)

	if (found >= 0 || slide === undefined) return found

	return element(donorsOf(context, r, slide, heldParagraphs(slide), wanted).get(key) ?? -1)
}

// The links of a body's runs that their own source runs did not have: those an edit moved there (linkKey).
function movedLinks(context: TextContext, paragraphs: readonly Paragraph[]): ReadonlySet<string> {
	const moved = new Set<string>()

	for (const paragraph of paragraphs) {
		const origin = originOf(context, sourceNode(context, paragraph.src))

		paragraph.runs.forEach((run, index) => {
			if (run.kind === "opaque") return

			const before = placeProps({ paragraph: origin, actions: true, index })

			for (const name of ["hlinkClick", "hlinkMouseOver"] as const) {
				const action = run.rPr[name]

				if (action !== undefined && !sameAction(before?.[name], action)) moved.add(linkKey(name, action))
			}
		})
	}

	return moved
}

function linkKey(name: ActionName, action: Action): string {
	return `${name} ${modelKey(uncoloured(action))}`
}

// The source element (`name`) a run's action is written over: that of the source run at its place when it does the
// same, else of one that does, as PowerPoint copies a link onto every piece of its run. A link given another target
// keeps the element at its place, unless its old link now stands in a run that did not have it in the source. An
// action only its source can write (a refused one) is looked for on the whole slide, first in the colour it has.
function actionSource(context: TextContext, name: ActionName, action: Action, source: number, place: RunPlace | undefined): number {
	const r = readerOf(context)

	if (r === undefined) return -1

	const kept = source < 0 ? -1 : r.child(source, G.A, name)

	if (kept >= 0 && (place === undefined || !place.actions)) return kept

	const before = place === undefined ? undefined : placeProps(place)?.[name]
	const same = kept >= 0 && sameAction(before, action)
	const sourceOnly = action.kind === "refused" || (action.kind === "slide" && context.slidePart?.(action.slide) === undefined)

	if (same && (!sourceOnly || before?.color === action.color)) return kept
	if (place === undefined && !sourceOnly) return kept

	if (sourceOnly) {
		const exact = donorElement(context, place, { name, value: action }, true)

		if (exact >= 0) return exact
	}

	if (same) return kept

	const donor = donorElement(context, place, { name, value: uncoloured(action), anyColour: true }, sourceOnly)

	if (donor >= 0) return donor
	// Another target written for an action only its source can write: a save's check refuses it and reverts that edit,
	// nothing checks a copy.
	if (sourceOnly) return context.pristine === undefined ? -1 : kept

	return before !== undefined && context.linkMoved?.(name, before) === true ? -1 : kept
}

// Whether the model may hold less of a paint than its source element says (a gradient's tile rectangle, a picture's
// adjustments, a line's miter limit, a reflection's alignment); a plain colour it holds whole.
function heldInPart(paint: RunProps[RunPaint]): boolean {
	if (paint === undefined || typeof paint === "string") return false

	return !("kind" in paint) || paint.kind === "gradient" || paint.kind === "picture"
}

function readPaint(context: EmitContext, r: PartReader, paint: RunPaint, node: number): RunProps[RunPaint] {
	const read: ReadContext = {
		reader: r,
		part: context.parts.owner,
		epoch: 0,
		relationships: context.relationships ?? internalRelationships(context, r, node),
		tally: new DeckTally(DEFAULT_PRESENTATION_BUDGETS),
		action: () => undefined
	}

	switch (paint) {
		case "ln":
		case "uLn":
			return readLine(read, node)
		case "fill":
			return readFill(read, node)
		case "uFill":
			return fillOf(read, node)
		case "effects":
			return readEffects(read, node)
	}
}

// The source element a paint of a:rPr stays as: that of the element replaced when it reads as the model holds it,
// else of a source run with that paint; -1 to write the paint from the model.
function paintSource(
	context: TextContext,
	paint: RunPaint,
	value: RunProps[RunPaint],
	source: number,
	place: RunPlace | undefined
): number {
	const r = readerOf(context)

	if (r === undefined || !heldInPart(value)) return -1

	const own = source < 0 ? -1 : wantedElement(r, source, paint)

	if (own >= 0 && sameModel(readPaint(context, r, paint, own), value) && bindsHere(context, r, own)) return own

	return place === undefined ? -1 : donorElement(context, place, { name: paint, value }, true)
}

function runXml(context: TextContext, run: Run, source: number, place: RunPlace): readonly EmitPiece[] | Refused {
	const r = readerOf(context)
	const rPr = r === undefined || source < 0 ? -1 : r.child(source, G.A, "rPr")
	const before = placeProps(place)
	// Actions the source's read does not hold cannot be told unchanged.
	const comparable = place.actions || r === undefined || (r.child(rPr, G.A, "hlinkClick") < 0 && r.child(rPr, G.A, "hlinkMouseOver") < 0)
	const rPrPieces = (props: RunProps): readonly EmitPiece[] | Refused => {
		// An empty a:rPr is written only where the source has one (it is optional, §21.1.2.3.8).
		if (rPr < 0 && Object.keys(props).length === 0) return []
		if (r !== undefined && rPr >= 0 && comparable && before !== undefined && sameModel(props, before) && bindsHere(context, r, rPr))
			return [{ hole: rPr }]

		return runPropsXml(context, "a:rPr", props, rPr, place)
	}

	switch (run.kind) {
		case "math": {
			if (invalidXml(run.text) || canonicalOmml(run.omml) !== run.omml)
				return refused("malformed", "An equation that does not read back")

			const props = rPrPieces(run.rPr)

			if (isRefused(props)) return props

			// The equation's characters as a plain run: what a consumer without Office Math shows.
			const plain = new Pieces()
				.text("<a:r>")
				.append(props)
				.text(`<a:t>${escapeText(run.text)}</a:t></a:r>`).out

			if (context.mathAsText === true) return plain

			const math = `<a14:m xmlns:a14="${A14_NAMESPACE}">${declaredOmml(run.omml)}</a14:m>`

			// Inside a shape PowerPoint's way (an a14 Choice) the equation stands as it is; elsewhere it is an a14 Choice
			// of its own (ECMA-376 Part 3 §10.2), its Fallback its characters.
			return context.mathChoice === true
				? [math]
				: new Pieces()
						.text(
							`<mc:AlternateContent xmlns:mc="${MC_NAMESPACE}"><mc:Choice xmlns:a14="${A14_NAMESPACE}" Requires="a14">${math}</mc:Choice><mc:Fallback>`
						)
						.append(plain)
						.text("</mc:Fallback></mc:AlternateContent>").out
		}
		case "opaque": {
			const node = sourceNode(context, run.src)

			return node < 0 ? refused("unsupported", "Run content kept as its source, without its source") : [{ hole: node }]
		}
		case "br": {
			const props = rPrPieces(run.rPr)

			return isRefused(props) ? props : new Pieces().text("<a:br>").append(props).text("</a:br>").out
		}
		case "r":
		case "fld": {
			if (invalidXml(run.text)) return refused("malformed", "Text holding characters XML cannot hold")

			const props = rPrPieces(run.rPr)

			if (isRefused(props)) return props

			const out = new Pieces()

			if (run.kind === "r") {
				out.text("<a:r>")
			} else {
				out.text(`<a:fld${attr("id", run.id)}${attr("type", run.type === "" ? undefined : run.type)}>`)
			}

			out.append(props)

			if (run.kind === "fld" && r !== undefined && source >= 0) {
				const pPr = r.child(source, G.A, "pPr")

				if (pPr >= 0) out.hole(pPr)
			}

			return out.text(`<a:t>${escapeText(run.text)}</a:t>${run.kind === "r" ? "</a:r>" : "</a:fld>"}`).out
		}
	}
}

// One a:p: the source span when it reads back as the model holds it (splice), else written from the model, its pPr
// and runs matched with the source paragraph's by position (a run's paints and links by what they are, RunPlace).
function paragraphXml(body: TextContext, paragraph: Paragraph, basis: Basis | undefined): readonly EmitPiece[] | Refused {
	const node = sourceNode(body, paragraph.src)
	const pristine = node < 0 ? undefined : basis?.paragraphs.get(node)
	const same = basis?.same ?? sameModel

	// A Fallback (mathAsText) writes an equation's characters, never its source.
	const asText = body.mathAsText === true

	if (pristine !== undefined && same(paragraph, pristine) && !(asText && paragraph.runs.some(run => run.kind === "math")))
		return [{ hole: node }]

	const r = readerOf(body)
	// Its own declarations hold in it, those around it only where it stays in its body.
	const context = r !== undefined && node >= 0 && r.document.parent(node) === body.into ? { ...body, into: node } : body
	const out = new Pieces().text(node >= 0 ? `<a:p${unmodeledAttributes(context, node, new Set())}>` : "<a:p>")
	const pPrNode = r === undefined || node < 0 ? -1 : r.child(node, G.A, "pPr")

	if (pPrNode >= 0 && pristine !== undefined && same(paragraph.pPr, pristine.pPr)) {
		out.hole(pPrNode)
	} else if (Object.keys(paragraph.pPr).length > 0 || pPrNode >= 0) {
		const pPr = paraPropsXml(context, "a:pPr", paragraph.pPr, pPrNode)

		if (isRefused(pPr)) return pPr

		out.append(pPr)
	}

	const runs = sourceRuns(context, node)
	// A paragraph moved here from another body of the slide (between a table's cells) reads as it did there.
	const origin = originOf(context, node)
	const actions = pristine === undefined ? origin !== undefined : basis?.actions === true

	for (let index = 0; index < paragraph.runs.length; index++) {
		const run = paragraph.runs[index]
		const source = runs[index] ?? -1

		if (run === undefined) continue
		if (source >= 0 && pristine !== undefined && same(run, pristine.runs[index]) && !(asText && run.kind === "math")) {
			out.hole(source)

			continue
		}

		const written = runXml(context, run, source, { paragraph: origin, actions, index })

		if (isRefused(written)) return written

		out.append(written)
	}

	if (paragraph.endRPr !== undefined) {
		const endNode = r === undefined || node < 0 ? -1 : r.child(node, G.A, "endParaRPr")

		if (endNode >= 0 && pristine !== undefined && same(paragraph.endRPr, pristine.endRPr)) {
			out.hole(endNode)
		} else {
			const end = runPropsXml(context, "a:endParaRPr", paragraph.endRPr, endNode)

			if (isRefused(end)) return end

			out.append(end)
		}
	}

	if (r !== undefined && node >= 0) {
		const extLst = r.child(node, G.A, "extLst")

		if (extLst >= 0) out.hole(extLst)
	}

	return out.text("</a:p>").out
}

// What "as the source reads" means for a body: the pristine read (splice), or the source body read again here (model
// mode), whose actions are compared only when the source's relationships are at hand (without them a hyperlink
// reads as nothing, so actions are left out of the comparison and kept by their source elements).
interface Basis {
	readonly body: TextBody
	readonly paragraphs: ReadonlyMap<number, Paragraph>
	// Whether its hyperlinks are read (else a run reads as if it had none).
	readonly actions: boolean
	readonly same: (a: unknown, b: unknown) => boolean
}

// The source's hyperlinks as the deck's reader classifies them, given by a write into the deck's own package: a slide
// not parsed yet, or deleted since, is known only there.
export interface SourceActions {
	readonly sourceAction?: (reader: PartReader, relationships: Relationships, node: number) => Action | undefined
}

// The context a body's text is written in.
export type TextContext = EmitContext &
	SourceActions & {
		// Where an edited run may come from: the body's basis and, for a cell's, its table as the source reads.
		readonly basis?: Basis | undefined
		readonly table?: TableModel | undefined
		// The source element around what is written: its namespaces are those in scope there.
		readonly into?: number
		// Whether a run of the body has this link and its own source run did not.
		readonly linkMoved?: (name: ActionName, action: Action) => boolean
	}

const ACTION_KEYS: ReadonlySet<string> = new Set(["hlinkClick", "hlinkMouseOver"])

function withoutActions(value: unknown): unknown {
	if (value === null || typeof value !== "object" || ArrayBuffer.isView(value)) return value
	if (Array.isArray(value)) return value.map(withoutActions)

	const out: Record<string, unknown> = {}

	for (const [key, item] of Object.entries(value as Record<string, unknown>)) if (!ACTION_KEYS.has(key)) out[key] = withoutActions(item)

	return out
}

function basisOf(context: EmitContext, shape: ShapeNode, source: number): Basis | undefined {
	if (splicing(context)) {
		const body = context.pristine?.shapes.get(sourceNode(context, shape.src))?.text

		return body === undefined || context.pristine === undefined
			? undefined
			: { body, paragraphs: context.pristine.paragraphs, actions: true, same: sameModel }
	}

	const r = readerOf(context)

	if (r === undefined || source < 0) return undefined

	const relationships = context.relationships
	const read = readTextBody(
		{
			reader: r,
			part: shape.src?.part ?? context.parts.owner,
			epoch: shape.src?.epoch ?? 0,
			relationships: relationships ?? internalRelationships(context, r, source),
			tally: new DeckTally(DEFAULT_PRESENTATION_BUDGETS),
			action: node => (relationships === undefined ? undefined : classifyNode(context, r, relationships, node))
		},
		source
	)
	const paragraphs = new Map<number, Paragraph>()

	for (const paragraph of read.paragraphs) if (paragraph.src !== undefined) paragraphs.set(paragraph.src.node, paragraph)

	return {
		body: read,
		paragraphs,
		actions: relationships !== undefined,
		same: relationships === undefined ? (a, b) => sameModel(withoutActions(a), withoutActions(b)) : sameModel
	}
}

// A body the caller holds as its source reads (a table cell's pristine text in splice mode), actions compared too.
function heldBasis(body: TextBody): Basis {
	const paragraphs = new Map<number, Paragraph>()

	for (const paragraph of body.paragraphs) if (paragraph.src?.format === "pptx") paragraphs.set(paragraph.src.node, paragraph)

	return { body, paragraphs, actions: true, same: sameModel }
}

// The internal relationships a source subtree names, from the emit's PartsApi (picture fills and bullets resolve to
// their parts; external targets stay unknown, so actions are not compared).
function internalRelationships(context: EmitContext, r: NonNullable<ReturnType<typeof readerOf>>, source: number): Relationships {
	const document = r.document
	const seen = new Map<string, string>()

	for (let node = source; node < document.count && document.start(node) < document.end(source); node++) {
		if (document.kinds[node] !== NodeKind.Element) continue

		for (const attribute of document.attributes(node)) {
			const colon = attribute.name.indexOf(":")

			if (colon < 0 || seen.has(attribute.value)) continue
			if (r.namespaces.uri(node, attribute.name.slice(0, colon)) !== URIS["r"]) continue

			const target = context.parts.target(attribute.value)

			if (target !== undefined) seen.set(attribute.value, target)
		}
	}

	return new Relationships(
		[...seen].map(([id, target]) => ({
			id,
			type: "",
			target,
			external: false,
			partName: target.startsWith("/") ? target.slice(1) : target
		}))
	)
}

// The deck's slides by part key, built on a part's first slide jump and kept while the deck is as it was (a source
// package's relationships outlive one save).
interface SlidesByPart {
	readonly deck: Deck
	readonly revision: number
	readonly parsed: number
	readonly slides: ReadonlyMap<string, SlideRef>
}

const SLIDES_BY_PART = new WeakMap<Relationships, SlidesByPart>()

function slidesByPart(context: EmitContext, relationships: Relationships): ReadonlyMap<string, SlideRef> {
	const deck = context.deck
	const held = SLIDES_BY_PART.get(relationships)

	if (held?.deck === deck && held.revision === deck.revision && held.parsed === deck.nodes.size) return held.slides

	const slides = new Map<string, SlideRef>()

	for (const ref of deck.slides) {
		const part = deck.nodes.get(ref)?.part

		if (part !== undefined) slides.set(partKey(part), ref)
	}

	SLIDES_BY_PART.set(relationships, { deck, revision: deck.revision, parsed: deck.nodes.size, slides })

	return slides
}

// A hyperlink element classified as the reader classifies it: by the context's reader when it has one, else a slide
// jump by part key (case and percent-encoding folded), against the source part names of the deck's parsed slides.
export function classifyNode(
	context: EmitContext & SourceActions,
	r: PartReader,
	relationships: Relationships,
	node: number
): Action | undefined {
	if (context.sourceAction !== undefined) return context.sourceAction(r, relationships, node)

	return classifyHyperlink(r, relationships, node, part => slidesByPart(context, relationships).get(partKey(part)))
}

// p:txBody of `shape` (or the element `tag` names: a:txBody in tables). `held`: the body as its source reads, when the
// caller holds it (else the pristine read in splice mode, or the source read again).
export function textBodyXml(
	context: TextContext,
	shape: ShapeNode,
	body: TextBody,
	source: number,
	tag = "p:txBody",
	held?: TextBody
): EmitResult {
	const r = readerOf(context)
	const basis = held === undefined ? basisOf(context, shape, source) : heldBasis(held)
	const pristine = basis?.body
	const same = basis?.same ?? sameModel
	const out = new Pieces().text(source >= 0 ? `<${tag}${unmodeledAttributes(context, source, new Set())}>` : `<${tag}>`)
	const bodyProps = shape.props?.bodyPr === undefined ? body.bodyPr : { ...body.bodyPr, ...shape.props.bodyPr }
	const bodyPrNode = r === undefined || source < 0 ? -1 : r.child(source, G.A, "bodyPr")
	const lstStyleNode = r === undefined || source < 0 ? -1 : r.child(source, G.A, "lstStyle")
	let failure: Refused | undefined

	const reset = shape.formatReset === true

	if (bodyPrNode >= 0 && !reset && pristine !== undefined && same(bodyProps, pristine.bodyPr)) out.hole(bodyPrNode)
	else out.append(bodyPrXml(context, bodyProps, bodyPrNode, reset))

	if (lstStyleNode >= 0 && pristine !== undefined && same(body.lstStyle, pristine.lstStyle)) {
		out.hole(lstStyleNode)
	} else if (body.lstStyle !== undefined) {
		const list = listStyleXml(context, body.lstStyle, lstStyleNode)

		if (isRefused(list)) return list

		out.append(list)
	}

	let moved: ReadonlySet<string> | undefined
	const inner: TextContext = {
		...context,
		basis,
		...(r === undefined ? {} : { into: source >= 0 ? source : r.document.documentElement() }),
		linkMoved: (name, action) => (moved ??= movedLinks(inner, body.paragraphs)).has(linkKey(name, action))
	}

	for (const paragraph of body.paragraphs) {
		const written = paragraphXml(inner, paragraph, basis)

		if (isRefused(written)) {
			failure = written

			break
		}

		out.append(written)
	}

	// CT_TextBody holds at least one paragraph.
	if (body.paragraphs.length === 0) out.text("<a:p/>")

	return failure ?? out.text(`</${tag}>`).markup()
}

export const emitPptxText: PptxEmitFamily = {
	emit: (request, context) => {
		const shape = request.shape

		if (shape?.text === undefined) return refused("failed", "A text emit without a text body")

		const r = readerOf(context)
		const element = sourceNode(context, shape.src)
		const source = r === undefined || element < 0 ? -1 : r.child(element, G.P, "txBody")

		return textBodyXml(context, shape, shape.text, source)
	}
}

registerTextBody((request, context) => emitPptxText.emit(request, context))
