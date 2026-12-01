import { describe, expect, it } from "vitest"
import { compareStableVersions, isObjectName, withVersionedFileUrls } from "@filen/shared/releaseFiles"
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
