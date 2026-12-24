// @vitest-environment jsdom

import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { preview } from "@/locales/en/preview"

// The custom lists dialog over one stored row that every tab shares: each tab is its own copy of the modules.

const { rows, kv, warn } = vi.hoisted(() => {
	const rows = new Map<string, unknown>()

	return {
		rows,
		kv: {
			kvGetJson: vi.fn((key: string) => Promise.resolve(rows.get(key) ?? null)),
			kvSetJson: vi.fn((key: string, value: unknown) => {
				rows.set(key, value)

				return Promise.resolve()
			})
		},
		warn: vi.fn()
	}
})

vi.mock("@/lib/storage/adapter", () => kv)
vi.mock("@/lib/log", () => ({ log: { warn } }))

const KEY = "spreadsheet.customLists.v1"

async function openTab() {
	vi.resetModules()

	const { fireEvent, render, screen, act } = await import("@testing-library/react")
	const { useCustomLists, loadCustomLists } = await import("@/features/spreadsheet/fill/customLists")
	const { SheetCustomListsDialog } = await import("@/features/spreadsheet/fill/customListsDialog")

	await import("@/lib/i18n")
	await loadCustomLists()

	const settle = (): Promise<void> =>
		act(async () => {
			await new Promise(resolve => setTimeout(resolve, 0))
		})

	return {
		lists: () => useCustomLists.getState().lists,
		settle,
		open: () => {
			const view = render(
				<SheetCustomListsDialog
					open
					onClose={() => undefined}
				/>
			)

			onTestFinished(view.unmount)

			return {
				type: (text: string) => {
					fireEvent.change(screen.getByLabelText(preview.previewSheetCustomListsEntries), { target: { value: text } })
				},
				pick: (name: string) => {
					fireEvent.click(screen.getByRole("option", { name }))
				},
				press: (name: string) => {
					fireEvent.click(screen.getByRole("button", { name }))
				},
				options: () => screen.getAllByRole("option").map(option => option.textContent),
				save: async () => {
					fireEvent.click(screen.getByRole("button", { name: preview.previewSheetCustomListsSave }))
					await settle()
					view.unmount()
				}
			}
		}
	}
}

beforeEach(() => {
	rows.clear()
	kv.kvGetJson.mockClear()
	kv.kvSetJson.mockClear()
	warn.mockClear()
})

describe("the custom lists dialog", () => {
	it("keeps the lists another tab saved", async () => {
		const first = await openTab()
		const second = await openTab()
		const one = first.open()

		one.type("North\nSouth")
		await one.save()

		const two = second.open()

		two.type("Red\nGreen")
		await two.save()

		const both = [
			["North", "South"],
			["Red", "Green"]
		]

		expect(rows.get(KEY)).toEqual(both)
		expect(second.lists()).toEqual(both)
	})

	it("leaves a list deleted in another tab deleted", async () => {
		rows.set(KEY, [
			["North", "South"],
			["Red", "Green"]
		])

		const first = await openTab()
		const second = await openTab()
		// Its draft starts before the other tab's deletion.
		const two = second.open()

		await second.settle()
		two.type("Small\nLarge")
		rows.set(KEY, [["Red", "Green"]])
		await two.save()

		expect(rows.get(KEY)).toEqual([
			["Red", "Green"],
			["Small", "Large"]
		])

		const one = first.open()

		await first.settle()
		one.pick("Red, Green")
		one.press(preview.previewSheetCustomListsDelete)
		await one.save()

		expect(rows.get(KEY)).toEqual([["Small", "Large"]])
	})

	it("writes nothing when OK is pressed without a change", async () => {
		const tab = await openTab()

		rows.set(KEY, [["North", "South"]])
		await tab.open().save()

		expect(kv.kvSetJson).not.toHaveBeenCalled()
		expect(tab.lists()).toEqual([["North", "South"]])
	})

	it("shows the stored lists as it opens, never over a started draft", async () => {
		const tab = await openTab()

		rows.set(KEY, [["North", "South"]])

		const fresh = tab.open()

		await tab.settle()
		expect(fresh.options()).toEqual([preview.previewSheetCustomListsNew, "North, South"])
		await fresh.save()

		rows.set(KEY, [["Red", "Green"]])

		const started = tab.open()

		started.type("Small\nLarge")
		started.press(preview.previewSheetCustomListsAdd)
		await tab.settle()
		expect(started.options()).toEqual([preview.previewSheetCustomListsNew, "North, South", "Small, Large"])
		await started.save()

		expect(rows.get(KEY)).toEqual([
			["Red", "Green"],
			["Small", "Large"]
		])
	})

	it("keeps the lists for the session when the row cannot be read, and stores them once it can", async () => {
		rows.set(KEY, [["North", "South"]])
		kv.kvGetJson.mockRejectedValueOnce(new Error("db rpc timeout"))

		const tab = await openTab()

		expect(tab.lists()).toEqual([])
		kv.kvGetJson.mockRejectedValueOnce(new Error("db rpc timeout")).mockRejectedValueOnce(new Error("db rpc timeout"))

		const dialog = tab.open()

		dialog.type("Red\nGreen")
		await dialog.save()

		expect(kv.kvSetJson).not.toHaveBeenCalled()
		expect(warn).toHaveBeenCalledTimes(3)
		expect(tab.lists()).toEqual([["Red", "Green"]])

		const next = tab.open()

		await tab.settle()
		await next.save()

		expect(rows.get(KEY)).toEqual([
			["North", "South"],
			["Red", "Green"]
		])
		expect(tab.lists()).toEqual(rows.get(KEY))
	})
})
