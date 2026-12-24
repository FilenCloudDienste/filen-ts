import { Buffer } from "buffer"
import { describe, expect, it } from "vitest"
import { parseFilenPublicLink } from "@filen/shared"
import {
	buildPublicLinkUrl,
	inspectRouteLink,
	reportableLinkUrl,
	resolveRouteLink,
	routeLinkFragment
} from "@/features/publicLinks/lib/format.logic"

// Version 4 (third group starts "4"), variant 8 (fourth "8") — @filen/shared's parseFilenPublicLink
// validates both nibbles via the 'uuid' package.
const UUID = "11111111-2222-4333-8444-555555555555"
// A realistic 32-char plaintext key → 64 hex chars, comfortably above the route's min-fragment floor.
const KEY_PLAINTEXT = "0123456789abcdef0123456789abcdef"
const KEY_HEX = Buffer.from(KEY_PLAINTEXT, "utf-8").toString("hex")
// A 64-char key → 128 hex chars.
const KEY_PLAINTEXT_V3 = KEY_PLAINTEXT.repeat(2)
const KEY_HEX_V3 = Buffer.from(KEY_PLAINTEXT_V3, "utf-8").toString("hex")
// A raw key from an older link: the old generator's alphabet, [A-Za-z0-9_-].
const KEY_RAW = "AbCdEfGhIjKlMnOpQrStUvWxYz01-_45"

// Format-recognition cases (new/legacy eras, rejections) live in @filen/shared's
// src/tests/publicLink.test.ts. This file keeps what stays web-local: building links (checked against
// the shared parser) and route-side resolution. The previous web app's links are rewritten to the new format
// before the router starts (legacyUrl.test.ts).

describe("buildPublicLinkUrl", () => {
	it("builds the NEW file format (/f/, hex key in a literal-# fragment)", () => {
		expect(buildPublicLinkUrl("file", UUID, KEY_PLAINTEXT)).toBe(`https://app.filen.io/f/${UUID}#${KEY_HEX}`)
	})

	it("builds the NEW directory format (/d/, hex key in a literal-# fragment)", () => {
		expect(buildPublicLinkUrl("directory", UUID, KEY_PLAINTEXT)).toBe(`https://app.filen.io/d/${UUID}#${KEY_HEX}`)
	})

	it("points at the origin the app is served from: staging, or a dev server with its port", () => {
		expect(buildPublicLinkUrl("file", UUID, KEY_PLAINTEXT, "http://localhost:5173")).toBe(`http://localhost:5173/f/${UUID}#${KEY_HEX}`)
		expect(buildPublicLinkUrl("directory", UUID, KEY_PLAINTEXT, "https://staging.example.com")).toBe(
			`https://staging.example.com/d/${UUID}#${KEY_HEX}`
		)
	})

	it("round-trips through parseFilenPublicLink for a file", () => {
		expect(parseFilenPublicLink(buildPublicLinkUrl("file", UUID, KEY_PLAINTEXT))).toEqual({
			type: "file",
			uuid: UUID,
			key: KEY_PLAINTEXT
		})
	})

	it("round-trips through parseFilenPublicLink for a directory", () => {
		expect(parseFilenPublicLink(buildPublicLinkUrl("directory", UUID, KEY_PLAINTEXT))).toEqual({
			type: "directory",
			uuid: UUID,
			key: KEY_PLAINTEXT
		})
	})
})

