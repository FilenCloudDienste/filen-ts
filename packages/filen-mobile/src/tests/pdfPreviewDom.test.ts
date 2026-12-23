// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { createElement } from "react"
import { cleanup, render, waitFor } from "@testing-library/react"
import type { PDFPageProxy } from "pdfjs-dist/legacy/build/pdf.mjs"
import { PDF_FONT, buildPdf, textAppearance } from "@/tests/fixtures/pdf"

type Drawing = { page: number; canvas: HTMLCanvasElement; width: number; finish: () => void }

const { drawings, listFields } = vi.hoisted(() => ({
	drawings: [] as Drawing[],
	listFields: { calls: 0, fails: false }
}))

vi.mock("@/hooks/useDomEvents/domConsoleProxy", () => ({ installDomConsoleProxy: () => {} }))
vi.mock("@/lib/domViewport", () => ({ installDomViewportReset: () => {} }))
vi.mock("@/components/pdfPreview/assets.generated", () => ({ CMAPS: {}, STANDARD_FONTS: {}, WASM_BINARIES: {} }))

// Everything is the real pdf.js except the pixels: there is no 2d context here, so a page's drawing is
// finished by the test.
vi.mock("pdfjs-dist/legacy/build/pdf.mjs", async importOriginal => {
	const pdfjs = await importOriginal<typeof import("pdfjs-dist/legacy/build/pdf.mjs")>()

	const stubRender = (page: PDFPageProxy) => {
		page.render = (({ canvas, viewport }: { canvas: HTMLCanvasElement; viewport: { width: number } }) => {
			const { promise, resolve, reject } = Promise.withResolvers<void>()

			drawings.push({
				page: page.pageNumber,
				canvas,
				width: viewport.width,
				finish: resolve
			})

			return {
				promise,
				cancel: () => reject(new Error("cancelled"))
			}
		}) as unknown as PDFPageProxy["render"]

		return page
	}

	return {
		...pdfjs,
		TextLayer: class {
			render = async () => {}
			cancel = () => {}
		},
		getDocument: (options: Parameters<typeof pdfjs.getDocument>[0]) => {
			const task = pdfjs.getDocument(options)

			return {
				destroy: () => task.destroy(),
				promise: task.promise.then(pdfDocument => {
					const getPage = pdfDocument.getPage.bind(pdfDocument)

					const getFieldObjects = pdfDocument.getFieldObjects.bind(pdfDocument)

					pdfDocument.getPage = async pageNumber => stubRender(await getPage(pageNumber))
					pdfDocument.getFieldObjects = async () => {
						listFields.calls++

						if (listFields.fails) {
							throw new Error("broken form")
						}

						return await getFieldObjects()
					}

					return pdfDocument
				})
			}
		}
	}
})

import Dom from "@/components/pdfPreview/dom"

const widget = (page: number) =>
	`<< /Type /Annot /Subtype /Widget /Parent 8 0 R /Rect [50 500 300 520] /DA (/Helv 12 Tf 0 g) /F 4 /P ${page} 0 R /AP << /N 9 0 R >> >>`

/** A portrait and a landscape page, each with a widget of the same prefilled field. */
const PDF = buildPdf([
	"<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [8 0 R] /DR << /Font << /Helv 7 0 R >> >> /DA (/Helv 12 Tf 0 g) >> >>",
	"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
	"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Annots [5 0 R] /Resources << >> >>",
	"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 842 595] /UserUnit 2 /Annots [6 0 R] /Resources << >> >>",
	widget(3),
	widget(4),
	PDF_FONT,
	"<< /FT /Tx /V (Alice) /T (name) /Kids [5 0 R 6 0 R] >>",
	textAppearance("Alice")
])

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64")
const observers: { callback: IntersectionObserverCallback }[] = []
const visualViewport = Object.assign(new EventTarget(), { scale: 1, offsetTop: 0, height: 844 })

function scrollPage(pageNumber: number, isIntersecting: boolean): void {
	const target = document.querySelector(`[data-page="${pageNumber}"]`)

	observers[0]?.callback([{ target, isIntersecting } as IntersectionObserverEntry], {} as IntersectionObserver)
}

const pageElement = (pageNumber: number) => {
	const element = document.querySelector<HTMLElement>(`[data-page="${pageNumber}"]`)

	if (!element) {
		throw new Error(`page ${pageNumber} is not laid out`)
	}

	return element
}

const drawing = (page: number) => {
	const last = drawings.findLast(candidate => candidate.page === page)

	if (!last) {
		throw new Error(`page ${page} was not drawn`)
	}

	return last
}

