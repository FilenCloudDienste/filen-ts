import { sessionBookmarks, type BookmarkIndex, type DocxBookmark } from "../fields/bookmarks"
import { captionLabels, captionsOf, type DocxCaption } from "../fields/captions"
import { datePicture, rangeText } from "../fields/evaluate"
import {
	DOCX_NOTE_NUMBER_FORMATS,
	DOCX_NOTE_POSITIONS,
	noteNumberFormats,
	notePositions,
	noteRestarts,
	type DocxNoteKind,
	type DocxNoteNumberFormat,
	type DocxNotePosition,
	type DocxNoteRestart
} from "../edit/commands/notes"
import {
	DOCX_BORDER_STYLES,
	MAX_BORDER_SIZE,
	MAX_BORDER_SPACE,
	MIN_BORDER_SIZE,
	paragraphBorderSides,
	type DocxBorderStyle,
	type DocxParagraphBorderSide
} from "../edit/commands/formatting"
import {
	DOCX_PAGE_BORDER_SIDES,
	DOCX_PAGE_NUMBER_FORMATS,
	type DocxColumnWidth,
	type DocxLineNumberRestart,
	type DocxOrientation,
	type DocxPageAlignment,
	type DocxPageBorders,
	type DocxPageNumberFormat,
	type DocxSectionBreak
} from "../edit/commands/sections"
import {
	formatHoldsCommand,
	pageDesignSupported,
	pageSetupSupport,
	sectionBreaksHeld,
	type DocxPageSetupSupport
} from "../edit/formatSupport"
import type { DocxEditorCommand } from "../edit/commands"
import { docxSchema } from "../edit/schema"
import { NoteNumbering } from "../layout/notes"
import { LINE_NUMBER_DISTANCE, bodySectionsOf, caretSection, docSectionChanges, mirrorMargins, sectionProps } from "../stories/sections"
import { resolveSection } from "../styles/index"
import type { BorderProps, PageBorders, SectionProps } from "../props/index"
import { nodeHidden } from "../edit/hidden"
import { RevisionView } from "../model/index"
import { isDeleted } from "../review/track"
import type { PagedEditor } from "./editor"
import { docxOutline } from "./queries"
import { shownNumbers } from "./shownNumbers"

// What an app's dialogs show before they change something: the caret's section's page setup and note numbering
// (what page.setup and note.options would change, edits included), the bookmarks a link can go to, and a date
// as a date field's picture shows it. Read on demand (a dialog opening), never per keystroke.

// The positions the Footnote and Endnote dialog offers per kind: the ones note.options takes in a WordprocessingML
// document (notePositionsOf: in the one an editor holds).
export { DOCX_NOTE_POSITIONS }

// The positions note.options takes for notes of `kind` in `editor`'s document (fewer in one saved back as an
// OpenDocument text): what the Footnote and Endnote dialog offers.
export function notePositionsOf(editor: PagedEditor, kind: DocxNoteKind): readonly DocxNotePosition[] {
	return notePositions(editor.body.session.context, kind)
}

// The number formats note.options takes in `editor`'s document (fewer in one saved back as an OpenDocument text).
export function noteNumberFormatsOf(editor: PagedEditor): readonly DocxNoteNumberFormat[] {
	return noteNumberFormats(editor.body.session.context)
}

// How note.options may restart the numbering of notes of `kind` in `editor`'s document (in one saved back as an
// OpenDocument text endnotes only continuously, footnotes at each section only where the file restarts them so).
export function noteRestartsOf(editor: PagedEditor, kind: DocxNoteKind): readonly DocxNoteRestart[] {
	return noteRestarts(editor.body.session.context, kind)
}

// Whether note.options applies to the caret's section alone in `editor`'s document: not in one saved back as an
// OpenDocument text, which numbers notes document-wide (its "section" scope is the whole document's).
export function noteSectionScopeOf(editor: PagedEditor): boolean {
	return editor.body.session.context.format !== "odt"
}

