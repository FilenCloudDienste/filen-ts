import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { analyticsPageUrl, isAnalyticsHost, staticRouteSegments } from "@/lib/analytics.logic"

const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e"
const OTHER = "7c9e6679-7425-40de-944b-e07fc1f90ae7"

// The app's own route paths, as the generated tree lists them.
const ROUTE_PATHS = [
	...new Set(
		[...readFileSync(fileURLToPath(new URL("../routeTree.gen.ts", import.meta.url)), "utf8").matchAll(/fullPath: '([^']+)'/g)].map(
			([, path]) => path ?? ""
		)
	)
]
const SEGMENTS = staticRouteSegments(ROUTE_PATHS)

describe("isAnalyticsHost", () => {
	it("is the production web host only", () => {
		expect(isAnalyticsHost("app.filen.io")).toBe(true)

		for (const host of [
			"localhost",
			"127.0.0.1",
			"staging.app.filen.io",
			"filen-web.workers.dev",
			"app.filen.io.evil.com",
			"filen.io"
		]) {
			expect(isAnalyticsHost(host), host).toBe(false)
		}
	})
})

describe("staticRouteSegments", () => {
	it("keeps literal segments and drops params and splats", () => {
		expect([...staticRouteSegments(["/drive/$", "/sync/$pairId/$tab", "/settings/plans/$plan", "/"])].sort()).toEqual([
			"drive",
			"plans",
			"settings",
			"sync"
		])
	})

	it("reads the real route tree", () => {
		expect(ROUTE_PATHS.length).toBeGreaterThan(40)
		expect(SEGMENTS.has("drive")).toBe(true)
		expect([...SEGMENTS].some(segment => segment.includes("$"))).toBe(false)
	})
})

describe("analyticsPageUrl", () => {
	it("keeps the route's literal path on the production origin", () => {
		expect(analyticsPageUrl("/", SEGMENTS)).toBe("https://app.filen.io/")
		expect(analyticsPageUrl("/login", SEGMENTS)).toBe("https://app.filen.io/login")
		expect(analyticsPageUrl("/settings/advanced", SEGMENTS)).toBe("https://app.filen.io/settings/advanced")
		expect(analyticsPageUrl("/chats/", SEGMENTS)).toBe("https://app.filen.io/chats")
	})

	it("replaces every item id with :id, a run of them once", () => {
		expect(analyticsPageUrl(`/drive/${UUID}/${OTHER}`, SEGMENTS)).toBe("https://app.filen.io/drive/:id")
		expect(analyticsPageUrl(`/f/${UUID}`, SEGMENTS)).toBe("https://app.filen.io/f/:id")
		expect(analyticsPageUrl(`/d/${UUID.toUpperCase()}`, SEGMENTS)).toBe("https://app.filen.io/d/:id")
		expect(analyticsPageUrl(`/notes/${UUID}`, SEGMENTS)).toBe("https://app.filen.io/notes/:id")
		expect(analyticsPageUrl(`/chats/${UUID}`, SEGMENTS)).toBe("https://app.filen.io/chats/:id")
		expect(analyticsPageUrl(`/videos/watch/${UUID}`, SEGMENTS)).toBe("https://app.filen.io/videos/watch/:id")
	})

	it("redacts params that are no uuid: pair ids, tabs, plans, sections, 404 paths", () => {
		expect(analyticsPageUrl("/sync/12345/settings", SEGMENTS)).toBe("https://app.filen.io/sync/:id/settings")
		expect(analyticsPageUrl("/settings/plans/42", SEGMENTS)).toBe("https://app.filen.io/settings/plans/:id")
		expect(analyticsPageUrl("/contacts/blocked", SEGMENTS)).toBe("https://app.filen.io/contacts/:id")
		expect(analyticsPageUrl("/my-secret-report.pdf", SEGMENTS)).toBe("https://app.filen.io/:id")
		expect(analyticsPageUrl("/shared-in/Some%20Name", SEGMENTS)).toBe("https://app.filen.io/shared-in/:id")
	})

	it("drops the query and the hash, which holds a public link's key", () => {
		expect(analyticsPageUrl(`/f/${UUID}#secret-key`, SEGMENTS)).toBe("https://app.filen.io/f/:id")
		expect(analyticsPageUrl("/reset?token=abc#token", SEGMENTS)).toBe("https://app.filen.io/reset")
	})

	it("matches literal segments case-insensitively and reports them lower-case", () => {
		expect(analyticsPageUrl("/Drive", SEGMENTS)).toBe("https://app.filen.io/drive")
	})
})
