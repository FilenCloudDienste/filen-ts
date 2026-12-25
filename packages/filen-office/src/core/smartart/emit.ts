import { INSERTED_PREFIX, insertedPartId } from "../presentation/inserted"
import { evaluateGuides, presetProgram, textRect } from "../drawingml/geometry/evaluate"
import { D, EMU_PER_PX, type DrawingReader } from "../drawingml/reader"
import { Relationships } from "../opc/index"
import { fillOf, readLine, readTextBody, readXfrm, type ReadContext } from "../pptx/read/drawing"
import { styleOf } from "../pptx/read/slide"
import { G, partReader, type PartReader } from "../pptx/read/xml"
import { DeckTally } from "../presentation/budget"
import type { FillProps, Geometry, ShapeNode } from "../presentation/model"
import { escapeAttribute, escapeText } from "../xml/entities"
import { parseXml } from "../xml/index"
import { adjustGuideValue } from "./adjust"
import { connectorRoute, type ConnectorRoute } from "./algorithms/conn"
import { originalShape, param } from "./algorithms/shared"
import type { DataPoint } from "./data"
import type { Box, DiagramLayout, LaidShape, LayoutNode } from "./interp"
import { DiagramStyles, FILL_ELEMENTS, drawingMarkup, ownAttributes, type ShapeStyle } from "./style"
import { BULLET_HANG, LINE_PCT, SPACE_AFTER_CHILD_PCT, SPACE_AFTER_NODE_PCT, childFontPt, textLevel } from "./textDefaults"

// A laid-out diagram as the drawing PowerPoint caches beside it (MS-ODRAWXML §2.4 dsp:drawing, the part named by
// dsp:dataModelExt@relId), and as the model's shapes. Each laid shape is one dsp:sp: its presentation point's
// modelId, its box and turn, its preset geometry with the layout's adjustments, the user's own fill and line, else the
// style and colour definitions', the definitions' references (style.ts), and its text, the data points' own text bodies
// set at the size layout gave them, inside the margins its constraints give. A text-only shape (hidden geometry) drawn
// on a geometry of the same data point becomes that shape's text, its box the text box (dsp:txXfrm), as PowerPoint's
// caches have it (pyramid1's level text on its trapezoid). One-dimensional connectors are their route as a custom path.

const NS_DGM = "http://schemas.openxmlformats.org/drawingml/2006/diagram"
const NS_DSP = "http://schemas.microsoft.com/office/drawing/2008/diagram"
const NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
const NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"

export interface EmitOptions {
	// The text body a data point holds (its dgm:t), to be written with the diagram's sizes; absent, the point's
	// paragraphs are written as plain runs.
	readonly text?: ((point: DataPoint) => { readonly reader: DrawingReader; readonly node: number } | undefined) | undefined
	// The dgm:spPr a point holds (the user's own fill and line, a picture in a placeholder), written over the style's;
	// its relationship references are the data part's.
	readonly shapeProps?: ((point: DataPoint) => { readonly reader: DrawingReader; readonly node: number } | undefined) | undefined
}

export interface EmittedDiagram {
	readonly shapes: ShapeNode[]
	readonly drawingXml: string
	// The text boxes of the shapes whose points hold no text (EMU in the frame): where an editor shows its prompt.
	readonly prompts: readonly Box[]
	// The picture placeholders (a dgm:shape with blipPhldr) as laid out: the point they belong to, the layout node's
	// name (a presentation point's presName), and whether a picture fills them; an editor offers a picture there.
	readonly pictures: readonly PicturePlaceholder[]
}

export interface PicturePlaceholder {
	readonly box: Box
	readonly node: string
	readonly placeholder: string
	readonly filled: boolean
}

// An image a diagram's data names before a save gives it a relationship (core/presentation/edit/apply/smartart.ts):
// an image an op inserted ("inserted:<registry id>") or a package part ("part:/ppt/media/image1.png").
export const INSERTED_IMAGE_ID = INSERTED_PREFIX
export const PART_IMAGE_ID = "part:"

export function isPendingImageId(id: string): boolean {
	return id.startsWith(INSERTED_IMAGE_ID) || id.startsWith(PART_IMAGE_ID)
}

