import { BytePieces, memorySink, writeZip, type ZipPlanItem } from "../opc/index"
import { encodeUtf8, escapeAttribute, escapeText } from "../xml/index"
import { encodeXstring } from "../xlsx/edit/document"
import { newVml, vmlBlockCount } from "../xlsx/comments/vml"
import { cellRef, formatNumber } from "../xlsx/write/text"
import type { BiffRichString } from "./biff"
import { biffError } from "./formula"
import {
	CellKind,
	DEFAULT_ROW_TWIPS,
	rangeText,
	XLS_PROTECTION_LOCKS,
	type XlsProtection,
	type XlsProtectionLock,
	type XlsSheet
} from "./sheet"
import { colorMarkup, fontProperties, stylesXml, type ColorMarkup } from "./styles"
import type { XlsGlobals } from "./workbook"

// A read BIFF8 workbook written as a SpreadsheetML package: a part per sheet (a chart sheet as an empty worksheet),
// shared strings in the order of the SST (after them, the strings the sheets add that a cell refers to), the styles
// part, defined names, notes as comments with their VML shapes, and hyperlinks.

const DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n'
const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
const PACKAGE_RELS = "http://schemas.openxmlformats.org/package/2006/relationships"
const TYPES = "http://schemas.openxmlformats.org/package/2006/content-types"
const SHEET_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"
const COMMENTS_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.comments+xml"
// Rows of sheet markup encoded into one chunk.
const ROWS_PER_CHUNK = 2048

function preserved(text: string): string {
	return /^\s|\s$|\n/.test(text) ? ' xml:space="preserve"' : ""
}

function textElement(text: string): string {
	return `<t${preserved(text)}>${escapeText(encodeXstring(text))}</t>`
}

export interface XlsWorkbookRead {
	readonly globals: XlsGlobals
	readonly sheets: readonly XlsSheet[]
	readonly extraStrings: readonly (string | BiffRichString)[]
	// The source's theme part (DrawingML), which theme colors and fonts refer to.
	readonly theme?: Uint8Array
}

// The extra strings cells refer to, each with an entry after the workbook's own from its first use on. One that is only
// a formula's text result gets none: its cell holds the text itself.
class UsedExtras {
	readonly strings: (string | BiffRichString)[] = []
	private readonly extras: readonly (string | BiffRichString)[]
	private readonly base: number
	// Each extra string's place in `strings`, 1-based (0: not used).
	private readonly places: Int32Array

	constructor(workbook: XlsWorkbookRead) {
		this.extras = workbook.extraStrings
		this.base = workbook.globals.strings.length
		this.places = new Int32Array(this.extras.length)
	}

	// The written index of the string at `index` among the workbook's and the extra ones; past the end it stays past it.
	indexOf(index: number): number {
		// The workbook's own strings, most cells': a negative index into the array would be a slow property lookup.
		if (index < this.base) return index

		const extra = this.extras[index - this.base]

		if (extra === undefined) return index

		let place = this.places[index - this.base] ?? 0

		if (place === 0) {
			place = this.strings.push(extra)
			this.places[index - this.base] = place
		}

		return this.base + place - 1
	}
}

function sharedStringsXml(globals: XlsGlobals, extraStrings: UsedExtras["strings"], color: ColorMarkup): Uint8Array[] {
	const count = globals.strings.length + extraStrings.length
	const chunks: Uint8Array[] = [encodeUtf8(`${DECLARATION}<sst xmlns="${MAIN}" count="${String(count)}" uniqueCount="${String(count)}">`)]
	let part = ""
	const flush = (): void => {
		if (part.length > 0) chunks.push(encodeUtf8(part))

		part = ""
	}
	const rich = (string: BiffRichString): string => {
		const runs = string.runs ?? []
		let out = ""
		let from = 0
		let font = -1

		for (let k = 0; k <= runs.length; k++) {
			const run = runs[k]
			const to = Math.min(run?.from ?? string.text.length, string.text.length)

			if (to > from) {
				const piece = string.text.slice(from, to)
				const props = font < 0 ? undefined : globals.fonts[globals.fontIndex(font)]

				out += `<r>${props === undefined ? "" : `<rPr>${fontProperties(props, color, "rFont")}</rPr>`}${textElement(piece)}</r>`
			}

			if (run !== undefined) {
				from = Math.max(from, to)
				font = run.font
			}
		}

		return out === "" ? textElement("") : out
	}

	for (const string of globals.strings) {
		part += `<si>${string.runs === null ? textElement(string.text) : rich(string)}</si>`

		if (part.length > 1 << 16) flush()
	}

	for (const string of extraStrings) {
		part += `<si>${typeof string === "string" ? textElement(string) : rich(string)}</si>`

		if (part.length > 1 << 16) flush()
	}

	part += "</sst>"
	flush()

	return chunks
}

