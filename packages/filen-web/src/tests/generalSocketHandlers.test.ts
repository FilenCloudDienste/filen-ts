import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient, QueryObserver } from "@tanstack/react-query"
import type { SocketEvent, UserEvent, UserEventResult } from "@filen/sdk-rs"

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))

// performLogout wires the real worker-backed teardown collaborators — mocked at the seam so its heavy
// import graph stays out of node and a sign-out is observable.
const { performLogout } = vi.hoisted(() => ({
	performLogout: vi.fn<(options?: { forced?: boolean }) => Promise<boolean>>(() => Promise.resolve(true))
}))

vi.mock("@/features/shell/lib/performLogout", () => ({ performLogout }))

// A mounted list reads a new event by its uuid; rejected, as for a kind the SDK can't decode, it reads page one.
const { getUserEvent, getUserEvents } = vi.hoisted(() => ({
	getUserEvent: vi.fn<(uuid: string) => Promise<UserEvent>>(),
	getUserEvents: vi.fn<() => Promise<UserEventResult[]>>()
}))

// The session check's live collaborators: the worker's probe and key, and the saved session.
const { probeAuthedRead, toStringified, readPersistedSession, resumeSession } = vi.hoisted(() => ({
	probeAuthedRead: vi.fn<() => Promise<boolean>>(),
	toStringified: vi.fn<() => Promise<{ apiKey: string }>>(),
	readPersistedSession: vi.fn<() => Promise<{ apiKey: string } | null>>(),
	resumeSession: vi.fn<() => Promise<boolean>>()
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { getUserEvent, getUserEvents, probeAuthedRead, toStringified } }))
vi.mock("@/lib/sdk/session", () => ({ readPersistedSession, resumeSession }))

// Real, wrapped so the call is observable.
vi.mock("@/lib/sdk/sessionHealth", async importOriginal => {
	const actual = await importOriginal<typeof import("@/lib/sdk/sessionHealth")>()

	return { ...actual, reportSessionSuspect: vi.fn(actual.reportSessionSuspect) }
})

const { logError, logWarn } = vi.hoisted(() => ({ logError: vi.fn(), logWarn: vi.fn() }))

vi.mock("@/lib/log", () => ({ log: { warn: logWarn, error: logError, info: vi.fn(), debug: vi.fn() } }))

import { queryClient as testQueryClient } from "@/queries/client"
import { EVENTS_QUERY_KEY, fetchEvents } from "@/features/settings/queries/events"
import { handleGeneralEvent } from "@/features/shell/lib/generalSocketHandlers"
import { installSessionEndedCheck, SESSION_RECHECK_MS } from "@/features/shell/lib/sessionEnded"
import { ErrorWithDTO } from "@/lib/sdk/errors"
import { socketBridge } from "@/lib/sdk/socket"
import { reportSessionSuspect, withSessionCheckHeld } from "@/lib/sdk/sessionHealth"
import { socketAuthenticated } from "@/lib/sdk/socketSession"
import { clearSessionEndedNote, readSessionEndedNote } from "@/lib/sessionEndedNote"
import { testUuid } from "@/tests/support/uuid"

function generalEvt(inner: Extract<SocketEvent, { type: "general" }>["inner"]): Extract<SocketEvent, { type: "general" }> {
	return { type: "general", inner, generalMessageId: 0n }
}

function newEvent(): Extract<SocketEvent, { type: "general" }>["inner"] {
	return { type: "newEvent", uuid: testUuid("evt"), eventType: "fileUploaded", timestamp: 1_700_000_000_000n, info: "{}" }
}

// Loads an empty page one under a live socket, the only read a new event may splice into.
async function loadEvents(): Promise<void> {
	socketAuthenticated()
	getUserEvents.mockResolvedValueOnce([])
	testQueryClient.setQueryData(EVENTS_QUERY_KEY, await fetchEvents())
}

// Mounts the events list the way its screen does, with data fresh so mounting alone reads nothing.
function mountEvents(queryFn: (context: { signal: AbortSignal }) => Promise<never[]>): () => void {
	return new QueryObserver(testQueryClient, { queryKey: EVENTS_QUERY_KEY, queryFn, staleTime: Infinity }).subscribe(() => undefined)
}

beforeEach(() => {
	testQueryClient.clear()
	vi.clearAllMocks()
	getUserEvent.mockRejectedValue(new Error("unknown event kind"))
})

