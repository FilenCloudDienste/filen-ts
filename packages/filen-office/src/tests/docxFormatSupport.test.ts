import type { Node } from "prosemirror-model"
import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import {
	DOCX_BORDER_STYLES,
	DOCX_CONTROL_KINDS,
	DOCX_EDITOR_COMMANDS,
	FIELD_CATALOGUE,
	findUnsavableBlocks,
	parseDocxEditorCommand,
	protectionAvailable,
	setDocumentProtection,
	type DocxEditorCommand,
	type DocxEditorSession
} from "@filen/office/core/docx/edit"
import { commandHeldOf, currentPageSetup, pageSetupSupportOf, sectionBreaksOf } from "@filen/office/core/docx/paged"
import { NO_SOURCE } from "../core/docx/edit/schema"
import { EXAMPLES } from "./docxCommandExamples"
import { odtBytes } from "./odtFixtures"
import { editOdt, odtEditsOf, saveOdt, zipPartText, type OdtEditing } from "./odtWriteFixtures"
import { writeOdt } from "../core/odt/write/writer"
import { PNG, editRtf, latin1, saveRtf, type RtfEditing } from "./rtfWriteFixtures"

// What the editor offers in a document saved back as an OpenDocument text or RTF: a command that runs leaves a
// document its writer takes, one the writer has no form for is off and refused.

type Editing = OdtEditing | RtfEditing
type Command = { readonly type: DocxEditorCommand["type"] } & Readonly<Record<string, unknown>>

const LAYOUT =
	'<style:page-layout style:name="pm1"><style:page-layout-properties fo:page-width="21cm" fo:page-height="29.7cm" fo:margin-top="2cm" fo:margin-bottom="2cm" fo:margin-left="2cm" fo:margin-right="2cm"/></style:page-layout>'
const TURNED =
	'<style:page-layout style:name="pm2"><style:page-layout-properties fo:page-width="29.7cm" fo:page-height="21cm" style:print-orientation="landscape" fo:margin-top="2cm" fo:margin-bottom="2cm" fo:margin-left="2cm" fo:margin-right="2cm"/></style:page-layout>'
const HEADER = "<style:header><text:p>Head</text:p></style:header>"
const FOOTER = "<style:footer><text:p>Foot</text:p></style:footer>"
const NOTE =
	'<text:note text:id="ftn1" text:note-class="footnote"><text:note-citation>1</text:note-citation><text:note-body><text:p>A note</text:p></text:note-body></text:note>'
const BODY = `<text:p>First paragraph${NOTE}</text:p><text:p>Middle words</text:p><text:p>Last <text:bookmark-start text:name="Mark"/>paragraph<text:bookmark-end text:name="Mark"/></text:p>`
const TABLE = `<table:table table:name="T"><table:table-column table:number-columns-repeated="2"/>${[1, 2, 3].map(row => `<table:table-row>${["a", "b"].map(column => `<table:table-cell><text:p>${column}${String(row)} cell</text:p></table:table-cell>`).join("")}</table:table-row>`).join("")}</table:table>`
const TABLE_RTF = ` ${[1, 2, 3].map(row => `\\trowd\\cellx3000\\cellx6000\\pard\\intbl a${String(row)} cell\\cell b${String(row)} cell\\cell\\row`).join("")}\\pard After\\par`
const master = (name: string, content: string): string =>
	`<style:master-page style:name="${name}" style:page-layout-name="pm1">${content}</style:master-page>`
const odt = (content: string): Uint8Array => odtBytes({ body: BODY, stylesAutomatic: LAYOUT, masters: master("Standard", content) })
const rtf = (before: string, after = ""): Uint8Array =>
	latin1(
		`{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Arial;}}\\paperw12240\\paperh15840${before} First paragraph\\chftn{\\footnote\\pard\\plain \\chftn A note\\par}\\par Middle words\\par Last {\\*\\bkmkstart Mark}paragraph{\\*\\bkmkend Mark}\\par${after}}`
	)

// A page whose text:sections have columns of their own, `after` beside them.
const columned = (after: string, headed = ""): Uint8Array =>
	odtBytes({
		body: `${BODY}<text:section text:name="S" text:style-name="Sect1"><text:p>In columns</text:p><text:p>More</text:p></text:section>${after}`,
		automatic:
			'<style:style style:name="Sect1" style:family="section"><style:section-properties><style:columns fo:column-count="2" fo:column-gap="18pt"/></style:section-properties></style:style><style:style style:name="P1" style:family="paragraph" style:master-page-name="Second"/>',
		stylesAutomatic: LAYOUT,
		masters: master("Standard", headed) + master("Second", headed)
	})

// A second page style starting at the body's second part, `first` the body's first.
const paged = (masters: string, second: string, automatic = pageStart("P1", "Second"), first = BODY): Uint8Array =>
	odtBytes({ body: first + second, automatic, stylesAutomatic: LAYOUT + TURNED, masters })
const pageStart = (name: string, masterPage: string, properties = ""): string =>
	`<style:style style:name="${name}" style:family="paragraph" style:master-page-name="${masterPage}">${properties}</style:style>`
const header = (text: string): string => `<style:header><text:p>${text}</text:p></style:header>`
const SECOND = '<text:p text:style-name="P1">Second section</text:p><text:p>Second end</text:p>'
const SECOND_RTF = " Second section\\par Second end\\par"

const FORMATS = {
	odt: {
		plain: odt(""),
		headed: odt(HEADER + FOOTER),
		// The second section has a header of its own.
		sections: odtBytes({
			body: `${BODY}<text:p text:style-name="P1">Second section</text:p>`,
			automatic: '<style:style style:name="P1" style:family="paragraph" style:master-page-name="Second"/>',
			stylesAutomatic: LAYOUT,
			masters: master("Standard", HEADER) + master("Second", HEADER.replace("Head", "Second head"))
		}),
		columned: columned("<text:p>After</text:p>"),
		pages: columned('<text:p>After</text:p><text:p text:style-name="P1">Next page</text:p>', HEADER)
	},
	rtf: {
		plain: rtf(""),
		headed: rtf("{\\header Head\\par}{\\footer Foot\\par}"),
		sections: rtf("{\\header Head\\par}", "\\sect\\sectd{\\header Second head\\par} Second section\\par"),
		// The second section shows the first's header.
		linked: rtf("{\\header Head\\par}", "\\sect\\sectd Second section\\par"),
		// Landscape by the document's word, its header with the section's words Word repeats after a field.
		landscape: rtf(
			"\\landscape\\paperw15840\\paperh12240\\sectd\\lndscpsxn{\\header {\\field{\\*\\fldinst PAGE}{\\fldrslt 1}}\\sectd\\lndscpsxn\\par}"
		)
	}
} as const

const TABLES = {
	odt: odtBytes({ body: `${BODY}${TABLE}<text:p>After</text:p>`, stylesAutomatic: LAYOUT, masters: master("Standard", "") }),
	rtf: rtf("", TABLE_RTF)
} as const

// Tables whose cells have double lines, as LibreOffice saves them: around the table, and around one cell.
const doubleRule = (side: string): string =>
	` fo:border${side}="2.6pt double #ff0000" style:border-line-width${side}="0.0069in 0.0138in 0.0154in"`
const ruled = (sides: string): string =>
	sides === "tblr"
		? doubleRule("")
		: ["top", "left", "bottom", "right"]
				.map(side => (sides.includes(side.charAt(0)) ? doubleRule(`-${side}`) : ` fo:border-${side}="0.5pt solid #000000"`))
				.join("")
const doubled = (sidesOf: (row: number, column: number) => string): Uint8Array =>
	odtBytes({
		body: `${BODY}<table:table table:name="T"><table:table-column table:number-columns-repeated="3"/>${[1, 2, 3]
			.map(
				row =>
					`<table:table-row>${["a", "b", "c"]
						.map(
							column =>
								`<table:table-cell table:style-name="T.${column}${String(row)}"><text:p>${column}${String(row)} cell</text:p></table:table-cell>`
						)
						.join("")}</table:table-row>`
			)
			.join("")}</table:table><text:p text:style-name="Ruled">After</text:p>`,
		automatic: `<style:style style:name="Ruled" style:family="paragraph"><style:paragraph-properties${ruled("tb")}/></style:style>${[
			1, 2, 3
		]
			.flatMap(row =>
				[1, 2, 3].map(
					column =>
						`<style:style style:name="T.${"abc".charAt(column - 1)}${String(row)}" style:family="table-cell"><style:table-cell-properties${ruled(sidesOf(row, column))}/></style:style>`
				)
			)
			.join("")}`,
		stylesAutomatic: LAYOUT,
		masters: master("Standard", "")
	})
const DOUBLED = {
	frame: doubled((row, column) => `${row === 1 ? "t" : ""}${row === 3 ? "b" : ""}${column === 1 ? "l" : ""}${column === 3 ? "r" : ""}`),
	cell: doubled((row, column) => (row === 2 && column === 3 ? "tblr" : "")),
	all: doubled(() => "tblr")
}

// A table of `rows` of cells, each by its text, its style's name and its spans.
const styledTable = (rows: readonly (readonly (readonly [text: string, style: string, spans?: string] | null)[])[]): string =>
	`<table:table table:name="T"><table:table-column table:number-columns-repeated="3"/>${rows
		.map(
			row =>
				`<table:table-row>${row
					.map(cell =>
						cell === null
							? "<table:covered-table-cell/>"
							: `<table:table-cell table:style-name="${cell[1]}"${cell[2] ?? ""}><text:p>${cell[0]} cell</text:p></table:table-cell>`
					)
					.join("")}</table:table-row>`
		)
		.join("")}</table:table>`
const cellStyle = (name: string, attributes: string, children = ""): string =>
	`<style:style style:name="${name}" style:family="table-cell"><style:table-cell-properties ${attributes}>${children}</style:table-cell-properties></style:style>`

// What each paragraph of the stream's text (a cell's by its cell) is styled with: its style's properties, shorthands
// by side, and "image" for a background image's address.
function stylingOf(content: string): Map<string, Map<string, string>> {
	const styles = new Map<string, Map<string, string>>()
	const out = new Map<string, Map<string, string>>()

	for (const [, name = "", inner = ""] of content.matchAll(/<style:style style:name="([^"]*)"[^>]*?(?:\/>|>(.*?)<\/style:style>)/gsu)) {
		const stated = new Map<string, string>()

		for (const [, attribute = "", value = ""] of (
			/<style:(?:table-cell|paragraph)-properties([^>]*)>/u.exec(inner)?.[1] ?? ""
		).matchAll(/([a-z]+:[a-z-]+)="([^"]*)"/gu)) {
			if (/^(?:fo:border|fo:padding|style:border-line-width)$/u.test(attribute))
				for (const side of ["top", "left", "bottom", "right"]) stated.set(`${attribute}-${side}`, value)
			else stated.set(attribute, value)
		}

		const image = /<style:background-image[^>]*xlink:href="([^"]*)"/u.exec(inner)?.[1]

		if (image !== undefined) stated.set("image", image)

		styles.set(name, stated)
	}

	for (const [, start = "", text = ""] of content.matchAll(/<(?:table:table-cell|text:p)([^>]*)>(?:<text:p[^>]*>)?([^<]+)<\/text:p>/gu))
		out.set(text, styles.get(/style-name="([^"]*)"/u.exec(start)?.[1] ?? "") ?? new Map())

	return out
}

// The cells of the stream's text with a background image, a diagonal line or a shadow, by what they show.
function decorated(content: string): string[] {
	const styles = new Set(
		[...content.matchAll(/<style:style style:name="([^"]*)"[^>]*?(?:\/>|>(.*?)<\/style:style>)/gsu)]
			.filter(([, , inner = ""]) => /background-image|diagonal|style:shadow/u.test(inner))
			.map(([, name]) => name)
	)

	return [...content.matchAll(/<table:table-cell([^>]*)>(.*?)<\/table:table-cell>/gsu)]
		.filter(([, start = ""]) => styles.has(/ table:style-name="([^"]*)"/u.exec(start)?.[1]))
		.map(([, , inner = ""]) => inner.replace(/<[^>]*>/gu, "") || "(empty)")
		.sort()
}

