import { describe, expect, it } from "vitest"
import { convertText } from "../core/convert/text/index"
import { bytesSource, ZipArchive } from "../core/opc/index"
import { decodeUtf8 } from "../core/xml/index"
import { odtBytes } from "./odtFixtures"

// An ODT's StarView metafile pictures, which Word cannot show, written to a standalone .docx as empty pictures (their
// frames kept) and reported; other pictures stay as they are.

const SVM = Uint8Array.of(0x56, 0x43, 0x4c, 0x4d, 0x54, 0x46, 0, 0, 0, 0)
const PNG = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0)

function frame(href: string): string {
	return `<draw:frame text:anchor-type="as-char" svg:width="4cm" svg:height="3cm"><draw:image xlink:href="${href}"/></draw:frame>`
}

async function converted(
	body: string,
	styles?: string,
	masters?: string
): Promise<{ parts: Map<string, string>; lossy: { kind: string; count: number }[] }> {
	const source = odtBytes({
		body,
		...(styles === undefined ? {} : { styles }),
		...(masters === undefined ? {} : { masters }),
		extra: [
			{ name: "Pictures/a.svm", data: SVM },
			{ name: "Pictures/b.png", data: PNG }
		]
	})
	const result = await convertText(source, "odt", "docx")

	if (!result.ok) throw new Error(result.refusal.message)

	const archive = await ZipArchive.open(bytesSource(result.bytes))
	const parts = new Map<string, string>()

	for (const entry of archive.entries) parts.set(entry.name, decodeUtf8(await archive.read(entry)))

	return { parts, lossy: [...result.lossy.features] }
}

describe("ODT → DOCX StarView metafile pictures", () => {
	it("leaves each one empty, its part and relationship out, and reports it", async () => {
		const { parts, lossy } = await converted(
			`<text:p>${frame("Pictures/a.svm")}${frame("Pictures/b.png")}</text:p><text:p>${frame("Pictures/a.svm")}</text:p>`
		)
		const document = parts.get("word/document.xml") ?? ""
		const rels = parts.get("word/_rels/document.xml.rels") ?? ""

		expect([...parts.keys()].filter(name => /\.svm$/iu.test(name))).toEqual([])
		expect(rels).not.toMatch(/\.svm"/u)
		expect(rels).toMatch(/\.png"/u)
		expect([...parts.keys()].some(name => name.endsWith(".png"))).toBe(true)
		// Three pictures: two empty, one embedding the PNG.
		expect(document.match(/<a:blip\b/gu)?.length).toBe(3)
		expect(document.match(/<a:blip\b[^>]*r:embed=/gu)?.length).toBe(1)
		expect(lossy).toContainEqual({ kind: "unsupportedImage", count: 2 })
	})

	it("leaves one in a header or a note out of both parts' relationships, whose other pictures stay", async () => {
		const pictures = `<text:p>${frame("Pictures/a.svm")}${frame("Pictures/b.png")}</text:p>`
		const { parts, lossy } = await converted(
			`<text:p>Body<text:note text:id="n" text:note-class="footnote"><text:note-citation>1</text:note-citation><text:note-body>${pictures}</text:note-body></text:note></text:p>`,
			undefined,
			`<style:master-page style:name="Standard" style:page-layout-name="pm1"><style:header>${pictures}</style:header></style:master-page>`
		)

		expect([...parts.keys()].filter(name => /\.svm$/iu.test(name))).toEqual([])
		expect([...parts.keys()].filter(name => name.endsWith(".png"))).toHaveLength(1)
		expect(parts.get("word/_rels/document.xml.rels")).not.toMatch(/\.svm"/u)
		expect(lossy).toContainEqual({ kind: "unsupportedImage", count: 2 })

		for (const name of ["header1", "footnotes"]) {
			const rels = parts.get(`word/_rels/${name}.xml.rels`) ?? ""
			const embedded = [...(parts.get(`word/${name}.xml`) ?? "").matchAll(/<a:blip\b[^>]*r:embed="([^"]+)"/gu)].map(match => match[1])

			expect(embedded).toHaveLength(1)
			expect(rels.match(/<Relationship /gu)).toHaveLength(1)
			expect(rels).toMatch(new RegExp(`Id="${embedded[0] ?? ""}"[^>]*\\.png"`, "u"))
		}
	})

	it("leaves a picture bullet of one out, its levels showing their bullet character", async () => {
		const image = (href: string): string =>
			`<text:list-level-style-image text:level="1" xlink:href="${href}" xlink:type="simple"><style:list-level-properties fo:width="0.4cm" fo:height="0.4cm"/></text:list-level-style-image>`
		const { parts, lossy } = await converted(
			'<text:list text:style-name="L9"><text:list-item><text:p>x</text:p></text:list-item></text:list><text:list text:style-name="L8"><text:list-item><text:p>y</text:p></text:list-item></text:list>',
			`<text:list-style style:name="L9">${image("Pictures/a.svm")}</text:list-style><text:list-style style:name="L8">${image("Pictures/b.png")}</text:list-style>`
		)
		const numbering = parts.get("word/numbering.xml") ?? ""
		const rels = parts.get("word/_rels/numbering.xml.rels") ?? ""

		expect([...parts.keys()].filter(name => /\.svm$/iu.test(name))).toEqual([])
		expect(rels).not.toMatch(/\.svm"/u)
		expect(rels).toMatch(/\.png"/u)
		// The PNG bullet stays, related from numbering.xml; the SVM one and its level's reference go.
		expect(numbering.match(/<w:numPicBullet /gu)?.length).toBe(1)
		expect(numbering.match(/<w:lvlPicBulletId /gu)?.length).toBe(1)
		const bullet = /<w:numPicBullet w:numPicBulletId="(\d+)">.*?r:id="([^"]+)"/u.exec(numbering)
		expect(rels).toContain(`Id="${bullet?.[2] ?? ""}"`)
		expect(numbering).toContain(`<w:lvlPicBulletId w:val="${bullet?.[1] ?? ""}"/>`)
		expect(numbering.match(/<w:lvlText w:val="•"\/><w:lvlJc/gu)?.length ?? 0).toBeGreaterThan(0)
		expect(lossy).toContainEqual({ kind: "unsupportedImage", count: 1 })
	})

	it("changes nothing in a document without one", async () => {
		const { parts, lossy } = await converted(`<text:p>${frame("Pictures/b.png")}</text:p>`)

		expect(parts.get("word/document.xml")).toMatch(/<a:blip\b[^>]*r:embed=/u)
		expect(lossy.some(feature => feature.kind === "unsupportedImage")).toBe(false)
	})
})
