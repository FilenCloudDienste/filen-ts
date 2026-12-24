// @vitest-environment jsdom

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import "@/lib/i18n"
import type { ModelLoad } from "@/features/preview/workers/model3d.worker"
import type { ReferenceResolver } from "@/features/preview/lib/referenceResolver"
import { linkedFileItem } from "@/tests/fixtures/sdk"
import { setNumberRegion } from "@/tests/support/numberRegion"

// The 3D viewer's states: the model with its toolbar, the notice and information for references not loaded, the
// fallback cards (no worker WebGL, unreadable, too large, too complex) with View source for text formats only.

type Resolve = (path: string) => Promise<Blob | null>

const { scene } = vi.hoisted(() => ({
	scene: { next: (_resolve: (path: string) => Promise<Blob | null>): Promise<ModelLoad> => new Promise(() => undefined) }
}))
const workers = new Map<string, object>()

// A fresh worker per key, as the hook gives one.
function worker(key: string) {
	let session = workers.get(key)

	if (session === undefined) {
		session = {
			status: "ready",
			generation: workers.size + 1,
			owned: {
				run: (call: (remote: unknown) => unknown) =>
					call({
						load: (_init: unknown, resolve: Resolve) => scene.next(resolve),
						wireframe: () => Promise.resolve(),
						play: () => Promise.resolve()
					})
			}
		}
		workers.set(key, session)
	}

	return session
}

vi.mock("@/lib/workers/ownedWorker", async importOriginal => ({
	...(await importOriginal<typeof import("@/lib/workers/ownedWorker")>()),
	useOwnedWorker: (_create: unknown, key: string) => worker(key)
}))
vi.mock("@/features/preview/workers/model3d.worker.ts?worker", () => ({ default: vi.fn() }))
vi.mock("@/features/preview/hooks/usePreviewFetch", () => ({
	usePreviewFetch: () => ({ status: "success", value: new TextEncoder().encode("mtllib mesh.mtl\nv 0 0 0\n"), refetch: () => undefined })
}))
vi.mock("@/features/preview/components/canvasViewerShell", () => ({
	CanvasViewerShell: ({
		onReload,
		notice,
		toolbar,
		sidePanel
	}: {
		onReload: () => void
		notice?: unknown
		toolbar?: unknown
		sidePanel?: unknown
	}) => (
		<div>
			model
			<button onClick={onReload}>reload display</button>
			{notice as never}
			{toolbar as never}
			{sidePanel as never}
		</div>
	)
}))

const INFO = {
	triangles: 12,
	vertices: 8,
	meshes: 1,
	materials: 1,
	textures: 0,
	size: [1, 2, 3] as const,
	attributeBytes: 100,
	textureBytes: 0
}

function outcome(status: ModelLoad["status"], overrides: Partial<ModelLoad> = {}): ModelLoad {
	return { status, info: status === "ready" ? INFO : null, animations: [], skippedTextures: 0, blocked: 0, unlisted: 0, ...overrides }
}

beforeAll(async () => {
	await import("@/features/preview/components/model3dViewer")
}, 30_000)

afterEach(() => {
	cleanup()
	workers.clear()
})

async function renderViewer(name: string, resolver: ReferenceResolver | null = null): Promise<void> {
	const { Model3dViewer } = await import("@/features/preview/components/model3dViewer")
	const { PreviewReferenceSourceContext } = await import("@/features/preview/lib/referenceResolver")

	render(
		<PreviewReferenceSourceContext value={() => resolver}>
			<Model3dViewer item={linkedFileItem(name)} />
		</PreviewReferenceSourceContext>
	)
}

