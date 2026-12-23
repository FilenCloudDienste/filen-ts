import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { classifyNavigation, isTrustedSender, opensPresenterWindow, PRESENTER_WINDOW_NAME } from "../main/navigation.ts"

const APP = "filen://app"

describe("classifyNavigation", () => {
	it.each([
		["filen://app/drive/abc", "inApp"],
		["https://filen.io/pricing", "external"],
		["mailto:support@filen.io", "external"],
		["http://example.com/", "external"],
		["tel:+491234", "deny"],
		["whatsapp://send?text=x", "deny"],
		["filen://evil/", "deny"],
		["javascript:alert(1)", "deny"],
		["file:///etc/passwd", "deny"],
		["not a url", "deny"]
	] as const)("%s → %s", (url, verdict) => {
		expect(classifyNavigation(url, APP)).toBe(verdict)
	})
})

describe("isTrustedSender", () => {
	it("accepts only the app origin", () => {
		expect(isTrustedSender("filen://app/login", APP)).toBe(true)
		expect(isTrustedSender("https://app.filen.io/", APP)).toBe(false)
		expect(isTrustedSender("filen://evil/", APP)).toBe(false)
		expect(isTrustedSender(undefined, APP)).toBe(false)
	})
})

describe("opensPresenterWindow", () => {
	it("lets exactly the presenter's empty window through", () => {
		expect(opensPresenterWindow("about:blank", PRESENTER_WINDOW_NAME)).toBe(true)

		for (const [url, name] of [
			["about:blank", ""],
			["about:blank", "other"],
			["about:blank#x", PRESENTER_WINDOW_NAME],
			["", PRESENTER_WINDOW_NAME],
			["filen://app/", PRESENTER_WINDOW_NAME],
			["https://filen.io/", PRESENTER_WINDOW_NAME],
			["javascript:alert(1)", PRESENTER_WINDOW_NAME]
		] as const) {
			expect(opensPresenterWindow(url, name)).toBe(false)
		}
	})

	it("knows the window by the name the page opens it by", () => {
		const portal = readFileSync(new URL("../../../filen-office/src/react/presentation/presenter/portal.ts", import.meta.url), "utf8")

		expect(portal).toContain(`export const PRESENTER_WINDOW_NAME = "${PRESENTER_WINDOW_NAME}"`)
	})
})
