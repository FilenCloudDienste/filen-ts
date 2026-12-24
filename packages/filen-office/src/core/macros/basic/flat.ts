import { OdfNs } from "../../odf/namespaces"
import { Namespaces, escapeAttribute, escapeText, encodeUtf8, type XmlDocument } from "../../xml"

// LibreOffice Basic in a flat XML OpenDocument file (.fodp, .fodt, .fods; office:document). There is no package to
// hold Basic/ parts: office:scripts holds an office:script of language ooo:Basic whose ooo:libraries list each
// library, an embedded one (ooo:library-embedded) with its ooo:module elements and their ooo:source-code, a linked one
// (ooo:library-linked) by reference. flatBasicParts writes them as the Basic/ parts a package holds (script-lc.xml,
// <Lib>/script-lb.xml, <Lib>/<Module>.xml), which basic/odf.ts reads: a flat document's macros are found, listed and
// refused exactly as a package's are.
//
// Every byte is attacker data. Nothing is checked here beyond what a path needs: a library or module whose name is no
// safe path segment, or a second one under the same name, is still listed in its index, so the reader refuses the
// project (unreadable, never "none") instead of this quietly dropping it. The one case with no parts at all is a
// document whose libraries are all embedded, safely named and without a single child element: LibreOffice writes its
// default library so into documents that never held a macro, and writes no Basic/ entries for them in a package.

const LIBRARY_NS = "http://openoffice.org/2000/library"
const MODULE_NS = "http://openoffice.org/2000/script"
const DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>\n'

export interface FlatBasicPart {
	// The package path (Basic/...).
	readonly path: string
	readonly bytes: Uint8Array
}

// Bytes a flat document must contain to hold a Basic library: a cheap test before it is parsed for them.
export const FLAT_BASIC_MARKERS: readonly Uint8Array[] = [encodeUtf8("library-embedded"), encodeUtf8("library-linked")]

function children(document: XmlDocument, node: number): number[] {
	const out: number[] = []

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
		out.push(child)
	}

	return out
}

// A name that can be a path segment as it is.
function safeSegment(name: string): boolean {
	return name !== "" && name !== "." && name !== ".." && !name.includes("/") && !name.includes("\\")
}

// script:language="ooo:Basic", its prefix resolved where it is used (an undeclared "ooo" taken as LibreOffice's, so a
// sloppy declaration never hides a library).
function isBasic(namespaces: Namespaces, script: number): boolean {
	const language = namespaces.attribute(script, OdfNs.script, "language")
	const colon = language?.indexOf(":") ?? -1

	if (language === undefined || colon <= 0 || language.slice(colon + 1) !== "Basic") {
		return false
	}

	const prefix = language.slice(0, colon)
	const uri = namespaces.uri(script, prefix)

	return uri === OdfNs.ooo || (uri === undefined && prefix === "ooo")
}

// The Basic/ parts of the office:scripts element `scripts`, in document order; empty when it holds no Basic library,
// or only empty embedded ones.
export function flatBasicParts(document: XmlDocument, scripts: number, namespaces = new Namespaces(document)): FlatBasicPart[] {
	const parts: FlatBasicPart[] = []
	const paths = new Set<string>()
	let index = ""
	let content = false

	const add = (path: string, xml: string): void => {
		// Paths compare as the reader's names do; a second library or module of one name is refused by its index.
		const key = path.toLowerCase()

		if (!paths.has(key)) {
			paths.add(key)
			parts.push({ path, bytes: encodeUtf8(DECLARATION + xml) })
		}
	}

	for (const script of children(document, scripts)) {
		if (!namespaces.is(script, OdfNs.office, "script") || !isBasic(namespaces, script)) {
			continue
		}

		for (const list of children(document, script)) {
			if (!namespaces.is(list, OdfNs.ooo, "libraries")) {
				continue
			}

			for (const library of children(document, list)) {
				const embedded = namespaces.is(library, OdfNs.ooo, "library-embedded")

				if (!embedded && !namespaces.is(library, OdfNs.ooo, "library-linked")) {
					continue
				}

				const name = namespaces.attribute(library, OdfNs.ooo, "name") ?? ""

				index += ` <library:library library:name="${escapeAttribute(name)}" library:link="${embedded ? "false" : "true"}"/>\n`

				if (!embedded || !safeSegment(name)) {
					content = true

					continue
				}

				content ||= document.firstChildElement(library) >= 0

				const readOnly = namespaces.attribute(library, OdfNs.ooo, "readonly") ?? "false"
				let elements = ""

				for (const module of children(document, library)) {
					if (!namespaces.is(module, OdfNs.ooo, "module")) {
						continue
					}

					const moduleName = namespaces.attribute(module, OdfNs.ooo, "name") ?? ""

					elements += ` <library:element library:name="${escapeAttribute(moduleName)}"/>\n`

					if (!safeSegment(moduleName)) {
						continue
					}

					let source = ""

					for (const code of children(document, module)) {
						if (namespaces.is(code, OdfNs.ooo, "source-code")) {
							source += document.textContent(code)
						}
					}

					add(
						`Basic/${name}/${moduleName}.xml`,
						`<script:module xmlns:script="${MODULE_NS}" script:name="${escapeAttribute(moduleName)}" script:language="StarBasic">${escapeText(source)}</script:module>`
					)
				}

				add(
					`Basic/${name}/script-lb.xml`,
					`<library:library xmlns:library="${LIBRARY_NS}" library:name="${escapeAttribute(name)}" library:readonly="${escapeAttribute(readOnly)}" library:passwordprotected="false">\n${elements}</library:library>`
				)
			}
		}
	}

	if (!content) {
		return []
	}

	add("Basic/script-lc.xml", `<library:libraries xmlns:library="${LIBRARY_NS}">\n${index}</library:libraries>`)

	return parts
}
