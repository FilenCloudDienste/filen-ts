import { describe, expect, it } from "vitest"
import { convertText } from "../core/convert/text/index"
import { bytesSource, ZipArchive } from "../core/opc/index"
import { translateOdt } from "../core/odt/index"
import { decodeUtf8 } from "../core/xml/index"
import { buildDocx, p, type SyntheticDocx } from "./docxSynthetic"

// DOCX → ODT pages: page size, margins and gutter, headers and footers, columns, colour, automatic hyphenation, and
// what is placed from a page's top and bottom margins.

const WML = "application/vnd.openxmlformats-officedocument.wordprocessingml"

interface Converted {
	readonly content: string
	readonly styles: string
	readonly lossy: readonly { kind: string; count: number }[]
	// The parts it reads back as.
	readonly document: string
	readonly settings: string
}

async function converted(spec: SyntheticDocx): Promise<Converted> {
	const result = await convertText(buildDocx(spec), "docx", "odt")

	if (!result.ok) throw new Error(result.refusal.message)

	const archive = await ZipArchive.open(bytesSource(result.bytes))
	const part = async (name: string): Promise<string> => {
		const entry = archive.get(name)

		return entry === undefined ? "" : decodeUtf8(await archive.read(entry))
	}
	const read = await translateOdt(bytesSource(result.bytes), { strict: true })

	if (!read.ok) throw new Error(read.message)

	const back = (name: string): string => {
		const bytes = read.translation.parts.get(name)

		return bytes instanceof Uint8Array ? decodeUtf8(bytes) : ""
	}

	return {
		content: await part("content.xml"),
		styles: await part("styles.xml"),
		lossy: result.lossy.features,
		document: back("word/document.xml"),
		settings: back("word/settings.xml")
	}
}

function sectPr(inner: string): string {
	return `<w:sectPr>${inner}</w:sectPr>`
}

function size(width: number, height: number): string {
	return `<w:pgSz w:w="${String(width)}" w:h="${String(height)}"/>`
}

// Twips; left and right 1440 unless given.
function margins(values: Readonly<Record<string, number>>): string {
	const all: Record<string, number> = { top: 1440, right: 1440, bottom: 1440, left: 1440, header: 720, footer: 720, gutter: 0, ...values }

	return `<w:pgMar${Object.entries(all)
		.map(([name, value]) => ` w:${name}="${String(value)}"`)
		.join("")}/>`
}

// A paragraph ending a section.
function ending(text: string, properties: string): string {
	return p(text, sectPr(properties))
}

function reference(kind: "footer" | "header", id: string, type = "default"): string {
	return `<w:${kind}Reference w:type="${type}" r:id="${id}"/>`
}

const story = (text: string): string => p(text)

// The master page a paragraph starts, "" for none.
function masterOf(content: string, text: string): string {
	const style = new RegExp(`<text:p text:style-name="([^"]+)">${text}</text:p>`, "u").exec(content)?.[1] ?? ""

	return new RegExp(`<style:style style:name="${style}"[^>]*style:master-page-name="([^"]*)"`, "u").exec(content)?.[1] ?? ""
}

function layoutOf(styles: string, master: string): string {
	const layout = new RegExp(`<style:master-page style:name="${master}" style:page-layout-name="([^"]+)"`, "u").exec(styles)?.[1] ?? ""

	return new RegExp(`<style:page-layout style:name="${layout}".*?</style:page-layout>`, "u").exec(styles)?.[0] ?? ""
}

describe("DOCX → ODT page size at a continuous section break", () => {
	const portrait = size(11906, 16838)
	const landscape = size(16838, 11906)

	it.each(["continuous", "nextColumn"])("starts a page of the new size at a %s break", async type => {
		const { content, styles, lossy } = await converted({
			body:
				ending("Portrait", portrait) +
				ending("Landscape", `<w:type w:val="${type}"/>${landscape}`) +
				p("Portrait again") +
				sectPr(`<w:type w:val="${type}"/>${portrait}`)
		})

		expect(layoutOf(styles, masterOf(content, "Landscape"))).toContain('fo:page-width="841.9pt" fo:page-height="595.3pt"')
		expect(layoutOf(styles, masterOf(content, "Portrait again"))).toContain('fo:page-width="595.3pt" fo:page-height="841.9pt"')
		expect(lossy).toEqual([])
	})

	it("stays on the page at a continuous break to pages of the same size", async () => {
		const { content, lossy } = await converted({
			body:
				ending("One", `${portrait}${margins({})}`) +
				p("Two") +
				sectPr(`<w:type w:val="continuous"/>${portrait}${margins({ left: 2000 })}`)
		})

		expect(masterOf(content, "Two")).toBe("")
		expect(lossy).toEqual([{ kind: "sectionLayout", count: 1 }])
	})
})

