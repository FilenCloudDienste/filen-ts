import type { Locator } from "playwright-core"
import { WaitTimeout, waitFor } from "../support.ts"

// Lists that re-render (a page read again, a reset when what is listed changes) can show a row twice or not at all
// for a moment, so one count() of them proves nothing. These waits read the count until it holds on consecutive reads.

export const SETTLE_INTERVAL_MS = 250
// Consecutive reads that must agree.
export const SETTLE_SAMPLES = 2

export type Countable = Pick<Locator, "count">
export type Clickable = Pick<Locator, "count" | "click">

// Done once `locator` matched exactly `want` elements on SETTLE_SAMPLES consecutive reads `intervalMs` apart; a
// WaitTimeout naming `what` and the last count after `timeoutMs`.
export async function settledCount(
	locator: Countable,
	want: number,
	what: string,
	timeoutMs: number,
	intervalMs = SETTLE_INTERVAL_MS
): Promise<void> {
	let last = -1
	let streak = 0

	try {
		await waitFor(
			what,
			timeoutMs,
			async () => {
				last = await locator.count()
				streak = last === want ? streak + 1 : 0

				return streak >= SETTLE_SAMPLES ? true : null
			},
			intervalMs
		)
	} catch (error) {
		if (error instanceof WaitTimeout) {
			throw new WaitTimeout(`${error.message} (${String(want)} wanted, ${String(last)} on the last read)`)
		}

		throw error
	}
}

// Playwright refuses an action on a locator that matches more than one element.
export function isStrictViolation(error: unknown): boolean {
	return error instanceof Error && error.message.includes("strict mode violation")
}

// The one element `locator` matches clicked, once the match settled on one. The click goes through the locator, which
// resolves again at the action, so a re-render between the count and the click never reaches a detached node; a
// duplicate that appears in between makes Playwright refuse the click, and the wait starts over until `timeoutMs`.
export async function clickSettled(locator: Clickable, what: string, timeoutMs: number, intervalMs = SETTLE_INTERVAL_MS): Promise<void> {
	const deadline = Date.now() + timeoutMs

	for (;;) {
		await settledCount(locator, 1, what, Math.max(0, deadline - Date.now()), intervalMs)

		try {
			// At least 1 ms: a timeout of 0 is none at all.
			await locator.click({ timeout: Math.max(1, deadline - Date.now()) })

			return
		} catch (error) {
			if (!isStrictViolation(error) || Date.now() >= deadline) {
				throw error
			}
		}
	}
}
