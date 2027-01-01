import { vi, describe, it, expect, beforeEach } from "vitest"

const { mockToast, mockShowNotification, mockErrorToMessage, mockIsTlsVerificationError } = vi.hoisted(() => ({
	mockToast: vi.fn(),
	mockShowNotification: vi.fn(),
	mockErrorToMessage: vi.fn(),
	mockIsTlsVerificationError: vi.fn()
}))

// ---------- boundary mocks ----------

vi.mock("react-native-notifier", () => ({
	Notifier: {
		showNotification: mockShowNotification
	},
	NotifierComponents: {
		Alert: "MockAlert"
	}
}))

vi.mock("burnt", () => ({
	toast: mockToast
}))

vi.mock("react-native-safe-area-context", () => ({
	useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 })
}))

vi.mock("@/components/ui/view", () => ({
	default: () => null
}))

vi.mock("react", async () => {
	const actual = await vi.importActual<typeof import("react")>("react")
	return {
		...actual,
		memo: (c: unknown) => c
	}
})

vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))

// The message precedence itself is covered in sdkErrorHumanReadable.test.ts.
vi.mock("@/lib/sdkErrors", () => ({
	errorToMessage: mockErrorToMessage,
	isTlsVerificationError: mockIsTlsVerificationError
}))

import { AccessibilityInfo } from "react-native"
import { alerts } from "@/lib/alerts"
import connectionTrust from "@/lib/connectionTrust"

beforeEach(() => {
	mockShowNotification.mockClear()
	vi.mocked(AccessibilityInfo.announceForAccessibilityWithOptions).mockClear()
	mockErrorToMessage.mockReset()
	mockErrorToMessage.mockImplementation((message: unknown) => String(message))
	mockIsTlsVerificationError.mockReset().mockReturnValue(false)
	connectionTrust.clear()
})

// ---------------------------------------------------------------------------
// Alerts.error
// ---------------------------------------------------------------------------

describe("Alerts.error", () => {
	it("shows errorToMessage's string for the caught value, with no fallback", () => {
		mockErrorToMessage.mockReturnValue("human readable message")

		const fakeError = new Error("raw")
		alerts.error(fakeError)

		expect(mockErrorToMessage).toHaveBeenCalledWith(fakeError)
		expect(mockShowNotification).toHaveBeenCalledTimes(1)
		const callArgs = mockShowNotification.mock.calls[0]?.[0] as { description: string }
		expect(callArgs.description).toBe("human readable message")
	})

	it("marks the connection unverified for a TLS verification error, and only for one", () => {
		alerts.error(new Error("plain"))

		expect(connectionTrust.isUnverified()).toBe(false)

		mockIsTlsVerificationError.mockReturnValue(true)
		alerts.error(new Error("tls"))

		expect(connectionTrust.isUnverified()).toBe(true)
		expect(mockShowNotification).toHaveBeenCalledTimes(2)
	})

	it("calls Notifier.showNotification exactly once per error() call", () => {
		alerts.error("one")
		alerts.error("two")
		expect(mockShowNotification).toHaveBeenCalledTimes(2)
	})

	it("sets the title to the i18n 'error' key", () => {
		alerts.error("x")

		const callArgs = mockShowNotification.mock.calls[0]?.[0] as { title: string }
		expect(callArgs.title).toBe("error")
	})

	it("announces the title and the shown description once the banner is displayed", () => {
		alerts.error("human readable message")

		const callArgs = mockShowNotification.mock.calls[0]?.[0] as { onShown?: () => void }

		// The notifier drops all but the latest pending banner; one it never displays must stay silent.
		expect(AccessibilityInfo.announceForAccessibilityWithOptions).not.toHaveBeenCalled()

		callArgs.onShown?.()

		expect(AccessibilityInfo.announceForAccessibilityWithOptions).toHaveBeenCalledTimes(1)
		expect(AccessibilityInfo.announceForAccessibilityWithOptions).toHaveBeenCalledWith("error. human readable message", {
			queue: true
		})
		expect(mockErrorToMessage).toHaveBeenCalledTimes(1)
	})
})

describe("Alerts.normal and Alerts.notice", () => {
	it("ticks only what succeeded", () => {
		alerts.normal("Password changed")
		alerts.notice("Transfers stopped")

		expect(mockToast.mock.calls.map(([options]: { title: string; preset: string }[]) => [options?.title, options?.preset])).toEqual([
			["Password changed", "done"],
			["Transfers stopped", "none"]
		])
	})
})
