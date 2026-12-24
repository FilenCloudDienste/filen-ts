import type { ZipArchive, ZipEntry } from "../opc/index"
import { escapeAttribute, encodeUtf8, Namespaces, parseXml } from "../xml/index"
import { OdfError } from "./errors"
import { OdfNs } from "./namespaces"
import { canonicalAttributes, elementName } from "./tree"

// Argon2id costs (LibreOffice's loext:argon2-* attributes on manifest:key-derivation).
export interface OdfArgon2Costs {
	readonly iterations: number
	// KiB.
	readonly memory: number
	readonly lanes: number
}

// How one entry is encrypted (ODF 1.3 Part 2 §4.8–§4.12). Binary values stay base64, as the manifest has them.
export interface OdfEntryEncryption {
	readonly checksumType: string | undefined
	readonly checksum?: string
	readonly algorithm: string | undefined
	readonly initialisationVector?: string
	readonly keyDerivation: string | undefined
	readonly keySize?: number
	readonly iterationCount?: number
	readonly salt?: string
	readonly argon2?: OdfArgon2Costs
	readonly startKeyGeneration: string | undefined
	readonly startKeySize?: number
}

export interface OdfManifestEntry {
	readonly fullPath: string
	readonly mediaType: string
	readonly version: string | undefined
	readonly preferredViewMode: string | undefined
	// manifest:size: the plain size of an encrypted entry.
	readonly size: number | undefined
	readonly encryption: OdfEntryEncryption | undefined
}

export interface OdfManifest {
	readonly version: string | undefined
	readonly entries: readonly OdfManifestEntry[]
	// manifest:keyinfo (§4.15): the package is encrypted with OpenPGP keys.
	readonly keyInfo: boolean
}

export const MANIFEST_PATH = "META-INF/manifest.xml"
// A package at the zip's entry limit, every entry encrypted, has a manifest of about 18 MB.
const MAX_MANIFEST = 32 * 1024 * 1024
// The one stream of a package encrypted as a whole (LibreOffice's ODF 1.4 Extended).
export const ENCRYPTED_PACKAGE = "encrypted-package"

function intAttribute(value: string | undefined): number | undefined {
	if (value === undefined || !/^\d+$/.test(value)) return undefined

	const number = Number(value)

	return Number.isSafeInteger(number) ? number : undefined
}

function entryEncryption(
	data: ReadonlyMap<string, string>,
	algorithm: ReadonlyMap<string, string> | undefined,
	keyDerivation: ReadonlyMap<string, string> | undefined,
	startKeyGeneration: ReadonlyMap<string, string> | undefined
): OdfEntryEncryption {
	const checksum = data.get("manifest:checksum")
	const initialisationVector = algorithm?.get("manifest:initialisation-vector")
	const keySize = intAttribute(keyDerivation?.get("manifest:key-size"))
	const iterationCount = intAttribute(keyDerivation?.get("manifest:iteration-count"))
	const salt = keyDerivation?.get("manifest:salt")
	const startKeySize = intAttribute(startKeyGeneration?.get("manifest:key-size"))
	const iterations = intAttribute(keyDerivation?.get("loext:argon2-iterations"))
	const memory = intAttribute(keyDerivation?.get("loext:argon2-memory"))
	const lanes = intAttribute(keyDerivation?.get("loext:argon2-lanes"))

	return {
		checksumType: data.get("manifest:checksum-type"),
		...(checksum === undefined ? {} : { checksum }),
		algorithm: algorithm?.get("manifest:algorithm-name"),
		...(initialisationVector === undefined ? {} : { initialisationVector }),
		keyDerivation: keyDerivation?.get("manifest:key-derivation-name"),
		...(keySize === undefined ? {} : { keySize }),
		...(iterationCount === undefined ? {} : { iterationCount }),
		...(salt === undefined ? {} : { salt }),
		...(iterations === undefined || memory === undefined || lanes === undefined ? {} : { argon2: { iterations, memory, lanes } }),
		startKeyGeneration: startKeyGeneration?.get("manifest:start-key-generation-name"),
		...(startKeySize === undefined ? {} : { startKeySize })
	}
}