describe("resolveRouteLink — uuid from the path param, key from the fragment", () => {
	it("decodes a hex key carried in the URL fragment", () => {
		expect(resolveRouteLink(UUID, `#${KEY_HEX}`)).toEqual({ uuid: UUID, key: KEY_PLAINTEXT })
	})

	it("lowercases the uuid and tolerates a fragment with no leading #", () => {
		expect(resolveRouteLink(UUID.toUpperCase(), KEY_HEX)).toEqual({ uuid: UUID, key: KEY_PLAINTEXT })
	})

	it("defensively recovers a key that landed in the path param via %23", () => {
		expect(resolveRouteLink(`${UUID}%23${KEY_HEX}`, "")).toEqual({ uuid: UUID, key: KEY_PLAINTEXT })
	})

	it("accepts a legacy raw (non-hex) key verbatim when it is long enough", () => {
		const rawKey = "AbCdEfGhIjKlMnOpQrStUvWxYz012345"

		expect(resolveRouteLink(UUID, `#${rawKey}`)).toEqual({ uuid: UUID, key: rawKey })
	})

	it("rejects a malformed uuid", () => {
		expect(resolveRouteLink("not-a-uuid", `#${KEY_HEX}`)).toBeNull()
	})

	it("rejects a missing fragment", () => {
		expect(resolveRouteLink(UUID, "")).toBeNull()
	})

	it("rejects a too-short key fragment", () => {
		expect(resolveRouteLink(UUID, "#abcd")).toBeNull()
	})
})

describe("inspectRouteLink — tells a bad link from a cut-off one", () => {
	it("resolves a complete link", () => {
		expect(inspectRouteLink(UUID, `#${KEY_HEX}`)).toEqual({ status: "ok", uuid: UUID, key: KEY_PLAINTEXT })
	})

	it("reports a malformed uuid as invalid", () => {
		expect(inspectRouteLink("not-a-uuid", `#${KEY_HEX}`)).toEqual({ status: "invalid" })
	})

	it("reports a link cut off before the fragment as incomplete", () => {
		expect(inspectRouteLink(UUID, "")).toEqual({ status: "incomplete" })
		expect(inspectRouteLink(UUID, "#")).toEqual({ status: "incomplete" })
	})

	it("reports a truncated key as incomplete", () => {
		expect(inspectRouteLink(UUID, `#${KEY_HEX.slice(0, 8)}`)).toEqual({ status: "incomplete" })
	})
})

describe("inspectRouteLink — every key format", () => {
	it.each([
		["a 64-hex key", KEY_HEX, KEY_PLAINTEXT],
		["an upper-case 64-hex key", KEY_HEX.toUpperCase(), KEY_PLAINTEXT],
		["a 128-hex key", KEY_HEX_V3, KEY_PLAINTEXT_V3],
		["a raw 32-char key", KEY_RAW, KEY_RAW]
	])("resolves %s, in a fragment or after %%23 in the path", (_name, fragment, key) => {
		expect(inspectRouteLink(UUID, `#${fragment}`)).toEqual({ status: "ok", uuid: UUID, key })
		expect(inspectRouteLink(`${UUID}%23${fragment}`, "")).toEqual({ status: "ok", uuid: UUID, key })
	})

	it.each([".", ",", ";", ":", "!", ")", "/", ").", "..."])("strips an autolinker's trailing %s", punctuation => {
		expect(inspectRouteLink(UUID, `#${KEY_HEX}${punctuation}`)).toEqual({ status: "ok", uuid: UUID, key: KEY_PLAINTEXT })
		expect(inspectRouteLink(UUID, `#${KEY_HEX_V3}${punctuation}`)).toEqual({ status: "ok", uuid: UUID, key: KEY_PLAINTEXT_V3 })
		expect(inspectRouteLink(UUID, `#${KEY_RAW}${punctuation}`)).toEqual({ status: "ok", uuid: UUID, key: KEY_RAW })
		expect(inspectRouteLink(`${UUID}%23${KEY_HEX}${punctuation}`, "")).toEqual({ status: "ok", uuid: UUID, key: KEY_PLAINTEXT })
		// A keyless link whose punctuation landed on the uuid.
		expect(inspectRouteLink(`${UUID}${punctuation}`, "")).toEqual({ status: "incomplete" })
	})

	it("reports only punctuation after the # as incomplete", () => {
		expect(inspectRouteLink(UUID, "#.")).toEqual({ status: "incomplete" })
		expect(inspectRouteLink(UUID, "#/")).toEqual({ status: "incomplete" })
	})

	it.each([
		["cut to an even length", KEY_HEX.slice(0, 40)],
		["cut to an odd length", KEY_HEX.slice(0, 63)],
		["a 64-hex key one byte short", KEY_HEX.slice(0, 62)],
		["a 128-hex key cut short", KEY_HEX_V3.slice(0, 100)],
		["a 128-hex key one char short", KEY_HEX_V3.slice(0, 127)],
		["between the two hex lengths", `${KEY_HEX}abcd`],
		["a raw key cut short", KEY_RAW.slice(0, 20)],
		["a raw key cut short, then punctuation", `${KEY_RAW.slice(0, 20)}.`]
	])("reports a hex or raw key %s as incomplete", (_name, fragment) => {
		expect(inspectRouteLink(UUID, `#${fragment}`)).toEqual({ status: "incomplete" })
	})
})

