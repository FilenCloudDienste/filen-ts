import { beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import type { SocketEvent } from "@filen/sdk-rs"

// Each domain's handler is tested against its own events elsewhere (driveSocketHandlers.test.ts et al.),
// always by calling handle*Event directly — which leaves the one line that decides WHICH event category
// each handler ever receives unexercised. A wrong category here is invisible at every other layer and
// silently disables a whole domain's realtime cache patching, so it gets its own pinning.

// The registry itself is exercised by the real module in socket.test.ts; here it is a spy so the
// registration call is observable (dispatch is module-private, so nothing else can reach it).
const { registerSocketHandler, unregister } = vi.hoisted(() => {
	const unregister = vi.fn()

	return {
		unregister,
		registerSocketHandler: vi.fn<(type: string, handler: (event: SocketEvent) => void) => () => void>(() => unregister)
	}
})

vi.mock("@/lib/sdk/socket", () => ({
	registerSocketHandler,
	// The notes/chats handlers pull this in at module scope; the registration path never calls it.
	decryptedOrSkip: vi.fn()
}))

// Every domain's handler graph reaches the shared query client — the same mock boundary the per-domain
// handler tests use.
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("@/features/shell/lib/performLogout", () => ({ performLogout: vi.fn(() => Promise.resolve(true)) }))

import {
	registerDriveSocketHandlers,
	handleDriveAuthSuccess,
	handleDriveEvent,
	handleDriveReconnecting,
	markDriveEventsMissed
} from "@/features/drive/lib/socketHandlers"
import { registerGeneralSocketHandlers, handleGeneralEvent } from "@/features/shell/lib/generalSocketHandlers"
import { registerNoteSocketHandlers, handleNoteEvent } from "@/features/notes/lib/socketHandlers"
import { registerChatSocketHandlers, handleChatEvent, handleReconnecting, handleAuthSuccess } from "@/features/chats/lib/socketHandlers"
import { registerContactSocketHandlers, handleContactEvent } from "@/features/contacts/lib/socketHandlers"
import { registerWatchStateSocketHandlers, watchState } from "@/features/videos/lib/watchState"
import { socketAuthenticated, socketDropped } from "@/lib/sdk/socketSession"
import { forgetDirectoryRootChains, registerDirectoryRootSocketHandlers } from "@/lib/directoryRoots"

// The domain that subscribes exactly one category.
const SINGLE_REGISTRATIONS = [{ category: "general", register: registerGeneralSocketHandlers, handler: handleGeneralEvent }] as const

// The domains that read what is mounted again after a socket drop (socketRecovery.ts), beside their own events.
const RECOVERING_REGISTRATIONS = [
	{ category: "note", register: registerNoteSocketHandlers, handler: handleNoteEvent },
	{ category: "contact", register: registerContactSocketHandlers, handler: handleContactEvent }
] as const

beforeEach(() => {
	vi.clearAllMocks()
})

describe("socket handler registration", () => {
	it.each(SINGLE_REGISTRATIONS)("subscribes $category events to its own handler, once", ({ category, register, handler }) => {
		register()

		expect(registerSocketHandler).toHaveBeenCalledExactlyOnceWith(category, handler)
	})

	it.each(SINGLE_REGISTRATIONS)("hands back the registry's own unregister fn for $category", ({ register }) => {
		expect(register()).toBe(unregister)
	})

	it.each(RECOVERING_REGISTRATIONS)(
		"subscribes $category events to its own handler alongside the drop's two",
		({ category, register, handler }) => {
			register()

			expect(registerSocketHandler.mock.calls).toEqual([
				[category, handler],
				["reconnecting", expect.any(Function)],
				["authSuccess", expect.any(Function)]
			])
		}
	)

	it.each(RECOVERING_REGISTRATIONS)("the $category disposer releases all three of its subscriptions", ({ register }) => {
		register()()

		expect(unregister).toHaveBeenCalledTimes(3)
	})

	// Chats subscribes its own events and the drop's: the thread cache patcher plus the two
	// connection-lifecycle handlers it needs to resync after a drop.
	it("subscribes the chat thread handler alongside its two connection-lifecycle handlers", () => {
		registerChatSocketHandlers()

		expect(registerSocketHandler.mock.calls).toEqual([
			["chat", handleChatEvent],
			["reconnecting", handleReconnecting],
			["authSuccess", handleAuthSuccess]
		])
	})

	it("the chat disposer releases all three of its subscriptions, not just the first", () => {
		registerChatSocketHandlers()()

		expect(unregister).toHaveBeenCalledTimes(3)
	})

	// Drive also marks its listings and the photos listing stale on an undecodable event or a drop, since
	// the drive events missed are what keep them fresh, and re-reads the mounted listings once it ends.
	it("subscribes the drive handler alongside its missed-event and connection-lifecycle handlers", () => {
		registerDriveSocketHandlers()

		expect(registerSocketHandler.mock.calls).toEqual([
			["drive", handleDriveEvent],
			["driveMalformed", markDriveEventsMissed],
			["reconnecting", handleDriveReconnecting],
			["authSuccess", handleDriveAuthSuccess]
		])
	})

	it("the drive disposer releases all four of its subscriptions", () => {
		registerDriveSocketHandlers()()

		expect(unregister).toHaveBeenCalledTimes(4)
	})

	it("subscribes the root directory chains to drive events and to the gaps that lose them, and releases all four", () => {
		const off = registerDirectoryRootSocketHandlers()

		expect(registerSocketHandler.mock.calls).toEqual([
			["drive", forgetDirectoryRootChains],
			["driveMalformed", expect.any(Function)],
			["reconnecting", expect.any(Function)],
			["authSuccess", expect.any(Function)]
		])

		off()

		expect(unregister).toHaveBeenCalledTimes(4)
	})

	// A socket that is refused or never connects sends no "reconnecting", so the watch state follows whether it is live.
	it("subscribes the watch state to drive events and to the socket going live or down, and releases both", () => {
		const connected = vi.spyOn(watchState, "socketConnected")
		const lost = vi.spyOn(watchState, "loseHead")
		const off = registerWatchStateSocketHandlers()

		expect(registerSocketHandler.mock.calls).toEqual([
			["drive", expect.any(Function)],
			["driveMalformed", expect.any(Function)]
		])

		socketAuthenticated()
		expect([connected.mock.calls.length, lost.mock.calls.length]).toEqual([1, 0])
		socketDropped()
		expect([connected.mock.calls.length, lost.mock.calls.length]).toEqual([1, 1])

		off()
		socketAuthenticated()
		socketDropped()

		expect(unregister).toHaveBeenCalledTimes(2)
		expect([connected.mock.calls.length, lost.mock.calls.length]).toEqual([1, 1])
	})

	// Connection-lifecycle categories are shared by design: every domain that caches socket-fed data
	// needs to know when the socket dropped.
	it("no two domains claim the same domain category", () => {
		for (const { register } of [...SINGLE_REGISTRATIONS, ...RECOVERING_REGISTRATIONS]) {
			register()
		}

		registerChatSocketHandlers()
		registerDriveSocketHandlers()

		const categories = registerSocketHandler.mock.calls
			.map(call => call[0])
			.filter(category => category !== "reconnecting" && category !== "authSuccess")

		expect(new Set(categories).size).toBe(categories.length)
	})
})
