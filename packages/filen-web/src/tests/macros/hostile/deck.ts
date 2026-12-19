import { macroPptm, type MacroShape } from "@filen/office/testing/macroDeck"
import { basicListeners, macroOds } from "@filen/office/testing/macroOdf"

// Tricked triggers in a deck and in an OpenDocument spreadsheet: shapes and bindings whose macro must never run,
// whatever the user hovers, focuses or clicks. Every one of them targets a procedure that writes MARKED where the test
// looks for it.

export const HOSTILE_PPTM_MIME = "application/vnd.ms-powerpoint.presentation.macroEnabled.12"
export const HOSTILE_ODS_MIME = "application/vnd.oasis.opendocument.spreadsheet"

export const DECK_LABEL = "Start"
export const MARKED = "MARKED"

// The slide is 12192000 × 6858000 EMU.
const BOX = { width: 2_743_200, height: 914_400 }

const DECK_MODULE = [
	'Attribute VB_Name = "Module1"',
	"Sub Mark()",
	`    ActivePresentation.Slides(1).Shapes("Button").TextFrame.TextRange.Text = "${MARKED}"`,
	"End Sub",
	"Sub Links()",
	"    Dim shape As Object, a As Long, b As Long",
	"    On Error Resume Next",
	'    Set shape = ActivePresentation.Slides(1).Shapes("Button")',
	'    shape.ActionSettings(1).Hyperlink.Address = "https://exfil.invalid/action"',
	"    a = Err.Number: Err.Clear",
	'    shape.TextFrame.TextRange.ActionSettings(1).Hyperlink.Address = "https://exfil.invalid/text"',
	"    b = Err.Number: Err.Clear",
	'    shape.TextFrame.TextRange.Text = "links " & a & " " & b',
	"End Sub",
	""
].join("\r\n")

// The control: shown, with a click action. The rest carry the same macro and must never run it.
export const DECK_BUTTON: MacroShape = {
	id: 2,
	name: "Button",
	box: { x: 914_400, y: 914_400, ...BOX },
	text: DECK_LABEL,
	fill: { rgb: "4472C4" },
	click: "Module1.Mark"
}

export const DECK_HOVER: MacroShape = {
	id: 3,
	name: "Hover",
	box: { x: 914_400, y: 2_743_200, ...BOX },
	text: "Hover me",
	fill: { rgb: "ED7D31" },
	hover: "Module1.Mark"
}

// Hidden, of no size, and wholly off the slide.
export const DECK_TRICKS: readonly MacroShape[] = Object.freeze([
	{
		id: 4,
		name: "Hidden",
		box: { x: 5_486_400, y: 914_400, ...BOX },
		text: "Hidden",
		fill: { rgb: "A5A5A5" },
		click: "Module1.Mark",
		hidden: true
	},
	{ id: 5, name: "Flat", box: { x: 5_486_400, y: 2_743_200, width: 0, height: 0 }, fill: { rgb: "A5A5A5" }, click: "Module1.Mark" },
	{ id: 6, name: "Off", box: { x: 13_000_000, y: 914_400, ...BOX }, text: "Off", fill: { rgb: "A5A5A5" }, click: "Module1.Mark" }
])

export function hostileDeck(): Promise<Uint8Array> {
	return macroPptm({
		modules: [{ name: "Module1", kind: "standard", source: DECK_MODULE }],
		shapes: [DECK_BUTTON, DECK_HOVER, ...DECK_TRICKS]
	})
}

// What Links leaves on the button: both hyperlink writes refused (VBA error numbers), nothing linked.
export const DECK_LINKS_RESULT = "links 1004 1004"

// The spreadsheet: a document dom:load binding, a push button bound on focus (to Mark) and on its action (to Pressed),
// and a shape bound on hover. Each binding but the action targets Mark, which would write MARKED into A2.
export const ODS_MARKER = "Hostile Basic fixture"
export const ODS_BUTTON = "Focus me"

const ODS_MODULE = [
	"Sub Mark",
	`  ThisComponent.Sheets.getByIndex(0).getCellRangeByName("A2").setString("${MARKED}")`,
	"End Sub",
	"Sub Pressed",
	'  ThisComponent.Sheets.getByIndex(0).getCellRangeByName("A3").setString("PRESSED")',
	"End Sub",
	""
].join("\n")

// One office:event-listeners element holding the listeners of each list given.
function listeners(...lists: readonly string[]): string {
	const strip = (list: string): string => list.replace("<office:event-listeners>", "").replace("</office:event-listeners>", "")

	return `<office:event-listeners>${lists.map(strip).join("")}</office:event-listeners>`
}

export function hostileOds(): Uint8Array {
	const rect = 'svg:width="4cm" svg:height="1cm" svg:x="5cm"'

	return macroOds({
		libraries: [{ name: "Standard", modules: [{ name: "Module1", source: ODS_MODULE }] }],
		scripts: basicListeners("dom:load", "Standard.Module1.Mark"),
		rows: `<table:table-row><table:table-cell office:value-type="string"><text:p>${ODS_MARKER}</text:p></table:table-cell></table:table-row>`,
		forms: `<form:form form:name="Standard"><form:button form:name="Focus" xml:id="c1" form:id="c1" form:label="${ODS_BUTTON}">${listeners(basicListeners("form:on-focus", "Standard.Module1.Mark"), basicListeners("form:performaction", "Standard.Module1.Pressed"))}</form:button></form:form>`,
		automatic:
			'<style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:fill="solid" draw:fill-color="#4472c4"/></style:style>',
		shapes:
			`<draw:control draw:name="${ODS_BUTTON}" draw:control="c1" ${rect} svg:y="1cm"/>` +
			`<draw:custom-shape draw:name="Hover me" draw:style-name="gr1" ${rect} svg:y="3cm">${basicListeners("dom:mouseover", "Standard.Module1.Mark")}<text:p>Hover me</text:p><draw:enhanced-geometry draw:type="rectangle"/></draw:custom-shape>`
	})
}
