// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { render, act, cleanup } from "@testing-library/react"

const m = vi.hoisted(() => ({
	open: vi.fn(async (_: { target: unknown; leaveToTabs: (tab?: "drive") => Promise<boolean> }) => undefined),
	client: { userId: 1n } as { userId: bigint } | null,
	dispatch: vi.fn(),
	hideLabels: vi.fn(async () => undefined),
	unlocked: true,
	unsavedEdits: false,
	toast: vi.fn(),
	onChange: () => {}
}))

vi.mock("expo-router", () => {
	const navigation = {
		getRootState: () => ({
			routes: [{ name: "__root", state: { key: "root-stack", index: 0, routes: [{ name: "tabs", state: { key: "tabs-key" } }] } }]
		}),
		dispatch: m.dispatch
	}

	return { useNavigationContainerRef: () => navigation }
})
vi.mock("expo-router/react-navigation", () => ({
	StackActions: { popToTop: () => ({ type: "POP_TO_TOP" }) },
	TabActions: { jumpTo: (name: string) => ({ type: "JUMP_TO", payload: { name } }) }
}))
vi.mock("@/lib/auth", () => ({ useStringifiedClient: () => m.client }))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/alerts", () => ({ default: { normal: m.toast, error: vi.fn() } }))
vi.mock("@/lib/i18n", () => ({ t: (key: string) => key }))
vi.mock("@/lib/secureStore", () => ({ useSecureStore: vi.fn() }))
vi.mock("@/lib/unlockedForeground", () => ({
	isUnlockedForeground: () => m.unlocked,
	onUnlockedForegroundChange: (cb: () => void) => {
		m.onChange = cb

		return () => {}
	}
}))
vi.mock("@/features/homeScreen/homeScreenOpen", () => ({ openHomeScreenTarget: m.open }))
vi.mock("@/features/homeScreen/homeScreenShortcuts", () => ({ default: { hideLabels: m.hideLabels } }))
vi.mock("@/stores/useDrivePreview.store", () => ({ default: { getState: () => ({ hasUnsavedEdits: m.unsavedEdits }) } }))

import { AppState, type AppStateStatus } from "react-native"
import * as native from "@/modules/filen-home-screen"
import events from "@/lib/events"
import HomeScreenShortcutHandler, { LEAVE_TO_TABS_TIMEOUT_MS } from "@/features/homeScreen/components/homeScreenShortcutHandler"
import { TAP_TTL_MS } from "@/features/homeScreen/homeScreenTarget"
import useAppStore from "@/stores/useApp.store"

const uuid = "0f8fad5b-d9cb-469f-a165-70867728950e"

function tap(id: string, ageMs = 0): void {
	vi.mocked(native.takeTap).mockReturnValueOnce({ target: id, ageMs })
}

function setPathname(pathname: string): void {
	act(() => useAppStore.setState({ pathname }))
}

beforeEach(() => {
	vi.clearAllMocks()
	vi.mocked(native.takeTap).mockReset().mockReturnValue(null)
	m.unlocked = true
	m.unsavedEdits = false
	m.client = { userId: 1n }
	useAppStore.setState({ pathname: "/tabs/drive" })
})

afterEach(() => {
	cleanup()
	vi.useRealTimers()
})