describe("DOCX → ODT even page headers and footers", () => {
	const headers = { rIdH: story("Odd header"), rIdE: story("Even header") }
	const footers = { rIdF: story("Odd footer") }

	it("leaves even pages without a header or footer the section has none for", async () => {
		const { styles, settings, document } = await converted({
			body: p("Text") + sectPr(reference("header", "rIdH") + reference("footer", "rIdF")),
			headers: { rIdH: story("Odd header") },
			footers,
			settings: "<w:evenAndOddHeaders/>"
		})

		expect(styles).toContain("<style:header-left><text:p/></style:header-left>")
		expect(styles).toContain("<style:footer-left><text:p/></style:footer-left>")
		expect(settings).toContain("<w:evenAndOddHeaders/>")
		expect(document).toMatch(/<w:headerReference w:type="even"/u)
	})

	it("writes no even header where w:evenAndOddHeaders is off", async () => {
		const only = await converted({
			body: p("Text") + sectPr(reference("header", "rIdH")),
			headers: { rIdH: story("Odd header") },
			settings: '<w:evenAndOddHeaders w:val="0"/>'
		})

		expect(only.styles).not.toContain("style:header-left")

		const both = await converted({
			body: p("Text") + sectPr(reference("header", "rIdH") + reference("header", "rIdE", "even")),
			headers,
			settings: '<w:evenAndOddHeaders w:val="0"/>'
		})

		expect(both.styles).toMatch(/<style:header-left style:display="false">.*Even header/u)
	})

	it("adds no even header beside a first-page one Word does not show", async () => {
		const { styles } = await converted({
			body: p("Text") + sectPr(reference("header", "rIdH", "first")),
			headers: { rIdH: story("First header") },
			settings: "<w:evenAndOddHeaders/>"
		})

		expect(styles).not.toContain("style:header-left")
	})
})