function emu(value: number): string {
	return String(Math.round(Number.isFinite(value) ? value : 0))
}

// Layout nodes visited looking for text shapes (the interpreter's own budget bounds the tree well below this).
const MAX_NODES = 200_000

// A text shape merged onto the geometry shape of the same data point that has no text of its own.
interface Drawn {
	readonly shape: LaidShape
	text: LaidShape | undefined
}

function hasText(shape: LaidShape): boolean {
	return shape.text.some(point => point.paragraphs.some(paragraph => paragraph !== ""))
}

function overlaps(a: Box, b: Box): boolean {
	return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

// Text nodes with hidden geometry, which the layout's shape list leaves out: they draw only their text.
function textOnly(layout: DiagramLayout): LaidShape[] {
	const out: LaidShape[] = []
	const stack = [layout.root]

	for (let visited = 0; stack.length > 0 && visited < MAX_NODES; visited++) {
		const node = stack.pop() as LayoutNode

		for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i] as LayoutNode)

		const shape = node.shape

		if (shape?.hideGeom !== true || node.alg.type !== "tx" || !(node.box.w > 0 && node.box.h > 0)) continue
		if (!node.text.some(point => point.paragraphs.some(paragraph => paragraph !== ""))) continue

		out.push({
			name: node.name,
			assocId: node.point.id,
			presId: node.pres?.id,
			box: { ...node.box },
			rot: shape.rot,
			type: shape.type,
			hideGeom: true,
			styleLbl: node.def.styleLbl ?? node.pres?.props.presStyleLbl,
			text: node.text,
			fontPt: node.fontPt,
			node
		})
	}

	return out
}

function plan(layout: DiagramLayout): Drawn[] {
	const out: Drawn[] = []
	const shapes = [...layout.shapes, ...textOnly(layout)]

	for (const shape of shapes) {
		if (shape.hideGeom && hasText(shape)) {
			const moveWith = shape.node.def.moveWith
			let merged = false

			for (let i = out.length - 1; i >= 0; i--) {
				const host = out[i] as Drawn

				// The host keeps text only from a text node of its own (its alg tx); its other text is presented by this one.
				if (host.shape.hideGeom || (host.text !== undefined && host.text.node.alg.type === "tx")) continue
				if (host.shape.assocId !== shape.assocId || !overlaps(host.shape.box, shape.box)) continue
				// A text node that names the shape it moves with goes on that sibling only: chart3's wedge texts all
				// present the diagram's point over one pie box, and each is its own wedge's.
				if (moveWith !== undefined && (host.shape.node.name !== moveWith || host.shape.node.parent !== shape.node.parent)) continue

				host.text = shape
				merged = true

				break
			}

			if (merged) continue
		}

		// A shape's own text is drawn when its node lays text out (tx), or when no text node covers it.
		out.push({ shape, text: hasText(shape) ? shape : undefined })
	}

	return out
}

function geometryMarkup(shape: LaidShape, route: ConnectorRoute | undefined, box: Box): { markup: string; geometry: Geometry } {
	if (route !== undefined && route.dim === "1D") {
		// The route in the box's own coordinates.
		const points = route.points.map(p => ({ x: p.x - box.x, y: p.y - box.y }))
		const first = points[0] ?? { x: 0, y: 0 }
		let path = `<a:moveTo><a:pt x="${emu(first.x)}" y="${emu(first.y)}"/></a:moveTo>`

		if (route.routing === "curve" || route.routing === "longCurve") {
			const last = points[points.length - 1] ?? first
			const a = points[1] ?? first
			const b = points[points.length - 2] ?? last

			path += `<a:cubicBezTo><a:pt x="${emu(a.x)}" y="${emu(a.y)}"/><a:pt x="${emu(b.x)}" y="${emu(b.y)}"/><a:pt x="${emu(last.x)}" y="${emu(last.y)}"/></a:cubicBezTo>`
		} else {
			for (const p of points.slice(1)) path += `<a:lnTo><a:pt x="${emu(p.x)}" y="${emu(p.y)}"/></a:lnTo>`
		}

		return {
			markup: `<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="0" t="0" r="0" b="0"/><a:pathLst><a:path w="${emu(box.w)}" h="${emu(box.h)}" fill="none">${path}</a:path></a:pathLst></a:custGeom>`,
			geometry: { kind: "preset", preset: "line", guides: [] }
		}
	}

	const preset = presetProgram(shape.type) === undefined ? "rect" : shape.type
	const names = presetProgram(preset)?.adjustNames ?? []
	const guides = (shape.node.shape?.adj ?? [])
		.filter(adj => adj.idx >= 1 && adj.idx <= names.length && Number.isFinite(adj.val))
		.map(adj => ({
			name: names[adj.idx - 1] as string,
			formula: `val ${adjustGuideValue(preset, names[adj.idx - 1] as string, adj.val)}`
		}))
	const avLst = guides.map(guide => `<a:gd name="${guide.name}" fmla="${guide.formula}"/>`).join("")

	return {
		markup: `<a:prstGeom prst="${escapeAttribute(preset)}"><a:avLst>${avLst}</a:avLst></a:prstGeom>`,
		geometry: { kind: "preset", preset, guides }
	}
}

