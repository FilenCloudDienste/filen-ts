import { NodeKind, XmlEditor, parseXml } from "../xml/index"
import { CONTENT_TYPES_PART, type ContentTypes, editContentTypes } from "./contentTypes"
import type { OpcPackage } from "./package"
import { partKey, relationshipsPartName } from "./partNames"
import { addRelationships, type Relationship } from "./relationships"
import type { PartChange, ZipChanges } from "./zipWriter"

// What a package carries besides its visible content, as a document inspector lists it before sharing. Found from
// the relationship graph (every .rels part) and the property parts; of the body parts, only PresentationML sources
// of custom XML relationships are read (for their p:custData ids).
export type InspectionCategory =
	| "documentProperties"
	| "thumbnail"
	| "customXml"
	| "macros"
	| "controls"
	| "signatures"
	| "addIns"
	| "comments"
	| "embeddedObjects"
	| "externalLinks"

// Categories a package-level clean removes: their parts are reached only through relationships, so dropping the
// parts and the relationships to them leaves a valid package. The others are referenced from body markup and
// need the format's own editor. Parts of a removable category that markup refers to (a slide's custData, a
// drawing's content add-in) are kept as well.
export type RemovableCategory = "documentProperties" | "thumbnail" | "customXml" | "macros" | "signatures" | "addIns"

const REMOVABLE: ReadonlySet<InspectionCategory> = new Set<InspectionCategory>([
	"documentProperties",
	"thumbnail",
	"customXml",
	"macros",
	"signatures",
	"addIns"
])

export function isRemovableCategory(category: InspectionCategory): category is RemovableCategory {
	return REMOVABLE.has(category)
}

export interface InspectionItem {
	readonly category: InspectionCategory
	// Whether a clean removes `parts`.
	readonly removable: boolean
	// Parts holding the category, in the archive's order.
	readonly parts: readonly string[]
	// Parts of the category that body markup refers to, with the parts only they reach, in the archive's order:
	// a clean keeps them.
	readonly referenced: readonly string[]
	// External targets (linked templates, files, data sources), as written.
	readonly external: readonly string[]
	// Core and extended property elements a clean removes, by local name (documentProperties only).
	readonly properties: readonly string[]
	// Names of the custom properties (documentProperties only).
	readonly customProperties: readonly string[]
}

export interface PackageInspection {
	// Only categories the package carries, in InspectionCategory's order.
	readonly items: readonly InspectionItem[]
}

// Relationship types by their part after "relationships/": transitional, strict and Microsoft namespaces share it.
const TYPE_CATEGORY: ReadonlyMap<string, InspectionCategory> = new Map<string, InspectionCategory>([
	["metadata/core-properties", "documentProperties"],
	["extended-properties", "documentProperties"],
	["extendedProperties", "documentProperties"],
	["custom-properties", "documentProperties"],
	["customProperties", "documentProperties"],
	["metadata/thumbnail", "thumbnail"],
	["customXml", "customXml"],
	["customXmlProps", "customXml"],
	["vbaProject", "macros"],
	["wordVbaData", "macros"],
	["keyMapCustomizations", "macros"],
	["attachedToolbars", "macros"],
	["vbaProjectSignature", "macros"],
	["vbaProjectSignatureAgile", "macros"],
	["vbaProjectSignatureV3", "macros"],
	["control", "controls"],
	["activeXControlBinary", "controls"],
	["ctrlProp", "controls"],
	["digital-signature/origin", "signatures"],
	["digital-signature/signature", "signatures"],
	["digital-signature/certificate", "signatures"],
	["webextensiontaskpanes", "addIns"],
	["webextension", "addIns"],
	["comments", "comments"],
	["commentsExtended", "comments"],
	["commentsIds", "comments"],
	["commentsExtensible", "comments"],
	["people", "comments"],
	["threadedComment", "comments"],
	["person", "comments"],
	["commentAuthors", "comments"],
	["authors", "comments"],
	["oleObject", "embeddedObjects"],
	["package", "embeddedObjects"],
	["externalLink", "externalLinks"]
])

const CATEGORY_ORDER: readonly InspectionCategory[] = [
	"documentProperties",
	"thumbnail",
	"customXml",
	"macros",
	"controls",
	"signatures",
	"addIns",
	"comments",
	"embeddedObjects",
	"externalLinks"
]

function typeTail(type: string): string {
	const at = type.lastIndexOf("relationships/")

	return at < 0 ? type : type.slice(at + "relationships/".length)
}

