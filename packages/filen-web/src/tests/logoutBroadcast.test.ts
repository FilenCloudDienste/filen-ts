import { describe, expect, it, vi } from "vitest"
import { onLoginBroadcast, onLogoutBroadcast } from "@/features/shell/lib/logoutBroadcast"
import { showSignOutOverlay } from "@/features/shell/lib/signOutOverlay"
import { signOutWritesHeld } from "@/lib/signOutPending"

// First: the hold set below lasts for the page.
describe("onLoginBroadcast", () => {
	it.each([
		{ name: "a signed-out tab", hasClient: () => Promise.resolve(false), reloads: 1 },
		{ name: "a tab whose worker cannot answer", hasClient: () => Promise.reject(new Error("gone")), reloads: 1 },
		{ name: "a signed-in tab", hasClient: () => Promise.resolve(true), reloads: 0 }
	])("$name reloads $reloads times", async ({ hasClient, reloads }) => {
		const allowUnload = vi.fn()
		const reload = vi.fn()

		await onLoginBroadcast({ hasClient, allowUnload, reload })

		expect(reload).toHaveBeenCalledTimes(reloads)
		// Whatever still runs there (a public link's download) is nobody's ended session: the browser asks.
		expect(allowUnload).not.toHaveBeenCalled()
	})
})

describe("onLogoutBroadcast", () => {
	it("posts the service worker's wipe before it lets the page unload and reloads it", () => {
		const order: string[] = []

		onLogoutBroadcast({
			wipe: () => {
				order.push("wipe")

				return new Promise(() => undefined)
			},
			allowUnload: () => {
				order.push("allowUnload")
			},
			reload: () => {
				order.push("reload")
			}
		})

		// The reload does not wait for the wipe's answer.
		expect(order).toEqual(["wipe", "allowUnload", "reload"])
	})

	// The tab that finished a cut-short sign-out is about to sign in: a refusal would turn its session handover away.
	it.each([
		{ byBoot: true, refuse: false },
		{ byBoot: undefined, refuse: true }
	])("asks the service worker to refuse handovers only for a tab's own sign-out (byBoot: $byBoot)", ({ byBoot, refuse }) => {
		const wipe = vi.fn(() => Promise.resolve())

		onLogoutBroadcast({ byBoot, wipe, allowUnload: () => undefined, reload: () => undefined })

		expect(wipe).toHaveBeenCalledExactlyOnceWith({ refuse })
	})

	it("stops this page's gated writes until the reload", () => {
		onLogoutBroadcast({ wipe: () => Promise.resolve(), allowUnload: () => undefined, reload: () => undefined })

		expect(signOutWritesHeld()).toBe(true)
	})

	// It missed the reload of the sign-out that held it, and still runs the signed-out account.
	it("then reloads on a sign-in elsewhere, though still signed in and with a transfer or an edit to lose", async () => {
		const order: string[] = []

		expect(signOutWritesHeld()).toBe(true)
		await onLoginBroadcast({
			hasClient: () => Promise.resolve(true),
			allowUnload: () => {
				order.push("allowUnload")
			},
			reload: () => {
				order.push("reload")
			}
		})

		expect(order).toEqual(["allowUnload", "reload"])
	})

	// The overlay stays up for the page. A sign-out another tab ran in full still ends this one.
	it("leaves a tab running its own sign-out to finish it when a boot redid the wipes meanwhile", () => {
		const reload = vi.fn()
		const deps = { wipe: () => Promise.resolve(), allowUnload: () => undefined, reload }

		onLogoutBroadcast({ ...deps, byBoot: true })
		expect(reload).toHaveBeenCalledTimes(1)

		showSignOutOverlay()
		onLogoutBroadcast({ ...deps, byBoot: true })
		expect(reload).toHaveBeenCalledTimes(1)

		onLogoutBroadcast(deps)
		expect(reload).toHaveBeenCalledTimes(2)
	})
})
