import { beforeEach, describe, expect, it, vi } from "vitest"
import type { DxfWorkerApi } from "@/features/preview/workers/dxf.worker"

// The CAD worker's view across resizes: the renderer, the viewer and the sandbox are stand-ins, the viewer's camera
// moving as dxf-viewer's does.

const h = vi.hoisted((): { api: unknown; viewer: unknown } => ({ api: null, viewer: null }))

vi.mock("comlink", () => ({
	expose: (api: unknown) => {
		h.api = api
	}
}))
vi.mock("@/lib/workers/resourceSandbox", () => ({ installResourceSandbox: () => ({ blocked: () => 0 }) }))
vi.mock("three", async importOriginal => ({
	...(await importOriginal<typeof import("three")>()),
	WebGLRenderer: class {
		capabilities = { maxTextureSize: 4096 }
	}
}))
vi.mock("@/features/preview/lib/dxfScene", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/preview/lib/dxfScene")>()),
	createDxfViewer: () => h.viewer,
	loadDxf: () => Promise.resolve(),
	watchDxfMessages: () => ({ missingGlyphs: false, skipped: 0 })
}))

// A drawing 200 × 100 about the origin.
const DRAWING = { minX: -100, maxX: 100, minY: -50, maxY: 50 }
const PADDING = 1.1

class FakeViewer {
	canvas = { width: 1, height: 1 }
	camera = { position: { x: 0, y: 0 }, left: -1, right: 1, zoom: 1 }
	fits = 0

	GetBounds = () => DRAWING
	GetOrigin = () => ({ x: 0, y: 0 })
	GetLayers = () => []
	GetCamera = () => this.camera
	Render = () => undefined

	SetView(center: { x: number; y: number }, width: number): void {
		this.camera = { position: { x: center.x, y: center.y }, left: -width / 2, right: width / 2, zoom: 1 }
	}

	FitView(minX: number, maxX: number, minY: number, maxY: number): void {
		this.fits++

		const width = Math.max(maxX - minX, ((maxY - minY) * this.canvas.width) / this.canvas.height) * PADDING

		this.SetView({ x: (minX + maxX) / 2, y: (minY + maxY) / 2 }, width)
	}

	// The centre and the scale stay.
	SetSize(width: number, height: number): void {
		const ratio = width / this.canvas.width

		this.canvas = { width, height }
		this.camera = { ...this.camera, left: this.camera.left * ratio, right: this.camera.right * ratio }
	}

	get width(): number {
		return this.camera.right - this.camera.left
	}
}

let viewer: FakeViewer
let api: DxfWorkerApi
let shell: (data: unknown) => void

// A worker with the drawing open on a 1600 × 900 canvas.
beforeEach(async () => {
	vi.resetModules()
	viewer = new FakeViewer()
	viewer.canvas = { width: 1600, height: 900 }
	h.viewer = viewer
	await import("@/features/preview/workers/dxf.worker")
	api = h.api as DxfWorkerApi

	const port = { postMessage: () => undefined, close: () => undefined, onmessage: null as ((event: { data: unknown }) => void) | null }

	api.attach(port as unknown as MessagePort)
	shell = data => {
		port.onmessage?.({ data })
	}
	shell({ type: "canvas", canvas: new EventTarget(), width: 1600, height: 900, pixelRatio: 1, hidden: false })
	expect((await api.load(new Blob(["0\nEOF\n"]), false)).status).toBe("ready")
	expect(viewer.width).toBeCloseTo(220)
})

describe("the CAD worker", () => {
	it("fits the drawing again to a resized canvas while the view is still the fitted one", () => {
		// The layers panel takes its width from the canvas.
		shell({ type: "resize", width: 1312, height: 900, pixelRatio: 1 })
		expect(viewer.canvas.width).toBe(1312)
		expect(viewer.width).toBeCloseTo(220)
		shell({ type: "resize", width: 1600, height: 900, pixelRatio: 1 })
		expect(viewer.width).toBeCloseTo(220)
	})

	it("keeps a panned view's place and scale, until it is fitted again", () => {
		shell({
			type: "input",
			events: [
				{ type: "pointer", phase: "down", id: 1, x: 800, y: 450, buttons: 1, pointerType: "mouse" },
				{ type: "pointer", phase: "move", id: 1, x: 640, y: 450, buttons: 1, pointerType: "mouse" }
			]
		})

		const fits = viewer.fits
		const { x } = viewer.camera.position

		expect(x).toBeCloseTo(22)
		shell({ type: "resize", width: 800, height: 900, pixelRatio: 1 })
		expect(viewer.fits).toBe(fits)
		expect(viewer.camera.position.x).toBe(x)
		expect(viewer.width).toBeCloseTo(110)

		api.fit()
		shell({ type: "resize", width: 1600, height: 900, pixelRatio: 1 })
		expect(viewer.camera.position.x).toBe(0)
		expect(viewer.width).toBeCloseTo(220)
	})
})
