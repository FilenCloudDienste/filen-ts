import { describe, expect, it } from "vitest"
import { bytesSource } from "@filen/office/core/opc"
import { DocError } from "@filen/office/core/doc"
import { decodeUtf8, encodeUtf8, parseXml } from "@filen/office/core/xml"
import { convertDocToDocx, docxPackage, type DocConversionResult } from "../core/doc/toDocx/index"
import { CfbFile } from "../core/cfb/index"
import { parseNumbering } from "../core/docx/numbering/index"
import { openDocxPackage } from "../core/docx/package"
import { PropsStore } from "../core/docx/props/index"
import { parseStyles, PropertyResolver } from "../core/docx/styles/index"
import { legacyPasswordVerifier, readProtectionHash } from "../core/docx/protection/hash"
import { hashLegacyProtectionKey, verifyProtectionPassword } from "../dom/protection"
import { compatElements, settingsPart } from "../core/doc/toDocx/settings"
import { readDoc } from "../core/doc/read"
import { signatureBytes } from "../core/macros/ovba/signature"
import { buildDoc, lists, plc, prl, stsh, type DocSpec } from "./docFixtures"
import { docxBodyText, reopen } from "./docToDocxFixtures"

// Word binary documents converted to WordprocessingML: what each structure becomes, and that the package reads
// back through the docx reader with the same text.

async function convert(spec: DocSpec): Promise<DocConversionResult> {
	return convertDocToDocx(bytesSource(await buildDoc(spec)))
}

function part(result: DocConversionResult, name: string): string {
	const bytes = result.parts.get(name)

	if (bytes === undefined) throw new Error(`no ${name}`)

	// Every part is well-formed XML.
	parseXml(bytes)

	return decodeUtf8(bytes)
}