function formulaMarkup(sheet: XlsSheet, index: number): string {
	const formula = sheet.formulas.get(index)

	if (formula === undefined) return ""

	switch (formula.kind) {
		case "plain":
			return `<f>${escapeText(encodeXstring(formula.text))}</f>`
		case "sharedMaster":
			return `<f t="shared" ref="${formula.ref}" si="${String(formula.si)}">${escapeText(encodeXstring(formula.text))}</f>`
		case "shared":
			return `<f t="shared" si="${String(formula.si)}"/>`
		case "array":
			return `<f t="array" ref="${formula.ref}">${escapeText(encodeXstring(formula.text))}</f>`
		case "dataTable":
			return (
				`<f t="dataTable" ref="${formula.ref}"${formula.r2 === undefined ? "" : ' dt2D="1"'}${formula.rowInput ? ' dtr="1"' : ""}` +
				` r1="${formula.r1}"${formula.r2 === undefined ? "" : ` r2="${formula.r2}"`}/>`
			)
	}
}

function cellMarkup(workbook: XlsWorkbookRead, extras: UsedExtras, sheet: XlsSheet, index: number): string {
	const cells = sheet.cells
	const row = cells.rows[index] ?? 0
	const col = cells.cols[index] ?? 0
	const xf = cells.xfs[index] ?? 0
	const value = cells.values[index] ?? 0
	const style = xf === 0 ? "" : ` s="${String(xf)}"`
	const formula = formulaMarkup(sheet, index)
	const ref = cellRef(row, col)

	switch (cells.kinds[index] as CellKind) {
		case CellKind.Blank:
			return `<c r="${ref}"${style}/>`
		case CellKind.Number:
			return Number.isFinite(value)
				? `<c r="${ref}"${style}>${formula}<v>${String(value)}</v></c>`
				: `<c r="${ref}"${style}>${formula}</c>`
		case CellKind.String: {
			if (formula === "") return `<c r="${ref}"${style} t="s"><v>${String(extras.indexOf(value))}</v></c>`

			const shared = workbook.globals.strings.length
			const string = value < shared ? workbook.globals.strings[value] : workbook.extraStrings[value - shared]
			const text = string === undefined ? "" : typeof string === "string" ? string : string.text

			return `<c r="${ref}"${style} t="str">${formula}<v>${escapeText(encodeXstring(text))}</v></c>`
		}
		case CellKind.Bool:
			return `<c r="${ref}"${style} t="b">${formula}<v>${value !== 0 ? "1" : "0"}</v></c>`
		case CellKind.Error:
			return `<c r="${ref}"${style} t="e">${formula}<v>${biffError(value)}</v></c>`
	}
}

function rowAttributes(sheet: XlsSheet, row: number): string {
	const props = sheet.rows.get(row)

	if (props === undefined) return ""

	let out = ""

	if (props.xf !== undefined) out += ` s="${String(props.xf)}" customFormat="1"`
	if (props.height !== undefined) out += ` ht="${String(props.height / 20)}"${props.custom ? ' customHeight="1"' : ""}`
	if (props.hidden) out += ' hidden="1"'
	if (props.level > 0) out += ` outlineLevel="${String(props.level)}"`
	if (props.collapsed) out += ' collapsed="1"'

	return out
}

