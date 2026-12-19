import { unzipSync, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { decodeUtf8, encodeUtf8 } from "../core/xml/index"
import type { SheetOpenOptions, SheetSessionApi } from "../core/sheet/protocol"
import { inThreadSheetHost } from "../dom/sheet/host"
import { odsBytes, table } from "./odsFixtures"
import { buildFixture, cells, changeOf, IMMEDIATE, openFixture, savedBytes } from "./sheetSessionFixtures"
import { text } from "./zipBuilder"
import { ZIP_ENTRY_TIME } from "./zipTime"

// A digitally signed workbook opens view-only ("signed"); the user may choose to edit it anyway, and the first save
// that changes it drops the package's signatures (they would no longer verify), as Excel and LibreOffice do.

const SIGNATURE_TYPES = "http://schemas.openxmlformats.org/package/2006/relationships/digital-signature"

function signedXlsx(): Uint8Array {
	const files: Record<string, Uint8Array> = unzipSync(
		buildFixture({ sheets: [{ name: "One", body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>' }] })
	)
	const edit = (name: string, transform: (xml: string) => string): void => {
		const part = files[name]

		if (part === undefined) throw new Error(`no ${name}`)

		files[name] = encodeUtf8(transform(decodeUtf8(part)))
	}

	edit("_rels/.rels", xml =>
		xml.replace(
			"</Relationships>",
			`<Relationship Id="rIdSig" Type="${SIGNATURE_TYPES}/origin" Target="_xmlsignatures/origin.sigs"/></Relationships>`
		)
	)
	edit("[Content_Types].xml", xml =>
		xml.replace(
			"</Types>",
			'<Default Extension="sigs" ContentType="application/vnd.openxmlformats-package.digital-signature-origin"/>' +
				'<Default Extension="cer" ContentType="application/vnd.openxmlformats-package.digital-signature-certificate"/>' +
				'<Override PartName="/_xmlsignatures/sig1.xml" ContentType="application/vnd.openxmlformats-package.digital-signature-xmlsignature+xml"/></Types>'
		)
	)
	files["_xmlsignatures/origin.sigs"] = new Uint8Array(0)
	files["_xmlsignatures/_rels/origin.sigs.rels"] = encodeUtf8(
		`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${SIGNATURE_TYPES}/signature" Target="sig1.xml"/></Relationships>`
	)
	files["_xmlsignatures/sig1.xml"] = encodeUtf8(
		'<?xml version="1.0" encoding="UTF-8"?><Signature xmlns="http://www.w3.org/2000/09/xmldsig#" Id="idPackageSignature"/>'
	)
	files["_xmlsignatures/_rels/sig1.xml.rels"] = encodeUtf8(
		`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${SIGNATURE_TYPES}/certificate" Target="cert1.cer"/></Relationships>`
	)
	files["_xmlsignatures/cert1.cer"] = new Uint8Array([48, 3, 2, 1, 0])

	return new Uint8Array(zipSync(files, { mtime: ZIP_ENTRY_TIME }))
}

async function setA1(session: SheetSessionApi, sheet: number, value: string): Promise<void> {
	changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 0, value]]) }))
}

