import { describe, expect, it } from "vitest"
import {
	DESKTOP_FEED_URL,
	DESKTOP_POINTER_KEY,
	RELEASES_BUCKET,
	desktopReleaseKey,
	isManifestName,
	isObjectName,
	isStableVersion,
	serializePointer,
	objectContentType,
	uploadOrder,
	ANDROID_POINTER_KEY,
	PRODUCT_ARTIFACT,
	productPrefix,
	productReleaseKey,
	productUploadOrder,
	serializeAndroidPointer
} from "../layout.ts"

describe("layout constants", () => {
	it("names the bucket, pointer and feed", () => {
		expect(RELEASES_BUCKET).toBe("filen-releases")
		expect(DESKTOP_POINTER_KEY).toBe("desktop/current.json")
		expect(DESKTOP_FEED_URL).toBe("https://releases.filen.io/desktop/latest/")
	})
})

describe("isStableVersion", () => {
	it("accepts only major.minor.patch", () => {
		expect(isStableVersion("4.0.1")).toBe(true)
		expect(isStableVersion("10.20.300")).toBe(true)
		expect(isStableVersion("4.0.1-beta.1")).toBe(false)
		expect(isStableVersion("4.0")).toBe(false)
		expect(isStableVersion("v4.0.1")).toBe(false)
		expect(isStableVersion("4.0.1\n")).toBe(false)
		expect(isStableVersion("")).toBe(false)
	})
})

describe("isManifestName", () => {
	it("matches the electron-updater manifests", () => {
		expect(isManifestName("latest.yml")).toBe(true)
		expect(isManifestName("latest-mac.yml")).toBe(true)
		expect(isManifestName("latest-linux-arm64.yml")).toBe(true)
		expect(isManifestName("Filen_win.exe")).toBe(false)
		expect(isManifestName("latest.yml.blockmap")).toBe(false)
		expect(isManifestName("my-latest.yml")).toBe(false)
	})
})

describe("isObjectName", () => {
	it("rejects empty, dot segments, separators and control characters", () => {
		expect(isObjectName("Filen_win.exe")).toBe(true)
		expect(isObjectName("SHA256SUMS")).toBe(true)
		expect(isObjectName("")).toBe(false)
		expect(isObjectName(".")).toBe(false)
		expect(isObjectName("..")).toBe(false)
		expect(isObjectName("a/b")).toBe(false)
		expect(isObjectName("a\\b")).toBe(false)
		expect(isObjectName("a\nb")).toBe(false)
		expect(isObjectName("a\u0000b")).toBe(false)
		expect(isObjectName("a\u007fb")).toBe(false)
	})
})

describe("desktopReleaseKey", () => {
	it("keys an artifact under its version", () => {
		expect(desktopReleaseKey("4.0.1", "Filen_win.exe")).toBe("desktop/releases/4.0.1/Filen_win.exe")
	})

	it("throws on an invalid version or name", () => {
		expect(() => desktopReleaseKey("4.0.1-beta.1", "Filen_win.exe")).toThrow(/version/)
		expect(() => desktopReleaseKey("4.0.1", "..")).toThrow()
		expect(() => desktopReleaseKey("4.0.1", "a/b")).toThrow()
	})
})