function sheetDataChunks(workbook: XlsWorkbookRead, extras: UsedExtras, sheet: XlsSheet): Uint8Array[] {
	const chunks: Uint8Array[] = []
	const order = sheet.cells.order()
	const rows = [...sheet.rows.keys()].sort((a, b) => a - b)
	let part = "<sheetData>"
	let rowsInPart = 0
	let nextAttributeRow = 0
	const emptyRow = (row: number): void => {
		const attributes = rowAttributes(sheet, row)

		// Where rows without an element are hidden, one that is not needs its own.
		if (attributes !== "" || sheet.defaultRowHidden) part += `<row r="${String(row + 1)}"${attributes}/>`
	}
	const flushIfFull = (): void => {
		if (++rowsInPart < ROWS_PER_CHUNK) return

		chunks.push(encodeUtf8(part))
		part = ""
		rowsInPart = 0
	}

	for (let at = 0; at < order.length;) {
		const row = sheet.cells.rows[order[at] ?? 0] ?? 0

		while (nextAttributeRow < rows.length && (rows[nextAttributeRow] ?? 0) < row) {
			emptyRow(rows[nextAttributeRow] ?? 0)
			nextAttributeRow++
			flushIfFull()
		}

		if (rows[nextAttributeRow] === row) nextAttributeRow++

		part += `<row r="${String(row + 1)}"${rowAttributes(sheet, row)}>`

		for (; at < order.length && sheet.cells.rows[order[at] ?? 0] === row; at++)
			part += cellMarkup(workbook, extras, sheet, order[at] ?? 0)

		part += "</row>"
		flushIfFull()
	}

	for (; nextAttributeRow < rows.length; nextAttributeRow++) {
		emptyRow(rows[nextAttributeRow] ?? 0)
		flushIfFull()
	}

	part += "</sheetData>"
	chunks.push(encodeUtf8(part))

	return chunks
}

// The locks that differ from their defaults, as sheetProtection attributes.
function protectionLocksMarkup(protection: XlsProtection): string {
	const locks = protection.locks

	if (locks === undefined) return ""

	let markup = ""

	for (const name of Object.keys(XLS_PROTECTION_LOCKS) as XlsProtectionLock[]) {
		if (locks[name] !== XLS_PROTECTION_LOCKS[name]) markup += ` ${name}="${locks[name] ? "1" : "0"}"`
	}

	return markup
}

function viewMarkup(sheet: XlsSheet): string {
	const view = sheet.view
	let attributes = ""

	if (view.selected) attributes += ' tabSelected="1"'
	if (!view.grid) attributes += ' showGridLines="0"'
	if (!view.headers) attributes += ' showRowColHeaders="0"'
	if (!view.zeros) attributes += ' showZeros="0"'
	if (view.formulas) attributes += ' showFormulas="1"'
	if (view.rightToLeft) attributes += ' rightToLeft="1"'
	if (view.zoom !== undefined && view.zoom >= 10 && view.zoom <= 400) attributes += ` zoomScale="${String(view.zoom)}"`
	if (view.topRow > 0 || view.leftCol > 0) attributes += ` topLeftCell="${cellRef(view.topRow, view.leftCol)}"`

	const frozen = view.frozen
	let pane = ""

	if (frozen !== null && (frozen.rows > 0 || frozen.cols > 0)) {
		const active = frozen.rows > 0 && frozen.cols > 0 ? "bottomRight" : frozen.rows > 0 ? "bottomLeft" : "topRight"

		pane =
			`<pane${frozen.cols > 0 ? ` xSplit="${String(frozen.cols)}"` : ""}${frozen.rows > 0 ? ` ySplit="${String(frozen.rows)}"` : ""} ` +
			`topLeftCell="${cellRef(Math.max(frozen.topRow, frozen.rows), Math.max(frozen.leftCol, frozen.cols))}" activePane="${active}" state="frozen"/>`
	} else if (view.split !== null) {
		const { x, y } = view.split
		const active = y > 0 && x > 0 ? "bottomRight" : y > 0 ? "bottomLeft" : "topRight"

		pane =
			`<pane${x > 0 ? ` xSplit="${formatNumber(x)}"` : ""}${y > 0 ? ` ySplit="${formatNumber(y)}"` : ""} ` +
			`topLeftCell="${cellRef(view.split.topRow, view.split.leftCol)}" activePane="${active}" state="split"/>`
	}

	return `<sheetViews><sheetView workbookViewId="0"${attributes}${pane === "" ? "/>" : `>${pane}</sheetView>`}</sheetViews>`
}

