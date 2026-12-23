// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { act, cleanup, renderHook } from "@testing-library/react"

const app = vi.hoisted(() => ({
	state: { currentState: "active" },
	listeners: new Set<(state: string) => void>()
}))

vi.mock("react-native", () => ({
	AppState: {
		get currentState() {
			return app.state.currentState
		},
		addEventListener: (_type: string, listener: (state: string) => void) => {
			app.listeners.add(listener)

			return { remove: () => app.listeners.delete(listener) }
		}
	}
}))

import useRendererRemount, { MAX_RENDERER_REMOUNTS, RENDERER_STABLE_MS } from "@/components/textEditor/useRendererRemount"

function changeAppState(state: string): void {
	act(() => {
		app.state.currentState = state

		for (const listener of [...app.listeners]) {
			listener(state)
		}
	})
}

beforeEach(() => {
	app.state.currentState = "active"
	app.listeners.clear()
	vi.useFakeTimers()
})

afterEach(() => {
	cleanup()
	vi.useRealTimers()
})

describe("useRendererRemount", () => {
	it("remounts at once in the foreground", () => {
		const { result } = renderHook(() => useRendererRemount())

		act(() => {
			expect(result.current.remount()).toBe(true)
		})

		expect(result.current.generation).toBe(1)
	})

	it("waits for the app to be active, and remounts once", () => {
		const { result } = renderHook(() => useRendererRemount())

		app.state.currentState = "background"

		act(() => {
			expect(result.current.remount()).toBe(true)
		})
		changeAppState("inactive")

		expect(result.current.generation).toBe(0)

		changeAppState("active")
		changeAppState("inactive")
		changeAppState("active")

		expect(result.current.generation).toBe(1)
		expect(app.listeners.size).toBe(0)
	})

	it("drops a waiting remount when the editor is closed", () => {
		const { result, unmount } = renderHook(() => useRendererRemount())

		app.state.currentState = "background"
		act(() => {
			result.current.remount()
		})
		unmount()

		expect(app.listeners.size).toBe(0)
	})

	it("gives up on a renderer that keeps dying until asked to retry", () => {
		const { result } = renderHook(() => useRendererRemount())
		const remount = () => {
			let accepted = false

			act(() => {
				accepted = result.current.remount()
			})

			return accepted
		}

		for (let attempt = 0; attempt < MAX_RENDERER_REMOUNTS; attempt++) {
			expect(remount()).toBe(true)
		}

		expect(remount()).toBe(false)
		expect(result.current.generation).toBe(MAX_RENDERER_REMOUNTS)

		act(() => result.current.retry())

		expect(result.current.generation).toBe(MAX_RENDERER_REMOUNTS + 1)
		expect(remount()).toBe(true)
	})

	it("does not count renderers that lived long enough", () => {
		const { result } = renderHook(() => useRendererRemount())

		for (let attempt = 0; attempt < MAX_RENDERER_REMOUNTS * 2; attempt++) {
			vi.advanceTimersByTime(RENDERER_STABLE_MS + 1)
			act(() => {
				expect(result.current.remount()).toBe(true)
			})
		}
	})
})
