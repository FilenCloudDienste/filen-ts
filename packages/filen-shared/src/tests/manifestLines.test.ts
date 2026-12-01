import { describe, expect, it } from "vitest"
import { MANIFEST_TOP_LINE, manifestLines, unquoteManifestScalar } from "@filen/shared/manifestLines"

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

describe("manifestLines", () => {
	it("splits on \\n", () => {
		expect(manifestLines("version: 4.0.1\npath: a.exe\n", "latest.yml")).toEqual(["version: 4.0.1", "path: a.exe", ""])
	})

	it("rejects a carriage return", () => {
		expect(() => manifestLines("version: 4.0.1\r\npath: a.exe\r\n", "latest.yml")).toThrow(/latest\.yml: unexpected line ending/)
		expect(() => manifestLines("version: 4.0.1\r", "latest.yml")).toThrow(/unexpected line ending/)
	})
})
