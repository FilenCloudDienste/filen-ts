import { vi, describe, it, expect, beforeEach } from "vitest"

const { runBulk, refreshContacts } = vi.hoisted(() => ({
	runBulk: vi.fn(),
	refreshContacts: vi.fn().mockResolvedValue(undefined)
}))

vi.mock("@/lib/bulkOps", () => ({ runBulk }))
vi.mock("@/features/contacts/contacts", () => ({ default: { refreshContacts } }))

import { runBulkThenRefreshContacts } from "@/features/contacts/contactsBulk"

type RunBulkParams = { items: string[]; op: (item: string) => Promise<unknown> }

const clearSelection = vi.fn()

beforeEach(() => {
	vi.clearAllMocks()
	runBulk.mockImplementation(async ({ items, op }: RunBulkParams) => {
		await Promise.all(items.map(op))

		return true
	})
})

describe("runBulkThenRefreshContacts", () => {
	it("rereads the contacts once for the whole batch", async () => {
		const op = vi.fn().mockResolvedValue(undefined)

		await runBulkThenRefreshContacts({ items: ["a", "b", "c"], clearSelection, op })

		expect(op).toHaveBeenCalledTimes(3)
		expect(refreshContacts).toHaveBeenCalledTimes(1)
	})

	it("rereads nothing when the batch was cancelled", async () => {
		runBulk.mockResolvedValue(false)

		await runBulkThenRefreshContacts({ items: ["a"], clearSelection, op: vi.fn() })

		expect(refreshContacts).not.toHaveBeenCalled()
	})

	it("rereads again for an item that lands after the batch failed", async () => {
		let landLate: () => void = () => undefined
		let late: Promise<unknown> = Promise.resolve()

		runBulk.mockImplementation(async ({ op }: RunBulkParams) => {
			await op("failing").catch(() => undefined)

			late = op("late")

			return false
		})

		await runBulkThenRefreshContacts({
			items: ["failing", "late"],
			clearSelection,
			op: item =>
				item === "failing"
					? Promise.reject(new Error("failed"))
					: new Promise<void>(resolve => {
							landLate = resolve
						})
		})

		expect(refreshContacts).not.toHaveBeenCalled()

		landLate()
		await late

		expect(refreshContacts).toHaveBeenCalledTimes(1)
	})
})