describe("routeLinkFragment — the fragment of the mounted link's address", () => {
	it.each([
		["a file link", "file", UUID, `/f/${UUID}`],
		["a directory link", "directory", UUID, `/d/${UUID}`],
		["an upper-case file route", "file", UUID, `/F/${UUID}`],
		["an upper-case directory route", "directory", UUID, `/D/${UUID}`],
		["an upper-case uuid", "file", UUID.toUpperCase(), `/f/${UUID.toUpperCase()}`],
		["a trailing slash", "file", UUID, `/f/${UUID}/`]
	] as const)("reads it for %s", (_name, kind, param, pathname) => {
		expect(routeLinkFragment(kind, param, { pathname, hash: KEY_HEX })).toBe(KEY_HEX)
	})

	it.each([
		["another link", `/f/${UUID.replace("1", "2")}`],
		["the other kind", `/d/${UUID}`],
		["any other page", "/drive"]
	])("ignores the location of %s", (_name, pathname) => {
		expect(routeLinkFragment("file", UUID, { pathname, hash: KEY_HEX })).toBeNull()
	})
})

describe("reportableLinkUrl — the link an abuse report names", () => {
	it.each([
		["a file link", `/f/${UUID}%23${KEY_HEX}`, `/f/${UUID}#${KEY_HEX}`],
		["a directory link", `/d/${UUID}%23${KEY_HEX}`, `/d/${UUID}#${KEY_HEX}`],
		["a raw key", `/f/${UUID}%23${KEY_RAW}`, `/f/${UUID}#${Buffer.from(KEY_RAW, "utf-8").toString("hex")}`],
		["a trailing slash", `/f/${UUID}%23${KEY_HEX}/`, `/f/${UUID}#${KEY_HEX}`],
		["an upper-case file route", `/F/${UUID}%23${KEY_HEX}`, `/f/${UUID}#${KEY_HEX}`],
		["an upper-case directory route", `/D/${UUID}%23${KEY_HEX}`, `/d/${UUID}#${KEY_HEX}`],
		["trailing punctuation", `/f/${UUID}%23${KEY_HEX}.`, `/f/${UUID}#${KEY_HEX}`]
	])("moves a key in the path into the fragment: %s", (_name, path, expected) => {
		expect(reportableLinkUrl(new URL(path, "https://staging.example.com"))).toBe(`https://staging.example.com${expected}`)
	})

	it.each([
		["an ordinary link", `/f/${UUID}#${KEY_HEX.toUpperCase()}`],
		["a raw key in the fragment", `/d/${UUID}#${KEY_RAW}`],
		["a link without a key", `/f/${UUID}`],
		["a key cut short", `/f/${UUID}%23${KEY_HEX.slice(0, 20)}`],
		["a malformed uuid", `/f/nope%23${KEY_HEX}`],
		["any other page", "/drive"]
	])("leaves the address as it is: %s", (_name, path) => {
		const url = new URL(path, "https://app.filen.io")

		expect(reportableLinkUrl(url)).toBe(url.href)
	})
})
