// @vitest-environment jsdom

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, render, renderHook, screen } from "@testing-library/react"
import "@/lib/i18n"
import type { GeoSummary } from "@/features/preview/workers/geo.worker"
import { useMermaidDiagram } from "@/features/preview/hooks/useMermaidDiagram"
import { MermaidScope } from "@/features/preview/lib/mermaidScope"
import { registerAllActions } from "@/lib/keymap/actions"
import { ThemeProvider, useTheme } from "@/providers/themeProvider"
import { linkedFileItem } from "@/tests/fixtures/sdk"

// The operating system changing its colour scheme while the app is open: what is painted from the theme in code, not
// from CSS variables, follows it.

const { geo } = vi.hoisted(() => ({ geo: { palettes: new Array<{ text: string }>(), load: new Array<GeoSummary>() } }))
const worker = vi.hoisted(() => ({
	status: "ready",
	generation: 1,
	owned: {
		run: (call: (remote: unknown) => unknown) =>
			call({
				load: () => Promise.resolve(geo.load[0]),
				setColors: (colors: { text: string }) => {
					geo.palettes.push(colors)

					return Promise.resolve()
				}
			})
	}
}))

vi.mock("@/lib/workers/ownedWorker", async importOriginal => ({
	...(await importOriginal<typeof import("@/lib/workers/ownedWorker")>()),
	useOwnedWorker: () => worker
}))
vi.mock("@/features/preview/workers/geo.worker.ts?worker", () => ({ default: vi.fn() }))
vi.mock("@/features/preview/hooks/usePreviewBytes", () => {
	const result = { status: "success", bytes: new Uint8Array([1]), refetch: () => undefined }

	return { usePreviewBytes: () => result }
})
vi.mock("@/features/preview/components/canvasViewerShell", () => ({ CanvasViewerShell: () => <div>plot</div> }))

const SUMMARY: GeoSummary = {
	stats: {
		points: 3,
		distance: 1000,
		gain: 0,
		loss: 0,
		duration: null,
		moving: null,
		maxSpeed: null,
		minElevation: null,
		maxElevation: null,
		bounds: { minLon: 8, minLat: 47, maxLon: 8.1, maxLat: 47.1 }
	},
	waypoints: 0,
	waypointsDrawn: 0,
	references: 0,
	tooMany: false,
	profile: { distance: new Float64Array(0), elevation: new Float64Array(0) }
}

let systemDark = false
const listeners = new Set<() => void>()

function switchSystem(dark: boolean): void {
	act(() => {
		systemDark = dark

		for (const listener of [...listeners]) {
			listener()
		}
	})
}

beforeAll(async () => {
	registerAllActions()
	await import("@/features/preview/components/geoViewer")
}, 30_000)

beforeEach(() => {
	systemDark = false
	listeners.clear()
	geo.palettes.length = 0
	geo.load[0] = SUMMARY
	localStorage.clear()
	vi.stubGlobal("matchMedia", (media: string) => ({
		get matches() {
			return systemDark
		},
		media,
		addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
		removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener)
	}))
})

describe("a system colour scheme change", () => {
	it("reaches the theme's readers once the page has its class, under the system setting", () => {
		const seen: [string, boolean][] = []
		const { result, unmount } = renderHook(
			() => {
				const context = useTheme()

				seen.push([context.resolvedTheme, document.documentElement.classList.contains("dark")])

				return context
			},
			{ wrapper: ThemeProvider }
		)

		expect(result.current.resolvedTheme).toBe("light")

		switchSystem(true)

		expect(result.current.resolvedTheme).toBe("dark")
		expect(seen.at(-1)).toEqual(["dark", true])

		switchSystem(false)

		expect(result.current.resolvedTheme).toBe("light")
		expect(seen.at(-1)).toEqual(["light", false])

		unmount()

		expect(listeners.size).toBe(0)
	})

	it("changes nothing under an explicit theme, and is known on the way back to the system's", () => {
		const { result } = renderHook(() => useTheme(), { wrapper: ThemeProvider })

		act(() => {
			result.current.setTheme("light")
		})
		switchSystem(true)

		expect(result.current.resolvedTheme).toBe("light")
		expect(document.documentElement.classList.contains("light")).toBe(true)

		act(() => {
			result.current.setTheme("system")
		})

		expect(result.current.resolvedTheme).toBe("dark")
		expect(document.documentElement.classList.contains("dark")).toBe(true)
	})

	it("sends an open track plot the other palette", async () => {
		const { GeoViewer } = await import("@/features/preview/components/geoViewer")

		render(
			<ThemeProvider>
				<GeoViewer item={linkedFileItem("ride.gpx")} />
			</ThemeProvider>
		)
		await screen.findByText("plot")

		expect(geo.palettes.at(-1)?.text).toBe("#111827")

		switchSystem(true)

		expect(geo.palettes.at(-1)?.text).toBe("#e5e7eb")
	})

	it("draws an open diagram again in the other theme", async () => {
		const scope = new MermaidScope()
		const draw = vi
			.spyOn(scope.host, "render")
			.mockImplementation((_source, theme) => Promise.resolve({ kind: "svg", url: `data:${theme}` }))
		const { result } = renderHook(() => useMermaidDiagram(scope, "graph TD; A-->B", true), { wrapper: ThemeProvider })

		await act(() => Promise.resolve())

		expect(result.current).toEqual({ status: "svg", url: "data:default" })

		switchSystem(true)
		await act(() => Promise.resolve())

		expect(result.current).toEqual({ status: "svg", url: "data:dark" })
		expect(draw).toHaveBeenCalledTimes(2)
	})
})
