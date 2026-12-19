import { LINE_INTS, LineInt } from "../../text/index"
import { layoutCompat, pageGeometry, type LayoutCompat, type PageGeometry } from "../layout/geometry"
import { SOURCE_MARK_FLOATS, SourceMark } from "../layout/index"
import type { DocxSettings } from "../model/settings"
import type { ResolvedSectionProps, SectionProps } from "../props/types"
import { bodySectionsOf, caretSection, mirrorMargins, sectionProps, type SectionEdit } from "../stories/sections"
import { resolveSection } from "../styles/index"
import type { PagedEditor } from "./editor"

// What a ruler shows of the caret's page, in px of the page (1/15 twip, the layout's unit) from its top-left
// corner: the text area between the margins, the section's columns, and the area the caret's paragraph is laid
// out in (its column, table cell or text box), which its indents and tab stops are measured from.

// A margin boundary of the page: `at` its x (y for top and bottom), the page.setup margin a drag there sets, and
// what lies between the margin and `at` (a gutter), in px. `negative`: a top or bottom margin the file gives as
// negative (the text starts there whatever the header or footer holds), kept so by a drag.
export interface DocxRulerEdge {
	readonly at: number
	readonly margin: "top" | "bottom" | "left" | "right"
	readonly extra: number
	readonly negative: boolean
}

export interface DocxRulerArea {
	readonly left: number
	readonly right: number
}

export interface DocxRulerGeometry {
	readonly page: number
	readonly width: number
	readonly height: number
	readonly left: DocxRulerEdge
	readonly right: DocxRulerEdge
	readonly top: DocxRulerEdge
	readonly bottom: DocxRulerEdge
	readonly columns: readonly DocxRulerArea[]
	// Undefined where the caret is on no laid-out line, or on one turned sideways.
	readonly area: DocxRulerArea | undefined
}

const twipsPx = (value: number): number => value / 15

// The caret's paragraph's area: where its source recorded it (layouts for editing do), else the column the
// caret stands in.
function caretArea(editor: PagedEditor, columns: readonly DocxRulerArea[]): DocxRulerArea | undefined {
	const caret = editor.caret()

	if (caret === undefined || caret.turn !== undefined) return undefined

	const page = editor.page(caret.page)
	const source = page?.text.lineInts[caret.line * LINE_INTS + LineInt.SOURCE] ?? -1

	if (page !== undefined && page.marked && source >= 0) {
		const at = source * SOURCE_MARK_FLOATS
		const left = page.sourceMarks[at + SourceMark.START]
		const right = page.sourceMarks[at + SourceMark.END]

		if (left !== undefined && right !== undefined && Number.isFinite(left) && Number.isFinite(right) && right > left)
			return { left, right }
	}

	return columns.find(column => caret.x >= column.left - 1 && caret.x <= column.right + 1) ?? columns[0]
}

// A section's resolved properties and page geometry (odd and even pages), kept per section properties: the store
// keeps a source section's, and an edited section's are parsed from its markup once per edit (an edit is kept
// across body steps that leave it), so a keystroke or caret move resolves nothing again.
interface SectionRuler {
	readonly settings: DocxSettings
	readonly mirror: boolean
	readonly section: ResolvedSectionProps
	readonly compat: LayoutCompat
	odd: PageGeometry | undefined
	even: PageGeometry | undefined
}

const EDITED_SECTIONS = new WeakMap<SectionEdit, SectionProps>()
const SECTION_RULERS = new WeakMap<SectionProps, SectionRuler>()
const NO_SECTION: SectionProps = {}

function caretSectionRuler(editor: PagedEditor): SectionRuler {
	const { session, part, states } = bodySectionsOf(editor)
	const state = states[caretSection(editor)] ?? states[states.length - 1]
	const context = session.context
	let props = NO_SECTION

	if (state?.edit === undefined) {
		if (state !== undefined) props = sectionProps(context, part, state)
	} else {
		props = EDITED_SECTIONS.get(state.edit) ?? sectionProps(context, part, state)
		EDITED_SECTIONS.set(state.edit, props)
	}

	const settings = context.model.settings
	const mirror = mirrorMargins(context, session.state.doc)
	const known = SECTION_RULERS.get(props)

	if (known !== undefined && known.settings === settings && known.mirror === mirror) return known

	const section = resolveSection(props)
	const made: SectionRuler = {
		settings,
		mirror,
		section,
		compat: { ...layoutCompat(settings), mirrorMargins: mirror },
		odd: undefined,
		even: undefined
	}

	SECTION_RULERS.set(props, made)

	return made
}

// The ruler of the caret's page; undefined before the caret is drawn on one.
export function docxRulerOf(editor: PagedEditor): DocxRulerGeometry | undefined {
	const caret = editor.caret()
	const page = caret === undefined ? undefined : editor.pageInfo(caret.page)

	if (caret === undefined || page === undefined) return undefined

	const cached = caretSectionRuler(editor)
	const { section, compat } = cached
	const odd = page.number % 2 !== 0
	const geometry = odd ? (cached.odd ??= pageGeometry(section, compat, true)) : (cached.even ??= pageGeometry(section, compat, false))
	const margins = section.margins
	// Mirrored margins swap the inside and outside on even pages.
	const swapped = compat.mirrorMargins && !odd
	const leftKey = swapped ? "right" : "left"
	const rightKey = swapped ? "left" : "right"
	const textRight = geometry.width - geometry.right
	const columns = geometry.columnX.map((x, k) => ({
		left: geometry.left + x,
		right: geometry.left + x + (geometry.columnWidths[k] ?? 0)
	}))

	return {
		page: caret.page,
		width: geometry.width,
		height: geometry.height,
		left: { at: geometry.left, margin: leftKey, extra: geometry.left - twipsPx(margins[leftKey]), negative: false },
		right: { at: textRight, margin: rightKey, extra: geometry.right - twipsPx(margins[rightKey]), negative: false },
		top: { at: geometry.top, margin: "top", extra: geometry.top - twipsPx(Math.abs(margins.top)), negative: margins.top < 0 },
		bottom: { at: geometry.bottom, margin: "bottom", extra: 0, negative: margins.bottom < 0 },
		columns,
		area: caretArea(editor, columns)
	}
}

function sameEdge(a: DocxRulerEdge, b: DocxRulerEdge): boolean {
	return a.at === b.at && a.margin === b.margin && a.extra === b.extra && a.negative === b.negative
}

function sameArea(a: DocxRulerArea | undefined, b: DocxRulerArea | undefined): boolean {
	return a === b || (a !== undefined && b !== undefined && a.left === b.left && a.right === b.right)
}

// Whether two rulers show the same (a caret move within a paragraph changes nothing).
export function sameDocxRuler(a: DocxRulerGeometry | undefined, b: DocxRulerGeometry | undefined): boolean {
	if (a === b) return true
	if (a === undefined || b === undefined) return false

	return (
		a.page === b.page &&
		a.width === b.width &&
		a.height === b.height &&
		sameEdge(a.left, b.left) &&
		sameEdge(a.right, b.right) &&
		sameEdge(a.top, b.top) &&
		sameEdge(a.bottom, b.bottom) &&
		sameArea(a.area, b.area) &&
		a.columns.length === b.columns.length &&
		a.columns.every((column, k) => sameArea(column, b.columns[k]))
	)
}
