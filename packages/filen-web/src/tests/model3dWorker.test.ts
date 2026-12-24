import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Scene, Texture } from "three"
import type { Model3dWorkerApi } from "@/features/preview/workers/model3d.worker"

// The 3D worker across a lost WebGL context: the renderer, the environment's generator and the frame clock are
// stand-ins, the scene and the model are real.

interface FakeRenderer {
	// The environment of each frame drawn.
	readonly drawn: (Texture | null)[]
}

const h = vi.hoisted(
	(): {
		api: unknown
		renderers: FakeRenderer[]
		// What each generated environment was generated on.
		environments: { renderer: FakeRenderer; texture: object }[]
		failing: boolean
	} => ({ api: null, renderers: [], environments: [], failing: false })
)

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
		drawn: (Texture | null)[] = []

		constructor() {
			h.renderers.push(this)
		}

		setPixelRatio = () => undefined
		setSize = () => undefined
		dispose = () => undefined

		render(scene: Scene): void {
			this.drawn.push(scene.environment)
		}
	},
	PMREMGenerator: class {
		renderer: FakeRenderer

		constructor(renderer: FakeRenderer) {
			this.renderer = renderer
		}

		fromScene(): { texture: object } {
			if (h.failing) throw new Error("context lost")

			const texture = {}

			h.environments.push({ renderer: this.renderer, texture })

			return { texture }
		}

		dispose = () => undefined
	}
}))

let posted: string[]
let shell: (data: unknown) => void

const frameTurn = () => new Promise(resolve => setTimeout(resolve, 5))
const canvasMessage = (canvas: EventTarget) => ({ type: "canvas", canvas, width: 100, height: 100, pixelRatio: 1, hidden: false })

let canvas: EventTarget

// A worker with a one-triangle model drawn on its canvas.
beforeEach(async () => {
	vi.resetModules()
	vi.stubGlobal("requestAnimationFrame", (callback: () => void) => setTimeout(callback, 0))
	h.renderers.length = 0
	h.environments.length = 0
	h.failing = false
	posted = []
	canvas = new EventTarget()
	await import("@/features/preview/workers/model3d.worker")

	const api = h.api as Model3dWorkerApi
	const port = {
		postMessage: (message: { type: string }) => {
			posted.push(message.type)
		},
		close: () => undefined,
		onmessage: null as ((event: { data: unknown }) => void) | null
	}

	api.attach(port as unknown as MessagePort)
	shell = data => {
		port.onmessage?.({ data })
	}
	shell(canvasMessage(canvas))

	const bytes = new TextEncoder().encode("v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n")

	expect((await api.load({ bytes, format: "obj", texturePixels: 1 }, () => Promise.resolve(null))).status).toBe("ready")
	await frameTurn()
	expect(h.renderers[0]?.drawn.at(-1)).toBe(h.environments[0]?.texture)
	posted.length = 0
})

describe("the 3D worker", () => {
	it("generates the environment again on a restored context, and draws with it", async () => {
		canvas.dispatchEvent(new Event("webglcontextlost"))
		canvas.dispatchEvent(new Event("webglcontextrestored"))
		await frameTurn()

		expect(h.environments).toHaveLength(2)
		expect(h.environments[1]?.renderer).toBe(h.renderers[0])
		expect(h.renderers[0]?.drawn.at(-1)).toBe(h.environments[1]?.texture)
		expect(posted).toEqual(["contextLost", "contextRestored"])
	})

	it("leaves the scene alone when a replaced canvas's context comes back late", async () => {
		shell(canvasMessage(new EventTarget()))
		await frameTurn()
		expect(h.renderers).toHaveLength(2)
		// The new renderer draws: the shell shows its canvas instead of waiting for the old context.
		expect(posted).toEqual(["limits", "contextRestored"])
		posted.length = 0
		canvas.dispatchEvent(new Event("webglcontextrestored"))
		canvas.dispatchEvent(new Event("webglcontextlost"))
		shell({ type: "resize", width: 50, height: 50, pixelRatio: 1 })
		await frameTurn()

		expect(h.environments).toHaveLength(2)
		expect(h.renderers[1]?.drawn.at(-1)).toBe(h.environments[1]?.texture)
		expect(posted).toEqual([])
	})

	it("reports a fresh canvas it cannot build a renderer on", () => {
		h.failing = true
		shell(canvasMessage(new EventTarget()))

		expect(posted).toEqual(["contextFailed"])
	})

	it("still reports the context back and draws when the environment cannot be generated", async () => {
		const frames = h.renderers[0]?.drawn.length ?? 0

		h.failing = true
		canvas.dispatchEvent(new Event("webglcontextrestored"))
		await frameTurn()

		expect(posted).toEqual(["contextRestored"])
		expect(h.renderers[0]?.drawn.length).toBeGreaterThan(frames)
	})

	it("gives up on a model that loses the context again after each fresh canvas", async () => {
		let current = canvas

		for (let i = 0; i < 3; i++) {
			current.dispatchEvent(new Event("webglcontextlost"))
			current = new EventTarget()
			shell(canvasMessage(current))
			await frameTurn()
		}

		expect(posted).toEqual([
			"contextLost",
			"limits",
			"contextRestored",
			"contextLost",
			"limits",
			"contextRestored",
			"contextLost",
			"contextFailed"
		])
		// Nothing was built on the last canvas.
		expect(h.renderers).toHaveLength(3)
	})

	it("counts contexts restored in place with the fresh canvases, and draws no more past the limit", async () => {
		const fresh = new EventTarget()

		canvas.dispatchEvent(new Event("webglcontextlost"))
		canvas.dispatchEvent(new Event("webglcontextrestored"))
		canvas.dispatchEvent(new Event("webglcontextlost"))
		shell(canvasMessage(fresh))
		await frameTurn()
		posted.length = 0

		const frames = h.renderers[1]?.drawn.length

		fresh.dispatchEvent(new Event("webglcontextlost"))
		fresh.dispatchEvent(new Event("webglcontextrestored"))
		shell({ type: "resize", width: 50, height: 50, pixelRatio: 1 })
		await frameTurn()

		expect(posted).toEqual(["contextLost", "contextFailed"])
		expect(h.renderers[1]?.drawn.length).toBe(frames)
	})
})