describe("general socket handlers", () => {
	// The tab that changed the password hears it too (the server sends it to the old and the new key), so it never
	// signs out by itself: the session check decides.
	it("passwordChanged asks the session check and never signs out by itself", () => {
		handleGeneralEvent(generalEvt({ type: "passwordChanged" }))

		expect(reportSessionSuspect).toHaveBeenCalledTimes(1)
		expect(performLogout).not.toHaveBeenCalled()
	})

	it("newEvent marks a loaded but unmounted events cache stale without reading", () => {
		testQueryClient.setQueryData(EVENTS_QUERY_KEY, [])

		handleGeneralEvent(generalEvt(newEvent()))

		expect(getUserEvent).not.toHaveBeenCalled()

		const query = testQueryClient.getQueryCache().find({ queryKey: EVENTS_QUERY_KEY, exact: true })

		expect(query?.state.isInvalidated).toBe(true)
		expect(query?.state.fetchStatus).toBe("idle")
	})

	it("newEvent splices into a mounted events list without reading page one", async () => {
		const queryFn = vi.fn(() => Promise.resolve([]))
		const event: UserEvent = {
			id: 9n,
			timestamp: 1_700_000_000_000n,
			uuid: testUuid("evt"),
			kind: { type: "login", ip: "", userAgent: "" }
		}

		getUserEvent.mockResolvedValueOnce(event)
		await loadEvents()
		const unsubscribe = mountEvents(queryFn)

		handleGeneralEvent(generalEvt(newEvent()))
		await vi.waitFor(() => {
			expect(testQueryClient.getQueryData(EVENTS_QUERY_KEY)).toEqual([{ type: "ok", ...event }])
		})

		expect(getUserEvent).toHaveBeenCalledExactlyOnceWith(testUuid("evt"))
		expect(queryFn).not.toHaveBeenCalled()
		unsubscribe()
	})

	it("newEvent a mounted list can't read by itself refetches page one", async () => {
		const queryFn = vi.fn(() => Promise.resolve([]))

		await loadEvents()
		const unsubscribe = mountEvents(queryFn)

		handleGeneralEvent(generalEvt(newEvent()))
		await vi.waitFor(() => {
			expect(testQueryClient.getQueryState(EVENTS_QUERY_KEY)?.fetchStatus).toBe("idle")
		})

		expect(getUserEvent).toHaveBeenCalledTimes(1)
		expect(queryFn).toHaveBeenCalledTimes(1)
		unsubscribe()
	})

	// A burst must not restart the read in flight per event: it completes, then one read follows the last event.
	it("newEvent joins a read in flight and reads once more after it, however many events arrive", async () => {
		const pending: { signal: AbortSignal; resolve: (value: never[]) => void }[] = []
		const queryFn = vi.fn(
			({ signal }: { signal: AbortSignal }) =>
				new Promise<never[]>(resolve => {
					pending.push({ signal, resolve })
				})
		)

		await loadEvents()
		const unsubscribe = mountEvents(queryFn)
		const firstRead = testQueryClient.refetchQueries({ queryKey: EVENTS_QUERY_KEY, exact: true })

		expect(queryFn).toHaveBeenCalledTimes(1)

		for (let i = 0; i < 5; i++) {
			handleGeneralEvent(generalEvt(newEvent()))
		}

		expect(queryFn).toHaveBeenCalledTimes(1)
		pending[0]?.resolve([])
		await firstRead
		await vi.waitFor(() => {
			expect(queryFn).toHaveBeenCalledTimes(2)
		})

		expect(pending[0]?.signal.aborted).toBe(false)
		pending[1]?.resolve([])
		await vi.waitFor(() => {
			expect(testQueryClient.getQueryState(EVENTS_QUERY_KEY)?.fetchStatus).toBe("idle")
		})

		expect(queryFn).toHaveBeenCalledTimes(2)
		unsubscribe()
	})

	// A newer server can send a variant this SDK build has no type for: logged, never acted on.
	it("logs a general event variant it does not know", () => {
		const unknownInner = JSON.parse('{"type":"futureKind"}') as Extract<SocketEvent, { type: "general" }>["inner"]

		handleGeneralEvent(generalEvt(unknownInner))

		expect(logError).toHaveBeenCalledExactlyOnceWith("socket", "unhandled general event", "futureKind")
		expect(performLogout).not.toHaveBeenCalled()
		expect(getUserEvent).not.toHaveBeenCalled()
	})

	it("newEvent is a no-op when the events list was never opened (no phantom refetch)", () => {
		const invalidate = vi.spyOn(testQueryClient, "invalidateQueries")

		handleGeneralEvent(generalEvt(newEvent()))

		expect(invalidate).not.toHaveBeenCalled()
		expect(getUserEvent).not.toHaveBeenCalled()
		expect(performLogout).not.toHaveBeenCalled()
	})
})

const ENDED = new ErrorWithDTO({ species: "sdk", kind: "Unauthenticated", label: "x", message: "x" })

