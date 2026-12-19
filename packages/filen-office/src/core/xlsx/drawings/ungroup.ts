import { memberInParent, memberXfrmMarkup, readMemberXfrm } from "../../drawingml/memberTransform"
import type { SheetId, SheetRefusal } from "../../sheet/protocol"
import type { SheetChangeSink, SheetHandled } from "../../sheet/registry"
import { XmlEditor, decodeUtf8, escapeAttribute, type XmlDocument } from "../../xml/index"
import type { XlsxDocument } from "../edit/document"
import { childByLocal } from "../refs/markup"
import { placementMarkup, validAnchor } from "./anchor"
import { objectTarget } from "./edit"
import { anchorBox, axisPositions, boxAnchor } from "./geometry"
import { drawnElement } from "./read"
import { DRAWING_TYPE } from "./store"
import { DrawingWrites } from "./writes"

// A group on a sheet taken apart (Excel's Ungroup): each member becomes an object of its own, anchored as the group is
// (the same kind, editAs kept) where the group showed it, its frame composed with the group's (scaled, mirrored and
// turned with it). The members keep their markup, ids and relationships; their order is the group's place in z-order.

// What a group holds (CT_GroupShape, ECMA-376 Part 1 §20.5.2.17), an mc:AlternateContent around any of them.
const MEMBERS: ReadonlySet<string> = new Set(["sp", "grpSp", "graphicFrame", "cxnSp", "pic"])
const OWN: ReadonlySet<string> = new Set(["nvGrpSpPr", "grpSpPr"])

interface Splice {
	readonly from: number
	readonly to: number
	readonly text: string
}

function refused(refusal: SheetRefusal): { readonly refused: SheetRefusal } {
	return { refused: refusal }
}

const NOT_A_GROUP: SheetRefusal = { reason: "unsupported", detail: "object" }

// The xfrm of a member: its spPr's (grpSpPr's), a graphic frame's own.
function xfrmOf(document: XmlDocument, content: number): number {
	const local = document.localName(content)
	const properties = local === "graphicFrame" ? content : childByLocal(document, content, local === "grpSp" ? "grpSpPr" : "spPr")

	return properties < 0 ? -1 : childByLocal(document, properties, "xfrm")
}

// The cNvPr under a member's nv*Pr, -1 for none.
function cNvPrOf(document: XmlDocument, content: number): number {
	for (let child = document.firstChildElement(content); child >= 0; child = document.nextSiblingElement(child)) {
		const local = document.localName(child)

		if (local.startsWith("nv") && local.endsWith("Pr")) return childByLocal(document, child, "cNvPr")
	}

	return -1
}

// Whether the file forbids taking the group apart (a:grpSpLocks noUngrp, §20.1.2.2.7).
function ungroupLocked(document: XmlDocument, group: number): boolean {
	const nv = childByLocal(document, group, "nvGrpSpPr")
	const properties = nv < 0 ? -1 : childByLocal(document, nv, "cNvGrpSpPr")
	const locks = properties < 0 ? -1 : childByLocal(document, properties, "grpSpLocks")

	return locks >= 0 && /^(1|true)$/.test(document.attribute(locks, "noUngrp")?.trim() ?? "")
}

// The edit hiding an element (hidden="1"), its own value replaced where it has one.
function hiddenEdit(document: XmlDocument, node: number): Splice {
	const spans = document.attributeSpans(node)

	for (let k = 0; k < spans.length; k += 4) {
		if (decodeUtf8(document.bytes, spans[k] ?? 0, spans[k + 1] ?? 0) === "hidden")
			return { from: spans[k + 2] ?? 0, to: spans[k + 3] ?? 0, text: "1" }
	}

	const at = document.start(node) + 1 + document.name(node).length

	return { from: at, to: at, text: ' hidden="1"' }
}

// `node`'s markup with `edits` (byte ranges inside it) applied.
function spliced(document: XmlDocument, node: number, edits: Splice[]): string {
	const bytes = document.bytes
	let out = ""
	let at = document.start(node)

	for (const edit of [...edits].sort((a, b) => a.from - b.from)) {
		out += decodeUtf8(bytes, at, edit.from) + edit.text
		at = edit.to
	}

	return out + decodeUtf8(bytes, at, document.end(node))
}

function isDeclaration(name: string): boolean {
	return name === "xmlns" || name.startsWith("xmlns:")
}