const ANCHORS: ReadonlySet<string> = new Set(["t", "ctr", "b", "just", "dist"])

// The text body properties the first presented point sets itself (its dgm:t a:bodyPr), which PowerPoint's drawings
// keep over the layout's: the tdf149551 decks' anchor="b" anchorCtr="1", the Gear deck's zero insets.
function ownBodyPr(shape: LaidShape, options: EmitOptions): { readonly reader: DrawingReader; readonly node: number } | undefined {
	const first = shape.text[0]
	const source = first === undefined ? undefined : options.text?.(first)

	if (source === undefined) return undefined

	const node = source.reader.child(source.node, D.A, "bodyPr")

	return node < 0 ? undefined : { reader: source.reader, node }
}

// The text's anchor: the point's own, else the layout's (txAnchorVert, txAnchorHorz).
function anchorOf(shape: LaidShape, own: ReturnType<typeof ownBodyPr>): { anchor: string; centred: boolean } {
	const vertical = param(shape.node, "txAnchorVert", "mid")
	const horizontal = param(shape.node, "txAnchorHorz", "none")
	const layout = { anchor: vertical === "t" ? "t" : vertical === "b" ? "b" : "ctr", centred: horizontal === "ctr" }
	const anchor = own === undefined ? undefined : own.reader.attr(own.node, "anchor")

	if (own === undefined || anchor === undefined || !ANCHORS.has(anchor)) return layout

	const centred = own.reader.attr(own.node, "anchorCtr")

	return { anchor, centred: centred === undefined ? layout.centred : centred === "1" || centred === "true" }
}

// A side's inset in EMU: the point's own (lIns, tIns...), else the margin the layout's constraints give.
const INSETS: Readonly<Record<string, string>> = { lMarg: "lIns", tMarg: "tIns", rMarg: "rIns", bMarg: "bIns" }

const ALIGN: Readonly<Record<string, string>> = { l: "l", r: "r", ctr: "ctr", just: "just" }

// The run properties of `node` (an a:rPr, a:endParaRPr) written again at `size` hundredths of a point.
function runProps(reader: DrawingReader, node: number, size: number | undefined): string {
	const markup = drawingMarkup(reader, node)

	if (size === undefined) return markup

	const name = reader.document.localName(node)
	const open = `<a:${name}`

	return `${open} sz="${size}"${markup.slice(open.length).replace(/^((?:\s+[^\s=/>]+="[^"]*")*?)\s+sz="[^"]*"/u, "$1")}`
}

interface TextLevel {
	readonly level: number
	readonly size: number | undefined
	readonly align: string
	// The alignment of a right-to-left paragraph.
	readonly rtlAlign: string
	readonly bullet: boolean
}