describe("DOCX → ODT margins", () => {
	it("mirrors every page layout's margins (w:mirrorMargins)", async () => {
		const body =
			ending("One", size(11906, 16838) + margins({ left: 2000, right: 1000 })) +
			p("Two") +
			sectPr(size(16838, 11906) + margins({ left: 2000, right: 1000 }))
		const { styles, settings, lossy } = await converted({ body, settings: "<w:mirrorMargins/>" })

		expect(styles.match(/<style:page-layout [^>]*>/gu)).toEqual([
			'<style:page-layout style:name="pm1" style:page-usage="mirrored">',
			'<style:page-layout style:name="pm2" style:page-usage="mirrored">'
		])
		expect(settings).toContain("<w:mirrorMargins/>")
		expect(lossy).toEqual([])
		expect((await converted({ body, settings: '<w:mirrorMargins w:val="0"/>' })).styles).not.toContain("style:page-usage")
	})

	it("adds the gutter to the top margin with w:gutterAtTop, below the header", async () => {
		const spec = {
			body: p("Text") + sectPr(reference("header", "rIdH") + size(12240, 15840) + margins({ gutter: 720 })),
			headers: { rIdH: story("Header") }
		}
		const { styles, document } = await converted({ ...spec, settings: "<w:gutterAtTop/>" })

		expect(styles).toContain('fo:margin-top="36pt" fo:margin-bottom="72pt" fo:margin-left="72pt" fo:margin-right="72pt"')
		expect(styles).toContain('fo:min-height="72pt"')
		expect(document).toContain('w:top="2160"')

		const beside = await converted(spec)

		expect(beside.styles).toContain('fo:margin-left="108pt"')
		expect(beside.styles).toContain('fo:min-height="36pt"')
	})

	it("keeps room for text below a gutter at the top", async () => {
		const { styles } = await converted({
			body: p("Text") + sectPr(size(12240, 4000) + margins({ gutter: 5000 })),
			settings: "<w:gutterAtTop/>"
		})

		// 4000 less the bottom margin and the 144 twips of text the layout keeps.
		expect(styles).toContain('fo:margin-top="120.8pt"')
	})

	it("places a header and footer at their distance past the margins", async () => {
		const { styles, document } = await converted({
			body:
				p("Text") +
				sectPr(
					reference("header", "rIdH") +
						reference("footer", "rIdF") +
						size(11906, 16838) +
						margins({ top: 360, bottom: 360, header: 708, footer: 709 })
				),
			headers: { rIdH: story("Header") },
			footers: { rIdF: story("Footer") }
		})

		expect(styles).toContain('fo:margin-top="35.4pt" fo:margin-bottom="35.45pt"')
		expect(styles.match(/fo:min-height="[^"]*"/gu)).toEqual(['fo:min-height="0pt"', 'fo:min-height="0pt"'])
		expect(document).toMatch(/w:header="708" w:footer="709"/u)
	})

	it("writes no negative margin for a header above the page", async () => {
		const { styles } = await converted({
			body: p("Text") + sectPr(reference("header", "rIdH") + margins({ header: -200 })),
			headers: { rIdH: story("Header") }
		})

		expect(styles).toContain('fo:margin-top="0pt"')
		expect(styles).toContain('fo:min-height="72pt"')
	})
})

describe("DOCX → ODT line between columns", () => {
	it.each(["1", "true"])('writes w:sep="%s" as style:column-sep', async on => {
		const { styles, document, lossy } = await converted({
			body: p("Text") + sectPr(`<w:cols w:num="2" w:sep="${on}" w:space="720"/>`)
		})

		expect(styles).toMatch(/<style:columns fo:column-count="2" fo:column-gap="36pt"><style:column-sep [^>]*\/><\/style:columns>/u)
		expect(document).toContain('<w:cols w:num="2" w:space="720" w:sep="1"/>')
		expect(lossy).toEqual([])
	})

	it.each(['w:num="2" w:sep="0"', 'w:num="2"', 'w:num="1" w:sep="1"'])("writes none for %s", async attributes => {
		expect((await converted({ body: p("Text") + sectPr(`<w:cols ${attributes} w:space="720"/>`) })).styles).not.toContain("column-sep")
	})
})

describe("DOCX → ODT automatic hyphenation", () => {
	const body = p("Hyphenated") + p("Whole", "<w:suppressAutoHyphens/>")

	it("hyphenates by the default paragraph style, with the document's limits", async () => {
		const { content, styles, settings, document } = await converted({
			body,
			settings: '<w:autoHyphenation/><w:consecutiveHyphenLimit w:val="2"/><w:hyphenationZone w:val="425"/><w:doNotHyphenateCaps/>'
		})
		const defaults = /<style:default-style style:family="paragraph">.*?<\/style:default-style>/u.exec(styles)?.[0] ?? ""

		expect(defaults).toMatch(/<style:paragraph-properties [^>]*fo:hyphenation-ladder-count="2"/u)
		expect(defaults).toMatch(
			/<style:text-properties [^>]*fo:hyphenate="true"[^>]*loext:hyphenation-no-caps="true" loext:hyphenation-zone="425"/u
		)
		// Off where the paragraph turns it off; the other says nothing.
		expect(content.match(/fo:hyphenate="[^"]*"/gu)).toEqual(['fo:hyphenate="false"'])
		expect(settings).toContain(
			'<w:autoHyphenation/><w:consecutiveHyphenLimit w:val="2"/><w:hyphenationZone w:val="425"/><w:doNotHyphenateCaps/>'
		)
		expect(document).toMatch(/<w:suppressAutoHyphens\/>(?:(?!<w:p>).)*Whole/u)
		expect(document).not.toMatch(/<w:suppressAutoHyphens\/>(?:(?!<\/w:p>).)*Hyphenated/u)
	})

	it("lets document defaults that suppress it win, and takes the zone Word has when none is given", async () => {
		const styles =
			'<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:pPrDefault><w:pPr><w:suppressAutoHyphens/></w:pPr></w:pPrDefault></w:docDefaults></w:styles>'
		const suppressed = await converted({
			body,
			settings: "<w:autoHyphenation/>",
			parts: [{ name: "word/styles.xml", contentType: `${WML}.styles+xml`, data: styles }],
			relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }]
		})

		expect(suppressed.styles).toContain('fo:hyphenate="false"')
		expect(suppressed.styles).toContain('loext:hyphenation-zone="360"')
	})

	it("hyphenates nothing with w:autoHyphenation off", async () => {
		expect((await converted({ body: p("Text"), settings: '<w:autoHyphenation w:val="0"/>' })).styles).not.toContain("hyphenat")
	})

	// w:suppressAutoHyphens set off only takes back a style's: it turns nothing on by itself.
	describe("with w:suppressAutoHyphens off", () => {
		const off = '<w:suppressAutoHyphens w:val="0"/>'
		const hyphenated = (settings: string): Promise<Converted> =>
			converted({
				body:
					p("Body", off) +
					`<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr><w:tc><w:tcPr/>${p("Cell", '<w:suppressAutoHyphens w:val="false"/>')}</w:tc></w:tr></w:tbl>` +
					p("Styled", '<w:pStyle w:val="Whole"/><w:suppressAutoHyphens w:val="off"/>') +
					'<w:p><w:r><w:footnoteReference w:id="2"/></w:r></w:p>' +
					sectPr(reference("header", "rIdH")),
				settings,
				headers: { rIdH: p("Header", off) },
				footnotes: `<w:footnote w:id="2">${p("Note", off)}</w:footnote>`,
				parts: [
					{
						name: "word/styles.xml",
						contentType: `${WML}.styles+xml`,
						data: `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:pPrDefault><w:pPr>${off}</w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:styleId="Whole"><w:name w:val="Whole"/><w:pPr><w:suppressAutoHyphens/></w:pPr></w:style><w:style w:type="paragraph" w:styleId="Broken"><w:name w:val="Broken"/><w:basedOn w:val="Whole"/><w:pPr>${off}</w:pPr></w:style></w:styles>`
					}
				],
				relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }]
			})

		it.each(["", '<w:autoHyphenation w:val="0"/>'])("hyphenates nothing in a document with settings '%s'", async settings => {
			const { content, styles, lossy, settings: back } = await hyphenated(settings)

			for (const text of ["Body", "Cell", "Styled", "Note"]) expect(content).toContain(text)

			expect(styles).toContain("Header")
			expect(content + styles).not.toContain('fo:hyphenate="true"')
			// A style that suppresses it still does.
			expect(styles.match(/fo:hyphenate="[^"]*"/gu)).toEqual(['fo:hyphenate="false"'])
			expect(lossy).toEqual([])
			expect(back).not.toContain("autoHyphenation")
		})

		it("hyphenates them in a document that hyphenates", async () => {
			const { content, styles } = await hyphenated("<w:autoHyphenation/>")

			expect(content).toContain('fo:hyphenate="true"')
			expect(styles).toMatch(/style:name="Broken".*?fo:hyphenate="true"/u)
		})
	})
})