function colsMarkup(sheet: XlsSheet): string {
	if (sheet.cols.length === 0) return ""

	const cols = [...sheet.cols].sort((a, b) => a.first - b.first)
	let out = ""
	let next = 0

	for (const col of cols) {
		const first = Math.max(col.first, next)

		if (first > col.last) continue

		out +=
			`<col min="${String(first + 1)}" max="${String(col.last + 1)}" width="${String(col.width / 256)}"` +
			`${col.xf === 0 ? "" : ` style="${String(col.xf)}"`}${col.hidden ? ' hidden="1"' : ""}${col.custom ? ' customWidth="1"' : ""}` +
			`${col.level > 0 ? ` outlineLevel="${String(col.level)}"` : ""}${col.collapsed ? ' collapsed="1"' : ""}/>`
		next = col.last + 1
	}

	return out === "" ? "" : `<cols>${out}</cols>`
}

// The range of the sheet's _FilterDatabase name, without its sheet and dollars.
function autoFilterRef(globals: XlsGlobals, sheetIndex: number): string | undefined {
	const name = globals.names.find(entry => entry.name === "_xlnm._FilterDatabase" && entry.sheet === sheetIndex)
	const formula = name?.formula

	if (formula === undefined) return undefined

	// A union keeps its comma, so it does not match.
	const ref = formula.replace(/^(?:'(?:[^']|'')*'|[^'!]*)!/, "").replaceAll("$", "")

	return /^[A-Z]+\d+(:[A-Z]+\d+)?$/.test(ref) ? ref : undefined
}

interface SheetPart {
	readonly chunks: Uint8Array[]
	readonly rels: string
	readonly comments: Uint8Array | null
	readonly vml: Uint8Array | null
}

