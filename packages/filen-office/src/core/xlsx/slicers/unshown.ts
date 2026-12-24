import { partKey } from "../../opc/partNames"
import { parseSections } from "../../sheet/cf/rules"
import { XmlEditor, parseXml } from "../../xml/index"
import type { AnnotationWrites } from "../comments/parts"
import type { XlsxDocument } from "../edit/document"
import { wrappedText } from "../edit/sparklines"
import { partBytes, relationshipsOf } from "../pivot/open"
import { refuse } from "../refs/catalogue"
import { childElements } from "../refs/markup"
import { lastSegment } from "../refs/plan"
import { refState } from "../refs/state"
import { parsedPart } from "./drawn"
import { SLICER_CACHE_TYPE, readSlicers, type SlicerCacheRecord } from "./parts"

// Slicer caches no frame shows (drawn.ts) taken out of the package, as Excel does with its last slicer: once their pivot
// cache is written anew, the pivotCacheId and items they name are no longer there. Their defined names ("#N/A") stay:
// they name no part.

// An extLst without the entry of a list (an `entry` element) relating to `id`, nor what held that entry alone.
function withoutEntry(markup: string, entry: string, id: string): string {
	const document = parseSections(markup)

	if (document === null) return refuse("structureLocked", "extLst")

	const root = document.documentElement()
	const lists = childElements(document, root)
		.flatMap(extLst => childElements(document, extLst))
		.flatMap(ext => childElements(document, ext))
	let node = lists
		.flatMap(list => childElements(document, list))
		.find(child => document.localName(child) === entry && document.attributes(child).some(attribute => attribute.value === id))

	if (node === undefined) return markup

	while (document.parent(node) !== root && childElements(document, document.parent(node)).length === 1) node = document.parent(node)

	const editor = new XmlEditor(document)

	editor.remove(node)

	return wrappedText(editor)
}

// A slicers part without the slicers of `caches` (by name): null when it holds no other.
function withoutViews(bytes: Uint8Array, caches: ReadonlySet<string>): Uint8Array | null {
	const document = parseXml(bytes)
	const slicers = childElements(document, document.documentElement()).filter(node => document.localName(node) === "slicer")
	const gone = slicers.filter(node => caches.has(document.attribute(node, "cache") ?? ""))

	if (gone.length === slicers.length) return null

	const editor = new XmlEditor(document)

	for (const node of gone) editor.remove(node)

	return editor.serialize()
}

// Removes `caches`, the slicers listing them and what relates to both, by `writes`. Returns the workbook's extLst without
// them, for the caller to set.
export async function removeSlicerCaches(
	document: XlsxDocument,
	writes: AnnotationWrites,
	caches: readonly SlicerCacheRecord[]
): Promise<string> {
	const { workbook } = document
	const state = refState(workbook)
	const parts = new Set(caches.map(cache => partKey(cache.part)))
	const names = new Set(caches.map(cache => cache.name))

	for (const entry of document.worksheets())
		for (const relationship of await relationshipsOf(workbook, entry.part)) {
			const part = relationship.partName

			if (relationship.external || part === undefined || lastSegment(relationship.type) !== "slicer") continue

			// One that lists none of them, or does not read, stays.
			const listed = (await parsedPart(document, "slicers", part, readSlicers)) ?? []
			const bytes = listed.some(slicer => names.has(slicer.cache)) ? await partBytes(workbook, part) : null

			if (bytes === null) continue

			const left = withoutViews(bytes, names)
			const contentType = workbook.parts.get(part)?.contentType ?? workbook.changes.parts.get(part)?.contentType ?? ""

			if (left !== null) {
				writes.setPart(part, contentType, left)

				continue
			}

			const model = await document.ready(entry.id)

			writes.setSection(model, "extLst", [withoutEntry(state.sectionMarkup(model, "extLst").join(""), "slicer", relationship.id)])
			writes.removeRelationship(entry.part, relationship.id)
			writes.removePart(part, contentType)
		}

	let extensions = state.workbookMarkup("extLst")

	for (const relationship of await relationshipsOf(workbook, workbook.workbookPart)) {
		if (relationship.external || relationship.partName === undefined || !parts.has(partKey(relationship.partName))) continue

		extensions = withoutEntry(extensions, "slicerCache", relationship.id)
		writes.removeRelationship(workbook.workbookPart, relationship.id)
	}

	for (const cache of caches) writes.removePart(cache.part, SLICER_CACHE_TYPE)

	return extensions
}
