// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { registerAllActions } from "@/lib/keymap/actions"
import { registerLiveAction } from "@/lib/keymap/liveActions"
import { clearUserCombo, setUserCombo } from "@/lib/keymap/registry"
import { isShortcutKey } from "@/lib/keymap/shortcutKey"

// Option+letter on a surface that takes typing: a shortcut only where one is bound to it and would run.

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))

registerAllActions()

const option = (code: string, key: string) => ({ code, key, altKey: true, ctrlKey: false, metaKey: false, shiftKey: false })

beforeEach(() => {
	vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)")
})

afterEach(async () => {
	vi.restoreAllMocks()
	await clearUserCombo("presentation.undo")
})

describe("a key that types a character", () => {
	it("is a shortcut while the action of its default is live", () => {
		expect(isShortcutKey(option("KeyT", "†"))).toBe(false)

		const unregister = registerLiveAction({ id: "app.focusNotifications", available: () => true, run: () => undefined })

		expect(isShortcutKey(option("KeyT", "†"))).toBe(true)
		expect(isShortcutKey(option("KeyL", "ł"))).toBe(false)
		unregister()
	})

	it("is one where the user bound it", async () => {
		await setUserCombo("presentation.undo", "alt+l")
		expect(isShortcutKey(option("KeyL", "ł"))).toBe(true)
		expect(isShortcutKey(option("KeyS", "ś"))).toBe(false)
	})
})
