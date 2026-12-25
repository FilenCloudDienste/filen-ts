import { SHEET_MAX_COLS, SHEET_MAX_ROWS } from "../../sheet/protocol"
import { NodeKind, type XmlDocument } from "../../xml/index"
import { relationshipId } from "../comments/parts"
import { EMU_PER_PX, type DrawingAnchor } from "../drawings/anchor"

// Form controls on a worksheet (check boxes, option buttons, drop-downs, list boxes, spin buttons, scroll bars,
// buttons, group boxes, labels): each a shape of the sheet's legacy drawing whose x:ClientData ObjectType names it
// (ECMA-376 Part 4 §14.2.2, [MS-OI29500] §2.1.1716), its properties as x:ClientData children; files Excel 2010 and
// later write also hold a control properties part per control ([MS-XLSX] §2.2.9.1 CT_FormControlPr), named from the
// sheet's <controls> by the shape's id, whose attributes are what those versions read.

export type SheetFormControlKind =
	| "checkBox"
	| "optionButton"
	| "dropDown"
	| "listBox"
	| "spinner"
	| "scrollBar"
	| "button"
	| "groupBox"
	| "label"
	| "editBox"

// x:ClientData ObjectType, and CT_FormControlPr objectType.
const VML_KINDS: Readonly<Record<string, SheetFormControlKind>> = {
	Checkbox: "checkBox",
	Radio: "optionButton",
	Drop: "dropDown",
	List: "listBox",
	Spin: "spinner",
	Scroll: "scrollBar",
	Button: "button",
	GBox: "groupBox",
	Label: "label",
	Edit: "editBox"
}

const PART_KINDS: Readonly<Record<string, SheetFormControlKind>> = {
	CheckBox: "checkBox",
	Radio: "optionButton",
	Drop: "dropDown",
	List: "listBox",
	Spin: "spinner",
	Scroll: "scrollBar",
	Button: "button",
	GBox: "groupBox",
	Label: "label",
	EditBox: "editBox"
}

export const VML_OBJECT_TYPES: Readonly<Record<SheetFormControlKind, string>> = {
	checkBox: "Checkbox",
	optionButton: "Radio",
	dropDown: "Drop",
	listBox: "List",
	spinner: "Spin",
	scrollBar: "Scroll",
	button: "Button",
	groupBox: "GBox",
	label: "Label",
	editBox: "Edit"
}

export const PART_OBJECT_TYPES: Readonly<Record<SheetFormControlKind, string>> = {
	checkBox: "CheckBox",
	optionButton: "Radio",
	dropDown: "Drop",
	listBox: "List",
	spinner: "Spin",
	scrollBar: "Scroll",
	button: "Button",
	groupBox: "GBox",
	label: "Label",
	editBox: "EditBox"
}

// What a control holds that a user changes or a Format Control dialog sets.
export interface ControlProperties {
	// The linked cell and the input range, as written (A1 references, maybe on another sheet).
	readonly link: string | null
	readonly range: string | null
	// A check box's or option button's state: 0 unchecked, 1 checked, 2 mixed.
	readonly checked: number
	// A list's or drop-down's selected item (1-based, 0 for none).
	readonly selected: number
	// A spin button's or scroll bar's value and bounds.
	readonly value: number
	readonly min: number
	readonly max: number
	readonly step: number
	readonly page: number
	readonly horizontal: boolean
	// The items a drop-down shows open.
	readonly lines: number
	// A list box that selects more than one item (no linked cell is written for it).
	readonly multi: boolean
	readonly flat: boolean
	// The first option button of a group.
	readonly first: boolean
	// The macro it runs when pressed, as written (x:FmlaMacro, fmlaMacro); null for none.
	readonly macro: string | null
}

export const DEFAULT_PROPERTIES: ControlProperties = {
	link: null,
	range: null,
	checked: 0,
	selected: 0,
	value: 0,
	min: 0,
	max: 100,
	step: 1,
	page: 10,
	horizontal: false,
	lines: 8,
	multi: false,
	flat: false,
	first: false,
	macro: null
}