// Double lines of one width and colour whose thin and thick lines are on other sides: by row, by side, and of a
// paragraph.
const THIN_THICK = "0.0069in 0.0138in 0.0154in"
const THICK_THIN = "0.0154in 0.0138in 0.0069in"
const lined = (widths: Readonly<Record<string, string>>): string =>
	Object.entries(widths)
		.map(([side, width]) => `fo:border-${side}="2.6pt double #ff0000" style:border-line-width-${side}="${width}"`)
		.join(" ")
const around = (width: string): Record<string, string> => ({ top: width, left: width, bottom: width, right: width })
const MIRRORED = odtBytes({
	body: `${BODY}${styledTable([
		[
			["a1", "Outer"],
			["b1", "Outer"],
			["c1", "Outer"]
		],
		[
			["a2", "Sides"],
			["b2", "Sides"],
			["c2", "Sides"]
		],
		[
			["a3", "Inner"],
			["b3", "Inner"],
			["c3", "Inner"]
		]
	])}<text:p text:style-name="Ruled">Ruled</text:p><text:p text:style-name="Named">Named</text:p>`,
	styles: `<style:style style:name="Named" style:family="paragraph"><style:paragraph-properties ${lined({ top: THICK_THIN, left: THIN_THICK, bottom: THIN_THICK, right: THICK_THIN })}/></style:style>`,
	automatic: `${cellStyle("Outer", lined(around(THIN_THICK)))}${cellStyle("Inner", lined(around(THICK_THIN)))}${cellStyle(
		"Sides",
		lined({ top: THIN_THICK, left: THIN_THICK, bottom: THICK_THIN, right: THICK_THIN })
	)}<style:style style:name="Ruled" style:family="paragraph"><style:paragraph-properties ${lined({ top: THICK_THIN, left: THIN_THICK, bottom: THIN_THICK, right: THICK_THIN })}/></style:style>`,
	stylesAutomatic: LAYOUT,
	masters: master("Standard", "")
})

// Cells with what the editor has no form for: a background image, a diagonal line, a shadow.
const decorating = (rows: Parameters<typeof styledTable>[0]): Uint8Array =>
	odtBytes({
		body: `${BODY}${styledTable(rows)}<text:p>After</text:p>`,
		automatic: DECORATIONS,
		stylesAutomatic: LAYOUT,
		masters: master("Standard", "")
	})
const DECORATIONS = `${cellStyle(
	"Image",
	'fo:background-color="#00ff00" fo:border="0.5pt solid #000000" fo:padding="0.1cm"',
	'<style:background-image xlink:href="Pictures/x.png" xlink:type="simple" xlink:actuate="onLoad"/>'
)}${cellStyle(
	"Picture",
	'fo:border="0.5pt solid #000000" fo:padding="0.1cm"',
	'<style:background-image xlink:href="Pictures/x.png" xlink:type="simple" xlink:actuate="onLoad"/>'
)}${cellStyle(
	"Framed",
	'fo:border="0.5pt solid #000000" fo:padding="0.2cm" style:shadow="#808080 0.1cm 0.1cm"',
	'<style:background-image xlink:href="Pictures/x.png" xlink:type="simple" xlink:actuate="onLoad"/>'
)}${cellStyle("Plain", 'fo:border="0.5pt solid #000000" fo:padding="0.1cm"')}${cellStyle(
	"Diagonal",
	'fo:border="0.5pt solid #000000" fo:padding="0.1cm" style:diagonal-tl-br="0.5pt solid #000000" style:shadow="#808080 0.1cm 0.1cm"'
)}`
const DECORATED = decorating(
	[1, 2, 3].map(row => [
		[`a${String(row)}`, "Image"],
		[`b${String(row)}`, "Plain"],
		[`c${String(row)}`, "Diagonal"]
	])
)

// Cells merged down beside, above and below others, one of them across too.
const SPANNED = {
	three: styledTable([
		[
			["a1", "Cell", ' table:number-rows-spanned="3"'],
			["b1", "Cell"],
			["c1", "Cell"]
		],
		[null, ["b2", "Cell"], ["c2", "Cell"]],
		[null, ["b3", "Cell"], ["c3", "Cell"]],
		[
			["a4", "Cell"],
			["b4", "Cell"],
			["c4", "Cell"]
		]
	]),
	two: styledTable([
		[
			["a1", "Cell"],
			["b1", "Cell"],
			["c1", "Cell"]
		],
		[["a2", "Cell"], ["b2", "Cell", ' table:number-rows-spanned="2" table:number-columns-spanned="2"'], null],
		[["a3", "Cell"], null, null],
		[
			["a4", "Cell"],
			["b4", "Cell"],
			["c4", "Cell"]
		]
	])
}
const COLLAPSING =
	'<style:style style:name="T" style:family="table"><style:table-properties table:border-model="collapsing"/></style:style>'
const SPANNED_CELL = cellStyle("Cell", 'fo:border="0.5pt solid #000000" fo:padding="0.1cm"')

// Documents of more sections, for the commands making and removing breaks.
const SECTIONED = {
	odt: {
		sections: FORMATS.odt.sections,
		columned: FORMATS.odt.columned,
		pages: FORMATS.odt.pages,
		three: paged(
			master("Standard", header("One")) + master("Second", header("Two")) + master("Third", header("Three")),
			`${SECOND}<text:p text:style-name="P2">Third section</text:p><text:p>Third end</text:p>`,
			pageStart("P1", "Second") + pageStart("P2", "Third")
		),
		// Back to the first section's page style, no header on either.
		back: paged(
			master("Standard", "") + master("Second", "").replace("pm1", "pm2"),
			`${SECOND}<text:p text:style-name="P2">Third section</text:p><text:p>Third end</text:p>`,
			pageStart("P1", "Second") + pageStart("P2", "Standard")
		),
		numbered: paged(
			master("Standard", header("One")) + master("Second", header("Two")),
			SECOND,
			pageStart("P1", "Second", '<style:paragraph-properties style:page-number="5"/>')
		),
		titled: paged(
			master("Standard", header("One")) +
				master("First", header("Title")).replace(">", ' style:next-style-name="Standard">') +
				master("Second", header("Two")),
			SECOND,
			pageStart("P0", "First") + pageStart("P1", "Second"),
			BODY.replace("<text:p>", '<text:p text:style-name="P0">')
		),
		empty: paged(
			master("Standard", header("One")) + master("Second", header("Two")),
			'<text:p text:style-name="P1"/><text:p>Second end</text:p>',
			pageStart("P1", "Second"),
			"<text:p>One</text:p><text:p/>"
		),
		table: paged(
			master("Standard", header("One")) + master("Second", header("Two")),
			'<table:table table:name="T" table:style-name="T"><table:table-column/><table:table-row><table:table-cell><text:p>Cell</text:p></table:table-cell></table:table-row></table:table><text:p>Second end</text:p>',
			'<style:style style:name="T" style:family="table" style:master-page-name="Second"/>'
		),
		// A common style names the page style, at the section's start and in it.
		styled: odtBytes({
			body: `${BODY}<text:h text:style-name="Heading_20_1" text:outline-level="1">Second section</text:h><text:p>Second end</text:p>`,
			styles: '<style:style style:name="Heading_20_1" style:display-name="Heading 1" style:family="paragraph" style:default-outline-level="1" style:master-page-name="Second"/>',
			stylesAutomatic: LAYOUT,
			masters: master("Standard", header("One")) + master("Second", header("Two"))
		}),
		// It restarts the page numbers too, before a section that does not.
		counted: odtBytes({
			body: `${BODY}<text:h text:style-name="Heading_20_1" text:outline-level="1">Second section</text:h><text:p>Second end</text:p><text:p text:style-name="P1">Third section</text:p><text:p>Third end</text:p>`,
			styles: '<style:style style:name="Heading_20_1" style:display-name="Heading 1" style:family="paragraph" style:default-outline-level="1" style:master-page-name="Second"><style:paragraph-properties style:page-number="1"/></style:style>',
			automatic: pageStart("P1", "Standard"),
			stylesAutomatic: LAYOUT,
			masters: master("Standard", header("One")) + master("Second", header("Two"))
		})
	},
	rtf: {
		sections: FORMATS.rtf.sections,
		linked: FORMATS.rtf.linked,
		three: rtf(
			"{\\header Head\\par}",
			`\\sect\\sectd{\\header Second head\\par}${SECOND_RTF}\\sect\\sectd\\lndscpsxn{\\header Third head\\par} Third section\\par`
		),
		continuous: rtf("{\\header Head\\par}", `\\sect\\sectd\\sbknone\\cols2${SECOND_RTF}`),
		titled: rtf(
			"\\titlepg{\\headerf Title\\par}{\\header Head\\par}",
			`\\sect\\sectd\\titlepg{\\headerf Second title\\par}{\\header Second head\\par}${SECOND_RTF}`
		),
		landscape: rtf("\\landscape{\\header Head\\par}", `\\sect\\sectd${SECOND_RTF}\\sect\\sectd\\lndscpsxn Third section\\par`)
	}
} as const

type Format = keyof typeof FORMATS

const open = (format: Format, bytes: Uint8Array): Promise<Editing> => (format === "odt" ? editOdt(bytes) : editRtf(bytes))
const save = (format: Format, editing: Editing): Promise<unknown> =>
	format === "odt" ? saveOdt(editing as OdtEditing) : saveRtf(editing as RtfEditing)
// Only what an app can send runs.
const parsed = (command: Command): DocxEditorCommand => {
	const out = parseDocxEditorCommand(command)

	if (out === undefined) throw new Error(`no command: ${JSON.stringify(command)}`)

	return out
}
const execute = async (editing: Editing, command: Command): Promise<boolean> => (await editing.editor.execute(parsed(command))) === true

function find(editing: Editing, matches: (node: Node) => boolean): number {
	let at = -1

	editing.session.state.doc.descendants((node, pos) => {
		if (at < 0 && matches(node)) at = pos

		return at < 0
	})

	if (at < 0) throw new Error("not in the document")

	return at
}

function caret(editing: Editing, pos: number): void {
	const { session } = editing

	session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, pos)))
}

// The paragraphs a section ends with.
function breaksOf(editing: Editing): number {
	let count = 0

	editing.session.state.doc.descendants(node => {
		if (node.type.name === "paragraph" && node.attrs["sectPr"] !== NO_SOURCE) count++

		return !node.isInline
	})

	return count
}

const kindOf = (editing: Editing): string => editing.editor.session.story.story.kind

const BOX = { style: "single", size: 8, color: "FF0000", space: 24 }
const LINES = { countBy: 1, start: 1, restart: "newPage" }

const MARK = { kind: "bookmark", name: "Mark" }

// In place of the examples' own arguments: the documents have no theme, whose colours no app offers then.
const ARGUMENTS: Readonly<Partial<Record<DocxEditorCommand["type"], object>>> = {
	"color.text": { color: { kind: "rgb", value: "00B050" } }
}