const input = (page: number) => {
	const field = pageElement(page).querySelector("input")

	if (!field) {
		throw new Error(`page ${page} has no field`)
	}

	return field
}

async function showPage(page: number): Promise<void> {
	const before = drawings.length

	scrollPage(page, true)

	await waitFor(() => expect(drawings.length).toBeGreaterThan(before))

	drawing(page).finish()

	await waitFor(() => expect(input(page).name).toMatch(/^pdfField-/))
}

async function open(props: { paddingTop?: number; paddingBottom?: number } = {}) {
	const result = render(
		createElement(Dom, {
			readRange: async (offset: number, length: number) => base64(PDF.slice(offset, offset + length)),
			writeChunk: async () => {},
			fileSize: PDF.byteLength,
			passwordResponse: null,
			saveRequest: null,
			readOnly: false,
			background: "#888",
			...props
		})
	)

	await waitFor(() => expect(document.querySelectorAll(".pdfPage")).toHaveLength(2))

	return result
}

beforeEach(() => {
	drawings.length = 0
	listFields.calls = 0
	listFields.fails = false
	observers.length = 0
	visualViewport.scale = 1

	vi.stubGlobal(
		"IntersectionObserver",
		class {
			constructor(callback: IntersectionObserverCallback) {
				observers.push({ callback })
			}
			observe = () => {}
			disconnect = () => {}
		}
	)
	vi.stubGlobal("visualViewport", visualViewport)
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({} as never)
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(390)
})

afterEach(() => {
	cleanup()
	vi.unstubAllGlobals()
	vi.restoreAllMocks()
})

describe("pdf page", () => {
	test("fits each page to the width with its own scale", async () => {
		await open()
		await showPage(1)
		await showPage(2)

		expect(drawing(1).width).toBeCloseTo(390)
		expect(drawing(2).width).toBeCloseTo(390)
		expect(pageElement(1).style.height).toBe("551px")
		expect(pageElement(2).style.height).toBe("275px")
		// The layers multiply this by the raw page width, so it has to include the page's user unit.
		expect(Number(pageElement(1).style.getPropertyValue("--total-scale-factor")) * 595).toBeCloseTo(390)
		expect(Number(pageElement(2).style.getPropertyValue("--total-scale-factor")) * 842).toBeCloseTo(390)
	})

	test("keeps an edit across a release, and applies it to the field's widget on the other page", async () => {
		await open()
		await showPage(1)

		input(1).value = "Bob"
		input(1).dispatchEvent(new Event("input"))

		scrollPage(1, false)

		expect(pageElement(1).childElementCount).toBe(0)

		await showPage(1)
		await showPage(2)

		expect(input(1).value).toBe("Bob")
		expect(input(2).value).toBe("Bob")
		expect(listFields.calls).toBe(1)
	})

	test("keeps an edit when the field's widget on another rendered page is focused and left", async () => {
		await open()
		await showPage(1)
		await showPage(2)

		input(1).value = "Bob"
		input(1).dispatchEvent(new Event("input"))
		input(2).focus()
		input(2).blur()

		expect(input(2).value).toBe("Bob")
	})

	test("still renders the fields of a page when the document's form cannot be listed", async () => {
		listFields.fails = true

		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})

		await open()
		await showPage(1)

		expect(input(1).value).toBe("Alice")
		expect(warn).toHaveBeenCalledOnce()
	})

	test("sharpens the canvas after a pinch and leaves the focused field alone", async () => {
		await open()
		await showPage(1)

		const field = input(1)
		const before = pageElement(1).querySelector("canvas")

		field.focus()
		visualViewport.scale = 2
		visualViewport.dispatchEvent(new Event("resize"))

		await waitFor(() => expect(drawings).toHaveLength(2))

		expect(pageElement(1).querySelector("canvas")).toBe(before)
		expect(drawing(1).width).toBeCloseTo(780)

		drawing(1).finish()

		await waitFor(() => expect(pageElement(1).querySelector("canvas")).toBe(drawing(1).canvas))

		expect(input(1)).toBe(field)
		expect(document.activeElement).toBe(field)
	})

	test("scrolls to a position clear of the overlays it is padded for", async () => {
		const { container } = await open({ paddingTop: 115, paddingBottom: 34 })
		const style = (container.firstElementChild as HTMLElement).style

		expect(style.paddingTop).toBe("115px")
		expect(style.scrollPaddingTop).toBe("115px")
		expect(style.scrollPaddingBottom).toBe("34px")
	})
})