// The category a relationship's target belongs to. Property relationships are told apart, as only the custom
// properties part is removed; core and extended properties are rewritten.
function categoryOf(relationship: Relationship): InspectionCategory | undefined {
	const tail = typeTail(relationship.type)

	if (relationship.external) return tail === "hyperlink" ? undefined : "externalLinks"

	return TYPE_CATEGORY.get(tail)
}

function propertyKind(relationship: Relationship): "core" | "extended" | "custom" | undefined {
	switch (typeTail(relationship.type)) {
		case "metadata/core-properties":
			return "core"
		case "extended-properties":
		case "extendedProperties":
			return "extended"
		case "custom-properties":
		case "customProperties":
			return "custom"
		default:
			return undefined
	}
}

// Core properties kept by a clean: dates carry nothing personal and readers expect them.
const KEPT_CORE = new Set(["created", "modified"])
// Extended properties that name people, organisations or local paths.
const PERSONAL_EXTENDED = new Set(["Company", "Manager", "HyperlinkBase", "Template"])

interface Edge {
	readonly source: string
	readonly relationship: Relationship
}

interface Graph {
	readonly edges: readonly Edge[]
	// Edges by the part key of their source ("" for the package).
	readonly bySource: ReadonlyMap<string, readonly Edge[]>
	readonly core: string | undefined
	readonly extended: string | undefined
	readonly custom: string | undefined
	// Part keys of parts that body markup refers to through a relationship of a removable category, and of every
	// part reached from them.
	readonly pinned: ReadonlySet<string>
}

// PresentationML parts, which attach custom XML from markup (p:custDataLst/p:custData r:id, ECMA-376 §19.3.1.17).
const PRESENTATION_TYPE = /^application\/vnd\.(?:openxmlformats-officedocument\.presentationml|ms-powerpoint)\./u

// Relationship ids that a part's p:custData elements name.
function customDataIds(bytes: Uint8Array): Set<string> {
	const document = parseXml(bytes)
	const ids = new Set<string>()

	for (let node = 0; node < document.count; node++) {
		if (document.kinds[node] !== NodeKind.Element || document.localName(node) !== "custData") continue

		for (const { name, value } of document.attributes(node)) {
			if (name.endsWith(":id")) ids.add(value)
		}
	}

	return ids
}

// "word/_rels/document.xml.rels" -> "word/document.xml"; "_rels/.rels" -> ""; undefined for any other part.
function relationshipsSource(name: string): string | undefined {
	const match = /^(.*?)_rels\/([^/]*)\.rels$/iu.exec(name)

	if (match === null) return undefined

	const [, folder = "", file = ""] = match

	return `${folder}${file}`
}

async function graphOf(opc: OpcPackage): Promise<Graph> {
	const edges: Edge[] = []
	const bySource = new Map<string, Edge[]>()
	let core: string | undefined
	let extended: string | undefined
	let custom: string | undefined

	for (const entry of opc.entries()) {
		const source = relationshipsSource(entry.name)

		if (source === undefined || (source !== "" && !opc.has(source))) continue

		for (const relationship of (await opc.relationships(source)).all) {
			const edge = { source, relationship }
			const key = partKey(source)
			const list = bySource.get(key)

			edges.push(edge)

			if (list === undefined) bySource.set(key, [edge])
			else list.push(edge)

			if (source !== "" || relationship.partName === undefined || !opc.has(relationship.partName)) continue

			const kind = propertyKind(relationship)

			if (kind === "core") core ??= opc.entry(relationship.partName)?.name
			else if (kind === "extended") extended ??= opc.entry(relationship.partName)?.name
			else if (kind === "custom") custom ??= opc.entry(relationship.partName)?.name
		}
	}

	return { edges, bySource, core, extended, custom, pinned: await pinnedParts(opc, edges, bySource) }
}

// Removable-category targets that markup refers to: custom XML named by a PresentationML part's custData, and
// web extensions other than task panes (content add-ins, named by a drawing's or slide's we:webextensionref).
// Only PresentationML sources of custom XML relationships are read.
async function pinnedParts(opc: OpcPackage, edges: readonly Edge[], bySource: ReadonlyMap<string, readonly Edge[]>): Promise<Set<string>> {
	const taskPanes = new Set<string>()

	for (const { relationship } of edges) {
		if (!relationship.external && relationship.partName !== undefined && typeTail(relationship.type) === "webextensiontaskpanes") {
			taskPanes.add(partKey(relationship.partName))
		}
	}

	let types: ContentTypes | undefined
	const named = new Map<string, Set<string>>()
	const queue: string[] = []

	for (const { source, relationship } of edges) {
		if (source === "" || relationship.external || relationship.partName === undefined) continue

		const tail = typeTail(relationship.type)
		const sourceKey = partKey(source)

		if (tail === "webextension") {
			if (!taskPanes.has(sourceKey)) queue.push(partKey(relationship.partName))

			continue
		}

		if (tail !== "customXml") continue

		types ??= await opc.contentTypes()

		if (!PRESENTATION_TYPE.test(types.typeOf(source) ?? "")) continue

		let ids = named.get(sourceKey)

		if (ids === undefined) named.set(sourceKey, (ids = customDataIds(await opc.read(source))))

		if (ids.has(relationship.id)) queue.push(partKey(relationship.partName))
	}

	const pinned = new Set<string>()

	while (queue.length > 0) {
		const key = queue.pop() ?? ""

		if (pinned.has(key) || !opc.has(key)) continue

		pinned.add(key)

		for (const { relationship } of bySource.get(key) ?? []) {
			if (!relationship.external && relationship.partName !== undefined) queue.push(partKey(relationship.partName))
		}
	}

	return pinned
}