// Every command that writes, with an example of each, and what they make with other arguments. Not a comparison: the
// tracked changes it makes are whatever the other document's text gives (odtWriterTracked, rtfWriterRoundTrip).
const WRITES: readonly Command[] = [
	...DOCX_EDITOR_COMMANDS.filter(info => info.write && info.type !== "review.compare").map(({ type }) => ({
		type,
		...EXAMPLES[type],
		...ARGUMENTS[type]
	})),
	...FIELD_CATALOGUE.map(({ example }) => ({ type: "insert.field" as const, instruction: example })),
	...DOCX_CONTROL_KINDS.map(kind => ({ type: "control.insert" as const, kind })),
	{ type: "insert.date", format: "d MMMM yyyy", field: false },
	...(["text", "number", "page", "position"] as const).flatMap(show =>
		[true, false].map(hyperlink => ({ type: "crossref.insert" as const, target: MARK, show, hyperlink, position: false }))
	),
	{ type: "crossref.insert", target: MARK, show: "page", hyperlink: true, position: true },
	{ type: "equation.insert", latex: "x^2", display: false }
]
// The document-wide commands whose result turns on the document's sections.
const COMMANDS: readonly Command[] = [
	{ type: "header.edit" },
	{ type: "footer.edit" },
	{ type: "header.remove" },
	{ type: "footer.remove" },
	{ type: "header.differentFirst" },
	{ type: "header.differentOddEven" },
	{ type: "insert.sectionBreak", kind: "nextPage" },
	{ type: "insert.sectionBreak", kind: "continuous" },
	{ type: "insert.sectionBreak", kind: "evenPage" },
	{ type: "insert.sectionBreak", kind: "oddPage" },
	{ type: "page.color", color: "FF0000" },
	{ type: "page.watermark", watermark: { kind: "text", text: "DRAFT" } },
	{ type: "section.deleteBreak" },
	{ type: "page.setup", orientation: "landscape", scope: "section" },
	{ type: "page.setup", orientation: "portrait", scope: "section" },
	{ type: "page.setup", orientation: "portrait", scope: "document" },
	{ type: "page.setup", verticalAlignment: "center", scope: "section" },
	{ type: "page.setup", margins: { top: -720 }, scope: "section" },
	{ type: "page.setup", mirrorMargins: true, scope: "section" },
	{ type: "page.setup", columns: { count: 2 }, scope: "section" },
	{
		type: "page.setup",
		columns: {
			count: 2,
			widths: [
				{ width: 3000, space: 720 },
				{ width: 5000, space: 0 }
			]
		},
		scope: "section"
	},
	{ type: "page.setup", pageBorders: { offsetFrom: "page", top: BOX, left: BOX, bottom: BOX, right: BOX }, scope: "section" },
	{ type: "page.setup", lineNumbers: LINES, scope: "section" },
	{ type: "page.setup", pageNumbers: { start: 4 }, scope: "section" },
	{ type: "page.setup", pageNumbers: { format: "upperRoman" }, scope: "section" },
	// What the dialog sends for "Whole document".
	{
		type: "page.setup",
		size: { width: 11_906, height: 16_838 },
		orientation: "portrait",
		margins: { top: 1000, bottom: 1000, left: 1000, right: 1000 },
		columns: { count: 1 },
		lineNumbers: null,
		scope: "document"
	},
	{ type: "note.options", kind: "footnote", scope: "document", start: 5 },
	{ type: "note.options", kind: "footnote", scope: "document", format: "lowerRoman" },
	{ type: "note.options", kind: "footnote", scope: "document", restart: "eachPage" },
	{ type: "note.options", kind: "footnote", scope: "document", position: "beneathText" }
]
// More of the table commands, with other arguments.
const IN_TABLE: readonly Command[] = [
	...(["lrTb", "tbRl", "btLr"] as const).map(direction => ({ type: "table.cell.textDirection" as const, direction })),
	...(["contents", "window", "fixed"] as const).map(mode => ({ type: "table.autoFit" as const, mode })),
	...DOCX_BORDER_STYLES.flatMap(style => [
		{ type: "table.borders" as const, preset: "all", border: { style, size: 8, color: "FF0000" } },
		{ type: "table.cell.border" as const, edge: "bottom", border: { style, size: 8, color: "auto" } },
		{ type: "paragraph.borders" as const, bottom: { style, size: 8, color: "auto", space: 1 } }
	]),
	{ type: "table.row.height", twips: 500, rule: "atLeast" },
	{ type: "table.row.height", twips: 0, rule: "auto" },
	{ type: "table.distributeRows", heights: [400, 600, 500] },
	{ type: "table.column.width", index: 0, twips: 2400 },
	{ type: "table.fromText", separator: "paragraph", columns: 1 },
	{ type: "paragraph.flow", outlineLevel: 2 }
]
// Those that make or take out rows, cells or tables.
const STRUCTURE = [
	"table.delete",
	"table.row.insertAbove",
	"table.row.insertBelow",
	"table.row.delete",
	"table.column.insertLeft",
	"table.column.insertRight",
	"table.toText",
	"table.fromText"
] as const
// Those run in a header, and with the caret on a note.
const IN_HEADER: readonly Command[] = [
	{ type: "header.linkToPrevious" },
	{ type: "header.differentFirst" },
	{ type: "header.differentOddEven" },
	{ type: "insert.pageNumber" }
]
const ON_NOTE: readonly Command[] = [{ type: "note.convert" }, { type: "note.delete" }]

const nameOf = ({ type, ...args }: Command): string => (Object.keys(args).length === 0 ? type : `${type} ${JSON.stringify(args)}`)

// Whether a save the writer refused goes through once the blocks at fault are taken back, as the editor offers.
async function recoverable(format: Format, editing: Editing): Promise<boolean> {
	const writes = (sessions: readonly DocxEditorSession[]): Promise<unknown> => {
		if (format === "rtf") return saveRtf(editing as RtfEditing, sessions)

		const odt = editing as OdtEditing

		return odtEditsOf({ ...odt, editor: { sessions } as OdtEditing["editor"] }).then(edits => writeOdt(odt.source, edits))
	}
	const accepts = (sessions: readonly DocxEditorSession[]): Promise<boolean> =>
		writes(sessions).then(
			() => true,
			() => false
		)

	return (await findUnsavableBlocks(editing.editor.sessions, accepts, { refused: true })) !== null
}

// Runs `command` where `place` puts the caret, beside an edit that saves: the document saves whenever it ran. While
// changes are `tracked`, a block may be refused (ODF records no paragraph formatting a change replaced), not the document.
async function runs(
	format: Format,
	bytes: Uint8Array,
	command: Command,
	place: (editing: Editing) => unknown,
	tracked = false,
	reopened = false
): Promise<boolean> {
	const editing = await open(format, bytes)
	const { session } = editing

	session.dispatch(
		session.state.tr.insertText(
			"Typed ",
			find(editing, node => node.text?.includes("Middle words") === true)
		)
	)
	await place(editing)
	session.context.review.tracking = tracked

	const enabled = editing.editor.snapshot().enabled[command.type]
	const media = command.type === "image.insert" ? { media: editing.opened.context.media.add(PNG) } : {}
	const ran = await execute(editing, { ...command, ...media })

	if (!enabled) expect(ran).toBe(false)
	if (
		ran &&
		!(
			tracked &&
			(await save(format, editing).then(
				() => false,
				() => recoverable(format, editing)
			))
		)
	) {
		const written = (await save(format, editing)) as { readonly bytes: Uint8Array }

		// Opened again, it is to edit as before.
		if (reopened) {
			const back = await open(format, written.bytes)

			expect(back.locked).toBe(editing.locked)
			back.editor.dispose()
		}
	}

	editing.editor.dispose()

	return ran
}

