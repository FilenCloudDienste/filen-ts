import { describe, expect, it } from "vitest"
import { bytesSource } from "@filen/office/core/opc"
import { translateOdt } from "../core/odt/index"
import { convertText } from "../core/convert/text/index"
import { exifJpeg, odtBytes, translated } from "./odtFixtures"

// What an ODT translation approximates is flagged on the blocks that show it, and only there; a document nested
// past what the translator follows is refused as malformed.

const PNG = Uint8Array.from(
	atob("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAAMIM/4EAAB/uBfsL2WiLAAAAAElFTkSuQmCC"),
	c => c.charCodeAt(0)
)

function picture(graphic: string): Parameters<typeof odtBytes>[0] {
	return {
		automatic: `<style:style style:name="fr1" style:family="graphic"><style:graphic-properties ${graphic}/></style:style>`,
		body: '<text:p><draw:frame draw:style-name="fr1" text:anchor-type="as-char" svg:width="1cm" svg:height="1cm"><draw:image xlink:href="Pictures/a.png"/></draw:frame></text:p>',
		extra: [{ name: "Pictures/a.png", data: PNG }]
	}
}

describe("ODT nesting", () => {
	for (const [name, open, close] of [
		[
			"frames",
			'<text:p><draw:frame text:anchor-type="as-char" svg:width="1cm" svg:height="1cm"><draw:text-box>',
			"</draw:text-box></draw:frame></text:p>"
		],
		[
			"tables",
			"<table:table><table:table-column/><table:table-row><table:table-cell>",
			"</table:table-cell></table:table-row></table:table>"
		],
		[
			"notes",
			'<text:p><text:note text:note-class="footnote"><text:note-citation>1</text:note-citation><text:note-body>',
			"</text:note-body></text:note></text:p>"
		],
		["spans", "<text:span>", "</text:span>"],
		["lists", "<text:list><text:list-item>", "</text:list-item></text:list>"],
		["shape groups", "<draw:g>", "</draw:g>"]
	] as const) {
		it(`refuses ${name} nested 2,000 deep as malformed`, async () => {
			const inline = name === "spans" || name === "shape groups"
			const inner =
				name === "spans" ? "x" : name === "shape groups" ? '<draw:rect svg:width="1cm" svg:height="1cm"/>' : "<text:p>x</text:p>"
			const nested = `${open.repeat(2000)}${inner}${close.repeat(2000)}`
			const body = inline ? `<text:p>${nested}</text:p>` : nested
			const result = await translateOdt(bytesSource(odtBytes({ body })))

			expect(result.ok).toBe(false)
			if (!result.ok) expect(result.reason).toBe("malformed")
		})
	}

	it("translates ordinary nesting (a list ten deep in a table in a frame)", async () => {
		const list = `${"<text:list><text:list-item>".repeat(10)}<text:p>deep</text:p>${"</text:list-item></text:list>".repeat(10)}`
		const body = `<text:p><draw:frame text:anchor-type="as-char" svg:width="5cm" svg:height="5cm"><draw:text-box><table:table><table:table-column/><table:table-row><table:table-cell>${list}</table:table-cell></table:table-row></table:table></draw:text-box></draw:frame></text:p>`

		await expect(translated({ body })).resolves.toBeDefined()
	})
})

