import { describe, expect, it } from "vitest"
import { convertText } from "../core/convert/text/index"
import { bytesSource, ZipArchive } from "../core/opc/index"
import { translateOdt, type OdtTranslation } from "../core/odt/index"
import { decodeUtf8, encodeUtf8, parseXml } from "../core/xml/index"
import { buildDocx, NAMESPACES, p, type ExtraPart, type SyntheticDocx } from "./docxSynthetic"

// DOCX → ODT writes Office Math as formula objects: each equation a MathML document of its own ("Object N/"),
// shown inline by a draw:frame holding a draw:object, never flattened to its text.

const MATHML = "http://www.w3.org/1998/Math/MathML"

function run(text: string, rPr = ""): string {
	return `<m:r>${rPr}<m:t>${text}</m:t></m:r>`
}

// x = (−b ± √(b² − 4ac)) / 2a
const QUADRATIC =
	"<m:oMath>" +
	run("x=") +
	"<m:f><m:num>" +
	run("-b±") +
	'<m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg/><m:e>' +
	"<m:sSup><m:e>" +
	run("b") +
	"</m:e><m:sup>" +
	run("2") +
	"</m:sup></m:sSup>" +
	run("-4ac") +
	"</m:e></m:rad></m:num><m:den>" +
	run("2a") +
	"</m:den></m:f></m:oMath>"

const STYLES_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"

