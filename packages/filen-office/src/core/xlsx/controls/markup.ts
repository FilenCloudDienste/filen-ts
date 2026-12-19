import { encodeUtf8, escapeAttribute, escapeText, type XmlDocument, type XmlEditor } from "../../xml/index"
import { EXCEL_NAMESPACE, OFFICE_NAMESPACE, VML_NAMESPACE } from "../comments/vml"
import { VML_OBJECT_TYPES, type SheetFormControlKind, type VmlControl } from "./read"

// Form control markup as Excel writes it: a legacy drawing shape over the host control shape type (o:spt 201) with
// its x:ClientData, and the properties written into a shape and into a control properties part.

// The shape type Excel's form controls use (ECMA-376 Part 4 §14.1.2.20, o:spt 201: a host control).
export const CONTROL_SHAPE_TYPE = "_x0000_t201"

export interface VmlPrefixes {
	readonly v: string
	readonly o: string
	readonly x: string
	readonly declarations: string
}

export function vmlPrefixes(v: string | null, o: string | null, x: string | null): VmlPrefixes {
	let declarations = ""

	if (v === null) declarations += ` xmlns:v="${VML_NAMESPACE}"`
	if (o === null) declarations += ` xmlns:o="${OFFICE_NAMESPACE}"`
	if (x === null) declarations += ` xmlns:x="${EXCEL_NAMESPACE}"`

	return { v: v ?? "v:", o: o ?? "o:", x: x ?? "x:", declarations }
}

export function controlShapeTypeMarkup(p: VmlPrefixes): string {
	return (
		`<${p.v}shapetype id="${CONTROL_SHAPE_TYPE}" coordsize="21600,21600" ${p.o}spt="201" path="m,l,21600r21600,l21600,xe"${p.declarations}>` +
		`<${p.v}stroke joinstyle="miter"/><${p.v}path shadowok="f" ${p.o}extrusionok="f" strokeok="f" fillok="f" ${p.o}connecttype="rect"/>` +
		`<${p.o}lock ${p.v}ext="edit" shapetype="t"/></${p.v}shapetype>`
	)
}

// The text of a control's box: one div per line, in Excel's default face.
export function textboxContent(text: string): string {
	return text
		.split("\n")
		.map(line => `<div style="text-align:left"><font face="Segoe UI" size="160" color="auto">${escapeText(line)}</font></div>`)
		.join("")
}

// The properties a new control starts with, as x:ClientData children after its anchor.
function startingData(kind: SheetFormControlKind, horizontal: boolean, p: VmlPrefixes): string {
	const x = p.x

	switch (kind) {
		case "checkBox":
		case "optionButton":
			return `<${x}AutoFill>False</${x}AutoFill><${x}AutoLine>False</${x}AutoLine><${x}TextVAlign>Center</${x}TextVAlign><${x}NoThreeD/>`
		case "dropDown":
			return (
				`<${x}PrintObject>False</${x}PrintObject><${x}AutoFill>False</${x}AutoFill><${x}Val>0</${x}Val><${x}Min>0</${x}Min>` +
				`<${x}Max>0</${x}Max><${x}Dx>16</${x}Dx><${x}NoThreeD2/><${x}DropLines>8</${x}DropLines><${x}DropStyle>Combo</${x}DropStyle>`
			)
		case "listBox":
			return `<${x}PrintObject>False</${x}PrintObject><${x}AutoFill>False</${x}AutoFill><${x}Val>0</${x}Val><${x}Min>0</${x}Min><${x}Max>0</${x}Max><${x}Dx>16</${x}Dx><${x}NoThreeD2/><${x}SelType>Single</${x}SelType>`
		case "spinner":
		case "scrollBar":
			return (
				`<${x}PrintObject>False</${x}PrintObject><${x}AutoFill>False</${x}AutoFill><${x}Val>0</${x}Val><${x}Min>0</${x}Min>` +
				`<${x}Max>100</${x}Max><${x}Inc>1</${x}Inc><${x}Page>10</${x}Page>${horizontal ? `<${x}Horiz/>` : ""}<${x}Dx>16</${x}Dx>`
			)
		case "button":
			return `<${x}PrintObject>False</${x}PrintObject><${x}AutoFill>False</${x}AutoFill><${x}TextHAlign>Center</${x}TextHAlign><${x}TextVAlign>Center</${x}TextVAlign>`
		case "groupBox":
			return `<${x}PrintObject>False</${x}PrintObject><${x}AutoFill>False</${x}AutoFill><${x}NoThreeD/>`
		case "label":
		case "editBox":
			return `<${x}AutoFill>False</${x}AutoFill><${x}AutoLine>False</${x}AutoLine>`
	}
}

// The kinds that show text of their own.
export function holdsText(kind: SheetFormControlKind): boolean {
	return kind === "checkBox" || kind === "optionButton" || kind === "button" || kind === "groupBox" || kind === "label"
}

