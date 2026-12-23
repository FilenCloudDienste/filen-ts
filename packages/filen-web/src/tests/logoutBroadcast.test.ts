import { describe, expect, it } from "vitest"
import { onLogoutBroadcast } from "@/features/shell/lib/logoutBroadcast"
import { signOutWritesHeld } from "@/lib/signOutPending"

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
	it("stops this page's gated writes until the reload", () => {
		onLogoutBroadcast({ wipe: () => Promise.resolve(), allowUnload: () => undefined, reload: () => undefined })

		expect(signOutWritesHeld()).toBe(true)
	})
})