describe("commands in a document saved in another format", () => {
	for (const format of ["odt", "rtf"] as const) {
		it.each([false, true])(
			`either leave the document savable or do not run (${format}, tracked: %s)`,
			{ timeout: 240_000 },
			async tracked => {
				const failures: string[] = []
				const attempt = async (
					bytes: Uint8Array,
					what: string,
					command: Command,
					place: (editing: Editing) => unknown,
					reopened = false
				): Promise<void> => {
					try {
						await runs(format, bytes, command, place, tracked, reopened)
					} catch (error) {
						failures.push(
							`${what}: ${nameOf(command)}: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`
						)
					}
				}

				for (const [what, bytes] of Object.entries(FORMATS[format])) {
					const last = what === "sections" || what === "linked" ? "Second section" : "First paragraph"
					const body = (editing: Editing): void => {
						caret(editing, find(editing, node => node.text?.includes(last) === true) + 2)
					}

					for (const command of what === "linked" ? [] : COMMANDS) await attempt(bytes, what, command, body)

					if (what === "plain")
						for (const command of WRITES) {
							await attempt(bytes, what, command, body)

							if (tracked) continue

							// Nothing of a paragraph added since the last save can be taken back: a refusal there costs the whole save.
							await attempt(bytes, "in a new paragraph", command, editing => {
								const at = find(editing, node => node.text?.includes("Middle words") === true)
								const { session } = editing

								session.dispatch(session.state.tr.split(at + "Typed ".length))
								caret(editing, at + "Typed ".length + 4)
							})
						}
					if (what === "columned" || what === "pages")
						for (const command of COMMANDS)
							await attempt(bytes, `${what}, in the columns`, command, editing => {
								caret(editing, find(editing, node => node.text?.includes("In columns") === true) + 2)
							})

					for (const command of what === "plain" || what === "columned" ? [] : IN_HEADER)
						await attempt(bytes, `${what}, in its header`, command, async editing => {
							body(editing)
							expect(await execute(editing, { type: "header.edit" })).toBe(true)
						})

					if (what === "plain")
						for (const command of ON_NOTE)
							await attempt(bytes, "on a note", command, editing => {
								caret(
									editing,
									find(editing, node => node.type.name === "note_ref")
								)
							})
				}

				for (const command of [...WRITES, ...IN_TABLE])
					await attempt(
						TABLES[format],
						"in a cell",
						command,
						editing => {
							caret(editing, find(editing, node => node.text?.includes("a2 cell") === true) + 1)
						},
						// A reference in a tracked insertion of an ODT opens locked.
						!(tracked && format === "odt" && command.type === "crossref.insert")
					)

				expect(failures).toEqual([])
			}
		)

		it(`make and take out rows, cells and tables untracked alone (${format})`, async () => {
			const types = [...STRUCTURE, ...(format === "odt" ? (["table.column.delete", "table.split"] as const) : [])]

			for (const tracked of [false, true]) {
				const editing = await open(format, TABLES[format])

				editing.session.context.review.tracking = tracked
				caret(editing, find(editing, node => node.text?.includes("a2 cell") === true) + 1)

				const { enabled } = editing.editor.snapshot()

				for (const type of types) expect([type, tracked, enabled[type]]).toEqual([type, tracked, !tracked])

				editing.editor.dispose()
			}
		})
	}

	for (const format of ["odt", "rtf"] as const)
		it(`make and remove section breaks wherever the caret is, or do not run (${format})`, { timeout: 240_000 }, async () => {
			const failures: string[] = []

			for (const [what, bytes] of Object.entries(SECTIONED[format])) {
				const original = await open(format, bytes)
				const { session } = original
				const breaks = breaksOf(original)
				const paragraphs: { readonly pos: number; readonly size: number }[] = []

				session.state.doc.descendants((node, pos) => {
					if (node.type.name === "paragraph") paragraphs.push({ pos, size: node.content.size })

					return !node.isInline
				})

				for (const [index, { pos, size }] of paragraphs.entries())
					for (const tracked of what === "sections" ? [false, true] : [false])
						for (const [command, places] of [
							[{ type: "insert.sectionBreak", kind: "nextPage" }, [0, Math.min(2, size), size]],
							[{ type: "insert.sectionBreak", kind: "continuous" }, format === "rtf" ? [0, size] : []],
							[{ type: "section.deleteBreak" }, [0]],
							[{ type: "table.insert", rows: 1, cols: 1 }, [0, Math.min(2, size), size]],
							[{ type: "page.setup", orientation: "portrait", scope: "section" }, [0]]
						] as const)
							for (const place of new Set(places)) {
								const editing = await open(format, bytes)

								caret(editing, pos + 1 + place)
								editing.session.context.review.tracking = tracked

								const enabled = editing.editor.snapshot().enabled[command.type]
								const ran = await execute(editing, command)

								if (!enabled && ran) failures.push(`${what}: ${nameOf(command)} ran off`)
								// It opens again, every block of it to edit.
								if (ran)
									await save(format, editing)
										.then(async written => {
											const back = await open(format, (written as { readonly bytes: Uint8Array }).bytes)

											if (back.locked > 0) throw new Error(`${String(back.locked)} blocks locked`)
											if (command.type === "table.insert") expect(breaksOf(back)).toBe(breaks)

											back.editor.dispose()
										})
										.catch((error: unknown) => {
											failures.push(
												`${what}${tracked ? ", tracked" : ""}: ${nameOf(command)} in paragraph ${String(index)} at ${String(place)}: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`
											)
										})

								editing.editor.dispose()
							}
			}

			expect(failures).toEqual([])
		})

	// The body's paragraphs, and the caret in the one at `index` (the last where there are fewer).
	const paragraphsOf = (editing: Editing): { readonly pos: number; readonly size: number }[] => {
		const out: { readonly pos: number; readonly size: number }[] = []

		editing.session.state.doc.descendants((node, pos) => {
			if (node.type.name === "paragraph") out.push({ pos, size: node.content.size })

			return !node.isInline
		})

		return out
	}
	const PLACES = ["start", "inside", "end"] as const
	const at =
		(index: number, place: (typeof PLACES)[number]) =>
		(editing: Editing): void => {
			const { pos = 0, size = 0 } =
				paragraphsOf(editing)
					.slice(0, index + 1)
					.at(-1) ?? {}

			caret(editing, pos + 1 + (place === "start" ? 0 : place === "end" ? size : Math.min(2, size)))
		}
	const run =
		(command: Command) =>
		(editing: Editing): Promise<boolean> =>
			execute(editing, command)
	const BREAK = run({ type: "insert.sectionBreak", kind: "nextPage" })
	const CONTINUOUS = run({ type: "insert.sectionBreak", kind: "continuous" })
	const JOIN = run({ type: "section.deleteBreak" })
	const TYPE = (editing: Editing): boolean => editing.session.dispatch(editing.session.state.tr.insertText("typed "))
	const ENTER = (editing: Editing): boolean =>
		editing.session.dispatch(editing.session.state.tr.split(editing.session.state.selection.from))
	const SAVE = "save"

	type Step = ((editing: Editing) => unknown) | typeof SAVE

	// Runs `steps` ("save": and opened again), then saves and opens: why it does not go through or what is locked then.
	const attempts = (format: Format, failures: string[]) => {
		const reopened = async (editing: Editing): Promise<Editing> => {
			const back = await open(format, ((await save(format, editing)) as { readonly bytes: Uint8Array }).bytes)

			editing.editor.dispose()

			if (back.locked > 0) throw new Error(`${String(back.locked)} blocks locked`)

			return back
		}

		return async (what: string, bytes: Uint8Array, steps: readonly Step[]): Promise<void> => {
			let editing = await open(format, bytes)

			try {
				for (const step of steps)
					if (step === SAVE) editing = await reopened(editing)
					else await step(editing)

				editing = await reopened(editing)
			} catch (error) {
				failures.push(`${what}: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`)
			}

			editing.editor.dispose()
		}
	}

	for (const format of ["odt", "rtf"] as const)
		it(`make, remove and set up sections in one save (${format})`, { timeout: 240_000 }, async () => {
			const failures: string[] = []
			const attempt = attempts(format, failures)
			const TURN = run({ type: "page.setup", orientation: "landscape", scope: "document" })

			for (const [what, bytes] of Object.entries(SECTIONED[format])) {
				const count = paragraphsOf(await open(format, bytes)).length

				for (let index = 0; index < count; index++)
					for (const place of PLACES) {
						const here = `${String(index)} (${place})`

						await attempt(`${what}: joined, broken in ${here}`, bytes, [at(0, "start"), JOIN, at(index, place), BREAK])
						await attempt(`${what}: broken in ${here}, joined`, bytes, [at(index, place), BREAK, at(0, "start"), JOIN])
						await attempt(`${what}: broken in ${here}, joined there`, bytes, [at(index, place), BREAK, at(index, place), JOIN])
						await attempt(`${what}: broken in ${here}, joined after`, bytes, [
							at(index, place),
							BREAK,
							at(index + 1, "end"),
							JOIN
						])
					}

				await attempt(`${what}: joined, then turned`, bytes, [at(0, "start"), JOIN, TURN])
			}

			expect(failures).toEqual([])
		})

	it("make two breaks in a section and take out the one after it, wherever they are", { timeout: 240_000 }, async () => {
		const failures: string[] = []
		const attempt = attempts("odt", failures)
		const first = "<text:p>Alpha one</text:p><text:p>Beta two</text:p><text:p>Gamma three</text:p>"
		const second = '<text:p text:style-name="P1">Four</text:p><text:p>Five</text:p>'

		for (const [what, masters] of [
			["other headers", master("Standard", header("One")) + master("Second", header("Two"))],
			["the same header", master("Standard", header("One")) + master("Second", header("One"))],
			["another page", master("Standard", "") + master("Second", "").replace("pm1", "pm2")]
		] as const)
			for (const one of [0, 1, 2].flatMap(k => PLACES.map(place => [k, place] as const)))
				for (const two of [0, 1, 2, 3].flatMap(k => PLACES.map(place => [k, place] as const)))
					await attempt(`${what}: ${one.join()} and ${two.join()}`, paged(masters, second, undefined, first), [
						at(...one),
						BREAK,
						at(...two),
						BREAK,
						// The source's own break, in the paragraph before the second section.
						editing => {
							const four = find(editing, node => node.type.name === "paragraph" && node.textContent === "Four")

							caret(editing, four - 1)
						},
						JOIN
					])

		expect(failures).toEqual([])
	})

	it("type and press Enter where a section or a text:section starts, a break made beside it", { timeout: 240_000 }, async () => {
		const failures: string[] = []
		const attempt = attempts("odt", failures)
		const documents = {
			columned: [SECTIONED.odt.columned, 3],
			numbered: [SECTIONED.odt.numbered, 3],
			// A page break in the second section by its page style's name again.
			named: [
				paged(
					master("Standard", header("One")) + master("Second", header("Two")),
					`${SECOND}<text:p text:style-name="P2">Third page</text:p>`,
					pageStart("P1", "Second", '<style:paragraph-properties style:page-number="5"/>') + pageStart("P2", "Second")
				),
				5
			]
		} as const

		for (const [what, [bytes, start]] of Object.entries(documents)) {
			const count = paragraphsOf(await open("odt", bytes)).length

			for (const place of PLACES) {
				for (const [edit, step] of [
					["typed", TYPE],
					["split", ENTER]
				] as const) {
					await attempt(`${what}: ${edit} at ${place}`, bytes, [at(start, place), step])

					for (let index = 0; index < count; index++)
						await attempt(`${what}: ${edit} at ${place}, broken in ${String(index)}`, bytes, [
							at(start, place),
							step,
							at(index, "inside"),
							BREAK
						])
				}

				await attempt(`${what}: broken at ${place}`, bytes, [at(start, place), BREAK])
			}

			for (let index = 0; index < count; index++)
				await attempt(`${what}: set up at ${String(index)}`, bytes, [
					at(index, "inside"),
					run({ type: "page.setup", margins: { left: 1000 }, scope: "section" })
				])
		}

		expect(failures).toEqual([])
	})

	it("break sections of an RTF saved with a break before", { timeout: 240_000 }, async () => {
		const failures: string[] = []
		const attempt = attempts("rtf", failures)
		const kinds = [
			["next page", BREAK],
			["continuous", CONTINUOUS]
		] as const

		for (const [what, bytes] of Object.entries({ plain: FORMATS.rtf.plain, ...SECTIONED.rtf })) {
			const count = paragraphsOf(await open("rtf", bytes)).length

			for (let one = 0; one < count; one++)
				for (let two = 0; two <= count; two++) {
					// Each pair of paragraphs, the places and kinds in turn.
					const turn = one * 3 + two
					const [first, second] = [PLACES[turn % 3] ?? "inside", PLACES[Math.floor(turn / 3) % 3] ?? "inside"]
					const [kind, other] = [kinds[turn % 2] ?? kinds[0], kinds[Math.floor(turn / 2) % 2] ?? kinds[0]]

					await attempt(
						`${what}: ${kind[0]} in ${String(one)} (${first}), saved, ${other[0]} in ${String(two)} (${second})`,
						bytes,
						[at(one, first), kind[1], SAVE, at(two, second), other[1]]
					)
				}
		}

		expect(failures).toEqual([])
	})

	it("break a section beside one whose last paragraph changed", async () => {
		const bytes = SECTIONED.odt.back
		const at = (editing: Editing, text: string, offset = 2): void => {
			caret(editing, find(editing, node => node.text?.includes(text) === true) + offset)
		}

		for (const edit of [
			(editing: Editing) => editing.session.dispatch(editing.session.state.tr.insertText("typed ")),
			(editing: Editing) => {
				const { doc, selection } = editing.session.state

				editing.session.dispatch(
					editing.session.state.tr.setSelection(TextSelection.create(doc, selection.$from.start(), selection.$from.end()))
				)

				return execute(editing, { type: "format.bold" })
			},
			(editing: Editing) => execute(editing, { type: "page.setup", margins: { left: 1000 }, scope: "section" })
		])
			for (const offset of [0, 2, "Second section".length]) {
				const editing = await editOdt(bytes)

				at(editing, "Last")
				expect(await edit(editing)).toBe(true)
				at(editing, "Second section", offset)
				expect(await execute(editing, { type: "insert.sectionBreak", kind: "nextPage" })).toBe(true)
				expect((await editOdt((await saveOdt(editing)).bytes)).locked).toBe(0)
			}
	})

	it("draw lines where the paragraph style states it has no border", async () => {
		const bytes = odtBytes({
			body: "<text:p>One</text:p><text:p>Two</text:p>",
			styles: '<style:style style:name="Standard" style:family="paragraph"><style:paragraph-properties fo:border="none"/></style:style>'
		})

		for (const command of [
			{ type: "insert.horizontalLine" },
			{ type: "paragraph.borders", bottom: { style: "single", size: 6, color: "auto", space: 1 } }
		] as const) {
			const editing = await editOdt(bytes)

			caret(editing, 2)
			expect(await execute(editing, command)).toBe(true)

			const back = await editOdt((await saveOdt(editing)).bytes)
			const ruled: string[] = []

			back.session.state.doc.forEach(node => {
				const borders = node.attrs["borders"] as Readonly<Record<string, { readonly style: string }>> | null

				if (borders !== null)
					ruled.push(
						Object.entries(borders)
							.filter(([, side]) => side.style !== "nil")
							.map(([side]) => side)
							.join()
					)
			})

			expect([command.type, ruled]).toEqual([command.type, ["bottom"]])
		}

		// Beside a style's own, side by side; taken off, a style's is a change.
		const boxed = odtBytes({
			body: "<text:p>One</text:p><text:p>Two</text:p>",
			styles: '<style:style style:name="Standard" style:family="paragraph"><style:paragraph-properties fo:border="1pt solid #000000"/></style:style>'
		})

		for (const command of [
			{ type: "insert.horizontalLine" },
			{ type: "paragraph.borders", bottom: { style: "dashed", size: 6, color: "FF0000", space: 1 } },
			{ type: "paragraph.borders", top: null, bottom: null }
		] as const) {
			const editing = await editOdt(boxed)

			caret(editing, 2)
			expect(await execute(editing, command)).toBe(true)
			expect((await saveOdt(editing)).written).toBeGreaterThan(0)
		}
	})

	it("set borders beside double lines, which stay as the file has them", { timeout: 240_000 }, async () => {
		const line = { style: "single", size: 8, color: "0000FF" }
		const failures: string[] = []
		const attempt = async (what: string, bytes: Uint8Array, text: string, command: Command): Promise<void> => {
			const editing = await editOdt(bytes)

			caret(editing, find(editing, node => node.text?.includes(text) === true) + 1)
			expect(await execute(editing, command)).toBe(true)

			try {
				const written = (await saveOdt(editing)).bytes
				const widths = [...(await zipPartText(written)).matchAll(/ style:border-line-width(?:-[a-z]+)?="([^"]*)"/gu)].map(
					match => match[1]
				)

				expect([...new Set(widths)]).toEqual(["0.0069in 0.0138in 0.0154in"])
				expect((await editOdt(written)).locked).toBe(0)
			} catch (error) {
				failures.push(
					`${what}: ${nameOf(command)} in ${text}: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`
				)
			}
		}

		for (const [what, bytes] of Object.entries(DOUBLED)) {
			for (const text of ["a1 cell", "b2 cell", "c1 cell"])
				for (const preset of ["all", "none", "outside", "left", "right", "top", "bottom"])
					await attempt(what, bytes, text, { type: "table.borders", preset, border: line })

			await attempt(what, bytes, "b2 cell", { type: "table.cell.shading", fill: "FFFF00" })
			await attempt(what, bytes, "After", { type: "paragraph.borders", bottom: { ...line, space: 1 } })
		}

		expect(failures).toEqual([])
	})

	it("leave each double line its own lines, where two of one width and colour differ", { timeout: 240_000 }, async () => {
		const line = { style: "single", size: 8, color: "0000FF" }
		const drawn = "1pt solid #0000ff"
		const was = stylingOf(await zipPartText(MIRRORED))
		const sidesOf = (styling: ReadonlyMap<string, string> | undefined): string[] =>
			["top", "left", "bottom", "right"].map(
				side => `${side}: ${styling?.get(`fo:border-${side}`) ?? ""} ${styling?.get(`style:border-line-width-${side}`) ?? ""}`
			)
		const attempt = async (
			text: string,
			command: Command,
			borders: Readonly<Record<string, readonly string[]>> = {}
		): Promise<void> => {
			const editing = await editOdt(MIRRORED)

			caret(editing, find(editing, node => node.text?.includes(text) === true) + 1)
			expect(await execute(editing, command)).toBe(true)

			const written = (await saveOdt(editing)).bytes
			const now = stylingOf(await zipPartText(written))

			for (const [cell, styling] of was) {
				// (Its lines are its common style's, where the paragraph states none.)
				if (cell === "Named" && now.get(cell)?.has("fo:border-top") !== true) continue

				const expected = new Map(cell === "Named" ? was.get("Ruled") : styling)

				for (const side of borders[cell.slice(0, 2)] ?? borders[cell] ?? []) {
					expected.set(`fo:border-${side}`, drawn)
					expected.delete(`style:border-line-width-${side}`)
				}

				expect([nameOf(command), text, cell, ...sidesOf(now.get(cell))]).toEqual([
					nameOf(command),
					text,
					cell,
					...sidesOf(expected)
				])
			}

			expect((await editOdt(written)).locked).toBe(0)
		}

		for (const text of ["b1 cell", "b2 cell", "b3 cell"]) {
			await attempt(text, { type: "table.cell.shading", fill: "FFFF00" })
			await attempt(text, { type: "table.cell.vAlign", align: "center" })
		}

		await attempt("b2 cell", { type: "table.borders", preset: "left", border: line }, { a2: ["right"], b2: ["left"] })
		await attempt("b2 cell", { type: "table.borders", preset: "top", border: line }, { b2: ["top"] })
		await attempt("b1 cell", { type: "table.borders", preset: "bottom", border: line }, { b1: ["bottom"] })
		// The table written anew whole.
		await attempt("b2 cell", { type: "table.align", align: "center" })
		await attempt("Ruled", { type: "align.center" })
		await attempt("Named", { type: "align.center" })
		await attempt("Ruled", { type: "paragraph.borders", bottom: { ...line, space: 0 } }, { Ruled: ["bottom"] })
		await attempt("Named", { type: "paragraph.borders", bottom: { ...line, space: 0 } }, { Named: ["bottom"] })
	})

	it("keep what a cell has besides, the cells beside an edited one too", { timeout: 240_000 }, async () => {
		const line = { style: "single", size: 8, color: "0000FF" }
		const kept = ["image", "fo:background-color", "style:diagonal-tl-br", "style:shadow"]
		const was = stylingOf(await zipPartText(DECORATED))

		for (const [text, command] of [
			["b2 cell", { type: "table.borders", preset: "all", border: line }],
			["b2 cell", { type: "table.borders", preset: "none", border: line }],
			["b2 cell", { type: "table.cell.border", edge: "left", border: line }],
			["a2 cell", { type: "table.borders", preset: "outside", border: line }],
			["a2 cell", { type: "table.cell.vAlign", align: "center" }],
			["c2 cell", { type: "table.cell.shading", fill: "FFFF00" }],
			["c2 cell", { type: "table.align", align: "center" }],
			["a2 cell", { type: "table.column.insertRight" }]
		] as const) {
			const editing = await editOdt(DECORATED)

			caret(editing, find(editing, node => node.text?.includes(text) === true) + 1)
			expect(await execute(editing, command)).toBe(true)

			const now = stylingOf(await zipPartText((await saveOdt(editing)).bytes))

			for (const [cell, styling] of was) {
				const looks = (of: ReadonlyMap<string, string> | undefined): (string | undefined)[] =>
					kept.map(name =>
						cell === text && command.type === "table.cell.shading" && name.includes("color") ? "" : of?.get(name)
					)

				expect([nameOf(command), cell, ...looks(now.get(cell))]).toEqual([nameOf(command), cell, ...looks(styling)])
			}
		}

		// A new fill shows: the image over it goes.
		const editing = await editOdt(DECORATED)

		caret(editing, find(editing, node => node.text?.includes("a2 cell") === true) + 1)
		expect(await execute(editing, { type: "table.cell.shading", fill: "FFFF00" })).toBe(true)

		const now = stylingOf(await zipPartText((await saveOdt(editing)).bytes))

		expect([now.get("a2 cell")?.get("fo:background-color"), now.get("a2 cell")?.has("image")]).toEqual(["#ffff00", false])
		expect(now.get("a1 cell")?.get("image")).toBe("Pictures/x.png")
	})

	it("leave what a cell has besides on it alone, whatever cells come and go", { timeout: 240_000 }, async () => {
		const failures: string[] = []
		const table = (styleOf: (name: string) => string): Uint8Array =>
			decorating(
				[1, 2, 3, 4].map(row =>
					["a", "b", "c"].map(column => [`${column}${String(row)}`, styleOf(`${column}${String(row)}`)] as const)
				)
			)
		const rowed = (row: string): Uint8Array => table(name => (name.endsWith(row) ? "Framed" : "Plain"))
		const pictures = (...names: readonly string[]): Uint8Array =>
			table(name => (names.some(item => name.includes(item)) ? (name.startsWith("c") ? "Diagonal" : "Picture") : "Plain"))
		const down = ' table:number-rows-spanned="2"'
		const merged = decorating([
			[
				["a1", "Plain"],
				["b1", "Plain"],
				["c1", "Plain"]
			],
			[
				["a2", "Diagonal", down],
				["b2", "Picture"],
				["c2", "Plain"]
			],
			[null, ["b3", "Plain"], ["c3", "Diagonal"]],
			[
				["a4", "Plain"],
				["b4", "Plain"],
				["c4", "Plain"]
			]
		])
		const below: Command = { type: "table.row.insertBelow" }
		const above: Command = { type: "table.row.insertAbove" }
		const right: Command = { type: "table.column.insertRight" }
		const left: Command = { type: "table.column.insertLeft" }
		const row: Command = { type: "table.row.delete" }
		const column: Command = { type: "table.column.delete" }
		const center: Command = { type: "table.align", align: "center" }
		const split = (cols: number): Command => ({ type: "table.cell.split", rows: 1, cols })
		const border: Command = { type: "table.borders", preset: "all", border: { style: "single", size: 8, color: "0000FF" } }

		// (Text: typed at the caret.)
		for (const [bytes, steps, gone = []] of [
			[
				rowed("3"),
				[
					["a3", row],
					["a2", below]
				],
				["a3", "b3", "c3"]
			],
			[
				rowed("3"),
				[
					["a2", below],
					["a3", row]
				],
				["a3", "b3", "c3"]
			],
			[rowed("3"), [["a3", row], ["a2", below], "typed"], ["a3", "b3", "c3"]],
			[rowed("3"), [["a3", row], ["a4", above], "typed", ["a1", center]], ["a3", "b3", "c3"]],
			[
				rowed("2"),
				[
					["a2", row],
					["a1", below],
					["a1", border]
				],
				["a2", "b2", "c2"]
			],
			[
				pictures("c"),
				[
					["c2", column],
					["b2", right]
				],
				["c1", "c2", "c3", "c4"]
			],
			[pictures("c"), [["b2", right], "typed", ["c2", column]], ["c1", "c2", "c3", "c4"]],
			[
				pictures("b"),
				[
					["b2", column],
					["c2", left],
					["a1", border]
				],
				["b1", "b2", "b3", "b4"]
			],
			[pictures("b"), [["a1", split(2)]]],
			[pictures("b"), [["a1", split(3)]]],
			[
				pictures("b"),
				[
					["c2", split(2)],
					["a2", border]
				]
			],
			[pictures("b"), [["a2", { type: "table.split" }]]],
			[
				pictures("b", "c4"),
				[
					["a3", { type: "table.split" }],
					["a4", center]
				]
			],
			[merged, [["b2", row]], ["b2"]],
			[
				merged,
				[
					["b2", row],
					["b1", center]
				],
				["b2"]
			],
			[merged, [["b3", row]], ["c3"]],
			[merged, [["b1", split(2)]]]
		] as readonly (readonly [Uint8Array, readonly ("typed" | readonly [string, Command])[], string[]?])[]) {
			const editing = await editOdt(bytes)
			const what = steps.map(step => (typeof step === "string" ? step : `${nameOf(step[1])} in ${step[0]}`)).join(", ")

			for (const step of steps) {
				if (typeof step === "string") {
					editing.session.dispatch(editing.session.state.tr.insertText(step))

					continue
				}

				caret(editing, find(editing, node => node.text?.includes(`${step[0]} cell`) === true) + 1)
				expect(await execute(editing, step[1]), what).toBe(true)
			}

			try {
				const was = decorated(await zipPartText(bytes)).filter(name => !gone.some(item => name === `${item} cell`))
				const now = decorated(await zipPartText((await saveOdt(editing)).bytes))

				if (now.join() !== was.join()) failures.push(`${what}: ${was.join()} became ${now.join()}`)
			} catch (error) {
				failures.push(`${what}: ${String(error).slice(0, 120)}`)
			}
		}

		expect(failures).toEqual([])
	})

	it("take the double lines of the row a new one is put beside", { timeout: 240_000 }, async () => {
		const ruledRows = (first: string, second: string, third: string): Uint8Array =>
			odtBytes({
				body: `${BODY}${styledTable(
					[first, second, third].map((style, row) =>
						["a", "b", "c"].map(column => [`${column}${String(row + 1)}`, style] as const)
					)
				)}<text:p text:style-name="Ruled">Ruled</text:p>`,
				automatic: `${cellStyle("Outer", lined(around(THIN_THICK)))}${cellStyle("Inner", lined(around(THICK_THIN)))}${cellStyle(
					"Plain",
					'fo:border="0.5pt solid #000000"'
				)}<style:style style:name="Ruled" style:family="paragraph"><style:paragraph-properties ${lined(around(THICK_THIN))}/></style:style>`,
				stylesAutomatic: LAYOUT,
				masters: master("Standard", "")
			})
		const below: Command = { type: "table.row.insertBelow" }
		const row: Command = { type: "table.row.delete" }
		const border: Command = { type: "table.borders", preset: "all", border: { style: "single", size: 8, color: "0000FF" } }
		const plain = ruledRows("Outer", "Plain", "Plain")

		for (const [bytes, steps, width] of [
			[
				plain,
				[
					["b1", below],
					["b2", row]
				],
				THIN_THICK
			],
			[
				plain,
				[
					["a1", border],
					["a1", below]
				],
				THIN_THICK
			],
			[
				plain,
				[
					["b1", below],
					["a2", { type: "table.split" }]
				],
				THIN_THICK
			],
			[
				ruledRows("Outer", "Inner", "Plain"),
				[
					["b3", row],
					["b2", below],
					["b2", border]
				],
				THICK_THIN
			]
		] as const) {
			const editing = await editOdt(bytes)

			for (const [text, command] of steps) {
				caret(editing, find(editing, node => node.text?.includes(`${text} cell`) === true) + 1)
				expect(await execute(editing, command)).toBe(true)
			}

			const written = (await saveOdt(editing)).bytes
			const content = await zipPartText(written)
			const styles = new Map(
				[...content.matchAll(/<style:style style:name="([^"]*)"[^>]*?(?:\/>|>(.*?)<\/style:style>)/gsu)].map(
					([, name, inner]) => [name, inner] as const
				)
			)
			// What the new row's last cell, which holds no text, is drawn with.
			const cells = [...content.matchAll(/<table:table-cell([^>]*)>(.*?)<\/table:table-cell>/gsu)].filter(
				([, , inner = ""]) => inner.replace(/<[^>]*>/gu, "") === ""
			)
			const style = styles.get(/ table:style-name="([^"]*)"/u.exec(cells.at(-1)?.[1] ?? "")?.[1])

			expect(cells).toHaveLength(3)
			expect(new Set([...(style ?? "").matchAll(/ style:border-line-width(?:-[a-z]+)?="([^"]*)"/gu)].map(match => match[1]))).toEqual(
				new Set([width])
			)
			expect((await editOdt(written)).locked).toBe(0)
		}
	})

	it("set borders and shading of cells merged down, and of those beside, above and below them", { timeout: 240_000 }, async () => {
		const line = { style: "single", size: 8, color: "0000FF" }
		const failures: string[] = []
		// The table with a background behind some of its rows.
		const shaded = (table: string, rows: readonly number[]): string => {
			let row = 0

			return table.replaceAll("<table:table-row>", tag =>
				rows.includes(++row) ? '<table:table-row table:style-name="Shaded">' : tag
			)
		}

		for (const [what, table] of Object.entries(SPANNED)) {
			for (const [automatic, rows] of [
				[SPANNED_CELL, []],
				[cellStyle("Cell", 'fo:padding="0cm"'), []],
				[`${COLLAPSING}${SPANNED_CELL}`, []],
				[SPANNED_CELL, [2]],
				[SPANNED_CELL, [1, 3]]
			] as const) {
				const bytes = odtBytes({
					body: `${BODY}${shaded(table.replace(' table:name="T"', ' table:name="T" table:style-name="T"'), rows)}<text:p>After</text:p>`,
					automatic: `${automatic}<style:style style:name="Shaded" style:family="table-row"><style:table-row-properties fo:background-color="#ffeecc"/></style:style>`,
					stylesAutomatic: LAYOUT,
					masters: master("Standard", "")
				})

				for (const [from, to] of [
					...["a1", "b1", "b2", "a3", "b3", "a4", "b4"]
						.filter(name => table.includes(`>${name} `))
						.map(name => [name, name] as const),
					...(what === "three" ? ([["b1", "b3"]] as const) : ([["a2", "a3"]] as const)),
					["a1", what === "three" ? "c3" : "b2"] as const,
					// Across a part of the merge alone.
					...(what === "three" ? ([["b2", "c4"]] as const) : ([["a3", "c4"]] as const))
				])
					for (const command of [
						...["all", "none", "outside", "inside", "left", "right", "top", "bottom"].map(preset => ({
							type: "table.borders" as const,
							preset,
							border: line
						})),
						{ type: "table.cell.shading", fill: "FFFF00" } as const,
						{ type: "table.cell.shading", fill: null } as const,
						{ type: "table.cell.vAlign", align: "center" } as const,
						{ type: "table.cell.vAlign", align: "top" } as const,
						{ type: "table.cell.margins", margins: { top: 100, bottom: 100, left: 200, right: 200 } } as const
					]) {
						const editing = await editOdt(bytes)
						const { session } = editing
						const at = (text: string): number => find(editing, node => node.text?.includes(`${text} cell`) === true)

						session.dispatch(
							session.state.tr.setSelection(
								TextSelection.create(session.state.doc, at(from) + 1, at(to) + (from === to ? 1 : 3))
							)
						)

						if (!(await execute(editing, command))) continue

						try {
							const back = await editOdt((await saveOdt(editing)).bytes)

							expect(back.locked).toBe(0)
						} catch (error) {
							failures.push(
								`${what} ${rows.join()}: ${nameOf(command)} from ${from} to ${to}: ${error instanceof Error ? error.message.slice(0, 80) : String(error)}`
							)
						}
					}
			}
		}

		expect(failures).toEqual([])
	})

	it("merge cells of different looks, before and after the merge is given another", { timeout: 240_000 }, async () => {
		const border = { style: "single", size: 8, color: "0000FF" }
		const borders = (preset: string): Command => ({ type: "table.borders", preset, border })
		const fill = (color: string | null): Command => ({ type: "table.cell.shading", fill: color })
		const margins: Command = { type: "table.cell.margins", margins: { top: 100, bottom: 100, left: 200, right: 200 } }
		const center: Command = { type: "table.cell.vAlign", align: "center" }
		const merge: Command = { type: "table.cells.merge" }
		const apart: Command = { type: "table.cell.split", rows: 2, cols: 1 }
		const row: Command = { type: "table.row.delete" }
		const cells = [1, 2, 3].map(line => ["a", "b", "c"].map(column => [`${column}${String(line)}`, "Cell"] as const))
		const table = (automatic: string): Uint8Array =>
			odtBytes({
				body: `${BODY}${automatic === "" ? styledTable(cells).replaceAll(' table:style-name="Cell"', "") : styledTable(cells)}<text:p>After</text:p>`,
				automatic,
				stylesAutomatic: LAYOUT,
				masters: master("Standard", "")
			})
		const failures: string[] = []

		for (const [kind, bytes] of Object.entries({
			bare: table(""),
			ruled: table(cellStyle("Cell", 'fo:border="0.5pt solid #000000" fo:padding="0.097cm"')),
			// Its paragraphs of another style than a covered cell's.
			set: odtBytes({
				body: `${BODY}${styledTable(cells).replaceAll("<text:p>", '<text:p text:style-name="Set">')}<text:p>After</text:p>`,
				automatic: `${cellStyle("Cell", 'fo:border="0.5pt solid #000000"')}<style:style style:name="Set" style:family="paragraph"><style:paragraph-properties fo:margin-left="1cm"/><style:text-properties fo:font-size="9pt"/></style:style>`,
				stylesAutomatic: LAYOUT,
				masters: master("Standard", "")
			})
		})) {
			for (const steps of [
				[["a1", "c2", merge]],
				[["b2", "b2", apart]],
				...["all", "outside", "left", "right"].flatMap(preset =>
					(
						[
							["b2", "b1", "b2"],
							["b2", "a1", "b2"],
							["b2", "a1", "c2"],
							["c2", "b1", "b2"],
							["a2", "b1", "b2"],
							["a1", "a1", "a2"]
						] as const
					).map(
						([at, from, to]) =>
							[
								[at, at, borders(preset)],
								[from, to, merge]
							] as const
					)
				),
				...[margins, fill("FFFF00"), center, { type: "table.cell.textDirection", direction: "tbRl" } as const].flatMap(look => [
					[
						["a1", "a2", merge],
						["a1", "a1", look]
					] as const,
					[
						["a1", "a1", look],
						["a1", "a2", merge]
					] as const,
					[
						["a2", "a2", look],
						["a1", "a2", merge]
					] as const,
					[
						["a2", "a2", look],
						["a1", "b3", merge],
						["a1", "a1", borders("all")]
					] as const
				]),
				[
					["a1", "c3", fill("FFFF00")],
					["a1", "a2", merge],
					["a1", "a1", fill(null)]
				],
				[
					["a1", "a2", merge],
					["a1", "a1", fill("FFFF00")],
					["a1", "a1", { type: "table.row.insertBelow" }],
					["a1", "a1", fill("00FF00")]
				],
				[
					["a1", "a3", merge],
					["b2", "b2", { type: "table.split" }],
					["b2", "b2", { type: "table.column.insertLeft" }]
				]
			] as readonly (readonly (readonly [string, string, Command])[])[]) {
				const editing = await editOdt(bytes)
				const { session } = editing
				const what = `${kind}: ${steps.map(([from, to, command]) => `${nameOf(command)} ${from}:${to}`).join(", ")}`

				for (const [from, to, command] of steps) {
					const at = (text: string): number => find(editing, node => node.text?.includes(`${text} cell`) === true)

					session.dispatch(
						session.state.tr.setSelection(TextSelection.create(session.state.doc, at(from) + 1, at(to) + (from === to ? 1 : 3)))
					)
					expect(await execute(editing, command), what).toBe(true)
				}

				try {
					expect((await editOdt((await saveOdt(editing)).bytes)).locked).toBe(0)
				} catch (error) {
					failures.push(`${what}: ${error instanceof Error ? error.message.slice(0, 80) : String(error)}`)
				}
			}
		}

		expect(failures).toEqual([])

		// The rows a merge leaves again have its look.
		for (const steps of [[apart], [margins, fill("FFFF00"), apart], [row], [fill("FFFF00"), row]]) {
			const editing = await editOdt(table(cellStyle("Cell", 'fo:border="0.5pt solid #000000" fo:padding="0.097cm"')))
			const { session } = editing
			const at = (text: string): number => find(editing, node => node.text?.includes(`${text} cell`) === true)

			session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, at("a1") + 1, at("a2") + 3)))

			for (const command of [merge, ...steps]) {
				expect(await execute(editing, command)).toBe(true)
				caret(editing, at("a1") + 1)
			}

			const content = await zipPartText((await saveOdt(editing)).bytes)
			const styles = [
				...content.matchAll(/<style:style style:name="([^"]*)" style:family="table-cell"[^>]*>(.*?)<\/style:style>/gsu)
			].filter(([, name = ""]) => new RegExp(`<table:table-cell[^>]* table:style-name="${name}"`, "u").test(content))

			for (const [, , properties = ""] of styles) expect(properties).toMatch(/fo:border(?:-top)?="0\.5pt solid #000000"/u)

			expect(styles.some(([, , properties]) => properties?.includes("#ffff00") === true)).toBe(steps.length > 1)
			expect(content.match(/<table:table-cell(?![^>]*table:style-name)/gu)).toBeNull()
		}
	})

	it("draw a cell merged down its side along all the cells beside it, and take it off again", async () => {
		const border = { style: "single", size: 8, color: "0000FF" }
		const bytes = odtBytes({
			body: `${BODY}${SPANNED.three}<text:p>After</text:p>`,
			automatic: SPANNED_CELL,
			stylesAutomatic: LAYOUT,
			masters: master("Standard", "")
		})
		const sides = async (from: string, to: string, times = 1): Promise<(string | undefined)[]> => {
			const editing = await editOdt(bytes)
			const { session } = editing
			const at = (text: string): number => find(editing, node => node.text?.includes(`${text} cell`) === true)

			session.dispatch(
				session.state.tr.setSelection(TextSelection.create(session.state.doc, at(from) + 1, at(to) + (from === to ? 1 : 3)))
			)

			for (let k = 0; k < times; k++) expect(await execute(editing, { type: "table.borders", preset: "left", border })).toBe(true)

			const now = stylingOf(await zipPartText((await saveOdt(editing)).bytes))

			return ["a1 cell", "b1 cell", "b2 cell", "b3 cell"].map((cell, index) =>
				now.get(cell)?.get(index === 0 ? "fo:border-right" : "fo:border-left")
			)
		}
		const [plain, blue] = ["0.5pt solid #000000", "1pt solid #0000ff"]

		// (The merged cell has one line for the whole of its side.)
		expect(await sides("b2", "b2")).toEqual([plain, plain, blue, plain])
		expect(await sides("b1", "b3")).toEqual([blue, blue, blue, blue])
		expect(await sides("b1", "b3", 2)).toEqual(["none", "none", "none", "none"])
	})

	it("give a paragraph a style that names a page style, or take it, where the sections are", async () => {
		const bytes = SECTIONED.odt.styled
		const styles = async (text: string, command: Command): Promise<readonly (string | null)[]> => {
			const editing = await editOdt(bytes)
			const breaks = breaksOf(editing)

			caret(editing, find(editing, node => node.text?.includes(text) === true) + 2)
			expect(await execute(editing, command)).toBe(true)

			const back = await editOdt((await saveOdt(editing)).bytes)
			const out: (string | null)[] = []

			expect([back.locked, breaksOf(back)]).toEqual([0, breaks])
			back.session.state.doc.forEach(node => out.push(node.attrs["styleId"] as string | null))

			return out
		}
		const editing = await editOdt(bytes)
		const heading = editing.session.state.doc.child(3).attrs["styleId"] as string
		const apply = { type: "style.apply", styleId: heading } as const

		expect((await styles("Middle words", apply))[1]).toBe(heading)
		expect((await styles("Second end", apply))[4]).toBe(heading)
		expect((await styles("Second section", { type: "style.set", style: "normal" }))[3]).not.toBe(heading)
	})

	it("give a section's first paragraph a style that restarts the page numbers, or take it, the numbers as they were", async () => {
		const at = (editing: Editing, text: string): void => {
			caret(editing, find(editing, node => node.text?.includes(text) === true) + 2)
		}
		const starts = (editing: Editing, texts: readonly string[]): readonly (number | null)[] =>
			texts.map(text => {
				at(editing, text)

				return currentPageSetup(editing.editor).pageNumbers.start ?? null
			})
		const again = async (editing: OdtEditing): Promise<OdtEditing> => {
			const back = await editOdt((await saveOdt(editing)).bytes)

			expect(back.locked).toBe(0)

			return back
		}
		const texts = ["First", "Second section", "Third section"]
		const editing = await editOdt(SECTIONED.odt.counted)
		const before = starts(editing, texts)
		const styleId = editing.session.state.doc.child(3).attrs["styleId"] as string

		expect(before).toEqual([null, 1, null])
		at(editing, "Third section")
		expect(await execute(editing, { type: "style.apply", styleId })).toBe(true)

		const styled = await again(editing)

		expect(starts(styled, texts)).toEqual(before)
		at(styled, "Second section")
		expect(await execute(styled, { type: "style.set", style: "normal" })).toBe(true)
		expect(starts(await again(styled), texts)).toEqual(before)

		// On a section a break made, saved between or not.
		for (const saved of [false, true]) {
			let broken = await editOdt(SECTIONED.odt.counted)

			at(broken, "Second end")
			expect(await execute(broken, { type: "insert.sectionBreak", kind: "nextPage" })).toBe(true)

			if (saved) broken = await again(broken)

			at(broken, "cond end")
			expect(await execute(broken, { type: "style.apply", styleId })).toBe(true)
			expect([saved, starts(await again(broken), ["Second section", "cond end", "Third section"])]).toEqual([saved, [1, null, null]])
		}
	})

	it("break a page before a paragraph whose page break names the page style in force", async () => {
		for (const text of ["First", "Between"]) {
			const editing = await editOdt(
				paged(master("Standard", header("One")), `<text:p>Between</text:p>${SECOND}`, pageStart("P1", "Standard"))
			)

			caret(editing, find(editing, node => node.text?.includes(text) === true) + 2)
			expect(await execute(editing, { type: "insert.sectionBreak", kind: "nextPage" })).toBe(true)
			await expect(saveOdt(editing)).resolves.toBeDefined()
		}
	})

	it("join two sections as the second one is", async () => {
		const at = (editing: Editing, text: string): void => {
			caret(editing, find(editing, node => node.text?.includes(text) === true) + 2)
		}
		// The page and the header beside `text`.
		const beside = async (editing: Editing, text: string): Promise<readonly [string, string]> => {
			at(editing, text)

			const { orientation } = currentPageSetup(editing.editor)

			expect(await execute(editing, { type: "header.edit" })).toBe(true)

			const shown = editing.editor.session.state.doc.textContent.trim()

			editing.editor.exitStory()

			return [orientation, shown]
		}

		for (const [format, from, now] of [
			["odt", "First", { First: ["portrait", "Two"], "Second end": ["portrait", "Two"], "Third end": ["portrait", "Three"] }],
			["odt", "Second", { First: ["portrait", "One"], "Second end": ["portrait", "Three"], "Third end": ["portrait", "Three"] }],
			[
				"rtf",
				"First",
				{ First: ["portrait", "Second head"], "Second end": ["portrait", "Second head"], Third: ["landscape", "Third head"] }
			],
			[
				"rtf",
				"Second",
				{ First: ["portrait", "Head"], "Second end": ["landscape", "Third head"], Third: ["landscape", "Third head"] }
			]
		] as const) {
			const editing = await open(format, SECTIONED[format].three)

			at(editing, from)
			expect(await execute(editing, { type: "section.deleteBreak" })).toBe(true)

			const { bytes } = (await save(format, editing)) as { readonly bytes: Uint8Array }

			for (const each of [editing, await open(format, bytes)])
				for (const [text, shown] of Object.entries(now))
					expect([format, from, text, await beside(each, text)]).toEqual([format, from, text, shown])
		}

		// A text:section keeps its paragraphs, by no key either; ODF records no tracked change of a section.
		const columned = await editOdt(FORMATS.odt.columned)
		const { session } = columned

		at(columned, "More")

		const end = session.state.selection.$from.after()

		expect(await execute(columned, { type: "section.deleteBreak" })).toBe(false)
		expect(session.dispatch(session.state.tr.join(end))).toBe(false)

		const tracked = await editOdt(FORMATS.odt.sections)

		at(tracked, "First")
		tracked.session.context.review.tracking = true

		const { enabled } = tracked.editor.snapshot()

		for (const type of ["insert.sectionBreak", "section.deleteBreak", "table.insert"] as const)
			expect([type, enabled[type]]).toEqual([type, false])

		// Mirror margins are the document's, no tracked change.
		expect(enabled["page.setup"]).toBe(true)
		expect(await execute(tracked, { type: "page.setup", margins: { left: 1000 }, mirrorMargins: true, scope: "section" })).toBe(false)
		expect(await execute(tracked, { type: "page.setup", mirrorMargins: true, scope: "section" })).toBe(true)

		const back = await editOdt((await saveOdt(tracked)).bytes)

		expect([back.locked, currentPageSetup(back.editor).mirrorMargins]).toEqual([0, true])
	})

	it("turn a landscape RTF document's sections to portrait and back", async () => {
		for (const scope of ["section", "document"] as const) {
			const editing = await editRtf(SECTIONED.rtf.landscape)
			const at = (each: RtfEditing, text: string): string => {
				caret(each, find(each, node => node.text?.includes(text) === true) + 2)

				return currentPageSetup(each.editor).orientation
			}

			expect(at(editing, "First")).toBe("landscape")
			expect(await execute(editing, { type: "page.setup", orientation: "portrait", scope })).toBe(true)

			const back = await editRtf((await saveRtf(editing)).bytes)
			const others = scope === "section" ? "landscape" : "portrait"

			expect(["First", "Second end", "Third"].map(text => at(back, text))).toEqual(["portrait", others, others])
			at(back, "First")
			expect(await execute(back, { type: "page.setup", orientation: "landscape", scope: "document" })).toBe(true)

			const again = await editRtf((await saveRtf(back)).bytes)

			expect(["First", "Second end", "Third"].map(text => at(again, text))).toEqual(["landscape", "landscape", "landscape"])
		}
	})

	it("keep running where the format holds them", { timeout: 60_000 }, async () => {
		const atStart = (editing: Editing): void => {
			caret(editing, 3)
		}
		const kept: readonly (readonly [Format, "plain" | "headed", readonly Command[]])[] = [
			[
				"odt",
				"plain",
				[
					{ type: "header.differentOddEven" },
					{ type: "insert.sectionBreak", kind: "nextPage" },
					{ type: "page.setup", mirrorMargins: true, scope: "section" },
					{ type: "page.setup", columns: { count: 1 }, lineNumbers: null, scope: "document" },
					{ type: "note.insertFootnote" },
					{ type: "insert.horizontalLine" },
					{ type: "field.updateAll" }
				]
			],
			["odt", "headed", [{ type: "header.edit" }, { type: "footer.edit" }]],
			[
				"rtf",
				"plain",
				[
					{ type: "header.differentFirst" },
					{ type: "insert.pageBreak" },
					{ type: "insert.columnBreak" },
					{ type: "insert.pageNumber" },
					{ type: "insert.sectionBreak", kind: "continuous" },
					{ type: "page.setup", verticalAlignment: "center", scope: "section" },
					{ type: "page.setup", pageNumbers: { start: 4 }, scope: "section" },
					{ type: "caption.insert", label: "Figure", position: "below", format: "ARABIC", excludeLabel: false, text: "x" }
				]
			],
			["rtf", "headed", [{ type: "header.edit" }, { type: "footer.edit" }]]
		]

		for (const [format, what, commands] of kept)
			for (const command of commands)
				expect([format, nameOf(command), await runs(format, FORMATS[format][what], command, atStart)]).toEqual([
					format,
					nameOf(command),
					true
				])
	})

	it("offer all of them in a WordprocessingML document", async () => {
		const editing = await editRtf(FORMATS.rtf.plain, { format: "docx" })

		caret(editing, 3)

		const { enabled } = editing.editor.snapshot()

		for (const type of [
			"header.edit",
			"header.differentFirst",
			"header.differentOddEven",
			"toc.insert",
			"toc.insertFigures",
			"index.insert",
			"caption.insert",
			"insert.columnBreak",
			"insert.pageNumber",
			"note.insertFootnote",
			"note.options",
			"page.color",
			"page.watermark"
		] as const)
			expect([type, enabled[type]]).toEqual([type, true])

		expect(protectionAvailable(editing.opened.context)).toBe(true)
		expect(sectionBreaksOf(editing.editor)).toEqual(["nextPage", "continuous", "evenPage", "oddPage"])
		expect(pageSetupSupportOf(editing.editor)).toEqual({
			page: true,
			verticalAlignment: true,
			mirrorMargins: true,
			pageNumbers: true,
			lineNumbers: true,
			unequalColumns: true
		})
	})
})