describe("Word binary to WordprocessingML", () => {
	it("writes direct character and paragraph formatting against the style", async () => {
		const result = await convert({
			pieces: [{ text: "plain bold\r" }],
			runs: [{ start: 6, end: 10, grpprl: prl.toggle(0x0835, 1) }],
			paragraphs: [{ end: 11, grpprl: prl.u8(0x2461, 1) }]
		})
		const document = part(result, "word/document.xml")

		expect(document).toContain('<w:jc w:val="center"/>')
		expect(document).toMatch(
			/<w:r><w:t xml:space="preserve">plain <\/w:t><\/w:r><w:r><w:rPr><w:b\/><\/w:rPr><w:t xml:space="preserve">bold<\/w:t><\/w:r>/u
		)
		expect(docxBodyText(await reopen(result))).toBe("plain bold")
	})

	it("writes a run's language as its tag, or as four hex digits when it has none", async () => {
		const result = await convert({
			pieces: [{ text: "uno dos tres\r" }],
			runs: [
				{ start: 0, end: 4, grpprl: prl.u16(0x4873, 0x2c0a) },
				{ start: 4, end: 8, grpprl: prl.u16(0x4873, 0x7c0a) },
				{ start: 8, end: 13, grpprl: prl.u16(0x4873, 0x0400) }
			]
		})
		const langs = [...part(result, "word/document.xml").matchAll(/<w:lang w:val="([^"]+)"\/>/gu)].map(match => match[1])

		expect(langs).toEqual(["es-AR", "7C0A"])
	})

	it("writes a character scale below 1 percent as the text's own width", async () => {
		const result = await convert({
			pieces: [{ text: "one two\r" }],
			runs: [
				{ start: 0, end: 4, grpprl: prl.u16(0x4852, 0) },
				{ start: 4, end: 7, grpprl: prl.u16(0x4852, 80) }
			]
		})
		const scales = [...part(result, "word/document.xml").matchAll(/<w:w w:val="([^"]+)"\/>/gu)].map(match => match[1])

		expect(scales).toEqual(["100", "80"])
	})

	it("maps the kashida and Thai sprmPJc values to their ST_Jc names", async () => {
		const result = await convert({
			pieces: [{ text: "a\rb\rc\rd\r" }],
			paragraphs: [
				{ end: 2, grpprl: prl.u8(0x2461, 5) },
				{ end: 4, grpprl: prl.u8(0x2461, 7) },
				{ end: 6, grpprl: prl.u8(0x2461, 8) },
				{ end: 8, grpprl: prl.u8(0x2461, 9) }
			]
		})
		const jc = [...part(result, "word/document.xml").matchAll(/<w:jc w:val="([^"]+)"\/>/gu)].map(match => match[1])

		expect(jc).toEqual(["mediumKashida", "highKashida", "lowKashida", "thaiDistribute"])
	})

	it("writes styles with what each adds to its base style", async () => {
		const result = await convert({
			pieces: [{ text: "heading\r" }],
			paragraphs: [{ end: 8, istd: 1 }],
			structures: {
				stshf: stsh([
					{ name: "Normal", stk: 1 },
					{ name: "heading 1", stk: 1, base: 0, papx: prl.u8(0x2406, 1), chpx: prl.toggle(0x0835, 1) }
				])
			}
		})
		const styles = part(result, "word/styles.xml")

		expect(styles).toContain('<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/>')
		expect(styles).toMatch(
			/<w:style w:type="paragraph" w:styleId="heading1"><w:name w:val="heading 1"\/><w:basedOn w:val="Normal"\/>.*<w:pPr><w:keepNext\/><\/w:pPr><w:rPr><w:b\/><\/w:rPr>/u
		)
		expect(styles).toContain("<w:latentStyles")
		expect(part(result, "word/document.xml")).toContain('<w:pStyle w:val="heading1"/>')
	})

	it("gives every style a name of its own, without regard to case, and keeps aliases", async () => {
		const result = await convert({
			pieces: [{ text: "x\r" }],
			structures: {
				stshf: stsh([
					{ name: "Normal", stk: 1 },
					{ name: "Normal ", stk: 1, base: 0 },
					{ name: "normal", stk: 1, base: 0 },
					{ name: "Body,BT,Corps", stk: 1, base: 0 }
				])
			}
		})
		const names = [...part(result, "word/styles.xml").matchAll(/<w:name w:val="([^"]*)"\/>/gu)].map(match => match[1])

		expect(names).toEqual(["Normal", "Normal 2", "normal 3", "Body"])
		expect(part(result, "word/styles.xml")).toContain('<w:name w:val="Body"/><w:aliases w:val="BT,Corps"/>')
	})

	it("turns a base style's list off in a style that has none", async () => {
		const { plfLst, lstLength, plfLfo } = lists([{ nfc: 0, text: "\u0000." }])
		const result = await convert({
			pieces: [{ text: "numbered\runnumbered\r" }],
			paragraphs: [
				{ end: 9, istd: 1 },
				{ end: 20, istd: 2 }
			],
			structures: {
				plfLst,
				plfLfo,
				stshf: stsh([
					{ name: "Normal", stk: 1 },
					{ name: "heading 1", stk: 1, base: 0, papx: prl.u16(0x460b, 1) },
					{ name: "Heading 1 Unnumbered", stk: 1, base: 1, papx: prl.u16(0x460b, 0) }
				])
			},
			lengths: { plfLst: lstLength }
		})
		const styles = part(result, "word/styles.xml")

		expect(styles).toMatch(/w:styleId="heading1">.*?<w:numPr><w:ilvl w:val="0"\/><w:numId w:val="1"\/><\/w:numPr>/u)
		expect(styles).toMatch(/w:styleId="Heading1Unnumbered">.*?<w:numPr><w:ilvl w:val="0"\/><w:numId w:val="0"\/><\/w:numPr>/u)
	})

	it("leaves the indent of a style that names a list to its level, also over a base style's own indent", async () => {
		const level = Uint8Array.from([...prl.u16(0x845e, 432), ...prl.u16(0x8460, 0x10000 - 432)])
		const { plfLst, lstLength, plfLfo } = lists([{ nfc: 0, text: "\u0000.", papx: level }])
		const result = await convert({
			pieces: [{ text: "one\rtwo\r" }],
			paragraphs: [
				{ end: 4, istd: 1 },
				{ end: 8, istd: 3 }
			],
			structures: {
				plfLst,
				plfLfo,
				stshf: stsh([
					{ name: "Normal", stk: 1 },
					{ name: "heading 1", stk: 1, base: 0, papx: prl.u16(0x460b, 1) },
					{ name: "Indented", stk: 1, base: 0, papx: prl.u16(0x845e, 1440) },
					{ name: "Indented List", stk: 1, base: 2, papx: prl.u16(0x460b, 1) }
				])
			},
			lengths: { plfLst: lstLength }
		})
		const styles = part(result, "word/styles.xml")
		const pPr = (id: string): string | undefined => new RegExp(`w:styleId="${id}">.*?<w:pPr>(.*?)</w:pPr>`, "u").exec(styles)?.[1]
		const numPr = '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>'

		expect(pPr("heading1")).toBe(numPr)
		expect(pPr("Indented")).toBe('<w:ind w:left="1440" w:right="0" w:firstLine="0"/>')
		expect(pPr("IndentedList")).toBe(numPr)

		// A paragraph the styles are applied to later takes the level's indent, as the document's own do.
		const store = new PropsStore()
		const parsed = parseStyles(parseXml(encodeUtf8(styles)), store)
		const numbering = parseNumbering(parseXml(encodeUtf8(part(result, "word/numbering.xml"))), store, parsed)
		const resolver = new PropertyResolver({ styles: parsed, numbering })

		for (const id of ["heading1", "IndentedList"])
			expect(resolver.paragraph({ styleId: id }).props.indent, id).toMatchObject({ start: 432, firstLine: -432 })
	})

	it("lays the document out as Word 97–2003 with the compatibility options its Dop sets", async () => {
		const dop = new Uint8Array(88)

		// copts60 fNoTabForInd (bit 0) and copts80 fDontMakeSpaceForUL (bit 4 of the second word, inverted).
		dop[8] = 0x01
		dop[84] = 0x01
		dop[86] = 0x10
		dop[10] = 0xd0
		dop[11] = 0x02

		const result = await convert({ pieces: [{ text: "x\r" }], structures: { dop } })
		const settings = part(result, "word/settings.xml")

		expect(settings).toContain('<w:defaultTabStop w:val="720"/>')
		expect(settings).toContain(
			'<w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="11"/>'
		)
		expect(settings).toContain("<w:noTabHangInd/>")
		expect(settings).not.toContain("<w:spaceForUL/>")
		// Options whose element means the opposite are on when the Word binary flag is off, in schema order.
		expect(compatElements(new Uint8Array(88))).toEqual([
			"spaceForUL",
			"balanceSingleByteDoubleByteWidth",
			"doNotLeaveBackslashAlone",
			"ulTrailSpace",
			"doNotExpandShiftReturn",
			"adjustLineHeightInTable"
		])
	})

	it("keeps read-only protection Word 2002 and later records in the Dop", async () => {
		// Dop2003 follows Dop2002 at Dop byte 594: fTreatLockAtnAsReadOnly is bit 0 of its first byte; at its byte 4,
		// fEnforceDocProt is bit 3 and iDocProtCur bits 4–6.
		const protection = async (setup: (dop: Uint8Array) => void): Promise<RegExpExecArray | null> => {
			const dop = new Uint8Array(616)

			setup(dop)

			const result = await convert({ pieces: [{ text: "x\r" }], structures: { dop }, nFib: 0x10d })

			return /<w:documentProtection w:edit="(\w+)"/u.exec(part(result, "word/settings.xml"))
		}
		const fLockAtn = (dop: Uint8Array): void => new DataView(dop.buffer).setUint32(4, 1 << 20, true)

		// fLockAtn means read-only, not comments, when Dop2003 says so.
		expect(
			(
				await protection(dop => {
					fLockAtn(dop)
					dop[594] = 0x01
				})
			)?.[1]
		).toBe("readOnly")
		expect((await protection(fLockAtn))?.[1]).toBe("comments")

		// The enforced protection Dop2003 names wins over DopBase's flags; 7 is none.
		for (const [current, edit] of [
			[0, "trackedChanges"],
			[1, "comments"],
			[2, "forms"],
			[3, "readOnly"]
		] as const) {
			expect((await protection(dop => (dop[598] = 0x08 | (current << 4))))?.[1]).toBe(edit)
		}

		expect(
			await protection(dop => {
				fLockAtn(dop)
				dop[598] = 0x08 | (7 << 4)
			})
		).toBeNull()
	})

	it("keeps endnote placement from DopBase.epc in every version, numbering only before Word 2002", async () => {
		// epc is bits 0–1 of the u16 at Dop byte 54 (0 end of section, 3 end of document); rncEdn/nEdn the u16 at 52.
		const endnotePr = async (nFib: number, epc: number): Promise<string | undefined> => {
			const dop = new Uint8Array(88)

			dop[54] = epc
			dop[52] = (4 << 2) | 1

			const model = await readDoc(bytesSource(await buildDoc({ pieces: [{ text: "x\r" }], structures: { dop }, nFib })))

			return /<w:endnotePr>.*?<\/w:endnotePr>/u.exec(settingsPart(model, { footnotes: true, endnotes: true }))?.[0]
		}
		const separators = '<w:endnote w:id="-1"/><w:endnote w:id="0"/>'

		expect(await endnotePr(0x10d, 0)).toBe(`<w:endnotePr><w:pos w:val="sectEnd"/>${separators}</w:endnotePr>`)
		expect(await endnotePr(0x10d, 3)).toBe(`<w:endnotePr><w:pos w:val="docEnd"/>${separators}</w:endnotePr>`)
		expect(await endnotePr(0xc1, 0)).toBe(
			`<w:endnotePr><w:pos w:val="sectEnd"/><w:numStart w:val="4"/><w:numRestart w:val="eachSect"/>${separators}</w:endnotePr>`
		)
	})

	// Three spins of Word's 100,000 SHA-1s.
	it("carries a protection password over as the hash of its key, so the same password lifts it", { timeout: 30_000 }, async () => {
		const dop = new Uint8Array(88)
		const key = legacyPasswordVerifier(Uint8Array.from("Example", c => c.charCodeAt(0)))

		// fProtEnabled (bit 25 of the flags at 4); lKeyProtDoc at 78.
		new DataView(dop.buffer).setUint32(4, 1 << 25, true)
		new DataView(dop.buffer).setUint32(78, key, true)

		const spec = { pieces: [{ text: "form\r" }], structures: { dop } }
		const result = await convertDocToDocx(bytesSource(await buildDoc(spec)), {
			protectionKey: verifier => hashLegacyProtectionKey(verifier)
		})
		const hash = readProtectionHash((await reopen(result)).settings, "documentProtection")

		expect(part(result, "word/settings.xml")).toMatch(
			/<w:documentProtection w:edit="forms" w:enforcement="1" w:cryptProviderType="rsaFull"/u
		)
		expect(result.notConverted).toEqual([])

		if (hash === undefined || hash === "unsupported") throw new Error("no hash read back")

		expect(await verifyProtectionPassword(hash, "Example")).toBe("correct")
		expect(await verifyProtectionPassword(hash, "example")).toBe("wrong")

		// Where no hash can be made the restriction stays, and the lost password is reported.
		const without = await convert(spec)

		expect(part(without, "word/settings.xml")).toContain('<w:documentProtection w:edit="forms" w:enforcement="1"/>')
		expect(without.notConverted).toEqual([{ kind: "passwordProtection", count: 1 }])
	})

	it("writes fields as complex fields: instruction text, separator, result", async () => {
		const text = "\u0013 PAGE \u00141\u0015\r"
		const result = await convert({
			pieces: [{ text }],
			runs: [
				{ start: 0, end: 1, grpprl: prl.toggle(0x0855, 1) },
				{ start: 7, end: 8, grpprl: prl.toggle(0x0855, 1) },
				{ start: 9, end: 10, grpprl: prl.toggle(0x0855, 1) }
			],
			structures: {
				plcfFldMom: plc(
					[0, 7, 9, 11],
					[
						[0x13, 33],
						[0x14, 0],
						[0x15, 0x80]
					]
				)
			}
		})
		const document = part(result, "word/document.xml")

		expect(document).toMatch(
			/<w:fldChar w:fldCharType="begin"\/>.*<w:instrText xml:space="preserve"> PAGE <\/w:instrText>.*<w:fldChar w:fldCharType="separate"\/>.*<w:t xml:space="preserve">1<\/w:t>.*<w:fldChar w:fldCharType="end"\/>/u
		)
		expect(docxBodyText(await reopen(result))).toBe("1")
	})

	it("keeps field characters a PLC misses as a field when they nest", async () => {
		const result = await convert({
			pieces: [{ text: 'a\u0013 XE "b" \u0015c\r' }],
			runs: [
				{ start: 1, end: 2, grpprl: prl.toggle(0x0855, 1) },
				{ start: 10, end: 11, grpprl: prl.toggle(0x0855, 1) }
			]
		})

		expect(docxBodyText(await reopen(result))).toBe("ac")
	})

	it("writes a table with its grid, cell widths and row marks", async () => {
		const inTable = prl.u8(0x2416, 1)
		// sprmTDefTable: cb, itcMac 2, rgdxaCenter 0, 2000, 5000, then two TC80s.
		const def = [0x08, 0xd6, 1 + 1 + 6 + 40, 0, 2, 0, 0, 0xd0, 0x07, 0x88, 0x13, ...new Array<number>(40).fill(0)]
		const result = await convert({
			pieces: [{ text: "a\u0007b\u0007\u0007after\r" }],
			paragraphs: [
				{ end: 2, grpprl: inTable },
				{ end: 4, grpprl: inTable },
				{ end: 5, grpprl: [...inTable, ...prl.u8(0x2417, 1), ...def] },
				{ end: 11 }
			]
		})
		const document = part(result, "word/document.xml")

		expect(document).toContain('<w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="3000"/></w:tblGrid>')
		expect(document).toContain('<w:tcW w:w="3000" w:type="dxa"/>')
		expect(document.match(/<w:tc>/gu)).toHaveLength(2)
		expect(docxBodyText(await reopen(result))).toBe("a\nb\nafter")
	})

	it("shows an inline picture from the Data stream as a media part", async () => {
		const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4)
		const data = inlinePictureData(png, 1440, 720)
		const result = await convert({
			pieces: [{ text: "x\u0001y\r" }],
			runs: [{ start: 1, end: 2, grpprl: [...prl.toggle(0x0855, 1), ...prl.u32(0x6a03, 0)] }],
			streams: [{ path: ["Data"], bytes: data }]
		})
		const document = part(result, "word/document.xml")

		expect(result.parts.get("word/media/image1.png")).toEqual(png)
		expect(document).toContain('<wp:extent cx="914400" cy="457200"/>')
		expect(document).toMatch(/<a:blip r:embed="rId\d+"\/>/u)
		expect(part(result, "[Content_Types].xml")).toContain('<Default Extension="png" ContentType="image/png"/>')
		expect(result.notConverted).toEqual([])
	})

	it("sizes a cropped inline picture by its goal and scale, which hold the crop", async () => {
		const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4)
		const shown = async (scaleX: number, scaleY: number): Promise<string> => {
			// A quarter cropped from the left, half from the top.
			const crop: Crop = {
				properties: [
					[0x0100, 0x8000],
					[0x0102, 0x4000]
				],
				scaleX,
				scaleY
			}
			const result = await convert({
				pieces: [{ text: "\u0001\r" }],
				runs: [{ start: 0, end: 1, grpprl: [...prl.toggle(0x0855, 1), ...prl.u32(0x6a03, 0)] }],
				streams: [{ path: ["Data"], bytes: inlinePictureData(png, 1440, 1440, crop) }]
			})

			return part(result, "word/document.xml")
		}
		const kept = await shown(750, 500)

		expect(kept).toContain('<wp:extent cx="685800" cy="457200"/>')
		expect(kept).toContain('<a:srcRect l="25000" t="50000"/>')
		expect(await shown(1500, 500)).toContain('<wp:extent cx="1371600" cy="457200"/>')
		// No scale: the kept part unscaled.
		expect(await shown(0, 0)).toContain('<wp:extent cx="685800" cy="457200"/>')
	})

	it("writes whether a form field can be filled in: FFData's fProt", async () => {
		const special = prl.toggle(0x0855, 1)
		const field = async (bits: number): Promise<string> => {
			const result = await convert({
				pieces: [{ text: "\u0013 FORMTEXT \u0001\u0014old\u0015\r" }],
				runs: [
					{ start: 0, end: 1, grpprl: special },
					{ start: 11, end: 12, grpprl: [...special, ...prl.toggle(0x0806, 1), ...prl.u32(0x6a03, 0)] },
					{ start: 12, end: 13, grpprl: special },
					{ start: 16, end: 17, grpprl: special }
				],
				structures: {
					plcfFldMom: plc(
						[0, 12, 16, 18],
						[
							[0x13, 70],
							[0x14, 0],
							[0x15, 0x80]
						]
					)
				},
				streams: [{ path: ["Data"], bytes: formFieldBytes("Name", bits) }]
			})

			return part(result, "word/document.xml")
		}

		expect(await field(0)).toContain('<w:ffData><w:name w:val="Name"/><w:enabled/>')
		expect(await field(0x200)).toContain('<w:ffData><w:name w:val="Name"/><w:enabled w:val="0"/>')
	})

	it("shows an embedded object's picture and reports that its data is not carried over", async () => {
		const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9)
		const special = prl.toggle(0x0855, 1)
		const result = await convert({
			pieces: [{ text: "\u0013 EMBED Package \u0014\u0001\u0015\r" }],
			runs: [
				{ start: 0, end: 1, grpprl: special },
				{ start: 16, end: 17, grpprl: special },
				{ start: 17, end: 18, grpprl: [...special, ...prl.u32(0x6a03, 0)] },
				{ start: 18, end: 19, grpprl: special }
			],
			structures: {
				plcfFldMom: plc(
					[0, 16, 18, 20],
					[
						[0x13, 0x3a],
						[0x14, 0],
						[0x15, 0x80]
					]
				)
			},
			streams: [{ path: ["Data"], bytes: inlinePictureData(png, 720, 720) }]
		})

		expect(result.parts.get("word/media/image1.png")).toEqual(png)
		expect(result.notConverted).toEqual([{ kind: "embeddedObject", count: 1 }])
	})

	it("shows an inline picture whose BLIP is in the document's BLIP store", async () => {
		const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7)
		const result = await convert({
			pieces: [{ text: "\u0001\r" }],
			runs: [{ start: 0, end: 1, grpprl: [...prl.toggle(0x0855, 1), ...prl.u32(0x6a03, 0)] }],
			structures: { dggInfo: drawingGroup(png) },
			streams: [{ path: ["Data"], bytes: inlinePictureData(undefined, 1440, 1440) }]
		})

		expect(result.parts.get("word/media/image1.png")).toEqual(png)
		expect(result.notConverted).toEqual([])
	})

	it("shows a placeholder for a picture it cannot read, and reports it", async () => {
		const result = await convert({
			pieces: [{ text: "x\u0001y\r" }],
			runs: [{ start: 1, end: 2, grpprl: [...prl.toggle(0x0855, 1), ...prl.u32(0x6a03, 0x40)] }],
			streams: [{ path: ["Data"], bytes: new Uint8Array(16) }]
		})

		expect(result.notConverted).toEqual([{ kind: "picture", count: 1 }])
		expect(part(result, "word/document.xml")).toContain('descr="Not converted"')
		expect(result.parts.has("word/media/image1.png")).toBe(true)
	})

	it("stacks floating shapes in their drawing order, not their text order", async () => {
		// FSPA (MS-DOC §2.8.25): spid, the rectangle, flags (wr 3: in front of text), cTxbx.
		const fspa = (spid: number): number[] => {
			const out = new Records()
				.u32(spid)
				.u32(0)
				.u32(0)
				.u32(1440)
				.u32(1440)
				.u16(3 << 5)
				.u32(0)

			return out.bytes
		}
		// The text anchors the ellipse (1027) before the rectangle (1026), but the drawing lists the rectangle first,
		// so it lies at the bottom.
		const result = await convert({
			pieces: [{ text: "\u0008\u0008\r" }],
			runs: [{ start: 0, end: 2, grpprl: prl.toggle(0x0855, 1) }],
			structures: { dggInfo: drawing([1026, 1], [1027, 3]), plcSpaMom: plc([0, 1, 2], [fspa(1027), fspa(1026)]) }
		})
		const xml = part(result, "word/document.xml")
		const height = (preset: string): number => {
			const at = xml.indexOf(`prst="${preset}"`)
			const open = xml.lastIndexOf("<wp:anchor", at)

			return Number(/relativeHeight="(\d+)"/u.exec(xml.slice(open, at))?.[1])
		}

		expect(xml.indexOf('prst="ellipse"')).toBeLessThan(xml.indexOf('prst="rect"'))
		expect(height("rect")).toBeLessThan(height("ellipse"))
		expect(result.notConverted).toEqual([])
	})

	it("reports the macros and AutoText a .docx does not hold", async () => {
		// A template (fDot) whose FibBase.pnNext names the page of its AutoText document (MS-DOC §2.5.2).
		const result = await convert({
			pieces: [{ text: "x\r" }],
			flags: 0x0200 | 0x0001,
			pnNext: 4,
			streams: [{ path: ["Macros", "VBA", "dir"], bytes: new Uint8Array(16) }]
		})

		expect(result.notConverted).toEqual([
			{ kind: "macros", count: 1 },
			{ kind: "autoText", count: 1 }
		])

		// A Macros storage without a VBA project is not one; pnNext means nothing outside a template.
		const empty = await convert({
			pieces: [{ text: "x\r" }],
			pnNext: 4,
			streams: [{ path: ["Macros", "PROJECT"], bytes: new Uint8Array(8) }]
		})

		expect(empty.notConverted).toEqual([])
	})

	it("keeps the VBA project as a .docm's vbaProject.bin when asked", async () => {
		const CLSID = "{12345678-9ABC-DEF0-1234-56789ABCDEF0}"
		const source = await buildDoc({
			pieces: [{ text: "x\r" }],
			streams: [
				{ path: ["Macros"], storage: true, clsid: CLSID },
				{ path: ["Macros", "PROJECT"], bytes: Uint8Array.of(1, 2, 3) },
				{ path: ["Macros", "PROJECTwm"], bytes: Uint8Array.of(4) },
				{ path: ["Macros", "VBA", "dir"], bytes: new Uint8Array(16).fill(7) },
				{ path: ["Macros", "VBA", "_VBA_PROJECT"], bytes: Uint8Array.of(0xcc, 0x61, 0xff, 0xff, 0) },
				{ path: ["Macros", "VBA", "Empty"], storage: true }
			]
		})
		const result = await convertDocToDocx(bytesSource(source), { keepMacros: true })
		const project = result.parts.get("word/vbaProject.bin")

		expect(result.macros).toBe(true)
		expect(result.notConverted).toEqual([])
		if (project === undefined) throw new Error("no vbaProject.bin")

		// The Macros storage's entries at the root of a compound file of their own, CLSIDs kept.
		const cfb = await CfbFile.open(bytesSource(project))

		expect(cfb.root.clsid).toBe(CLSID)
		expect([...(await cfb.read("PROJECT"))]).toEqual([1, 2, 3])
		expect([...(await cfb.read("PROJECTwm"))]).toEqual([4])
		expect([...(await cfb.read("VBA/dir"))]).toEqual(new Array<number>(16).fill(7))
		expect([...(await cfb.read("VBA/_VBA_PROJECT"))]).toEqual([0xcc, 0x61, 0xff, 0xff, 0])
		expect(cfb.entry("VBA/Empty")?.kind).toBe("storage")

		expect(part(result, "[Content_Types].xml")).toContain(
			'<Override PartName="/word/document.xml" ContentType="application/vnd.ms-word.document.macroEnabled.main+xml"/>'
		)
		expect(part(result, "[Content_Types].xml")).toContain(
			'<Override PartName="/word/vbaProject.bin" ContentType="application/vnd.ms-office.vbaProject"/>'
		)
		expect(part(result, "word/_rels/document.xml.rels")).toMatch(
			/Type="http:\/\/schemas\.microsoft\.com\/office\/2006\/relationships\/vbaProject" Target="vbaProject\.bin"/u
		)

		// The docx reader opens it as a macro-enabled document holding a VBA project.
		const opened = await openDocxPackage(bytesSource(await docxPackage(result.parts)))

		if (!opened.ok) throw new Error(opened.reason)

		expect(opened.package.facts).toMatchObject({ variant: "docm", macros: true })
		expect(docxBodyText(await reopen(result))).toBe("x")

		// Without the option (a .docx target) the project is left out and reported.
		const plain = await convertDocToDocx(bytesSource(source))

		expect(plain.macros).toBe(false)
		expect(plain.parts.has("word/vbaProject.bin")).toBe(false)
		expect(part(plain, "[Content_Types].xml")).not.toContain("macroEnabled")
		expect(plain.notConverted).toEqual([{ kind: "macros", count: 1 }])
	})

	it("carries the VBA project's signature streams as the signature parts related from vbaProject.bin", async () => {
		// A DigSigBlob ([MS-OSHARED] §2.3.2): cb, serializedPointer 8, then a DigSigInfoSerialized whose
		// signatureOffset counts from the blob's start.
		const signature = Uint8Array.of(0x30, 0x03, 0x02, 0x01, 0x07)
		const blob = new Uint8Array(8 + 36 + signature.length)
		const view = new DataView(blob.buffer)

		view.setUint32(0, 36 + signature.length, true)
		view.setUint32(4, 8, true)
		view.setUint32(8, signature.length, true)
		view.setUint32(12, 8 + 36, true)
		blob.set(signature, 8 + 36)

		const source = await buildDoc({
			pieces: [{ text: "x\r" }],
			streams: [
				{ path: ["Macros", "PROJECT"], bytes: Uint8Array.of(1) },
				{ path: ["Macros", "VBA", "dir"], bytes: new Uint8Array(16) },
				{ path: ["Macros", "\u0005DigitalSignature"], bytes: blob },
				{ path: ["Macros", "\u0005DigitalSignatureEx"], bytes: blob },
				// Not a DigSigBlob: left out and reported as partial, since the others are kept.
				{ path: ["Macros", "\u0005DigitalSignatureExt"], bytes: Uint8Array.of(1, 2, 3) }
			]
		})
		const result = await convertDocToDocx(bytesSource(source), { keepMacros: true })
		const project = result.parts.get("word/vbaProject.bin")

		if (project === undefined) throw new Error("no vbaProject.bin")

		// No signature stream stays inside the project, where an OOXML reader never looks for one.
		const cfb = await CfbFile.open(bytesSource(project))

		expect(cfb.root.children.map(entry => entry.name).sort()).toEqual(["PROJECT", "VBA"])

		for (const name of ["word/vbaProjectSignature.bin", "word/vbaProjectSignatureAgile.bin"]) {
			const bytes = result.parts.get(name)

			if (bytes === undefined) throw new Error(`no ${name}`)

			// The DigSigInfoSerialized alone, still yielding the PKCS#7 bytes.
			expect([...bytes]).toEqual([...blob.subarray(8)])
			expect([...(signatureBytes(bytes) ?? [])]).toEqual([...signature])
		}

		expect(result.parts.has("word/vbaProjectSignatureV3.bin")).toBe(false)
		expect(result.notConverted).toEqual([{ kind: "macroSignaturePartial", count: 1 }])

		const types = part(result, "[Content_Types].xml")

		expect(types).toContain(
			'<Override PartName="/word/vbaProjectSignature.bin" ContentType="application/vnd.ms-office.vbaProjectSignature"/>'
		)
		expect(types).toContain(
			'<Override PartName="/word/vbaProjectSignatureAgile.bin" ContentType="application/vnd.ms-office.vbaProjectSignatureAgile"/>'
		)

		const rels = part(result, "word/_rels/vbaProject.bin.rels")

		expect(rels).toContain(
			'Type="http://schemas.microsoft.com/office/2006/relationships/vbaProjectSignature" Target="vbaProjectSignature.bin"'
		)
		expect(rels).toContain(
			'Type="http://schemas.microsoft.com/office/2014/relationships/vbaProjectSignatureAgile" Target="vbaProjectSignatureAgile.bin"'
		)

		// The docx reader still opens it as a macro-enabled document.
		const opened = await openDocxPackage(bytesSource(await docxPackage(result.parts)))

		if (!opened.ok) throw new Error(opened.reason)

		expect(opened.package.facts).toMatchObject({ variant: "docm", macros: true })
	})

	it("reports the macros as unsigned only when none of the project's signatures is kept", async () => {
		const source = await buildDoc({
			pieces: [{ text: "x\r" }],
			streams: [
				{ path: ["Macros", "PROJECT"], bytes: Uint8Array.of(1) },
				{ path: ["Macros", "VBA", "dir"], bytes: new Uint8Array(16) },
				{ path: ["Macros", "\u0005DigitalSignature"], bytes: Uint8Array.of(1, 2, 3) },
				{ path: ["Macros", "\u0005DigitalSignatureEx"], bytes: Uint8Array.of(4, 5) }
			]
		})
		const result = await convertDocToDocx(bytesSource(source), { keepMacros: true })

		expect(result.parts.has("word/vbaProject.bin")).toBe(true)
		expect(result.parts.has("word/_rels/vbaProject.bin.rels")).toBe(false)
		expect([...result.parts.keys()].some(name => name.startsWith("word/vbaProjectSignature"))).toBe(false)
		expect(result.notConverted).toEqual([{ kind: "macroSignature", count: 2 }])
	})

	it("refuses what it cannot read with the reader's typed error", async () => {
		const legacy = await buildDoc({ pieces: [{ text: "old\r" }], nFib: 0x2d, wIdent: 0xa5dc })
		const encrypted = await buildDoc({ pieces: [{ text: "x\r" }], flags: 0x0200 | 0x0100, tablePrefix: Uint8Array.of(1, 0, 1, 0) })

		await expect(convertDocToDocx(bytesSource(legacy))).rejects.toMatchObject({ name: "DocError", code: "legacyVersion" })
		await expect(convertDocToDocx(bytesSource(encrypted))).rejects.toMatchObject({ code: "encrypted", encryption: "rc4" })
		await expect(convertDocToDocx(bytesSource(new Uint8Array(64)))).rejects.toBeInstanceOf(DocError)
	})
})

