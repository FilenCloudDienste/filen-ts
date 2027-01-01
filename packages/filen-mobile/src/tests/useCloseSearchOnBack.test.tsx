// @vitest-environment happy-dom

import { act, cleanup, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const native = vi.hoisted(() => ({
	os: "android",
	focused: true,
	back: new Set<() => boolean>(),
	keyboardHidden: new Set<() => void>()
}))

vi.mock("react-native", () => ({
	Platform: {
		get OS() {
			return native.os
		}
	},
	BackHandler: {
		addEventListener: (_event: string, handler: () => boolean) => {
			native.back.add(handler)

			return { remove: () => native.back.delete(handler) }
		}
	},
	Keyboard: {
		addListener: (_event: string, handler: () => void) => {
			native.keyboardHidden.add(handler)

			return { remove: () => native.keyboardHidden.delete(handler) }
		}
	}
}))

vi.mock("expo-router", async () => {
	const { useEffect } = await import("react")

	return {
		useFocusEffect: (effect: () => (() => void) | undefined) => {
			useEffect(() => (native.focused ? effect() : undefined))
		}
	}
})

import { useCloseSearchOnBack } from "@/hooks/useCloseSearchOnBack"

// What a back press does: the newest handler that takes it wins, else the screen is left.
function pressBack(): "taken" | "leaves the screen" {
	return [...native.back].reverse().some(handler => handler()) ? "taken" : "leaves the screen"
}

function open(offered = true) {
	const view = renderHook(({ hasSearch }) => useCloseSearchOnBack(hasSearch), { initialProps: { hasSearch: offered } })
	const commands = { cancelSearch: vi.fn(), blur: vi.fn() }

	Object.assign(view.result.current.searchRef, { current: commands })
	act(() => {
		view.result.current.onOpen()
	})

	return { ...view, commands }
}

beforeEach(() => {
	native.os = "android"
	native.focused = true
	native.back.clear()
	native.keyboardHidden.clear()
})

afterEach(cleanup)

describe("useCloseSearchOnBack", () => {
	it("closes the open search instead of leaving the screen", () => {
		const { commands, result } = open()

		expect(pressBack()).toBe("taken")
		expect(commands.cancelSearch).toHaveBeenCalledTimes(1)

		act(() => {
			result.current.onClose()
		})

		expect(pressBack()).toBe("leaves the screen")
	})

	it("leaves the screen while no search was opened", () => {
		renderHook(() => useCloseSearchOnBack(true))

		expect(pressBack()).toBe("leaves the screen")
	})

	// Its native field takes a back press just to lose the focus, which shows nothing.
	it("takes the focus from the field once the keyboard is hidden", () => {
		const { commands } = open()

		for (const hidden of native.keyboardHidden) {
			hidden()
		}

		expect(commands.blur).toHaveBeenCalledTimes(1)
	})

	// A file opened from the results.
	it("leaves the press to a screen opened on top", () => {
		native.focused = false

		open()

		expect(pressBack()).toBe("leaves the screen")
		expect(native.keyboardHidden.size).toBe(0)
	})

	it("leaves the press alone once the screen offers no search", () => {
		const { rerender } = open()

		rerender({ hasSearch: false })

		expect(pressBack()).toBe("leaves the screen")
	})

	it("does nothing on iOS, which has no back button", () => {
		native.os = "ios"

		open()

		expect(pressBack()).toBe("leaves the screen")
	})
})
