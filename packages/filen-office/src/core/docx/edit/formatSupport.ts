import type { DocxEditorCommand, DocxEditorCommandType } from "./commands"
import { DOCX_PARAGRAPH_BORDER_SIDES, type DocxBorderStyle } from "./commands/formatting"
import { DOCX_SECTION_BREAKS, type DocxSectionBreak } from "./commands/sections"
import type { DocxEditContext } from "./context"
import { isEmptyRegion } from "../../odt/emptyRegion"
import type { StoryPart } from "../model/index"

// What the editor offers in a document the save writes back as an OpenDocument text or RTF (DocxEditContext.format).
// Those writers refuse a save holding what they have no form for rather than drop it, and all of the document's edits
// wait with it: a command whose result one refuses in every document, or in most, is off there (edit/protection.ts
// commandAllowed).

const REFUSED: Readonly<Record<NonNullable<DocxEditContext["format"]>, ReadonlySet<DocxEditorCommandType>>> = {
	odt: new Set<DocxEditorCommandType>([
		"insert.columnBreak",
		"insert.pageNumber",
		"insert.pageCount",
		"insert.field",
		"toc.insert",
		"toc.insertFigures",
		"index.insert",
		"index.mark",
		"bibliography.insert",
		"caption.insert",
		"merge.insertField",
		"control.insert",
		"chart.insert",
		"smartArt.insert",
		"equation.insert",
		"equation.edit",
		"header.remove",
		"footer.remove",
		"header.differentFirst",
		"header.linkToPrevious"
	]),
	rtf: new Set<DocxEditorCommandType>([
		"toc.insert",
		"toc.insertFigures",
		"note.insertFootnote",
		"note.insertEndnote",
		"note.convert",
		"note.convertAll",
		"note.options",
		"control.insert",
		"shape.insert",
		"textBox.insert",
		"chart.insert",
		"smartArt.insert",
		"equation.insert",
		"equation.edit",
		"header.remove",
		"footer.remove",
		"header.differentOddEven",
		"header.linkToPrevious"
	])
}

// What makes or takes out rows, cells or tables: neither format has a form for a tracked row, nor ODF for a tracked
// cell or RTF for the grid before a tracked column.
const REFUSED_TABLES_TRACKED: readonly DocxEditorCommandType[] = [
	"table.insert",
	"table.delete",
	"table.row.insertAbove",
	"table.row.insertBelow",
	"table.row.delete",
	"table.column.insertLeft",
	"table.column.insertRight",
	"table.fromText",
	"table.toText"
]

// Off while changes are tracked; the ODT writer records changes of text besides, not of a section or a paragraph added.
const REFUSED_TRACKED: typeof REFUSED = {
	odt: new Set<DocxEditorCommandType>([
		...REFUSED_TABLES_TRACKED,
		"insert.pageBreak",
		"insert.horizontalLine",
		"note.options",
		"table.column.delete",
		"table.split"
	]),
	rtf: new Set<DocxEditorCommandType>(REFUSED_TABLES_TRACKED)
}

// Whether the document's format holds what command `type` makes.
export function formatHolds({ format, review }: DocxEditContext, type: DocxEditorCommandType): boolean {
	if (format === undefined) return true

	return !REFUSED[format].has(type) && !(review.tracking && REFUSED_TRACKED[format].has(type))
}

// The border styles the ODT writer makes. A double line it keeps as the file has it, and makes none.
const ODT_BORDER_STYLES: ReadonlySet<DocxBorderStyle> = new Set([
	"single",
	"dotted",
	"dashed",
	"dotDash",
	"dotDotDash",
	"threeDEmboss",
	"threeDEngrave",
	"outset",
	"inset"
])

// Whether it holds what `command` makes with its arguments, of a type it holds. The ODT writer takes no DATE field (the
// date as text saves), and of the references a page number alone, as a link (its reader gives every one \h); no text
// going up, no table as wide as its content and no border style but its own.
export function formatHoldsCommand({ format }: DocxEditContext, command: DocxEditorCommand): boolean {
	if (format !== "odt") return true

	switch (command.type) {
		case "insert.date":
			return command.field === false
		case "crossref.insert":
			return command.show === "page" && command.hyperlink && !command.position
		case "table.cell.textDirection":
			return command.direction !== "btLr"
		case "table.autoFit":
			return command.mode !== "contents"
		case "table.borders":
			return command.preset === "none" || command.border === undefined || ODT_BORDER_STYLES.has(command.border.style)
		case "table.cell.border":
			return ODT_BORDER_STYLES.has(command.border.style)
		case "paragraph.borders":
			return DOCX_PARAGRAPH_BORDER_SIDES.every(side => {
				const border = command[side]

				return border === undefined || border === null || ODT_BORDER_STYLES.has(border.style)
			})
		default:
			return true
	}
}

// Whether a save adds header and footer parts: elsewhere only those the file has are edited (stories/headers.ts).
export function addsHeaderParts(context: DocxEditContext): boolean {
	return context.format === undefined
}

// Whether a save keeps what is typed in the header or footer `part` holds: where none is added, not in the empty one
// that stands for one a page style does not have.
export function headerPartHeld(context: DocxEditContext, part: StoryPart | undefined): boolean {
	return addsHeaderParts(context) || (part !== undefined && !isEmptyRegion(part.document))
}

// Whether the page design commands (page colour, page borders, watermark) are kept by the document's format.
export function pageDesignSupported(context: DocxEditContext): boolean {
	return context.format === undefined
}

// The rest of page.setup a format may not keep: what it does not is refused where it would change.
export interface DocxPageSetupSupport {
	// The page itself: its size, orientation, margins and columns, which change the body's sections (sectionChangeHeld).
	readonly page: boolean
	readonly verticalAlignment: boolean
	readonly mirrorMargins: boolean
	readonly pageNumbers: boolean
	readonly lineNumbers: boolean
	readonly unequalColumns: boolean
}

export function pageSetupSupport(context: DocxEditContext, tracking = context.review.tracking): DocxPageSetupSupport {
	const { format } = context

	return {
		page: format !== "odt" || !tracking,
		verticalAlignment: format !== "odt",
		mirrorMargins: format !== "rtf",
		pageNumbers: format !== "odt",
		lineNumbers: format !== "odt",
		unequalColumns: format !== "odt"
	}
}

// Whether the format holds a change of the body's sections made now: ODF records none while changes are tracked.
export function sectionChangeHeld(context: DocxEditContext): boolean {
	return pageSetupSupport(context).page
}

// The section breaks a format holds: an ODF page style starts on the next page.
export function sectionBreaksHeld(context: DocxEditContext): readonly DocxSectionBreak[] {
	return context.format === "odt" ? ODT_SECTION_BREAKS : DOCX_SECTION_BREAKS
}

const ODT_SECTION_BREAKS: readonly DocxSectionBreak[] = ["nextPage"]