// Little-endian bytes for the table-stream structures these tests build.
function le16(value: number): number[] {
	return [value & 0xff, (value >>> 8) & 0xff]
}

function le32(value: number): number[] {
	return [...le16(value & 0xffff), ...le16(value >>> 16)]
}

// An extended STTB of UTF-16 strings, each followed by `extra`.
function sttb(entries: readonly string[], extra: (k: number) => readonly number[] = () => []): Uint8Array {
	const cbExtra = entries.length === 0 ? 0 : extra(0).length

	return Uint8Array.from([
		...le16(0xffff),
		...le16(entries.length),
		...le16(cbExtra),
		...entries.flatMap((text, k) => [...le16(text.length), ...[...text].flatMap(char => le16(char.charCodeAt(0))), ...extra(k)])
	])
}

// PlcfBkf + PlcfBkl + SttbfBkmk for bookmarks [name, start, end] given in start order.
function bookmarks(
	entries: readonly (readonly [string, number, number])[],
	last: number
): Partial<Record<"sttbfBkmk" | "plcfBkf" | "plcfBkl", Uint8Array>> {
	const ends = entries.map(([, , end], k) => [end, k] as const).sort((a, b) => a[0] - b[0] || a[1] - b[1])
	const ibkl = (k: number): number => ends.findIndex(([, index]) => index === k)

	return {
		sttbfBkmk: sttb(entries.map(([name]) => name)),
		plcfBkf: plc(
			[...entries.map(([, start]) => start), last],
			entries.map((_, k) => [...le16(ibkl(k)), 0, 0])
		),
		plcfBkl: plc([...ends.map(([end]) => end), last])
	}
}