// One data point's paragraphs: its own text body's, with the diagram's size and alignment.
function paragraphsOf(point: DataPoint, level: TextLevel, options: EmitOptions): string {
	const source = options.text?.(point)
	// A bullet hangs 0.75 of its text size (PowerPoint's caches: 171450 EMU at 18 pt, 228600 at 24 pt); with no size,
	// the hang at the 18 pt default. `size` is in hundredths of a point (127 EMU each).
	const hang = level.size === undefined ? 171450 : Math.round(BULLET_HANG * level.size * 127)
	// What PowerPoint's drawings carry where the data sets no spacing (textDefaults.ts: the text was measured with it).
	const defaults: Readonly<Record<string, string>> = {
		lnSpc: `<a:lnSpc><a:spcPct val="${String(LINE_PCT)}"/></a:lnSpc>`,
		spcBef: '<a:spcBef><a:spcPct val="0"/></a:spcBef>',
		spcAft: `<a:spcAft><a:spcPct val="${String(level.level === 0 ? SPACE_AFTER_NODE_PCT : SPACE_AFTER_CHILD_PCT)}"/></a:spcAft>`
	}
	const spaced = (own: ReadonlyMap<string, string>): string =>
		["lnSpc", "spcBef", "spcAft"].map(name => own.get(name) ?? defaults[name] ?? "").join("")
	// CT_TextParagraphProperties order: spacing, then the bullet, then tabs.
	const pPr = (spacing: string, tabs: string, align = level.align, direction = ""): string =>
		`<a:pPr marL="${level.level > 0 ? emu(level.level * hang) : "0"}" lvl="${level.level}" indent="${level.bullet ? emu(-hang) : "0"}" algn="${align}"${direction}>${spacing}${level.bullet ? '<a:buChar char="•"/>' : "<a:buNone/>"}${tabs}</a:pPr>`

	if (source === undefined) {
		return point.paragraphs
			.map(text => {
				const rPr = level.size === undefined ? '<a:rPr lang="en-US"/>' : `<a:rPr lang="en-US" sz="${level.size}"/>`

				return `<a:p>${pPr(spaced(new Map()), "")}${text === "" ? "" : `<a:r>${rPr}<a:t>${escapeText(text)}</a:t></a:r>`}${rPr.replace("a:rPr", "a:endParaRPr")}</a:p>`
			})
			.join("")
	}

	const { reader, node } = source
	const document = reader.document
	let out = ""

	for (const p of reader.children(node, D.A, "p")) {
		let inner = ""
		const spacing = new Map<string, string>()
		let tabs = ""
		let align = level.align
		let direction = ""

		for (let child = document.firstChildElement(p); child >= 0; child = document.nextSiblingElement(child)) {
			if (reader.group(child) !== D.A) continue

			const name = document.localName(child)

			if (name === "pPr") {
				// The paragraph's own properties beyond what the diagram sets (spacing, tabs), and its own direction and
				// alignment, which PowerPoint's drawings keep.
				const rtl = reader.bool(child, "rtl", false)

				if (reader.attr(child, "rtl") !== undefined) direction = ` rtl="${rtl ? "1" : "0"}"`

				align = ALIGN[reader.attr(child, "algn") ?? ""] ?? (rtl ? level.rtlAlign : level.align)

				for (let property = document.firstChildElement(child); property >= 0; property = document.nextSiblingElement(property)) {
					const local = document.localName(property)

					if (local === "lnSpc" || local === "spcBef" || local === "spcAft") spacing.set(local, drawingMarkup(reader, property))
					else if (local === "tabLst") tabs = drawingMarkup(reader, property)
				}
			} else if (name === "r" || name === "fld") {
				let run = `<a:${name}`

				for (const attribute of document.attributes(child)) {
					if (!attribute.name.includes(":")) run += ` ${attribute.name}="${escapeAttribute(attribute.value)}"`
				}

				run += ">"

				const rPr = reader.child(child, D.A, "rPr")

				run +=
					rPr >= 0
						? runProps(reader, rPr, level.size)
						: level.size === undefined
							? ""
							: `<a:rPr lang="en-US" sz="${level.size}"/>`

				for (const part of ["pPr", "t"]) {
					const at = reader.child(child, D.A, part)

					if (at >= 0) run += drawingMarkup(reader, at)
				}

				inner += `${run}</a:${name}>`
			} else if (name === "br") {
				const rPr = reader.child(child, D.A, "rPr")

				inner += `<a:br>${rPr >= 0 ? runProps(reader, rPr, level.size) : ""}</a:br>`
			} else if (name === "endParaRPr") {
				inner += runProps(reader, child, level.size)
			}
		}

		out += `<a:p>${pPr(spaced(spacing), tabs, align, direction)}${inner}</a:p>`
	}

	return out
}