// The sides paragraph.borders sets in `editor`'s document (no border between paragraphs in one saved back as an
// OpenDocument text): what the Borders menu offers.
export function paragraphBorderSidesOf(editor: PagedEditor): readonly DocxParagraphBorderSide[] {
	return paragraphBorderSides(editor.body.session.context)
}

// Every setting of Word's Page Setup dialog, in twips.
export interface DocxCurrentPageSetup {
	readonly size: { readonly width: number; readonly height: number }
	readonly orientation: DocxOrientation
	readonly margins: {
		readonly top: number
		readonly bottom: number
		readonly left: number
		readonly right: number
		readonly header: number
		readonly footer: number
		readonly gutter: number
	}
	// `widths`: unequal columns, as wide as they say (absent for equal ones).
	readonly columns: {
		readonly count: number
		readonly space: number
		readonly separator: boolean
		readonly widths?: readonly DocxColumnWidth[]
	}
	readonly verticalAlignment: DocxPageAlignment
	// null: none, or none the page setup dialog could show (an art border, a theme colour stays as it is until changed).
	readonly pageBorders: DocxPageBorders | null
	// Mirror margins, document-wide: `margins.left` is the inside margin and `margins.right` the outside one.
	readonly mirrorMargins: boolean
	// `start` null: numbering continues from the previous section; `format` null: one the commands do not offer.
	readonly pageNumbers: { readonly start: number | null; readonly format: DocxPageNumberFormat | null }
	readonly lineNumbers: {
		readonly countBy: number
		readonly start: number
		readonly distance: number
		readonly restart: DocxLineNumberRestart
	} | null
}

const PAGE_NUMBER_FORMATS: ReadonlySet<string> = new Set(DOCX_PAGE_NUMBER_FORMATS)
const BORDER_STYLES: ReadonlySet<string> = new Set(DOCX_BORDER_STYLES)

// A page border side as page.setup takes it: undefined for none, null for one it cannot express.
function pageBorderOf(border: BorderProps | undefined): DocxPageBorders["top"] | null {
	if (border === undefined || border.style === "nil" || border.style === "none") return undefined
	if (!BORDER_STYLES.has(border.style) || border.themeColor !== undefined) return null

	return {
		style: border.style as DocxBorderStyle,
		size: Math.min(MAX_BORDER_SIZE, Math.max(MIN_BORDER_SIZE, Math.round(border.size ?? MIN_BORDER_SIZE))),
		color: border.val === undefined || border.val === "auto" ? "auto" : border.val.toUpperCase(),
		space: Math.min(MAX_BORDER_SPACE, Math.max(0, Math.round(border.space ?? 0)))
	}
}

function pageBordersOf(borders: PageBorders | undefined): DocxPageBorders | null {
	if (borders === undefined) return null

	const out: { -readonly [K in keyof DocxPageBorders]: DocxPageBorders[K] } = {
		offsetFrom: borders.offsetFrom ?? "text",
		display: borders.display ?? "allPages"
	}

	for (const side of DOCX_PAGE_BORDER_SIDES) {
		const border = pageBorderOf(borders[side])

		if (border === null) return null
		if (border !== undefined) out[side] = border
	}

	return DOCX_PAGE_BORDER_SIDES.some(side => out[side] !== undefined) ? out : null
}

// The watermark the pages show, as the Watermark dialog opens with it (null: none).
export { currentWatermark, type DocxCurrentWatermark } from "../stories/watermark"

// Unequal columns scaled to a changed text width, as page.setup scales a section's own.
export { scaledColumnWidths } from "../stories/sections"

// Whether `editor`'s document keeps a page colour, page borders and a watermark (not one saved back as an OpenDocument text
// or RTF).
export function pageDesignSupportedOf(editor: PagedEditor): boolean {
	return pageDesignSupported(editor.body.session.context)
}