describe("Word binary range markup at story boundaries", () => {
	// Main "See\u0002\r" (CPs 0–4), the footnote "\u0002 note\r" (5–11), the final paragraph mark (12).
	const footnoted = (entries: readonly (readonly [string, number, number])[]): DocSpec => ({
		pieces: [{ text: "See\u0002\r\u0002 note\r\r" }],
		ccp: { text: 5, ftn: 7 },
		paragraphs: [{ end: 5 }, { end: 12 }, { end: 13 }],
		structures: { plcffndRef: plc([3, 5], [[1, 0]]), plcffndTxt: plc([0, 7, 8]), ...bookmarks(entries, 13) }
	})
	const ids = (xml: string, name: string): readonly [string | undefined, boolean] => {
		const start = new RegExp(`<w:bookmarkStart w:id="(\\d+)" w:name="${name}"/>`, "u").exec(xml)
		const id = start?.[1]

		// An end before its start closes nothing.
		return [id, start !== null && xml.indexOf(`<w:bookmarkEnd w:id="${id ?? ""}"/>`) > start.index]
	}

	it("keeps a bookmark that starts at a footnote's first CP in the footnote", async () => {
		const result = await convert(footnoted([["Note", 5, 9]]))
		const footnotes = part(result, "word/footnotes.xml")
		const document = part(result, "word/document.xml")

		expect(ids(footnotes, "Note")).toEqual(["0", true])
		expect(document).not.toContain("w:bookmark")
	})

	it("keeps an empty bookmark at a footnote's first CP in the footnote", async () => {
		const result = await convert(footnoted([["Empty", 5, 5]]))

		expect(ids(part(result, "word/footnotes.xml"), "Empty")).toEqual(["0", true])
		expect(part(result, "word/document.xml")).not.toContain("w:bookmark")
	})

	it("closes the ranges opened before a CP, then writes each empty one whole, then opens the others", async () => {
		const result = await convert({
			pieces: [{ text: "abcde\r" }],
			structures: bookmarks(
				[
					["Before", 0, 3],
					["After", 3, 5],
					["Point", 3, 3],
					["Other", 3, 3]
				],
				7
			)
		})
		const document = part(result, "word/document.xml")

		expect(document).toContain(
			'<w:bookmarkEnd w:id="0"/><w:bookmarkStart w:id="2" w:name="Point"/><w:bookmarkEnd w:id="2"/>' +
				'<w:bookmarkStart w:id="3" w:name="Other"/><w:bookmarkEnd w:id="3"/><w:bookmarkStart w:id="1" w:name="After"/>'
		)
		for (const [name, id] of [
			["Before", "0"],
			["After", "1"]
		] as const)
			expect(ids(document, name)).toEqual([id, true])
	})

	it("opens a comment without a range before it closes it, ahead of its reference", async () => {
		// Main "Yes\u0005\r" (0–4), the comment "\u0005C\r" (5–7); lTagBkmk -1: no range.
		const atrd = [...le16(1), ...le16(0x41), ...new Array<number>(16).fill(0), ...le16(0), 0, 0, 0, 0, 255, 255, 255, 255]
		const result = await convert({
			pieces: [{ text: "Yes\u0005\r\u0005C\r\r" }],
			runs: [{ start: 3, end: 4, grpprl: prl.toggle(0x0855, 1) }],
			ccp: { text: 5, atn: 3 },
			paragraphs: [{ end: 5 }, { end: 8 }, { end: 9 }],
			structures: {
				plcfandRef: plc([3, 9], [atrd]),
				plcfandTxt: plc([0, 3]),
				grpXstAtnOwners: Uint8Array.from([...le16(3), ...[..."Ann"].flatMap(char => le16(char.charCodeAt(0)))])
			}
		})

		expect(part(result, "word/document.xml")).toMatch(
			/<w:commentRangeStart w:id="0"\/><w:commentRangeEnd w:id="0"\/>.*<w:commentReference w:id="0"\/>/u
		)
	})

	it("closes a bookmark that ends at the main text's end in the body", async () => {
		const result = await convert(footnoted([["Body", 0, 5]]))

		expect(ids(part(result, "word/document.xml"), "Body")).toEqual(["0", true])
		expect(part(result, "word/footnotes.xml")).not.toContain("w:bookmark")
	})

	it("closes a bookmark that opens in one footnote and ends at the next one's end in the footnotes", async () => {
		// Main "Ab\u0002\u0002\r" (CPs 0–4), the footnotes "\u0002 one\r" (5–10) and "\u0002 two\r" (11–16), the final
		// paragraph mark (17).
		for (const [start, end] of [
			[6, 17],
			[5, 17]
		] as const) {
			const result = await convert({
				pieces: [{ text: "Ab\u0002\u0002\r\u0002 one\r\u0002 two\r\r" }],
				ccp: { text: 5, ftn: 13 },
				paragraphs: [{ end: 5 }, { end: 11 }, { end: 17 }, { end: 18 }],
				structures: {
					plcffndRef: plc(
						[2, 3, 5],
						[
							[1, 0],
							[1, 0]
						]
					),
					plcffndTxt: plc([0, 6, 12, 13]),
					...bookmarks([["Across", start, end]], 18)
				}
			})

			expect(ids(part(result, "word/footnotes.xml"), "Across")).toEqual(["0", true])
			expect(part(result, "word/document.xml")).not.toContain("w:bookmark")
		}
	})

	it("closes a bookmark that ends at the main text's end in the body when a text box story follows", async () => {
		// Main "\u0008ab\r" (CPs 0–3) anchoring text box 2000 at CP 0; its story "Boxed\r" (4–9) starts at the main
		// text's end and is written, nested, while the body paragraph is still open; the final mark (10).
		const ftxbxs = (spid: number): number[] => [...le32(1), ...le32(0), ...le16(0), ...le32(0), ...le32(spid), ...le32(0)]
		const fspa = [...le32(2000), ...le32(0), ...le32(0), ...le32(1440), ...le32(1440), ...le16(3 << 5), ...le32(0)]
		const result = await convert({
			pieces: [{ text: "\u0008ab\rBoxed\r\r" }],
			runs: [{ start: 0, end: 1, grpprl: prl.toggle(0x0855, 1) }],
			ccp: { text: 4, txbx: 6 },
			structures: {
				dggInfo: drawing([2000, 202]),
				plcSpaMom: plc([0, 11], [fspa]),
				plcftxbxTxt: plc([0, 6, 7], [ftxbxs(2000), ftxbxs(0)]),
				...bookmarks([["Body", 0, 4]], 11)
			}
		})
		const xml = part(result, "word/document.xml")
		const box = /<w:txbxContent>[\s\S]*?<\/w:txbxContent>/u.exec(xml)?.[0] ?? ""

		expect(box).toContain(">Boxed<")
		expect(box).not.toContain("w:bookmark")
		expect(ids(xml.replace(box, ""), "Body")).toEqual(["0", true])
	})

	it("keeps a comment range that starts at a header story's first CP in that header", async () => {
		// Main "Body\r" (0–4); the odd header "Hd\r" (5–7), written first, and the first-page header "Y\u0005\r" (8–10), then
		// a final mark (11); the comment "\u0005C\r" (12–14).
		const hdd = [0, 0, 0, 0, 0, 0, 0, 0, 3, 3, 3, 6, 6, 7]
		const atrd = [...le16(1), ...le16(0x41), ...new Array<number>(16).fill(0), ...le16(0), 0, 0, 0, 0, 7, 0, 0, 0]
		const result = await convert({
			pieces: [{ text: "Body\rHd\rY\u0005\r\r\u0005C\r\r" }],
			ccp: { text: 5, hdd: 7, atn: 3 },
			paragraphs: [{ end: 5 }, { end: 8 }, { end: 11 }, { end: 12 }, { end: 15 }, { end: 16 }],
			structures: {
				plcfHdd: plc(hdd),
				plcfandRef: plc([9, 16], [atrd]),
				plcfandTxt: plc([0, 3]),
				grpXstAtnOwners: Uint8Array.from([...le16(3), ...[..."Ann"].flatMap(char => le16(char.charCodeAt(0)))]),
				sttbfAtnBkmk: sttb([""], () => [0, 0, 7, 0, 0, 0, 0, 0, 0, 0]),
				plcfAtnBkf: plc([8, 16], [[0, 0, 0, 0]]),
				plcfAtnBkl: plc([9, 16])
			}
		})
		const headers = [...result.parts.keys()].filter(name => /^word\/header\d+\.xml$/u.test(name)).map(name => part(result, name))

		expect(headers).toHaveLength(2)
		expect(headers.filter(xml => xml.includes("<w:commentRangeStart"))).toEqual(headers.filter(xml => xml.includes(">Y<")))
		expect(headers.filter(xml => xml.includes("<w:commentRangeEnd"))).toEqual(headers.filter(xml => xml.includes(">Y<")))
	})
})

