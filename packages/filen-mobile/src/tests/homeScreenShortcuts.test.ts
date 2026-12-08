import { vi, describe, it, expect, beforeEach } from "vitest"

const { store } = vi.hoisted(() => ({ store: new Map<string, unknown>() }))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))
vi.mock("@/lib/secureStore", () => ({
	default: { get: vi.fn(async (key: string) => store.get(key) ?? null) },
	useSecureStore: vi.fn()
}))

import * as native from "@/tests/mocks/filenHomeScreen"
import { t } from "@/lib/i18n"
import secureStore from "@/lib/secureStore"
import { type HomeScreenTarget } from "@/features/homeScreen/homeScreenTarget"

const target: HomeScreenTarget = { kind: "note", uuid: "0f8fad5b-d9cb-469f-a165-70867728950e" }
const id = `note:${target.uuid}`
const generic = {
	note: t("home_screen_note"),
	chat: t("home_screen_chat"),
	directory: t("directory")
}

async function load() {
	vi.resetModules()

	// resetModules also reloads the aliased native mock, so the fresh instance is the one to assert on.
	const module = await import("@/modules/filen-home-screen")

	vi.mocked(module.isSupported).mockReturnValue(true)

	return {
		native: module as unknown as typeof native,
		shortcuts: (await import("@/features/homeScreen/homeScreenShortcuts")).default,
		secureStore: (await import("@/lib/secureStore")).default as typeof secureStore
	}
}

beforeEach(() => {
	store.clear()
})

describe("homeScreenShortcuts", () => {
	it("asks for support once and treats a failure as unsupported", async () => {
		const { native, shortcuts } = await load()

		native.isSupported.mockImplementation(() => {
			throw new Error("no context")
		})

		expect(shortcuts.isSupported()).toBe(false)
		expect(shortcuts.isSupported()).toBe(false)
		expect(native.isSupported).toHaveBeenCalledTimes(1)
	})

	it("pins with the item's name", async () => {
		const { native, shortcuts } = await load()

		await expect(shortcuts.pin(target, "Groceries")).resolves.toBe(true)
		expect(native.pin).toHaveBeenCalledWith(id, "Groceries")
	})

	it.each<[string, () => void]>([
		["the app lock", () => store.set("biometric", { enabled: true })],
		["the privacy screen", () => store.set("privacyScreenEnabled", true)]
	])("hides the name while %s is on, and shows it again once off", async (_, turnOn) => {
		const { native, shortcuts } = await load()

		turnOn()
		await shortcuts.pin(target, "Groceries")
		expect(native.pin).toHaveBeenLastCalledWith(id, generic.note)

		store.clear()
		await shortcuts.refreshLabel(target, "Groceries")
		expect(native.setLabel).toHaveBeenLastCalledWith(id, "Groceries")
	})

	it.each([null, "", "  "])("uses the generic label for the name %j", async name => {
		const { native, shortcuts } = await load()

		await shortcuts.pin(target, name)
		expect(native.pin).toHaveBeenCalledWith(id, generic.note)
	})

	it("never leaves a name behind a hide that was asked for while it was being written", async () => {
		const { native, shortcuts, secureStore } = await load()
		const writes: string[] = []
		let releaseRead = () => {}

		vi.mocked(secureStore.get).mockImplementationOnce(
			() =>
				new Promise(resolve => {
					releaseRead = () => resolve(null)
				})
		)
		native.setLabel.mockImplementation(async (_, label) => {
			writes.push(label)

			return true
		})
		native.setLabelsByKind.mockImplementation(async () => {
			writes.push("hidden")

			return true
		})

		const refresh = shortcuts.refreshLabel(target, "Groceries")

		await vi.waitFor(() => expect(secureStore.get).toHaveBeenCalled())

		const hide = shortcuts.hideLabels()

		releaseRead()
		await Promise.all([refresh, hide])

		expect(writes).toEqual(["Groceries", "hidden"])
	})

	it("hides every name at logout and writes none after it", async () => {
		const { native, shortcuts } = await load()

		await shortcuts.hideLabelsForLogout()
		expect(native.setLabelsByKind).toHaveBeenCalledWith(generic)

		await shortcuts.refreshLabel(target, "Groceries")
		expect(native.setLabel).toHaveBeenCalledWith(id, generic.note)
	})

	it("never rejects from a relabel, and goes on after one fails", async () => {
		const { native, shortcuts } = await load()

		native.setLabelsByKind.mockRejectedValueOnce(new Error("service down"))

		await expect(shortcuts.hideLabelsForLogout()).resolves.toBeUndefined()
		await expect(shortcuts.hideLabels()).resolves.toBeUndefined()
		expect(native.setLabelsByKind).toHaveBeenCalledTimes(2)
	})

	it("hides names even where the current launcher cannot pin: another may hold pinned shortcuts", async () => {
		const { native, shortcuts } = await load()

		native.isSupported.mockReturnValue(false)
		await shortcuts.hideLabelsForLogout()

		expect(native.setLabelsByKind).toHaveBeenCalledTimes(1)
	})
})
