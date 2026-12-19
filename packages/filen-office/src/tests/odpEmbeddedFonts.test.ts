import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { bytesSource } from "@filen/office/core/opc"
import { FontManager } from "../core/fonts/index"
import type { OdfFontFace } from "../core/odf/styles"
import { openOdp } from "../core/odp/read/document"
import { odfEmbeddedFonts } from "../core/odp/read/fonts"
import { partKey } from "../core/opc/partNames"
import type { EngineSession } from "../dom/presentation/engine"
import { declareEmbeddedFonts, embeddedFaceBytes, embeddedFontRefusals, loadEmbeddedFaces } from "../dom/presentation/engine/fonts"
import { DEFAULT_MASTER, DEFAULT_STYLES_AUTOMATIC, ODP_NS } from "./odpFixtures"
import { nodeFontAssets } from "./layoutFixtures"
import { buildZip, text } from "./zipBuilder"

// Fonts an ODP package embeds (svg:font-face-uri under Fonts/): each part given its family's style, declared to the
// session's font manager as a pptx deck's embedded fonts are, and drawn in when text needs it.

const OTF = new Uint8Array(readFileSync(new URL("./fixtures/pdfFonts/box-cff.otf", import.meta.url)))

function face(family: string, sources: readonly string[], attributes: Record<string, string> = {}): OdfFontFace {
	return {
		name: family,
		family,
		generic: undefined,
		pitch: undefined,
		attributes: new Map(Object.entries(attributes)),
		sources
	}
}

describe("ODF embedded font parts", () => {
	it("gives a face's unmarked parts the styles in the order they are embedded, and skips parts the package lacks", () => {
		const held = new Set(["/Fonts/font1.ttf", "/Fonts/font2.ttf", "/Fonts/font3.ttf", "/Fonts/font4.ttf"])
		const fonts = odfEmbeddedFonts(
			[face("Carlito", ["Fonts/font1.ttf", "Fonts/font2.ttf", "./Fonts/font3.ttf", "Fonts/font4.ttf", "Fonts/missing.ttf"])],
			part => held.has(part)
		)

		expect(fonts).toEqual([
			{
				typeface: "Carlito",
				regular: "/Fonts/font1.ttf",
				bold: "/Fonts/font2.ttf",
				italic: "/Fonts/font3.ttf",
				boldItalic: "/Fonts/font4.ttf"
			}
		])
	})

	it("takes a part's style from its face's weight and style, else its file name, before the order", () => {
		const fonts = odfEmbeddedFonts(
			[
				face("Gelasio", ["Fonts/a.ttf"], { "svg:font-weight": "700", "svg:font-style": "italic" }),
				face("Gelasio", ["Fonts/Gelasio-Italic.ttf", "Fonts/b.ttf"]),
				face("Other", ["https://example.com/font.ttf", "../outside.ttf"])
			],
			() => true
		)

		expect(fonts).toEqual([
			{ typeface: "Gelasio", regular: "/Fonts/b.ttf", italic: "/Fonts/Gelasio-Italic.ttf", boldItalic: "/Fonts/a.ttf" }
		])
	})

	it("declares one face per style, a second part for a taken style and a family without parts left out", () => {
		const fonts = odfEmbeddedFonts(
			[
				face("Sans", [
					"Fonts/Sans-Bold.ttf",
					"Fonts/Sans-Heavy.ttf",
					"Fonts/one.ttf",
					"Fonts/two.ttf",
					"Fonts/three.ttf",
					"Fonts/four.ttf"
				]),
				face("Serif", [])
			],
			() => true
		)

		expect(fonts).toEqual([
			{
				typeface: "Sans",
				regular: "/Fonts/one.ttf",
				bold: "/Fonts/Sans-Bold.ttf",
				italic: "/Fonts/two.ttf",
				boldItalic: "/Fonts/three.ttf"
			}
		])
	})
})

describe("an ODP deck's embedded fonts", () => {
	it("are the deck's, read through its package and served for text in the family", async () => {
		const content =
			`<?xml version="1.0" encoding="UTF-8"?><office:document-content ${ODP_NS} office:version="1.3">` +
			'<office:font-face-decls><style:font-face style:name="Box Font" svg:font-family="&apos;Box Font&apos;" style:font-pitch="variable">' +
			'<svg:font-face-src><svg:font-face-uri xlink:href="Fonts/font1.otf" xlink:type="simple"><svg:font-face-format svg:string="opentype"/></svg:font-face-uri></svg:font-face-src>' +
			"</style:font-face></office:font-face-decls>" +
			'<office:automatic-styles/><office:body><office:presentation><draw:page draw:name="One" draw:master-page-name="M"/></office:presentation></office:body></office:document-content>'
		const styles = `<?xml version="1.0" encoding="UTF-8"?><office:document-styles ${ODP_NS} office:version="1.3"><office:styles/><office:automatic-styles>${DEFAULT_STYLES_AUTOMATIC}</office:automatic-styles><office:master-styles>${DEFAULT_MASTER}</office:master-styles></office:document-styles>`
		const mediaType = "application/vnd.oasis.opendocument.presentation"
		const manifest = `<?xml version="1.0" encoding="UTF-8"?><manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3"><manifest:file-entry manifest:full-path="/" manifest:media-type="${mediaType}"/><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/><manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/><manifest:file-entry manifest:full-path="Fonts/font1.otf" manifest:media-type="application/x-font-otf"/></manifest:manifest>`
		const opened = await openOdp(
			bytesSource(
				buildZip([
					{ name: "mimetype", data: text(mediaType), method: 0 },
					{ name: "content.xml", data: text(content) },
					{ name: "styles.xml", data: text(styles) },
					{ name: "Fonts/font1.otf", data: OTF },
					{ name: "META-INF/manifest.xml", data: text(manifest) }
				])
			)
		)

		if (opened.kind !== "opened") throw new Error(`${opened.reason}: ${opened.detail ?? ""}`)

		expect(opened.deck.embeddedFonts).toEqual([{ typeface: "Box Font", regular: "/Fonts/font1.otf" }])

		const closers: (() => void)[] = []
		const session = { s: 1, deck: opened.deck, onClose: (listener: () => void) => closers.push(listener) } as unknown as EngineSession
		const host = { addBytes: () => Promise.resolve(true), addLocal: () => Promise.resolve(false), remove: () => undefined }
		const manager = new FontManager(host, nodeFontAssets, undefined, "test")

		// As the view reads a deck's parts.
		declareEmbeddedFonts(session, manager, async (part, limit) => {
			const entry = opened.parts.opc.entry(partKey(part))

			return entry === undefined || entry.uncompressedSize > limit ? undefined : await opened.parts.opc.read(partKey(part))
		})
		await loadEmbeddedFaces(session)

		const served = manager.registrations().flatMap(registration => {
			const bytes = embeddedFaceBytes(session, registration)

			return bytes === undefined ? [] : [{ weight: registration.weight, italic: registration.italic, bytes }]
		})

		expect(embeddedFontRefusals(session)).toEqual([])
		expect(served).toEqual([{ weight: 400, italic: false, bytes: OTF }])
		expect(manager.resolve({ family: "Box Font", bold: false, italic: false, slot: "ascii" }).source).toBe("embedded")

		for (const close of closers) close()
		manager.dispose()
	})
})
