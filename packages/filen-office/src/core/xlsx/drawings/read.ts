import { LINE_PRESETS } from "../../drawingml/geometry/linePresets"
import { cNvPrOf, isHidden } from "../../drawingml/nonVisual"
import { D, drawingReader, groupUris } from "../../drawingml/reader"
import { selectAlternateContent, type XmlDocument } from "../../xml/index"
import { childByLocal } from "../refs/markup"
import { readAnchor, type DrawingAnchor } from "./anchor"

// A sheet's drawing part (ECMA-376 Part 1 §20.5, CT_Drawing): its anchored objects in z-order (the first is drawn
// first), what each is, where it sits and what an edit needs to find in it again. Nothing here throws on an object
// that does not read: it is listed as "unknown" and stays as the file has it.

export type DrawingObjectKind =
	| "picture"
	| "shape"
	| "connector"
	| "group"
	| "chart"
	| "chartex"
	| "slicer"
	| "timeline"
	| "graphic"
	| "unknown"

export interface DrawingObjectRecord {
	// Its index among the part's objects (z-order).
	readonly key: number
	// The wsDr child holding it: the anchor, or an mc:AlternateContent around it.
	readonly node: number
	// The anchor element.
	readonly anchorNode: number
	readonly anchor: DrawingAnchor | null
	readonly kind: DrawingObjectKind
	// Whether it is a line, which may have no height or width of its own (isLine).
	readonly line: boolean
	// The element drawn (sp, pic, grpSp, cxnSp, graphicFrame; an mc branch's), -1 for none.
	readonly content: number
	// Every element naming the object (the cNvPr of the content, in each branch of alternate content).
	readonly properties: readonly number[]
	readonly name: string
	// Its alternative text (descr), falling back to its title.
	readonly alt: string
	readonly hidden: boolean
	// Locks the file sets on the object (a:picLocks and its siblings).
	readonly noMove: boolean
	readonly noResize: boolean
	// The relationship of a chart frame's chart (c:chart or cx:chart r:id).
	readonly chartRelationship: string | null
	// The name of the slicer or timeline a frame shows (sle:slicer, tsle:timeslicer name), null for other objects.
	readonly control: string | null
	// Every relationship id the object's markup names (pictures, charts, hyperlinks).
	readonly relationships: readonly string[]
	// The macro a click on it runs, as written (the drawn element's macro attribute, ECMA-376 Part 1 §20.5.2), "" for
	// none.
	readonly macro: string
	// Where each member a group draws sits within the group's box, in drawing order, when one of them runs a macro; none
	// for other objects.
	readonly macroAreas: readonly DrawingMacroArea[]
}

// A group member's macro ("" for none: a member that only takes the click) and its box as fractions of the group's box
// (0 to 1 from its left and top edge).
export interface DrawingMacroArea {
	readonly macro: string
	// The member's element: the source id of the display-list items it draws (ItemInt.SOURCE).
	readonly source: number
	readonly x: number
	readonly y: number
	readonly width: number
	readonly height: number
}

export interface DrawingPartRecord {
	readonly document: XmlDocument
	// The wsDr root.
	readonly root: number
	readonly objects: readonly DrawingObjectRecord[]
}

