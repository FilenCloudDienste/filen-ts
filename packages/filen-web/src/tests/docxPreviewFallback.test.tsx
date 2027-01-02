// @vitest-environment jsdom

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { render as renderUi, screen, waitFor } from "@testing-library/react"
import type { ReactElement } from "react"
import { createTestQueryClient, queryClientWrapper } from "@/tests/testQueryClient"
import "@/lib/i18n"
import { barePackage, documentXml, mischecksummed, understated } from "@/tests/fixtures/docxPackage"

// The fallback with the real docx-preview: what a crafted or damaged package may put on the page, and which
// packages are inflated for it at all.

const { rendered } = vi.hoisted(() => ({ rendered: vi.fn() }))

vi.mock("docx-preview", async importOriginal => {
	const original = await importOriginal<typeof import("docx-preview")>()

	return {
		...original,
		parseAsync: (...args: Parameters<typeof original.parseAsync>) => {
			rendered()

			return original.parseAsync(...args)
		}
	}
})

const { DocxPreviewFallback } = await import("@/features/preview/components/docxPreviewFallback")

const FAILED = "This document couldn't be rendered."
const MIB = 1024 * 1024
const WAIT = { timeout: 30_000 }

function render(ui: ReactElement) {
	return renderUi(ui, { wrapper: queryClientWrapper(createTestQueryClient()) })
}

function open(bytes: Uint8Array) {
	return render(
		<DocxPreviewFallback
			bytes={bytes}
			alt="doc.docx"
		/>
	)
}

// The shadow root docx-preview's output is in.
function shadowOf(container: HTMLElement): ShadowRoot {
	const root = Array.from(container.querySelectorAll("*")).find(element => element.shadowRoot !== null)?.shadowRoot

	if (root === null || root === undefined) {
		throw new Error("no shadow root")
	}

	return root
}

async function renderedText(container: HTMLElement): Promise<string> {
	await waitFor(() => {
		expect(shadowOf(container).querySelector(".docx-wrapper")).not.toBeNull()
	}, WAIT)

	return shadowOf(container).querySelector(".docx-wrapper")?.textContent ?? ""
}

function theme(typeface: string): string {
	return `<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements><a:fontScheme name="f"><a:majorFont><a:latin typeface="${typeface}"/></a:majorFont><a:minorFont><a:latin typeface="A"/></a:minorFont></a:fontScheme></a:themeElements></a:theme>`
}

function styles(padding: string): string {
	return `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${padding}</w:styles>`
}

beforeEach(() => {
	URL.revokeObjectURL = vi.fn()
})

afterEach(() => {
	rendered.mockClear()
})

// docx-preview lays tabs out 500 ms after a render, without a way to cancel it: past the last test, the page would be gone.
afterAll(async () => {
	await new Promise(resolve => {
		setTimeout(resolve, 600)
	})
})

describe("DocxPreviewFallback isolation", () => {
	it("keeps rules a theme font name smuggles into docx-preview's styles off the app's page", async () => {
		const view = open(
			barePackage(
				{
					"word/theme/theme1.xml": theme("x} body{visibility:hidden} .z{a:b")
				},
				{ theme: "theme/theme1.xml" }
			)
		)

		expect(await renderedText(view.container)).toContain("Hello doc")

		const smuggled = Array.from(shadowOf(view.container).querySelectorAll("style")).filter(style =>
			style.textContent.includes("body{visibility:hidden}")
		)

		expect(smuggled).toHaveLength(1)
		expect(document.querySelector(".docx-wrapper")).toBeNull()
		expect(getComputedStyle(document.body).visibility).toBe("visible")
		view.unmount()
	})

	// :host with !important beats the page's own rules on the shadow host, so the host may hold no containment itself.
	it("keeps the containment out of reach of a :host rule", async () => {
		const view = open(
			barePackage(
				{
					"word/theme/theme1.xml": theme("x} :host{contain:none!important;position:fixed!important;inset:0!important} .z{a:b")
				},
				{ theme: "theme/theme1.xml" }
			)
		)

		await renderedText(view.container)

		const host = shadowOf(view.container).host
		const frame = host.parentElement

		expect(host.className).toBe("")
		expect(frame?.classList.contains("contain-layout")).toBe(true)
		expect(frame?.classList.contains("contain-paint")).toBe(true)
		expect(frame?.getRootNode()).toBe(document)
		view.unmount()
	})
})