describe("HomeScreenShortcutHandler", () => {
	it("opens a shortcut that started the app", () => {
		tap(`note:${uuid}`)
		render(<HomeScreenShortcutHandler />)

		expect(m.open).toHaveBeenCalledWith(expect.objectContaining({ target: { kind: "note", uuid }, userId: 1n }))
	})

	it("opens one tapped while the app runs", () => {
		render(<HomeScreenShortcutHandler />)
		tap(`chat:${uuid}`)
		vi.mocked(native.onShortcutTapped).mock.calls[0]?.[0]()

		expect(m.open).toHaveBeenCalledTimes(1)
	})

	it("leaves the tap untaken until the app is unlocked", () => {
		m.unlocked = false
		render(<HomeScreenShortcutHandler />)
		expect(native.takeTap).not.toHaveBeenCalled()

		tap(`note:${uuid}`)
		m.unlocked = true
		m.onChange()
		expect(m.open).toHaveBeenCalledTimes(1)
	})

	// Signing in on /auth reloads the app, which would lose a tap taken there.
	it.each(["/", "/auth/login"])("leaves the tap untaken on %s", pathname => {
		useAppStore.setState({ pathname })
		render(<HomeScreenShortcutHandler />)
		expect(native.takeTap).not.toHaveBeenCalled()

		tap(`note:${uuid}`)
		setPathname("/tabs/photos")
		expect(m.open).toHaveBeenCalledTimes(1)
	})

	it("gives the open the time left of the tap's two minutes", () => {
		vi.useFakeTimers({ now: 1_000_000 })
		tap(`note:${uuid}`, 30_000)
		render(<HomeScreenShortcutHandler />)

		expect(m.open).toHaveBeenCalledWith(expect.objectContaining({ expiresAt: 1_000_000 + TAP_TTL_MS - 30_000 }))
	})

	// The user left at the unlock prompt: opening it now, from the normal launcher icon, would be a surprise.
	it("drops a tap older than two minutes", () => {
		tap(`note:${uuid}`, TAP_TTL_MS + 1)
		render(<HomeScreenShortcutHandler />)

		expect(native.takeTap).toHaveBeenCalledTimes(1)
		expect(m.open).not.toHaveBeenCalled()
	})

	it("ignores a target it cannot parse", () => {
		tap("note:../x")
		render(<HomeScreenShortcutHandler />)

		expect(m.open).not.toHaveBeenCalled()
	})

	describe("leaveToTabs", () => {
		function leave(tab?: "drive"): Promise<boolean> {
			tap(`note:${uuid}`)
			render(<HomeScreenShortcutHandler />)

			const call = m.open.mock.calls[0]?.[0]

			if (!call) {
				throw new Error("not opened")
			}

			return call.leaveToTabs(tab)
		}

		it("closes nothing at the tabs", async () => {
			await expect(leave()).resolves.toBe(true)
			expect(m.dispatch).not.toHaveBeenCalled()
		})

		it("pops the root stack and waits for the tabs", async () => {
			useAppStore.setState({ pathname: "/offline/x" })

			const left = leave()

			expect(m.dispatch).toHaveBeenCalledWith({ type: "POP_TO_TOP", target: "root-stack" })
			setPathname("/tabs/notes")
			await expect(left).resolves.toBe(true)
		})

		it("switches to the drive tab, after closing what is above the tabs", async () => {
			useAppStore.setState({ pathname: "/transfers" })

			const left = leave("drive")

			setPathname("/tabs/notes")
			await vi.waitFor(() =>
				expect(m.dispatch).toHaveBeenLastCalledWith({ type: "JUMP_TO", payload: { name: "drive" }, target: "tabs-key" })
			)
			setPathname("/tabs/drive/root")
			await expect(left).resolves.toBe(true)
		})

		it("drops the shortcut, without closing it, over a preview with unsaved edits", async () => {
			useAppStore.setState({ pathname: "/drivePreview" })
			m.unsavedEdits = true

			await expect(leave()).resolves.toBe(false)
			expect(m.dispatch).not.toHaveBeenCalled()
			expect(m.toast).toHaveBeenCalledWith("home_screen_unsaved_edits")
		})

		it("gives up on a screen that does not close", async () => {
			vi.useFakeTimers()
			useAppStore.setState({ pathname: "/drivePreview" })

			const left = leave()

			vi.advanceTimersByTime(LEAVE_TO_TABS_TIMEOUT_MS)
			await expect(left).resolves.toBe(false)
		})
	})

	describe("signed out", () => {
		function renderSignedOut(): (state: AppStateStatus) => void {
			const addEventListener = vi.spyOn(AppState, "addEventListener")

			m.client = null
			render(<HomeScreenShortcutHandler />)

			const onAppState = addEventListener.mock.calls.find(([type]) => type === "change")?.[1]

			addEventListener.mockRestore()

			if (!onAppState) {
				throw new Error("no AppState listener")
			}

			return onAppState
		}

		it("drops a tap waiting from before, opens nothing and hides the names", () => {
			tap(`note:${uuid}`)
			renderSignedOut()

			expect(native.takeTap).toHaveBeenCalledTimes(1)
			expect(m.open).not.toHaveBeenCalled()
			expect(m.hideLabels).toHaveBeenCalledTimes(1)
		})

		it("drops a tap made while signed out, so it is not opened after signing in", () => {
			renderSignedOut()
			tap(`chat:${uuid}`)

			for (const [listener] of vi.mocked(native.onShortcutTapped).mock.calls) {
				listener()
			}

			expect(native.takeTap).toHaveBeenCalledTimes(2)
			expect(native.takeTap()).toBeNull()
			expect(m.open).not.toHaveBeenCalled()
		})

		it("hides the names again, and drops a tap, each time the app comes to the front", () => {
			const onAppState = renderSignedOut()

			onAppState("background")
			expect(m.hideLabels).toHaveBeenCalledTimes(1)

			tap(`note:${uuid}`)
			onAppState("active")
			expect(m.hideLabels).toHaveBeenCalledTimes(2)
			expect(native.takeTap()).toBeNull()
			expect(m.open).not.toHaveBeenCalled()
		})
	})

	it.each([
		["biometric", { enabled: true }, 1],
		["biometric", { enabled: false }, 0],
		["privacyScreenEnabled", true, 1],
		["privacyScreenEnabled", false, 0],
		["language", true, 0]
	])("on %s = %j hides the labels %i time(s)", (key, value, times) => {
		render(<HomeScreenShortcutHandler />)
		events.emit("secureStoreChange", { key, value })

		expect(m.hideLabels).toHaveBeenCalledTimes(times)
	})
})
