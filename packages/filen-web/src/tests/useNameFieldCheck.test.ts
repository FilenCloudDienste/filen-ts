// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, renderHook } from "@testing-library/react"
import type { EntryNameErrorKindJS } from "@filen/sdk-rs"
import "@/lib/i18n"

const ANSWER_MS = 100

const { itemNameErrors } = vi.hoisted(() => ({
	itemNameErrors: vi.fn(
		(names: string[]) =>
			new Promise<(EntryNameErrorKindJS | null)[]>(resolve => {
				setTimeout(() => {
					resolve(names.map(name => (name.includes("/") ? "ForbiddenChar" : null)))
				}, 100)
			})
	)
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { itemNameErrors } }))
vi.mock("@/queries/client", async () => ({ queryClient: (await import("@/tests/testQueryClient")).createTestQueryClient() }))

import { queryClient } from "@/queries/client"
import { queryClientWrapper } from "@/tests/testQueryClient"
import { NAME_CHECK_DEBOUNCE_MS } from "@/features/drive/hooks/useItemNameError"
import { useNameFieldCheck } from "@/features/drive/hooks/useNameFieldCheck"

beforeEach(() => {
	vi.useFakeTimers()
})

afterEach(() => {
	cleanup()
	queryClient.clear()
	vi.useRealTimers()
})

// In small steps, so the debounce's render lands before the answer it asks for.
async function advance(ms: number): Promise<void> {
	for (let passed = 0; passed < ms; passed += 10) {
		await act(async () => {
			await vi.advanceTimersByTimeAsync(10)
		})
	}
}

describe("useNameFieldCheck", () => {
	it("shows the SDK's error only for the name it was asked about", async () => {
		const { result, rerender } = renderHook(({ name }) => useNameFieldCheck({ parentUuid: null, name }), {
			initialProps: { name: "a/b" },
			wrapper: queryClientWrapper(queryClient)
		})

		await advance(NAME_CHECK_DEBOUNCE_MS + ANSWER_MS + 50)

		expect(result.current.error).toContain("Names can't contain")
		expect(result.current.blocked("a/b")).toBe(true)

		// Emptied: nothing is asked, so nothing would ever replace a kept answer.
		rerender({ name: "" })
		await advance(NAME_CHECK_DEBOUNCE_MS + 50)

		expect(result.current.error).toBeNull()

		rerender({ name: "a/b" })
		await advance(NAME_CHECK_DEBOUNCE_MS + 50)

		expect(result.current.error).toContain("Names can't contain")

		// Corrected, its own answer still on the way.
		rerender({ name: "ab" })
		await advance(NAME_CHECK_DEBOUNCE_MS + 50)

		expect(itemNameErrors).toHaveBeenLastCalledWith(["ab"])
		expect(result.current.error).toBeNull()
		expect(result.current.blocked("ab")).toBe(false)

		await advance(ANSWER_MS)

		expect(result.current.error).toBeNull()
	})
})
