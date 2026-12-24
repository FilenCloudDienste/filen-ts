// @vitest-environment happy-dom

// The shell socket at logout. It unmounts only once the logout's wipe flipped isAuthed, and a destroyed
// listener still hands JS the events already queued for it, so the "logout" event must end the session
// here: the listener goes, late events are dropped, and no listener comes back.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { createElement } from "react"
import { render, cleanup, waitFor } from "@testing-library/react"

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))

const h = vi.hoisted(() => {
	const handle = { uniffiDestroy: vi.fn() }

	return {
		handle,
		client: {
			addEventListener: vi.fn(),
			isSocketConnected: vi.fn(() => true)
		},
		appStateHandlers: [] as ((state: string) => void)[],
		handleDriveEvent: vi.fn(async () => undefined),
		auth: {
			logout: vi.fn(async () => undefined),
			probeSession: vi.fn(async (): Promise<"valid" | "ended" | "unknown"> => "valid"),
			isOwnPasswordChangeRecent: vi.fn(() => false)
		}
	}
})

vi.mock("react-native", () => ({
	AppState: {
		currentState: "active",
		addEventListener: (_type: string, handler: (state: string) => void) => {
			h.appStateHandlers.push(handler)

			return {
				remove: () => {
					h.appStateHandlers.splice(h.appStateHandlers.indexOf(handler), 1)
				}
			}
		}
	}
}))
vi.mock("@filen/sdk-rs", () => ({
	SocketEvent_Tags: {
		AuthSuccess: "AuthSuccess",
		AuthFailed: "AuthFailed",
		Reconnecting: "Reconnecting",
		Unsubscribed: "Unsubscribed",
		Drive: "Drive",
		DriveMalformed: "DriveMalformed",
		Chat: "Chat",
		Note: "Note",
		Contact: "Contact",
		General: "General",
		Lock: "Lock"
	},
	GeneralEvent_Tags: { PasswordChanged: "PasswordChanged", NewEvent: "NewEvent" },
	ChatEvent_Tags: { Typing: "Typing" },
	ListenerHandle: class {}
}))
vi.mock("@/lib/auth", () => ({
	default: h.auth,
	useSdkClients: () => ({ authedSdkClient: h.client })
}))
vi.mock("@/features/chats/store/useChats.store", () => ({ default: { getState: () => ({ setTyping: vi.fn() }) } }))
vi.mock("@/features/chats/chats", () => ({ default: { refetchChatsAndMessages: vi.fn(async () => undefined) } }))
vi.mock("@/features/chats/socketHandlers", () => ({ chatTypingTimeoutsRef: {}, handleChatEvent: vi.fn() }))
vi.mock("@/features/notes/socketHandlers", () => ({ handleNoteEvent: vi.fn() }))
vi.mock("@/features/drive/socketHandlers", () => ({ handleDriveEvent: h.handleDriveEvent, handleDriveMalformedEvent: vi.fn() }))
vi.mock("@/features/contacts/socketHandlers", () => ({ handleContactEvent: vi.fn() }))
vi.mock("@/queries/socketSession", () => ({ noteSocketDataEvent: vi.fn() }))

import Socket, { onPasswordChanged } from "@/components/shell/socket"
import events from "@/lib/events"
import useSocketStore from "@/stores/useSocket.store"
import alerts from "@/lib/alerts"
import type { SocketEvent } from "@filen/sdk-rs"

type Listener = { onEvent: (event: SocketEvent) => void }

const driveEvent = { tag: "Drive", inner: [{ inner: { tag: "FileNew", inner: [{}] } }] } as unknown as SocketEvent

async function mountRegistered(): Promise<Listener> {
	render(createElement(Socket))

	await waitFor(() => expect(h.client.addEventListener).toHaveBeenCalledOnce())

	return h.client.addEventListener.mock.calls[0]?.[0] as Listener
}

let testClock = Date.now()

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] })
	h.handle.uniffiDestroy.mockClear()
	h.client.addEventListener.mockReset().mockResolvedValue(h.handle)
	h.handleDriveEvent.mockClear()
	h.appStateHandlers.length = 0
	useSocketStore.setState({ state: "disconnected" })
	h.auth.logout.mockClear()
	h.auth.probeSession.mockReset().mockResolvedValue("valid")
	h.auth.isOwnPasswordChangeRecent.mockReset().mockReturnValue(false)
	// Each test past the "valid" reuse window of the previous one.
	testClock += 60_000
	vi.setSystemTime(testClock)
})

afterEach(() => {
	cleanup()
	vi.useRealTimers()
})

