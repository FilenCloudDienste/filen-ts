import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { Configuration } from "electron-builder"
import { afterEach, describe, expect, it, vi } from "vitest"
import { autostartEntry, autostartFile } from "../main/autostart.ts"
import { cloudFilesDirs } from "../main/fileProvider/cloudFiles/paths.ts"
import { appIdentity } from "../main/lifecycle.ts"
import { defaultMountPoint } from "../main/mounts/mountPoint.ts"
import { legacyLinkFpmMapping } from "../../scripts/legacyExecutable.ts"
import { desktopIdentity, desktopVariant, testVersion } from "../shared/desktopVariant.ts"

const dirs: string[] = []

afterEach(() => {
	vi.unstubAllEnvs()
	vi.resetModules()

	for (const dir of dirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true })
	}
})

const { version } = JSON.parse(readFileSync(path.join(import.meta.dirname, "..", "..", "package.json"), "utf8")) as { version: string }

async function builderConfig(env: Record<string, string>): Promise<Configuration> {
	const web = mkdtempSync(path.join(tmpdir(), "filen-variant-config-"))

	dirs.push(web)
	writeFileSync(path.join(web, "index.html"), "")
	vi.stubEnv("FILEN_DESKTOP_WEB_DIST", web)
	vi.stubEnv("FILEN_DESKTOP_VARIANT", "")
	vi.stubEnv("FILEN_DESKTOP_TEST_BUILD", "")
	vi.stubEnv("AZURE_SIGNING_ENDPOINT", "")

	for (const [name, value] of Object.entries(env)) {
		vi.stubEnv(name, value)
	}

	vi.resetModules()

	return (await import("../../electron-builder.ts")).default
}

describe("desktopVariant", () => {
	it("is the release unless the test build is asked for", () => {
		expect(desktopVariant(undefined)).toBe("release")
		expect(desktopVariant("")).toBe("release")
		expect(desktopVariant("release")).toBe("release")
		expect(desktopVariant("test")).toBe("test")
	})

	it("refuses anything else, so a typo never builds the release", () => {
		expect(() => desktopVariant("Test")).toThrow()
		expect(() => desktopVariant("prod")).toThrow()
	})
})

describe("desktopIdentity", () => {
	it("keeps the identity installed clients hold for the release", () => {
		expect(desktopIdentity("release")).toEqual({
			appId: "io.filen.desktop",
			productName: "Filen",
			packageName: "@filen/desktop",
			userData: "@filen/desktop",
			artifactPrefix: "Filen",
			linuxExecutable: "Filen",
			linuxPackage: "Filen",
			desktopName: "Filen.desktop",
			updates: true,
			fileProvider: true,
			legacyData: true
		})
	})

	it("gives the test build its own identity, no updates, no file provider and no legacy data", () => {
		expect(desktopIdentity("test")).toEqual({
			appId: "io.filen.desktop.test",
			productName: "Filen Test",
			packageName: "@filen/desktop-test",
			userData: "@filen/desktop-test",
			artifactPrefix: "FilenTest",
			linuxExecutable: "filen-test",
			linuxPackage: "filen-test",
			desktopName: "filen-test.desktop",
			updates: false,
			fileProvider: false,
			legacyData: false
		})
	})

	it("shares no name with the release", () => {
		const release = desktopIdentity("release")
		const test = desktopIdentity("test")

		for (const key of [
			"appId",
			"productName",
			"packageName",
			"userData",
			"artifactPrefix",
			"linuxExecutable",
			"linuxPackage",
			"desktopName"
		] as const) {
			expect(test[key].toLowerCase()).not.toBe(release[key].toLowerCase())
		}
	})

	it("derives separate directories, autostart entries and mount points", () => {
		const release = appIdentity(true, "release")
		const test = appIdentity(true, "test")
		const dirsOf = (identity: { name: string; userData: string }) =>
			cloudFilesDirs({ home: "C:\\Users\\u", localAppData: "C:\\Users\\u\\AppData\\Local", ...identity })

		expect(dirsOf(release).root).toBe("C:\\Users\\u\\Filen")
		expect(dirsOf(release).localBase).toBe("C:\\Users\\u\\AppData\\Local\\@filen\\desktop")
		expect(dirsOf(test).root).toBe("C:\\Users\\u\\Filen Test")
		expect(dirsOf(test).localBase).toBe("C:\\Users\\u\\AppData\\Local\\@filen\\desktop-test")
		expect(autostartFile(undefined, "/home/u", desktopIdentity("release").desktopName)).toBe("/home/u/.config/autostart/Filen.desktop")
		expect(autostartFile(undefined, "/home/u", desktopIdentity("test").desktopName)).toBe(
			"/home/u/.config/autostart/filen-test.desktop"
		)
		expect(autostartEntry(["/opt/Filen Test/filen-test"], "Filen Test")).toContain("\nName=Filen Test\n")
		expect(defaultMountPoint("/home/u", "linux", [], release.name)).toBe("/home/u/Filen")
		expect(defaultMountPoint("/home/u", "linux", [], test.name)).toBe("/home/u/Filen Test")
	})
})

