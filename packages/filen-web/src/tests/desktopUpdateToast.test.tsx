// @vitest-environment jsdom

// The desktop app's "Update ready" toast: only main's daily reminder raises it, and it goes with the update.
import { afterEach, describe, expect, it, vi } from "vitest"
import type { DesktopApp, DesktopUpdateState } from "@filen/shared/desktop"

const { toast } = vi.hoisted(() => ({ toast: Object.assign(vi.fn(), { dismiss: vi.fn() }) }))

vi.mock("sonner", () => ({ toast }))
vi.mock("@/lib/i18n", () => ({ i18n: { t: (key: string) => key.replace(/^\w+:/, "") } }))
vi.mock("@/lib/desktop", () => ({ desktopBridge: () => undefined }))

const { followUpdateToast, UPDATE_TOAST_ID } = await import("@/features/desktop/lib/updateState")

const idle: DesktopUpdateState = {
	available: true,
	ready: null,
	checking: false,
	downloading: null,
	lastCheck: null,
	downloadFailed: false
}

function fakeApp() {
	let onState: ((state: DesktopUpdateState) => void) | null = null
	let onReminder: ((version: string) => void) | null = null
	const app = {
		onUpdateState: (callback: (state: DesktopUpdateState) => void) => {
			onState = callback

			return () => {
				onState = null
			}
		},
		onUpdateReminder: (callback: (version: string) => void) => {
			onReminder = callback

			return () => {
				onReminder = null
			}
		},
		installUpdate: vi.fn()
	}

	return {
		app: app as unknown as Pick<DesktopApp, "onUpdateState" | "onUpdateReminder" | "installUpdate">,
		installUpdate: app.installUpdate,
		state: (state: DesktopUpdateState) => onState?.(state),
		remind: (version: string) => onReminder?.(version),
		subscribed: () => onState !== null || onReminder !== null
	}
}

afterEach(() => {
	toast.mockClear()
	toast.dismiss.mockClear()
})

describe("desktop update toast", () => {
	it("toasts only on a reminder and drops the toast when the update goes away", () => {
		const main = fakeApp()
		const stop = followUpdateToast(main.app)

		main.state({ ...idle, ready: "4.0.1" })
		expect(toast).not.toHaveBeenCalled()

		main.remind("4.0.1")
		expect(toast).toHaveBeenCalledTimes(1)
		expect(toast).toHaveBeenCalledWith("updateReadyTitle", expect.objectContaining({ id: UPDATE_TOAST_ID, duration: Infinity }))

		const options = toast.mock.calls[0]?.[1] as { action: { onClick(): void } }

		options.action.onClick()
		expect(main.installUpdate).toHaveBeenCalledTimes(1)

		main.state({ ...idle, ready: null })
		expect(toast.dismiss).toHaveBeenCalledWith(UPDATE_TOAST_ID)

		stop()
		expect(main.subscribed()).toBe(false)
	})

	it("drops the toast when a newer version replaces the one it names, without toasting the new one", () => {
		const main = fakeApp()
		const stop = followUpdateToast(main.app)

		main.state({ ...idle, ready: "4.0.1" })
		main.remind("4.0.1")
		expect(toast).toHaveBeenCalledTimes(1)

		main.state({ ...idle, ready: "4.0.2" })
		expect(toast.dismiss).toHaveBeenCalledWith(UPDATE_TOAST_ID)
		expect(toast).toHaveBeenCalledTimes(1)

		stop()
	})

	it("ignores a held reminder whose version no longer waits", () => {
		const main = fakeApp()
		const stop = followUpdateToast(main.app)

		// Withdrawn before the page listened.
		main.state({ ...idle, ready: null })
		main.remind("4.0.1")
		// Replaced before the page listened.
		main.state({ ...idle, ready: "4.0.2" })
		main.remind("4.0.1")
		expect(toast).not.toHaveBeenCalled()

		stop()
	})
})