describe("the shell socket at logout", () => {
	it("destroys the listener and drops every event still queued for JS", async () => {
		const listener = await mountRegistered()

		listener.onEvent(driveEvent)

		await waitFor(() => expect(h.handleDriveEvent).toHaveBeenCalledOnce())

		events.emit("logout")

		await waitFor(() => expect(h.handle.uniffiDestroy).toHaveBeenCalledOnce())

		expect(useSocketStore.getState().state).toBe("disconnected")

		listener.onEvent(driveEvent)
		await new Promise(resolve => setTimeout(resolve, 0))

		expect(h.handleDriveEvent).toHaveBeenCalledOnce()
	})

	it("registers no listener for the ended session when the app returns to the foreground", async () => {
		await mountRegistered()

		events.emit("logout")

		await waitFor(() => expect(h.handle.uniffiDestroy).toHaveBeenCalledOnce())

		for (const handler of [...h.appStateHandlers]) {
			handler("background")
			handler("active")
		}

		await new Promise(resolve => setTimeout(resolve, 0))

		expect(h.client.addEventListener).toHaveBeenCalledOnce()
	})

	it("a registration still in flight when the logout lands is destroyed once it completes", async () => {
		let completeRegistration = () => {}

		h.client.addEventListener.mockImplementationOnce(
			() =>
				new Promise(resolve => {
					completeRegistration = () => resolve(h.handle)
				})
		)

		render(createElement(Socket))

		await waitFor(() => expect(h.client.addEventListener).toHaveBeenCalledOnce())

		events.emit("logout")
		completeRegistration()

		await waitFor(() => expect(h.handle.uniffiDestroy).toHaveBeenCalledOnce())
	})
})

describe("the shell socket's lock announcements", () => {
	it("are no data change and raise no error", async () => {
		const listener = await mountRegistered()
		const errorCalls = vi.mocked(alerts.error).mock.calls.length

		listener.onEvent({ tag: "Lock", inner: [{ inner: { tag: "Acquired", inner: [{}] } }] } as unknown as SocketEvent)
		await new Promise(resolve => setTimeout(resolve, 0))

		expect(vi.mocked(alerts.error).mock.calls.length).toBe(errorCalls)
		expect(h.handleDriveEvent).not.toHaveBeenCalled()
	})
})

describe("the shell socket's PasswordChanged event", () => {
	const passwordChanged = { tag: "General", inner: [{ inner: { tag: "PasswordChanged" } }] } as unknown as SocketEvent

	const flush = () => new Promise(resolve => setTimeout(resolve, 0))

	it("is ignored during or just after a password change in this app", async () => {
		const listener = await mountRegistered()

		h.auth.isOwnPasswordChangeRecent.mockReturnValue(true)

		listener.onEvent(passwordChanged)
		listener.onEvent(passwordChanged)
		await flush()

		expect(h.auth.probeSession).not.toHaveBeenCalled()
		expect(h.auth.logout).not.toHaveBeenCalled()
	})

	it("keeps the session when the probe succeeds", async () => {
		const listener = await mountRegistered()

		listener.onEvent(passwordChanged)
		await flush()

		expect(h.auth.probeSession).toHaveBeenCalledOnce()
		expect(h.auth.logout).not.toHaveBeenCalled()
	})

	it("signs out exactly once when the probe finds the session revoked", async () => {
		const listener = await mountRegistered()

		h.auth.probeSession.mockResolvedValue("ended")

		listener.onEvent(passwordChanged)
		listener.onEvent(passwordChanged)

		await waitFor(() => expect(h.auth.logout).toHaveBeenCalledOnce())
		await flush()

		expect(h.auth.probeSession).toHaveBeenCalledOnce()
		expect(h.auth.logout).toHaveBeenCalledOnce()
	})

	it("keeps the session when the probe cannot tell (network error, offline)", async () => {
		const listener = await mountRegistered()

		h.auth.probeSession.mockResolvedValue("unknown")

		listener.onEvent(passwordChanged)
		await flush()

		expect(h.auth.probeSession).toHaveBeenCalledOnce()
		expect(h.auth.logout).not.toHaveBeenCalled()
	})

	// The probe itself waits for a change made here and asks again after it.
	it("signs out when the probe finds the session revoked after a failed change in this app", async () => {
		h.auth.probeSession.mockImplementation(async () => {
			h.auth.isOwnPasswordChangeRecent.mockReturnValue(true)

			return "ended"
		})

		await onPasswordChanged()

		expect(h.auth.logout).toHaveBeenCalledOnce()
	})

	it("runs one probe for the two events of one change (old key + new key)", async () => {
		let settle: (outcome: "valid") => void = () => {}

		h.auth.probeSession.mockImplementation(
			() =>
				new Promise(resolve => {
					settle = resolve
				})
		)

		const first = onPasswordChanged()
		const second = onPasswordChanged()

		settle("valid")
		await Promise.all([first, second])

		// The second event can also land after the first probe settled.
		await onPasswordChanged()

		expect(h.auth.probeSession).toHaveBeenCalledOnce()
		expect(h.auth.logout).not.toHaveBeenCalled()
	})
})
