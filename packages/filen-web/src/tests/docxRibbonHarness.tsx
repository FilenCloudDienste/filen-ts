import { vi } from "vitest"
import { render } from "@testing-library/react"
import {
	DOCX_EDITOR_COMMANDS,
	NO_REVIEW,
	NO_VALUES,
	type DocxEditorSnapshot,
	type DocxFontChoice,
	type DocxTableContext
} from "@filen/office/core/docx/edit"
import { DocxEditToolbar, type DocxEditToolbarProps } from "@/features/preview/components/docxEditToolbar"
import { themeSwatches } from "@/features/preview/components/docxEditor.logic"
import { createDocxPageStore } from "@/features/preview/components/docxGoTo.logic"
import type { DocxStyleEntry } from "@filen/office/core/docx/paged"
import type { DocxParagraphStyle } from "@filen/office/core/docx/edit"
import "@/lib/i18n"

// The Word editor's ribbon on its own, as its tests render it: a snapshot with every command enabled, the
// document's fonts and theme, and spies for what it runs.

export const FONTS: readonly DocxFontChoice[] = [
	{ family: "+headings", name: "Calibri Light", kind: "theme", role: "headings" },
	{ family: "+body", name: "Calibri", kind: "theme", role: "body" },
	{ family: "Georgia", name: "Georgia", kind: "document" },
	{ family: "Arial", name: "Arial", kind: "common" }
]

const THEME: Record<string, string> = {
	background1: "FFFFFF",
	text1: "000000",
	background2: "E7E6E6",
	text2: "44546A",
	accent1: "4472C4",
	accent2: "ED7D31",
	accent3: "A5A5A5",
	accent4: "FFC000",
	accent5: "5B9BD5",
	accent6: "70AD47"
}

export const TABLE: DocxTableContext = {
	rows: 2,
	columns: 3,
	fromRow: 0,
	toRow: 1,
	fromColumn: 1,
	toColumn: 2,
	mergeable: false,
	splittable: true,
	headerRow: true,
	styleId: "TableGrid",
	depth: 0,
	widths: [2000, 2000, 2000],
	rtl: false,
	align: "center",
	vAlign: null,
	shading: "FF0000",
	textDirection: "lrTb",
	rowHeight: 0,
	rowHeightRule: "auto",
	rowBreaks: true,
	cellMargins: { top: 0, bottom: 0, left: 115, right: 115 },
	ownMargins: null,
	autoFit: "contents",
	styleOptions: { headerRow: true, totalRow: false, bandedRows: true, firstColumn: true, lastColumn: false, bandedColumns: false },
	styles: [
		{ id: "TableGrid", name: "Table Grid" },
		{ id: "GridTable4", name: "Grid Table 4" }
	]
}

export const PICTURE = {
	kind: "picture",
	anchored: false,
	wrap: "inline",
	pos: 5,
	rotation: 0,
	resizable: true,
	rotatable: true,
	placeable: true,
	croppable: true
} as unknown as NonNullable<DocxEditorSnapshot["context"]["drawing"]>

export function ribbonSnapshot(overrides: Partial<DocxEditorSnapshot> = {}): DocxEditorSnapshot {
	const enabled = Object.fromEntries(DOCX_EDITOR_COMMANDS.map(command => [command.type, true])) as DocxEditorSnapshot["enabled"]

	return {
		version: 1,
		readOnly: false,
		readOnlyReasons: [],
		dirty: false,
		canUndo: false,
		canRedo: false,
		selection: { empty: true, from: 1, to: 1, locked: null, paragraphs: 1 },
		formats: { bold: "off", italic: "off", underline: "off", strike: "off" },
		paragraph: { style: "normal", styleName: null, styleId: null, characterStyleId: null, align: "start", list: "none", level: null },
		values: { ...NO_VALUES, font: "Georgia", size: 22, color: "auto", colorRgb: "auto" },
		context: {
			story: { kind: "body", index: 0 },
			table: null,
			drawing: null,
			drawings: null,
			control: null,
			field: null,
			link: null,
			comment: null,
			equation: null
		},
		review: NO_REVIEW,
		enabled,
		...overrides
	}
}

// The snapshot with the selection in `context` (a table, a picture).
export function ribbonSnapshotIn(context: Partial<DocxEditorSnapshot["context"]>): DocxEditorSnapshot {
	const plain = ribbonSnapshot()

	return { ...plain, context: { ...plain.context, ...context } }
}

export function renderRibbon(props: Partial<DocxEditToolbarProps> = {}) {
	const execute = vi.fn()
	const onPainterCancel = vi.fn()
	const requestInput = vi.fn()
	const onFindOpen = vi.fn()
	const onZoom = vi.fn()
	const onReflowChange = vi.fn()
	const onGoTo = vi.fn()
	const pages = createDocxPageStore()
	const clipboard = { cut: vi.fn(), copy: vi.fn(), paste: vi.fn() }

	const result = render(
		<DocxEditToolbar
			snapshot={ribbonSnapshot()}
			readOnly={false}
			apple={false}
			execute={execute}
			clipboard={clipboard}
			viewOnly={[]}
			find={{
				open: false,
				replace: false,
				focus: 0,
				controls: {
					query: "",
					caseSensitive: false,
					count: 0,
					capped: false,
					active: -1,
					search: vi.fn(),
					step: vi.fn(),
					close: vi.fn(),
					replace: { disabled: true, one: vi.fn(), all: vi.fn() }
				}
			}}
			onFindOpen={onFindOpen}
			onFindClosed={vi.fn()}
			markup={null}
			onMarkupChange={vi.fn()}
			zoom={1}
			zoomFit={false}
			onZoom={onZoom}
			pages={pages}
			onGoTo={onGoTo}
			onGoToClosed={vi.fn()}
			reflow={false}
			onReflowChange={onReflowChange}
			surface="pages"
			styleEntries={builtInStyleEntries(["normal", "heading1", "heading2"])}
			fonts={FONTS}
			theme={themeSwatches(name => THEME[name])}
			pageColor=""
			painter="off"
			onPainterCancel={onPainterCancel}
			fieldCodes={false}
			formattingMarks={false}
			inputRequest={null}
			requestInput={requestInput}
			onInputDone={vi.fn()}
			{...props}
		/>
	)

	return { ...result, execute, onPainterCancel, requestInput, onFindOpen, onZoom, onReflowChange, onGoTo, pages, clipboard }
}

// Style list entries for built-in paragraph styles a document does not define (docxStyleList's).
export function builtInStyleEntries(styles: readonly DocxParagraphStyle[]): DocxStyleEntry[] {
	return styles.map(builtIn => ({
		id: null,
		builtIn,
		name: null,
		kind: "paragraph",
		linked: false,
		quick: true,
		isDefault: false,
		custom: false,
		locked: false,
		kept: false,
		preview: { font: "", size: 22, bold: false, italic: false, underline: false, strike: false, color: null }
	}))
}
