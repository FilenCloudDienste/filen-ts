import type { Relationship } from "../../opc/relationships"
import { SHEET_MAX_COLS } from "../../sheet/protocol"
import type { ExternalBookValues, ExternalName, ExternalSheetValues, ExternalValue } from "../../sheet/formula/externalValues"
import { XmlError, parseXml, type XmlDocument } from "../../xml/index"
import type { XlsxWorkbookModel } from "../model/types"
import { RefRefused } from "../refs/catalogue"
import { parseRef } from "../refs/sqref"
import { liveRelationships, refState } from "../refs/state"

// The workbook's links to other workbooks (ECMA-376 Part 1 §18.2.9 externalReferences, §18.14 externalLink): in the
// order formulas number them ([1] is the first), with where each points and the values the file keeps of it. A
// source is never fetched: its path is only shown.

export type XlsxExternalLinkKind = "workbook" | "dde" | "ole" | "unknown"

export interface XlsxExternalLink {
	// What a formula's brackets name: the 1-based position in externalReferences.
	readonly book: string
	// The workbook relationship's id and the externalLink part.
	readonly relationship: string
	readonly part: string
	readonly kind: XlsxExternalLinkKind
	// Where the link points, as written (percent-decoded); null when it names none.
	readonly source: string | null
	// The values the file keeps of an external workbook; null for another kind of link.
	readonly values: ExternalBookValues | null
}

const EXTERNAL_REFERENCE = /<(?:[\w.-]+:)?externalReference\b[^>]*?\s[\w.-]+:id\s*=\s*(?:"([^"]*)"|'([^']*)')/g

// The relationship ids of externalReferences, in order.
export function externalReferenceIds(markup: string): string[] {
	const ids: string[] = []

	for (const match of markup.matchAll(EXTERNAL_REFERENCE)) ids.push(match[1] ?? match[2] ?? "")

	return ids
}

// The externalReferences element as it now is ("" when the workbook has none, or another edit rewrites it).
export function externalReferencesMarkup(workbook: XlsxWorkbookModel): string {
	try {
		return refState(workbook).workbookMarkup("externalReferences")
	} catch (error) {
		if (error instanceof RefRefused) return ""

		throw error
	}
}

export async function readExternalLinks(workbook: XlsxWorkbookModel): Promise<XlsxExternalLink[]> {
	const ids = externalReferenceIds(externalReferencesMarkup(workbook))

	if (ids.length === 0) return []

	const read = await workbook.parts.relationships(workbook.workbookPart)
	const relationships = liveRelationships(workbook, workbook.workbookPart, read.all)
	const links: XlsxExternalLink[] = []
	const state = refState(workbook)

	for (const [index, id] of ids.entries()) {
		const relationship = relationships.find(candidate => candidate.id === id)
		const book = String(index + 1)

		if (relationship === undefined || relationship.external || relationship.partName === undefined) {
			links.push({ book, relationship: id, part: "", kind: "unknown", source: null, values: null })

			continue
		}

		const part = relationship.partName
		let bytes: Uint8Array | null

		try {
			bytes = workbook.parts.get(part) === undefined && state.heldPart(part) === undefined ? null : await state.partBytes(part)
		} catch (error) {
			if (error instanceof RefRefused) bytes = null
			else throw error
		}

		const document = bytes === null ? null : linkDocument(bytes)

		if (document === null) {
			links.push({ book, relationship: id, part, kind: "unknown", source: null, values: null })

			continue
		}

		const own = await workbook.parts.relationships(part).catch(() => null)

		links.push({ book, relationship: id, part, ...linkOf(document, own?.all ?? []) })
	}

	return links
}

function linkDocument(bytes: Uint8Array): XmlDocument | null {
	try {
		const document = parseXml(bytes)

		return document.localName(document.documentElement()) === "externalLink" ? document : null
	} catch (error) {
		if (error instanceof XmlError) return null

		throw error
	}
}

