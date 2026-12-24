// @vitest-environment happy-dom

// The events screen's paging over the real query: older pages are appended to the one cached list, which every
// first-page refresh replaces, so a page or the end of the history can belong to a list that is gone.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

const mocks = vi.hoisted(() => ({
	getUserEvents: vi.fn(),
	list: null as { data: unknown[]; onEndReached: () => Promise<void>; onRefresh: () => Promise<void> } | null,
	alert: vi.fn()
}))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/alerts", () => ({ default: { error: mocks.alert } }))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@filen/shared", async () => await import("@/tests/mocks/filenShared"))
vi.mock("@filen/sdk-rs", async () => ({
	...(await import("@/tests/mocks/sdkRs")),
	UserEventResult_Tags: { Ok: "Ok", Err: "Err" }
}))
vi.mock("@/queries/client", async () => await (await import("@/tests/mocks/queryClient")).createQueryClientMock())
vi.mock("@/lib/auth", () => ({
	default: { getSdkClients: async () => ({ authedSdkClient: { getUserEvents: mocks.getUserEvents } }) }
}))
vi.mock("@/lib/signals", () => ({ toSignalOpts: () => undefined }))
vi.mock("@/lib/router", () => ({ router: { push: vi.fn() } }))
vi.mock("@/lib/time", () => ({ formatRelativeTime: () => "" }))
vi.mock("react-native", () => ({ ActivityIndicator: () => null }))
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }))
vi.mock("@/hooks/useDismissStack", () => ({ default: () => () => {} }))
vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: () => ({ color: "#000" }) }))
vi.mock("@/components/ui/view", () => ({ default: () => null }))
vi.mock("@/components/ui/safeAreaView", () => ({ ScreenBody: ({ children }: { children?: ReactNode }) => children }))
vi.mock("@/components/ui/listEmpty", () => ({ default: () => null, LoadErrorEmpty: () => null }))
vi.mock("@/components/ui/settingsHeader", () => ({ default: () => null }))
vi.mock("@/components/ui/listRow", () => ({ default: () => null }))
vi.mock("@/features/events/eventDetails", () => ({ eventKindToReadable: () => "" }))
vi.mock("@/components/ui/virtualList", () => ({
	default: (props: NonNullable<typeof mocks.list>) => {
		mocks.list = props

		return null
	}
}))

import { act, cleanup, render, waitFor } from "@testing-library/react"
import { onlineManager, QueryClientProvider } from "@tanstack/react-query"
import { createElement, type ReactNode } from "react"
import queryClient from "@/queries/client"
import { BASE_QUERY_KEY } from "@/features/events/queries/useEvents.query"
import Events from "@/features/events/screens/events"

type Result = { tag: "Ok"; inner: [{ id: bigint; timestamp: bigint }] } | { tag: "Err"; inner: [{ message: string }] }

const PAGE = 3

// The account's history, one event a second: event n happened at n * 1000.
let newest = 0

function ok(n: number): Result {
	return { tag: "Ok", inner: [{ id: BigInt(n), timestamp: BigInt(n * 1000) }] }
}

const err: Result = { tag: "Err", inner: [{ message: "undecryptable" }] }

function range(from: number, to: number): Result[] {
	return Array.from({ length: Math.max(0, from - to + 1) }, (_, i) => ok(from - i))
}

function page(before?: bigint): Result[] {
	const from = before === undefined ? newest : Math.min(newest, Number(before / 1000n) - 1)

	return range(from, Math.max(1, from - PAGE + 1))
}

function shownIds(): number[] {
	return (mocks.list?.data as Extract<Result, { tag: "Ok" }>[]).map(event => Number(event.inner[0].id))
}

function cursors(): (number | undefined)[] {
	return mocks.getUserEvents.mock.calls.map(([, timestamp]) => (timestamp === undefined ? undefined : Number((timestamp as bigint) / 1000n)))
}

async function endReached(): Promise<void> {
	await act(async () => {
		await mocks.list?.onEndReached()
	})
}

async function refetchFirstPage(): Promise<void> {
	await act(async () => {
		await queryClient.refetchQueries({ queryKey: [BASE_QUERY_KEY] })
	})
}

async function mount(): Promise<void> {
	render(createElement(QueryClientProvider, { client: queryClient }, createElement(Events)))

	await waitFor(() => {
		expect(queryClient.isFetching()).toBe(0)
		expect(shownIds()).toEqual(range(newest, newest - PAGE + 1).map(event => Number((event.inner[0] as { id: bigint }).id)))
	})
}

async function scrollToEnd(): Promise<void> {
	while (shownIds().at(-1) !== 1) {
		await endReached()
	}

	await endReached()
}