describe("headers and footers of a document its writer adds none to", () => {
	it("opens only the ones the page shows", async () => {
		const plain = await open("rtf", FORMATS.rtf.plain)

		caret(plain, 3)
		expect(plain.editor.snapshot().enabled["header.edit"]).toBe(false)
		expect(plain.editor.snapshot().enabled["footer.edit"]).toBe(false)
		expect(await execute(plain, { type: "header.edit" })).toBe(false)
		expect(kindOf(plain)).toBe("body")

		// A header, and no footer.
		const sections = await open("rtf", FORMATS.rtf.sections)

		caret(sections, 3)
		expect(sections.editor.snapshot().enabled["header.edit"]).toBe(true)
		expect(sections.editor.snapshot().enabled["footer.edit"]).toBe(false)
	})

	it("goes back to the body when a different first page leaves none to edit", async () => {
		const editing = await editRtf(FORMATS.rtf.headed)

		caret(editing, 3)
		expect(await execute(editing, { type: "header.edit" })).toBe(true)
		expect(kindOf(editing)).toBe("header")
		expect(await execute(editing, { type: "header.differentFirst" })).toBe(true)
		expect(kindOf(editing)).toBe("body")
		expect(editing.editor.snapshot().enabled["header.edit"]).toBe(false)
		await expect(saveRtf(editing)).resolves.toBeDefined()

		// Taken back, the header is there again.
		expect(await execute(editing, { type: "history.undo" })).toBe(true)
		expect(editing.editor.snapshot().enabled["header.edit"]).toBe(true)
	})
})