describe("testVersion", () => {
	it("marks the version as a numbered test prerelease", () => {
		expect(testVersion("4.0.3", "128")).toBe("4.0.3-test.128")
		expect(testVersion("4.0.3", undefined)).toBe("4.0.3-test")
		expect(testVersion("4.0.3", "")).toBe("4.0.3-test")
	})

	it("refuses a build that is not a number", () => {
		expect(() => testVersion("4.0.3", "0")).toThrow()
		expect(() => testVersion("4.0.3", "12a")).toThrow()
		expect(() => testVersion("4.0.3", "-1")).toThrow()
	})
})

describe("builder config per variant", () => {
	it("keeps the release's identity, feed and signing", async () => {
		const config = await builderConfig({})

		expect(config.appId).toBe("io.filen.desktop")
		expect(config.productName).toBe("Filen")
		expect(config.artifactName).toBe("Filen_${os}_${arch}.${ext}")
		expect(config).not.toHaveProperty("extraMetadata")
		expect(config.publish).toEqual([
			{ provider: "generic", url: "https://releases.filen.io/desktop/latest/", useMultipleRangeRequest: false }
		])
		expect(config.extraResources).toContainEqual({ from: "build/native/${os}-${arch}", to: "native" })
		expect(config.mac).not.toHaveProperty("identity")
		expect(config.mac?.hardenedRuntime).toBe(true)
		expect(config.mac?.notarize).toBe(true)
		expect(config.mac?.entitlements).toBe("build/entitlements.mac.plist")
		expect(config.nsis?.include).toBe("build/installer.nsh")
		expect(config.nsis?.artifactName).toBe("Filen_win.${ext}")
		expect(config.linux?.executableName).toBe("Filen")
		expect(config.deb).toEqual({ packageName: "Filen", recommends: ["libappindicator3-1", "fuse3"], fpm: [legacyLinkFpmMapping] })
		expect(config.rpm).toEqual({ packageName: "Filen", fpm: ["--rpm-tag", "Recommends: fuse3", legacyLinkFpmMapping] })
	})

	it("builds the test build under its own identity, unsigned, ad-hoc on macOS and without a feed", async () => {
		const config = await builderConfig({ FILEN_DESKTOP_VARIANT: "test", FILEN_DESKTOP_TEST_BUILD: "42" })

		expect(config.appId).toBe("io.filen.desktop.test")
		expect(config.productName).toBe("Filen Test")
		expect(config.artifactName).toBe("FilenTest_${os}_${arch}.${ext}")
		expect(config.extraMetadata).toEqual({
			name: "@filen/desktop-test",
			desktopName: "filen-test.desktop",
			version: `${version}-test.42`
		})
		expect(config.publish).toBeNull()
		expect(config.extraResources).toContainEqual({
			from: "build/native/${os}-${arch}",
			to: "native",
			filter: ["**/*", "!filen-cloud-files.exe", "!filen-cloud-files.exe.*"]
		})
		expect(config.mac?.identity).toBe("-")
		expect(config.mac?.hardenedRuntime).toBe(false)
		expect(config.mac?.notarize).toBe(false)
		expect(config.mac?.entitlements).toBe("build/entitlements.mac.inherit.plist")
		expect(config.win?.azureSignOptions).toBeNull()
		expect(config.nsis?.include).toBe("build/installerBase.nsh")
		expect(config.nsis?.artifactName).toBe("FilenTest_win.${ext}")
		expect(config.linux?.executableName).toBe("filen-test")
		expect(config.deb).toEqual({ packageName: "filen-test", recommends: ["libappindicator3-1", "fuse3"], fpm: [] })
		expect(config.rpm).toEqual({ packageName: "filen-test", fpm: ["--rpm-tag", "Recommends: fuse3"] })
	})

	it("refuses an unknown variant", async () => {
		await expect(builderConfig({ FILEN_DESKTOP_VARIANT: "nightly" })).rejects.toThrow()
	})
})