// A sheet's group `key` (as listed, `stamp`) taken apart into its members.
export async function ungroupObject(
	document: XlsxDocument,
	sheet: SheetId,
	key: number,
	stamp: string,
	changes: SheetChangeSink
): Promise<SheetHandled> {
	const found = await objectTarget(document, sheet, key, stamp)

	if ("refused" in found) return found

	const { target, object } = found
	const xml = found.document
	const group = object.content
	const current = object.anchor

	// A group drawn through alternate content (around it or its anchor) has another reader's markup beside it.
	if (
		object.kind !== "group" ||
		current === null ||
		object.node !== object.anchorNode ||
		group < 0 ||
		xml.parent(group) !== object.anchorNode
	)
		return refused(NOT_A_GROUP)
	if (ungroupLocked(xml, group)) return refused({ reason: "objectLocked" })

	const frame = readMemberXfrm(xml, xfrmOf(xml, group))

	if (frame === undefined) return refused(NOT_A_GROUP)

	const layout = document.layout(sheet)
	const rows = axisPositions(layout.rows)
	const cols = axisPositions(layout.cols)
	// The group's frame is drawn into its anchor's box.
	const box = anchorBox(current, rows, cols)
	const sx = frame.cx > 0 ? box.cx / frame.cx : 1
	const sy = frame.cy > 0 ? box.cy / frame.cy : 1
	const groupName = cNvPrOf(xml, group)
	const hidden = groupName >= 0 && /^(1|true)$/.test(xml.attribute(groupName, "hidden")?.trim() ?? "")
	// Each new anchor declares what the group's anchor and the group declared, the group's binding winning.
	const attributes = new Map<string, string>()

	for (const attribute of xml.attributes(object.anchorNode)) attributes.set(attribute.name, attribute.value)
	for (const attribute of xml.attributes(group)) if (isDeclaration(attribute.name)) attributes.set(attribute.name, attribute.value)

	const name = xml.name(object.anchorNode)
	const prefix = xml.prefix(object.anchorNode)
	const p = prefix === "" ? "" : `${prefix}:`
	const open = `<${name}${[...attributes].map(([attribute, value]) => ` ${attribute}="${escapeAttribute(value)}"`).join("")}>`
	const client = childByLocal(xml, object.anchorNode, "clientData")
	const clientData = client < 0 ? `<${p}clientData/>` : decodeUtf8(xml.bytes, xml.start(client), xml.end(client))
	const anchors: string[] = []

	for (let member = xml.firstChildElement(group); member >= 0; member = xml.nextSiblingElement(member)) {
		const local = xml.localName(member)

		if (OWN.has(local)) continue

		const alternate = local === "AlternateContent"
		const drawn = alternate ? drawnElement(xml, member) : member
		const contents: number[] = []

		if (alternate) {
			for (let branch = xml.firstChildElement(member); branch >= 0; branch = xml.nextSiblingElement(branch)) {
				const first = xml.firstChildElement(branch)

				if (first >= 0) contents.push(first)
			}
		} else contents.push(member)

		const edits: Splice[] = []
		let placed: { x: number; y: number; cx: number; cy: number } | undefined

		for (const content of contents) {
			const kind = xml.localName(content)
			const xfrm = xfrmOf(xml, content)
			const own = MEMBERS.has(kind) ? readMemberXfrm(xml, xfrm) : undefined

			if (own === undefined) return refused(NOT_A_GROUP)

			const inParent = memberInParent(frame, own, kind === "grpSp")
			const onSheet = {
				...inParent,
				x: box.x + (inParent.x - frame.x) * sx,
				y: box.y + (inParent.y - frame.y) * sy,
				cx: inParent.cx * sx,
				cy: inParent.cy * sy
			}

			edits.push({ from: xml.start(xfrm), to: xml.end(xfrm), text: memberXfrmMarkup(xml, xfrm, onSheet, kind === "grpSp") })

			if (content === drawn) placed = onSheet
			if (hidden) {
				const named = cNvPrOf(xml, content)

				if (named >= 0) edits.push(hiddenEdit(xml, named))
			}
		}

		if (placed === undefined) return refused(NOT_A_GROUP)

		const anchor = boxAnchor(current, placed, rows, cols)

		if (!validAnchor(anchor)) return refused({ reason: "tooLarge", detail: "object" })

		anchors.push(`${open}${placementMarkup(p, anchor)}${spliced(xml, member, edits)}${clientData}</${name}>`)
	}

	if (anchors.length === 0) return refused(NOT_A_GROUP)

	const editor = new XmlEditor(xml)

	editor.replace(object.node, anchors.join(""))

	const writes = new DrawingWrites(document.workbook)

	writes.setPart(target.part, DRAWING_TYPE, editor.serialize())

	const tell = (sink: SheetChangeSink): void => {
		sink.layout(sheet)
	}

	tell(changes)

	return writes.step(tell)
}
