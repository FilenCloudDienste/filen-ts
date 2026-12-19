import { afterEach, describe, expect, it, vi } from "vitest"
import { SMARTART_LAYOUTS } from "@filen/office/core/smartart"
import { SMARTART_PREVIEW_BOX } from "../core/smartart/gallery/index"
import { docxSmartArtPreview } from "../react/docx/smartArtPreview"
import { RecordingCanvas } from "./presentationCanvasRecorder"

// A document's SmartArt gallery preview: the layout's sample laid out as an inserted graphic is, painted on a canvas
// of the realm (a recording one here) and handed over as a bitmap.

const LAYOUT = (SMARTART_LAYOUTS[0] as { uniqueId: string }).uniqueId

class RecordingOffscreen {
	static made: RecordingOffscreen[] = []
	readonly context: RecordingCanvas
	readonly width: number
	readonly height: number

	constructor(width: number, height: number) {
		this.width = width
		this.height = height
		this.context = new RecordingCanvas(width, height)
		RecordingOffscreen.made.push(this)
	}

	getContext(kind: string): RecordingCanvas | null {
		return kind === "2d" ? this.context : null
	}

	transferToImageBitmap(): { readonly width: number; readonly height: number; close(): void } {
		return { width: this.width, height: this.height, close: () => undefined }
	}
}

describe("document SmartArt preview", () => {
	afterEach(() => {
		vi.unstubAllGlobals()
		RecordingOffscreen.made = []
	})

	it("paints a gallery layout's sample on a white canvas of the gallery's aspect", async () => {
		vi.stubGlobal("OffscreenCanvas", RecordingOffscreen)

		const bitmap = await docxSmartArtPreview({ uniqueId: LAYOUT, source: "gallery" }, { widthPx: 160 })
		const canvas = RecordingOffscreen.made[0]
		const ops = canvas?.context.calls.map(call => call.op) ?? []

		expect(bitmap.width).toBe(160)
		expect(bitmap.height).toBe(Math.round((160 * SMARTART_PREVIEW_BOX.h) / SMARTART_PREVIEW_BOX.w))
		expect(canvas?.context.calls[0]).toMatchObject({ op: "fillRect", fill: "#ffffff" })
		// The sample's shapes.
		expect(ops.filter(op => op === "fill").length).toBeGreaterThan(1)
	})

	it("refuses a width past the gallery's and a layout not of the gallery", async () => {
		vi.stubGlobal("OffscreenCanvas", RecordingOffscreen)

		await expect(docxSmartArtPreview({ uniqueId: LAYOUT, source: "gallery" }, { widthPx: 4096 })).rejects.toThrow(RangeError)
		await expect(docxSmartArtPreview({ uniqueId: LAYOUT, source: "deck" }, { widthPx: 160 })).rejects.toThrow(RangeError)
		expect(RecordingOffscreen.made).toEqual([])
	})
})
