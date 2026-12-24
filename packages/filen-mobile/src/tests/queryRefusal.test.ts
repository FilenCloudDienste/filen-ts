import { vi, describe, it, expect, beforeEach } from "vitest"

// What a failed query leads to, against the real react-query: a read the server refused as unauthenticated,
// and what a failure writes to the diagnostic log.

const h = vi.hoisted(() => ({
	auth: {
		logout: vi.fn(async () => undefined),
		probeSession: vi.fn(async (): Promise<"valid" | "ended" | "unknown"> => "valid")
	},
	rawRows: [] as [string, string][]
}))

vi.mock("react-native", async () => {
	const actual = await import("@/tests/mocks/reactNative")

	return { ...actual, AppState: { ...actual.AppState, currentState: "active" } }
})
vi.mock("@/constants", async () => await import("@/tests/mocks/constants"))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))
vi.mock("@/lib/sqlite", () => ({
	default: {
		openDb: async () => ({
			execute: async () => undefined,
			executeBatch: async () => undefined,
			executeRaw: async () => ({ rawRows: h.rawRows })
		}),
		kvAsync: { removeByPrefixRange: async () => undefined }
	}
}))
vi.mock("@/lib/sdkErrors", () => ({
	isNetworkClassError: () => false,
	isTlsVerificationError: (e: unknown) => e instanceof Error && e.message === "certificate",
	unwrapSdkError: (e: unknown) => (e instanceof Error && e.message === "refused" ? { kind: () => "Unauthenticated" } : null)
}))
vi.mock("@/lib/reachability", () => ({ default: { requestProbe: vi.fn() } }))
vi.mock("@/lib/auth", () => ({ default: h.auth }))
vi.mock("@filen/sdk-rs", () => ({ ErrorKind: { Unauthenticated: "Unauthenticated", Cancelled: "Cancelled" } }))
vi.mock("@/stores/useApp.store", () => ({ default: { getState: () => ({ biometricUnlocked: true }) } }))

import { QueryObserver } from "@tanstack/react-query"
import queryClient, {
	queryClientPersister,
	queryClientPersisterKv,
	queryUpdater,
	QueryPersisterKv,
	persistedQueryStorageKey,
	QUERY_CLIENT_PERSISTER_PREFIX
} from "@/queries/client"
import logger from "@/lib/logger"

const flush = () => new Promise(resolve => setTimeout(resolve, 0))
const refused = () => Promise.reject(new Error("refused"))

function observe(name: string, queryFn: () => Promise<unknown>) {
	return new QueryObserver(queryClient, { queryKey: [name], queryFn }).subscribe(() => undefined)
}

beforeEach(() => {
	vi.restoreAllMocks()
	queryClient.clear()
	queryClientPersisterKv.clear()
	h.auth.logout.mockReset().mockResolvedValue(undefined)
	h.auth.probeSession.mockReset().mockResolvedValue("valid")
	h.rawRows = []
})

