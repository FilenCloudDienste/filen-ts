import { partKey } from "../../opc/partNames"
import { XmlError, parseXml, type XmlDocument } from "../../xml/index"
import { drawingStore } from "../drawings/store"
import type { XlsxDocument } from "../edit/document"
import type { XlsxSheetEntry } from "../model/types"
import { keptRead, partBytes } from "../pivot/open"
import { lastSegment } from "../refs/plan"
import { liveRelationships } from "../refs/state"
import { SLICER_CACHE_TYPE, TIMELINE_CACHE_TYPE, readSlicers, readTimelines, viewNamed, type SlicerView, type TimelineView } from "./parts"

// A sheet's slicers and timelines as its parts list them, and the caches of those a drawing frame still shows: deleting
// a slicer takes its frame alone, its slicers part and cache stay in the package.

// A part parsed once per version of its bytes (`kind` names the reader).
export async function parsedPart<T>(document: XlsxDocument, kind: string, part: string, read: (bytes: Uint8Array) => T): Promise<T | null> {
	const bytes = await partBytes(document.workbook, part)

	return bytes === null ? null : keptRead(document, `${kind}\n${partKey(part)}`, [bytes], () => read(bytes))
}

// The package's parts of a content type, those edits added included (one an edit removed reads as null).
export function partsOfType(document: XlsxDocument, contentType: string): string[] {
	const found = new Map<string, string>()

	for (const part of document.workbook.parts.parts()) if (part.contentType === contentType) found.set(partKey(part.name), part.name)

	for (const [name, write] of document.workbook.changes.parts)
		if (write !== null && write.contentType === contentType) found.set(partKey(name), name)

	return [...found.values()]
}

// The slicers and timelines a worksheet's parts list. A sheet not parsed yet is not parsed for them.
export async function listedViews(
	document: XlsxDocument,
	entry: XlsxSheetEntry
): Promise<{ readonly slicers: SlicerView[]; readonly timelines: TimelineView[] }> {
	const slicers: SlicerView[] = []
	const timelines: TimelineView[] = []
	const read = entry.model?.relationships ?? (await document.workbook.parts.relationships(entry.part))

	for (const relationship of liveRelationships(document.workbook, entry.part, read.all)) {
		if (relationship.external || relationship.partName === undefined) continue

		const kind = lastSegment(relationship.type)

		if (kind === "slicer") slicers.push(...((await parsedPart(document, "slicers", relationship.partName, readSlicers)) ?? []))
		else if (kind === "timeline")
			timelines.push(...((await parsedPart(document, "timelines", relationship.partName, readTimelines)) ?? []))
	}

	return { slicers, timelines }
}

// The name a cache definition goes by, whatever it filters; null when it does not read.
function definitionName(bytes: Uint8Array): string | null {
	try {
		const xml = parseXml(bytes)

		return xml.attribute(xml.documentElement(), "name") ?? null
	} catch (error) {
		if (error instanceof XmlError) return null

		throw error
	}
}

// The slicers and timelines whose frames a group holds, by name (a group's record names none).
function groupedControls(xml: XmlDocument, node: number, into: { readonly slicers: Set<string>; readonly timelines: Set<string> }): void {
	for (let child = xml.firstChildElement(node); child >= 0; child = xml.nextSiblingElement(child)) {
		if (xml.localName(child) !== "graphicData") {
			groupedControls(xml, child, into)

			continue
		}

		for (let shown = xml.firstChildElement(child); shown >= 0; shown = xml.nextSiblingElement(shown)) {
			const name = xml.attribute(shown, "name")

			if (name === undefined) continue
			if (xml.localName(shown) === "slicer") into.slicers.add(name)
			else if (xml.localName(shown) === "timeslicer") into.timelines.add(name)
		}
	}
}

// The slicers and timelines, by name, a sheet's drawing shows; null when its drawing does not read.
async function shownControls(
	document: XlsxDocument,
	entry: XlsxSheetEntry
): Promise<{ readonly slicers: ReadonlySet<string>; readonly timelines: ReadonlySet<string> } | null> {
	const store = drawingStore(document.workbook)

	await store.load(document, entry.id)

	const drawing = store.drawing(entry.id)

	if (store.failure(entry.id) !== null) return null

	const shown = { slicers: new Set<string>(), timelines: new Set<string>() }

	for (const object of drawing?.objects ?? []) {
		if (drawing !== null && object.kind === "group") groupedControls(drawing.document, object.node, shown)
		if (object.control === null) continue
		if (object.kind === "slicer") shown.slicers.add(object.control)
		else if (object.kind === "timeline") shown.timelines.add(object.control)
	}

	return shown
}

function viewsNamed<T extends { readonly name: string }>(views: readonly T[], shown: ReadonlySet<string>): T[] {
	return [...shown].flatMap(name => viewNamed(views, name) ?? [])
}

// The slicer and timeline caches (by partKey) a drawing frame on some sheet still shows. A sheet whose drawing does not
// read counts as showing all it lists.
export async function drawnSlicerCaches(document: XlsxDocument): Promise<ReadonlySet<string>> {
	const drawn = new Set<string>()

	if (document.workbook.format === "ods") return drawn

	const slicerCaches = partsOfType(document, SLICER_CACHE_TYPE)
	const timelineCaches = partsOfType(document, TIMELINE_CACHE_TYPE)

	if (slicerCaches.length === 0 && timelineCaches.length === 0) return drawn

	// The cache definitions the views shown name.
	const slicers = new Set<string>()
	const timelines = new Set<string>()

	for (const entry of document.worksheets()) {
		const views = await listedViews(document, entry)

		if (views.slicers.length === 0 && views.timelines.length === 0) continue

		const shown = await shownControls(document, entry)

		for (const view of shown === null ? views.slicers : viewsNamed(views.slicers, shown.slicers)) slicers.add(view.cache)
		for (const view of shown === null ? views.timelines : viewsNamed(views.timelines, shown.timelines)) timelines.add(view.cache)
	}

	for (const [parts, names] of [
		[slicerCaches, slicers],
		[timelineCaches, timelines]
	] as const) {
		if (names.size === 0) continue

		for (const part of parts) {
			const name = await parsedPart(document, "definitionName", part, definitionName)

			if (name !== null && names.has(name)) drawn.add(partKey(part))
		}
	}

	return drawn
}