// OfficeArt records ([MS-ODRAW] §2.1): a record header, then its data.
class Records {
	readonly bytes: number[] = []

	u8(value: number): this {
		this.bytes.push(value & 0xff)
		return this
	}

	u16(value: number): this {
		return this.u8(value).u8(value >>> 8)
	}

	u32(value: number): this {
		return this.u16(value & 0xffff).u16(value >>> 16)
	}

	header(version: number, instance: number, type: number, length: number): this {
		return this.u16(version | (instance << 4))
			.u16(type)
			.u32(length)
	}

	raw(values: ArrayLike<number>): this {
		for (let k = 0; k < values.length; k++) this.u8(values[k] ?? 0)
		return this
	}
}

// NilPICFAndBinData (§2.9.158) with the FFData (§2.9.75) of a text field: its bits, name and otherwise empty strings.
function formFieldBytes(name: string, bits: number): Uint8Array {
	const out = new Records()

	out.u32(0).u16(bits).u16(0).u16(0).u16(name.length)

	for (const char of name) out.u16(char.charCodeAt(0))

	out.u16(0)

	// The default text, format, help, status, entry and exit macros.
	for (let k = 0; k < 6; k++) out.u16(0).u16(0)

	const header = new Records().u32(0x44 + out.bytes.length).u16(0x44)

	while (header.bytes.length < 0x44) header.u8(0)

	return Uint8Array.from(header.raw(out.bytes).bytes)
}

