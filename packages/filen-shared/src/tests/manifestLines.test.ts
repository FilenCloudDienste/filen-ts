import { describe, expect, it } from "vitest"
import { MANIFEST_TOP_LINE, unquoteManifestScalar } from "@filen/shared/manifestLines"

describe("MANIFEST_TOP_LINE", () => {
	it("matches a top-level key and its scalar", () => {
		expect(MANIFEST_TOP_LINE.exec("version: 4.0.1")?.slice(1)).toEqual(["version", "4.0.1"])
		expect(MANIFEST_TOP_LINE.exec("files:")?.slice(1)).toEqual(["files", undefined])
	})

	it("does not match an indented or entry line", () => {
		expect(MANIFEST_TOP_LINE.exec("  - url: a.exe")).toBeNull()
		expect(MANIFEST_TOP_LINE.exec("    sha512: abc")).toBeNull()
	})
})

describe("unquoteManifestScalar", () => {
	it("unquotes plain, single- and double-quoted scalars", () => {
		expect(unquoteManifestScalar(" 4.0.1 ")).toBe("4.0.1")
		expect(unquoteManifestScalar("'it''s'")).toBe("it's")
		expect(unquoteManifestScalar('"2026-01-01T00:00:00.000Z"')).toBe("2026-01-01T00:00:00.000Z")
		expect(unquoteManifestScalar("'")).toBe("'")
	})
})