describe("headers and footers of an OpenDocument text", () => {
	// A page style after one with a header or footer, where it has none of its own; and a first page without what the
	// pages after it have.
	it.each([
		["neither after both", HEADER + FOOTER, "", { header: false, footer: false }],
		["a header alone after both", HEADER + FOOTER, HEADER, { header: true, footer: false }],
		["a footer alone after both", HEADER + FOOTER, FOOTER, { header: false, footer: true }],
		["a footer alone after a header alone", HEADER, FOOTER, { header: false, footer: true }],
		["a first page without them", "", HEADER, { header: false, footer: false }],
		[
			"even pages with their own",
			HEADER.replace("</style:header>", "$&<style:header-left><text:p>Even</text:p></style:header-left>"),
			"",
			{ header: false, footer: false }
		]
	] as const)("are made where a page style does not have them: %s", async (name, standard, second, shown) => {
		const first = name === "a first page without them"
		const bytes = odtBytes({
			body: first
				? '<text:p text:style-name="P1">Second section</text:p><text:p>End</text:p>'
				: `${BODY}<text:p text:style-name="P1">Second section</text:p>`,
			automatic: pageStart("P1", "Second"),
			stylesAutomatic: LAYOUT,
			masters: first
				? master("Standard", second) + master("Second", standard).replace(">", ' style:next-style-name="Standard">')
				: master("Standard", standard) + master("Second", second)
		})

		for (const kind of ["header", "footer"] as const) {
			const type = `${kind}.edit` as const
			const editing = await editOdt(bytes)
			const { editor } = editing

			caret(editing, find(editing, node => node.text?.includes("Second section") === true) + 2)

			// One the page does not show is not entered by a click at the page's edge, nor removed.
			const page = first ? 0 : editor.pageCount - 1
			const story = editor.storyAt(page, 200, kind === "header" ? 5 : 1115)

			expect([kind, editor.edits.model.stories[story]?.kind]).toEqual([kind, shown[kind] ? kind : undefined])
			expect([kind, editor.snapshot().enabled[`${kind}.remove`]]).toEqual([kind, shown[kind]])

			expect([kind, editor.snapshot().enabled[type]]).toEqual([kind, true])
			expect([kind, await execute(editing, { type })]).toEqual([kind, true])
			expect(kindOf(editing)).toBe(kind)
			expect(editor.state.doc.textContent === "").toBe(!shown[kind])

			editor.dispatch(editor.state.tr.insertText("New ", editor.state.selection.from))
			expect(await zipPartText((await saveOdt(editing)).bytes, "styles.xml")).toMatch(
				new RegExp(`<style:${kind}[^>]*><text:p[^>]*>New`, "u")
			)
		}
	})
})

