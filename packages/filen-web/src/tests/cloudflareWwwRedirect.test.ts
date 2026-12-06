import { describe, expect, it } from "vitest"

// Outside src/, so no "@/" alias reaches it.
const { default: wwwRedirect } = await import("../../cloudflare/wwwRedirect")

// The www.app.filen.io Worker: everything goes permanently to the same path and query on app.filen.io.
describe("the www redirect Worker", () => {
	it("keeps the path and query and moves to the app host over https", () => {
		for (const [from, to] of [
			["https://www.app.filen.io/", "https://app.filen.io/"],
			["https://www.app.filen.io/drive/abc?x=1", "https://app.filen.io/drive/abc?x=1"],
			["http://www.app.filen.io:8080/f/uuid", "https://app.filen.io/f/uuid"]
		] as const) {
			const response = wwwRedirect.fetch(new Request(from, { method: "POST" }))

			expect(response.status).toBe(301)
			expect(response.headers.get("Location")).toBe(to)
		}
	})
})
