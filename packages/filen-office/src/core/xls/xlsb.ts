import { relationshipKind } from "../docx/package"
import { SheetLossyReport } from "../ods/convert/report"
import { bytesSource, CONTENT_TYPES_PART, OpcPackage, partKey, type ByteSource, type Relationships } from "../opc/index"
import { XlsxReadError } from "../xlsx/read/errors"
import { DEFAULT_XLSX_LIMITS, oversizedEntry, workbookReadLimits, workbookZipLimits } from "../xlsx/read/limits"
import { XlsReadError } from "./errors"
import { isXlmAutoName, isXlmSheetContentType, isXlmSheetRelationship } from "../macros/xlm"
import { isVbaProjectRelationship } from "../opc/macroFree"
import { lostNameCount, throwIfTooManySheets, workbookMacroFacts, type XlsConversion } from "./index"
import { newSheet, XlsReadState, type XlsSheet } from "./sheet"
import { writeXlsxPackage } from "./write"
import { readXlsbComments, readXlsbSheet } from "./xlsbSheet"
import { readXlsbStrings, readXlsbStyles, readXlsbWorkbook, sheetKindOf } from "./xlsbWorkbook"

export interface XlsbToXlsxOptions {
	// Cells (stored, blank ones with a format among them) across every sheet; past it an XlsxReadError "tooLarge".
	readonly maxTotalCells?: number
	// Checked between parts; once aborted, the conversion throws an AbortError.
	readonly signal?: { readonly aborted: boolean }
}

function throwIfAborted(signal: { readonly aborted: boolean } | undefined): void {
	if (signal?.aborted === true) throw new DOMException("The conversion was aborted.", "AbortError")
}