describe("a digitally signed xlsx", () => {
	it("opens view-only for its signatures unless the user chose to edit it", async () => {
		const signed = signedXlsx()
		const viewed = await openFixture(signed)

		expect(viewed.info.writability).toEqual({ state: "viewOnly", reason: "signed" })

		const refused = await viewed.session.command({ type: "cells.set", sheet: viewed.info.sheets[0]!.id, cells: cells([[0, 0, "2"]]) })

		expect(refused.ok ? null : refused.refusal).toEqual({ reason: "readOnly", detail: "signed" })
		viewed.session.close()

		const edited = await openFixture(signed, { editSigned: true })

		expect(edited.info.writability).toEqual({ state: "unproven" })
		expect(await edited.session.intent()).toEqual({ state: "writable" })
		edited.session.close()
	})

	it("drops the signature origin, signatures and certificates with the first save that changes it", async () => {
		const { session, info } = await openFixture(signedXlsx(), { editSigned: true })

		await session.intent()
		await setA1(session, info.sheets[0]!.id, "2")

		const saved = await savedBytes(session)
		const files = unzipSync(saved)

		session.close()

		expect(Object.keys(files).filter(name => name.startsWith("_xmlsignatures/"))).toEqual([])
		expect(decodeUtf8(files["_rels/.rels"]!)).not.toContain("digital-signature")
		expect(decodeUtf8(files["_rels/.rels"]!)).toContain("officeDocument")
		expect(decodeUtf8(files["[Content_Types].xml"]!)).not.toContain("/_xmlsignatures/sig1.xml")

		// Read back: no longer signed, editable without the choice, the edit kept.
		const reopened = await openFixture(saved)

		expect(reopened.info.writability).toEqual({ state: "unproven" })
		expect(await reopened.session.intent()).toEqual({ state: "writable" })
		reopened.session.close()
		expect(decodeUtf8(files["xl/worksheets/sheet1.xml"]!)).toContain("<v>2</v>")
	})

	it("keeps the signatures when every edit was undone", async () => {
		const source = signedXlsx()
		const { session, info } = await openFixture(source, { editSigned: true })

		await session.intent()
		await setA1(session, info.sheets[0]!.id, "2")
		changeOf(await session.undo())

		const files = unzipSync(await savedBytes(session))

		session.close()
		expect(
			Object.keys(files)
				.filter(name => name.startsWith("_xmlsignatures/"))
				.sort()
		).toEqual([
			"_xmlsignatures/_rels/origin.sigs.rels",
			"_xmlsignatures/_rels/sig1.xml.rels",
			"_xmlsignatures/cert1.cer",
			"_xmlsignatures/origin.sigs",
			"_xmlsignatures/sig1.xml"
		])
		expect(decodeUtf8(files["_rels/.rels"]!)).toContain("digital-signature/origin")
	})
})

const ODF_SIGNATURES =
	'<?xml version="1.0" encoding="UTF-8"?><document-signatures xmlns="urn:oasis:names:tc:opendocument:xmlns:digitalsignature:1.0"/>'

async function openOds(bytes: Uint8Array, options: Partial<SheetOpenOptions> = {}) {
	const result = await inThreadSheetHost().open(bytes.slice(), { kind: "ods", slicing: IMMEDIATE, ...options }, () => undefined)

	if (result.kind !== "opened") throw new Error(result.kind === "failed" ? result.message : result.kind)

	return result
}

describe("a digitally signed OpenDocument spreadsheet", () => {
	const signed = odsBytes({
		body: table("One", '<table:table-row><table:table-cell office:value-type="float" office:value="1"/></table:table-row>'),
		extra: [{ name: "META-INF/documentsignatures.xml", data: text(ODF_SIGNATURES) }]
	})

	it("opens view-only unless the user chose to edit it, whose save drops the signatures", async () => {
		const viewed = await openOds(signed)

		expect(viewed.info.writability).toEqual({ state: "viewOnly", reason: "signed" })
		viewed.session.close()

		const { session, info } = await openOds(signed, { editSigned: true })

		expect(info.writability).toEqual({ state: "unproven" })
		expect(await session.intent()).toEqual({ state: "writable" })
		await setA1(session, info.sheets[0]!.id, "2")

		const saved = await savedBytes(session)
		const files = unzipSync(saved)

		session.close()
		expect(files["META-INF/documentsignatures.xml"]).toBeUndefined()
		expect(decodeUtf8(files["META-INF/manifest.xml"]!)).not.toContain("documentsignatures")

		const reopened = await openOds(saved)

		expect(reopened.info.writability).toEqual({ state: "unproven" })
		reopened.session.close()
	})
})
