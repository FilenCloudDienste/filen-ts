// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { QueryClient, QueryObserver } from "@tanstack/react-query"
import type { Dir } from "@filen/sdk-rs"
import type { BulkOutcome } from "@/lib/actions/bulk"
import type { DriveItem } from "@/features/drive/lib/item"

const { restoreItems, toastError } = vi.hoisted(() => ({
	restoreItems: vi.fn<(items: DriveItem[]) => Promise<BulkOutcome<DriveItem>>>(),
	toastError: vi.fn()
}))

vi.mock("@/features/drive/lib/actions", () => ({ restoreItems }))
vi.mock("@/features/drive/queries/drive", () => ({ driveListingQueryKey: (params: unknown) => ["drive", "listing", params] }))
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("@/queries/persist", () => ({ noDiskPersister: undefined }))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => true }))
vi.mock("sonner", () => ({
	toast: Object.assign(vi.fn(), { success: vi.fn(), error: toastError, warning: vi.fn(), dismiss: vi.fn() })
}))

import "@/lib/i18n"
import { DirectoryGoneState } from "@/features/drive/components/directoryGoneState"
import { DIRECTORY_ROUTE_QUERY_KEY } from "@/features/drive/lib/directoryRouteChecks"
import { queryClient } from "@/queries/client"
import { testUuid } from "@/tests/support/uuid"

function directory(name: string): Dir {
	return {
		uuid: testUuid(name),
		parent: testUuid("parent"),
		color: "default",
		timestamp: 1_700_000_000_000n,
		favorited: false,
		meta: { type: "decoded", data: { name } }
	}
}

function gone(trashed: Dir) {
	return (
		<DirectoryGoneState
			state={{ kind: "trashed", dir: trashed }}
			variant="drive"
			uuid={testUuid("docs")}
			onOpenTrash={vi.fn()}
			onOpenDirectory={vi.fn()}
			onLeave={vi.fn()}
		/>
	)
}

function restoreButton(): HTMLElement {
	return screen.getByRole("button", { name: /^Restore/ })
}

function isDisabled(): boolean {
	return restoreButton().hasAttribute("disabled")
}

// The restores asked for, each settled by the test.
let restores: { succeed: () => Promise<void>; fail: () => Promise<void> }[] = []

beforeEach(() => {
	restores = []
	queryClient.clear()
	restoreItems.mockReset()
	restoreItems.mockImplementation(items => {
		const { promise, resolve } = Promise.withResolvers<BulkOutcome<DriveItem>>()
		const settle = (outcome: BulkOutcome<DriveItem>) =>
			act(async () => {
				resolve(outcome)
				await promise
			})

		restores.push({
			succeed: () => settle({ succeeded: items, failed: [] }),
			fail: () => settle({ succeeded: [], failed: items.map(item => ({ item, error: new Error("refused") })) })
		})

		return promise
	})
})

afterEach(cleanup)

describe("DirectoryGoneState — Restore", () => {
	it("restores once however often it is clicked while the restore runs", () => {
		render(gone(directory("docs")))
		fireEvent.click(restoreButton())
		fireEvent.click(restoreButton())

		expect(restoreItems).toHaveBeenCalledTimes(1)
		expect(isDisabled()).toBe(true)
	})

	it("is offered again after a failure, and off again while the toast's Try again runs", async () => {
		render(gone(directory("docs")))
		fireEvent.click(restoreButton())
		await restores[0]?.fail()

		expect(isDisabled()).toBe(false)

		const options = toastError.mock.lastCall?.[1] as { action: { onClick: (event: unknown) => void } }

		act(() => {
			options.action.onClick({ preventDefault: vi.fn() })
		})

		expect(restoreItems).toHaveBeenCalledTimes(2)
		expect(isDisabled()).toBe(true)
	})

	// The verdict on screen is the old one until the route is read again, and that reading may still say trashed.
	it("stays off after a success until the route check was read again, and no longer", async () => {
		const reads: (() => void)[] = []
		const observer = new QueryObserver(queryClient, {
			queryKey: [...DIRECTORY_ROUTE_QUERY_KEY, "drive", testUuid("docs"), false],
			queryFn: () =>
				new Promise<string>(resolve => {
					reads.push(() => {
						resolve("trashed")
					})
				}),
			initialData: "trashed",
			staleTime: Infinity
		})
		const unsubscribe = observer.subscribe(() => undefined)

		render(gone(directory("docs")))
		fireEvent.click(restoreButton())
		await restores[0]?.succeed()

		expect(reads).toHaveLength(1)
		expect(isDisabled()).toBe(true)

		await act(async () => {
			reads[0]?.()
			await vi.waitFor(() => {
				expect(observer.getCurrentResult().isFetching).toBe(false)
			})
		})

		expect(isDisabled()).toBe(false)
		unsubscribe()
	})

	it("offers another directory found in the trash while the first restore still runs", () => {
		const { rerender } = render(gone(directory("docs")))

		fireEvent.click(restoreButton())
		rerender(gone(directory("above")))

		expect(isDisabled()).toBe(false)

		fireEvent.click(restoreButton())

		expect(restoreItems.mock.calls.map(([items]) => items.map(item => item.data.uuid))).toEqual([
			[testUuid("docs")],
			[testUuid("above")]
		])
	})
})
