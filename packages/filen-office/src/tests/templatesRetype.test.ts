import { readFileSync } from "node:fs"
import { join } from "node:path"
import { unzipSync, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { blankDocx } from "../core/templates/docx"
import { blankOdt } from "../core/templates/odt"
import { blankOds } from "../core/templates/ods"
import { blankPptx } from "../core/templates/pptx"
import { blankXlsx } from "../core/templates/xlsx"
import { retypePackage } from "../core/templates/retype"
import { openDocxPackage } from "../core/docx/package"
import { unlockOdfPackage } from "../core/odf/crypto"
import { bytesSource } from "../core/opc/index"
import { decodeUtf8, encodeUtf8 } from "../core/xml/index"

// New from template and Save as template: the package with only the type that says which it is changed.

const WORD_DOCUMENT = "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"
const WORD_TEMPLATE = "application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml"

function parts(bytes: Uint8Array): Record<string, Uint8Array> {
	return unzipSync(bytes)
}

function text(bytes: Uint8Array, name: string): string {
	const part = parts(bytes)[name]

	if (part === undefined) throw new Error(`no ${name}`)

	return decodeUtf8(part)
}

// The first local file header (APPNOTE 4.3.7): name, method and extra-field length.
function firstEntry(bytes: Uint8Array): { name: string; method: number; extra: number } {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
	const nameLength = view.getUint16(26, true)

	return {
		name: decodeUtf8(bytes.subarray(30, 30 + nameLength)),
		method: view.getUint16(8, true),
		extra: view.getUint16(28, true)
	}
}

function withPart(bytes: Uint8Array, name: string, content: string): Uint8Array {
	return zipSync({ ...parts(bytes), [name]: encodeUtf8(content) })
}

// LibreOffice 25.8 files under the password "filen": "aes-gcm" is the whole package as one stream, "aes-cbc" each
// stream encrypted on its own.
function encryptedOdt(name: "aes-gcm" | "aes-cbc"): Uint8Array {
	return new Uint8Array(readFileSync(join(import.meta.dirname, "fixtures", "odt", `encrypted-${name}.odt`)))
}

describe("retypePackage, Office Open XML", () => {
	it("saves a .docx as a .dotx and makes a .docx from it again, every other part unchanged", async () => {
		const document = await blankDocx({ locale: "en-US" })
		const template = await retypePackage(document, "template")

		expect(template?.extension).toBe("dotx")
		expect(template?.unchanged).toBe(false)
		expect(text(template?.bytes ?? new Uint8Array(), "[Content_Types].xml")).toContain(WORD_TEMPLATE)
		expect(text(template?.bytes ?? new Uint8Array(), "[Content_Types].xml")).not.toContain(WORD_DOCUMENT)

		const opened = await openDocxPackage(bytesSource(template?.bytes ?? new Uint8Array()))

		expect(opened.ok && opened.package.facts.template).toBe(true)

		const original = parts(document)
		const saved = parts(template?.bytes ?? new Uint8Array())

		for (const [name, bytes] of Object.entries(original)) if (name !== "[Content_Types].xml") expect(saved[name]).toEqual(bytes)

		const again = await retypePackage(template?.bytes ?? new Uint8Array(), "document")

		expect(again?.extension).toBe("docx")
		expect(text(again?.bytes ?? new Uint8Array(), "[Content_Types].xml")).toContain(WORD_DOCUMENT)

		const reopened = await openDocxPackage(bytesSource(again?.bytes ?? new Uint8Array()))

		expect(reopened.ok && reopened.package.facts.template).toBe(false)
		expect(reopened.ok && reopened.package.facts.variant).toBe("docx")
	})

	it("hands a package that already has the role back as it is", async () => {
		const document = await blankDocx({ locale: "en-US" })
		const same = await retypePackage(document, "document")

		expect(same).toEqual({ bytes: document, extension: "docx", unchanged: true })
	})

	it("keeps a macro-enabled document macro-enabled (.docm and .dotm)", async () => {
		const document = await blankDocx({ locale: "en-US" })
		const types = text(document, "[Content_Types].xml").replace(WORD_DOCUMENT, "application/vnd.ms-word.document.macroEnabled.main+xml")
		const docm = withPart(document, "[Content_Types].xml", types)
		const template = await retypePackage(docm, "template")

		expect(template?.extension).toBe("dotm")
		expect(text(template?.bytes ?? new Uint8Array(), "[Content_Types].xml")).toContain(
			"application/vnd.ms-word.template.macroEnabledTemplate.main+xml"
		)

		// Media types compare case-insensitively: a lowercased one is recognised.
		const lowered = withPart(document, "[Content_Types].xml", types.replace("macroEnabled", "macroenabled"))

		expect((await retypePackage(lowered, "template"))?.extension).toBe("dotm")
	})

	it("retypes a main part typed by a Default with an Override, the other parts keeping the Default", async () => {
		const document = await blankDocx({ locale: "en-US" })
		const types = text(document, "[Content_Types].xml")
		const mainOverride = /<Override PartName="\/word\/document\.xml"[^>]*\/>/u.exec(types)?.[0]

		expect(mainOverride).toBeDefined()

		const byDefault = withPart(
			document,
			"[Content_Types].xml",
			types
				.replace(mainOverride ?? "", "")
				.replace(/<Default Extension="xml" ContentType="[^"]*"\/>/u, `<Default Extension="xml" ContentType="${WORD_DOCUMENT}"/>`)
		)
		const template = await retypePackage(byDefault, "template")
		const retyped = text(template?.bytes ?? new Uint8Array(), "[Content_Types].xml")

		expect(template?.extension).toBe("dotx")
		expect(retyped).toContain(`<Default Extension="xml" ContentType="${WORD_DOCUMENT}"/>`)
		expect(retyped).toMatch(
			new RegExp(
				`<Override PartName="/word/document\\.xml" ContentType="${WORD_TEMPLATE.replaceAll(".", "\\.").replaceAll("+", "\\+")}"/>`,
				"u"
			)
		)
	})

	it("retypes workbooks and presentations the same way", async () => {
		const workbook = await retypePackage(await blankXlsx({ locale: "en-US", sheetName: "Sheet1" }), "template")

		expect(workbook?.extension).toBe("xltx")
		expect(text(workbook?.bytes ?? new Uint8Array(), "[Content_Types].xml")).toContain(
			"application/vnd.openxmlformats-officedocument.spreadsheetml.template.main+xml"
		)

		const deck = await retypePackage(await blankPptx({ locale: "en-US" }), "template")

		expect(deck?.extension).toBe("potx")
	})

	it("leaves a signed package's signatures out: they cover the content type that changes", async () => {
		const document = await blankDocx({ locale: "en-US" })
		const origin = "http://schemas.openxmlformats.org/package/2006/relationships/digital-signature/origin"
		const signature = "http://schemas.openxmlformats.org/package/2006/relationships/digital-signature/signature"
		const signed = zipSync({
			...parts(document),
			"[Content_Types].xml": encodeUtf8(
				text(document, "[Content_Types].xml")
					.replace(
						"<Default ",
						'<Default Extension="sigs" ContentType="application/vnd.openxmlformats-package.digital-signature-origin"/><Default '
					)
					.replace(
						"</Types>",
						'<Override PartName="/_xmlsignatures/sig1.xml" ContentType="application/vnd.openxmlformats-package.digital-signature-xmlsignature+xml"/></Types>'
					)
			),
			"_rels/.rels": encodeUtf8(
				text(document, "_rels/.rels").replace(
					"</Relationships>",
					`<Relationship Id="rIdSig" Type="${origin}" Target="_xmlsignatures/origin.sigs"/></Relationships>`
				)
			),
			"_xmlsignatures/origin.sigs": new Uint8Array(),
			"_xmlsignatures/_rels/origin.sigs.rels": encodeUtf8(
				`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${signature}" Target="sig1.xml"/></Relationships>`
			),
			"_xmlsignatures/sig1.xml": encodeUtf8('<Signature xmlns="http://www.w3.org/2000/09/xmldsig#"/>')
		})

		const before = await openDocxPackage(bytesSource(signed))

		expect(before.ok && before.package.facts.signatures).toBe(1)

		const template = await retypePackage(signed, "template")
		const bytes = template?.bytes ?? new Uint8Array()
		const names = Object.keys(parts(bytes))

		expect(template?.extension).toBe("dotx")
		expect(names.filter(name => name.startsWith("_xmlsignatures/"))).toEqual([])
		expect(text(bytes, "_rels/.rels")).not.toContain(origin)
		expect(text(bytes, "_rels/.rels")).toContain("officeDocument")
		expect(text(bytes, "[Content_Types].xml")).not.toContain("digital-signature")
		expect(text(bytes, "[Content_Types].xml")).toContain(WORD_TEMPLATE)

		const opened = await openDocxPackage(bytesSource(bytes))

		expect(opened.ok && opened.package.facts.signatures).toBe(0)
		expect(opened.ok && opened.package.facts.template).toBe(true)

		// Every part but the signatures, [Content_Types].xml and _rels/.rels is unchanged.
		const saved = parts(bytes)

		for (const [name, part] of Object.entries(parts(document)))
			if (name !== "[Content_Types].xml" && name !== "_rels/.rels") expect(saved[name]).toEqual(part)
	})

	it("refuses what is not a package it knows", async () => {
		expect(await retypePackage(encodeUtf8("{\\rtf1 hello}"), "template")).toBeUndefined()
		expect(await retypePackage(zipSync({ "a.txt": encodeUtf8("a") }), "template")).toBeUndefined()
	})
})

describe("retypePackage, OpenDocument", () => {
	it("saves an .odt as an .ott: the mimetype stream first, stored, and the manifest's root entry retyped", async () => {
		const document = await blankOdt({ locale: "en-US" })
		const template = await retypePackage(document, "template")
		const bytes = template?.bytes ?? new Uint8Array()

		expect(template?.extension).toBe("ott")
		expect(text(bytes, "mimetype")).toBe("application/vnd.oasis.opendocument.text-template")
		expect(firstEntry(bytes)).toEqual({ name: "mimetype", method: 0, extra: 0 })
		expect(text(bytes, "META-INF/manifest.xml")).toContain('manifest:media-type="application/vnd.oasis.opendocument.text-template"')
		expect(text(bytes, "content.xml")).toBe(text(document, "content.xml"))

		const again = await retypePackage(bytes, "document")

		expect(again?.extension).toBe("odt")
		expect(text(again?.bytes ?? new Uint8Array(), "mimetype")).toBe("application/vnd.oasis.opendocument.text")
		expect(text(again?.bytes ?? new Uint8Array(), "META-INF/manifest.xml")).toBe(text(document, "META-INF/manifest.xml"))
	})

	it("retypes the manifest under whatever prefix it binds", async () => {
		const document = await blankOdt({ locale: "en-US" })
		const manifest = text(document, "META-INF/manifest.xml")
			.replaceAll(/(<\/?|\s)manifest:/gu, "$1m:")
			.replace("xmlns:manifest=", "xmlns:m=")
		const template = await retypePackage(withPart(document, "META-INF/manifest.xml", manifest), "template")

		expect(text(template?.bytes ?? new Uint8Array(), "META-INF/manifest.xml")).toContain(
			'm:media-type="application/vnd.oasis.opendocument.text-template"'
		)
	})

	it("leaves a signed package's document signatures out: they cover the manifest and mimetype", async () => {
		const document = await blankOdt({ locale: "en-US" })
		const manifest = text(document, "META-INF/manifest.xml").replace(
			"</manifest:manifest>",
			'<manifest:file-entry manifest:full-path="META-INF/documentsignatures.xml" manifest:media-type=""/></manifest:manifest>'
		)
		const signed = zipSync({
			...parts(document),
			"META-INF/manifest.xml": encodeUtf8(manifest),
			"META-INF/documentsignatures.xml": encodeUtf8(
				'<document-signatures xmlns="urn:oasis:names:tc:opendocument:xmlns:digitalsignature:1.0"/>'
			)
		})
		const template = await retypePackage(signed, "template")
		const bytes = template?.bytes ?? new Uint8Array()

		expect(template?.extension).toBe("ott")
		expect(parts(bytes)["META-INF/documentsignatures.xml"]).toBeUndefined()
		expect(text(bytes, "META-INF/manifest.xml")).not.toContain("documentsignatures")
		expect(text(bytes, "META-INF/manifest.xml")).toContain('manifest:media-type="application/vnd.oasis.opendocument.text-template"')
		expect(text(bytes, "content.xml")).toBe(text(document, "content.xml"))
	})

	it("leaves a signed package's macro signatures out: they cover the manifest", async () => {
		const template = await retypePackage(await blankOdt({ locale: "en-US" }), "template")
		const source = template?.bytes ?? new Uint8Array()
		const manifest = text(source, "META-INF/manifest.xml").replace(
			"</manifest:manifest>",
			'<manifest:file-entry manifest:full-path="META-INF/macrosignatures.xml" manifest:media-type=""/></manifest:manifest>'
		)
		const signed = zipSync({
			...parts(source),
			"META-INF/manifest.xml": encodeUtf8(manifest),
			"META-INF/macrosignatures.xml": encodeUtf8(
				'<document-signatures xmlns="urn:oasis:names:tc:opendocument:xmlns:digitalsignature:1.0"/>'
			)
		})
		const document = await retypePackage(signed, "document")
		const bytes = document?.bytes ?? new Uint8Array()

		expect(document?.extension).toBe("odt")
		expect(parts(bytes)["META-INF/macrosignatures.xml"]).toBeUndefined()
		expect(text(bytes, "META-INF/manifest.xml")).not.toContain("macrosignatures")
		expect(text(bytes, "META-INF/manifest.xml")).toContain('manifest:media-type="application/vnd.oasis.opendocument.text"')
		expect(text(bytes, "content.xml")).toBe(text(source, "content.xml"))
	})

	it("refuses a package encrypted as a whole: the type inside it cannot change without the password", async () => {
		const sealed = encryptedOdt("aes-gcm")

		expect(await retypePackage(sealed, "template")).toBeUndefined()
		expect(await retypePackage(sealed, "document")).toEqual({ bytes: sealed, extension: "odt", unchanged: true })
	})

	it("retypes a package whose streams are encrypted one by one, and the password still opens it", async () => {
		const template = await retypePackage(encryptedOdt("aes-cbc"), "template")

		expect(template?.extension).toBe("ott")

		const unlocked = await unlockOdfPackage(bytesSource(template?.bytes ?? new Uint8Array()), "filen")

		if (!unlocked.ok) throw new Error(unlocked.message)

		expect(text(unlocked.bytes, "mimetype")).toBe("application/vnd.oasis.opendocument.text-template")
		expect(text(unlocked.bytes, "META-INF/manifest.xml")).toContain(
			'manifest:media-type="application/vnd.oasis.opendocument.text-template"'
		)
	})

	it("retypes a plain package that has a file named like the encrypted stream", async () => {
		const document = await blankOdt({ locale: "en-US" })
		const manifest = text(document, "META-INF/manifest.xml").replace(
			"</manifest:manifest>",
			'<manifest:file-entry manifest:full-path="encrypted-package" manifest:media-type=""/></manifest:manifest>'
		)
		const named = zipSync({
			...parts(document),
			"META-INF/manifest.xml": encodeUtf8(manifest),
			"encrypted-package": encodeUtf8("a")
		})

		expect((await retypePackage(named, "template"))?.extension).toBe("ott")
	})

	it("retypes spreadsheets too", async () => {
		const template = await retypePackage(await blankOds({ locale: "en-US", sheetName: "Sheet1" }), "template")

		expect(template?.extension).toBe("ots")
	})
})
