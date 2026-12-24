import { beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import { stringifyEnvelope } from "@filen/shared/session"
import { log } from "@/lib/log"
import { persister, restorePersistedQueries, purgePersistedQueries, removeQueriesAndPersisted, PERSIST_PREFIX } from "@/queries/persist"
import { registerCheckQueryOptions } from "@/features/auth/queries/registerCheck"

// Map-backed fake of the kv worker api (mirrors src/tests/adapter.test.ts), mocked at the leader
// election, so the persister's kv bridge runs through the real `@/lib/storage/adapter` with RAW
// strings (kvGet/kvSet/kvDelete/kvEntriesPage, never kvGetJson/kvSetJson: the persister owns its own
// envelope, so the JSON-aware helpers would double-envelope every row). `writes` records every
// kvSet key so tests can assert per-query write isolation (the point of this architecture).
const { fakeStore, writes, reads, fakeApi } = vi.hoisted(() => {
	const fakeStore = new Map<string, string>()
	const writes: string[] = []
	const reads = { count: 0 }
	const fakeApi = {
		kvGet: (key: string) => {
			reads.count++
			return Promise.resolve(fakeStore.get(key) ?? null)
		},
		kvSet: (key: string, value: string) => {
			fakeStore.set(key, value)
			writes.push(key)
			return Promise.resolve()
		},
		kvDelete: (key: string) => {
			fakeStore.delete(key)
			return Promise.resolve()
		},
		kvKeys: (prefix: string) => Promise.resolve([...fakeStore.keys()].filter(k => k.startsWith(prefix))),
		kvEntries: (prefix: string) => Promise.resolve([...fakeStore.entries()].filter(([k]) => k.startsWith(prefix))),
		kvEntriesPage: (prefix: string, after: string | null, limit: number) =>
			Promise.resolve(
				[...fakeStore.entries()]
					.filter(([k]) => k.startsWith(prefix) && (after === null || k > after))
					.sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
					.slice(0, limit)
			),
		kvDeletePrefix: (prefix: string) => {
			for (const k of [...fakeStore.keys()]) {
				if (k.startsWith(prefix)) {
					fakeStore.delete(k)
				}
			}
			return Promise.resolve()
		}
	}

	return { fakeStore, writes, reads, fakeApi }
})

vi.mock("@/lib/storage/leader", () => ({
	acquireStorage: () => Promise.resolve({ role: "leader" as const, api: fakeApi })
}))

// A fresh, current-buster row as the persister itself writes it.
function persistedRow(queryKey: unknown[], data: unknown, dataUpdatedAt = Date.now()): [string, string] {
	const queryHash = JSON.stringify(queryKey)

	return [
		`${PERSIST_PREFIX}-${queryHash}`,
		stringifyEnvelope({ buster: PERSIST_PREFIX, queryHash, queryKey, state: { data, dataUpdatedAt, status: "success" } })
	]
}

// A client wired the way the real singleton is wired: the per-query persister as a default, so
// every fetch persists/restores its own row automatically through real TanStack machinery — no
// hand-rolled stand-ins for library internals anywhere in this suite; only the kv layer is faked.
function makeClient(): QueryClient {
	return new QueryClient({ defaultOptions: { queries: { retry: false, persister: persister.persisterFn } } })
}

async function seedTwoQueries(): Promise<{ quotaKey: string; notesKey: string; client: QueryClient }> {
	const client = makeClient()

	await client.query({ queryKey: ["drive", "quota"], queryFn: () => ({ usedBytes: 123456789012345678n }) })
	await client.query({ queryKey: ["notes", "list"], queryFn: () => [{ uuid: "n1", size: 42n }] })

	// persistQuery is scheduled via notifyManager (setTimeout 0) and the kv write is async — poll.
	await vi.waitFor(() => {
		expect(fakeStore.size).toBe(2)
	})

	const quotaKey = [...fakeStore.keys()].find(k => k.includes("quota"))
	const notesKey = [...fakeStore.keys()].find(k => k.includes("notes"))

	if (quotaKey === undefined || notesKey === undefined) {
		throw new Error("seed rows missing")
	}

	return { quotaKey, notesKey, client }
}

beforeEach(() => {
	fakeStore.clear()
	writes.length = 0
	reads.count = 0
	vi.restoreAllMocks()
})

describe("per-query persister (Map-backed fake kv)", () => {
	it("writes only the changed query's row (no whole-cache write amplification)", async () => {
		const { quotaKey, notesKey, client } = await seedTwoQueries()

		expect(quotaKey.startsWith(`${PERSIST_PREFIX}-`)).toBe(true) // the persister's own `${prefix}-${queryHash}` key scheme

		const notesRowBefore = fakeStore.get(notesKey)

		writes.length = 0

		// Default staleTime 0 → this query refetches the existing entry with new data.
		await client.query({ queryKey: ["drive", "quota"], queryFn: () => ({ usedBytes: 2n }) })

		await vi.waitFor(() => {
			expect(writes).toContain(quotaKey)
		})

		expect(writes).not.toContain(notesKey)
		expect(fakeStore.get(notesKey)).toBe(notesRowBefore)
	})

	it("never writes a row for the register check (its own noDiskPersister override), while other queries still persist", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ status: true, data: { ok: true } }) }))
		)

		const client = makeClient()

		try {
			await expect(client.query(registerCheckQueryOptions)).resolves.toEqual({ ok: true })
			await client.query({ queryKey: ["auth", "other"], queryFn: () => 1 })

			await vi.waitFor(() => {
				expect(writes.length).toBe(1)
			})

			expect(writes[0]).toContain("other")
			expect(writes.some(key => key.includes("registerCheck"))).toBe(false)
			expect(reads.count).toBe(1)
		} finally {
			vi.unstubAllGlobals()
		}
	})

	it("skips persisting an unserializable update (warn, no write, previous row kept) without an unhandled rejection", async () => {
		const warnSpy = vi.spyOn(log, "warn").mockImplementation(() => undefined)
		const client = makeClient()

		await client.query({ queryKey: ["boot", "config"], queryFn: () => ({ ok: true }) })

		await vi.waitFor(() => {
			expect(fakeStore.size).toBe(1)
		})

		const key = [...fakeStore.keys()][0]

		if (key === undefined) {
			throw new Error("seed row missing")
		}

		const rowBefore = fakeStore.get(key)

		writes.length = 0

		// A circular ref is the reliable JSON.stringify throw (functions/symbols are silently
		// DROPPED by JSON semantics, they don't throw). The refetch itself succeeds in memory —
		// only the persistence write must degrade.
		interface Circular {
			self?: Circular
		}
		const circular: Circular = {}
		circular.self = circular

		await client.query({ queryKey: ["boot", "config"], queryFn: () => circular })

		// The wrapped serialize turns the throw into warn + skip. Without the wrap this waitFor
		// times out (no warn ever fires) and the floating persistQuery rejection additionally
		// fails the run as an unhandled error — either way, RED.
		await vi.waitFor(() => {
			expect(warnSpy).toHaveBeenCalledWith("query.persist", expect.stringContaining("unserializable"), expect.anything())
		})

		expect(writes).toEqual([])
		expect(fakeStore.get(key)).toBe(rowBefore)
	})

	it("restore-all on boot restores multiple queries including bigint data", async () => {
		await seedTwoQueries()

		const target = new QueryClient()

		await restorePersistedQueries(target)

		expect(target.getQueryData(["drive", "quota"])).toEqual({ usedBytes: 123456789012345678n })
		expect(target.getQueryData(["notes", "list"])).toEqual([{ uuid: "n1", size: 42n }])
	})

	it("restore reads rows a page at a time, never one kvGet per row and never the whole family in one message", async () => {
		await seedTwoQueries()

		reads.count = 0

		const bulk = vi.spyOn(fakeApi, "kvEntries")
		const target = new QueryClient()

		await restorePersistedQueries(target)

		expect(reads.count).toBe(0)
		expect(bulk).not.toHaveBeenCalled()
		expect(target.getQueryData(["drive", "quota"])).toEqual({ usedBytes: 123456789012345678n })
	})

	it("a restore spanning several pages yields the same client state as one bulk read", async () => {
		const rows = Array.from({ length: 4500 }, (_, i) => persistedRow(["drive", "listing", i], { n: BigInt(i) }))

		for (const [key, value] of rows) {
			fakeStore.set(key, value)
		}

		const page = vi.spyOn(fakeApi, "kvEntriesPage")
		const paged = new QueryClient()

		await restorePersistedQueries(paged)

		expect(page.mock.calls.length).toBeGreaterThan(2)

		page.mockRejectedValue(new TypeError("unknown method kvEntriesPage"))

		const bulk = new QueryClient()

		await restorePersistedQueries(bulk)

		// Cache order follows read order (key order paged, insertion order in bulk), so compare per query.
		const state = (client: QueryClient) =>
			new Map(
				client
					.getQueryCache()
					.getAll()
					.map(query => [query.queryHash, [query.state.data, query.state.dataUpdatedAt]])
			)

		expect(state(paged).size).toBe(4500)
		expect(state(paged)).toEqual(state(bulk))
		expect(paged.getQueryData(["drive", "listing", 4499])).toEqual({ n: 4499n })
	})

	it("deletes an undecodable and an expired row across pages, restoring the rest", async () => {
		vi.spyOn(log, "warn").mockImplementation(() => undefined)

		for (let i = 0; i < 2500; i++) {
			const [key, value] = persistedRow(["drive", "listing", i], i)

			fakeStore.set(key, value)
		}

		const [expiredKey, expiredValue] = persistedRow(["drive", "listing", "expired"], 1, Date.now() - 86400 * 365 * 1000 * 11)
		const brokenKey = `${PERSIST_PREFIX}-["zz","broken"]`

		fakeStore.set(expiredKey, expiredValue)
		fakeStore.set(brokenKey, "{not valid json")

		const target = new QueryClient()

		await restorePersistedQueries(target)

		expect(fakeStore.has(expiredKey)).toBe(false)
		expect(fakeStore.has(brokenKey)).toBe(false)
		expect(target.getQueryData(["drive", "listing", "expired"])).toBeUndefined()
		expect(target.getQueryCache().getAll()).toHaveLength(2500)
	})

	it("falls back to one bulk read when the leader has no kvEntriesPage", async () => {
		await seedTwoQueries()

		vi.spyOn(fakeApi, "kvEntriesPage").mockRejectedValue(new TypeError("unknown method kvEntriesPage"))

		const bulk = vi.spyOn(fakeApi, "kvEntries")
		const target = new QueryClient()

		await restorePersistedQueries(target)

		expect(bulk).toHaveBeenCalledTimes(1)
		expect(target.getQueryData(["drive", "quota"])).toEqual({ usedBytes: 123456789012345678n })
		expect(target.getQueryData(["notes", "list"])).toEqual([{ uuid: "n1", size: 42n }])
	})

	it("removeQueriesAndPersisted drops the query from memory AND its kv row, so no later boot restores it", async () => {
		const { quotaKey, notesKey, client } = await seedTwoQueries()

		removeQueriesAndPersisted(client, ["notes", "list"])

		expect(client.getQueryData(["notes", "list"])).toBeUndefined()

		await vi.waitFor(() => {
			expect(fakeStore.has(notesKey)).toBe(false)
		})

		expect(fakeStore.has(quotaKey)).toBe(true)

		const target = new QueryClient()

		await restorePersistedQueries(target)

		expect(target.getQueryData(["notes", "list"])).toBeUndefined()
		expect(target.getQueryData(["drive", "quota"])).toEqual({ usedBytes: 123456789012345678n })
	})

	it("removeQueriesAndPersisted keeps the row gone when a refetch in flight resolves after it", async () => {
		const { notesKey, client } = await seedTwoQueries()
		let finish!: (notes: { uuid: string; size: bigint }[]) => void
		const refetch = client
			.query({
				queryKey: ["notes", "list"],
				queryFn: () =>
					new Promise<{ uuid: string; size: bigint }[]>(resolve => {
						finish = resolve
					})
			})
			.catch(() => undefined)

		removeQueriesAndPersisted(client, ["notes", "list"])

		await vi.waitFor(() => {
			expect(fakeStore.has(notesKey)).toBe(false)
		})

		writes.length = 0
		finish([{ uuid: "n1", size: 43n }])
		await refetch
		await new Promise(resolve => setTimeout(resolve, 10))

		expect(writes).not.toContain(notesKey)
		expect(fakeStore.has(notesKey)).toBe(false)
	})

	it("persists a query built again under a removed key", async () => {
		const { notesKey, client } = await seedTwoQueries()

		removeQueriesAndPersisted(client, ["notes", "list"])

		await vi.waitFor(() => {
			expect(fakeStore.has(notesKey)).toBe(false)
		})

		await client.query({ queryKey: ["notes", "list"], queryFn: () => [{ uuid: "n2", size: 1n }] })

		await vi.waitFor(() => {
			expect(fakeStore.has(notesKey)).toBe(true)
		})
	})

	it("removeQueriesAndPersisted also drops a row this client never held (persisted by another tab)", async () => {
		const { notesKey } = await seedTwoQueries()

		removeQueriesAndPersisted(new QueryClient(), ["notes", "list"])

		await vi.waitFor(() => {
			expect(fakeStore.has(notesKey)).toBe(false)
		})
	})

	it("purgePersistedQueries wipes every persisted row without restoring any of them", async () => {
		const { quotaKey, notesKey } = await seedTwoQueries()

		await purgePersistedQueries()

		expect(fakeStore.has(quotaKey)).toBe(false)
		expect(fakeStore.has(notesKey)).toBe(false)
	})

	it("purgePersistedQueries also wipes a retired version's rows, which no restore runs to drop", async () => {
		fakeStore.set('rq.v2-["drive","quota"]', "old")
		fakeStore.set("other.key", "kept")

		await purgePersistedQueries()

		expect(fakeStore.has('rq.v2-["drive","quota"]')).toBe(false)
		expect(fakeStore.get("other.key")).toBe("kept")
	})

	it("drops ONE corrupted row (warn + self-heal) while the others restore fine", async () => {
		const { notesKey } = await seedTwoQueries()
		const warnSpy = vi.spyOn(log, "warn").mockImplementation(() => undefined)

		fakeStore.set(notesKey, "{not valid json")

		const target = new QueryClient()

		await restorePersistedQueries(target)

		expect(target.getQueryData(["drive", "quota"])).toEqual({ usedBytes: 123456789012345678n })
		expect(target.getQueryData(["notes", "list"])).toBeUndefined()
		expect(fakeStore.has(notesKey)).toBe(false) // the library removes the bad row (self-heal)
		expect(warnSpy).toHaveBeenCalledWith("query.persist", expect.stringContaining("unparseable"), expect.anything())
	})

	it("drops a wrong-shape envelope via the wrapper schema (warn + self-heal), other rows unaffected", async () => {
		const { quotaKey } = await seedTwoQueries()
		const warnSpy = vi.spyOn(log, "warn").mockImplementation(() => undefined)
		const badKey = `${PERSIST_PREFIX}-["bad"]`

		fakeStore.set(badKey, stringifyEnvelope({ oops: true }))

		const target = new QueryClient()

		await restorePersistedQueries(target)

		expect(target.getQueryData(["drive", "quota"])).toEqual({ usedBytes: 123456789012345678n })
		expect(fakeStore.has(badKey)).toBe(false)
		expect(fakeStore.has(quotaKey)).toBe(true)
		expect(warnSpy).toHaveBeenCalledWith("query.persist", expect.stringContaining("invalid"), expect.anything())
	})

	it("drops a buster-mismatched row (old cache version) on restore", async () => {
		const legacyKey = `${PERSIST_PREFIX}-["legacy"]`

		fakeStore.set(
			legacyKey,
			stringifyEnvelope({
				buster: "rq.v0",
				queryHash: '["legacy"]',
				queryKey: ["legacy"],
				state: { data: { n: 1 }, dataUpdatedAt: Date.now(), status: "success" }
			})
		)

		const target = new QueryClient()

		await restorePersistedQueries(target)

		expect(target.getQueryData(["legacy"])).toBeUndefined()
		expect(fakeStore.has(legacyKey)).toBe(false)
	})

	it("deletes a retired version's rows on restore, never restoring them, and leaves other kv keys alone", async () => {
		const { quotaKey } = await seedTwoQueries()
		const retiredKey = 'rq.v1-["photos","listing","root"]'

		fakeStore.set(retiredKey, "[]")
		fakeStore.set("photos.rootUuid.v1", '"root"')

		const target = new QueryClient()

		await restorePersistedQueries(target)

		expect(fakeStore.has(retiredKey)).toBe(false)
		expect(fakeStore.has("photos.rootUuid.v1")).toBe(true)
		expect(fakeStore.has(quotaKey)).toBe(true)
		expect(target.getQueryData(["drive", "quota"])).toEqual({ usedBytes: 123456789012345678n })
	})

	it("deletes the rows of a query that no longer persists, never restoring them", async () => {
		const { notesKey } = await seedTwoQueries()
		const historyKey = ["notes", "history", { uuid: "n1" }]
		const [rowKey, row] = persistedRow(historyKey, [{ id: 1n, content: "old version" }])
		const [contentRowKey, contentRow] = persistedRow(["notes", "content", { uuid: "n1" }], "body")

		fakeStore.set(rowKey, row)
		fakeStore.set(contentRowKey, contentRow)

		const target = new QueryClient()

		await restorePersistedQueries(target)

		expect(fakeStore.has(rowKey)).toBe(false)
		expect(target.getQueryData(historyKey)).toBeUndefined()
		expect(fakeStore.has(notesKey)).toBe(true)
		expect(target.getQueryData(["notes", "list"])).toEqual([{ uuid: "n1", size: 42n }])
		expect(target.getQueryData(["notes", "content", { uuid: "n1" }])).toBe("body")
	})

	it("deletes a stored route check, and none of the drive's other rows", async () => {
		const routeKey = ["drive", "route", "drive", "a/b", false]
		const namesKey = ["drive", "names", "drive", "a"]
		const [routeRowKey, routeRow] = persistedRow(routeKey, { kind: "trashed" })

		fakeStore.set(routeRowKey, routeRow)
		fakeStore.set(...persistedRow(namesKey, "A"))

		const target = new QueryClient()

		await restorePersistedQueries(target)

		expect(fakeStore.has(routeRowKey)).toBe(false)
		expect(target.getQueryData(routeKey)).toBeUndefined()
		expect(target.getQueryData(namesKey)).toBe("A")
	})

	it("restores the rest when deleting such a row fails", async () => {
		await seedTwoQueries()

		const historyKey = ["notes", "history", { uuid: "n1" }]

		fakeStore.set(...persistedRow(historyKey, []))
		vi.spyOn(fakeApi, "kvDelete").mockRejectedValue(new Error("disk"))

		const target = new QueryClient()

		await restorePersistedQueries(target)

		expect(target.getQueryData(historyKey)).toBeUndefined()
		expect(target.getQueryData(["drive", "quota"])).toEqual({ usedBytes: 123456789012345678n })
	})
})
