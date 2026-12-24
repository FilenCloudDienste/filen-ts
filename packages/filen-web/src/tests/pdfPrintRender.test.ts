// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { PdfRenderParams } from "@filen/office/dom/pdf"
import type { PdfDomDocument } from "@filen/office/react/pdf"
import { printPdf } from "@/features/pdf/print/pdfPrint"
import { log } from "@/lib/log"

// What each page is rendered into: the page's own canvas, or the surface Firefox hands its print callback.

const MOZ_PRINT = "mozPrintCallback"
const REDACT = { subtype: "Redact", rect: [10, 10, 50, 50] }

// Firefox's print state: a context and done(), no way to abort.
type MozPrint = (print: { readonly context: unknown; done: () => void }) => void

let rendered: PdfRenderParams[] = []
let annotations: () => Promise<unknown[]> = () => Promise.resolve([])
let outcome: () => Promise<void> = () => Promise.resolve()

const page = {
	getViewport: () => ({ width: 300, height: 400, convertToViewportPoint: (x: number, y: number) => [x, y] }),
	getAnnotations: () => annotations(),
	cleanup: () => undefined,
	render: (params: PdfRenderParams) => {
		rendered.push(params)

		return { promise: outcome(), cancel: () => undefined }
	}
}
const pdf = { numPages: 1, getPage: () => Promise.resolve(page) } as unknown as PdfDomDocument

function print(drawFirst = false): Promise<void> {
	return printPdf({
		document: pdf,
		ranges: [{ first: 1, last: 1 }],
		dpi: 72,
		maxPixels: 1_000_000,
		annotations: true,
		drawFirst,
		signal: new AbortController().signal
	})
}

// Firefox prints: afterprint comes first, then each canvas's callback runs, `runs` times (the dialog's preview, then the
// printer). Returns the callbacks' done.
function mockFirefox(context: unknown, runs = 1): { readonly done: ReturnType<typeof vi.fn>; readonly callbacks: () => number } {
	const done = vi.fn()
	let callbacks = 0

	Reflect.set(HTMLCanvasElement.prototype, MOZ_PRINT, null)
	vi.spyOn(window, "print").mockImplementation(() => {
		const canvases = [...document.querySelectorAll(".fo-print-root canvas")]

		window.dispatchEvent(new Event("afterprint"))

		for (const canvas of Array.from({ length: runs }, () => canvases).flat()) {
			callbacks++
			;(Reflect.get(canvas, MOZ_PRINT) as MozPrint)({ context, done })
		}
	})

	return { done, callbacks: () => callbacks }
}

// jsdom draws nothing: every canvas's own context is `context`, and its pixels encode to a blob.
function mockCanvas(context: object): void {
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as null)
	vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(callback => {
		callback(new Blob(["page"]))
	})
	Reflect.set(HTMLImageElement.prototype, "decode", () => Promise.resolve())
	Reflect.set(URL, "createObjectURL", () => "blob:page")
	Reflect.set(URL, "revokeObjectURL", () => undefined)
}

function drawing() {
	return {
		drawImage: vi.fn(),
		fillRect: vi.fn(),
		save: () => undefined,
		restore: () => undefined,
		setTransform: () => undefined,
		getImageData: () => ({ data: new Uint8ClampedArray(4) })
	}
}

beforeEach(() => {
	rendered = []
	annotations = () => Promise.resolve([])
	outcome = () => Promise.resolve()
})

afterEach(() => {
	vi.restoreAllMocks()
	Reflect.deleteProperty(HTMLCanvasElement.prototype, MOZ_PRINT)
	Reflect.deleteProperty(HTMLImageElement.prototype, "decode")
	Reflect.deleteProperty(URL, "createObjectURL")
	Reflect.deleteProperty(URL, "revokeObjectURL")
})