describe("passwordChanged through the session check", () => {
	let uninstall: () => void = () => undefined

	beforeEach(() => {
		const store = new Map<string, string>()

		vi.stubGlobal("localStorage", {
			getItem: (key: string) => store.get(key) ?? null,
			setItem: (key: string, value: string) => store.set(key, value),
			removeItem: (key: string) => store.delete(key)
		})
		vi.useFakeTimers()
		uninstall = installSessionEndedCheck()
	})

	afterEach(() => {
		uninstall()
		vi.useRealTimers()
		vi.unstubAllGlobals()
	})

	it("keeps this tab signed in when the event arrives during its own change", async () => {
		let liveKey = "old-key"

		toStringified.mockImplementation(() => Promise.resolve({ apiKey: liveKey }))
		readPersistedSession.mockImplementation(() => Promise.resolve({ apiKey: liveKey }))
		probeAuthedRead.mockImplementation(() => (liveKey === "new-key" ? Promise.resolve(true) : Promise.reject(ENDED)))

		await withSessionCheckHeld(() => {
			// The server revokes the old key and sends the event before it answers with the new one.
			handleGeneralEvent(generalEvt({ type: "passwordChanged" }))
			liveKey = "new-key"

			return Promise.resolve()
		})
		await vi.runAllTimersAsync()

		expect(probeAuthedRead).toHaveBeenCalledTimes(1)
		expect(performLogout).not.toHaveBeenCalled()
		expect(readSessionEndedNote()).toBe(false)
	})

	it("adopts the key another tab saved after its change instead of signing out", async () => {
		let liveKey = "old-key"

		toStringified.mockImplementation(() => Promise.resolve({ apiKey: liveKey }))
		readPersistedSession.mockResolvedValue({ apiKey: "new-key" })
		resumeSession.mockImplementation(() => {
			liveKey = "new-key"

			return Promise.resolve(true)
		})
		probeAuthedRead.mockImplementation(() => (liveKey === "new-key" ? Promise.resolve(true) : Promise.reject(ENDED)))

		handleGeneralEvent(generalEvt({ type: "passwordChanged" }))
		await vi.runAllTimersAsync()

		expect(resumeSession).toHaveBeenCalledTimes(1)
		expect(liveKey).toBe("new-key")
		expect(performLogout).not.toHaveBeenCalled()
		expect(readSessionEndedNote()).toBe(false)
	})

	it("starts the realtime socket again on the adopted key: the old key's subscription went with its client", async () => {
		const calls: string[] = []
		const restart = vi.spyOn(socketBridge, "restart").mockImplementation(() => {
			calls.push("restart")

			return Promise.resolve()
		})
		let liveKey = "old-key"

		toStringified.mockImplementation(() => Promise.resolve({ apiKey: liveKey }))
		readPersistedSession.mockResolvedValue({ apiKey: "new-key" })
		resumeSession.mockImplementation(() => {
			liveKey = "new-key"

			return Promise.resolve(true)
		})
		probeAuthedRead.mockImplementation(() => {
			calls.push("probe")

			return liveKey === "new-key" ? Promise.resolve(true) : Promise.reject(ENDED)
		})

		handleGeneralEvent(generalEvt({ type: "passwordChanged" }))
		await vi.runAllTimersAsync()

		// The adopted session is proven first.
		expect(calls).toEqual(["probe", "probe", "restart"])
		restart.mockRestore()
	})

	it("signs out once, with the session-ended notice, when another device changed the password", async () => {
		toStringified.mockResolvedValue({ apiKey: "old-key" })
		readPersistedSession.mockResolvedValue({ apiKey: "old-key" })
		probeAuthedRead.mockRejectedValue(ENDED)

		handleGeneralEvent(generalEvt({ type: "passwordChanged" }))
		handleGeneralEvent(generalEvt({ type: "passwordChanged" }))
		await vi.advanceTimersByTimeAsync(SESSION_RECHECK_MS)
		await vi.runAllTimersAsync()
		handleGeneralEvent(generalEvt({ type: "passwordChanged" }))
		await vi.runAllTimersAsync()

		expect(resumeSession).not.toHaveBeenCalled()
		expect(performLogout).toHaveBeenCalledExactlyOnceWith({ forced: true })
		expect(readSessionEndedNote()).toBe(true)
		clearSessionEndedNote()
	})

	it("rechecks a report that arrives while a check runs, so a key revoked after its probe still signs out", async () => {
		let revoked = false
		let release: () => void = () => undefined

		toStringified.mockResolvedValue({ apiKey: "old-key" })
		readPersistedSession.mockResolvedValue({ apiKey: "old-key" })
		probeAuthedRead
			.mockImplementationOnce(
				() =>
					new Promise<boolean>(resolve => {
						release = () => {
							resolve(true)
						}
					})
			)
			.mockImplementation(() => (revoked ? Promise.reject(ENDED) : Promise.resolve(true)))

		reportSessionSuspect()
		revoked = true
		handleGeneralEvent(generalEvt({ type: "passwordChanged" }))
		release()
		await vi.runAllTimersAsync()

		expect(performLogout).toHaveBeenCalledExactlyOnceWith({ forced: true })
	})
})
