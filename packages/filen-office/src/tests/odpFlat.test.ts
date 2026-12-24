import { describe, expect, it } from "vitest"
import { flattenOdp, isFlatOdf, unflattenOdp } from "../core/odp/flat"
import { ODP_MACROS_PART, openOdp } from "../core/odp/read/document"
import { bytesSource, ZipArchive } from "../core/opc/index"
import { registerInsertedMedia } from "../core/presentation/edit/apply/media"
import type { DeckOp, FileLike, InsertedMedia } from "../core/presentation/edit/ops"
import { PresentationError, type ShapeNode, type SlideNode } from "../core/presentation/model"
import { decodeUtf8 } from "../core/xml/index"
import { mediaCapability } from "../dom/presentation/engine/media"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { setDeckPassword } from "../dom/presentation/engine/password"
import { odpBytes, ODP_NS } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { declare } from "./pptxFixtures"

// Flat XML OpenDocument presentations (.fodp): read as the package they describe, saved back as one flat document.

const PNG = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15,
	0xc4, 0x89
])
const PNG_BASE64 = Buffer.from(PNG).toString("base64")
const CM = 360_000

function flatDeck(options: { readonly mimetype?: string; readonly object?: string; readonly scripts?: string } = {}): Uint8Array {
	const mimetype = options.mimetype ?? "application/vnd.oasis.opendocument.presentation"

	return new TextEncoder().encode(
		`<?xml version="1.0" encoding="UTF-8"?>\n<office:document ${ODP_NS} xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:config="urn:oasis:names:tc:opendocument:xmlns:config:1.0" office:version="1.3" office:mimetype="${mimetype}">` +
			"<office:meta><dc:title>Flat deck</dc:title></office:meta>" +
			'<office:settings><config:config-item-set config:name="ooo:view-settings"/></office:settings>' +
			(options.scripts === undefined ? "" : `<office:scripts>${options.scripts}</office:scripts>`) +
			'<office:font-face-decls><style:font-face style:name="Liberation Sans" svg:font-family="\'Liberation Sans\'"/></office:font-face-decls>' +
			"<office:styles>" +
			`<draw:fill-image draw:name="Tile"><office:binary-data>${PNG_BASE64}</office:binary-data></draw:fill-image>` +
			'<style:style style:name="standard" style:family="graphic"><style:graphic-properties draw:fill="none"/></style:style>' +
			"</office:styles>" +
			"<office:automatic-styles>" +
			'<style:page-layout style:name="PM1"><style:page-layout-properties fo:page-width="28cm" fo:page-height="21cm"/></style:page-layout>' +
			'<style:style style:name="Mdp" style:family="drawing-page"><style:drawing-page-properties draw:fill="solid" draw:fill-color="#ffeedd"/></style:style>' +
			'<style:style style:name="P1" style:family="paragraph"><style:paragraph-properties fo:text-align="center"/></style:style>' +
			'<style:style style:name="gr1" style:family="graphic" style:parent-style-name="standard"><style:graphic-properties draw:fill="solid" draw:fill-color="#336699"/></style:style>' +
			"</office:automatic-styles>" +
			"<office:master-styles>" +
			'<style:master-page style:name="M" style:page-layout-name="PM1" draw:style-name="Mdp">' +
			'<draw:frame presentation:class="title" svg:x="2cm" svg:y="1cm" svg:width="24cm" svg:height="3cm"><draw:text-box><text:p text:style-name="P1"/></draw:text-box></draw:frame>' +
			"</style:master-page>" +
			"</office:master-styles>" +
			"<office:body><office:presentation>" +
			'<draw:page draw:name="One" draw:master-page-name="M">' +
			'<draw:rect draw:name="Box" draw:style-name="gr1" svg:x="1cm" svg:y="1cm" svg:width="4cm" svg:height="2cm"><text:p text:style-name="P1">Text</text:p></draw:rect>' +
			`<draw:frame draw:name="Picture" svg:x="6cm" svg:y="1cm" svg:width="4cm" svg:height="3cm"><draw:image><office:binary-data>\n${PNG_BASE64}\n</office:binary-data></draw:image></draw:frame>` +
			(options.object ?? "") +
			"</draw:page>" +
			"</office:presentation></office:body>" +
			"</office:document>"
	)
}