function children(document: XmlDocument, node: number, local: string): number[] {
	const out: number[] = []

	for (let child = node < 0 ? -1 : document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
		if (document.localName(child) === local) out.push(child)

	return out
}

function child(document: XmlDocument, node: number, local: string): number {
	return children(document, node, local)[0] ?? -1
}

// An attribute in the relationships namespace (r:id, whatever its prefix).
function relationshipId(document: XmlDocument, node: number): string | undefined {
	return document.attributes(node).find(attribute => /^[\w.-]+:id$/.test(attribute.name))?.value
}

function sourceOf(relationships: readonly Relationship[], id: string | undefined): string | null {
	const target = id === undefined ? undefined : relationships.find(relationship => relationship.id === id)?.target

	if (target === undefined || target === "") return null

	try {
		return decodeURIComponent(target)
	} catch {
		return target
	}
}

function linkOf(
	document: XmlDocument,
	relationships: readonly Relationship[]
): { kind: XlsxExternalLinkKind; source: string | null; values: ExternalBookValues | null } {
	const root = document.documentElement()
	const book = child(document, root, "externalBook")

	if (book < 0) {
		const dde = child(document, root, "ddeLink")

		if (dde >= 0) {
			const service = document.attribute(dde, "ddeService") ?? ""
			const topic = document.attribute(dde, "ddeTopic") ?? ""

			return { kind: "dde", source: service === "" && topic === "" ? null : `${service}|${topic}`, values: null }
		}

		const ole = child(document, root, "oleLink")

		if (ole >= 0) return { kind: "ole", source: sourceOf(relationships, relationshipId(document, ole)), values: null }

		return { kind: "unknown", source: null, values: null }
	}

	const sheets = children(document, child(document, book, "sheetNames"), "sheetName").map(node => document.attribute(node, "val") ?? "")
	const names: ExternalName[] = []

	for (const node of children(document, child(document, book, "definedNames"), "definedName")) {
		const name = document.attribute(node, "name")
		const refersTo = document.attribute(node, "refersTo")
		const sheet = document.attribute(node, "sheetId")

		if (name === undefined || refersTo === undefined) continue

		names.push({
			name,
			sheet: sheet === undefined ? null : Number(sheet),
			refersTo: refersTo.startsWith("=") ? refersTo.slice(1) : refersTo
		})
	}

	const data: (ExternalSheetValues | undefined)[] = sheets.map(() => undefined)

	for (const node of children(document, child(document, book, "sheetDataSet"), "sheetData")) {
		const sheet = Number(document.attribute(node, "sheetId") ?? "-1")
		const refreshError = document.attribute(node, "refreshError")

		if (!Number.isInteger(sheet) || sheet < 0 || sheet >= sheets.length || refreshError === "1" || refreshError === "true") continue

		data[sheet] = sheetValues(document, node)
	}

	return {
		kind: "workbook",
		source: sourceOf(relationships, relationshipId(document, book)),
		values: { sheets, data, names }
	}
}

function sheetValues(document: XmlDocument, sheetData: number): ExternalSheetValues {
	const cells = new Map<number, ExternalValue>()
	let lastRow = -1
	let lastCol = -1

	for (const row of children(document, sheetData, "row")) {
		for (const cell of children(document, row, "cell")) {
			const at = parseRef(document.attribute(cell, "r") ?? "")
			const v = child(document, cell, "v")

			if (at === null || v < 0 || at.startRow !== at.endRow || at.startCol !== at.endCol) continue

			const text = document.textContent(v)
			const value = cellValue(document.attribute(cell, "t") ?? "n", text)

			if (value === null) continue

			cells.set(at.startRow * SHEET_MAX_COLS + at.startCol, value)
			lastRow = Math.max(lastRow, at.startRow)
			lastCol = Math.max(lastCol, at.startCol)
		}
	}

	return { cells, lastRow, lastCol }
}

// ST_CellType: a value as its type gives it; null for none (an empty number).
function cellValue(type: string, text: string): ExternalValue | null {
	switch (type) {
		case "b":
			return text === "1" || text.toLowerCase() === "true"
		case "e":
			return { error: text }
		case "s":
		case "str":
		case "inlineStr":
			return text
		default: {
			if (text.trim() === "") return null

			const number = Number(text)

			return Number.isFinite(number) ? number : text
		}
	}
}
