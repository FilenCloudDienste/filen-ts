import { corePropertiesPart } from "../../opc/coreProperties"
import { OpcError, ZipError } from "../../opc/errors"
import { XmlError, type XmlDocument } from "../../xml/index"
import { relationshipKind, type DocxPackage } from "../package"

// The document properties fields show (DOCPROPERTY, AUTHOR, TITLE, CREATEDATE...): the core properties
// (ECMA-376 Part 2 §11), the extended (application) properties and the custom properties (ECMA-376 Part 1
// §22.2, §22.3), read once per package as the file has them. A part that is missing or cannot be read gives none.

export type PropertyValue =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "number"; readonly value: number }
	| { readonly kind: "date"; readonly date: Date }
	| { readonly kind: "bool"; readonly value: boolean }

export interface DocumentProperties {
	// By lower-case local name: title, subject, creator, keywords, description, lastmodifiedby, revision,
	// category, created, modified, lastprinted.
	readonly core: ReadonlyMap<string, PropertyValue>
	// By lower-case local name: template, company, manager, lines, paragraphs, totaltime, application...
	readonly app: ReadonlyMap<string, PropertyValue>
	// By lower-case name.
	readonly custom: ReadonlyMap<string, PropertyValue>
}

export const NO_PROPERTIES: DocumentProperties = { core: new Map(), app: new Map(), custom: new Map() }

const DATE_PROPERTIES: ReadonlySet<string> = new Set(["created", "modified", "lastprinted"])

const loading = new WeakMap<DocxPackage, Promise<DocumentProperties>>()
const loaded = new WeakMap<DocxPackage, DocumentProperties>()

// The package's properties, read at the first call.
export function documentProperties(pkg: DocxPackage): Promise<DocumentProperties> {
	let promise = loading.get(pkg)

	if (promise === undefined) {
		promise = readProperties(pkg).then(properties => {
			loaded.set(pkg, properties)

			return properties
		})
		loading.set(pkg, promise)
	}

	return promise
}

// The package's properties when documentProperties has read them.
export function loadedProperties(pkg: DocxPackage): DocumentProperties | undefined {
	return loaded.get(pkg)
}

async function readProperties(pkg: DocxPackage): Promise<DocumentProperties> {
	const [core, app, custom] = await Promise.all([
		readPart(pkg, corePropertiesPart(pkg.opc), readCore),
		readPart(pkg, packagePart(pkg, "extended-properties"), readApp),
		readPart(pkg, packagePart(pkg, "custom-properties"), readCustom)
	])

	return { core: core ?? NO_PROPERTIES.core, app: app ?? NO_PROPERTIES.app, custom: custom ?? NO_PROPERTIES.custom }
}

async function packagePart(pkg: DocxPackage, kind: string): Promise<string | undefined> {
	const relationships = await pkg.relationships("")
	const found = relationships.all.find(
		relationship => !relationship.external && relationship.partName !== undefined && relationshipKind(relationship.type) === kind
	)

	return found?.partName !== undefined && pkg.has(found.partName) ? found.partName : undefined
}

async function readPart<T>(pkg: DocxPackage, name: Promise<string | undefined>, read: (xml: XmlDocument) => T): Promise<T | undefined> {
	try {
		const part = await name

		// Parsed on its own, not through the package's shared parses: only the values are kept.
		return part === undefined ? undefined : read(await pkg.opc.xml(part))
	} catch (error) {
		if (error instanceof XmlError || error instanceof OpcError || error instanceof ZipError) return undefined

		throw error
	}
}

function readCore(xml: XmlDocument): Map<string, PropertyValue> {
	const out = new Map<string, PropertyValue>()
	const root = xml.documentElement()

	for (let child = xml.firstChildElement(root); child >= 0; child = xml.nextSiblingElement(child)) {
		const name = xml.localName(child).toLowerCase()

		if (out.has(name)) continue

		const text = xml.textContent(child).trim()

		if (DATE_PROPERTIES.has(name)) {
			const date = new Date(text)

			if (text !== "" && !Number.isNaN(date.getTime())) out.set(name, { kind: "date", date })
		} else {
			out.set(name, { kind: "text", text })
		}
	}

	return out
}

function readApp(xml: XmlDocument): Map<string, PropertyValue> {
	const out = new Map<string, PropertyValue>()
	const root = xml.documentElement()

	for (let child = xml.firstChildElement(root); child >= 0; child = xml.nextSiblingElement(child)) {
		const name = xml.localName(child).toLowerCase()

		// Vectors (HeadingPairs, TitlesOfParts) and blobs are no field's.
		if (out.has(name) || xml.firstChildElement(child) >= 0) continue

		const text = xml.textContent(child).trim()
		const value = Number(text)

		out.set(
			name,
			text !== "" && /^-?\d+$/.test(text) && Number.isSafeInteger(value) ? { kind: "number", value } : { kind: "text", text }
		)
	}

	return out
}

function readCustom(xml: XmlDocument): Map<string, PropertyValue> {
	const out = new Map<string, PropertyValue>()
	const root = xml.documentElement()

	for (let property = xml.firstChildElement(root); property >= 0; property = xml.nextSiblingElement(property)) {
		const name = xml.attribute(property, "name")?.trim().toLowerCase()
		const typed = xml.firstChildElement(property)

		if (name === undefined || name === "" || typed < 0 || out.has(name)) continue

		const value = variantValue(xml.localName(typed), xml.textContent(typed))

		if (value !== undefined) out.set(name, value)
	}

	return out
}

// A custom property's value by its variant type (ECMA-376 Part 1 §22.4): text, numbers, dates and booleans;
// vectors, arrays and blobs are none.
function variantValue(type: string, raw: string): PropertyValue | undefined {
	const text = raw.trim()

	switch (type) {
		case "lpwstr":
		case "lpstr":
		case "bstr":
			return { kind: "text", text: raw }
		case "i1":
		case "i2":
		case "i4":
		case "i8":
		case "int":
		case "ui1":
		case "ui2":
		case "ui4":
		case "ui8":
		case "uint":
		case "r4":
		case "r8":
		case "decimal": {
			const value = Number(text)

			return text === "" || !Number.isFinite(value) ? undefined : { kind: "number", value }
		}
		case "bool":
			return { kind: "bool", value: text === "true" || text === "1" }
		case "filetime":
		case "date": {
			const date = new Date(text)

			return text === "" || Number.isNaN(date.getTime()) ? undefined : { kind: "date", date }
		}
		default:
			return undefined
	}
}