// Which of the rest of Page Setup `editor`'s document keeps: page.setup refuses to change the others.
// `tracking`: whether changes are tracked (from a snapshot, where what it says is kept); left out, as they are now.
export function pageSetupSupportOf(editor: PagedEditor, tracking?: boolean): DocxPageSetupSupport {
	return pageSetupSupport(editor.body.session.context, tracking)
}

// Whether `editor`'s document holds what `command` makes with its arguments: execute refuses it where not, though its
// type is enabled (insert.date as a field, a crossref.insert showing another thing than the page).
export function commandHeldOf(editor: PagedEditor, command: DocxEditorCommand): boolean {
	return formatHoldsCommand(editor.body.session.context, command)
}

// The section breaks `editor`'s document holds (insert.sectionBreak refuses any other).
export function sectionBreaksOf(editor: PagedEditor): readonly DocxSectionBreak[] {
	return sectionBreaksHeld(editor.body.session.context)
}

const NOTE_NUMBER_FORMATS: ReadonlySet<string> = new Set(DOCX_NOTE_NUMBER_FORMATS)
export { LINE_NUMBER_DISTANCE }

// The properties of the caret's section as edited (from the markup a save writes).
export function caretSectionProps(editor: PagedEditor): SectionProps {
	const { session, part, states } = bodySectionsOf(editor)
	const state = states[caretSection(editor)] ?? states[states.length - 1]

	return state === undefined ? {} : sectionProps(session.context, part, state)
}

// The page setup of the caret's section, as layout lays it out: what the file leaves out is Word's (Letter, 1"
// margins, 0.5" header and footer, one column).
export function currentPageSetup(editor: PagedEditor): DocxCurrentPageSetup {
	const props = resolveSection(caretSectionProps(editor))
	const margins = props.margins
	const numbering = props.pageNumbering
	const format = numbering.format ?? "decimal"
	const lines = props.lineNumbering
	// Word shows no line numbers for w:countBy 0.
	const countBy = lines === undefined ? 0 : Math.round(lines.countBy ?? 1)
	const own = props.columns.columns
	const widths =
		props.columns.equalWidth || own === undefined || own.length < 2
			? undefined
			: own.map((column, k) => ({
					width: Math.round(column.width ?? 0),
					space: k < own.length - 1 ? Math.round(column.space ?? 0) : 0
				}))

	return {
		size: { width: Math.round(props.pageWidth), height: Math.round(props.pageHeight) },
		orientation: props.orient,
		margins: {
			top: Math.round(margins.top),
			bottom: Math.round(margins.bottom),
			left: Math.round(margins.left),
			right: Math.round(margins.right),
			header: Math.round(margins.header),
			footer: Math.round(margins.footer),
			gutter: Math.round(margins.gutter)
		},
		columns: {
			count: props.columns.count,
			space: Math.round(props.columns.space),
			separator: props.columns.separator,
			...(widths === undefined ? {} : { widths })
		},
		verticalAlignment: props.vAlign,
		pageBorders: pageBordersOf(props.pageBorders),
		mirrorMargins: mirrorMargins(editor.body.session.context, editor.body.session.state.doc),
		pageNumbers: {
			start: numbering.start ?? null,
			format: PAGE_NUMBER_FORMATS.has(format) ? (format as DocxPageNumberFormat) : null
		},
		lineNumbers:
			lines === undefined || countBy <= 0
				? null
				: {
						countBy,
						// Word numbers from w:start + 1 (MS-OI29500 2.1.215).
						start: (lines.start ?? 0) + 1,
						distance: Math.round(lines.distance ?? LINE_NUMBER_DISTANCE),
						restart: lines.restart ?? "newPage"
					}
	}
}