describe("commands an OpenDocument text holds with some arguments alone", () => {
	it("inserts the date as text, and a reference to a page as a link", async () => {
		const target = { kind: "bookmark", name: "Mark" } as const
		const reference = { type: "crossref.insert", target, show: "page", hyperlink: true, position: false } as const
		const date = { type: "insert.date", format: "d MMMM yyyy" } as const

		for (const format of ["odt", "rtf"] as const)
			for (const [command, held] of [
				[date, format === "rtf"],
				[{ ...date, field: true }, format === "rtf"],
				[{ ...date, field: false }, true],
				[reference, true],
				[{ ...reference, hyperlink: false }, format === "rtf"],
				[{ ...reference, position: true }, format === "rtf"],
				[{ ...reference, show: "text" }, format === "rtf"]
			] as const) {
				const editing = await open(format, FORMATS[format].plain)

				caret(editing, 3)
				expect(editing.editor.snapshot().enabled[command.type]).toBe(true)
				expect([format, command, commandHeldOf(editing.editor, command)]).toEqual([format, command, held])
				expect([format, command, await execute(editing, command)]).toEqual([format, command, held])
			}
	})
})

describe("table borders of an OpenDocument text", () => {
	it("are taken off with any pen, and drawn with the lines it makes", async () => {
		for (const [preset, style, held] of [
			["none", "double", true],
			["none", "wave", true],
			["all", "double", false],
			["all", "wave", false],
			["all", "dotDash", true]
		] as const) {
			const editing = await editOdt(TABLES.odt)
			const command = { type: "table.borders", preset, border: { style, size: 8, color: "FF0000" } } as const

			caret(editing, find(editing, node => node.text?.includes("a2 cell") === true) + 1)
			expect([preset, style, commandHeldOf(editing.editor, command)]).toEqual([preset, style, held])
			expect([preset, style, await execute(editing, command)]).toEqual([preset, style, held])
			await expect(saveOdt(editing)).resolves.toBeDefined()
		}
	})
})