describe("uploadOrder", () => {
	it("puts artifacts first and manifests last, each sorted", () => {
		expect(uploadOrder(["latest.yml", "Filen_win.exe", "latest-mac.yml", "Filen_mac_arm64.zip"], "4.0.1")).toEqual([
			{ file: "Filen_mac_arm64.zip", key: "desktop/releases/4.0.1/Filen_mac_arm64.zip", contentType: "application/zip" },
			{
				file: "Filen_win.exe",
				key: "desktop/releases/4.0.1/Filen_win.exe",
				contentType: "application/vnd.microsoft.portable-executable"
			},
			{ file: "latest-mac.yml", key: "desktop/releases/4.0.1/latest-mac.yml", contentType: "text/yaml; charset=utf-8" },
			{ file: "latest.yml", key: "desktop/releases/4.0.1/latest.yml", contentType: "text/yaml; charset=utf-8" }
		])
	})

	it("uploads SHA256SUMS first, so any stored object of a version comes with the sums a rebuild is compared with", () => {
		expect(
			uploadOrder(["Filen_win.exe", "latest.yml", "SHA256SUMS", "Filen_mac_arm64.zip", "Filen_win.exe.blockmap"], "4.0.1").map(
				({ file }) => file
			)
		).toEqual(["SHA256SUMS", "Filen_mac_arm64.zip", "Filen_win.exe", "Filen_win.exe.blockmap", "latest.yml"])
	})

	it("uploads latest.yml last of all, the marker that a version is fully stored", () => {
		const names = [
			"latest.yml",
			"latest-mac.yml",
			"latest-linux.yml",
			"latest-linux-arm64.yml",
			"SHA256SUMS",
			"Filen_win.exe",
			"zz.blockmap"
		]

		expect(uploadOrder(names, "4.0.1").at(-1)?.file).toBe("latest.yml")
		expect(uploadOrder([...names].reverse(), "4.0.1").at(-1)?.file).toBe("latest.yml")
	})

	it("throws without latest.yml", () => {
		expect(() => uploadOrder(["latest-mac.yml", "Filen_mac.zip"], "4.0.1")).toThrow(/latest\.yml/)
	})

	it("throws without a manifest", () => {
		expect(() => uploadOrder(["Filen_win.exe"], "4.0.1")).toThrow(/manifest/)
	})

	it("throws without an artifact", () => {
		expect(() => uploadOrder(["latest.yml"], "4.0.1")).toThrow(/artifact/)
	})

	it("throws on a pre-release version", () => {
		expect(() => uploadOrder(["latest.yml", "Filen_win.exe"], "4.0.1-beta.1")).toThrow(/version/)
	})

	it("throws on a duplicate name", () => {
		expect(() => uploadOrder(["latest.yml", "Filen_win.exe", "Filen_win.exe"], "4.0.1")).toThrow(/Duplicate/)
	})

	it("throws on an invalid name", () => {
		expect(() => uploadOrder(["latest.yml", "Filen_win.exe", ".."], "4.0.1")).toThrow()
	})
})

describe("objectContentType", () => {
	it("types each release object by its name", () => {
		expect(objectContentType("latest-linux-arm64.yml")).toBe("text/yaml; charset=utf-8")
		expect(objectContentType("SHA256SUMS")).toBe("text/plain; charset=utf-8")
		expect(objectContentType("Filen_win_x64.exe")).toBe("application/vnd.microsoft.portable-executable")
		expect(objectContentType("Filen_mac_arm64.zip")).toBe("application/zip")
		expect(objectContentType("Filen_mac_arm64.dmg")).toBe("application/x-apple-diskimage")
		expect(objectContentType("Filen_linux_amd64.deb")).toBe("application/vnd.debian.binary-package")
		expect(objectContentType("Filen_linux_x86_64.rpm")).toBe("application/x-rpm")
	})

	it("serves anything else as bytes", () => {
		expect(objectContentType("Filen_linux_x86_64.AppImage")).toBe("application/octet-stream")
		expect(objectContentType("Filen_win_x64.exe.blockmap")).toBe("application/octet-stream")
		expect(objectContentType("notes.yml.bak")).toBe("application/octet-stream")
	})
})

describe("serializePointer", () => {
	it("writes the exact pointer bytes", () => {
		expect(serializePointer({ version: "4.0.1" })).toBe('{"version":"4.0.1"}\n')
		expect(serializePointer({ version: "4.0.1", stagingPercentage: 10 })).toBe('{"version":"4.0.1","stagingPercentage":10}\n')
	})

	it("throws on a pointer it would not read back", () => {
		expect(() => serializePointer({ version: "4.0.1-beta.1" })).toThrow(/version/)
		expect(() => serializePointer({ version: "4.0.1", stagingPercentage: 101 })).toThrow(/stagingPercentage/)
		expect(() => serializePointer({ version: "4.0.1", stagingPercentage: 1.5 })).toThrow(/stagingPercentage/)
		expect(() => serializePointer({ version: "4.0.1", stagingPercentage: -1 })).toThrow(/stagingPercentage/)
		expect(() => serializePointer({ version: "4.0.1", stagingPercentage: Number.NaN })).toThrow(/stagingPercentage/)
	})
})