function styles(inner: string): ExtraPart {
	return {
		name: "word/styles.xml",
		contentType: STYLES_TYPE,
		data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles ${NAMESPACES}>${inner}</w:styles>`
	}
}

const CHART = `<?xml version="1.0" encoding="UTF-8"?><c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
	<c:chart><c:plotArea><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>
		<c:ser><c:idx val="0"/><c:order val="0"/><c:tx><c:strRef><c:f>Sheet1!$B$1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>Sales</c:v></c:pt></c:strCache></c:strRef></c:tx>
			<c:cat><c:strRef><c:f>Sheet1!$A$2:$A$3</c:f><c:strCache><c:ptCount val="2"/><c:pt idx="0"><c:v>North</c:v></c:pt><c:pt idx="1"><c:v>South</c:v></c:pt></c:strCache></c:strRef></c:cat>
			<c:val><c:numRef><c:f>Sheet1!$B$2:$B$3</c:f><c:numCache><c:ptCount val="2"/><c:pt idx="0"><c:v>3</c:v></c:pt><c:pt idx="1"><c:v>5</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser>
		<c:axId val="1"/><c:axId val="2"/></c:barChart>
		<c:catAx><c:axId val="1"/><c:axPos val="b"/><c:crossAx val="2"/></c:catAx><c:valAx><c:axId val="2"/><c:axPos val="l"/><c:crossAx val="1"/></c:valAx>
	</c:plotArea></c:chart></c:chartSpace>`

async function converted(
	body: string,
	extra: SyntheticDocx = {}
): Promise<{
	readonly content: string
	readonly styles: string
	readonly manifest: string
	readonly files: ReadonlyMap<string, Uint8Array>
	readonly lossy: readonly { kind: string; count: number }[]
	readonly translation: OdtTranslation
}> {
	const result = await convertText(buildDocx({ ...extra, body: `${body}${p("After")}` }), "docx", "odt")

	if (!result.ok) throw new Error(result.refusal.message)

	const archive = await ZipArchive.open(bytesSource(result.bytes))
	const files = new Map<string, Uint8Array>()

	for (const entry of archive.entries) files.set(entry.name, await archive.read(entry))

	const content = decodeUtf8(files.get("content.xml") ?? new Uint8Array())

	expect(() => parseXml(encodeUtf8(content))).not.toThrow()

	const translated = await translateOdt(bytesSource(result.bytes), { strict: true })

	if (!translated.ok) throw new Error(translated.message)

	return {
		content,
		styles: decodeUtf8(files.get("styles.xml") ?? new Uint8Array()),
		manifest: decodeUtf8(files.get("META-INF/manifest.xml") ?? new Uint8Array()),
		files,
		lossy: [...result.lossy.features],
		translation: translated.translation
	}
}

function replacement(files: ReadonlyMap<string, Uint8Array>, path: string): string {
	const bytes = files.get(`ObjectReplacements/${path}`)

	expect(bytes).toBeDefined()

	const markup = decodeUtf8(bytes ?? new Uint8Array())
	const document = parseXml(encodeUtf8(markup))

	expect(document.localName(document.documentElement())).toBe("svg")

	return markup
}

function nested(depth: number): string {
	return `<m:oMath>${"<m:f><m:num>".repeat(depth)}${run("x")}${"</m:num><m:den/></m:f>".repeat(depth)}</m:oMath>`
}

function formula(files: ReadonlyMap<string, Uint8Array>, path: string): string {
	const bytes = files.get(`${path}/content.xml`)

	expect(bytes).toBeDefined()

	const markup = decodeUtf8(bytes ?? new Uint8Array())
	const document = parseXml(encodeUtf8(markup))

	expect(document.localName(document.documentElement())).toBe("math")
	expect(markup).toContain(`xmlns="${MATHML}"`)

	return markup
}

describe("DOCX → ODT Office Math", () => {
	it("writes an inline equation as a formula object with its layout schemata", async () => {
		const { content, manifest, files, lossy, translation } = await converted(
			`<w:p><w:r><w:t xml:space="preserve">Roots: </w:t></w:r>${QUADRATIC}</w:p>`
		)

		expect(content).toMatch(
			/<draw:frame draw:style-name="[^"]+" draw:name="[^"]+" text:anchor-type="as-char" svg:width="[\d.]+cm" svg:height="[\d.]+cm"><draw:object xlink:href="\.\/Object 1" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"\/><draw:image xlink:href="\.\/ObjectReplacements\/Object 1" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"\/><\/draw:frame>/u
		)
		// Not flattened into the paragraph's text.
		expect(content).not.toContain("x=-b±b2-4ac2a")
		expect(manifest).toContain(
			'manifest:full-path="Object 1/" manifest:version="1.3" manifest:media-type="application/vnd.oasis.opendocument.formula"'
		)
		expect(manifest).toContain('manifest:full-path="Object 1/content.xml"')

		const math = formula(files, "Object 1")

		expect(math).toContain("<mfrac>")
		expect(math).toContain("<msqrt>")
		expect(math).toContain("<msup><mi>b</mi><mn>2</mn></msup>")
		expect(math).not.toContain('display="block"')
		expect(lossy.find(feature => feature.kind === "math")).toBeUndefined()

		// A replacement drawing readers that do not format formulas show.
		const svg = replacement(files, "Object 1")

		expect(svg).toContain("<polyline")
		expect(svg).toMatch(/<text [^>]*font-style="italic"[^>]*>x<\/text>/u)
		expect(manifest).toContain('manifest:full-path="ObjectReplacements/Object 1" manifest:media-type="image/svg+xml"')
		expect(translation.origins[0]?.lossy ?? []).not.toContain("embeddedObject")
		// Read back, the formula object is the equation again, not its replacement picture.
		const document = decodeUtf8(translation.parts.get("word/document.xml") as Uint8Array)

		expect(document).toMatch(/<m:oMath [^>]*>.*<m:f>.*<m:rad>/u)
		expect([...translation.parts.keys()].some(name => /^word\/media\/image\d+\.svg$/u.test(name))).toBe(false)
	})

	it("writes a display equation as block math, one object for a repeated equation, a border box as menclose", async () => {
		const boxed = `<m:oMathPara><m:oMath><m:borderBox><m:e>${run("E=m")}<m:sSup><m:e>${run("c")}</m:e><m:sup>${run("2")}</m:sup></m:sSup></m:e></m:borderBox></m:oMath></m:oMathPara>`
		const { content, manifest, files, lossy } = await converted(`<w:p>${boxed}</w:p><w:p>${boxed}</w:p>`)

		expect(content.match(/<draw:object xlink:href="\.\/Object 1"/gu)?.length).toBe(2)
		expect(files.has("Object 2/content.xml")).toBe(false)
		expect(manifest.match(/opendocument\.formula/gu)?.length).toBe(1)

		const math = formula(files, "Object 1")

		expect(math).toContain('display="block"')
		expect(math).toContain('<menclose notation="top bottom left right">')
		expect(lossy.find(feature => feature.kind === "math")).toBeUndefined()
	})

	it("keeps a struck term struck, not boxed, when read back", async () => {
		const struck =
			'<m:borderBox><m:borderBoxPr><m:hideTop m:val="1"/><m:hideBot m:val="1"/><m:hideLeft m:val="1"/><m:hideRight m:val="1"/>' +
			`<m:strikeTLBR m:val="1"/></m:borderBoxPr><m:e>${run("x")}</m:e></m:borderBox>`
		const { files, translation } = await converted(`<w:p><m:oMath>${struck}</m:oMath></w:p>`)

		expect(formula(files, "Object 1")).toContain('<menclose notation="downdiagonalstrike">')
		expect(decodeUtf8(translation.parts.get("word/document.xml") as Uint8Array)).toContain(
			struck.slice(0, struck.indexOf("</m:borderBoxPr>"))
		)
	})

	it("draws the replacement in the runs' colours, and all of what a phantom leaves outside its box", async () => {
		const colored = '<w:rPr><w:color w:val="ff0000"/></w:rPr>'
		const { files } = await converted(
			`<w:p><m:oMath><m:f><m:num>${run("a", colored)}</m:num><m:den>${run("b")}</m:den></m:f></m:oMath></w:p>` +
				`<w:p><m:oMath>${run("Z")}<m:phant><m:phantPr><m:zeroWid m:val="1"/></m:phantPr><m:e>${run("abcdefgh")}</m:e></m:phant></m:oMath></w:p>`
		)
		const fraction = replacement(files, "Object 1")
		const overhung = replacement(files, "Object 2")

		expect(fraction).toMatch(/<text [^>]*fill="#FF0000"[^>]*>a<\/text>/u)
		expect(fraction).toMatch(/<text (?![^>]*fill=)[^>]*>b<\/text>/u)
		expect(fraction).not.toMatch(/<rect [^>]*fill=/u)

		const width = Number(/viewBox="0 0 ([\d.]+) /u.exec(overhung)?.[1])
		const ends = [...overhung.matchAll(/<text x="([\d.]+)"[^>]* textLength="([\d.]+)"/gu)].map(
			match => Number(match[1]) + Number(match[2])
		)

		expect(ends.length).toBeGreaterThan(1)
		expect(width).toBeGreaterThanOrEqual(Math.max(...ends) - 0.01)
	})

	it("sets the equation at the size its runs state", async () => {
		const sized = `<w:p><m:oMath>${run("a+b", '<w:rPr><w:sz w:val="28"/></w:rPr>')}</m:oMath></w:p>`
		const { files } = await converted(sized)

		expect(formula(files, "Object 1")).toContain('<mstyle mathsize="14pt">')
	})

	it("sets the equation at its character style's, its paragraph style's or the document's default size", async () => {
		const { content, files } = await converted(
			`<w:p><m:oMath>${run("a")}</m:oMath></w:p>` +
				`<w:p><w:pPr><w:pStyle w:val="Big"/></w:pPr><m:oMath>${run("b")}</m:oMath></w:p>` +
				`<w:p><m:oMath>${run("c", '<w:rPr><w:rStyle w:val="Small"/></w:rPr>')}</m:oMath></w:p>`,
			{
				relationships: [{ id: "rIdStyles", type: "styles", target: "styles.xml" }],
				parts: [
					styles(
						'<w:docDefaults><w:rPrDefault><w:rPr><w:sz w:val="20"/></w:rPr></w:rPrDefault></w:docDefaults>' +
							'<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
							'<w:style w:type="paragraph" w:styleId="Big"><w:name w:val="Big"/><w:basedOn w:val="Normal"/><w:rPr><w:sz w:val="28"/></w:rPr></w:style>' +
							'<w:style w:type="character" w:styleId="Small"><w:name w:val="Small"/><w:rPr><w:sz w:val="16"/></w:rPr></w:style>'
					)
				]
			}
		)

		expect(formula(files, "Object 1")).toContain('<mstyle mathsize="10pt">')
		expect(formula(files, "Object 2")).toContain('<mstyle mathsize="14pt">')
		expect(formula(files, "Object 3")).toContain('<mstyle mathsize="8pt">')

		// The frame is sized at that size too: the 14 pt equation's frame is taller than the 10 pt one's.
		const heights = [...content.matchAll(/<draw:frame [^>]*svg:height="([\d.]+)cm"/gu)].map(match => Number(match[1]))

		expect(heights).toHaveLength(3)
		expect(heights[1] ?? 0).toBeGreaterThan(heights[0] ?? 0)
	})

	it("aligns a display equation's paragraph as the equation is aligned", async () => {
		const display = (jc: string): string =>
			`<w:p><w:pPr><w:jc w:val="left"/></w:pPr><m:oMathPara>${jc === "" ? "" : `<m:oMathParaPr><m:jc m:val="${jc}"/></m:oMathParaPr>`}<m:oMath>${run("y")}</m:oMath></m:oMathPara></w:p>`
		const { content, lossy } = await converted(`${display("")}${display("right")}`)
		const alignment = (n: number): string | undefined => {
			const name = [...content.matchAll(/<text:p text:style-name="([^"]+)">(?:(?!<\/text:p>).)*<draw:object/gu)][n]?.[1] ?? ""
			const style = new RegExp(`<style:style style:name="${name}"[^>]*>(?:(?!</style:style>).)*`, "u").exec(content)?.[0] ?? ""

			return /fo:text-align="([^"]+)"/u.exec(style)?.[1]
		}

		expect(alignment(0)).toBe("center")
		expect(alignment(1)).toBe("right")
		expect(lossy.find(feature => feature.kind === "math")).toBeUndefined()
	})

	it("counts a display equation's alignment its paragraph cannot take beside other text", async () => {
		const { lossy } = await converted(`<w:p><w:r><w:t>Text</w:t></w:r><m:oMathPara><m:oMath>${run("y")}</m:oMath></m:oMathPara></w:p>`)

		expect(lossy).toContainEqual({ kind: "math", count: 1 })
	})

	it("keeps a paragraph's alignment beside an inline equation, and counts the display equation's", async () => {
		const { content, lossy } = await converted(
			`<w:p><m:oMath>${run("a")}</m:oMath><m:oMathPara><m:oMathParaPr><m:jc m:val="right"/></m:oMathParaPr><m:oMath>${run("y")}</m:oMath></m:oMathPara></w:p>`
		)

		expect(content).not.toMatch(/fo:text-align="(?:right|end)"/u)
		expect(lossy).toContainEqual({ kind: "math", count: 1 })
	})

	it("shows an equation's tracked changes as accepted, and counts them", async () => {
		const { files, lossy } = await converted(
			`<w:p><m:oMath>${run("a")}<w:del w:id="1" w:author="A"><m:r><m:t>q</m:t></m:r></w:del><w:ins w:id="2" w:author="A">${run("z")}</w:ins></m:oMath></w:p>`
		)
		const math = formula(files, "Object 1")

		expect(math).toContain("z")
		expect(math).not.toContain("q")
		expect(lossy).toContainEqual({ kind: "trackedChange", count: 1 })
	})

	it("writes an equation without a MathML form as its text, and counts it", async () => {
		const { content, files, lossy } = await converted("<w:p><m:oMath><m:unknown>orphan</m:unknown></m:oMath></w:p>")

		expect(content).toContain("orphan")
		expect(files.has("Object 1/content.xml")).toBe(false)
		expect(lossy).toContainEqual({ kind: "math", count: 1 })
	})

	it("converts an equation nested deeper than the conversion keeps, and counts it", async () => {
		const { content, lossy } = await converted(`<w:p>${nested(20_000)}</w:p>`)

		expect(content).toContain("After")
		expect(lossy).toContainEqual({ kind: "math", count: 1 })
	})

	it("converts an equation whose element nesting passes the conversion's limit in full, and does not count it", async () => {
		for (const depth of [50, 60]) {
			const { files, lossy } = await converted(`<w:p>${nested(depth)}</w:p>`)

			expect(formula(files, "Object 1")).toContain("x")
			expect(lossy.find(feature => feature.kind === "math")).toBeUndefined()
		}
	})

	it("counts an equation nested past what the conversion keeps", async () => {
		const { files, lossy } = await converted(`<w:p>${nested(100)}</w:p>`)

		expect(files.has("Object 1/content.xml")).toBe(true)
		expect(lossy).toContainEqual({ kind: "math", count: 1 })
	})

	it("writes an equation in a header to the styles, and one in a block written plainly as its frame", async () => {
		const cells = Array.from({ length: 64 }, (_, k) => `<w:tc>${k === 0 ? `<w:p>${QUADRATIC}</w:p>` : p(`c${String(k)}`)}</w:tc>`).join(
			""
		)
		const grid = '<w:gridCol w:w="100"/>'.repeat(64)
		const {
			content,
			styles: written,
			files,
			lossy
		} = await converted(
			`<w:tbl><w:tblGrid>${grid}</w:tblGrid><w:tr>${cells}</w:tr></w:tbl>` +
				'<w:sectPr><w:headerReference w:type="default" r:id="rIdHeader"/></w:sectPr>',
			{ headers: { rIdHeader: `<w:p><m:oMath>${run("h")}</m:oMath></w:p>` } }
		)

		expect(lossy).toContainEqual({ kind: "blockFormat", count: 1 })
		expect(content).toMatch(/<draw:frame [^>]*><draw:object xlink:href="\.\/Object \d"/u)
		expect(written).toMatch(/<draw:frame [^>]*><draw:object xlink:href="\.\/Object \d"/u)
		expect(files.has("Object 1/content.xml")).toBe(true)
		expect(files.has("Object 2/content.xml")).toBe(true)
		expect(lossy.find(feature => feature.kind === "math")).toBeUndefined()
	})

	it("numbers charts and formulas as one sequence of objects, each with its own media type", async () => {
		const chart =
			'<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="3600000" cy="1800000"/><wp:docPr id="2" name="Chart"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart r:id="rIdChart"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>'
		const { content, manifest, files } = await converted(`<w:p>${chart}</w:p><w:p>${QUADRATIC}</w:p>`, {
			relationships: [{ id: "rIdChart", type: "chart", target: "charts/chart1.xml" }],
			parts: [
				{
					name: "word/charts/chart1.xml",
					contentType: "application/vnd.openxmlformats-officedocument.drawingml.chart+xml",
					data: CHART
				}
			]
		})

		expect(content).toContain('<draw:object xlink:href="./Object 1"')
		expect(content).toContain('<draw:object xlink:href="./Object 2"')
		expect(manifest).toContain(
			'manifest:full-path="Object 1/" manifest:version="1.3" manifest:media-type="application/vnd.oasis.opendocument.chart"'
		)
		expect(manifest).toContain(
			'manifest:full-path="Object 2/" manifest:version="1.3" manifest:media-type="application/vnd.oasis.opendocument.formula"'
		)
		expect(formula(files, "Object 2")).toContain("<mfrac>")
		expect(files.has("ObjectReplacements/Object 1")).toBe(false)
		replacement(files, "Object 2")
	})
})