// ST_TextFontSize: hundredths of a point, 1 to 4000 pt.
function fontSize(pt: number): number {
	return Math.min(400000, Math.max(100, Math.round(pt * 100)))
}

function textBody(shape: LaidShape, options: EmitOptions): string {
	const values = shape.node.values
	const own = ownBodyPr(shape, options)
	const margin = (name: string): string => {
		const inset = own === undefined ? undefined : own.reader.attr(own.node, INSETS[name] ?? "")
		const value = inset === undefined || !/^-?\d+$/u.test(inset) ? undefined : Number(inset)

		return value === undefined ? emu(values.get(name) ?? 0) : String(value)
	}
	const { anchor, centred } = anchorOf(shape, own)
	const size = shape.fontPt === undefined ? undefined : fontSize(shape.fontPt)
	const secondary = values.get("secFontSz")
	// With the user's own text size (custT: no fitted size) the child runs keep theirs too.
	const childSize = shape.fontPt === undefined ? size : fontSize(childFontPt(secondary, shape.fontPt))
	const bullets = shape.node.vars.get("bulletEnabled") === "1"
	// §21.4.7.49 ST_ParameterId, with the defaults Office uses.
	const node = {
		align: ALIGN[param(shape.node, "parTxLTRAlign", "ctr")] ?? "ctr",
		rtlAlign: ALIGN[param(shape.node, "parTxRTLAlign", "ctr")] ?? "ctr"
	}
	const child = {
		align: ALIGN[param(shape.node, "shpTxLTRAlignCh", "l")] ?? "l",
		rtlAlign: ALIGN[param(shape.node, "shpTxRTLAlignCh", "r")] ?? "r"
	}
	const first = shape.text[0]
	let paragraphs = ""

	// Levels count from the point the presOf walks the descendants of (the shape's own by default): a node that
	// presents its children (presOf des) shows them at level 1, bulleted as the text algorithm's stBulletLvl starts
	// them (bList2's child boxes in LibreOffice and PowerPoint).
	const base = first === undefined ? 0 : Math.min(first.depth, shape.node.textBase)

	shape.text.forEach((point, i) => {
		const level = first === undefined ? 0 : textLevel(point, i, base)

		paragraphs += paragraphsOf(
			point,
			level === 0 ? { level, size, ...node, bullet: false } : { level, size: childSize, ...child, bullet: bullets },
			options
		)
	})

	return (
		`<dsp:txBody><a:bodyPr spcFirstLastPara="0" vert="horz" wrap="square" lIns="${margin("lMarg")}" tIns="${margin("tMarg")}" rIns="${margin("rMarg")}" bIns="${margin("bMarg")}" numCol="1" spcCol="1270" anchor="${anchor}" anchorCtr="${centred ? "1" : "0"}"><a:noAutofit/></a:bodyPr>` +
		`<a:lstStyle/>${paragraphs === "" ? '<a:p><a:endParaRPr lang="en-US"/></a:p>' : paragraphs}</dsp:txBody>`
	)
}

function styleMarkup(style: ShapeStyle): string {
	// The fill reference carries the shape's colour, which the theme's stronger fills are drawn in; spPr always names the
	// line's, and its reference a placeholder as Office writes it. Without a colour definition the references carry the
	// colours of Office's default one (accent 1 nodes, light lines).
	const placeholder = '<a:scrgbClr r="0" g="0" b="0"/>'
	const fill = style.fillColor ?? '<a:schemeClr val="accent1"/>'
	const line = style.line === undefined ? '<a:schemeClr val="lt1"/>' : placeholder

	return (
		`<dsp:style><a:lnRef idx="${escapeAttribute(style.lnRef)}">${line}</a:lnRef><a:fillRef idx="${escapeAttribute(style.fillRef)}">${fill}</a:fillRef>` +
		`<a:effectRef idx="${escapeAttribute(style.effectRef)}">${placeholder}</a:effectRef><a:fontRef idx="${style.fontRef}">${style.text ?? ""}</a:fontRef></dsp:style>`
	)
}

// A presentation point's id where the shape has one, else a stable number of its own (ST_ModelId is a GUID or an
// integer).
function modelId(shape: LaidShape, index: number): string {
	return shape.presId ?? String(-(index + 1))
}