const ANCHORS: ReadonlySet<string> = new Set(["twoCellAnchor", "oneCellAnchor", "absoluteAnchor"])
const PLACEMENT: ReadonlySet<string> = new Set(["from", "to", "pos", "ext", "clientData"])
const CHART_URIS: ReadonlySet<string> = new Set([
	"http://schemas.openxmlformats.org/drawingml/2006/chart",
	"http://purl.oclc.org/ooxml/drawingml/chart"
])
const CHARTEX_URI = "http://schemas.microsoft.com/office/drawing/2014/chartex"
// A slicer's and a timeline's frames ([MS-XLSX] 2.6.x slicer and timeslicer graphic data).
const SLICER_URI = "http://schemas.microsoft.com/office/drawing/2010/slicer"
const TIMELINE_URI = "http://schemas.microsoft.com/office/drawing/2012/timeslicer"
const RELATIONSHIP_URIS: ReadonlySet<string> = new Set([
	"http://schemas.openxmlformats.org/officeDocument/2006/relationships",
	"http://purl.oclc.org/ooxml/officeDocument/relationships"
])
// The namespaces whose mc:Choice branches are drawn: DrawingML's own and Office 2010's drawing extensions.
const UNDERSTOOD: ReadonlySet<string> = new Set([
	...groupUris(D.A),
	...groupUris(D.Xdr),
	...groupUris(D.Pic),
	...groupUris(D.C),
	...groupUris(D.R),
	...groupUris(D.A14)
])
const LOCKS: ReadonlySet<string> = new Set(["picLocks", "spLocks", "grpSpLocks", "cxnSpLocks", "graphicFrameLocks"])

const KINDS: Readonly<Record<string, DrawingObjectKind>> = {
	pic: "picture",
	sp: "shape",
	cxnSp: "connector",
	grpSp: "group",
	graphicFrame: "graphic"
}

function elements(document: XmlDocument, node: number): number[] {
	const out: number[] = []

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) out.push(child)

	return out
}

// The anchor inside a wsDr-level mc:AlternateContent: the drawn branch's, else any branch's.
function anchorIn(document: XmlDocument, node: number, branch: number): number {
	for (const candidate of [branch, ...elements(document, node)]) {
		if (candidate < 0) continue

		for (const child of elements(document, candidate)) if (ANCHORS.has(document.localName(child))) return child
	}

	return -1
}

function locks(document: XmlDocument, element: number): { noMove: boolean; noResize: boolean } {
	let noMove = false
	let noResize = false
	const flag = (node: number, name: string): boolean => /^(1|true)$/.test(document.attribute(node, name) ?? "")

	for (const nv of elements(document, element)) {
		if (!document.localName(nv).startsWith("nv")) continue

		for (const properties of elements(document, nv))
			for (const lock of elements(document, properties)) {
				if (!LOCKS.has(document.localName(lock))) continue

				noMove ||= flag(lock, "noMove")
				noResize ||= flag(lock, "noResize")
			}
	}

	return { noMove, noResize }
}

interface Box {
	readonly x: number
	readonly y: number
	readonly width: number
	readonly height: number
}

// How deep groups are followed for their members' macros.
const GROUP_DEPTH = 16
const WHOLE: Box = Object.freeze({ x: 0, y: 0, width: 1, height: 1 })

function numberAttribute(document: XmlDocument, node: number, name: string): number {
	const value = Number(document.attribute(node, name) ?? "")

	return Number.isFinite(value) ? value : Number.NaN
}

// An element's a:xfrm (a graphic frame's own xfrm, else its spPr's or grpSpPr's), -1 for none.
function xfrmOf(document: XmlDocument, element: number): number {
	const own = childByLocal(document, element, "xfrm")

	if (own >= 0) return own

	const properties = childByLocal(document, element, document.localName(element) === "grpSp" ? "grpSpPr" : "spPr")

	return properties < 0 ? -1 : childByLocal(document, properties, "xfrm")
}

// A transform's offset and extent (or its child offset and extent), null when absent or degenerate.
function xfrmBox(document: XmlDocument, xfrm: number, child: boolean): Box | null {
	const off = childByLocal(document, xfrm, child ? "chOff" : "off")
	const ext = childByLocal(document, xfrm, child ? "chExt" : "ext")

	if (off < 0 || ext < 0) return null

	const box = {
		x: numberAttribute(document, off, "x"),
		y: numberAttribute(document, off, "y"),
		width: numberAttribute(document, ext, "cx"),
		height: numberAttribute(document, ext, "cy")
	}

	return Number.isNaN(box.x + box.y + box.width + box.height) || box.width <= 0 || box.height < 0 ? null : box
}