function sheetPart(
	workbook: XlsWorkbookRead,
	extras: UsedExtras,
	sheet: XlsSheet,
	index: number,
	block: number,
	color: ColorMarkup
): SheetPart {
	const rels: string[] = []
	const relationship = (type: string, target: string, external: boolean): string => {
		const id = `rId${String(rels.length + 1)}`

		rels.push(
			`<Relationship Id="${id}" Type="${REL}/${type}" Target="${escapeAttribute(target)}"${external ? ' TargetMode="External"' : ""}/>`
		)

		return id
	}
	const outline = !sheet.summaryBelow || !sheet.summaryRight
	const tabColor = sheet.tabColor === undefined ? "" : color(sheet.tabColor, false).replace("<color", "<tabColor")
	const sheetPr =
		outline || sheet.fitToPage || tabColor !== ""
			? "<sheetPr>" +
				tabColor +
				(outline
					? `<outlinePr${sheet.summaryBelow ? "" : ' summaryBelow="0"'}${sheet.summaryRight ? "" : ' summaryRight="0"'}/>`
					: "") +
				(sheet.fitToPage ? '<pageSetUpPr fitToPage="1"/>' : "") +
				"</sheetPr>"
			: ""
	// Spreadsheet apps draw the outline bar to these depths (ECMA-376 §18.3.1.81).
	let rowDepth = 0
	let colDepth = 0

	for (const props of sheet.rows.values()) rowDepth = Math.max(rowDepth, props.level)

	for (const col of sheet.cols) colDepth = Math.max(colDepth, col.level)

	const format =
		`<sheetFormatPr${sheet.baseColWidth === undefined ? "" : ` baseColWidth="${String(sheet.baseColWidth)}"`}` +
		`${sheet.defaultColWidth === undefined ? "" : ` defaultColWidth="${String(sheet.defaultColWidth)}"`}` +
		` defaultRowHeight="${String((sheet.defaultRowHeight ?? DEFAULT_ROW_TWIPS) / 20)}"${sheet.defaultRowHidden ? ' zeroHeight="1"' : ""}` +
		`${rowDepth > 0 ? ` outlineLevelRow="${String(rowDepth)}"` : ""}${colDepth > 0 ? ` outlineLevelCol="${String(colDepth)}"` : ""}/>`
	const head = `${DECLARATION}<worksheet xmlns="${MAIN}" xmlns:r="${REL}">${sheetPr}${viewMarkup(sheet)}${format}${colsMarkup(sheet)}`
	let tail = ""
	const protection = sheet.protection

	if (protection !== null)
		tail +=
			`<sheetProtection${protection.password === 0 ? "" : ` password="${protection.password.toString(16).toUpperCase().padStart(4, "0")}"`}` +
			` sheet="1"${protection.objects ? ' objects="1"' : ""}${protection.scenarios ? ' scenarios="1"' : ""}${protectionLocksMarkup(protection)}/>`

	const filter = sheet.autoFilter ? autoFilterRef(workbook.globals, index) : undefined

	if (filter !== undefined) tail += `<autoFilter ref="${filter}"/>`

	if (sheet.merges.length > 0)
		tail += `<mergeCells count="${String(sheet.merges.length)}">${sheet.merges.map(range => `<mergeCell ref="${rangeText(range, cellRef)}"/>`).join("")}</mergeCells>`

	if (sheet.links.length > 0) {
		// One relationship per target: in a BIFF12 file any number of links may share one of any length.
		const targets = new Map<string, string>()
		const targetId = (target: string): string => {
			let id = targets.get(target)

			if (id === undefined) {
				id = relationship("hyperlink", target, true)
				targets.set(target, id)
			}

			return id
		}
		let links = ""

		for (const link of sheet.links) {
			const id = link.target === undefined ? "" : ` r:id="${targetId(link.target)}"`

			links +=
				`<hyperlink ref="${rangeText(link.range, cellRef)}"${id}` +
				`${link.location === undefined ? "" : ` location="${escapeAttribute(encodeXstring(link.location))}"`}` +
				`${link.display === undefined ? "" : ` display="${escapeAttribute(encodeXstring(link.display))}"`}/>`
		}

		tail += `<hyperlinks>${links}</hyperlinks>`
	}

	if (sheet.centerHorizontally || sheet.centerVertically || sheet.printGrid || sheet.printHeadings)
		tail +=
			`<printOptions${sheet.centerHorizontally ? ' horizontalCentered="1"' : ""}${sheet.centerVertically ? ' verticalCentered="1"' : ""}` +
			`${sheet.printHeadings ? ' headings="1"' : ""}${sheet.printGrid ? ' gridLines="1"' : ""}/>`

	const margins = sheet.margins
	const setup = sheet.setup

	tail +=
		`<pageMargins left="${String(margins.left ?? 0.75)}" right="${String(margins.right ?? 0.75)}" top="${String(margins.top ?? 1)}" ` +
		`bottom="${String(margins.bottom ?? 1)}" header="${String(setup?.headerMargin ?? 0.5)}" footer="${String(setup?.footerMargin ?? 0.5)}"/>`

	if (setup !== null) {
		let attributes = ""

		if (setup.paperSize !== undefined && setup.paperSize > 0) attributes += ` paperSize="${String(setup.paperSize)}"`
		if (setup.scale !== undefined && setup.scale >= 10 && setup.scale <= 400) attributes += ` scale="${String(setup.scale)}"`
		// The attribute is unsigned: a negative number wraps, as Excel writes it.
		if (setup.firstPage !== undefined) attributes += ` firstPageNumber="${String(setup.firstPage >>> 0)}" useFirstPageNumber="1"`
		if (sheet.fitToPage) attributes += ` fitToWidth="${String(setup.fitWidth)}" fitToHeight="${String(setup.fitHeight)}"`
		if (setup.orientation !== undefined) attributes += ` orientation="${setup.orientation}"`
		if (attributes !== "") tail += `<pageSetup${attributes}/>`
	}

	if (sheet.header !== "" || sheet.footer !== "")
		tail +=
			"<headerFooter>" +
			(sheet.header === "" ? "" : `<oddHeader>${escapeText(encodeXstring(sheet.header))}</oddHeader>`) +
			(sheet.footer === "" ? "" : `<oddFooter>${escapeText(encodeXstring(sheet.footer))}</oddFooter>`) +
			"</headerFooter>"

	const breaks = (tag: string, list: readonly number[], max: number): string =>
		list.length === 0
			? ""
			: `<${tag} count="${String(list.length)}" manualBreakCount="${String(list.length)}">` +
				list.map(at => `<brk id="${String(at)}" max="${String(max)}" man="1"/>`).join("") +
				`</${tag}>`

	tail += breaks("rowBreaks", sheet.rowBreaks, 16383) + breaks("colBreaks", sheet.colBreaks, 1048575)

	let comments: Uint8Array | null = null
	let vml: Uint8Array | null = null
	const { lastRow, lastCol } = workbook.globals.dialect
	const notes = sheet.notes.filter(note => note.row <= lastRow && note.col <= lastCol)

	if (notes.length > 0) {
		const authors = new Map<string, number>()

		for (const { author } of notes) if (!authors.has(author)) authors.set(author, authors.size)

		const list = notes
			.map(
				note =>
					`<comment ref="${cellRef(note.row, note.col)}" authorId="${String(authors.get(note.author) ?? 0)}">` +
					`<text><r>${textElement(note.text)}</r></text></comment>`
			)
			.join("")

		comments = encodeUtf8(
			`${DECLARATION}<comments xmlns="${MAIN}"><authors>${[...authors.keys()].map(author => `<author>${escapeText(encodeXstring(author))}</author>`).join("")}</authors>` +
				`<commentList>${list}</commentList></comments>`
		)
		vml = newVml(block, notes)
		relationship("comments", `../comments${String(index + 1)}.xml`, false)
		tail += `<legacyDrawing r:id="${relationship("vmlDrawing", `../drawings/vmlDrawing${String(index + 1)}.vml`, false)}"/>`
	}

	const chunks = [encodeUtf8(head), ...sheetDataChunks(workbook, extras, sheet), encodeUtf8(`${tail}</worksheet>`)]

	return {
		chunks,
		rels: rels.length === 0 ? "" : `${DECLARATION}<Relationships xmlns="${PACKAGE_RELS}">${rels.join("")}</Relationships>`,
		comments,
		vml
	}
}