describe("page setup of a document saved in another format", () => {
	it("sets an ODF page up whole, the text:sections on it with it", async () => {
		const at = (editing: Editing, text: string): void => {
			caret(editing, find(editing, node => node.text?.includes(text) === true) + 2)
		}
		// A page's, in each scope and from each section on it, beside one another page has too.
		for (const [bytes, others] of [
			[FORMATS.odt.columned, []],
			[FORMATS.odt.pages, ["Next page"]]
		] as const)
			for (const scope of ["section", "document"] as const)
				for (const from of ["First", "In columns", "After"]) {
					const editing = await editOdt(bytes)

					at(editing, from)
					expect(await execute(editing, { type: "page.setup", orientation: "landscape", margins: { left: 1000 }, scope })).toBe(
						true
					)

					const back = await editOdt((await saveOdt(editing)).bytes)

					for (const text of ["First", "In columns", "After", ...others]) {
						const turned = scope === "document" || !(others as readonly string[]).includes(text)

						for (const each of [editing, back]) {
							at(each, text)

							const { orientation, margins, columns } = currentPageSetup(each.editor)

							expect([from, text, orientation, margins.left === 1000, columns.count]).toEqual([
								from,
								text,
								turned ? "landscape" : "portrait",
								turned,
								text === "In columns" ? 2 : 1
							])
						}
					}
				}
	})

	// The table's section can only be kept: its page is the one set up all the same.
	it("sets an ODF page up around a text:section that ends in a table", async () => {
		const table =
			"<table:table><table:table-column/><table:table-row><table:table-cell><text:p>Cell</text:p></table:table-cell></table:table-row></table:table>"
		const section = `<text:section text:name="S" text:style-name="Sect1"><text:p>In columns</text:p>${table}</text:section>`

		for (const [after, others] of [
			["<text:p>After</text:p><text:p>End</text:p>", ["After"]],
			['<text:p text:style-name="Broken">After</text:p><text:p>End</text:p>', ["After"]],
			["", []]
		] as const)
			for (const scope of ["section", "document"] as const)
				for (const setup of [{ orientation: "landscape" }, { margins: { top: 1440, left: 1080 } }] as const) {
					const editing = await editOdt(
						odtBytes({
							body: `${BODY}${section}${after}`,
							automatic:
								'<style:style style:name="Sect1" style:family="section"><style:section-properties><style:columns fo:column-count="2" fo:column-gap="18pt"/></style:section-properties></style:style><style:style style:name="Broken" style:family="paragraph"><style:paragraph-properties fo:break-before="page"/></style:style>',
							stylesAutomatic: LAYOUT,
							masters: master("Standard", "")
						})
					)

					caret(editing, find(editing, node => node.text?.includes("First") === true) + 2)
					expect(await execute(editing, { type: "page.setup", ...setup, scope })).toBe(true)

					const written = (await saveOdt(editing)).bytes
					const back = await editOdt(written)

					// (The table keeps the width it shows.)
					expect((await zipPartText(written)).replace(/ table:style-name="[^"]*"/u, "")).toContain(section)

					for (const text of ["First", ...others])
						for (const each of [editing, back]) {
							caret(each, find(each, node => node.text?.includes(text) === true) + 2)
							expect([text, currentPageSetup(each.editor)]).toMatchObject([text, setup])
						}
				}
	})

	it("changes the columns of a text:section alone, and leaves the page's while it shares them", async () => {
		const run = async (from: string, count: number, scope: "section" | "document"): Promise<boolean> => {
			const editing = await editOdt(FORMATS.odt.columned)

			caret(editing, find(editing, node => node.text?.includes(from) === true) + 2)

			const ran = await execute(editing, { type: "page.setup", margins: { left: 1000 }, columns: { count }, scope })

			if (ran) await expect(saveOdt(editing)).resolves.toBeDefined()

			return ran
		}

		expect(await run("In columns", 3, "section")).toBe(true)
		expect(await run("First", 1, "document")).toBe(true)
		// ODF reads a section of one column as the page's own text, and the page's columns hold every section on it.
		expect(await run("In columns", 1, "section")).toBe(false)
		expect(await run("First", 2, "section")).toBe(false)
		expect(await run("After", 2, "section")).toBe(false)
		expect(await run("First", 2, "document")).toBe(false)
	})

	it("breaks an ODF page where a page style can start, not inside a text:section", async () => {
		for (const [from, breaks] of [
			["First", true],
			["In columns", false],
			["Next page", true]
		] as const) {
			const editing = await editOdt(FORMATS.odt.pages)

			caret(editing, find(editing, node => node.text?.includes(from) === true) + 2)
			expect([from, editing.editor.snapshot().enabled["insert.sectionBreak"]]).toEqual([from, breaks])
			expect([from, await execute(editing, { type: "insert.sectionBreak", kind: "nextPage" })]).toEqual([from, breaks])
			await expect(saveOdt(editing)).resolves.toBeDefined()
		}
	})

	it("keeps mirror margins, line numbers and page numbers as they are where it refuses to change them", async () => {
		const lined = await editRtf(rtf("\\margmirror\\sectd\\linemod1\\linerestart"))
		const { lineNumbers, mirrorMargins } = currentPageSetup(lined.editor)

		expect(lineNumbers).not.toBeNull()
		expect(mirrorMargins).toBe(true)
		expect(await execute(lined, { type: "page.setup", mirrorMargins: false, scope: "document" })).toBe(false)
		expect(await execute(lined, { type: "page.setup", lineNumbers: { ...lineNumbers, countBy: 5 }, scope: "document" })).toBe(true)
		await expect(saveRtf(lined)).resolves.toBeDefined()
		// Named as they are beside what changes.
		expect(await execute(lined, { type: "page.setup", margins: { top: 1000 }, mirrorMargins: true, scope: "document" })).toBe(true)
		await expect(saveRtf(lined)).resolves.toBeDefined()
		expect(await execute(lined, { type: "page.setup", lineNumbers: null, scope: "document" })).toBe(true)
		await expect(saveRtf(lined)).resolves.toBeDefined()

		const plain = await editOdt(FORMATS.odt.plain)

		expect(await execute(plain, { type: "page.setup", pageNumbers: { start: null, format: "decimal" }, scope: "section" })).toBe(false)
		expect(await execute(plain, { type: "page.setup", margins: { top: 1000 }, pageNumbers: { start: null }, scope: "section" })).toBe(
			true
		)
		await expect(saveOdt(plain)).resolves.toBeDefined()
		expect(sectionBreaksOf(plain.editor)).toEqual(["nextPage"])
	})

	it("rescales unequal columns with an RTF page", async () => {
		const editing = await editRtf(rtf("\\sectd\\cols2\\colno1\\colw3000\\colsr720\\colno2\\colw5000"))

		expect(currentPageSetup(editing.editor).columns.widths).toHaveLength(2)
		expect(await execute(editing, { type: "page.setup", margins: { left: 1000 }, scope: "section" })).toBe(true)
		await expect(saveRtf(editing)).resolves.toBeDefined()
		expect(await execute(editing, { type: "page.setup", verticalAlignment: "center", scope: "section" })).toBe(true)
		await expect(saveRtf(editing)).resolves.toBeDefined()
	})

	it("starts no protection RTF has no form for", async () => {
		const { opened, editor } = await editRtf(FORMATS.rtf.plain)

		expect(protectionAvailable(opened.context)).toBe(false)
		expect(setDocumentProtection(opened.context, editor.sessions, { edit: "readOnly", formatting: false })).toBe(false)
	})
})