// A transform's turn (rot, 60000ths of a degree) in half turns: 0 or 1; null for any other turn, which moves a box off
// the axis-aligned one its offset and extent give.
function halfTurns(document: XmlDocument, xfrm: number): 0 | 1 | null {
	const rot = numberAttribute(document, xfrm, "rot")

	if (Number.isNaN(rot)) return null

	const turn = ((rot % 21600000) + 21600000) % 21600000

	return turn === 0 ? 0 : turn === 10800000 ? 1 : null
}

// The elements whose own display-list items are all they draw: a graphic frame is drawn by its own renderer.
const MACRO_MEMBERS: ReadonlySet<string> = new Set(["sp", "pic", "cxnSp"])

// The axis-aligned box a box turned by `rot` (60000ths of a degree) about its centre covers; for a turn that does not
// read, the square of its diagonal, which holds it at any turn.
function turnedBounds(box: Box, rot: number): Box {
	const angle = (rot / 60000) * (Math.PI / 180)
	const cos = Math.abs(Math.cos(angle))
	const sin = Math.abs(Math.sin(angle))
	const diagonal = Math.hypot(box.width, box.height)
	const width = Number.isFinite(angle) ? box.width * cos + box.height * sin : diagonal
	const height = Number.isFinite(angle) ? box.width * sin + box.height * cos : diagonal

	return { x: box.x + (box.width - width) / 2, y: box.y + (box.height - height) / 2, width, height }
}

// Every member a group (ECMA-376 Part 1 §20.5.2.17, CT_GroupShape) draws, in drawing order, each placed through the
// group's child offset and extent (and its flips) into `frame`, a fraction of the outermost group's box, with the macro
// it runs ("" for none): a click goes to the topmost member under it, so a member drawn over one carrying a macro takes
// the click. A hidden member is not drawn and is left out. A member turned other than by half turns (itself or a group
// around it), a graphic frame and a group whose members cannot be placed take the click over the box they may cover and
// never run a macro. False when the group's own members cannot be placed.
function groupMacroAreas(
	document: XmlDocument,
	group: number,
	frame: Box,
	drawn: (node: number) => number,
	into: DrawingMacroArea[],
	depth: number
): boolean {
	if (depth > GROUP_DEPTH) return false

	const xfrm = xfrmOf(document, group)
	const space = xfrm < 0 ? null : xfrmBox(document, xfrm, true)

	if (space === null || space.height <= 0) return false

	const turned = halfTurns(document, xfrm)

	if (turned === null) return false

	// A half turn about the box's centre places a member as both flips do.
	const flipH = /^(1|true)$/.test(document.attribute(xfrm, "flipH") ?? "") !== (turned === 1)
	const flipV = /^(1|true)$/.test(document.attribute(xfrm, "flipV") ?? "") !== (turned === 1)
	const place = (box: Box): Box => {
		const width = (box.width / space.width) * frame.width
		const height = (box.height / space.height) * frame.height
		const left = ((box.x - space.x) / space.width) * frame.width
		const top = ((box.y - space.y) / space.height) * frame.height

		return {
			x: frame.x + (flipH ? frame.width - left - width : left),
			y: frame.y + (flipV ? frame.height - top - height : top),
			width,
			height
		}
	}

	for (const child of elements(document, group)) {
		const local = document.localName(child)
		const member = local === "AlternateContent" ? drawn(child) : child

		if (member < 0) continue

		const name = document.localName(member)

		if (name === "nvGrpSpPr" || name === "grpSpPr") continue

		// A hidden member is not drawn: it neither runs nor takes a click.
		if (isHidden(document, member)) continue

		const memberXfrm = xfrmOf(document, member)
		const box = memberXfrm < 0 ? null : xfrmBox(document, memberXfrm, false)

		if (box === null) continue

		const square = halfTurns(document, memberXfrm) !== null
		const covered = (): void => {
			into.push({
				macro: "",
				source: member,
				...place(square ? box : turnedBounds(box, numberAttribute(document, memberXfrm, "rot")))
			})
		}

		if (name === "grpSp") {
			if (!square || !groupMacroAreas(document, member, place(box), drawn, into, depth + 1)) covered()

			continue
		}

		if (!MACRO_MEMBERS.has(name) || !square) {
			covered()

			continue
		}

		into.push({ macro: (document.attribute(member, "macro") ?? "").trim(), source: member, ...place(box) })
	}

	return true
}