describe("DOCX → ODT page colour", () => {
	const THEME =
		'<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="t"><a:themeElements><a:clrScheme name="c"><a:accent1><a:srgbClr val="4472C4"/></a:accent1></a:clrScheme></a:themeElements></a:theme>'
	const SHOWN = "<w:displayBackgroundShape/>"

	function spec(background: string, extra: Partial<SyntheticDocx> = {}, body = p("Text")): SyntheticDocx {
		const { body: _, ...rest } = { body: "", ...extra }

		return {
			document: `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:v="urn:schemas-microsoft-com:vml">${background}<w:body>${body}</w:body></w:document>`,
			settings: SHOWN,
			...rest
		}
	}

	it("fills the pages of every page style, automatic text readable on them", async () => {
		const { styles, document, settings, lossy } = await converted(
			spec('<w:background w:color="1F3864"/>', {}, ending("One", size(11906, 16838)) + p("Two") + sectPr(size(16838, 11906)))
		)

		expect(styles.match(/<style:page-layout-properties [^>]*fo:background-color="#1f3864"/gu)).toHaveLength(2)
		expect(styles).toMatch(
			/<style:default-style style:family="paragraph">.*?<style:text-properties [^>]*style:use-window-font-color="true"/u
		)
		expect(document).toContain('<w:background w:color="1F3864"/>')
		expect(settings).toContain("<w:displayBackgroundShape/>")
		expect(lossy).toEqual([])
	})

	it("keeps the colour text defaults name", async () => {
		const styles =
			'<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:color w:val="C00000"/></w:rPr></w:rPrDefault></w:docDefaults></w:styles>'
		const read = await converted(
			spec('<w:background w:color="1F3864"/>', {
				parts: [{ name: "word/styles.xml", contentType: `${WML}.styles+xml`, data: styles }],
				relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }]
			})
		)

		expect(read.styles).toContain('fo:color="#c00000"')
		expect(read.styles).not.toContain("style:use-window-font-color")
	})

	it("resolves a theme colour with its shade", async () => {
		const { styles } = await converted(
			spec('<w:background w:color="FFFFFF" w:themeColor="accent1" w:themeShade="80"/>', {
				parts: [
					{ name: "word/theme/theme1.xml", contentType: "application/vnd.openxmlformats-officedocument.theme+xml", data: THEME }
				],
				relationships: [{ id: "rIdTheme", type: "theme", target: "theme/theme1.xml" }]
			})
		)

		expect(/fo:background-color="(#[0-9a-f]{6})"/u.exec(styles)?.[1]).toMatch(/^#(?:1f3763|1f3864|203764|203864)$/u)
	})

	it.each([
		["hidden", '<w:background w:color="1F3864"/>', '<w:displayBackgroundShape w:val="0"/>'],
		["hidden by default", '<w:background w:color="1F3864"/>', ""],
		["automatic", '<w:background w:color="auto"/>', SHOWN]
	])("writes no colour for one %s", async (_, background, settings) => {
		const { styles, lossy } = await converted(spec(background, { settings }))

		expect(styles).not.toContain("fo:background-color")
		expect(styles).not.toContain("style:use-window-font-color")
		expect(lossy).toEqual([])
	})

	it("counts a picture, gradient or pattern once, keeping its colour", async () => {
		const fill = (type: string): string =>
			`<w:background w:color="FDE9D9"><v:background fillcolor="#fde9d9"><v:fill${type}/></v:background></w:background>`
		const body = ending("One", size(11906, 16838)) + p("Two") + sectPr(size(16838, 11906))
		const gradient = await converted(spec(fill(' type="gradient"'), {}, body))

		expect(gradient.styles).toContain('fo:background-color="#fde9d9"')
		expect(gradient.lossy).toEqual([{ kind: "sectionLayout", count: 1 }])
		expect((await converted(spec(fill("")))).lossy).toEqual([])
	})
})