const CHART_OBJECT =
	'<draw:frame draw:name="Chart" svg:x="1cm" svg:y="5cm" svg:width="8cm" svg:height="6cm"><draw:object>' +
	'<office:document office:mimetype="application/vnd.oasis.opendocument.chart" office:version="1.3" xmlns:chart="urn:oasis:names:tc:opendocument:xmlns:chart:1.0">' +
	'<office:body><office:chart><chart:chart chart:class="chart:bar"/></office:chart></office:body>' +
	"</office:document></draw:object></draw:frame>"

// An OLE object's storage inline: named as embedded objects are, never an object directory's name.
const OLE_OBJECT =
	'<draw:frame draw:name="Ole" svg:x="10cm" svg:y="5cm" svg:width="4cm" svg:height="3cm"><draw:object-ole><office:binary-data>0M8R4KGxGuE=</office:binary-data></draw:object-ole></draw:frame>'

async function entries(zip: Uint8Array): Promise<Map<string, string>> {
	const archive = await ZipArchive.open(bytesSource(zip))
	const out = new Map<string, string>()

	for (const entry of archive.entries) out.set(entry.name, decodeUtf8(await archive.read(entry)))

	return out
}

function text(bytes: Uint8Array | undefined): string {
	return new TextDecoder().decode(bytes)
}

function named(node: SlideNode, name: string) {
	const shape = node.shapes.find(each => each.name === name)

	if (shape === undefined) throw new Error(`no ${name}`)

	return shape
}