describe("Model3dViewer", () => {
	it("draws the model with its toolbar, and counts the referenced files not found", async () => {
		scene.next = async resolve => {
			expect(await resolve("mesh.mtl")).toBeInstanceOf(Blob)
			expect(await resolve("wood.png")).toBeNull()

			return outcome("ready", { animations: ["Walk"] })
		}
		await renderViewer("mesh.obj", path =>
			Promise.resolve(
				path === "mesh.mtl" ? { status: "found", size: 3, read: () => Promise.resolve(new Uint8Array(3)) } : { status: "missing" }
			)
		)

		expect(await screen.findByText("1 referenced file not loaded")).toBeTruthy()

		for (const name of ["Fit", "Reset", "Wireframe", "Play", "View source", "Info"]) {
			expect(screen.getByRole("button", { name }), name).toBeTruthy()
		}

		screen.getByRole("button", { name: "Info" }).click()

		expect(await screen.findByText("Triangles")).toBeTruthy()
		expect(screen.getByText("wood.png")).toBeTruthy()
	})

	it("writes the model's size as the browser's region does", async () => {
		setNumberRegion("de-DE")
		scene.next = () => Promise.resolve(outcome("ready", { info: { ...INFO, size: [1.5, 1234, 3] } }))
		await renderViewer("part.stl")
		;(await screen.findByRole("button", { name: "Info" })).click()

		expect(await screen.findByText("1,5 × 1.234 × 3")).toBeTruthy()
	})

	it("serves no reference past the cap left by the model", async () => {
		const read = vi.fn(() => Promise.resolve(new Uint8Array(1)))

		scene.next = async resolve => {
			expect(await resolve("huge.png")).toBeNull()

			return outcome("ready")
		}
		await renderViewer("mesh.obj", () => Promise.resolve({ status: "found", size: 200 * 1024 * 1024, read }))

		expect(await screen.findByText("1 referenced file not loaded")).toBeTruthy()
		expect(read).not.toHaveBeenCalled()
	})

	it.each([
		["noWebgl", "This browser can't display 3D models here."],
		["malformed", "This model can't be read."],
		["failed", "This model can't be read."],
		["tooLarge", "This model is too large to preview."],
		["tooComplex", "This model is too complex to display."]
	] as const)("shows the %s card, with View source for a text format", async (status, message) => {
		scene.next = () => Promise.resolve(outcome(status))
		await renderViewer("mesh.obj")

		expect(await screen.findByText(message)).toBeTruthy()
		expect(screen.getByRole("button", { name: "View source" })).toBeTruthy()
	})

	it("counts the referenced files past the limit among those not loaded, listing none of them", async () => {
		scene.next = () => Promise.resolve(outcome("ready", { unlisted: 3 }))
		await renderViewer("mesh.obj")

		expect(await screen.findByText("3 referenced files not loaded")).toBeTruthy()

		screen.getByRole("button", { name: "Info" }).click()

		expect(await screen.findByText("and 3 more")).toBeTruthy()
	})

	it("starts over with a solid, still model after a reload", async () => {
		scene.next = () => Promise.resolve(outcome("ready", { animations: ["Walk"] }))
		await renderViewer("mesh.gltf")

		fireEvent.click(await screen.findByRole("button", { name: "Wireframe" }))
		fireEvent.click(screen.getByRole("button", { name: "Play" }))
		expect(screen.getByRole("button", { name: "Wireframe" }).getAttribute("aria-pressed")).toBe("true")
		expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy()

		fireEvent.click(screen.getByText("reload display"))

		expect((await screen.findByRole("button", { name: "Wireframe" })).getAttribute("aria-pressed")).toBe("false")
		expect(screen.getByRole("button", { name: "Play" })).toBeTruthy()
		expect(workers.size).toBe(2)
	})

	it.each([
		[[12345.6, 8200, 27500], "12,350 × 8,200 × 27,500"],
		[[1, 2.5, 0.012345], "1 × 2.5 × 0.01235"],
		// A flat model's rounding noise.
		[[10, 5, 2.4e-16], "10 × 5 × 0"],
		[[0, 0, 0], "0 × 0 × 0"]
	] as const)("writes the size %j as %s", async (size, text) => {
		scene.next = () => Promise.resolve(outcome("ready", { info: { ...INFO, size } }))
		await renderViewer("mesh.obj")

		fireEvent.click(await screen.findByRole("button", { name: "Info" }))

		expect(await screen.findByText(text)).toBeTruthy()
	})

	it("offers no source for a binary format", async () => {
		scene.next = () => Promise.resolve(outcome("noWebgl"))
		await renderViewer("scene.glb")

		expect(await screen.findByText("This browser can't display 3D models here.")).toBeTruthy()
		expect(screen.queryByRole("button", { name: "View source" })).toBeNull()
	})
})