// The x:ClientData children each property is read from (and written to).
export const VML_PROPERTY: Readonly<
	Record<"link" | "range" | "checked" | "selected" | "value" | "min" | "max" | "step" | "page" | "lines", string>
> = {
	link: "FmlaLink",
	range: "FmlaRange",
	checked: "Checked",
	selected: "Sel",
	value: "Val",
	min: "Min",
	max: "Max",
	step: "Inc",
	page: "Page",
	lines: "DropLines"
}

export interface VmlControl {
	// Its place among the part's form control shapes.
	readonly key: number
	readonly shape: number
	readonly clientData: number
	// The shape's number (_x0000_s<n>), what <controls> and the drawing's copy name it by; null without one.
	readonly spid: number | null
	readonly kind: SheetFormControlKind
	readonly anchor: DrawingAnchor | null
	// The x:Anchor element, -1 for none.
	readonly anchorNode: number
	readonly text: string
	// The v:textbox element, -1 for none.
	readonly textbox: number
	readonly hidden: boolean
	readonly properties: ControlProperties
}

function children(document: XmlDocument, node: number): number[] {
	const out: number[] = []

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) out.push(child)

	return out
}

function walk(document: XmlDocument, node: number, visit: (node: number) => void): void {
	visit(node)

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) walk(document, child, visit)
}

// A shape's number from its id or o:spid (_x0000_s1025), null when neither reads.
export function shapeNumber(document: XmlDocument, shape: number): number | null {
	for (const attribute of document.attributes(shape)) {
		const name = attribute.name.slice(attribute.name.indexOf(":") + 1)
		const id = name === "id" || name === "spid" ? /^_x0000_s(\d+)$/.exec(attribute.value)?.[1] : undefined

		if (id !== undefined) return Number(id)
	}

	return null
}

// "LeftColumn, LeftOffset, TopRow, TopOffset, RightColumn, RightOffset, BottomRow, BottomOffset", offsets in pixels.
export function vmlAnchor(text: string): DrawingAnchor | null {
	const values = text.split(",").map(part => Number(part.trim()))

	if (values.length !== 8 || values.some(value => !Number.isInteger(value) || value < 0)) return null

	const [left = 0, leftOff = 0, top = 0, topOff = 0, right = 0, rightOff = 0, bottom = 0, bottomOff = 0] = values

	if (left >= SHEET_MAX_COLS || right >= SHEET_MAX_COLS || top >= SHEET_MAX_ROWS || bottom >= SHEET_MAX_ROWS) return null

	return {
		mode: "twoCell",
		editAs: "twoCell",
		from: { col: left, colOff: leftOff * EMU_PER_PX, row: top, rowOff: topOff * EMU_PER_PX },
		to: { col: right, colOff: rightOff * EMU_PER_PX, row: bottom, rowOff: bottomOff * EMU_PER_PX }
	}
}

// An anchor as x:Anchor writes it (offsets rounded to pixels).
export function vmlAnchorText(anchor: DrawingAnchor): string | null {
	if (anchor.mode !== "twoCell") return null

	const px = (emu: number): string => String(Math.max(0, Math.round(emu / EMU_PER_PX)))

	return [
		anchor.from.col,
		px(anchor.from.colOff),
		anchor.from.row,
		px(anchor.from.rowOff),
		anchor.to.col,
		px(anchor.to.colOff),
		anchor.to.row,
		px(anchor.to.rowOff)
	]
		.map(String)
		.join(", ")
}