function childNames(bytes: Uint8Array): string[] {
	const document = parseXml(bytes)
	const root = document.documentElement()
	const names: string[] = []

	for (let child = document.firstChildElement(root); child >= 0; child = document.nextSiblingElement(child)) {
		names.push(document.localName(child))
	}

	return names
}

// Property elements a clean removes from the core and extended parts.
async function personalProperties(opc: OpcPackage, graph: Graph): Promise<{ core: string[]; extended: string[] }> {
	const core = graph.core === undefined ? [] : childNames(await opc.read(graph.core)).filter(name => !KEPT_CORE.has(name))
	const extended =
		graph.extended === undefined ? [] : childNames(await opc.read(graph.extended)).filter(name => PERSONAL_EXTENDED.has(name))

	return { core, extended }
}

// The name of each custom property (op:Properties/op:property@name).
function customPropertyNames(bytes: Uint8Array): string[] {
	const document = parseXml(bytes)
	const root = document.documentElement()
	const names: string[] = []

	for (let child = document.firstChildElement(root); child >= 0; child = document.nextSiblingElement(child)) {
		const name = document.localName(child) === "property" ? document.attribute(child, "name") : undefined

		if (name !== undefined) names.push(name)
	}

	return names
}

export async function inspectPackage(opc: OpcPackage): Promise<PackageInspection> {
	const graph = await graphOf(opc)
	const parts = new Map<InspectionCategory, Set<string>>()
	const referenced = new Map<InspectionCategory, Set<string>>()
	const external = new Map<InspectionCategory, Set<string>>()
	const add = (map: Map<InspectionCategory, Set<string>>, category: InspectionCategory, value: string): void => {
		let set = map.get(category)

		if (set === undefined) map.set(category, (set = new Set()))

		set.add(value)
	}

	for (const { relationship } of graph.edges) {
		const category = categoryOf(relationship)

		if (category === undefined) continue

		if (relationship.external) {
			add(external, category, relationship.target)
		} else if (
			relationship.partName !== undefined &&
			propertyKind(relationship) !== "core" &&
			propertyKind(relationship) !== "extended"
		) {
			const entry = opc.entry(relationship.partName)

			if (entry !== undefined) add(graph.pinned.has(partKey(entry.name)) ? referenced : parts, category, entry.name)
		}
	}

	const personal = await personalProperties(opc, graph)
	const customProperties = graph.custom === undefined ? [] : customPropertyNames(await opc.read(graph.custom))

	if (personal.core.length > 0 && graph.core !== undefined) add(parts, "documentProperties", graph.core)
	if (personal.extended.length > 0 && graph.extended !== undefined) add(parts, "documentProperties", graph.extended)

	const order = new Map<string, number>()
	let index = 0

	for (const entry of opc.entries()) order.set(entry.name, index++)

	const items: InspectionItem[] = []

	const sorted = (set: ReadonlySet<string> | undefined): string[] =>
		[...(set ?? [])].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0))

	for (const category of CATEGORY_ORDER) {
		const found = sorted(parts.get(category))
		const kept = sorted(referenced.get(category))
		const links = [...(external.get(category) ?? [])]

		if (found.length === 0 && kept.length === 0 && links.length === 0) continue

		const properties = category === "documentProperties"

		items.push({
			category,
			removable: isRemovableCategory(category) && found.length > 0,
			parts: found,
			referenced: kept,
			external: links,
			properties: properties ? [...personal.core, ...personal.extended] : [],
			customProperties: properties ? customProperties : []
		})
	}

	return { items }
}

function cleanedCore(bytes: Uint8Array): Uint8Array {
	const document = parseXml(bytes)
	const editor = new XmlEditor(document)
	const root = document.documentElement()

	for (let child = document.firstChildElement(root); child >= 0; child = document.nextSiblingElement(child)) {
		if (!KEPT_CORE.has(document.localName(child))) editor.remove(child)
	}

	return editor.serialize()
}