// An Excel binary workbook (.xlsb, [MS-XLSB]) as an .xlsx: cell values and formulas (shared and array ones kept as
// such), number formats, fonts, fills, borders and alignment with their theme colors, the theme, column widths and
// row heights, merged cells, defined names, notes, hyperlinks, data tables, frozen panes and view settings, sheet and
// workbook protection and page setup. What it does not read (charts, pictures and other drawing objects, conditional
// formats, data validation, pivot tables, tables, AutoFilter criteria, sparklines, macros, links to other workbooks
// and the formulas that use them) is listed in `lossy`; such a formula keeps its cached value. A package that is not
// a binary workbook throws an XlsReadError "malformed".
export async function xlsbToXlsx(file: Uint8Array | ByteSource, options: XlsbToXlsxOptions = {}): Promise<XlsConversion> {
	const maxCells = options.maxTotalCells ?? Number.POSITIVE_INFINITY
	const limits = Number.isFinite(maxCells) ? workbookReadLimits(maxCells) : DEFAULT_XLSX_LIMITS
	const opc = await OpcPackage.open(file instanceof Uint8Array ? bytesSource(file) : file, {
		limits: workbookZipLimits(limits, "xlsx")
	}).catch((error: unknown) => {
		throw new XlsReadError("malformed", error instanceof Error ? error.message : String(error))
	})
	// The zip cap follows the cell budget, but every part other than a sheet or the shared strings is read whole: it
	// is held to MAX_WHOLE_PART. The content types and relationships are read before the sheets are known, so first.
	const contentTypesKey = partKey(CONTENT_TYPES_PART)

	throwIfOversized(oversizedEntry(opc.entries(), name => partKey(name) !== contentTypesKey && !name.toLowerCase().endsWith(".rels")))

	const main = (await opc.relationships("")).all.find(
		relationship => !relationship.external && relationshipKind(relationship.type) === "officeDocument"
	)

	if (main?.partName === undefined || !opc.has(main.partName)) throw new XlsReadError("malformed", "the package has no workbook part")

	const workbookPart = main.partName
	const rels = await opc.relationships(workbookPart)
	const related = (kind: string): string | undefined => partOf(opc, rels, kind)
	// The parts that may hold cells: the sheets read as worksheets or macro sheets, and the shared strings.
	const cellParts = new Set<string>()

	for (const relationship of rels.all) {
		if (relationship.external || relationship.partName === undefined) continue

		const kind = relationshipKind(relationship.type)
		const sheetKind = sheetKindOf(kind)

		if (sheetKind === "worksheet" || sheetKind === "macro" || kind === "sharedStrings") cellParts.add(partKey(relationship.partName))
	}

	throwIfOversized(oversizedEntry(opc.entries(), name => cellParts.has(partKey(name))))

	const read = (part: string | undefined): Promise<Uint8Array | undefined> =>
		part === undefined ? Promise.resolve(undefined) : opc.read(part)
	const [workbookBytes, stylesBytes, stringsBytes, theme] = await Promise.all([
		opc.read(workbookPart),
		read(related("styles")),
		read(related("sharedStrings")),
		read(related("theme"))
	])
	throwIfAborted(options.signal)

	const { globals, sheets: entries, hashedProtection } = readXlsbWorkbook(workbookBytes)

	throwIfTooManySheets(entries.length, limits)

	const losses = new SheetLossyReport(entries.map(entry => entry.name))

	if (hashedProtection) losses.note("protectionPassword", undefined)

	if (stylesBytes !== undefined) readXlsbStyles(stylesBytes, globals, losses)
	if (stringsBytes !== undefined) readXlsbStrings(stringsBytes, globals.strings, limits.maxSharedStrings)
	const vba = rels.all.some(isVbaProjectRelationship)

	if (vba) losses.note("macros", undefined)

	// Each sheet's part and kind from its relationship.
	const parts = entries.map(entry => {
		const relationship = entry.relationshipId === null ? undefined : rels.byId(entry.relationshipId)
		const part = relationship === undefined || relationship.external ? undefined : relationship.partName
		const kind = sheetKindOf(relationship === undefined ? undefined : relationshipKind(relationship.type))

		globals.sheets.push({ name: entry.name, state: entry.state, kind, offset: 0 })

		return part !== undefined && opc.has(part) ? part : undefined
	})

	globals.resolveNames()
	losses.note("externalLink", undefined, globals.supBooks.filter(book => book.kind === "external").length)
	losses.note("definedName", undefined, lostNameCount(globals))

	const state = new XlsReadState(globals, losses, maxCells)
	const sheets: XlsSheet[] = []
	// The sheet and comments parts read: a second sheet naming one goes without it, as no writer shares them.
	const claimed = new Set<string>()
	const claim = (part: string, sheet: string): boolean => {
		const key = partKey(part)

		if (claimed.has(key)) {
			losses.note("other", sheet)

			return false
		}

		claimed.add(key)

		return true
	}

	for (const [k, bound] of globals.sheets.entries()) {
		throwIfAborted(options.signal)

		const part = parts[k]

		if (bound.kind === "chart") losses.note("chart", bound.name)
		else if (bound.kind === "other") losses.note("other", bound.name)

		if (part === undefined || (bound.kind !== "worksheet" && bound.kind !== "macro") || !claim(part, bound.name)) {
			sheets.push(newSheet(bound))

			continue
		}

		const sheetRels = await opc.relationships(part)
		const links = new Map<string, string>()

		for (const relationship of sheetRels.all) {
			const kind = relationshipKind(relationship.type)

			if (kind === "hyperlink" && relationship.external) links.set(relationship.id, relationship.target)
			else if (kind === "pivotTable") losses.note("pivotTable", bound.name)
		}

		const sheet = readXlsbSheet(await opc.read(part), bound, state, links)
		const comments = partOf(opc, sheetRels, "comments")

		if (comments !== undefined && claim(comments, bound.name)) readXlsbComments(await opc.read(comments), sheet, state)

		sheets.push(sheet)
	}

	throwIfAborted(options.signal)

	const contentTypes = await opc.contentTypes()
	const xlm =
		globals.sheets.some(sheet => sheet.kind === "macro") ||
		rels.all.some(
			relationship =>
				!relationship.external &&
				(isXlmSheetRelationship(relationship.type) ||
					(relationship.partName !== undefined && isXlmSheetContentType(contentTypes.typeOf(relationship.partName) ?? "")))
		) ||
		globals.names.some(name => isXlmAutoName(name.name))

	return {
		xlsx: await writeXlsxPackage({ globals, sheets, extraStrings: state.extraStrings, ...(theme !== undefined && { theme }) }),
		lossy: losses.list(),
		macroFacts: workbookMacroFacts(vba, xlm)
	}
}

function throwIfOversized(entry: { readonly name: string } | undefined): void {
	if (entry !== undefined) throw new XlsxReadError("tooLarge", `Part ${entry.name} is too large`)
}

// The part an internal relationship of `kind` names, when the package has it.
function partOf(opc: OpcPackage, rels: Relationships, kind: string): string | undefined {
	return rels.all.find(
		relationship =>
			!relationship.external &&
			relationship.partName !== undefined &&
			relationshipKind(relationship.type) === kind &&
			opc.has(relationship.partName)
	)?.partName
}
