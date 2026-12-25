import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { convertText } from "../core/convert/text/index"
import { bytesSource, ZipArchive } from "../core/opc/index"
import { decodeUtf8 } from "../core/xml/index"
import { pageLines, type LineInfo } from "./layoutFixtures"
import { CORPUS_DIR } from "./corpusDir"
import { layOutOdt, odtBytes, odtLayout, partText, translated, type OdtParts } from "./odtFixtures"

// Expected distances are LibreOffice 7.5's PDF export of the same documents, in points.
const PX = 0.75
const STYLES =
	'<style:default-style style:family="paragraph"><style:text-properties style:font-name="Liberation Sans" fo:font-size="12pt"/></style:default-style>'
const LETTER = join(CORPUS_DIR, "odt", "govuk__UKHSA_MMRV_catch-up_letter_template_01_FINAL_.odt")
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

async function lines(parts: OdtParts): Promise<LineInfo[]> {
	const { layout } = await odtLayout(odtBytes({ styles: STYLES, ...parts }))

	return pageLines(layout, 0).filter(line => line.region === 0)
}

function top(all: readonly LineInfo[], text: string): number {
	const found = all.find(item => item.text.includes(text))

	if (found === undefined) throw new Error(`no line ${text}`)

	return found.top * PX
}

describe("text wrapped around an ODT drawing shape", () => {
	const shape = (path: string, mirror: boolean): OdtParts => ({
		automatic:
			'<style:style style:family="graphic" style:name="a1"><style:graphic-properties style:wrap="none" draw:fill="none" draw:stroke="solid" svg:stroke-width="0.007in" style:horizontal-rel="page" style:vertical-rel="paragraph" style:horizontal-pos="from-left" style:vertical-pos="from-top"/></style:style>',
		body: `<text:p>Anchor<draw:custom-shape svg:x="1in" svg:y="0.3in" svg:width="5in" svg:height="0.5in" draw:style-name="a1" text:anchor-type="paragraph"><draw:enhanced-geometry svg:viewBox="0 0 100 100" draw:enhanced-path="${path}"${mirror ? ' draw:mirror-vertical="true"' : ""}/></draw:custom-shape></text:p>${[0, 1, 2, 3].map(index => `<text:p>Line ${index}</text:p>`).join("")}`
	})

	it.each([
		["a line at the frame's top", "M 0 0 L 100 0 N", false, [21.9, 35.7, 49.5]],
		["a line mirrored to the frame's bottom", "M 0 0 L 100 0 N", true, [13.8, 27.6, 41.4]],
		["a line across the frame's middle", "M 0 50 L 100 50 N", false, [13.8, 39.9, 53.7]],
		["a rectangle filling the frame", "M 0 0 L 100 0 100 100 0 100 Z N", false, [58, 71.8, 85.6]]
	])("follows the drawn path and its stroke, not the frame: %s", async (_, path, mirror, expected) => {
		const all = await lines(shape(path, mirror))

		expect(expected.map((_, index) => top(all, `Line ${index}`) - top(all, "Anchor"))).toEqual(
			expected.map(value => expect.closeTo(value, 0))
		)
	})
})

describe("an as-char draw:g", () => {
	const group = (members: string): OdtParts => ({
		automatic: '<style:style style:family="graphic" style:name="g"><style:graphic-properties/></style:style>',
		body: `<text:p>Before</text:p><text:p><draw:g draw:style-name="g" text:anchor-type="as-char">${members}</draw:g></text:p><text:p>After</text:p>`,
		extra: [{ name: "Pictures/a.png", data: PNG }]
	})
	const picture = (x: string, y: string): string =>
		`<draw:frame svg:x="${x}" svg:y="${y}" svg:width="0.5in" svg:height="0.2in"><draw:image xlink:href="Pictures/a.png"/></draw:frame>`

	it("is one character as tall as its members, with no line below it", async () => {
		const all = await lines(group(picture("0in", "0in") + picture("0in", "0.3in")))

		expect(top(all, "After") - top(all, "Before")).toBeCloseTo(49.9, 0)
	})

	it("keeps a drawing in a member's text in that text", async () => {
		const box = `<draw:frame svg:x="0in" svg:y="0in" svg:width="1in" svg:height="0.5in"><draw:text-box><text:p>${picture("0in", "0in").replace("<draw:frame ", '<draw:frame text:anchor-type="as-char" ')}</text:p></draw:text-box></draw:frame>`
		const document = partText(await translated(group(box + picture("0in", "0.6in"))), "word/document.xml")
		const text = /<w:txbxContent>(.*?)<\/w:txbxContent>/su.exec(document)?.[1] ?? ""

		expect(text).toContain("<pic:pic>")
		expect(document.match(/<wp:inline/gu)?.length).toBe(2)
	})

	it("is written as one inline group of its members", async () => {
		const document = partText(await translated(group(picture("0.1in", "0in") + picture("0in", "0.3in"))), "word/document.xml")

		expect(document.match(/<wp:inline/gu)?.length).toBe(1)
		expect(document).not.toContain("<wp:anchor")
		expect(document).toContain('<wp:extent cx="548640" cy="457200"/>')
		expect(document.match(/<pic:pic>/gu)?.length).toBe(2)
	})
})