// Holds the next read open; the returned function waits for that read to start and answers it.
function deferRead(): (events: Result[]) => Promise<void> {
	let release: ((events: Result[]) => void) | null = null

	mocks.getUserEvents.mockImplementationOnce(
		() =>
			new Promise(resolve => {
				release = resolve
			})
	)

	return async events => {
		await vi.waitFor(() => expect(release).not.toBeNull())
		await act(async () => release?.(events))
	}
}

// Starts a page and holds its read open, so the caller can replace the list under it.
async function startPaging(): Promise<{ answer: (events: Result[]) => Promise<void>; done: Promise<void> | undefined }> {
	const reads = mocks.getUserEvents.mock.calls.length
	const answer = deferRead()
	const done = mocks.list?.onEndReached()

	await vi.waitFor(() => expect(mocks.getUserEvents).toHaveBeenCalledTimes(reads + 1))

	return { answer, done }
}

beforeEach(() => {
	queryClient.clear()
	onlineManager.setOnline(true)
	newest = 9
	mocks.list = null
	mocks.alert.mockReset()
	mocks.getUserEvents.mockReset()
	mocks.getUserEvents.mockImplementation(async (_filter: undefined, timestamp?: bigint) => page(timestamp))
})

afterEach(() => {
	cleanup()
})

describe("the end of the history", () => {
	it("stops paging once an older page came back empty", async () => {
		await mount()
		await scrollToEnd()

		const reads = mocks.getUserEvents.mock.calls.length

		await endReached()

		expect(shownIds()).toEqual([9, 8, 7, 6, 5, 4, 3, 2, 1])
		expect(mocks.getUserEvents).toHaveBeenCalledTimes(reads)
	})

	it("stops paging at a page with nothing new to show", async () => {
		await mount()
		mocks.getUserEvents.mockImplementation(async () => [err, ok(7)])
		await endReached()
		await endReached()

		expect(cursors()).toEqual([undefined, 7])
	})

	it("pages again after a reconnect cut the list back to the newest page", async () => {
		await mount()
		await scrollToEnd()

		await act(async () => {
			onlineManager.setOnline(false)
			onlineManager.setOnline(true)
		})
		await waitFor(() => expect(shownIds()).toEqual([9, 8, 7]))

		await endReached()

		expect(shownIds()).toEqual([9, 8, 7, 6, 5, 4])
	})

	it("asks again after a pull to refresh that changed nothing", async () => {
		newest = PAGE
		await mount()
		await endReached()
		await endReached()

		expect(cursors()).toEqual([undefined, 1])

		await act(async () => {
			await mocks.list?.onRefresh()
		})
		await endReached()

		expect(cursors()).toEqual([undefined, 1, undefined, 1])
	})
})

describe("a refresh landing while an older page is read", () => {
	it("reads the page of the refreshed list instead, leaving no hole", async () => {
		await mount()
		newest = 11

		const { answer, done } = await startPaging()

		await refetchFirstPage()
		await answer(page(7000n))
		await done

		expect(shownIds()).toEqual([11, 10, 9, 8, 7, 6])
		expect(cursors()).toEqual([undefined, 7, undefined, 9])
	})

	it("does not take a stale empty page for the end of the refreshed list", async () => {
		await mount()
		await endReached()
		await endReached()

		expect(shownIds().at(-1)).toBe(1)

		const { answer, done } = await startPaging()

		await refetchFirstPage()
		await answer([])
		await done
		await endReached()

		expect(shownIds()).toEqual([9, 8, 7, 6, 5, 4, 3, 2, 1])
	})

	it("appends nothing when the list was replaced again under the second read", async () => {
		await mount()

		const { answer: first, done } = await startPaging()

		newest = 11
		await refetchFirstPage()

		const second = deferRead()

		await first(page(7000n))
		await vi.waitFor(() => expect(cursors().at(-1)).toBe(9))
		newest = 13
		await refetchFirstPage()
		await second(page(9000n))
		await done

		expect(shownIds()).toEqual([13, 12, 11])

		await endReached()

		expect(shownIds()).toEqual([13, 12, 11, 10, 9, 8])
	})

	it("adds nothing back to a cache that was cleared", async () => {
		await mount()

		const { answer, done } = await startPaging()

		queryClient.setQueryData([BASE_QUERY_KEY], [])
		await answer(page(7000n))
		await done

		expect(queryClient.getQueryData([BASE_QUERY_KEY])).toEqual([])
	})
})

describe("the cursor", () => {
	it("is the oldest decryptable event, whatever the cached order and undecryptable entries", async () => {
		mocks.getUserEvents.mockImplementationOnce(async () => [err, ok(7), ok(9), err, ok(8), err])
		await mount()
		await endReached()

		expect(cursors()).toEqual([undefined, 7])
		expect(shownIds()).toEqual([9, 8, 7, 6, 5, 4])
	})
})
