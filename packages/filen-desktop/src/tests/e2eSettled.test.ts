import { describe, expect, it } from "vitest"
import { clickSettled, isStrictViolation, SETTLE_SAMPLES, settledCount } from "../../scripts/ci/e2e/settled.ts"
import { WaitTimeout } from "../../scripts/ci/support.ts"

const INTERVAL_MS = 2

// A locator whose count follows `counts` read by read (the last one stays), and whose clicks run `onClick`.
function fakeLocator(counts: readonly number[], onClick: (click: number) => void = () => undefined) {
	const state = { reads: 0, clicks: 0, clicksAt: [] as number[] }

	return {
		state,
		count: () => {
			const value = counts[Math.min(state.reads, counts.length - 1)] ?? 0

			state.reads++

			return Promise.resolve(value)
		},
		click: () => {
			state.clicksAt.push(state.reads)
			onClick(state.clicks++)

			return Promise.resolve()
		}
	}
}

function strictError(): Error {
	return new Error("locator.click: Error: strict mode violation: getByRole('button') resolved to 2 elements")
}

describe("settledCount", () => {
	it("waits through a row that is gone, then shown twice, until one holds on consecutive reads", async () => {
		const locator = fakeLocator([1, 0, 2, 1, 0, 1, 1])

		await settledCount(locator, 1, "one row", 1000, INTERVAL_MS)

		expect(locator.state.reads).toBe(7)
	})

	it("needs every one of the consecutive reads", async () => {
		const locator = fakeLocator([1, 1])

		await settledCount(locator, 1, "one row", 1000, INTERVAL_MS)

		expect(SETTLE_SAMPLES).toBe(2)
		expect(locator.state.reads).toBe(SETTLE_SAMPLES)
	})

	it("waits for a row to go for good", async () => {
		const locator = fakeLocator([1, 0, 1, 0, 0])

		await settledCount(locator, 0, "the row to go", 1000, INTERVAL_MS)

		expect(locator.state.reads).toBe(5)
	})

	it("times out naming what it waited for and the last count", async () => {
		const locator = fakeLocator([2])
		const error = await settledCount(locator, 1, "exactly one Keep button for a.txt", 30, INTERVAL_MS).catch(
			(caught: unknown) => caught
		)

		expect(error).toBeInstanceOf(WaitTimeout)
		expect((error as Error).message).toMatch(/waiting for exactly one Keep button for a\.txt \(1 wanted, 2 on the last read\)$/)
	})

	it("never settles on a count that flips between every read", async () => {
		const locator = fakeLocator(Array.from({ length: 1000 }, (_, index) => index % 2))

		await expect(settledCount(locator, 1, "one row", 30, INTERVAL_MS)).rejects.toBeInstanceOf(WaitTimeout)
	})

	it("passes on an error of the count itself", async () => {
		const locator = {
			count: () => Promise.reject(new Error("Target page, context or browser has been closed"))
		}

		await expect(settledCount(locator, 1, "one row", 1000, INTERVAL_MS)).rejects.toThrow("has been closed")
	})
})

describe("clickSettled", () => {
	it("clicks only once the count settled on one", async () => {
		const locator = fakeLocator([0, 2, 1, 1])

		await clickSettled(locator, "one button", 1000, INTERVAL_MS)

		expect(locator.state.clicksAt).toEqual([4])
	})

	it("waits again when a duplicate appears between the count and the click", async () => {
		const locator = fakeLocator([1, 1, 2, 1, 1], click => {
			if (click === 0) {
				throw strictError()
			}
		})

		await clickSettled(locator, "one button", 1000, INTERVAL_MS)

		expect(locator.state.clicksAt).toEqual([2, 5])
	})

	it("passes on any other click error", async () => {
		const locator = fakeLocator([1], () => {
			throw new Error("locator.click: Timeout 30000ms exceeded")
		})

		await expect(clickSettled(locator, "one button", 1000, INTERVAL_MS)).rejects.toThrow("Timeout 30000ms exceeded")
		expect(locator.state.clicks).toBe(1)
	})

	it("fails after the timeout without clicking when two stay", async () => {
		const locator = fakeLocator([2])

		await expect(clickSettled(locator, "exactly one button", 30, INTERVAL_MS)).rejects.toThrow(/\(1 wanted, 2 on the last read\)$/)
		expect(locator.state.clicks).toBe(0)
	})
})

describe("isStrictViolation", () => {
	it("tells Playwright's strict mode refusal apart", () => {
		expect(isStrictViolation(strictError())).toBe(true)
		expect(isStrictViolation(new Error("Timeout 30000ms exceeded"))).toBe(false)
		expect(isStrictViolation("strict mode violation")).toBe(false)
	})
})