describe("ODT lossy flags", () => {
	it("flags the blocks whose common paragraph style is approximated, and the document", async () => {
		const translation = await translated({
			styles: '<style:style style:name="Low" style:family="paragraph"><style:text-properties fo:text-transform="lowercase"/></style:style><style:style style:name="Child" style:family="paragraph" style:parent-style-name="Low"/>',
			automatic: '<style:style style:name="P1" style:family="paragraph" style:parent-style-name="Child"/>',
			body: '<text:p text:style-name="Low">AAA</text:p><text:p>plain</text:p><text:p text:style-name="P1">BBB</text:p>'
		})

		expect(translation.origins.map(origin => origin.lossy.includes("textTransform"))).toEqual([true, false, true])
		expect(translation.lossy.get("textTransform")).toBe(2)
	})

	it("counts what only an unused common style approximates once for the document", async () => {
		const translation = await translated({
			styles: '<style:style style:name="Unused" style:family="paragraph"><style:text-properties fo:text-transform="capitalize"/></style:style>',
			body: "<text:p>plain</text:p>"
		})

		expect(translation.origins[0]?.lossy).toEqual([])
		expect(translation.lossy.get("textTransform")).toBe(1)
	})

	it("flags every paragraph of an automatic style it approximates, and every span of one, not only the first", async () => {
		const translation = await translated({
			automatic:
				'<style:style style:name="P3" style:family="paragraph"><style:text-properties fo:text-transform="lowercase"/></style:style><style:style style:name="T2" style:family="text"><style:text-properties style:text-rotation-angle="90"/></style:style>',
			body: '<text:p text:style-name="P3">ONE</text:p><text:p text:style-name="P3">TWO</text:p><text:p>plain</text:p><text:p text:style-name="P3">THREE</text:p><text:p>a <text:span text:style-name="T2">b</text:span></text:p><text:p>c <text:span text:style-name="T2">d</text:span></text:p>'
		})

		expect(translation.origins.map(origin => origin.lossy.includes("textTransform"))).toEqual([true, true, false, true, false, false])
		expect(translation.origins.map(origin => origin.lossy.includes("textEffect"))).toEqual([false, false, false, false, true, true])
		expect(translation.lossy.get("textTransform")).toBe(3)
		expect(translation.lossy.get("textEffect")).toBe(2)
	})

	it("flags an index kept as its entries, and a bookmark between blocks", async () => {
		const translation = await translated({
			body: '<text:alphabetical-index text:name="idx"><text:alphabetical-index-source/><text:index-body><text:p>entry</text:p></text:index-body></text:alphabetical-index><text:bookmark text:name="b"/><text:p>after</text:p>'
		})

		expect(translation.origins[0]?.lossy).toContain("index")
		expect(translation.origins[1]?.lossy).toContain("bookmark")
		expect(translation.origins[2]?.lossy).toEqual([])
	})

	it("does not flag LibreOffice's zero crop rectangle or neutral adjustments", async () => {
		const translation = await translated(
			picture('fo:clip="rect(0cm, 0cm, 0cm, 0cm)" draw:luminance="0%" draw:contrast="0%" draw:gamma="100%"')
		)

		expect(translation.lossy.has("imageAdjustment")).toBe(false)
	})

	for (const graphic of ['fo:clip="rect(0.5cm, 0cm, 0cm, 0cm)"', 'draw:gamma="150%"', 'draw:luminance="10%"']) {
		it(`flags an image adjustment it does not translate (${graphic})`, async () => {
			expect((await translated(picture(graphic))).lossy.has("imageAdjustment")).toBe(true)
		})
	}

	it("translates a crop as a:srcRect of the picture's own size (2 px at 96 dpi: 1.5 pt)", async () => {
		const translation = await translated(picture('fo:clip="rect(0.375pt, 0pt, 0pt, 0.75pt)"'))
		const document = new TextDecoder().decode(translation.parts.get("word/document.xml") as Uint8Array)

		expect(document).toContain('<a:srcRect l="50000" t="25000"/>')
		expect(translation.lossy.has("imageAdjustment")).toBe(false)
	})

	it("flags a crop of a picture whose own size it cannot read", async () => {
		const parts = picture('fo:clip="rect(0.375pt, 0pt, 0pt, 0.75pt)"')
		const unreadable = { ...parts, extra: [{ name: "Pictures/a.png", data: PNG.slice(0, 12) }] }
		const translation = await translated(unreadable)

		expect(translation.lossy.has("imageAdjustment")).toBe(true)
		expect(new TextDecoder().decode(translation.parts.get("word/document.xml") as Uint8Array)).not.toContain("srcRect")
	})

	it("translates a crop of a camera JPEG whose frame header follows a long EXIF segment", async () => {
		// 40 × 20 px at 96 dpi: 30 × 15 pt; the header lies past the first bytes sniffed.
		const translation = await translated({
			automatic:
				'<style:style style:name="fr1" style:family="graphic"><style:graphic-properties fo:clip="rect(3.75pt, 0pt, 0pt, 15pt)"/></style:style>',
			body: '<text:p><draw:frame draw:style-name="fr1" text:anchor-type="as-char" svg:width="1cm" svg:height="1cm"><draw:image xlink:href="Pictures/a.jpg"/></draw:frame></text:p>',
			extra: [{ name: "Pictures/a.jpg", data: exifJpeg(40, 20, 20_000) }]
		})
		const document = new TextDecoder().decode(translation.parts.get("word/document.xml") as Uint8Array)

		expect(document).toContain('<a:srcRect l="50000" t="25000"/>')
		expect(translation.lossy.has("imageAdjustment")).toBe(false)
		expect(translation.pictureSizes?.get("Pictures/a.jpg")).toEqual({ width: 30, height: 15 })
	})

	it("reads no JPEG past its first bytes where no style crops", async () => {
		const translation = await translated({
			body: '<text:p><draw:frame text:anchor-type="as-char" svg:width="1cm" svg:height="1cm"><draw:image xlink:href="Pictures/a.jpg"/></draw:frame></text:p>',
			extra: [{ name: "Pictures/a.jpg", data: exifJpeg(40, 20, 20_000) }]
		})

		expect(translation.pictureSizes?.has("Pictures/a.jpg")).toBe(false)
	})

	it("scales a tile sized by lengths by its JPEG's own size, however long the EXIF segment before its header", async () => {
		// 400 × 200 px at 96 dpi: 300 × 150 pt.
		const tiled = async (exifBytes: number, href: string) => {
			const translation = await translated({
				styles: `<draw:fill-image draw:name="Photo" xlink:href="${href}"/>`,
				automatic:
					'<style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:fill="bitmap" draw:fill-image-name="Photo" style:repeat="repeat" draw:fill-image-width="30pt" draw:fill-image-height="30pt"/></style:style>',
				body: '<text:p><draw:rect draw:style-name="gr1" text:anchor-type="as-char" svg:width="10cm" svg:height="8cm"/><draw:frame text:anchor-type="as-char" svg:width="1cm" svg:height="1cm"><draw:image xlink:href="Pictures/other.jpg"/></draw:frame></text:p>',
				extra: [
					{ name: "Pictures/a b.jpg", data: exifJpeg(400, 200, exifBytes) },
					{ name: "Pictures/other.jpg", data: exifJpeg(40, 20, 20_000) }
				]
			})

			// Neither filling nor cropped: not read further, nor counted as read to no size.
			expect(translation.pictureSizes?.has("Pictures/other.jpg")).toBe(false)
			expect(translation.unsizedPictures).toBeUndefined()

			return /<a:tile [^>]*>/.exec(new TextDecoder().decode(translation.parts.get("word/document.xml") as Uint8Array))?.[0]
		}
		const short = await tiled(16, "Pictures/a%20b.jpg")

		expect(short).toContain('sx="10000" sy="20000"')
		expect(await tiled(20_000, "Pictures/a%20b.jpg")).toBe(short)
		expect(await tiled(20_000, "./Pictures/a%20b.jpg")).toBe(short)
	})

	it("translates image opacity as DrawingML alpha", async () => {
		const translation = await translated(picture('draw:image-opacity="40%"'))
		const document = new TextDecoder().decode(translation.parts.get("word/document.xml") as Uint8Array)

		expect(document).toContain('<a:alphaModFix amt="40000"/>')
		expect(translation.lossy.has("imageAdjustment")).toBe(false)
	})

	it("lists styles.xml origins in stream order", async () => {
		const translation = await translated({
			masters:
				'<style:master-page style:name="Standard" style:page-layout-name="pm1"><style:header><text:p>H</text:p></style:header><style:footer><text:p>F</text:p></style:footer></style:master-page><style:master-page style:name="Second" style:page-layout-name="pm1"><style:header><text:p>H2</text:p></style:header><style:footer><text:p>F2</text:p></style:footer></style:master-page>',
			automatic: '<style:style style:name="P2" style:family="paragraph" style:master-page-name="Second"/>',
			body: '<text:p>one</text:p><text:p text:style-name="P2">two</text:p>'
		})
		const starts = translation.origins.filter(origin => origin.stream === "styles.xml").map(origin => origin.start)

		expect(starts.length).toBeGreaterThanOrEqual(4)
		expect(starts).toEqual([...starts].sort((a, b) => a - b))
	})
})

describe("ODT macros", () => {
	it("counts a Basic library the WordprocessingML package cannot hold, and a .docx conversion reports it", async () => {
		const basic = {
			body: "<text:p>a</text:p>",
			extra: [
				{
					name: "Basic/Standard/Module1.xml",
					data: new TextEncoder().encode(
						'<?xml version="1.0" encoding="UTF-8"?><script:module xmlns:script="http://openoffice.org/2000/script" script:name="Module1" script:language="StarBasic">Sub Main\nEnd Sub</script:module>'
					)
				}
			]
		}

		expect((await translated(basic)).lossy.get("macros")).toBe(1)
		expect((await translated({ body: "<text:p>a</text:p>" })).lossy.has("macros")).toBe(false)

		const converted = await convertText(odtBytes(basic), "odt", "docx")

		if (!converted.ok) throw new Error(converted.refusal.message)

		expect(converted.lossy.features).toContainEqual({ kind: "macros", count: 1 })
	})
})