describe("a floating draw:g", () => {
	const style = (name: string, properties: string): string =>
		`<style:style style:family="graphic" style:name="${name}"><style:graphic-properties ${properties}/></style:style>`
	const BEHIND =
		'style:wrap="run-through" style:run-through="background" style:horizontal-rel="page" style:horizontal-pos="from-left" style:vertical-rel="page" style:vertical-pos="from-top" fo:margin-left="1pt"'
	const parts = (group: string, members: string, attributes = 'text:anchor-type="paragraph" draw:z-index="5"'): OdtParts => ({
		automatic:
			style("g", group) +
			style("m", 'draw:fill="solid" draw:fill-color="#112233" draw:stroke="none" style:run-through="foreground" style:wrap="none"'),
		body: `<text:p>Line 0<draw:g draw:style-name="g" ${attributes}>${members}</draw:g></text:p>${[1, 2, 3, 4, 5, 6, 7, 8].map(index => `<text:p>Line ${index}</text:p>`).join("")}`
	})
	const rect = (x: string, y: string, content = ""): string =>
		`<draw:rect draw:style-name="m" svg:x="${x}" svg:y="${y}" svg:width="2cm" svg:height="1cm">${content}</draw:rect>`
	const anchors = async (from: OdtParts): Promise<string[]> =>
		partText(await translated(from), "word/document.xml").match(/<wp:anchor .*?<\/wp:anchor>/gsu) ?? []

	it.each([
		["its members", rect("3cm", "4cm") + rect("7cm", "4cm")],
		["a nested group's", `<draw:g>${rect("3cm", "4cm")}<draw:g draw:style-name="m">${rect("7cm", "4cm")}</draw:g></draw:g>`]
	])("places and wraps %s by the group's style, layer and anchor", async (_, members) => {
		const drawn = await anchors(parts(BEHIND, members))

		expect(drawn).toHaveLength(2)

		for (const [k, anchor] of drawn.entries()) {
			expect(anchor).toMatch(/^<wp:anchor [^>]*distL="12700"[^>]* relativeHeight="7" behindDoc="1"/u)
			expect(anchor).toContain(`<wp:positionH relativeFrom="page"><wp:posOffset>${k === 0 ? "1080000" : "2520000"}</wp:posOffset>`)
			expect(anchor).toContain('<wp:positionV relativeFrom="page"><wp:posOffset>1440000</wp:posOffset>')
			expect(anchor).toContain("<wp:wrapNone/>")
			expect(anchor).toContain('<a:srgbClr val="112233"/>')
		}

		const all = await lines(parts(BEHIND, members))
		const tops = [0, 1, 2, 3, 4, 5, 6, 7, 8].map(index => top(all, `Line ${index}`))

		expect(tops.slice(1).map((value, k) => value - (tops[k] ?? 0))).toEqual(
			Array.from({ length: 8 }, () => expect.closeTo((tops[1] ?? 0) - (tops[0] ?? 0), 1))
		)
	})

	it("leaves a drawing in a member's text to its own anchor", async () => {
		const inner =
			'<text:p><draw:rect draw:style-name="m" text:anchor-type="paragraph" svg:x="1cm" svg:y="0cm" svg:width="1cm" svg:height="1cm"/></text:p>'
		const document = partText(await translated(parts(BEHIND, rect("3cm", "4cm", inner))), "word/document.xml")
		const text = /<w:txbxContent>(.*?)<\/w:txbxContent>/su.exec(document)?.[1] ?? ""

		expect(text).toContain('relativeHeight="2" behindDoc="0"')
		expect(text).toContain('<wp:positionH relativeFrom="column"><wp:posOffset>360000</wp:posOffset>')
		expect(text).toContain("<wp:wrapTopAndBottom/>")
	})

	it("aligns the group's bounds, not each member", async () => {
		const right = BEHIND.replace('style:horizontal-pos="from-left"', 'style:horizontal-pos="right"')
		const drawn = await anchors(parts(right, rect("3cm", "4cm") + rect("7cm", "6cm")))

		expect(drawn).toHaveLength(1)
		expect(drawn[0]).toContain('<wp:positionH relativeFrom="page"><wp:align>right</wp:align>')
		expect(drawn[0]).toContain('<wp:positionV relativeFrom="page"><wp:posOffset>1440000</wp:posOffset>')
		expect(drawn[0]).toContain('<wp:extent cx="2160000" cy="1080000"/>')
		expect(drawn[0]?.match(/<wps:wsp>/gu)).toHaveLength(2)
	})

	it("keeps an aligned group among the page's blocks a drawing for each member, where they are written", async () => {
		const right = BEHIND.replace('style:horizontal-pos="from-left"', 'style:horizontal-pos="right"')
		const members = rect("3cm", "4cm") + rect("7cm", "6cm")
		const drawn = await anchors({
			...parts(right, ""),
			body: `<draw:g draw:style-name="g" text:anchor-type="page" text:anchor-page-number="1">${members}</draw:g><text:p>Text</text:p>`
		})

		expect(drawn.map(anchor => /<wp:positionH relativeFrom="page"><wp:posOffset>(\d+)</u.exec(anchor)?.[1])).toEqual([
			"1080000",
			"2520000"
		])
	})
})

