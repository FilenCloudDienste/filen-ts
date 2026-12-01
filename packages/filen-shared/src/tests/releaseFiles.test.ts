import { describe, expect, it } from "vitest"
import {
	compareStableVersions,
	isManifestName,
	isObjectName,
	isStableVersion,
	MANIFEST_TOP_LINE,
	manifestLines,
	STABLE_VERSION,
	unquoteManifestScalar,
	withVersionedFileUrls
} from "@filen/shared/releaseFiles"
import { withStagingPercentage } from "@filen/shared/stagingPercentage"

const manifest = [
	"version: 4.0.1",
	"files:",
	"  - url: Filen_win.exe",
	"    sha512: winExe==",
	"    size: 500",
	"    blockMapSize: 1234",
	"    isAdminRightsRequired: true",
	"path: Filen_win.exe",
	"sha512: winExe==",
	"releaseDate: '2026-11-18T10:00:00.000Z'",
	""
].join("\n")

describe("isObjectName", () => {
	it("accepts one path segment only", () => {
		expect(isObjectName("Filen_win.exe")).toBe(true)
		expect(isObjectName("SHA256SUMS")).toBe(true)

		for (const name of ["", ".", "..", "a/b", "a\\b", "a\nb", "a\u0000b", "a\u007fb"]) {
			expect(isObjectName(name)).toBe(false)
		}
	})
})

describe("withVersionedFileUrls", () => {
	it("points every bare file url and the legacy path at the versioned release", () => {
		expect(withVersionedFileUrls(manifest, "4.0.1")).toBe(
			manifest
				.replace("  - url: Filen_win.exe", "  - url: ../releases/4.0.1/Filen_win.exe")
				.replace("path: Filen_win.exe", "path: ../releases/4.0.1/Filen_win.exe")
		)
	})

	it("rewrites every entry, whatever key opens it", () => {
		const text = [
			"version: 4.0.1",
			"files:",
			"  - url: Filen_mac_x64.zip",
			"    sha512: a==",
			"    size: 1",
			"  - sha512: b==",
			"    url: Filen_mac_arm64.zip",
			"    size: 2",
			"path: Filen_mac_x64.zip",
			""
		].join("\n")

		expect(withVersionedFileUrls(text, "4.0.1")).toBe(
			text
				.replace("url: Filen_mac_x64.zip", "url: ../releases/4.0.1/Filen_mac_x64.zip")
				.replace("url: Filen_mac_arm64.zip", "url: ../releases/4.0.1/Filen_mac_arm64.zip")
				.replace("path: Filen_mac_x64.zip", "path: ../releases/4.0.1/Filen_mac_x64.zip")
		)
	})

	it("keeps quoting", () => {
		const text = "files:\n  - url: 'Filen ''x''.exe'\n  - url: \"Filen y.exe\"\npath: 'Filen ''x''.exe'\n"

		expect(withVersionedFileUrls(text, "4.0.1")).toBe(
			"files:\n  - url: '../releases/4.0.1/Filen ''x''.exe'\n  - url: \"../releases/4.0.1/Filen y.exe\"\npath: '../releases/4.0.1/Filen ''x''.exe'\n"
		)
	})

	it("leaves absolute urls, paths and anything else untouched", () => {
		const text = [
			"files:",
			"  - url: https://example.com/Filen_win.exe",
			"  - url: sub/Filen_win.exe",
			"  - url: ../Filen_win.exe",
			"  - url: ..",
			"  - url: C:Filen_win.exe",
			'  - url: "esc\\x41.exe"',
			"  - url: Filen_win.exe\r",
			"  - url:",
			"path: /Filen_win.exe",
			"sha512: Filen_win.exe",
			"releaseNotes: 'path: Filen_win.exe'",
			""
		].join("\n")

		expect(withVersionedFileUrls(text, "4.0.1")).toBe(text)
	})

	it("keeps staging and every other byte", () => {
		const staged = withStagingPercentage(manifest, 30)

		expect(withVersionedFileUrls(staged, "4.0.1")).toBe(withStagingPercentage(withVersionedFileUrls(manifest, "4.0.1"), 30))
		expect(withVersionedFileUrls(manifest, "4.0.1").replaceAll("../releases/4.0.1/", "")).toBe(manifest)
	})

	it("refuses a version that is not one path segment", () => {
		expect(() => withVersionedFileUrls(manifest, "../x")).toThrow('Invalid release version: "../x"')
		expect(() => withVersionedFileUrls(manifest, "")).toThrow("Invalid release version")
	})
})

describe("compareStableVersions", () => {
	it("orders each part numerically", () => {
		expect(compareStableVersions("4.0.9", "4.0.10")).toBeLessThan(0)
		expect(compareStableVersions("4.10.0", "4.9.9")).toBeGreaterThan(0)
		expect(compareStableVersions("10.0.0", "9.99.99")).toBeGreaterThan(0)
		expect(compareStableVersions("4.0.1", "4.0.1")).toBe(0)
	})

	it("is NaN for anything but x.y.z", () => {
		expect(compareStableVersions("4.0", "4.0.1")).toBeNaN()
		expect(compareStableVersions("4.0.1", "4.0.1-beta")).toBeNaN()
	})
})

describe("isStableVersion", () => {
	it("accepts x.y.z only", () => {
		expect(isStableVersion("4.0.1")).toBe(true)
		expect(isStableVersion("10.20.300")).toBe(true)
		expect(STABLE_VERSION.exec("4.0.10")?.slice(1)).toEqual(["4", "0", "10"])

		for (const version of ["4.0.1-beta.1", "4.0", "v4.0.1", "4.0.1\n", ""]) {
			expect(isStableVersion(version)).toBe(false)
		}
	})
})

describe("isManifestName", () => {
	it("accepts latest*.yml only", () => {
		for (const name of ["latest.yml", "latest-mac.yml", "latest-linux-arm64.yml"]) {
			expect(isManifestName(name)).toBe(true)
		}

		for (const name of ["Filen_win.exe", "latest.yml.blockmap", "my-latest.yml"]) {
			expect(isManifestName(name)).toBe(false)
		}
	})
})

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