function cleanedExtended(bytes: Uint8Array): Uint8Array {
	const document = parseXml(bytes)
	const editor = new XmlEditor(document)
	const root = document.documentElement()

	for (let child = document.firstChildElement(root); child >= 0; child = document.nextSiblingElement(child)) {
		if (PERSONAL_EXTENDED.has(document.localName(child))) editor.remove(child)
	}

	return editor.serialize()
}

// The changes (for OpcPackage.plan) that write a copy without `categories`. Parts of a category go with every
// relationship to them, their own .rels parts and Overrides, and every part only they reached (a custom XML item's
// properties, a VBA project's data); parts markup refers to stay (see InspectionItem.referenced). Core properties
// keep only their dates and extended properties lose those naming people or paths.
// Any change drops the package's signatures too: they would no longer verify.
export async function cleanPackage(opc: OpcPackage, categories: Iterable<RemovableCategory>): Promise<ZipChanges> {
	const chosen = new Set<InspectionCategory>(categories)
	const graph = await graphOf(opc)
	const replace: PartChange[] = []

	if (chosen.has("documentProperties")) {
		const personal = await personalProperties(opc, graph)

		if (personal.core.length > 0 && graph.core !== undefined)
			replace.push({ name: graph.core, bytes: cleanedCore(await opc.read(graph.core)) })
		if (personal.extended.length > 0 && graph.extended !== undefined) {
			replace.push({ name: graph.extended, bytes: cleanedExtended(await opc.read(graph.extended)) })
		}
	}

	const seeds = (): Set<string> => {
		const found = new Set<string>()

		for (const { relationship } of graph.edges) {
			const category = categoryOf(relationship)
			const kind = propertyKind(relationship)

			if (category === undefined || relationship.external || relationship.partName === undefined) continue
			if (!chosen.has(category) || kind === "core" || kind === "extended") continue

			const key = partKey(relationship.partName)

			if (opc.has(key) && !graph.pinned.has(key)) found.add(key)
		}

		return found
	}

	let removed = seeds()

	if ((removed.size > 0 || replace.length > 0) && !chosen.has("signatures")) {
		chosen.add("signatures")
		removed = seeds()
	}

	if (removed.size === 0 && replace.length === 0) return {}

	// Parts reachable from the package before and after the removal: what only removed parts reached goes too.
	const reachable = (skip: ReadonlySet<string>): Set<string> => {
		const seen = new Set<string>([""])
		const queue = [""]

		while (queue.length > 0) {
			const source = queue.pop() ?? ""

			for (const { relationship } of graph.bySource.get(source) ?? []) {
				if (relationship.partName === undefined) continue

				const key = partKey(relationship.partName)

				if (seen.has(key) || skip.has(key) || !opc.has(key)) continue

				seen.add(key)
				queue.push(key)
			}
		}

		return seen
	}

	const before = reachable(new Set())
	const after = reachable(removed)

	for (const key of before) if (!after.has(key)) removed.add(key)

	const remove: string[] = []
	const relsKeys = new Set<string>()

	for (const key of removed) {
		const entry = opc.entry(key)

		if (entry === undefined) continue

		remove.push(entry.name)

		const rels = opc.entry(relationshipsPartName(entry.name))

		if (rels !== undefined) {
			remove.push(rels.name)
			relsKeys.add(partKey(rels.name))
		}
	}

	// Relationships of kept parts (the package's included) to removed parts, by source.
	const dropped = new Map<string, Set<string>>()

	for (const { source, relationship } of graph.edges) {
		if (source !== "" && removed.has(partKey(source))) continue
		if (relationship.partName === undefined || !removed.has(partKey(relationship.partName))) continue

		let ids = dropped.get(source)

		if (ids === undefined) dropped.set(source, (ids = new Set()))

		ids.add(relationship.id)
	}

	for (const [source, ids] of dropped) {
		const rels = opc.entry(relationshipsPartName(opc.entry(source)?.name ?? source))

		if (rels === undefined || relsKeys.has(partKey(rels.name))) continue

		replace.push({ name: rels.name, bytes: addRelationships(await opc.read(rels.name), [], ids).bytes })
	}

	const types = await opc.contentTypes()
	const removeOverrideKeys = remove.map(partKey).filter(key => types.overrides.has(key))

	if (removeOverrideKeys.length > 0) {
		replace.push({ name: CONTENT_TYPES_PART, bytes: editContentTypes(await opc.read(CONTENT_TYPES_PART), { removeOverrideKeys }) })
	}

	return { replace, remove }
}