// An FBSE (§2.2.32) holding a PNG BLIP (§2.2.28).
function fbse(png: Uint8Array): number[] {
	const blipLength = 8 + 17 + png.length
	const out = new Records()
		.header(2, 6, 0xf007, 36 + blipLength)
		.u8(6)
		.u8(6)

	for (let k = 0; k < 16; k++) out.u8(k)

	out.u16(0)
		.u32(blipLength)
		.u32(1)
		.u32(0)
		.u32(0)
		.header(0, 0x6e0, 0xf01e, 17 + png.length)

	for (let k = 0; k < 16; k++) out.u8(k)

	return out.u8(0xff).raw(png).bytes
}

// OfficeArtContent (MS-DOC §2.9.172) with a BLIP store of one PNG, and no drawings.
function drawingGroup(png: Uint8Array): Uint8Array {
	const store = fbse(png)
	const out = new Records()
		.header(0xf, 0, 0xf000, 8 + store.length)
		.header(0xf, 1, 0xf001, store.length)
		.raw(store)

	return Uint8Array.from(out.bytes)
}

// OfficeArtContent with no BLIP store and the main document's drawing: a patriarch group holding the given shapes
// ([spid, MSOSPT]) in that order.
function drawing(...shapes: readonly (readonly [number, number])[]): Uint8Array {
	const shape = (spid: number, type: number, flags: number): number[] =>
		new Records().header(0xf, 0, 0xf004, 16).header(2, type, 0xf00a, 8).u32(spid).u32(flags).bytes
	const children = [shape(1024, 0, 0x5), ...shapes.map(([spid, type]) => shape(spid, type, 0xa00))].flat()
	const group = new Records().header(0xf, 0, 0xf003, children.length).raw(children).bytes
	const container = new Records().header(0xf, 0, 0xf002, group.length).raw(group).bytes

	return Uint8Array.from(new Records().header(0xf, 0, 0xf000, 0).u8(0).raw(container).bytes)
}