// The text a text box holds: its paragraphs (div, p) and line breaks as lines.
function boxText(document: XmlDocument, node: number): string {
	let out = ""
	let broken = false
	const visit = (current: number): void => {
		// Indentation between blocks is not text.
		const block = BLOCKS.has(document.localName(current))

		for (let child = document.firstChild(current); child >= 0; child = document.nextSibling(child)) {
			const kind = document.kind(child)

			if (kind === NodeKind.Text || kind === NodeKind.CData) {
				let text = document.text(child)

				// White space after a break is not text either, across the runs it goes on into.
				if (broken) {
					text = text.replace(/^[ \t\r\n]+/, "")
					broken = text === ""
				}

				if (!block || text.trim() !== "") out += text.replace(/\r\n?|\n/g, block ? "" : " ")
				continue
			}

			if (kind !== NodeKind.Element) continue

			const local = document.localName(child)

			if (local === "br") {
				out += "\n"
				broken = true
				continue
			}

			if (local === "div" || local === "p") {
				if (out !== "" && !out.endsWith("\n")) out += "\n"

				broken = false
			}

			visit(child)
		}
	}

	visit(node)

	return out.replace(/\s+$/, "").replace(/^\n+/, "")
}

const BLOCKS: ReadonlySet<string> = new Set(["textbox", "div", "p"])

function number(text: string, fallback: number): number {
	const value = Number(text.trim())

	return text.trim() !== "" && Number.isFinite(value) ? value : fallback
}

// A VML boolean: present and empty, or true/t, is true.
function flag(text: string): boolean {
	const value = text.trim().toLowerCase()

	return value === "" || value === "true" || value === "t"
}

// The form controls of a legacy drawing, in document order (the order Excel stacks and groups them in).
export function readVmlControls(document: XmlDocument): VmlControl[] {
	const controls: VmlControl[] = []
	const root = document.documentElement()

	if (root < 0) return controls

	walk(document, root, node => {
		if (document.localName(node) !== "ClientData") return

		const kind = ownKind(VML_KINDS, document.attribute(node, "ObjectType"))
		const shape = document.parent(node)

		if (kind === undefined || shape < 0) return

		let anchor: DrawingAnchor | null = null
		let anchorNode = -1
		let props: { -readonly [K in keyof ControlProperties]: ControlProperties[K] } = { ...DEFAULT_PROPERTIES }

		for (const child of children(document, node)) {
			const local = document.localName(child)
			const text = document.textContent(child)

			switch (local) {
				case "Anchor":
					anchorNode = child
					anchor = vmlAnchor(text)
					break
				case "FmlaLink":
					props.link = text.trim() === "" ? null : text.trim()
					break
				case "FmlaRange":
					props.range = text.trim() === "" ? null : text.trim()
					break
				case "FmlaMacro":
					props.macro = text.trim() === "" ? null : text.trim()
					break
				case "Checked":
					props.checked = Math.max(0, Math.min(2, Math.trunc(number(text, 1))))
					break
				case "Sel":
					props.selected = Math.max(0, Math.trunc(number(text, 0)))
					break
				case "Val":
					props.value = number(text, 0)
					break
				case "Min":
					props.min = number(text, DEFAULT_PROPERTIES.min)
					break
				case "Max":
					props.max = number(text, DEFAULT_PROPERTIES.max)
					break
				case "Inc":
					props.step = number(text, DEFAULT_PROPERTIES.step)
					break
				case "Page":
					props.page = number(text, DEFAULT_PROPERTIES.page)
					break
				case "Horiz":
					props.horizontal = flag(text)
					break
				case "DropLines":
					props.lines = Math.max(1, Math.trunc(number(text, DEFAULT_PROPERTIES.lines)))
					break
				case "SelType":
					props.multi = text.trim().toLowerCase() !== "single" && text.trim() !== ""
					break
				case "NoThreeD":
				case "NoThreeD2":
					props.flat = flag(text)
					break
				case "FirstButton":
					props.first = flag(text)
					break
				default:
					break
			}
		}

		// A check box's x:Checked holds its state; an option button's only says it is the one selected.
		if (kind === "optionButton") props = { ...props, checked: props.checked > 0 ? 1 : 0 }

		let textbox = -1

		for (const child of children(document, shape)) if (document.localName(child) === "textbox") textbox = child

		const style = document.attribute(shape, "style") ?? ""

		controls.push({
			key: controls.length,
			shape,
			clientData: node,
			spid: shapeNumber(document, shape),
			kind,
			anchor,
			anchorNode,
			text: textbox < 0 ? "" : boxText(document, textbox),
			textbox,
			hidden: /visibility\s*:\s*hidden/i.test(style) || /(?:^|;)\s*display\s*:\s*none/i.test(style),
			properties: props
		})
	})

	return controls
}

