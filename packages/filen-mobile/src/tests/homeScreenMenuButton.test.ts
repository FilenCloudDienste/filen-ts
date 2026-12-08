import { vi, describe, it, expect, beforeEach } from "vitest"

const m = vi.hoisted(() => ({
	supported: true,
	pin: vi.fn(async (_target: unknown, _name: string): Promise<boolean> => true),
	error: vi.fn()
}))

vi.mock("@/features/homeScreen/homeScreenShortcuts", () => ({ default: { isSupported: () => m.supported, pin: m.pin } }))
vi.mock("@/lib/alerts", () => ({ default: { error: m.error } }))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/i18n", () => ({ t: (key: string) => key }))
vi.mock("@filen/shared", async () => await import("@/tests/mocks/filenShared"))

import { homeScreenMenuButtons } from "@/features/homeScreen/homeScreenMenuButton"
import { type HomeScreenTarget } from "@/features/homeScreen/homeScreenTarget"

const target: HomeScreenTarget = { kind: "note", uuid: "0f8fad5b-d9cb-469f-a165-70867728950e" }

async function press(): Promise<void> {
	const [button] = homeScreenMenuButtons(target, "Groceries")

	if (!button?.onPress) {
		throw new Error("no button")
	}

	await button.onPress()
}

beforeEach(() => {
	vi.clearAllMocks()
	m.supported = true
	m.pin.mockResolvedValue(true)
})

describe("homeScreenMenuButtons", () => {
	it("offers nothing where the launcher cannot pin", () => {
		m.supported = false

		expect(homeScreenMenuButtons(target, "Groceries")).toEqual([])
	})

	it("pins with the item's name and leaves the result to the launcher", async () => {
		await press()

		expect(m.pin).toHaveBeenCalledWith(target, "Groceries")
		expect(m.error).not.toHaveBeenCalled()
	})

	it.each([
		["refuses", async () => false],
		["fails", async () => Promise.reject(new Error("service gone"))]
	])("says so when the launcher %s", async (_, pin) => {
		m.pin.mockImplementation(pin)
		await press()

		expect(m.error).toHaveBeenCalledWith("add_to_home_screen_failed")
	})
})
