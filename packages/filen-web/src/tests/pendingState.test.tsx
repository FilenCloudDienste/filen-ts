// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, screen } from "@testing-library/react"
import { QueryClient, QueryClientProvider, onlineManager, useQuery } from "@tanstack/react-query"

import "@/lib/i18n"
import { PendingState } from "@/components/pendingState"

// A pending branch with no data: a spinner while it can load, "Unavailable offline" while the query is
// paused waiting for the connection.

afterEach(() => {
	cleanup()
	onlineManager.setOnline(true)
})

describe("PendingState", () => {
	it("renders the spinner while fetching or idle", () => {
		for (const fetchStatus of ["fetching", "idle"] as const) {
			render(
				<PendingState
					fetchStatus={fetchStatus}
					size="lg"
				/>
			)

			expect(screen.getByRole("status")).toBeTruthy()
			expect(screen.queryByText("Unavailable offline")).toBeNull()

			cleanup()
		}
	})

	it("renders Unavailable offline with its description while paused", () => {
		render(
			<PendingState
				fetchStatus="paused"
				size="lg"
			/>
		)

		expect(screen.getByText("Unavailable offline")).toBeTruthy()
		expect(screen.getByText("Connect to the internet to load this.")).toBeTruthy()
		expect(screen.queryByRole("status")).toBeNull()
	})

	it("a query started offline shows Unavailable offline, then its data once back online", async () => {
		const queryFn = vi.fn(() => Promise.resolve("loaded data"))
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })

		function Probe() {
			const query = useQuery({ queryKey: ["t"], queryFn })

			return query.status === "pending" ? (
				<PendingState
					fetchStatus={query.fetchStatus}
					size="lg"
				/>
			) : (
				<span>{query.data}</span>
			)
		}

		onlineManager.setOnline(false)

		render(
			<QueryClientProvider client={client}>
				<Probe />
			</QueryClientProvider>
		)

		expect(await screen.findByText("Unavailable offline")).toBeTruthy()
		expect(queryFn).not.toHaveBeenCalled()

		act(() => {
			onlineManager.setOnline(true)
		})

		expect(await screen.findByText("loaded data")).toBeTruthy()
		expect(queryFn).toHaveBeenCalledTimes(1)
		expect(screen.queryByText("Unavailable offline")).toBeNull()

		client.clear()
	})
})
