import { quarterTurned } from "../../drawingml/unturnedBox"
import { XmlEditor, parseXml, type XmlDocument } from "../../xml/index"
import type { XlsxWorkbookModel } from "../model/types"
import { childByLocal } from "../refs/markup"
import type { DrawingAnchor } from "./anchor"
import type { AnchorBox } from "./geometry"

// An object's own frame (its xfrm: the box it has before its turn) beside the box its anchor puts it in.

// The xfrm of an anchor's or group's content: under its spPr (grpSpPr), a graphic frame's own; -1 for none.
export function xfrmOf(document: XmlDocument, content: number): number {
	const local = document.localName(content)
	const properties = local === "graphicFrame" ? content : childByLocal(document, content, local === "grpSp" ? "grpSpPr" : "spPr")

	return properties < 0 ? -1 : childByLocal(document, properties, "xfrm")
}

// The turn of an anchor's content, degrees clockwise; none for a graphic frame, which is drawn upright.
export function rotationOf(document: XmlDocument, content: number): number {
	const xfrm = document.localName(content) === "graphicFrame" ? -1 : xfrmOf(document, content)
	const rotation = xfrm < 0 ? 0 : Number(document.attribute(xfrm, "rot") ?? "0") / 60_000

	return Number.isFinite(rotation) ? rotation : 0
}

// Whether an anchor holds an object of `rotation` degrees in its box turned by 90° (unturnedBox), as Excel's two-cell
// anchors do. The others give the object's own size, and so do the anchors made of an OpenDocument sheet's objects.
export function turnedInAnchor(workbook: XlsxWorkbookModel, anchor: DrawingAnchor | null, rotation: number): boolean {
	return anchor?.mode === "twoCell" && workbook.format !== "ods" && quarterTurned(rotation)
}

// Whether the extent of an object turned in its anchor's box is that box's own instead of the unturned one's: a move
// once wrote it so. Told by which of the two its proportions are nearer to.
export function extentTurned(document: XmlDocument, content: number, box: AnchorBox): boolean {
	const ext = childByLocal(document, xfrmOf(document, content), "ext")
	const cx = ext < 0 ? Number.NaN : Number(document.attribute(ext, "cx"))
	const cy = ext < 0 ? Number.NaN : Number(document.attribute(ext, "cy"))

	// A box of hidden rows or columns tells nothing of an object that has both sides.
	if (Math.min(box.cx, box.cy) === 0 && Math.min(cx, cy) > 0) return false

	return (cx - cy) * (box.cx - box.cy) > 0
}

// The document with the sides of that extent swapped: an element for an element, so nodes keep their numbers.
export function withExtentTurned(document: XmlDocument, content: number): XmlDocument {
	const ext = childByLocal(document, xfrmOf(document, content), "ext")
	const editor = new XmlEditor(document)

	editor.setAttribute(ext, "cx", document.attribute(ext, "cy") ?? "0")
	editor.setAttribute(ext, "cy", document.attribute(ext, "cx") ?? "0")

	return parseXml(editor.serialize())
}