// A control properties part's root (formControlPr), its kind and the properties it sets over the shape's.
export interface ControlPart {
	readonly root: number
	readonly kind: SheetFormControlKind | null
	readonly properties: Partial<ControlProperties>
}

export function readControlPart(document: XmlDocument): ControlPart | null {
	const root = document.documentElement()

	if (root < 0 || document.localName(root) !== "formControlPr") return null

	const attribute = (name: string): string | undefined => document.attribute(root, name)
	const properties: { -readonly [K in keyof ControlProperties]?: ControlProperties[K] } = {}
	const numeric = (name: string, into: "selected" | "value" | "min" | "max" | "step" | "page" | "lines"): void => {
		const text = attribute(name)

		if (text !== undefined && Number.isFinite(Number(text)) && text.trim() !== "") properties[into] = Number(text)
	}
	const bool = (text: string | undefined): boolean => text === "1" || text === "true"
	const link = attribute("fmlaLink")
	const range = attribute("fmlaRange")
	const checked = attribute("checked")

	if (link !== undefined) properties.link = link.trim() === "" ? null : link.trim()
	if (range !== undefined) properties.range = range.trim() === "" ? null : range.trim()
	if (checked !== undefined) properties.checked = checked === "Checked" ? 1 : checked === "Mixed" ? 2 : 0

	numeric("sel", "selected")
	numeric("val", "value")
	numeric("min", "min")
	numeric("max", "max")
	numeric("inc", "step")
	numeric("page", "page")
	numeric("dropLines", "lines")

	if (attribute("horiz") !== undefined) properties.horizontal = bool(attribute("horiz"))
	if (attribute("selType") !== undefined) properties.multi = attribute("selType") !== "single"
	if (attribute("noThreeD") !== undefined || attribute("noThreeD2") !== undefined)
		properties.flat = bool(attribute("noThreeD")) || bool(attribute("noThreeD2"))
	if (attribute("firstButton") !== undefined) properties.first = bool(attribute("firstButton"))
	const macro = attribute("fmlaMacro")?.trim() ?? ""

	if (macro !== "") properties.macro = macro

	return { root, kind: ownKind(PART_KINDS, attribute("objectType")) ?? null, properties }
}

// A table's kind for a type read from the file: an own key only, so a name such as "constructor" or "__proto__"
// never resolves to an Object.prototype member.
function ownKind(table: Readonly<Record<string, SheetFormControlKind>>, type: string | undefined): SheetFormControlKind | undefined {
	return type !== undefined && Object.hasOwn(table, type) ? table[type] : undefined
}

// The control properties part named for each shape by the sheet's <controls> (directly, or inside
// mc:AlternateContent): shapeId to the relationship id.
export function controlRelationships(markups: readonly string[]): Map<number, string> {
	const out = new Map<number, string>()

	for (const markup of markups)
		for (const match of markup.matchAll(/<(?:[\w.-]+:)?control\b([^>]*)>/g)) {
			const attributes = match[1] ?? ""
			const shape = /\sshapeId\s*=\s*["'](\d+)["']/.exec(attributes)?.[1]
			const id = relationshipId(attributes)

			if (shape !== undefined && id !== null && !out.has(Number(shape))) out.set(Number(shape), id)
		}

	return out
}
