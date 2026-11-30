// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { renderHook, waitFor } from "@testing-library/react"
import { QueryClient, onlineManager, useQuery } from "@tanstack/react-query"

// Queries that answer locally (kv, a worker) never wait for the network: offline they still run.

const { videoCatalogTitle } = vi.hoisted(() => ({ videoCatalogTitle: vi.fn(() => Promise.resolve(null)) }))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { videoCatalogTitle } }))

import { PAGE_QUERY_OPTIONS } from "@/features/drive/components/compressDialog.logic"
import { useCatalogTitleQuery } from "@/features/videos/queries/catalog"
import { queryClientWrapper } from "@/tests/testQueryClient"

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
const wrapper = queryClientWrapper(client)

afterEach(() => {
	client.clear()
	onlineManager.setOnline(true)
})

describe("local queries offline", () => {
	it("the compress dialog's page queries run while offline", async () => {
		const queryFn = vi.fn(() => Promise.resolve("budget"))

		onlineManager.setOnline(false)

		const view = renderHook(() => useQuery({ queryKey: ["archive", "budget"], queryFn, ...PAGE_QUERY_OPTIONS }), { wrapper })

		await waitFor(() => {
			expect(view.result.current.data).toBe("budget")
		})
		expect(queryFn).toHaveBeenCalledTimes(1)
	})

	it("a video title's catalog read runs while offline", async () => {
		onlineManager.setOnline(false)

		const view = renderHook(() => useCatalogTitleQuery("title"), { wrapper })

		await waitFor(() => {
			expect(view.result.current.status).toBe("success")
		})
		expect(view.result.current.fetchStatus).not.toBe("paused")
		expect(videoCatalogTitle).toHaveBeenCalledTimes(1)
	})
})