// The alternative text a cNvPr gives its object: its descr, falling back to its title (§20.1.2.2.8).
export function altTextOf(document: XmlDocument, properties: number): string {
	return document.attribute(properties, "descr") || document.attribute(properties, "title") || ""
}

// A group's children that are not members.
const GROUP_OWN: ReadonlySet<string> = new Set(["nvGrpSpPr", "grpSpPr", "extLst"])

// Whether an element is drawn as a line, or a group as lines alone: a connector, a line preset, or an outline of its own
// without height or width.
function isLine(document: XmlDocument, element: number, depth = 0): boolean {
	const name = document.localName(element)

	if (name === "cxnSp") return true

	if (name === "grpSp") {
		if (depth > GROUP_DEPTH) return false

		let lines = false

		for (const child of elements(document, element)) {
			const local = document.localName(child)

			if (GROUP_OWN.has(local)) continue

			const member = local === "AlternateContent" ? drawnElement(document, child) : child

			if (member < 0 || isHidden(document, member)) continue
			if (!isLine(document, member, depth + 1)) return false

			lines = true
		}

		return lines
	}

	const properties = name === "sp" ? childByLocal(document, element, "spPr") : -1

	if (properties < 0) return false

	const preset = childByLocal(document, properties, "prstGeom")

	if (preset >= 0) return LINE_PRESETS.has(document.attribute(preset, "prst") ?? "")
	if (childByLocal(document, properties, "custGeom") < 0) return false

	const xfrm = childByLocal(document, properties, "xfrm")
	const ext = xfrm < 0 ? -1 : childByLocal(document, xfrm, "ext")

	return ext >= 0 && (numberAttribute(document, ext, "cx") === 0 || numberAttribute(document, ext, "cy") === 0)
}

// The graphicData uri of a graphic frame, "" for none.
function graphicUri(document: XmlDocument, frame: number): { uri: string; data: number } {
	const graphic = childByLocal(document, frame, "graphic")
	const data = graphic < 0 ? -1 : childByLocal(document, graphic, "graphicData")

	return { uri: data < 0 ? "" : (document.attribute(data, "uri") ?? ""), data }
}

// The element an mc:AlternateContent draws: the first of the branch Office 2010 takes, -1 for none.
export function drawnElement(document: XmlDocument, node: number): number {
	const branch = selectAlternateContent(drawingReader(document).namespaces, node, uri => UNDERSTOOD.has(uri))

	return branch < 0 ? -1 : document.firstChildElement(branch)
}