describe("product layout", () => {
	it("keys Android releases and the iOS and web archives", () => {
		expect(ANDROID_POINTER_KEY).toBe("android/current.json")
		expect(PRODUCT_ARTIFACT).toEqual({ android: "Filen.apk", "ios-archive": "Filen.ipa", "web-archive": "filen-web.tar.gz" })
		expect(productReleaseKey("android", "4.0.20", "Filen.apk")).toBe("android/releases/4.0.20/Filen.apk")
		expect(productReleaseKey("ios-archive", "4.0.20", "Filen.ipa")).toBe("archive/ios/4.0.20/Filen.ipa")
		expect(productReleaseKey("web-archive", "1.2.3", "filen-web.tar.gz")).toBe("archive/web/1.2.3/filen-web.tar.gz")
		expect(productPrefix("android")).toBe("android/releases/")
		expect(productPrefix("ios-archive")).toBe("archive/ios/")
		expect(productPrefix("web-archive")).toBe("archive/web/")
	})

	it("refuses a prerelease version or a name that leaves its directory", () => {
		expect(() => productReleaseKey("android", "4.0.20-rc.1", "Filen.apk")).toThrow()
		expect(() => productReleaseKey("android", "4.0.20", "../x")).toThrow()
		expect(() => productReleaseKey("android", "4.0.20", "a/b")).toThrow()
	})

	it("uploads SHA256SUMS first and the artifact last, and nothing else", () => {
		expect(productUploadOrder("android", ["Filen.apk", "SHA256SUMS"], "4.0.20")).toEqual([
			{ file: "SHA256SUMS", key: "android/releases/4.0.20/SHA256SUMS", contentType: "text/plain; charset=utf-8" },
			{ file: "Filen.apk", key: "android/releases/4.0.20/Filen.apk", contentType: "application/vnd.android.package-archive" }
		])
		expect(productUploadOrder("web-archive", ["SHA256SUMS", "filen-web.tar.gz"], "1.2.3").map(o => o.key)).toEqual([
			"archive/web/1.2.3/SHA256SUMS",
			"archive/web/1.2.3/filen-web.tar.gz"
		])
		expect(() => productUploadOrder("android", ["Filen.apk"], "4.0.20")).toThrow()
		expect(() => productUploadOrder("android", ["SHA256SUMS", "Filen.apk", "extra"], "4.0.20")).toThrow()
		expect(() => productUploadOrder("android", ["SHA256SUMS", "Filen.ipa"], "4.0.20")).toThrow()
		expect(() => productUploadOrder("ios-archive", ["SHA256SUMS", "Filen.ipa"], "4.0.20-rc.1")).toThrow()
	})

	it("types the new artifacts", () => {
		expect(objectContentType("Filen.apk")).toBe("application/vnd.android.package-archive")
		expect(objectContentType("Filen.ipa")).toBe("application/octet-stream")
		expect(objectContentType("filen-web.tar.gz")).toBe("application/gzip")
	})

	it("serializes the Android pointer with fixed keys and refuses bad values", () => {
		const sha = "a".repeat(64)

		expect(serializeAndroidPointer({ version: "4.0.20", versionCode: 420, certificateSha256: sha })).toBe(
			`{"version":"4.0.20","versionCode":420,"certificateSha256":"${sha}"}\n`
		)
		expect(() => serializeAndroidPointer({ version: "4.0.20", versionCode: 0, certificateSha256: sha })).toThrow()
		expect(() => serializeAndroidPointer({ version: "4.0.20", versionCode: 420, certificateSha256: "A".repeat(64) })).toThrow()
		expect(() => serializeAndroidPointer({ version: "4.0.20-rc.1", versionCode: 420, certificateSha256: sha })).toThrow()
	})
})