// The workbook's structure and window lock, with its legacy password hash.
function workbookProtectionMarkup(globals: XlsGlobals): string {
	const { structure, windows, password } = globals.protection

	if (!structure && !windows) return ""

	return (
		`<workbookProtection${password === 0 ? "" : ` workbookPassword="${password.toString(16).toUpperCase().padStart(4, "0")}"`}` +
		`${structure ? ' lockStructure="1"' : ""}${windows ? ' lockWindows="1"' : ""}/>`
	)
}

function workbookXml(workbook: XlsWorkbookRead, names: readonly string[]): string {
	const { globals, sheets } = workbook
	const seen = new Set<string>()
	let definedNames = ""

	for (const name of globals.names) {
		if (name.formula === undefined || name.formula === "") continue
		if (name.sheet >= sheets.length) continue

		const key = `${String(name.sheet)}\u0000${name.name.toUpperCase()}`

		if (seen.has(key)) continue

		seen.add(key)
		definedNames +=
			`<definedName name="${escapeAttribute(encodeXstring(name.name))}"${name.sheet >= 0 ? ` localSheetId="${String(name.sheet)}"` : ""}` +
			`${name.hidden ? ' hidden="1"' : ""}>${escapeText(encodeXstring(name.formula))}</definedName>`
	}

	const active = Math.min(globals.activeTab, Math.max(0, sheets.length - 1))

	return (
		`${DECLARATION}<workbook xmlns="${MAIN}" xmlns:r="${REL}">` +
		`${globals.date1904 ? '<workbookPr date1904="1"/>' : "<workbookPr/>"}` +
		workbookProtectionMarkup(globals) +
		`<bookViews><workbookView${active > 0 ? ` activeTab="${String(active)}"` : ""}/></bookViews>` +
		`<sheets>${sheets
			.map(
				(sheet, k) =>
					`<sheet name="${escapeAttribute(encodeXstring(names[k] ?? ""))}" sheetId="${String(k + 1)}"` +
					`${sheet.bound.state === "visible" ? "" : ` state="${sheet.bound.state}"`} r:id="rId${String(k + 1)}"/>`
			)
			.join("")}</sheets>` +
		(definedNames === "" ? "" : `<definedNames>${definedNames}</definedNames>`) +
		"</workbook>"
	)
}

