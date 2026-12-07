import { describe, expect, it } from "vitest"
import { onLogoutBroadcast } from "@/features/shell/lib/logoutBroadcast"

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
})
