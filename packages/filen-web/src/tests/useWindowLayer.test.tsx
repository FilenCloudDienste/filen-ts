// @vitest-environment jsdom

import { StrictMode } from "react"
import { renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { WindowLayerSurface } from "@/lib/desktop"

const layers = vi.hoisted(() => ({
	events: [] as string[],
	next: 0
}))

vi.mock("@/lib/desktop", () => ({
	pushWindowLayer: (surface: WindowLayerSurface) => {
		const id = String(layers.next++)

		layers.events.push(`push ${id} ${surface.background} ${String(surface.dark)}`)

		return {
			update: (next: WindowLayerSurface) => {
				layers.events.push(
					`update ${id} ${next.background} ${String(next.dark)}${next.headerHeight === undefined ? "" : ` ${String(next.headerHeight)}`}`
				)
			},
			remove: () => {
				layers.events.push(`remove ${id}`)
			}
		}
	}
}))

const { useWindowLayer } = await import("@/lib/useWindowLayer")

const viewing: WindowLayerSurface = { background: "--background", dark: false }
const editing: WindowLayerSurface = { background: "--canvas", dark: true }

beforeEach(() => {
	layers.events = []
	layers.next = 0
})

describe("useWindowLayer", () => {
	it("pushes nothing while the surface is null", () => {
		const { unmount } = renderHook(() => {
			useWindowLayer(null)
		})

		unmount()

		expect(layers.events).toEqual([])
	})

	it("pushes on open, updates in place on a surface change and removes on close", () => {
		const { rerender } = renderHook<undefined, { surface: WindowLayerSurface | null }>(
			({ surface }) => {
				useWindowLayer(surface)
			},
			{ initialProps: { surface: viewing } }
		)

		rerender({ surface: editing })
		rerender({ surface: null })
		rerender({ surface: viewing })

		expect(layers.events).toEqual([
			"push 0 --background false",
			"update 0 --background false",
			"update 0 --canvas true",
			"remove 0",
			"push 1 --background false",
			"update 1 --background false"
		])
	})

	it("passes a header height change through as an update", () => {
		const { rerender } = renderHook<undefined, { surface: WindowLayerSurface | null }>(
			({ surface }) => {
				useWindowLayer(surface)
			},
			{ initialProps: { surface: viewing } }
		)

		rerender({ surface: { ...viewing, headerHeight: 64 } })

		expect(layers.events).toEqual(["push 0 --background false", "update 0 --background false", "update 0 --background false 64"])
	})

	it("removes the layer on unmount", () => {
		const { unmount } = renderHook(() => {
			useWindowLayer(viewing)
		})

		unmount()

		expect(layers.events.at(-1)).toBe("remove 0")
	})

	it("leaves exactly one layer open under StrictMode", () => {
		const { unmount } = renderHook(
			() => {
				useWindowLayer(viewing)
			},
			{ wrapper: StrictMode }
		)

		const open = new Set<string>()

		for (const event of layers.events) {
			const [kind, id] = event.split(" ")

			if (kind === "push" && id !== undefined) {
				open.add(id)
			} else if (kind === "remove" && id !== undefined) {
				open.delete(id)
			}
		}

		expect(open.size).toBe(1)

		unmount()

		expect(layers.events.filter(event => event.startsWith("push")).length).toBe(
			layers.events.filter(event => event.startsWith("remove")).length
		)
	})
})