// Reads META-INF/manifest.xml. Unknown elements and attributes are ignored, as §4 permits foreign markup.
export function parseManifest(bytes: Uint8Array): OdfManifest {
	const document = parseXml(bytes)
	const namespaces = new Namespaces(document)
	const root = document.documentElement()

	if (root < 0 || elementName(document, namespaces, root) !== "manifest:manifest") {
		throw new OdfError("invalidPackage", "META-INF/manifest.xml has no manifest:manifest root")
	}

	const entries: OdfManifestEntry[] = []
	let keyInfo = false

	for (let node = document.firstChildElement(root); node >= 0; node = document.nextSiblingElement(node)) {
		const name = elementName(document, namespaces, node)

		if (name === "manifest:keyinfo") {
			keyInfo = true

			continue
		}

		if (name !== "manifest:file-entry") continue

		const attributes = canonicalAttributes(document, namespaces, node)
		const fullPath = attributes.get("manifest:full-path")

		if (fullPath === undefined) continue

		let encryption: OdfEntryEncryption | undefined

		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
			if (elementName(document, namespaces, child) !== "manifest:encryption-data") continue

			const data = canonicalAttributes(document, namespaces, child)
			let algorithm: ReadonlyMap<string, string> | undefined
			let keyDerivation: ReadonlyMap<string, string> | undefined
			let startKeyGeneration: ReadonlyMap<string, string> | undefined

			for (let part = document.firstChildElement(child); part >= 0; part = document.nextSiblingElement(part)) {
				switch (elementName(document, namespaces, part)) {
					case "manifest:algorithm":
						algorithm = canonicalAttributes(document, namespaces, part)
						break
					case "manifest:key-derivation":
						keyDerivation = canonicalAttributes(document, namespaces, part)
						break
					case "manifest:start-key-generation":
						startKeyGeneration = canonicalAttributes(document, namespaces, part)
						break
				}
			}

			encryption = entryEncryption(data, algorithm, keyDerivation, startKeyGeneration)
		}

		entries.push({
			fullPath,
			mediaType: attributes.get("manifest:media-type") ?? "",
			version: attributes.get("manifest:version"),
			preferredViewMode: attributes.get("manifest:preferred-view-mode"),
			size: intAttribute(attributes.get("manifest:size")),
			encryption
		})
	}

	return { version: canonicalAttributes(document, namespaces, root).get("manifest:version"), entries, keyInfo }
}

// The manifest in `entry` of `archive`, refused by its declared size before it is inflated: it is read whole and parsed
// in one go, also of a file opened under wide zip limits.
export async function readManifest(archive: ZipArchive, entry: ZipEntry): Promise<OdfManifest> {
	if (entry.uncompressedSize > MAX_MANIFEST) throw new OdfError("tooLarge", `${entry.name} is over the size read`)

	return parseManifest(await archive.read(entry))
}

export interface ManifestEntryInit {
	readonly fullPath: string
	readonly mediaType: string
	// Written on the root entry ("/") only, as ODF 1.2+ producers do.
	readonly version?: string
	readonly preferredViewMode?: string
}

// META-INF/manifest.xml for an unencrypted package (Part 2 §4). Encrypted entries are never written.
export function writeManifest(version: string, entries: readonly ManifestEntryInit[]): Uint8Array {
	let xml = `<?xml version="1.0" encoding="UTF-8"?>\n<manifest:manifest xmlns:manifest="${OdfNs.manifest}" manifest:version="${escapeAttribute(version)}">\n`

	for (const entry of entries) {
		xml += ` <manifest:file-entry manifest:full-path="${escapeAttribute(entry.fullPath)}"`

		if (entry.version !== undefined) xml += ` manifest:version="${escapeAttribute(entry.version)}"`

		xml += ` manifest:media-type="${escapeAttribute(entry.mediaType)}"`

		if (entry.preferredViewMode !== undefined) xml += ` manifest:preferred-view-mode="${escapeAttribute(entry.preferredViewMode)}"`

		xml += "/>\n"
	}

	return encodeUtf8(`${xml}</manifest:manifest>\n`)
}