describe("flat ODF presentations", () => {
	it("tells a flat document from a package by its first bytes", () => {
		expect(isFlatOdf(new TextEncoder().encode('<?xml version="1.0"?>'))).toBe(true)
		expect(isFlatOdf(new Uint8Array([0xef, 0xbb, 0xbf, 0x0a, 0x3c]))).toBe(true)
		expect(isFlatOdf(new Uint8Array([0x50, 0x4b, 0x03, 0x04]))).toBe(false)
	})

	it("reads a flat document as the package it describes, each automatic style beside what names it", async () => {
		const zip = await unflattenOdp(flatDeck())
		const parts = await entries(zip)
		const content = parts.get("content.xml") ?? ""
		const styles = parts.get("styles.xml") ?? ""

		expect([...parts.keys()][0]).toBe("mimetype")
		expect(parts.get("mimetype")).toBe("application/vnd.oasis.opendocument.presentation")
		expect(parts.has("meta.xml") && parts.has("settings.xml")).toBe(true)
		// The master's page layout and background live with it; the slide's graphic style with the slide; a paragraph
		// style both name, in both.
		expect(styles).toContain('style:name="PM1"')
		expect(styles).toContain('style:name="Mdp"')
		expect(styles).toContain('style:name="P1"')
		expect(styles).not.toContain('style:name="gr1"')
		expect(content).toContain('style:name="gr1"')
		expect(content).toContain('style:name="P1"')
		expect(content).not.toContain('style:name="PM1"')
		// Inline pictures become package streams the elements link.
		expect(content).not.toContain("binary-data")
		expect(styles).not.toContain("binary-data")
		expect(content).toMatch(
			/<draw:image xlink:href="Pictures\/image\d+\.png" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad">/u
		)
		expect(styles).toMatch(/<draw:fill-image draw:name="Tile" xlink:href="Pictures\/image\d+\.png"/u)
		expect(parts.get("META-INF/manifest.xml")).toContain('manifest:full-path="Pictures/image1.png" manifest:media-type="image/png"')

		const opened = await openOdp(bytesSource(zip))

		if (opened.kind !== "opened") throw new Error(opened.reason)

		const slide = await opened.parts.slide(opened.deck.slides[0] ?? (0 as never))

		expect(named(slide, "Picture").kind).toBe("pic")
		expect(opened.deck.size).toEqual({ cx: 28 * CM, cy: 21 * CM })
	})

	it("reads embedded Basic as the package's Basic parts and keeps it inline when written flat", async () => {
		const scripts =
			'<office:script script:language="ooo:Basic"><ooo:libraries xmlns:ooo="http://openoffice.org/2004/office">' +
			'<ooo:library-embedded ooo:name="Standard"><ooo:module ooo:name="Module1"><ooo:source-code>Sub Main\nEnd Sub\n</ooo:source-code></ooo:module></ooo:library-embedded>' +
			"</ooo:libraries></office:script>"
		const zip = await unflattenOdp(flatDeck({ scripts }))
		const parts = await entries(zip)

		expect(parts.get("Basic/script-lc.xml")).toContain('library:name="Standard" library:link="false"')
		expect(parts.get("Basic/Standard/script-lb.xml")).toContain('<library:element library:name="Module1"/>')
		expect(parts.get("Basic/Standard/Module1.xml")).toContain(">Sub Main\nEnd Sub\n</script:module>")
		expect(parts.get("content.xml")).toContain("ooo:library-embedded")

		const opened = await openOdp(bytesSource(zip))

		if (opened.kind !== "opened") throw new Error(opened.reason)

		// The deck reports macros, so the page inspects them.
		expect(opened.deck.opaque.some(ref => ref.part === ODP_MACROS_PART)).toBe(true)

		const flat = decodeUtf8(await flattenOdp(zip))

		expect(flat).toContain('<ooo:module ooo:name="Module1"><ooo:source-code>Sub Main\nEnd Sub\n</ooo:source-code>')
		expect(flat).not.toContain("script-lc")
	})

	it("reads LibreOffice's empty default library as no macros, and lists it beside a library with a module", async () => {
		const libraries = (list: string): string =>
			`<office:script script:language="ooo:Basic"><ooo:libraries xmlns:ooo="http://openoffice.org/2004/office">${list}</ooo:libraries></office:script>`
		const empty = '<ooo:library-embedded ooo:name="Standard"/>'
		const zip = await unflattenOdp(flatDeck({ scripts: libraries(empty) }))
		const parts = await entries(zip)

		expect([...parts.keys()].filter(name => name.startsWith("Basic/"))).toEqual([])

		const opened = await openOdp(bytesSource(zip))

		if (opened.kind !== "opened") throw new Error(opened.reason)

		expect(opened.deck.opaque).toEqual([])
		// The element itself stays in the document.
		expect(decodeUtf8(await flattenOdp(zip))).toContain('<ooo:library-embedded ooo:name="Standard"/>')

		const both = await entries(
			await unflattenOdp(
				flatDeck({
					scripts: libraries(
						`${empty}<ooo:library-embedded ooo:name="Tools"><ooo:module ooo:name="Module1"><ooo:source-code>Sub Main\nEnd Sub\n</ooo:source-code></ooo:module></ooo:library-embedded>`
					)
				})
			)
		)

		expect([...both.keys()].filter(name => name.startsWith("Basic/")).sort()).toEqual([
			"Basic/Standard/script-lb.xml",
			"Basic/Tools/Module1.xml",
			"Basic/Tools/script-lb.xml",
			"Basic/script-lc.xml"
		])
		expect(both.get("Basic/script-lc.xml")).toContain('library:name="Standard" library:link="false"')
	})

	it("splits an embedded object into its own directory and inlines it again when written flat", async () => {
		const zip = await unflattenOdp(flatDeck({ object: CHART_OBJECT + OLE_OBJECT }))
		const parts = await entries(zip)

		expect(parts.get("content.xml")).toContain(
			'<draw:object xlink:href="./Object 1" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad">'
		)
		expect(parts.get("Object 1/content.xml")).toContain("<chart:chart")
		expect(parts.get("content.xml")).toContain('<draw:object-ole xlink:href="./Object 2"')
		expect(parts.has("Object 2")).toBe(true)
		expect(parts.get("META-INF/manifest.xml")).toContain(
			'manifest:full-path="Object 1/" manifest:version="1.3" manifest:media-type="application/vnd.oasis.opendocument.chart"'
		)

		const flat = text(await flattenOdp(zip))

		expect(flat).toMatch(/<draw:object><office:document [^>]*office:mimetype="application\/vnd\.oasis\.opendocument\.chart"/u)
		expect(flat).toContain('<chart:chart chart:class="chart:bar"/>')
		expect(flat).toContain("<draw:object-ole><office:binary-data>0M8R4KGxGuE=</office:binary-data></draw:object-ole>")
		expect(flat).not.toContain("Object 1")
	})

	it("refuses a flat document of another kind", async () => {
		await expect(unflattenOdp(flatDeck({ mimetype: "application/vnd.oasis.opendocument.text" }))).rejects.toMatchObject({
			reason: "unsupported"
		})
		await expect(unflattenOdp(new TextEncoder().encode("<html/>"))).rejects.toBeInstanceOf(PresentationError)
	})

	it("writes a package flat: one office:document, pictures inline, the styles sides merged and renamed apart", async () => {
		const zip = odpBytes({
			extra: [{ name: "Pictures/a.png", data: PNG, mediaType: "image/png" }],
			// "a1": a graphic style in content.xml, a drawing-page style in styles.xml; two families, no clash.
			// "a2": a drawing-page style on each side, differing, so the styles.xml one is renamed; a common paragraph
			// style of that name stays what the master's paragraph names.
			automatic:
				'<style:style style:name="a1" style:family="graphic"><style:graphic-properties draw:fill-color="#ff0000"/></style:style>' +
				'<style:style style:name="a2" style:family="drawing-page"><style:drawing-page-properties draw:fill="solid" draw:fill-color="#00ff00"/></style:style>',
			styles: '<style:style style:name="a2" style:family="paragraph"><style:paragraph-properties fo:text-align="center"/></style:style>',
			stylesAutomatic:
				'<style:page-layout style:name="PM1"><style:page-layout-properties fo:page-width="28cm" fo:page-height="21cm"/></style:page-layout>' +
				'<style:style style:name="a1" style:family="drawing-page"><style:drawing-page-properties draw:fill="solid" draw:fill-color="#0000ff"/></style:style>' +
				'<style:style style:name="a2" style:family="drawing-page"><style:drawing-page-properties draw:fill="solid" draw:fill-color="#ffff00"/></style:style>',
			masters:
				'<style:master-page style:name="M" style:page-layout-name="PM1" draw:style-name="a2">' +
				'<draw:frame presentation:class="title" svg:x="2cm" svg:y="1cm" svg:width="24cm" svg:height="3cm"><draw:text-box><text:p text:style-name="a2"/></draw:text-box></draw:frame>' +
				"</style:master-page>",
			body:
				'<draw:page draw:name="One" draw:master-page-name="M" draw:style-name="a2"><draw:rect draw:style-name="a1" svg:x="1cm" svg:y="1cm" svg:width="4cm" svg:height="2cm"/>' +
				'<draw:frame svg:x="6cm" svg:y="1cm" svg:width="4cm" svg:height="3cm"><draw:image xlink:href="Pictures/a.png"/></draw:frame></draw:page>'
		})
		const flat = await flattenOdp(zip)
		const markup = text(flat)

		expect(isFlatOdf(flat)).toBe(true)
		expect(markup).toMatch(/^<\?xml version="1\.0" encoding="UTF-8"\?>\n<office:document /u)
		expect(markup).toContain('office:mimetype="application/vnd.oasis.opendocument.presentation"')
		expect(markup.match(/<office:automatic-styles>/gu)).toHaveLength(1)
		expect(markup).toContain('<style:style style:name="a1" style:family="graphic">')
		expect(markup).toContain('<style:style style:name="a1" style:family="drawing-page">')
		expect(markup).not.toContain("a1_1")
		expect(markup).toContain('<style:style style:name="a2" style:family="paragraph">')
		expect(markup).toContain(
			'<style:style style:name="a2" style:family="drawing-page"><style:drawing-page-properties draw:fill="solid" draw:fill-color="#00ff00"/>'
		)
		expect(markup).toContain(
			'<style:style style:name="a2_1" style:family="drawing-page"><style:drawing-page-properties draw:fill="solid" draw:fill-color="#ffff00"/>'
		)
		expect(markup).toContain('<style:master-page style:name="M" style:page-layout-name="PM1" draw:style-name="a2_1">')
		expect(markup).toContain('<text:p text:style-name="a2"/>')
		expect(markup).toContain('<draw:page draw:name="One" draw:master-page-name="M" draw:style-name="a2">')
		expect(markup).toContain(`<draw:image><office:binary-data>${PNG_BASE64}</office:binary-data></draw:image>`)

		// Read back, the master keeps its own background and the slide its own fill.
		const again = await entries(await unflattenOdp(flat))
		const styles = again.get("styles.xml") ?? ""
		const content = again.get("content.xml") ?? ""

		expect(styles).toContain('<style:master-page style:name="M" style:page-layout-name="PM1" draw:style-name="a2_1">')
		expect(styles).toContain('style:name="a2_1"')
		expect(content).toContain('<style:style style:name="a1" style:family="graphic">')
		expect(content).toContain('style:name="a2" style:family="drawing-page"')
		expect(content).not.toContain('style:name="a2_1"')
	})

	it("keeps a styles-side style with content.xml's bytes when a style it names is renamed, renamed in turn", async () => {
		const list = (bullet: string) =>
			`<text:list-style style:name="L1"><text:list-level-style-bullet text:level="1" text:bullet-char="${bullet}"/></text:list-style>`
		const paragraph = '<style:style style:name="P1" style:family="paragraph" style:list-style-name="L1"/>'
		// P2 names P1 as its parent, so it is renamed once P1 is: a rename reaches through more than one style.
		const child = '<style:style style:name="P2" style:family="paragraph" style:parent-style-name="P1"/>'
		const zip = odpBytes({
			automatic: list("-") + paragraph + child,
			stylesAutomatic:
				'<style:page-layout style:name="PM1"><style:page-layout-properties fo:page-width="28cm" fo:page-height="21cm"/></style:page-layout>' +
				list("*") +
				paragraph +
				child,
			masters:
				'<style:master-page style:name="M" style:page-layout-name="PM1">' +
				'<draw:frame presentation:class="title" svg:x="2cm" svg:y="1cm" svg:width="24cm" svg:height="3cm"><draw:text-box><text:p text:style-name="P2"/></draw:text-box></draw:frame>' +
				"</style:master-page>",
			body: '<draw:page draw:name="One" draw:master-page-name="M"><draw:frame svg:x="1cm" svg:y="1cm" svg:width="4cm" svg:height="2cm"><draw:text-box><text:p text:style-name="P2">Text</text:p></draw:text-box></draw:frame></draw:page>'
		})
		const markup = text(await flattenOdp(zip))

		expect(markup).toContain('<text:list-style style:name="L1_1"><text:list-level-style-bullet text:level="1" text:bullet-char="*"/>')
		expect(markup).toContain('<style:style style:name="P1_1" style:family="paragraph" style:list-style-name="L1_1"/>')
		expect(markup).toContain('<style:style style:name="P2_1" style:family="paragraph" style:parent-style-name="P1_1"/>')
		expect(markup).toContain('<text:p text:style-name="P2_1"/>')
		expect(markup).toContain('<text:p text:style-name="P2">Text</text:p>')
		expect(markup.match(/style:name="P1"/gu)).toHaveLength(1)
		expect(markup.match(/style:name="P2"/gu)).toHaveLength(1)
	})

	it("renames a chain of styles with content.xml's bytes listed before the styles they name", async () => {
		const chain = (last: string) =>
			'<style:style style:name="P1" style:family="paragraph" style:parent-style-name="P2"/>' +
			'<style:style style:name="P2" style:family="paragraph" style:parent-style-name="P3"/>' +
			'<style:style style:name="P3" style:family="paragraph" style:parent-style-name="P4"/>' +
			`<style:style style:name="P4" style:family="paragraph"><style:text-properties fo:color="${last}"/></style:style>`
		const zip = odpBytes({
			automatic: chain("#000000"),
			stylesAutomatic:
				'<style:page-layout style:name="PM1"><style:page-layout-properties fo:page-width="28cm" fo:page-height="21cm"/></style:page-layout>' +
				chain("#ff0000"),
			masters:
				'<style:master-page style:name="M" style:page-layout-name="PM1">' +
				'<draw:frame presentation:class="title" svg:x="2cm" svg:y="1cm" svg:width="24cm" svg:height="3cm"><draw:text-box><text:p text:style-name="P1"/></draw:text-box></draw:frame>' +
				"</style:master-page>",
			body: '<draw:page draw:name="One" draw:master-page-name="M"><draw:frame svg:x="1cm" svg:y="1cm" svg:width="4cm" svg:height="2cm"><draw:text-box><text:p text:style-name="P1">Text</text:p></draw:text-box></draw:frame></draw:page>'
		})
		const markup = text(await flattenOdp(zip))

		expect(markup).toContain('<style:style style:name="P1_1" style:family="paragraph" style:parent-style-name="P2_1"/>')
		expect(markup).toContain('<style:style style:name="P2_1" style:family="paragraph" style:parent-style-name="P3_1"/>')
		expect(markup).toContain('<style:style style:name="P3_1" style:family="paragraph" style:parent-style-name="P4_1"/>')
		expect(markup).toContain('<style:style style:name="P4_1" style:family="paragraph"><style:text-properties fo:color="#ff0000"/>')
		expect(markup).toContain('<text:p text:style-name="P1_1"/>')
		expect(markup).toContain('<text:p text:style-name="P1">Text</text:p>')
	})

	it("drops a styles-side style with content.xml's bytes when nothing it names is renamed", async () => {
		const paragraph =
			'<style:style style:name="P1" style:family="paragraph"><style:paragraph-properties fo:text-align="center"/></style:style>'
		const zip = odpBytes({
			automatic: paragraph,
			stylesAutomatic:
				'<style:page-layout style:name="PM1"><style:page-layout-properties fo:page-width="28cm" fo:page-height="21cm"/></style:page-layout>' +
				paragraph,
			masters:
				'<style:master-page style:name="M" style:page-layout-name="PM1">' +
				'<draw:frame presentation:class="title" svg:x="2cm" svg:y="1cm" svg:width="24cm" svg:height="3cm"><draw:text-box><text:p text:style-name="P1"/></draw:text-box></draw:frame>' +
				"</style:master-page>",
			body: '<draw:page draw:name="One" draw:master-page-name="M"/>'
		})
		const markup = text(await flattenOdp(zip))

		expect(markup.match(/style:name="P1"/gu)).toHaveLength(1)
		expect(markup).not.toContain("P1_1")
	})

	it("reads into content.xml each automatic style a content style names, though the master names it too", async () => {
		const deck = new TextDecoder()
			.decode(flatDeck())
			.replace(
				"</office:automatic-styles>",
				'<text:list-style style:name="L1"><text:list-level-style-bullet text:level="1" text:bullet-char="-"/></text:list-style>' +
					'<style:style style:name="MP1" style:family="paragraph" style:list-style-name="L1"/>' +
					'<style:style style:name="P9" style:family="paragraph" style:list-style-name="L1"/>' +
					"</office:automatic-styles>"
			)
			.replace('<text:p text:style-name="P1"/>', '<text:p text:style-name="MP1"/>')
			.replace('<text:p text:style-name="P1">Text</text:p>', '<text:p text:style-name="P9">Text</text:p>')
		const parts = await entries(await unflattenOdp(new TextEncoder().encode(deck)))
		const content = parts.get("content.xml") ?? ""
		const styles = parts.get("styles.xml") ?? ""

		expect(content).toContain('style:name="P9"')
		expect(content).toContain('style:name="L1"')
		expect(content).not.toContain('style:name="MP1"')
		expect(styles).toContain('style:name="MP1"')
		expect(styles).toContain('style:name="L1"')
	})

	it("refuses to write flat what office:binary-data cannot hold", async () => {
		const zip = odpBytes({
			extra: [{ name: "Media/clip.mp4", data: new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]), mediaType: "video/mp4" }],
			body: '<draw:page draw:name="One" draw:master-page-name="M"><draw:frame svg:x="1cm" svg:y="1cm" svg:width="4cm" svg:height="3cm"><draw:plugin xlink:href="Media/clip.mp4"/></draw:frame></draw:page>'
		})

		await expect(flattenOdp(zip)).rejects.toMatchObject({ reason: "unsupported" })
	})

	it("edits and saves a flat deck as a flat document, again after the save's rebase", async () => {
		const d = await driveSession(flatDeck())
		const deck = d.session.deck
		const ref = deck.slides[0] ?? (0 as never)
		const move = async (y: number) => {
			const box = named(await (odpParts(deck) ?? never()).slide(ref), "Box")
			const xfrm = box.xfrm ?? never()
			const op: DeckOp = { family: "shape", kind: "setXfrm", target: { slide: ref, id: box.id }, xfrm: { ...xfrm, y } }

			expect(await d.command(op)).toMatchObject({ ok: true })
		}

		await move(3 * CM)

		const first = await d.save()

		expect(first.result.kind).toBe("written")
		expect(isFlatOdf(first.bytes ?? new Uint8Array())).toBe(true)

		const written = text(first.bytes)

		expect(written).toContain('office:mimetype="application/vnd.oasis.opendocument.presentation"')
		expect(written).toContain('svg:y="3cm"')
		expect(written).toContain("<dc:title>Flat deck</dc:title>")
		expect(written).toContain(`<office:binary-data>${PNG_BASE64}</office:binary-data>`)
		expect(written).not.toContain("Pictures/")

		await move(5 * CM)

		const second = await d.save()

		expect(second.result.kind).toBe("written")

		const reopened = await openOdp(bytesSource(await unflattenOdp(second.bytes ?? new Uint8Array())))

		if (reopened.kind !== "opened") throw new Error(reopened.reason)

		const slide = await reopened.parts.slide(reopened.deck.slides[0] ?? (0 as never))

		expect(named(slide, "Box").xfrm?.y).toBe(5 * CM)
		expect(named(slide, "Picture").kind).toBe("pic")
	})

	it("refuses a video, an audio clip or a transition sound up front, so every save of the flat deck still writes", async () => {
		const d = await driveSession(flatDeck())
		const deck = d.session.deck
		const slide = deck.slides[0] ?? never()
		const reads = { count: 0 }
		const clip = new Uint8Array(4096)
		const file: FileLike = {
			size: clip.length,
			name: "clip.mp4",
			type: "video/mp4",
			slice: (start = 0, end = clip.length) => ({
				arrayBuffer: () => {
					reads.count++

					return Promise.resolve(clip.slice(start, end).buffer)
				}
			})
		}

		// The worker refuses to register one before a byte of it is read.
		expect(await mediaCapability.registerMedia({ ...d.context, lane: "background" }, { kind: "file", file })).toEqual({
			kind: "refused",
			reason: "unsupported"
		})
		expect(reads.count).toBe(0)

		// An op naming a medium registered all the same is refused before it lands.
		registerInsertedMedia(deck, 1, {
			bytes: {
				length: clip.length,
				chunks: async function* () {
					yield await Promise.resolve(clip)
				}
			},
			size: clip.length,
			crc32: 0,
			contentType: "audio/wav",
			name: "chime.wav",
			container: "wav"
		})

		const media: InsertedMedia = { id: 1, kind: "audio", contentType: "audio/wav", size: clip.length, crc32: 0 }
		const shape: ShapeNode = {
			id: 0,
			name: "chime.wav",
			hidden: false,
			kind: "pic",
			xfrm: { x: CM, y: CM, cx: 2 * CM, cy: 2 * CM, rot: 0, flipH: false, flipV: false }
		}

		expect(
			await d.command({
				family: "media",
				kind: "insert",
				slide,
				shape,
				media: { ...media, poster: { bytes: PNG, contentType: "image/png", width: 1, height: 1 } }
			})
		).toMatchObject({ ok: false, refusal: "unsupported" })
		expect(
			await d.command({
				family: "transition",
				kind: "set",
				slides: [slide],
				transition: {
					kind: "fade",
					namespace: "p",
					options: {},
					durationMs: 700,
					advance: { onClick: true },
					sound: { kind: "embedded", part: "inserted:1", name: "chime.wav", loop: false }
				},
				media
			})
		).toMatchObject({ ok: false, refusal: "unsupported" })

		// A transition without a sound is taken, and the deck saves flat.
		expect(
			await d.command({
				family: "transition",
				kind: "set",
				slides: [slide],
				transition: { kind: "fade", namespace: "p", options: {}, durationMs: 700, advance: { onClick: true } }
			})
		).toMatchObject({ ok: true })

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")
		expect(isFlatOdf(saved.bytes ?? new Uint8Array())).toBe(true)
		expect(text(saved.bytes)).not.toContain("Media/")
	})

	it("inlines a picture only for the elements ODF lets hold one, and holds the written document to a limit", async () => {
		// Links to the slide's picture from elements of a namespace ODF does not define (in the settings, where nothing
		// else reads them): read and written as they are, never a copy of the picture each.
		const foreign = Array.from({ length: 50 }, () => '<x:image xlink:href="Pictures/image2.png"/>').join("")
		const markup = text(flatDeck()).replace(
			"</office:settings>",
			`<config:config-item-set config:name="x" xmlns:x="urn:example:foreign">${foreign}</config:config-item-set></office:settings>`
		)
		const zip = await unflattenOdp(new TextEncoder().encode(markup))
		const flat = text(await flattenOdp(zip))

		expect(flat.match(/<office:binary-data>/gu)).toHaveLength(2)
		expect(flat.match(/<x:image xlink:href="Pictures\/image2\.png"\/>/gu)).toHaveLength(50)

		// The same picture linked by many draw:image elements: each holds its copy, up to the limit.
		const images = Array.from(
			{ length: 50 },
			() => '<draw:frame svg:width="1cm" svg:height="1cm"><draw:image xlink:href="Pictures/image2.png"/></draw:frame>'
		).join("")
		const many = await unflattenOdp(new TextEncoder().encode(text(flatDeck()).replace("</draw:page>", `${images}</draw:page>`)))
		const whole = await flattenOdp(many)

		expect(text(whole).match(/<office:binary-data>/gu)).toHaveLength(52)
		await expect(flattenOdp(many, { maxBytes: whole.length - 1 })).rejects.toMatchObject({ reason: "tooLarge" })
		await expect(flattenOdp(many, { maxBytes: whole.length })).resolves.toHaveLength(whole.length)
	})

	it("refuses a package whose manifest is declared over the size read", async () => {
		const zip = declare(await unflattenOdp(flatDeck()), "META-INF/manifest.xml", 32 * 1024 * 1024 + 1)

		await expect(flattenOdp(zip)).rejects.toMatchObject({ reason: "tooLarge" })
	})

	it("gives the host a turn while it reads and writes a flat document, when sliced", async () => {
		let pauses = 0
		const slicing = {
			pause: () => {
				pauses++

				return Promise.resolve()
			},
			sliceMs: 0,
			now: () => 0
		}
		const zip = await unflattenOdp(flatDeck({ object: CHART_OBJECT + OLE_OBJECT }), slicing)
		const read = pauses

		expect(read).toBeGreaterThan(0)
		expect(text(await flattenOdp(zip, { slicing }))).toBe(text(await flattenOdp(zip)))
		expect(pauses).toBeGreaterThan(read)
	})

	it("refuses a password for a flat deck, which cannot hold one", async () => {
		const d = await driveSession(flatDeck())

		expect(await setDeckPassword(d.context, "secret")).toEqual({ ok: false, refusal: "unsupported" })
	})
})

function never(): never {
	throw new Error("missing")
}