function xfrmMarkup(box: Box, rot: number): string {
	// ST_Angle is an integer: a turn that is no finite number is not written.
	const turn = Number.isFinite(rot) ? ((rot % 360) + 360) % 360 : 0
	const angle = Math.round(turn * 60000) % 21600000
	const rotation = angle === 0 ? "" : ` rot="${String(angle)}"`

	return `<a:xfrm${rotation}><a:off x="${emu(box.x)}" y="${emu(box.y)}"/><a:ext cx="${emu(Math.max(0, box.w))}" cy="${emu(Math.max(0, box.h))}"/></a:xfrm>`
}

// The style label counts PowerPoint numbers shapes by (presStyleIdx of presStyleCnt): the presentation point's
// when it has them, else the shape's place among the shapes of its label in drawing order.
function styleIndexes(drawn: readonly Drawn[]): { index: number; total: number }[] {
	const totals = new Map<string, number>()
	const seen = new Map<string, number>()

	for (const { shape } of drawn) totals.set(shape.styleLbl ?? "", (totals.get(shape.styleLbl ?? "") ?? 0) + 1)

	return drawn.map(({ shape }) => {
		const label = shape.styleLbl ?? ""
		const at = seen.get(label) ?? 0
		const props = shape.node.pres?.props

		seen.set(label, at + 1)

		return props?.presStyleIdx !== undefined && props.presStyleCnt !== undefined
			? { index: props.presStyleIdx, total: props.presStyleCnt }
			: { index: at, total: totals.get(label) ?? 1 }
	})
}

// The parts of an a:ln, as markup ("" for what it does not set).
interface LineParts {
	readonly attributes: string
	readonly paint: string
	// Its dash and join.
	readonly rest: string
	readonly head: string
	readonly tail: string
}

function lineParts(reader: DrawingReader, node: number): LineParts {
	const document = reader.document
	let paint = ""
	let rest = ""
	let head = ""
	let tail = ""

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
		const markup = drawingMarkup(reader, child, 1, true)
		const name = document.localName(child)

		if (markup === "") continue
		if (FILL_ELEMENTS.has(name)) paint = markup
		else if (name === "headEnd") head = markup
		else if (name === "tailEnd") tail = markup
		else rest += markup
	}

	return { attributes: ownAttributes(reader, node), paint, rest, head, tail }
}

// A point's own fill and line (dgm:spPr); undefined for what it does not set.
interface OwnProps {
	readonly fill: string | undefined
	readonly line: LineParts | undefined
}

function ownProps(point: DataPoint | undefined, options: EmitOptions): OwnProps {
	const source = point === undefined ? undefined : options.shapeProps?.(point)

	if (source === undefined) return { fill: undefined, line: undefined }

	const { reader, node } = source
	const document = reader.document
	let fill: string | undefined
	let line: LineParts | undefined

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
		if (reader.group(child) !== D.A) continue

		const name = document.localName(child)

		if (FILL_ELEMENTS.has(name)) fill = drawingMarkup(reader, child, 0, true)
		else if (name === "ln") line = lineParts(reader, child)
	}

	return { fill, line }
}

// The text box of a turned shape's own text: its geometry's text rectangle turned with the shape about the shape's
// centre, then seen from the text's own turn (`relative` to the shape's), so its sides swap for a quarter turn.
function turnedTextBox(shape: LaidShape, geometry: Geometry, turn: number, relative: number): Box {
	const box = shape.box
	const program = geometry.kind === "preset" ? presetProgram(geometry.preset) : undefined

	if (program === undefined) return box

	const values = new Map<string, number>()

	for (const guide of geometry.guides) {
		const value = Number(guide.formula.replace(/^val /u, ""))

		if (Number.isFinite(value)) values.set(guide.name, value)
	}

	const slots = evaluateGuides(program, box.w, box.h, name => values.get(name))
	const [left, top, right, bottom] = textRect(program, slots, box.w, box.h).map(value => value * EMU_PER_PX) as [
		number,
		number,
		number,
		number
	]
	const radians = (turn * Math.PI) / 180
	const dx = (left + right) / 2 - box.w / 2
	const dy = (top + bottom) / 2 - box.h / 2
	const cx = box.x + box.w / 2 + dx * Math.cos(radians) - dy * Math.sin(radians)
	const cy = box.y + box.h / 2 + dx * Math.sin(radians) + dy * Math.cos(radians)
	const quarter = Math.round(Math.abs(relative) / 90) % 2 === 1
	const w = quarter ? bottom - top : right - left
	const h = quarter ? right - left : bottom - top

	return { x: cx - w / 2, y: cy - h / 2, w, h }
}

