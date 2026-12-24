// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import { stringifyEnvelope } from "@filen/shared/session"
import { persister, PERSIST_FAMILY, PERSIST_PREFIX, restorePersistedQueries } from "@/queries/persist"
import { QUERY_DEFAULTS } from "@/queries/clientDefaults"
import { TrustedExternalLink } from "@/features/chats/components/thread/trustedExternalLink"
import { queryClientWrapper } from "@/tests/testQueryClient"
import "@/lib/i18n"

// The trust set through the real query persister: it is a Set, which the persisted envelope cannot hold, so it never
// goes into a query row, and a row an earlier version wrote for it (its data an empty object) never reaches the gate.

const { store, kv } = vi.hoisted(() => {
	const store = new Map<string, string>()
	const kv = { readsHang: false }

	return { store, kv }
})

vi.mock("@/lib/storage/leader", () => ({
	acquireStorage: () =>
		Promise.resolve({
			role: "leader" as const,
			api: {
				kvGet: (key: string) => (kv.readsHang ? new Promise(() => undefined) : Promise.resolve(store.get(key) ?? null)),
				kvSet: (key: string, value: string) => {
					store.set(key, value)

					return Promise.resolve()
				},
				kvDelete: (key: string) => {
					store.delete(key)

					return Promise.resolve()
				},
				kvEntriesPage: (prefix: string, after: string | null, limit: number) =>
					Promise.resolve(
						[...store.entries()]
							.filter(([key]) => key.startsWith(prefix) && (after === null || key > after))
							.sort(([x], [y]) => (x < y ? -1 : 1))
							.slice(0, limit)
					)
			}
		})
}))

function persistingClient(): QueryClient {
	return new QueryClient({ defaultOptions: { queries: { ...QUERY_DEFAULTS, gcTime: Infinity, persister: persister.persisterFn } } })
}

function clickLink(): boolean {
	const event = new MouseEvent("click", { bubbles: true, cancelable: true })

	act(() => {
		screen.getByRole("link").dispatchEvent(event)
	})

	return event.defaultPrevented
}

beforeEach(() => {
	store.clear()
	kv.readsHang = false
})

afterEach(() => {
	cleanup()
})

describe("trusted domains across a reload", () => {
	it("asks before the trust set is read, whatever row an earlier version left", async () => {
		const queryKey = ["chats", "trustedLinkDomains"]
		const queryHash = JSON.stringify(queryKey)
		const rowKey = `${PERSIST_PREFIX}-${queryHash}`

		store.set(
			rowKey,
			stringifyEnvelope({
				buster: PERSIST_PREFIX,
				queryHash,
				queryKey,
				state: { data: {}, dataUpdatedAt: Date.now(), status: "success" }
			})
		)

		const client = persistingClient()

		await restorePersistedQueries(client)

		expect(store.has(rowKey)).toBe(false)

		kv.readsHang = true
		render(<TrustedExternalLink href="https://example.com/a" />, { wrapper: queryClientWrapper(client) })

		expect(clickLink()).toBe(true)
		expect(screen.queryByRole("alertdialog")).not.toBeNull()
	})

	it("keeps the set out of the persisted queries", async () => {
		const client = persistingClient()

		store.set("chats.trustedLinkDomains.v1", '["example.com"]')
		render(<TrustedExternalLink href="https://example.com/a" />, { wrapper: queryClientWrapper(client) })

		await waitFor(() => {
			expect(client.isFetching()).toBe(0)
		})
		expect(clickLink()).toBe(false)

		// A row is written after the fetch settles: another query's shows when it would be there.
		await client.query({ queryKey: ["other"], queryFn: () => 1 })
		await waitFor(() => {
			expect([...store.keys()].filter(key => key.startsWith(PERSIST_FAMILY))).toEqual([`${PERSIST_PREFIX}-["other"]`])
		})
	})
})