// How an inline picture is cropped and scaled.
interface Crop {
	// Crop properties of the OPT ([pid, 16.16 fraction]).
	readonly properties: readonly (readonly [number, number])[]
	// PICMID mx and my, per mille.
	readonly scaleX: number
	readonly scaleY: number
}

// A PICF (§2.9.192, MM_SHAPE) with an inline shape (FSP + OPT pib 1), followed by the FBSE holding the PNG BLIP, or
// by nothing when the BLIP is in the document's BLIP store.
function inlinePictureData(
	png: Uint8Array | undefined,
	width: number,
	height: number,
	crop: Crop = { properties: [], scaleX: 1000, scaleY: 1000 }
): Uint8Array {
	const blip = png === undefined ? [] : fbse(png)
	const optLength = 6 * (1 + crop.properties.length)
	const spLength = 8 + 8 + 8 + optLength
	const out = new Records()
		.u32(0x44 + 8 + spLength + blip.length)
		.u16(0x44)
		.u16(0x64)

	while (out.bytes.length < 28) out.u8(0)

	out.u16(width).u16(height).u16(crop.scaleX).u16(crop.scaleY)

	while (out.bytes.length < 0x44) out.u8(0)

	out.header(0xf, 0, 0xf004, spLength).header(2, 75, 0xf00a, 8).u32(1025).u32(0xa00)
	out.header(3, 1 + crop.properties.length, 0xf00b, optLength)

	for (const [pid, value] of crop.properties) out.u16(pid).u32(value)

	out.u16(0x4104).u32(1)

	return Uint8Array.from(out.raw(blip).bytes)
}
