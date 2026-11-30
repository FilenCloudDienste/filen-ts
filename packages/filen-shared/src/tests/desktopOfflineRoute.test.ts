import { describe, expect, test } from "vitest"
import { DESKTOP_OFFLINE_ROUTE, desktopOfflineUrl, desktopOfflineUuidOf } from "@filen/shared/desktop"

const U = "0f8e2c1a-3b4d-4e5f-8a9b-0c1d2e3f4a5b"

describe("desktop offline route", () => {
	test("the route prefix", () => {
		expect(DESKTOP_OFFLINE_ROUTE).toBe("/__offline/")
	})

	test("the url carries the uuid and an encoded type", () => {
		expect(desktopOfflineUrl(U)).toBe(`/__offline/${U}`)
		expect(desktopOfflineUrl(U, "video/mp4")).toBe(`/__offline/${U}?type=video%2Fmp4`)
	})

	test("a url's path reads back as its uuid", () => {
		expect(desktopOfflineUuidOf(new URL(desktopOfflineUrl(U, "video/mp4"), "filen://app").pathname)).toBe(U)
	})

	test("only one lowercase uuid segment is a route uuid", () => {
		expect(desktopOfflineUuidOf(`/__offline/${U}`)).toBe(U)
		expect(desktopOfflineUuidOf(`/__offline/${U.toUpperCase()}`)).toBeNull()
		expect(desktopOfflineUuidOf(`/__offline/${U}/x`)).toBeNull()
		expect(desktopOfflineUuidOf(`/__offline/../${U}`)).toBeNull()
		expect(desktopOfflineUuidOf("/__offline/")).toBeNull()
	})

	test("nothing but the bare route and a canonical uuid matches", () => {
		expect(desktopOfflineUuidOf(`/__offline/${U}/`)).toBeNull()
		expect(desktopOfflineUuidOf(`/x/__offline/${U}`)).toBeNull()
		expect(desktopOfflineUuidOf(`__offline/${U}`)).toBeNull()
		expect(desktopOfflineUuidOf(`/__offline/${U}x`)).toBeNull()
		expect(desktopOfflineUuidOf(`/__offline/${U.replaceAll("-", "")}`)).toBeNull()
		expect(desktopOfflineUuidOf(`/__offline/${U}\n`)).toBeNull()
		expect(desktopOfflineUuidOf(`/__offline/%2e%2e/${U}`)).toBeNull()
	})
})