// Every setting of Word's Footnote and Endnote dialog for one kind of note.
export interface DocxCurrentNoteOptions {
	readonly kind: DocxNoteKind
	// Null: one the commands do not offer.
	readonly format: DocxNoteNumberFormat | null
	readonly start: number
	readonly restart: DocxNoteRestart
	readonly position: DocxNotePosition
}

// The numbering of notes of `kind` in the caret's section, as layout numbers them: the section's w:footnotePr
// (w:endnotePr) over the document's settings; where notes go is the document's alone.
export function currentNoteOptions(editor: PagedEditor, kind: DocxNoteKind): DocxCurrentNoteOptions {
	const endnote = kind === "endnote"
	const numbering = new NoteNumbering(editor.edits.model)
	const base = endnote ? numbering.documentEndnotes : numbering.documentFootnotes
	const section = caretSectionProps(editor)[endnote ? "endnotes" : "footnotes"]
	const format = section?.numFormat ?? base.format
	const restart = section?.numRestart ?? base.restart
	const position = docSectionChanges(editor.body.session.state.doc)[endnote ? "endnotePosition" : "footnotePosition"] ?? base.position

	return {
		kind,
		format: NOTE_NUMBER_FORMATS.has(format) ? (format as DocxNoteNumberFormat) : null,
		start: section?.numStart ?? base.start,
		// Endnotes never restart on each page.
		restart: restart === "eachSect" || (restart === "eachPage" && !endnote) ? restart : "continuous",
		// One of the kind's own (a footnote at the document's end is schema-valid but no choice of Word's dialog),
		// else the kind's default.
		position: (notePositionsOf(editor, kind) as readonly string[]).includes(position)
			? (position as DocxNotePosition)
			: endnote
				? "docEnd"
				: "pageBottom"
	}
}

const shownBookmarks = new WeakMap<BookmarkIndex, readonly DocxBookmark[]>()

// The document's bookmarks a link or cross-reference offers: the body's, hidden ones (_Toc, _Ref) left out, the
// first of a name only (Word's names are case-insensitive), in document order. The same array while the body is.
export function docxBookmarks(editor: PagedEditor): readonly DocxBookmark[] {
	const index = sessionBookmarks(editor.body.session)
	let shown = shownBookmarks.get(index)

	if (shown === undefined) {
		shown = Object.freeze([...index.byName.values()].filter(bookmark => !bookmark.hidden))
		shownBookmarks.set(index, shown)
	}

	return shown
}

// A link a press can follow: its relationship target as written (an external link) and its anchor (a bookmark
// of the document, or the target's fragment).
export interface DocxLinkAt {
	readonly target: string | null
	readonly anchor: string | null
}

// The link at `pos` of the story being edited (the character after it, or the one before it at a link's end),
// for Ctrl/Cmd+Click and Open link; undefined outside a link. Read on a press only.
export function docxLinkAt(editor: PagedEditor, pos: number): DocxLinkAt | undefined {
	const doc = editor.session.state.doc

	if (pos < 0 || pos > doc.content.size) return undefined

	const $pos = doc.resolve(pos)
	const link = docxSchema.marks.link

	if (!$pos.parent.isTextblock) return undefined

	const mark = link.isInSet($pos.nodeAfter?.marks ?? []) ?? link.isInSet($pos.nodeBefore?.marks ?? [])

	if (mark === undefined) return undefined

	const target = mark.attrs["target"] as string | null
	const anchor = mark.attrs["anchor"] as string | null

	return target === null && anchor === null ? undefined : { target, anchor }
}

// Where an internal link goes: the start of the body's bookmark named `name` (names are case-insensitive, the
// first of duplicates wins, as in Word); undefined when the document has none of that name.
export function docxBookmarkStart(editor: PagedEditor, name: string): number | undefined {
	return sessionBookmarks(editor.body.session).byName.get(name.toLowerCase())?.from
}

// The date `ms` (epoch milliseconds) under a \@ date-time picture, month and day names in `language`.
export function formatDatePicture(ms: number, picture: string, language?: string): string {
	return datePicture(new Date(ms), picture, language)
}