// A new control's shape, as Excel 2007 writes one; its size in points (the anchor places it).
export function controlShapeMarkup(
	p: VmlPrefixes,
	id: number,
	z: number,
	kind: SheetFormControlKind,
	anchor: string,
	size: { readonly width: number; readonly height: number },
	text: string
): string {
	const button = kind === "button"
	const style = `position:absolute;margin-left:0;margin-top:0;width:${String(size.width)}pt;height:${String(size.height)}pt;z-index:${String(z)};mso-wrap-style:tight`
	const look = button
		? `fillcolor="buttonFace [67]" strokecolor="windowText [64]" ${p.o}insetmode="auto"`
		: `filled="f" fillcolor="window [65]" stroked="f" strokecolor="windowText [64]" ${p.o}insetmode="auto"`
	const inner =
		(button
			? `<${p.v}fill color2="buttonFace [67]" ${p.o}detectmouseclick="t"/>`
			: `<${p.v}path shadowok="t" strokeok="t" fillok="t"/>`) +
		`<${p.o}lock ${p.v}ext="edit" rotation="t"/>` +
		(holdsText(kind)
			? `<${p.v}textbox style="mso-direction-alt:auto" ${p.o}singleclick="f">${textboxContent(text)}</${p.v}textbox>`
			: "")
	const horizontal = size.width > size.height

	return (
		`<${p.v}shape id="_x0000_s${String(id)}" type="#${CONTROL_SHAPE_TYPE}" style="${style}" ${look}${p.declarations}>${inner}` +
		`<${p.x}ClientData ObjectType="${VML_OBJECT_TYPES[kind]}"><${p.x}MoveWithCells/><${p.x}SizeWithCells/>` +
		`<${p.x}Anchor>${escapeText(anchor)}</${p.x}Anchor>${startingData(kind, horizontal, p)}</${p.x}ClientData></${p.v}shape>`
	)
}

// A legacy drawing of its own for a sheet's first control, with id block `block`.
export function newControlVml(block: number, shape: (p: VmlPrefixes, id: number) => string): Uint8Array {
	const p = vmlPrefixes("v:", "o:", "x:")

	return encodeUtf8(
		`<xml xmlns:v="${VML_NAMESPACE}" xmlns:o="${OFFICE_NAMESPACE}" xmlns:x="${EXCEL_NAMESPACE}">` +
			`<o:shapelayout v:ext="edit"><o:idmap v:ext="edit" data="${String(block)}"/></o:shapelayout>` +
			`${controlShapeTypeMarkup(p)}${shape(p, block * 1024 + 1)}</xml>`
	)
}

function prefixOf(document: XmlDocument, node: number): string {
	const name = document.name(node)
	const colon = name.indexOf(":")

	return colon < 0 ? "" : name.slice(0, colon + 1)
}

// x:ClientData children set (text), set as flags ("" writes the empty element), or removed (null), by local name;
// children it lacks are added at its end (CT_ClientData is an unordered choice).
export function patchClientData(
	document: XmlDocument,
	editor: XmlEditor,
	control: VmlControl,
	patch: ReadonlyMap<string, string | null>
): void {
	const p = prefixOf(document, control.clientData)
	const seen = new Set<string>()
	let added = ""

	for (let child = document.firstChildElement(control.clientData); child >= 0; child = document.nextSiblingElement(child)) {
		const local = document.localName(child)
		const value = patch.get(local)

		if (value === undefined) continue

		if (value === null || seen.has(local)) editor.remove(child)
		else editor.replace(child, value === "" ? `<${p}${local}/>` : `<${p}${local}>${escapeText(value)}</${p}${local}>`)

		seen.add(local)
	}

	for (const [local, value] of patch) {
		if (seen.has(local) || value === null) continue

		added += value === "" ? `<${p}${local}/>` : `<${p}${local}>${escapeText(value)}</${p}${local}>`
	}

	if (added !== "") editor.append(control.clientData, added)
}

// A control's text: its text box's content written again (the first run's face, size and colour kept).
export function setControlText(document: XmlDocument, editor: XmlEditor, control: VmlControl, text: string): boolean {
	if (control.textbox < 0) return false

	let font = -1
	const find = (node: number): void => {
		for (let child = document.firstChildElement(node); child >= 0 && font < 0; child = document.nextSiblingElement(child)) {
			if (document.localName(child) === "font") font = child
			else find(child)
		}
	}

	find(control.textbox)

	const attributes =
		font < 0
			? ' face="Segoe UI" size="160" color="auto"'
			: document
					.attributes(font)
					.map(attribute => ` ${attribute.name}="${escapeAttribute(attribute.value)}"`)
					.join("")

	editor.setContent(
		control.textbox,
		text
			.split("\n")
			.map(line => `<div style="text-align:left"><font${attributes}>${escapeText(line)}</font></div>`)
			.join("")
	)

	return true
}

// formControlPr attributes set (or removed: null).
export function patchControlPart(editor: XmlEditor, root: number, patch: ReadonlyMap<string, string | null>): void {
	for (const [name, value] of patch) {
		if (value === null) editor.removeAttribute(root, name)
		else editor.setAttribute(root, name, value)
	}
}