describe("a line of as-char objects", () => {
	const line = (content: string, height = "0.5in"): OdtParts => ({
		automatic: '<style:style style:family="graphic" style:name="g"><style:graphic-properties/></style:style>',
		body: `<text:p>Before</text:p><text:p>${content.replace("FRAME", `<draw:frame draw:style-name="g" text:anchor-type="as-char" svg:width="0.5in" svg:height="${height}"><draw:image xlink:href="Pictures/a.png"/></draw:frame>`)}</text:p><text:p>After</text:p>`,
		extra: [{ name: "Pictures/a.png", data: PNG }]
	})

	it.each([
		["a picture alone is as tall as the picture", "FRAME", "0.5in", 49.9],
		["a small picture alone is not raised to the font's height", "FRAME", "0.05in", 17.5]
	])("%s", async (_, content, height, expected) => {
		const all = await lines(line(content, height))

		expect(top(all, "After") - top(all, "Before")).toBeCloseTo(expected, 0)
	})

	it("a picture beside text keeps the text's descent below it (LibreOffice: 53 pt)", async () => {
		const all = await lines(line("text FRAME text"))

		expect(top(all, "After") - top(all, "Before")).toBeGreaterThan(49.9 + 2)
	})

	it("is left out of a converted .docx, which counts it where objects are inline", async () => {
		const converted = await convertText(odtBytes({ styles: STYLES, ...line("FRAME") }), "odt", "docx")

		if (!converted.ok) throw new Error(converted.refusal.message)

		const archive = await ZipArchive.open(bytesSource(converted.bytes))
		const settings = archive.get("word/settings.xml")

		expect(settings === undefined ? "" : decodeUtf8(await archive.read(settings))).not.toContain("object-line-height")
		expect(converted.lossy.features.map(feature => feature.kind)).toContain("objectLineHeight")
	})

	it("is asked for by the translation's settings", async () => {
		expect(partText(await translated(line("FRAME")), "word/settings.xml")).toContain(
			'<w:compatSetting w:name="object-line-height" w:uri="urn:oasis:names:tc:opendocument:xmlns:style:1.0" w:val="objects"/>'
		)
	})
})

// A letter with an as-char logo group and a rule drawn at the foot of its frame: one page in LibreOffice.
it.skipIf(!existsSync(LETTER))("lays out a letter with an as-char group and a drawn rule on LibreOffice's one page", async () => {
	expect((await layOutOdt(new Uint8Array(readFileSync(LETTER)))).pages).toBe(1)
})