describe("a query refused as unauthenticated", () => {
	it("keeps the session and reads the refused queries again, once the session turns out valid", async () => {
		const { promise: outcome, resolve: settle } = Promise.withResolvers<"valid">()
		const first = vi.fn<() => Promise<unknown>>(refused).mockImplementationOnce(refused).mockResolvedValue("first")
		const second = vi.fn<() => Promise<unknown>>(refused).mockImplementationOnce(refused).mockResolvedValue("second")

		h.auth.probeSession.mockReturnValue(outcome)

		const stopFirst = observe("first", first)
		const stopSecond = observe("second", second)

		await vi.waitFor(() => expect(h.auth.probeSession).toHaveBeenCalledTimes(2))
		await flush()

		// Not while the outcome is open: the new key may not be there yet.
		expect(first).toHaveBeenCalledOnce()
		expect(second).toHaveBeenCalledOnce()

		settle("valid")

		await vi.waitFor(() => expect(queryClient.getQueryData(["second"])).toBe("second"))
		await flush()

		expect(queryClient.getQueryData(["first"])).toBe("first")
		expect(first).toHaveBeenCalledTimes(2)
		expect(second).toHaveBeenCalledTimes(2)
		expect(h.auth.logout).not.toHaveBeenCalled()

		stopFirst()
		stopSecond()
	})

	it("does not read a query again and again that stays refused under a valid session", async () => {
		const queryFn = vi.fn(refused)
		const stop = observe("stuck", queryFn)

		await vi.waitFor(() => expect(h.auth.probeSession).toHaveBeenCalledTimes(2))
		await flush()
		await flush()

		expect(queryFn).toHaveBeenCalledTimes(2)
		expect(h.auth.probeSession).toHaveBeenCalledTimes(2)
		expect(h.auth.logout).not.toHaveBeenCalled()

		stop()
	})

	it("reads it again after a later refusal, when it had succeeded in between", async () => {
		const queryFn = vi.fn(async (): Promise<unknown> => "ok").mockImplementationOnce(refused)
		const stop = observe("later", queryFn)

		await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2))
		await flush()

		queryFn.mockImplementationOnce(refused)
		await queryClient.refetchQueries({ queryKey: ["later"] })

		await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(4))
		await vi.waitFor(() => expect(queryClient.getQueryState(["later"])?.status).toBe("success"))

		stop()
	})

	it("signs out when the session ended", async () => {
		const queryFn = vi.fn(refused)

		h.auth.probeSession.mockResolvedValue("ended")

		const stop = observe("ended", queryFn)

		await vi.waitFor(() => expect(h.auth.logout).toHaveBeenCalledOnce())
		await flush()

		expect(queryFn).toHaveBeenCalledOnce()

		stop()
	})

	it("stays signed in when nobody can tell, and checks again on the next refusal", async () => {
		const queryFn = vi.fn(refused)

		h.auth.probeSession.mockResolvedValue("unknown")

		const stop = observe("unknown", queryFn)

		await vi.waitFor(() => expect(h.auth.probeSession).toHaveBeenCalledOnce())
		await flush()

		expect(queryFn).toHaveBeenCalledOnce()
		expect(h.auth.logout).not.toHaveBeenCalled()

		h.auth.probeSession.mockResolvedValue("ended")
		await queryClient.refetchQueries({ queryKey: ["unknown"] })

		await vi.waitFor(() => expect(h.auth.logout).toHaveBeenCalledOnce())

		stop()
	})
})

describe("what a failure logs about its query", () => {
	const linkedKey = () => [
		"useDriveItemsQuery",
		{ path: { type: "linked", uuid: null, linked: { uuid: "link-uuid", key: "link-secret", rootName: "root", password: "hunter2" } } }
	]
	const urlsKey = () => ["useChatMessageLinksQuery", { urls: ["https://example.com/d/link-uuid#link-secret", "https://example.com"] }]

	function logged(): string {
		return JSON.stringify(
			[logger.error, logger.warn, logger.info].flatMap(log => vi.mocked(log).mock.calls.map(call => call[2] ?? null))
		)
	}

	beforeEach(() => {
		for (const level of ["error", "warn", "info"] as const) {
			vi.spyOn(logger, level).mockImplementation(() => undefined)
		}
	})

	it.each(["server error", "certificate"])("names a public link, not its key or password (%s)", async message => {
		const queryKey = linkedKey()

		await queryClient.fetchQuery({ queryKey, queryFn: () => Promise.reject(new Error(message)) }).catch(() => undefined)

		expect(logged()).toContain("useDriveItemsQuery")
		expect(logged()).toContain("link-uuid")
		expect(logged()).not.toMatch(/link-secret|hunter2/)
		expect(queryKey).toEqual(linkedKey())
	})

	it("counts the links of a chat message", async () => {
		await queryClient
			.fetchQuery({ queryKey: urlsKey(), queryFn: () => Promise.reject(new Error("server error")) })
			.catch(() => undefined)

		expect(logged()).toContain("useChatMessageLinksQuery")
		expect(logged()).toContain('\\"urls\\":2')
		expect(logged()).not.toContain("link-secret")
	})

	it("covers a failed write of the row", async () => {
		vi.spyOn(queryClientPersister, "persistQueryByKey").mockRejectedValue(new Error("persist failed"))

		queryUpdater.set(linkedKey(), [])

		await vi.waitFor(() => expect(logged()).toContain("link-uuid"))

		expect(logged()).not.toMatch(/link-secret|hunter2/)
	})

	it("covers a corrupt stored row, also one whose key cannot be read", async () => {
		h.rawRows = [
			[`${QUERY_CLIENT_PERSISTER_PREFIX}:${persistedQueryStorageKey(linkedKey())}`, "}{"],
			[`${QUERY_CLIENT_PERSISTER_PREFIX}:${persistedQueryStorageKey(urlsKey())}`, "}{"],
			[`${QUERY_CLIENT_PERSISTER_PREFIX}:["link-secret`, "}{"]
		]

		await new QueryPersisterKv().restore()

		expect(vi.mocked(logger.warn)).toHaveBeenCalledTimes(3)
		expect(logged()).toContain("link-uuid")
		expect(logged()).toContain("useChatMessageLinksQuery")
		expect(logged()).not.toMatch(/link-secret|hunter2/)
	})
})