export function readDrawingPart(document: XmlDocument): DrawingPartRecord {
	const reader = drawingReader(document)
	const namespaces = reader.namespaces
	const root = document.documentElement()
	const objects: DrawingObjectRecord[] = []
	const understands = (uri: string): boolean => UNDERSTOOD.has(uri)

	const relationshipIds = (node: number, into: string[]): void => {
		for (const attribute of document.attributes(node)) {
			const colon = attribute.name.indexOf(":")

			if (colon > 0 && RELATIONSHIP_URIS.has(namespaces.uri(node, attribute.name.slice(0, colon)) ?? "")) into.push(attribute.value)
		}

		for (const child of elements(document, node)) relationshipIds(child, into)
	}

	for (const node of root < 0 ? [] : elements(document, root)) {
		const local = document.localName(node)
		let anchorNode = -1
		// The content of each branch's anchor, for a wsDr-level mc:AlternateContent (a slicer's frame and its fallback).
		let outer: number[] = []

		if (ANCHORS.has(local)) anchorNode = node
		else if (namespaces.is(node, "http://schemas.openxmlformats.org/markup-compatibility/2006", "AlternateContent")) {
			anchorNode = anchorIn(document, node, selectAlternateContent(namespaces, node, understands))
			outer = elements(document, node).flatMap(branch =>
				elements(document, branch).flatMap(anchor =>
					ANCHORS.has(document.localName(anchor))
						? elements(document, anchor)
								.filter(child => !PLACEMENT.has(document.localName(child)))
								.slice(0, 1)
						: []
				)
			)
		}

		if (anchorNode < 0) continue

		// The content: the anchor's first child past its placement; an mc:AlternateContent there is drawn through the
		// branch Office 2010 would take, and named in every branch.
		let content = -1
		let wrapper = -1

		for (const child of elements(document, anchorNode)) {
			if (PLACEMENT.has(document.localName(child))) continue

			if (namespaces.is(child, "http://schemas.openxmlformats.org/markup-compatibility/2006", "AlternateContent")) {
				wrapper = child
				content = elements(document, selectAlternateContent(namespaces, child, understands))[0] ?? -1
			} else {
				content = child
			}

			break
		}

		const branches =
			wrapper < 0
				? content < 0
					? []
					: [content]
				: elements(document, wrapper).flatMap(branch => elements(document, branch).slice(0, 1))
		const properties = branches.map(element => cNvPrOf(document, element)).filter(found => found >= 0)
		const named = content >= 0 ? cNvPrOf(document, content) : (properties[0] ?? -1)
		let kind: DrawingObjectKind = content < 0 ? "unknown" : (KINDS[document.localName(content)] ?? "unknown")
		let chartRelationship: string | null = null
		let control: string | null = null

		// A chart, slicer or timeline frame, in whichever branch holds it (each has a shape as its fallback).
		for (const element of [...branches, ...outer]) {
			if (document.localName(element) !== "graphicFrame") continue

			const { uri, data } = graphicUri(document, element)

			// A frame of a branch around the anchor counts only as a slicer or timeline: such a chart stays its fallback.
			if (!branches.includes(element) && uri !== SLICER_URI && uri !== TIMELINE_URI) continue

			if (uri === SLICER_URI || uri === TIMELINE_URI) {
				const shown = childByLocal(document, data, uri === SLICER_URI ? "slicer" : "timeslicer")
				const name = shown < 0 ? undefined : document.attribute(shown, "name")

				if (name === undefined) continue

				kind = uri === SLICER_URI ? "slicer" : "timeline"
				control = name

				break
			}
			const chart = CHART_URIS.has(uri) || uri === CHARTEX_URI ? childByLocal(document, data, "chart") : -1

			if (chart < 0) continue

			kind = uri === CHARTEX_URI ? "chartex" : "chart"

			const ids: string[] = []

			relationshipIds(chart, ids)
			chartRelationship = ids[0] ?? null

			break
		}

		const relationships: string[] = []

		relationshipIds(anchorNode, relationships)

		const macroAreas: DrawingMacroArea[] = []

		if (kind === "group") {
			groupMacroAreas(document, content, WHOLE, node => drawnElement(document, node), macroAreas, 0)

			// Only a group with a member that runs a macro needs where its members are.
			if (!macroAreas.some(area => area.macro !== "")) macroAreas.length = 0
		}

		objects.push({
			key: objects.length,
			node,
			anchorNode,
			anchor: readAnchor(document, anchorNode),
			kind,
			line: content >= 0 && isLine(document, content),
			content,
			properties,
			name: named < 0 ? "" : (document.attribute(named, "name") ?? ""),
			alt: named < 0 ? "" : altTextOf(document, named),
			hidden: named >= 0 && /^(1|true)$/.test(document.attribute(named, "hidden") ?? ""),
			...(content < 0 ? { noMove: false, noResize: false } : locks(document, content)),
			chartRelationship,
			control,
			relationships: [...new Set(relationships)],
			macro: content < 0 ? "" : (document.attribute(content, "macro") ?? "").trim(),
			macroAreas
		})
	}

	return { document, root, objects }
}