// One shape's dsp:sp, with the geometry it was built from (the model shapes reuse it) and whether its presentation
// point holds a picture (the picture placeholders').
function shapeMarkup(
	item: Drawn,
	index: number,
	style: ShapeStyle,
	options: EmitOptions
): { readonly xml: string; readonly geometry: Geometry; readonly filled: boolean } {
	const { shape, text } = item
	const route = connectorRoute(shape.node)
	const line1D = route !== undefined && route.dim === "1D"
	const box = shape.box
	const { markup, geometry } = geometryMarkup(shape, route, box)
	// The user's own fill and line are the presentation point's, else those of the point the shape presents.
	const pres = ownProps(shape.node.pres, options)
	const presented = ownProps(shape.text[0], options)
	const fill = line1D || shape.hideGeom ? "<a:noFill/>" : (pres.fill ?? presented.fill ?? style.fill ?? "")
	const ownLine = pres.line ?? presented.line
	const head = (ownLine?.head ?? "") || (line1D && route.begArrow ? '<a:headEnd type="arrow"/>' : "")
	const tail = (ownLine?.tail ?? "") || (line1D && route.endArrow ? '<a:tailEnd type="arrow"/>' : "")
	const lineInner = `${(ownLine?.paint ?? "") || (style.line ?? "")}${ownLine?.rest ?? ""}${head}${tail}`
	const lineOpen = `<a:ln${ownLine?.attributes ?? ""}`
	const line =
		shape.hideGeom && !line1D ? "<a:ln><a:noFill/></a:ln>" : lineInner === "" ? `${lineOpen}/>` : `${lineOpen}>${lineInner}</a:ln>`
	const spPr = `<dsp:spPr>${xfrmMarkup(box, shape.rot)}${markup}${fill}${line}${style.scene3d ?? ""}${style.sp3d ?? ""}</dsp:spPr>`
	let body = ""

	if (text !== undefined) {
		body = textBody(text, options)

		// The text's own box when it is not the shape's (a merged text shape, or text kept upright on a turned one).
		if (text !== shape || shape.rot !== 0) {
			// txXfrm turns relative to the shape: text kept upright (autoTxRot upr, the default) turns back by the shape's
			// turn, as PowerPoint's caches write it (the Gear deck's rot="-20700000" on a shape turned 20700000); grav
			// turns text that would read upside down by half a turn; none leaves it turned with the shape.
			const turn = Number.isFinite(shape.rot) ? ((shape.rot % 360) + 360) % 360 : 0
			const mode = param(text.node, "autoTxRot", "upr")
			const relative = mode === "none" ? 0 : mode === "grav" ? (turn > 90 && turn < 270 ? 180 : 0) : -turn
			const angle = Math.round(relative * 60000)
			const rotation = angle === 0 ? "" : ` rot="${String(angle)}"`

			const textBox = text === shape ? turnedTextBox(shape, geometry, turn, relative) : text.box

			body += `<dsp:txXfrm${rotation}>${xfrmMarkup(textBox, 0).replace("<a:xfrm>", "").replace("</a:xfrm>", "")}</dsp:txXfrm>`
		}
	}

	return {
		xml: `<dsp:sp modelId="${escapeAttribute(modelId(shape, index))}"><dsp:nvSpPr><dsp:cNvPr id="0" name=""/><dsp:cNvSpPr/></dsp:nvSpPr>${spPr}${styleMarkup(style)}${body}</dsp:sp>`,
		geometry,
		filled: pres.fill?.includes("blipFill") === true
	}
}