describe("a printed PDF page", () => {
	it("is drawn on the print callback's surface alone, not on the page's canvas", async () => {
		const context = { canvas: document.createElement("canvas") }
		const { done } = mockFirefox(context)

		await print()
		await vi.waitFor(() => {
			expect(done).toHaveBeenCalledOnce()
		})

		expect(rendered).toHaveLength(1)
		// An explicit null: left out, pdf.js takes the context's own canvas and drops the context.
		expect(rendered[0]?.canvas).toBeNull()
		expect(rendered[0]?.canvasContext).toBe(context)
	})

	it("reports a page that fails to render as done, so the browser prints the others", async () => {
		const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined)
		const { done } = mockFirefox({})

		outcome = () => Promise.reject(new Error("document destroyed"))

		await print()
		await vi.waitFor(() => {
			expect(done).toHaveBeenCalledOnce()
		})

		expect(warn).toHaveBeenCalledOnce()
	})

	it("reaches the print callback's surface as a picture where it has pending redaction marks", async () => {
		const own = drawing()
		const surface = drawing()

		mockCanvas(own)
		annotations = () => Promise.resolve([REDACT])

		const { done } = mockFirefox(surface)

		await print()
		await vi.waitFor(() => {
			expect(done).toHaveBeenCalledOnce()
		})

		// The page and its black boxes on the page's canvas, only the result on the surface: a print to a PDF file keeps
		// the text drawn on the surface, whatever is drawn over it.
		expect(rendered).toHaveLength(1)
		expect(rendered[0]?.canvas).toBeInstanceOf(HTMLCanvasElement)
		expect(rendered[0]).not.toHaveProperty("canvasContext")
		expect(own.fillRect).toHaveBeenCalledOnce()
		expect(surface.fillRect).not.toHaveBeenCalled()
		expect(surface.drawImage).toHaveBeenCalledExactlyOnceWith(rendered[0]?.canvas, 0, 0)
	})

	it("with pending redaction marks is drawn anew for the preview and for the printer", async () => {
		const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined)
		const surface = drawing()
		const sizes: number[][] = []

		surface.drawImage.mockImplementation((canvas: HTMLCanvasElement) => {
			sizes.push([canvas.width, canvas.height])
		})
		mockCanvas(drawing())
		annotations = () => Promise.resolve([REDACT])

		// Both callbacks of the one canvas run, the second before the first ended.
		const { done } = mockFirefox(surface, 2)

		await print()
		await vi.waitFor(() => {
			expect(done).toHaveBeenCalledTimes(2)
		})

		expect(warn).not.toHaveBeenCalled()
		expect(sizes).toEqual([
			[300, 400],
			[300, 400]
		])
		expect(rendered[0]?.canvas).not.toBe(rendered[1]?.canvas)
	})

	it("is not drawn at all on the print callback's surface when its redaction marks cannot be read", async () => {
		vi.spyOn(log, "warn").mockImplementation(() => undefined)
		annotations = () => Promise.reject(new Error("document destroyed"))

		const { done } = mockFirefox({})

		await print()
		await vi.waitFor(() => {
			expect(done).toHaveBeenCalledOnce()
		})

		expect(rendered).toHaveLength(0)
	})

	it("is drawn before the browser prints when asked, print callback or not", async () => {
		mockCanvas(drawing())

		const { callbacks } = mockFirefox({})

		await print(true)

		expect(callbacks()).toBe(0)
		expect(rendered).toHaveLength(1)
		expect(rendered[0]?.canvas).toBeInstanceOf(HTMLCanvasElement)
	})

	it("is drawn on its own canvas where the browser has no print callback", async () => {
		mockCanvas(drawing())
		vi.spyOn(window, "print").mockImplementation(() => {
			window.dispatchEvent(new Event("afterprint"))
		})

		await print()

		expect(rendered).toHaveLength(1)
		expect(rendered[0]?.canvas).toBeInstanceOf(HTMLCanvasElement)
		expect(rendered[0]).not.toHaveProperty("canvasContext")
	})
})
