import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// The SDK keeps an account's drive search cache (a plain database of names) in the OPFS root. A sign-out purges it,
// but a purge cut short is only carried out by a tab that opens a cache again, so a boot that ends signed out removes
// what is left. A session that ended without a sign-out left its owner's row behind, and its cache stays for them.
const { session, sessionUnreadable, kvGetJson } = vi.hoisted(() => {
	class SessionUnreadableError extends Error {}

	return {
		session: { resume: () => Promise.resolve(false) },
		sessionUnreadable: SessionUnreadableError,
		kvGetJson: vi.fn((_key: string): Promise<unknown> => Promise.resolve(null))
	}
})

vi.mock("@/lib/sdk/client", () => ({
	sdkApi: { boot: () => Promise.resolve({ ok: true, threads: 2 }), setClientConfig: () => Promise.resolve() },
	threadCount: () => 2
}))
vi.mock("@/lib/storage/adapter", () => ({ storage: () => Promise.resolve({}), kvGetJson }))
vi.mock("@/lib/storage/capability", () => ({ isOpfsApiAvailable: () => true }))
vi.mock("@/lib/sdk/session", () => ({
	SessionUnreadableError: sessionUnreadable,
	persistSession: vi.fn(),
	resumeSession: () => session.resume()
}))
vi.mock("@/queries/client", () => ({ queryClient: {} }))
vi.mock("@/queries/persist", () => ({ restorePersistedQueries: () => Promise.resolve(), purgePersistedQueries: () => Promise.resolve() }))
vi.mock("@/queries/driveRoot", () => ({ warmDriveRootUuid: () => Promise.resolve() }))

import { bootSdk } from "@/lib/sdk/boot"
import { sweepSearchCaches } from "@/lib/sdk/searchCacheSweep"
import { useBootStore } from "@/stores/boot"

const A = "11111111-1111-4111-8111-111111111111"
const B = "22222222-2222-4222-8222-222222222222"
const TOKEN = "a".repeat(32)
const pool = (account: string): string => `.filen-sdk-cache-${account}`
const mark = (account: string): string => `${pool(account)}.purge-${TOKEN}`

const entries = new Set<string>()
const unremovable = new Set<string>()
const removed: string[] = []

function stubOrigin(overrides: Record<string, unknown> = {}): void {
	vi.stubGlobal("navigator", {
		locks: globalThis.navigator.locks,
		storage: {
			getDirectory: () =>
				Promise.resolve({
					keys: async function* () {
						await Promise.resolve()
						yield* [...entries]
					},
					removeEntry: async (name: string, options?: { recursive?: boolean }) => {
						const held = ((await navigator.locks.query()).held ?? []).map(lock => lock.name)

						// Under the account's owner lock, so no tab installs the pool meanwhile.
						expect(held).toContain(name.replace(".filen-sdk-cache-", "filen-sdk-cache:").replace(/\.purge-.*$/, ""))

						if (unremovable.has(name)) {
							throw new DOMException("in use", "NoModificationAllowedError")
						}

						if (!entries.has(name)) {
							throw new DOMException("gone", "NotFoundError")
						}

						expect(options).toEqual({ recursive: true })
						entries.delete(name)
						removed.push(name)
					}
				})
		},
		...overrides
	})
}

// A lock some tab holds; resolves the release once held.
function hold(name: string): Promise<() => void> {
	return new Promise(resolve => {
		void navigator.locks.request(
			name,
			() =>
				new Promise<void>(release => {
					resolve(release)
				})
		)
	})
}

beforeEach(() => {
	entries.clear()
	unremovable.clear()
	removed.length = 0
	session.resume = () => Promise.resolve(false)
	kvGetJson.mockImplementation(() => Promise.resolve(null))
	vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() })
	stubOrigin()
	useBootStore.setState({ phase: "idle" })
})

afterEach(() => {
	vi.unstubAllGlobals()
})

describe("the search caches a boot finds", () => {
	it("are removed when it ends signed out, a purge mark after its pool", async () => {
		entries.add(mark(A)).add(pool(A)).add(pool(B))

		await bootSdk()
		await vi.waitFor(() => {
			expect(entries.size).toBe(0)
		})

		expect(removed.indexOf(pool(A))).toBeLessThan(removed.indexOf(mark(A)))
	})

	it("stay when the session ended without a sign-out", async () => {
		entries.add(pool(A)).add(mark(A))
		kvGetJson.mockImplementation(key => Promise.resolve(key === "sdk.sessionOwner.v1" ? "1" : null))

		await bootSdk()
		await new Promise(resolve => setTimeout(resolve, 20))

		expect(useBootStore.getState().phase).toBe("ready")
		expect([...entries]).toEqual([pool(A), mark(A)])
	})

	it("do not hold up the first render", async () => {
		stubOrigin({ storage: { getDirectory: () => new Promise(() => undefined) } })

		await bootSdk()

		expect(useBootStore.getState().phase).toBe("ready")
	})

	it.each([
		{ name: "a session resumed", resume: () => Promise.resolve(true), phase: "ready" },
		{
			name: "the desktop session is unreadable",
			resume: () => Promise.reject(new sessionUnreadable()),
			phase: "sessionUnreadable"
		}
	])("stay when $name", async ({ resume, phase }) => {
		entries.add(pool(A)).add(mark(A))
		session.resume = resume

		await bootSdk()
		await new Promise(resolve => setTimeout(resolve, 20))

		expect(useBootStore.getState().phase).toBe(phase)
		expect([...entries]).toEqual([pool(A), mark(A)])
	})
})

describe("sweepSearchCaches", () => {
	it("leaves every name the SDK does not write", async () => {
		const others = [
			".filen-sdk-cache-",
			".filen-sdk-cache-not-a-uuid",
			pool("ABCDEF00-0000-4000-8000-000000000000"),
			`${pool(A)}-x`,
			`${pool(A)}.purge-`,
			`${pool(A)}.purge-${"A".repeat(32)}`,
			`${pool(A)}.purge-${A}`,
			`x${pool(A)}`,
			"thumbnails"
		]

		for (const name of [...others, pool(B)]) {
			entries.add(name)
		}

		await sweepSearchCaches()

		expect([...entries]).toEqual(others)
	})

	it.each([
		{ name: "holds the cache", lock: `filen-sdk-cache:${A}` },
		{ name: "may take it over", lock: `filen-sdk-cache:${A}:peer:1` }
	])("skips an account while a tab $name", async ({ lock }) => {
		entries.add(pool(A)).add(mark(A)).add(pool(B))

		const release = await hold(lock)

		await sweepSearchCaches()
		release()

		expect([...entries]).toEqual([pool(A), mark(A)])
	})

	it("keeps the marks of a pool it cannot remove and goes on with the next account", async () => {
		entries.add(pool(A)).add(mark(A)).add(pool(B))
		unremovable.add(pool(A))

		await expect(sweepSearchCaches()).resolves.toBeUndefined()

		expect([...entries]).toEqual([pool(A), mark(A)])
	})

	it.each([
		{ name: "storage", origin: { storage: undefined } },
		{ name: "locks", origin: { locks: undefined } }
	])("does nothing without navigator.$name", async ({ origin }) => {
		entries.add(pool(A))
		stubOrigin(origin)

		await expect(sweepSearchCaches()).resolves.toBeUndefined()

		expect([...entries]).toEqual([pool(A)])
	})
})