// A picture fill naming an image by a pending id (no relationship yet): the inserted image or the part it names.
function pendingPicture(reader: PartReader, spPr: number): FillProps | undefined {
	const blipFill = reader.child(spPr, G.A, "blipFill")
	const id = reader.rel(reader.child(blipFill, G.A, "blip"), "embed")

	if (id === undefined || !isPendingImageId(id)) return undefined

	const source = reader.child(blipFill, G.A, "srcRect")
	const edge = (name: string): number => Number(reader.attr(source, name) ?? "0") || 0
	const crop = source < 0 ? undefined : { l: edge("l"), t: edge("t"), r: edge("r"), b: edge("b") }
	const inserted = insertedPartId(id)
	const image = inserted !== undefined ? { inserted } : { part: id.slice(PART_IMAGE_ID.length) }

	return { kind: "picture", ...image, ...(crop === undefined ? {} : { crop }) }
}

// The model's shapes, read back from the drawing as the slide reader reads a shape.
function modelShapes(drawingXml: string, drawn: readonly Drawn[], geometries: readonly Geometry[]): ShapeNode[] {
	const document = parseXml(new TextEncoder().encode(drawingXml))
	const reader = partReader(document)
	const context: ReadContext = {
		reader,
		part: "",
		epoch: 0,
		relationships: new Relationships([]),
		tally: new DeckTally(),
		action: () => undefined
	}
	const tree = reader.child(document.documentElement(), G.Dsp, "spTree")
	const out: ShapeNode[] = []
	let index = 0

	for (const sp of reader.children(tree, G.Dsp, "sp")) {
		const item = drawn[index]
		const spPr = reader.child(sp, G.Dsp, "spPr")
		const xfrm = readXfrm(reader, reader.child(spPr, G.A, "xfrm"))
		const fill = pendingPicture(reader, spPr) ?? fillOf(context, spPr)
		const ln = reader.child(spPr, G.A, "ln")
		const style = styleOf(reader, reader.child(sp, G.Dsp, "style"))
		const txBody = reader.child(sp, G.Dsp, "txBody")
		const geometry = geometries[index]

		out.push({
			id: index + 1,
			name: item?.shape.name ?? "",
			hidden: false,
			kind: "sp",
			...(xfrm === undefined ? {} : { xfrm }),
			props: {
				...(geometry === undefined ? {} : { geometry }),
				...(fill === undefined ? {} : { fill }),
				...(ln < 0 ? {} : { ln: readLine(context, ln) })
			},
			...(style === undefined ? {} : { style }),
			...(txBody < 0 ? {} : { text: readTextBody(context, txBody) })
		})
		index++
	}

	return out
}

// The drawing and model shapes of a laid-out diagram.
export function emitDiagram(layout: DiagramLayout, options: EmitOptions = {}): EmittedDiagram {
	const styles = new DiagramStyles(layout.styleDef, layout.colorsDef)
	const drawn = plan(layout)
	const indexes = styleIndexes(drawn)
	const geometries: Geometry[] = []
	const pictures: PicturePlaceholder[] = []
	let tree = ""

	drawn.forEach((item, i) => {
		const counted = indexes[i] as { index: number; total: number }
		const style = styles.shape(item.shape.styleLbl, counted.index, counted.total)
		const emitted = shapeMarkup(item, i, style, options)

		geometries.push(emitted.geometry)
		tree += emitted.xml

		if (originalShape(item.shape.node)?.blipPhldr === true && !item.shape.hideGeom) {
			pictures.push({
				box: item.shape.box,
				node: item.shape.assocId,
				placeholder: item.shape.name,
				filled: emitted.filled
			})
		}
	})

	const drawingXml =
		'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
		`<dsp:drawing xmlns:dgm="${NS_DGM}" xmlns:dsp="${NS_DSP}" xmlns:a="${NS_A}" xmlns:r="${NS_R}">` +
		`<dsp:spTree><dsp:nvGrpSpPr><dsp:cNvPr id="0" name=""/><dsp:cNvGrpSpPr/></dsp:nvGrpSpPr><dsp:grpSpPr/>${tree}</dsp:spTree></dsp:drawing>`

	// A shape that presents text points none of which holds text (its alg tx lays text out, or no text node covers it).
	const prompts = drawn
		.filter(item => item.text === undefined && item.shape.text.length > 0 && !item.shape.hideGeom)
		.map(item => item.shape.box)

	return { shapes: modelShapes(drawingXml, drawn, geometries), drawingXml, prompts, pictures }
}