// ---- cross-references -----------------------------------------------------------------------------------

export interface DocxReferenceParagraph {
	// The paragraph's position in the body's document (crossref.insert's target).
	readonly pos: number
	// Its list number as drawn ("2.1"), "" for none.
	readonly number: string
	readonly text: string
}

export interface DocxReferenceNote {
	// The note reference's position in the body's document.
	readonly pos: number
	readonly kind: DocxNoteKind
	// Its mark as shown ("2", "ii", "*"); for one numbered with no text, its place among the notes of its kind, from 1.
	readonly label: string
}

// What Insert Cross-reference offers: the body's headings, numbered paragraphs (headings left out), captions by
// label, the note references the view shows (hidden and deleted ones left out), and the bookmarks of docxBookmarks.
export interface DocxReferenceTargets {
	readonly headings: readonly DocxReferenceParagraph[]
	readonly numbered: readonly DocxReferenceParagraph[]
	readonly captions: readonly DocxCaption[]
	readonly labels: readonly string[]
	readonly notes: readonly DocxReferenceNote[]
	readonly bookmarks: readonly DocxBookmark[]
}

const nodes = docxSchema.nodes

// Characters of a paragraph a reference list shows.
const MAX_REFERENCE_TEXT = 255

// The labels a caption may take (captionLabels of the body).
export function docxCaptionLabels(editor: PagedEditor): readonly string[] {
	return captionLabels(editor.body.session.state.doc)
}

// Read once as the dialog opens: one walk of the body.
export function docxReferenceTargets(editor: PagedEditor): DocxReferenceTargets {
	const session = editor.body.session
	const doc = session.state.doc
	const shown = shownNumbers(editor)
	const marker = (pos: number): string => shown.marker(pos).replace(/[\s.]+$/u, "")
	const headingAt = new Set(docxOutline(editor).entries.map(entry => entry.pos))
	const headings: DocxReferenceParagraph[] = []
	const numbered: DocxReferenceParagraph[] = []
	const notes: DocxReferenceNote[] = []
	const counts = { footnote: 0, endnote: 0 }
	// Where the last table row or cell a tracked change deletes ends.
	let deletedTo = 0
	const walk = (): void =>
		doc.descendants((node, pos) => {
			if (nodeHidden(node, editor.view)) return false

			if (node.type === nodes.note_ref) {
				const kind = node.attrs["kind"] === "endnote" ? "endnote" : "footnote"
				// One deleted takes a number where the view draws it, but no reference.
				const mark = pos < deletedTo || isDeleted(node) ? undefined : shown.note(pos)

				if (mark !== undefined) {
					counts[kind]++
					notes.push(Object.freeze({ pos, kind, label: mark || String(counts[kind]) }))
				}

				return false
			}

			if (node.type !== nodes.paragraph) {
				if (nodeHidden(node, RevisionView.Final)) deletedTo = Math.max(deletedTo, pos + node.nodeSize)

				return node.type !== nodes.locked_block && !node.isLeaf
			}

			const heading = headingAt.has(pos)

			if (heading || session.formats.listOf(node)?.kind === "numbered") {
				const text = rangeText(doc, pos + 1, pos + node.nodeSize - 1)
					.replace(/\s+/g, " ")
					.trim()
					.slice(0, MAX_REFERENCE_TEXT)

				if (text !== "") (heading ? headings : numbered).push(Object.freeze({ pos, number: marker(pos), text }))
			}

			// Note references inside the paragraph.
			return true
		})

	// The markers of every heading and numbered paragraph, the notes' marks: the pages a run at a time, none kept laid out.
	editor.body.geometry.read(walk)

	return {
		headings,
		numbered,
		captions: captionsOf(doc),
		labels: captionLabels(doc),
		notes,
		bookmarks: docxBookmarks(editor)
	}
}