describe("DOCX → ODT drawings placed from the top and bottom margins", () => {
	const INCH = 914_400
	const PAGE = size(12240, 15840)

	// A text box 2in wide and half an inch tall.
	function box(relation: string, position: string, text = "Box"): string {
		return (
			'<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="1" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/>' +
			`<wp:positionH relativeFrom="page"><wp:posOffset>0</wp:posOffset></wp:positionH><wp:positionV relativeFrom="${relation}">${position}</wp:positionV>` +
			`<wp:extent cx="${String(2 * INCH)}" cy="${String(INCH / 2)}"/><wp:wrapNone/><wp:docPr id="1" name="Box 1"/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:cNvSpPr txBox="1"/>` +
			`<wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${String(2 * INCH)}" cy="${String(INCH / 2)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></wps:spPr><wps:txbx><w:txbxContent>${p(text)}</w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>`
		)
	}

	const align = (value: string): string => `<wp:align>${value}</wp:align>`
	const offset = (inches: number): string => `<wp:posOffset>${String(inches * INCH)}</wp:posOffset>`

	// Each frame's text, svg:y and vertical position and relation.
	function frames(markup: string): [string, string | undefined, string, string][] {
		return [...markup.matchAll(/<draw:frame draw:style-name="([^"]+)"([^>]*)>.*?<text:p[^>]*>([^<]*)<\/text:p>/gu)].map(
			([, style = "", attributes = "", text = ""]) => {
				const graphic =
					new RegExp(`<style:style style:name="${style}"[^>]*><style:graphic-properties([^>]*)`, "u").exec(markup)?.[1] ?? ""

				return [
					text,
					/ svg:y="([^"]*)"/u.exec(attributes)?.[1],
					/style:vertical-pos="([^"]*)"/u.exec(graphic)?.[1] ?? "",
					/style:vertical-rel="([^"]*)"/u.exec(graphic)?.[1] ?? ""
				]
			}
		)
	}

	// The page 11in tall, its margins 1in at the top and 2in at the bottom.
	it.each([
		["topMargin", align("top"), undefined, "top"],
		["topMargin", offset(0.25), "0.635cm", "from-top"],
		["topMargin", align("center"), "0.635cm", "from-top"],
		["topMargin", align("bottom"), "1.27cm", "from-top"],
		["insideMargin", align("center"), "0.635cm", "from-top"],
		["outsideMargin", align("outside"), "1.27cm", "from-top"],
		["bottomMargin", align("top"), "22.86cm", "from-top"],
		["bottomMargin", align("center"), "24.765cm", "from-top"],
		["bottomMargin", offset(0.5), "24.13cm", "from-top"],
		["bottomMargin", align("bottom"), undefined, "bottom"]
	])("places %s %s from the page", async (relation, position, y, pos) => {
		const { content, lossy } = await converted({
			body: `<w:p>${box(relation, position)}</w:p>${p("After")}${sectPr(PAGE + margins({ top: -1440, bottom: 2880 }))}`
		})

		expect(frames(content)).toEqual([["Box", y, pos, "page"]])
		expect(lossy).toEqual([])
	})

	it("takes the margins of the section holding the drawing", async () => {
		const { content } = await converted({
			body:
				`<w:p>${box("bottomMargin", align("top"), "First")}</w:p>${ending("End", PAGE + margins({ bottom: 1440 }))}` +
				`<w:p>${box("bottomMargin", align("top"), "Second")}</w:p>${sectPr(PAGE + margins({ bottom: 2880 }))}`
		})

		expect(frames(content).map(([text, y]) => [text, y])).toEqual([
			["First", "25.4cm"],
			["Second", "22.86cm"]
		])
	})

	it("adds a gutter at the top to the top margin", async () => {
		const { content } = await converted({
			body: `<w:p>${box("topMargin", align("bottom"))}</w:p>${p("After")}${sectPr(PAGE + margins({ gutter: 1440 }))}`,
			settings: "<w:gutterAtTop/>"
		})

		expect(frames(content)[0]?.[1]).toBe("3.81cm")
	})

	it("places a drawing of a header by the margins of each page style showing it", async () => {
		const { styles, lossy } = await converted({
			body:
				ending("One", reference("footer", "rIdF") + PAGE + margins({ bottom: 1440 })) +
				p("Two") +
				sectPr(PAGE + margins({ bottom: 2880 })),
			footers: { rIdF: `<w:p>${box("bottomMargin", align("center"))}</w:p>` }
		})

		// Centred in 1in and in 2in.
		expect(frames(styles).map(([, y]) => y)).toEqual(["26.035cm", "24.765cm"])
		expect(lossy).toEqual([])
	})

	it("counts a drawing on a page not known, as in a note", async () => {
		const { lossy } = await converted({
			body: '<w:p><w:r><w:t>Text</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>',
			footnotes: `<w:footnote w:id="1"><w:p>${box("bottomMargin", align("center"))}</w:p></w:footnote>`
		})

		expect(lossy).toEqual([{ kind: "drawing", count: 1 }])
	})

	it("takes the margins of the section a long table starts", async () => {
		const row = (cell: string): string => `<w:tr><w:tc>${cell}</w:tc></w:tr>`
		const { content } = await converted({
			body:
				ending("One", PAGE + margins({ bottom: 1440 })) +
				`<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid>${row(p("Cell")).repeat(299)}${row(`<w:p>${box("bottomMargin", align("top"), "In a table")}</w:p>`)}</w:tbl>` +
				`<w:p>${box("bottomMargin", align("top"), "After it")}</w:p>${sectPr(PAGE + margins({ bottom: 2880 }))}`
		})

		expect(frames(content).map(([text, y]) => [text, y])).toEqual([
			["In a table", "22.86cm"],
			["After it", "22.86cm"]
		])
	})

	it("turns a picture about where it is placed", async () => {
		const picture =
			'<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="1" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/>' +
			`<wp:positionH relativeFrom="page"><wp:posOffset>0</wp:posOffset></wp:positionH><wp:positionV relativeFrom="bottomMargin">${align("top")}</wp:positionV><wp:extent cx="${String(INCH)}" cy="${String(INCH)}"/><wp:wrapNone/><wp:docPr id="1" name="Picture 1"/>` +
			`<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="1" name="p.png"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rIdImg"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm rot="10800000"><a:off x="0" y="0"/><a:ext cx="${String(INCH)}" cy="${String(INCH)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>`
		const { content } = await converted({
			body: `<w:p>${picture}</w:p>${p("After")}${sectPr(PAGE + margins({}))}`,
			parts: [{ name: "word/media/image1.png", data: Uint8Array.of(0x89, 0x50, 0x4e, 0x47) }],
			relationships: [{ id: "rIdImg", type: "image", target: "media/image1.png" }]
		})

		// Turned half round about its centre: its first corner lands at its box's last, 11in down the page.
		expect(content).toMatch(/draw:transform="rotate \([^)]*\) translate \(2\.54cm 27\.94cm\)"/u)
	})
})