describe("DocxPreviewFallback symbol fonts", () => {
	it("shows a symbol font's stored codes as the characters they draw", async () => {
		const view = open(
			barePackage({
				"word/document.xml": documentXml(
					'<w:p><w:r><w:rPr><w:rFonts w:ascii="Wingdings" w:hAnsi="Wingdings"/></w:rPr><w:t>\uf0fc</w:t></w:r><w:r><w:t> done</w:t></w:r></w:p>'
				)
			})
		)

		expect(await renderedText(view.container)).toContain("\u2713 done")
		view.unmount()
	})
})

describe("DocxPreviewFallback pictures", () => {
	// What the check counted once must not be inflated again for every reference to it.
	it("inflates a picture once however often the document shows it", async () => {
		const createObjectURL = vi.fn((_blob: Blob) => `blob:https://app/${String(createObjectURL.mock.calls.length)}`)

		URL.createObjectURL = createObjectURL

		const bullet = '<w:pict xmlns:v="urn:schemas-microsoft-com:vml"><v:shape><v:imagedata r:id="rId1"/></v:shape></w:pict>'
		const drawing =
			'<w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:blipFill><a:blip r:embed="rId1"/></pic:blipFill><pic:spPr/></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>'
		const levels = Array.from({ length: 5 }, (_, level) => `<w:lvl w:ilvl="${String(level)}"><w:lvlPicBulletId w:val="0"/></w:lvl>`)
		const numbering = documentXml("")
			.replace(/^<w:document/, "<w:numbering")
			.replace(
				/<w:body>.*$/,
				`<w:numPicBullet w:numPicBulletId="0">${bullet}</w:numPicBullet><w:abstractNum w:abstractNumId="0">${levels.join("")}</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`
			)
		const view = open(
			barePackage(
				{
					"word/document.xml": documentXml(`<w:p>${drawing.repeat(20)}</w:p>`),
					"word/numbering.xml": numbering,
					"word/_rels/numbering.xml.rels":
						'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="image" Target="media/image1.bmp"/></Relationships>',
					"word/media/image1.bmp": new Uint8Array(1000).fill(0x42)
				},
				{ image: "media/image1.bmp", numbering: "numbering.xml" }
			)
		)

		await renderedText(view.container)

		const root = shadowOf(view.container)
		const bullets = Array.from(root.querySelectorAll("style")).flatMap(style => style.textContent.match(/url\(blob:[^)]*\)/g) ?? [])

		expect(Array.from(root.querySelectorAll("img"), img => img.getAttribute("src"))).toEqual(
			Array.from({ length: 20 }, () => "blob:https://app/1")
		)
		expect(bullets).toEqual(Array.from({ length: 5 }, () => "url(blob:https://app/1)"))
		expect(createObjectURL).toHaveBeenCalledTimes(1)
		view.unmount()
	})
})

