import { afterEach, describe, expect, it, vi } from "vitest"
import { capabilityReturnHref, currentHref, reloadToCapabilityReturn } from "@/lib/capabilityReturn"

function stubWindow(state: unknown) {
	const location = { reload: vi.fn(), replace: vi.fn() }

	vi.stubGlobal("window", { history: { state }, location })

	return location
}

afterEach(() => {
	vi.unstubAllGlobals()
})

describe("currentHref", () => {
	it("keeps path, search and the fragment key", () => {
		expect(currentHref({ pathname: "/f/abc", search: "?x=1", hash: "#key%23rest" })).toBe("/f/abc?x=1#key%23rest")
	})
})

describe("capabilityReturnHref", () => {
	it("returns a stored same-origin path", () => {
		expect(capabilityReturnHref({ capabilityReturn: "/d/abc#key", __TSR_index: 0 })).toBe("/d/abc#key")
	})

	it.each([
		["no state", null],
		["no field", { __TSR_index: 0 }],
		["non-string", { capabilityReturn: 1 }],
		["absolute URL", { capabilityReturn: "https://example.com/f/x#k" }],
		["protocol-relative", { capabilityReturn: "//example.com/f/x" }],
		["backslash host", { capabilityReturn: "/\\example.com" }],
		["relative", { capabilityReturn: "f/x" }]
	])("ignores %s", (_label, state) => {
		expect(capabilityReturnHref(state)).toBeUndefined()
	})
})

describe("reloadToCapabilityReturn", () => {
	it("loads the replaced URL instead of reloading the capability page", () => {
		const location = stubWindow({ capabilityReturn: "/f/abc#key" })

		reloadToCapabilityReturn()

		expect(location.replace).toHaveBeenCalledWith("/f/abc#key")
		expect(location.reload).not.toHaveBeenCalled()
	})

	it("reloads when nothing was replaced", () => {
		const location = stubWindow(null)

		reloadToCapabilityReturn()

		expect(location.reload).toHaveBeenCalledOnce()
		expect(location.replace).not.toHaveBeenCalled()
	})
})
