import { vi, describe, it, expect, beforeEach } from "vitest"

type KeyChange = { type: "set"; value: unknown } | { type: "removed" }

const { keyListeners, stored, network } = vi.hoisted(() => ({
	keyListeners: new Map<string, (change: { type: "set"; value: unknown } | { type: "removed" }) => void>(),
	stored: new Map<string, unknown>(),
	network: {
		type: null as string | null,
		listener: () => {}
	}
}))

vi.mock("@/lib/cache", () => ({ default: { secureStore: stored } }))

vi.mock("@/lib/secureStore", () => ({
	default: {
		subscribeKey: (key: string, listener: (change: KeyChange) => void) => {
			keyListeners.set(key, listener)

			return () => {}
		}
	}
}))

vi.mock("@/lib/reachability", () => ({
	default: {
		getInterfaceType: () => network.type,
		subscribeInterface: (listener: () => void) => {
			network.listener = listener

			return () => {}
		}
	}
}))

import { ThumbnailPolicy, THUMBNAILS_DISABLED_SECURE_STORE_KEY, THUMBNAILS_NO_MOBILE_DATA_SECURE_STORE_KEY } from "@/lib/thumbnailPolicy"

function setNetwork(type: string | null): void {
	network.type = type
	network.listener()
}

function change(key: string, keyChange: KeyChange): void {
	keyListeners.get(key)?.(keyChange)
}

describe("ThumbnailPolicy", () => {
	beforeEach(() => {
		keyListeners.clear()
		stored.clear()
		network.type = "wifi"
	})

	it("allows everything by default, and network changes notify nobody", () => {
		const policy = new ThumbnailPolicy()
		const listener = vi.fn()

		policy.subscribe(listener)

		for (const type of ["cellular", "none", "wifi", null]) {
			setNetwork(type)

			expect(policy.getMode()).toBe("all")
		}

		expect(listener).not.toHaveBeenCalled()
	})

	it.each([
		["wifi", "all"],
		["ethernet", "all"],
		["vpn", "all"],
		["unknown", "all"],
		["cellular", "localOnly"],
		["none", "localOnly"],
		[null, "localOnly"]
	])("no mobile data: connection %s gives %s", (type, mode) => {
		stored.set(THUMBNAILS_NO_MOBILE_DATA_SECURE_STORE_KEY, true)
		network.type = type

		expect(new ThumbnailPolicy().getMode()).toBe(mode)
	})

	it("follows the connection and the setting live, notifying once per mode change", () => {
		const policy = new ThumbnailPolicy()
		const listener = vi.fn()
		const unsubscribe = policy.subscribe(listener)

		setNetwork("cellular")
		change(THUMBNAILS_NO_MOBILE_DATA_SECURE_STORE_KEY, { type: "set", value: true })

		expect(policy.getMode()).toBe("localOnly")

		setNetwork("none")

		expect(listener).toHaveBeenCalledTimes(1)

		setNetwork("wifi")

		expect(policy.getMode()).toBe("all")
		expect(listener).toHaveBeenCalledTimes(2)

		unsubscribe()
		setNetwork("cellular")

		expect(listener).toHaveBeenCalledTimes(2)
	})

	it("turned off wins over the connection, and a removed key (logout) restores the default", () => {
		const policy = new ThumbnailPolicy()

		change(THUMBNAILS_NO_MOBILE_DATA_SECURE_STORE_KEY, { type: "set", value: true })
		change(THUMBNAILS_DISABLED_SECURE_STORE_KEY, { type: "set", value: true })

		expect(policy.getMode()).toBe("none")

		change(THUMBNAILS_DISABLED_SECURE_STORE_KEY, { type: "removed" })
		setNetwork("cellular")

		expect(policy.getMode()).toBe("localOnly")

		change(THUMBNAILS_NO_MOBILE_DATA_SECURE_STORE_KEY, { type: "removed" })

		expect(policy.getMode()).toBe("all")
	})
})