// Large entries take seconds to build and inflate on a busy machine.
describe("DocxPreviewFallback size limits", { timeout: 60_000 }, () => {
	async function expectRefused(bytes: Uint8Array): Promise<void> {
		const view = open(bytes)

		expect(await screen.findByText(FAILED, undefined, WAIT)).toBeTruthy()
		expect(rendered).not.toHaveBeenCalled()
		view.unmount()
	}

	it("refuses a part that inflates far past the size it declares", async () => {
		const bomb = barePackage({ "word/styles.xml": styles(" ".repeat(30 * MIB)) }, { styles: "styles.xml" })

		await expectRefused(understated(bomb, "word/styles.xml", 1000))
	})

	it("refuses markup declared honestly beside a small malformed main part", async () => {
		await expectRefused(
			barePackage({ "word/document.xml": "<w:document", "word/styles.xml": styles(" ".repeat(30 * MIB)) }, { styles: "styles.xml" })
		)
	})

	it("refuses a 129 MB main part in a package without content types", async () => {
		const main = new Uint8Array(129 * MIB).fill(0x20)

		main.set(new TextEncoder().encode("<w:document>"))
		await expectRefused(barePackage({ "word/document.xml": main }))
	})

	// docx-preview reads whatever part a relationship names, by any extension.
	it("counts markup under any name", async () => {
		await expectRefused(barePackage({ "word/styles.png": styles(" ".repeat(30 * MIB)) }, { styles: "styles.png" }))
	})

	// The browser build of JSZip decodes overlong UTF-8 and takes any byte as a continuation: these are `<` and a byte
	// order mark there. Node's own decoder, used here, is strict, so only the check itself is covered.
	it.each([
		["C0 BC", [0xc0, 0xbc]],
		["E0 80 BC", [0xe0, 0x80, 0xbc]],
		["F0 80 80 BC", [0xf0, 0x80, 0x80, 0xbc]],
		["EF 7B 7F", [0xef, 0x7b, 0x7f, 0x3c]]
	])("counts markup that starts with %s", async (_name, lead) => {
		const main = new Uint8Array(30 * MIB).fill(0x20)

		main.set([0x20, ...lead])
		await expectRefused(barePackage({ "word/document.xml": main }))
	})

	// docx-preview takes `/` in a target for a backslash of the name, and loads a part again for every spelling.
	it("counts a part as often as its name can be spelled", async () => {
		await expectRefused(barePackage({ [String.raw`word\\[\\\\\\\\h`]: styles(" ".repeat(1 * MIB)) }))
	})

	it("counts on past an empty part with a name of thousands of spellings", async () => {
		await expectRefused(
			barePackage({ [`word${"\\".repeat(2000)}`]: "", "word/styles.xml": styles(" ".repeat(30 * MIB)) }, { styles: "styles.xml" })
		)
	})

	it("shows a package written with backslashes", async () => {
		const view = open(
			barePackage({
				[String.raw`word\styles.xml`]: styles(" ".repeat(MIB)),
				[String.raw`word\media\image1.bmp`]: new Uint8Array(10 * MIB).fill(0x42)
			})
		)

		expect(await renderedText(view.container)).toContain("Hello doc")
		view.unmount()
	})

	it("refuses pictures that inflate far past the file", async () => {
		await expectRefused(barePackage({ "word/media/image1.bmp": new Uint8Array(140 * MIB) }))
	})

	it("shows a small package without content types", async () => {
		const view = open(barePackage())

		expect(await renderedText(view.container)).toContain("Hello doc")
		view.unmount()
	})

	it("shows a document with ordinary large pictures", async () => {
		const view = open(barePackage({ "word/media/image1.bmp": new Uint8Array(40 * MIB).fill(0x42) }))

		expect(await renderedText(view.container)).toContain("Hello doc")
		view.unmount()
	})

	it("shows a package with a wrong checksum or a damaged part it does not use", async () => {
		const sound = barePackage({ "word/media/image1.bmp": new Uint8Array(1000).fill(0x42) })
		const view = open(understated(mischecksummed(sound, "word/document.xml"), "word/media/image1.bmp", 10))

		expect(await renderedText(view.container)).toContain("Hello doc")
		view.unmount()
	})

	it("stops when the preview closes, before docx-preview starts", async () => {
		const view = open(barePackage({ "word/document.xml": documentXml(" ".repeat(10 * MIB)) }))

		view.unmount()
		await new Promise(resolve => setTimeout(resolve, 300))
		expect(rendered).not.toHaveBeenCalled()
	})
})