// Sheet names as a workbook takes them: an empty or repeated one renamed.
function sheetNames(sheets: readonly XlsSheet[]): string[] {
	const taken = new Set<string>()

	return sheets.map((sheet, k) => {
		let name = sheet.bound.name

		if (name === "" || taken.has(name.toUpperCase())) {
			let n = k + 1

			do name = `Sheet${String(n++)}`
			while (taken.has(name.toUpperCase()))
		}

		taken.add(name.toUpperCase())

		return name
	})
}

export async function writeXlsxPackage(workbook: XlsWorkbookRead): Promise<Uint8Array> {
	const { globals, sheets } = workbook
	const styles = stylesXml(globals)
	const color = colorMarkup(globals)
	const names = sheetNames(sheets)
	const extras = new UsedExtras(workbook)
	const items: ZipPlanItem[] = []
	const data = (name: string, bytes: Uint8Array | readonly Uint8Array[]): void => {
		items.push({ kind: "data", name, bytes: BytePieces.of(bytes instanceof Uint8Array ? [bytes] : [...bytes]), compress: true })
	}
	let overrides =
		'<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
		'<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
		'<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>'
	let workbookRels = ""
	let block = 1
	const parts: { readonly name: string; readonly part: SheetPart }[] = []

	sheets.forEach((sheet, k) => {
		const part = sheetPart(workbook, extras, sheet, k, block, color)

		block += vmlBlockCount(sheet.notes.length)
		overrides += `<Override PartName="/xl/worksheets/sheet${String(k + 1)}.xml" ContentType="${SHEET_TYPE}"/>`
		workbookRels += `<Relationship Id="rId${String(k + 1)}" Type="${REL}/worksheet" Target="worksheets/sheet${String(k + 1)}.xml"/>`

		if (part.comments !== null) overrides += `<Override PartName="/xl/comments${String(k + 1)}.xml" ContentType="${COMMENTS_TYPE}"/>`

		parts.push({ name: `xl/worksheets/sheet${String(k + 1)}.xml`, part })
	})

	const count = sheets.length

	workbookRels +=
		`<Relationship Id="rId${String(count + 1)}" Type="${REL}/styles" Target="styles.xml"/>` +
		`<Relationship Id="rId${String(count + 2)}" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/>`

	if (workbook.theme !== undefined) {
		workbookRels += `<Relationship Id="rId${String(count + 3)}" Type="${REL}/theme" Target="theme/theme1.xml"/>`
		overrides += '<Override PartName="/xl/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>'
	}

	data(
		"[Content_Types].xml",
		encodeUtf8(
			`${DECLARATION}<Types xmlns="${TYPES}">` +
				'<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
				'<Default Extension="xml" ContentType="application/xml"/>' +
				'<Default Extension="vml" ContentType="application/vnd.openxmlformats-officedocument.vmlDrawing"/>' +
				`${overrides}</Types>`
		)
	)
	data(
		"_rels/.rels",
		encodeUtf8(
			`${DECLARATION}<Relationships xmlns="${PACKAGE_RELS}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`
		)
	)
	data("xl/workbook.xml", encodeUtf8(workbookXml(workbook, names)))
	data("xl/_rels/workbook.xml.rels", encodeUtf8(`${DECLARATION}<Relationships xmlns="${PACKAGE_RELS}">${workbookRels}</Relationships>`))
	data("xl/styles.xml", encodeUtf8(styles.xml))
	data("xl/sharedStrings.xml", sharedStringsXml(globals, extras.strings, color))

	if (workbook.theme !== undefined) data("xl/theme/theme1.xml", workbook.theme)

	parts.forEach(({ name, part }, k) => {
		data(name, part.chunks)

		if (part.rels !== "") data(`xl/worksheets/_rels/sheet${String(k + 1)}.xml.rels`, encodeUtf8(part.rels))
		if (part.comments !== null) data(`xl/comments${String(k + 1)}.xml`, part.comments)
		if (part.vml !== null) data(`xl/drawings/vmlDrawing${String(k + 1)}.vml`, part.vml)
	})

	const sink = memorySink()

	await writeZip({ items }, null, sink)

	return sink.bytes()
}
