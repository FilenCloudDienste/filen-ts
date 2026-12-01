import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { withVersionedFileUrls } from "@filen/releases/releaseFiles"
import { withStagingPercentage } from "@filen/releases/stagingPercentage"
import { describe, expect, it } from "vitest"
import {
	appendFeedFiles,
	fetchFresh,
	parseFeed,
	rewriteFeed,
	rolloutRefusal,
	rolloutStaging,
	sameApartFromStaging,
	stagingPercentage,
	summedManifests
} from "../../scripts/feed.ts"

// The shape electron-builder 26 writes (js-yaml dump, two-space list indent, quoted ISO releaseDate), with the
// minimumSystemVersion line scripts/dist.ts prepends to the Mac manifest.
const mac = [
	"minimumSystemVersion: 21.0.0",
	"version: 4.0.0",
	"files:",
	"  - url: Filen_mac_x64.zip",
	"    sha512: macX64Zip==",
	"    size: 100",
	"  - url: Filen_mac_arm64.zip",
	"    sha512: macArm64Zip==",
	"    size: 200",
	"  - url: Filen_mac_x64.dmg",
	"    sha512: macX64Dmg==",
	"    size: 300",
	"  - url: Filen_mac_arm64.dmg",
	"    sha512: macArm64Dmg==",
	"    size: 400",
	"path: Filen_mac_x64.zip",
	"sha512: macX64Zip==",
	"releaseDate: '2026-11-18T10:00:00.000Z'",
	""
].join("\n")

const win = [
	"version: 4.0.0",
	"files:",
	"  - url: Filen_win.exe",
	"    sha512: winExe==",
	"    size: 500",
	"    isAdminRightsRequired: true",
	"path: Filen_win.exe",
	"sha512: winExe==",
	"releaseDate: '2026-11-18T10:00:00.000Z'",
	""
].join("\n")

const linux = [
	"version: 4.0.0",
	"files:",
	"  - url: Filen_linux_x86_64.AppImage",
	"    sha512: appImage==",
	"    size: 600",
	"  - url: Filen_linux_amd64.deb",
	"    sha512: deb==",
	"    size: 700",
	"  - url: Filen_linux_x86_64.rpm",
	"    sha512: rpm==",
	"    size: 800",
	"path: Filen_linux_x86_64.AppImage",
	"sha512: appImage==",
	'releaseDate: "2026-11-18T10:00:00.000Z"',
	""
].join("\n")

function hashesOf(text: string): Map<string, { sha512: string; size: number }> {
	return new Map(parseFeed(text, "fixture").files.map(file => [file.url, { sha512: file.sha512, size: file.size }]))
}

describe("parseFeed", () => {
	it("reads the Mac manifest with its prepended minimumSystemVersion and every file in order", () => {
		const feed = parseFeed(mac, "latest-mac.yml")

		expect([...feed.top]).toEqual([
			["minimumSystemVersion", "21.0.0"],
			["version", "4.0.0"],
			["files", ""],
			["path", "Filen_mac_x64.zip"],
			["sha512", "macX64Zip=="],
			["releaseDate", "2026-11-18T10:00:00.000Z"]
		])
		expect(feed.files).toEqual([
			{ url: "Filen_mac_x64.zip", sha512: "macX64Zip==", size: 100, isAdminRightsRequired: false },
			{ url: "Filen_mac_arm64.zip", sha512: "macArm64Zip==", size: 200, isAdminRightsRequired: false },
			{ url: "Filen_mac_x64.dmg", sha512: "macX64Dmg==", size: 300, isAdminRightsRequired: false },
			{ url: "Filen_mac_arm64.dmg", sha512: "macArm64Dmg==", size: 400, isAdminRightsRequired: false }
		])
	})

	it("reads isAdminRightsRequired from the Windows entry", () => {
		expect(parseFeed(win, "latest.yml").files).toEqual([
			{ url: "Filen_win.exe", sha512: "winExe==", size: 500, isAdminRightsRequired: true }
		])
	})

	it("reads the multi-file Linux manifest", () => {
		const feed = parseFeed(linux, "latest-linux.yml")

		expect(feed.files.map(file => file.url)).toEqual(["Filen_linux_x86_64.AppImage", "Filen_linux_amd64.deb", "Filen_linux_x86_64.rpm"])
		expect(feed.top.get("path")).toBe("Filen_linux_x86_64.AppImage")
	})

	it("unquotes single- and double-quoted values", () => {
		const feed = parseFeed(
			["version: '4.0.0'", "note: 'it''s'", "files:", '  - url: "Filen win.exe"', "    sha512: 'abc=='", "    size: 1", ""].join(
				"\n"
			),
			"latest.yml"
		)

		expect(feed.top.get("version")).toBe("4.0.0")
		expect(feed.top.get("note")).toBe("it's")
		expect(feed.files[0]).toMatchObject({ url: "Filen win.exe", sha512: "abc==" })
	})

	it("throws on a line outside the known shape", () => {
		expect(() => parseFeed(`${win}  nested:\n    - deep\n`, "latest.yml")).toThrow(/latest\.yml: unexpected line/)
		expect(() => parseFeed(`- stray\n${win}`, "latest.yml")).toThrow(/unexpected line "- stray"/)
	})

	it("throws when there are no files entries", () => {
		expect(() => parseFeed("version: 4.0.0\npath: Filen_win.exe\n", "latest.yml")).toThrow("latest.yml: no files entries")
	})

	it("throws when an entry lacks url, sha512 or size", () => {
		expect(() => parseFeed("version: 4.0.0\nfiles:\n  - url: a.exe\n    size: 1\n", "latest.yml")).toThrow(/lacks url, sha512 or size/)
		expect(() => parseFeed("version: 4.0.0\nfiles:\n  - url: a.exe\n    sha512: x\n    size: big\n", "latest.yml")).toThrow(
			/lacks url, sha512 or size/
		)
	})

	it("throws on a duplicated key, which clients' js-yaml refuses", () => {
		expect(() => parseFeed(`stagingPercentage: 10\n${win}stagingPercentage: 20\n`, "latest.yml")).toThrow(
			'latest.yml: duplicate key "stagingPercentage"'
		)
		expect(() => parseFeed(win.replace("    size: 500\n", "    size: 500\n    size: 501\n"), "latest.yml")).toThrow(
			'latest.yml: duplicate key "size"'
		)
	})

	it("rejects a CRLF manifest instead of reading values with a trailing carriage return", () => {
		expect(() => parseFeed(win.replaceAll("\n", "\r\n"), "latest.yml")).toThrow(/unexpected line/)
	})
})

describe("rewriteFeed", () => {
	it("keeps the exact bytes when every hash matches", () => {
		for (const text of [mac, win, linux]) {
			expect(rewriteFeed(text, hashesOf(text))).toEqual({ text, changed: [] })
		}
	})

	it("leaves entries without a file on disk untouched", () => {
		expect(rewriteFeed(linux, new Map())).toEqual({ text: linux, changed: [] })
	})

	it("rewrites only the stale entry's sha512 and size when it is not the root path", () => {
		const actual = hashesOf(mac)

		actual.set("Filen_mac_arm64.dmg", { sha512: "fresh==", size: 401 })

		const result = rewriteFeed(mac, actual)

		expect(result.changed).toEqual(["Filen_mac_arm64.dmg"])
		expect(result.text).toBe(mac.replace("macArm64Dmg==", "fresh==").replace("size: 400", "size: 401"))
		expect(parseFeed(result.text, "latest-mac.yml").top.get("sha512")).toBe("macX64Zip==")
	})

	it("rewrites the root sha512 with the entry that path names", () => {
		const actual = hashesOf(win)

		actual.set("Filen_win.exe", { sha512: "fresh==", size: 501 })

		const result = rewriteFeed(win, actual)
		const feed = parseFeed(result.text, "latest.yml")

		expect(result.changed).toEqual(["Filen_win.exe"])
		expect(result.text).toBe(win.replaceAll("winExe==", "fresh==").replace("size: 500", "size: 501"))
		expect(feed.top.get("sha512")).toBe("fresh==")
		expect(feed.files[0]).toEqual({ url: "Filen_win.exe", sha512: "fresh==", size: 501, isAdminRightsRequired: true })
	})

	it("reports a size-only change", () => {
		const actual = hashesOf(linux)

		actual.set("Filen_linux_amd64.deb", { sha512: "deb==", size: 701 })

		const result = rewriteFeed(linux, actual)

		expect(result.changed).toEqual(["Filen_linux_amd64.deb"])
		expect(result.text).toBe(linux.replace("size: 700", "size: 701"))
	})

	it("throws on a manifest it cannot parse", () => {
		expect(() => rewriteFeed("version: 4.0.0\n", new Map())).toThrow("manifest: no files entries")
	})
})

describe("appendFeedFiles", () => {
	const x64 = { url: "Filen_win_x64.exe", sha512: "winX64==", size: 510, isAdminRightsRequired: true }
	const arm64 = { url: "Filen_win_arm64.exe", sha512: "winArm64==", size: 520, isAdminRightsRequired: true }
	const perArch = [x64, arm64]

	it("appends per-architecture installers after the universal one", () => {
		const text = appendFeedFiles(win, perArch)
		const feed = parseFeed(text, "latest.yml")

		expect(feed.files.map(file => file.url)).toEqual(["Filen_win.exe", "Filen_win_x64.exe", "Filen_win_arm64.exe"])
		expect(feed.files.every(file => file.isAdminRightsRequired)).toBe(true)
		expect(feed.top.get("path")).toBe("Filen_win.exe")
		expect(feed.top.get("sha512")).toBe("winExe==")
		expect(feed.files[1]).toEqual(x64)
		expect(text).toBe(
			win.replace(
				"    isAdminRightsRequired: true\n",
				[
					"    isAdminRightsRequired: true",
					"  - url: Filen_win_x64.exe",
					"    sha512: winX64==",
					"    size: 510",
					"    isAdminRightsRequired: true",
					"  - url: Filen_win_arm64.exe",
					"    sha512: winArm64==",
					"    size: 520",
					"    isAdminRightsRequired: true",
					""
				].join("\n")
			)
		)
	})

	it("writes isAdminRightsRequired only when set", () => {
		const feed = parseFeed(appendFeedFiles(linux, [{ url: "extra.zip", sha512: "zip==", size: 1, isAdminRightsRequired: false }]), "m")

		expect(feed.files.at(-1)).toEqual({ url: "extra.zip", sha512: "zip==", size: 1, isAdminRightsRequired: false })
		expect(appendFeedFiles(linux, [{ url: "extra.zip", sha512: "zip==", size: 1, isAdminRightsRequired: false }])).not.toMatch(
			/extra\.zip\n(?:.*\n){2}\s+isAdminRightsRequired/
		)
	})

	it("refuses to list an installer twice", () => {
		expect(() => appendFeedFiles(win, [{ ...x64, url: "Filen_win.exe" }])).toThrow(/Filen_win\.exe/)
		expect(() => appendFeedFiles(win, [x64, x64])).toThrow(/Filen_win_x64\.exe/)
		expect(() => appendFeedFiles(appendFeedFiles(win, perArch), perArch)).toThrow(/Filen_win_x64\.exe/)
	})

	it("rewriteFeed keeps the appended entries' hashes in sync", () => {
		const text = appendFeedFiles(win, perArch)
		const actual = hashesOf(text)

		actual.set("Filen_win_x64.exe", { sha512: "fresh==", size: 511 })

		const result = rewriteFeed(text, actual)
		const feed = parseFeed(result.text, "latest.yml")

		expect(result.changed).toEqual(["Filen_win_x64.exe"])
		expect(result.text).toBe(text.replace("winX64==", "fresh==").replace("size: 510", "size: 511"))
		expect(feed.top.get("sha512")).toBe("winExe==")
		expect(feed.files.map(file => file.sha512)).toEqual(["winExe==", "fresh==", "winArm64=="])
	})
})

describe("stagingPercentage", () => {
	it("stagingPercentage reads the parsed top-level key", () => {
		expect(stagingPercentage(parseFeed(win, "latest.yml"), "latest.yml")).toBeNull()
		expect(stagingPercentage(parseFeed(`stagingPercentage: 25\n${win}`, "latest.yml"), "latest.yml")).toBe(25)
		expect(() => stagingPercentage(parseFeed(`stagingPercentage: 101\n${win}`, "latest.yml"), "latest.yml")).toThrow(
			'latest.yml: stagingPercentage must be an integer from 0 to 100, got "101"'
		)
	})
})

describe("summedManifests", () => {
	const hash = (char: string) => char.repeat(64)

	it("lists the manifests with their SHA-256, text or binary mode", () => {
		const sums = [`${hash("a")}  Filen_win.exe`, `${hash("b")}  latest-mac.yml`, `${hash("c")} *latest.yml`, ""].join("\n")

		expect(summedManifests(sums)).toEqual([
			{ name: "latest-mac.yml", sha256: hash("b") },
			{ name: "latest.yml", sha256: hash("c") }
		])
	})

	it("refuses another line shape or no manifest", () => {
		expect(() => summedManifests(`${hash("a")} latest.yml\n`)).toThrow(/unexpected line/)
		expect(() => summedManifests(`${hash("a")}  Filen_win.exe\n`)).toThrow(/no latest/)
	})
})

describe("rolloutRefusal", () => {
	const at = (version: string) => parseFeed(win.replace("version: 4.0.0", `version: ${version}`), "latest.yml")

	it("refuses a version the live feed does not serve", () => {
		for (const mode of ["percentage", "pause"] as const) {
			expect(rolloutRefusal(mode, "4.0.1", [at("4.0.1")], [at("4.0.2")])).toMatch(/4\.0\.2/)
		}
	})

	it("refuses manifests of another version", () => {
		expect(rolloutRefusal("percentage", "4.0.1", [at("4.0.1"), at("4.0.0")], [at("4.0.1"), at("4.0.1")])).toMatch(/4\.0\.0/)
		expect(rolloutRefusal("rollback", "4.0.1", [at("4.0.0")], [at("4.0.2")])).toMatch(/4\.0\.0/)
	})

	it("refuses a version that is not a stable release", () => {
		expect(rolloutRefusal("percentage", "4.0.1-beta.1", [at("4.0.1-beta.1")], [at("4.0.1-beta.1")])).toMatch(/4\.0\.1-beta\.1/)
	})

	it("refuses without a live copy of each", () => {
		expect(rolloutRefusal("pause", "4.0.1", [at("4.0.1"), at("4.0.1")], [at("4.0.1")])).not.toBeNull()
	})

	it("promotes only past an older live version or none", () => {
		expect(rolloutRefusal("promote", "4.0.2", [at("4.0.2")], [at("4.0.1")])).toBeNull()
		expect(rolloutRefusal("promote", "4.0.10", [at("4.0.10")], [at("4.0.9")])).toBeNull()
		expect(rolloutRefusal("promote", "4.0.2", [at("4.0.2"), at("4.0.2")], [null, null])).toBeNull()
		expect(rolloutRefusal("promote", "4.0.2", [at("4.0.2"), at("4.0.2")], [at("4.0.1"), null])).toBeNull()
		expect(rolloutRefusal("promote", "4.0.2", [at("4.0.2")], [at("4.0.2")])).toMatch(/newer/)
		expect(rolloutRefusal("promote", "4.0.1", [at("4.0.1")], [at("4.0.2")])).toMatch(/newer/)
	})

	it("refuses a missing live copy outside promote", () => {
		for (const mode of ["percentage", "pause", "rollback"] as const) {
			expect(rolloutRefusal(mode, "4.0.1", [at("4.0.1")], [null])).not.toBeNull()
		}
	})

	it("100 percent writes no key", async () => {
		expect(rolloutStaging("percentage", 100)).toBeNull()
		expect(rolloutStaging("percentage", 50)).toBe(50)
		expect(rolloutStaging("percentage", 0)).toBe(0)
		expect(rolloutStaging("pause", undefined)).toBe(0)
		expect(rolloutStaging("rollback", undefined)).toBeNull()
		expect(rolloutStaging("rollback", 100)).toBeNull()
		expect(rolloutStaging("rollback", 20)).toBe(20)
		expect(rolloutStaging("promote", undefined)).toBeNull()
		expect(rolloutStaging("promote", 20)).toBe(20)

		const dir = await mkdtemp(path.join(tmpdir(), "filen-rollout-"))

		try {
			const file = path.join(dir, "latest.yml")

			await writeFile(file, `stagingPercentage: 10\n${win}`)
			await writeFile(file, withStagingPercentage(await readFile(file, "utf8"), rolloutStaging("percentage", 100)))
			expect(await readFile(file, "utf8")).toBe(win)

			await writeFile(file, withStagingPercentage(await readFile(file, "utf8"), rolloutStaging("percentage", 50)))
			expect((await readFile(file, "utf8")).split("\n").filter(line => line.startsWith("stagingPercentage:"))).toEqual([
				"stagingPercentage: 50"
			])
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it("rollback accepts only an older version", () => {
		expect(rolloutRefusal("rollback", "4.0.1", [at("4.0.1")], [at("4.0.2")])).toBeNull()
		expect(rolloutRefusal("rollback", "4.0.2", [at("4.0.2")], [at("4.0.2")])).toMatch(/4\.0\.2/)
		expect(rolloutRefusal("rollback", "4.0.3", [at("4.0.3")], [at("4.0.2")])).toMatch(/4\.0\.2/)
		expect(rolloutRefusal("rollback", "4.0.9", [at("4.0.9")], [at("4.0.10")])).toBeNull()
		expect(rolloutRefusal("rollback", "4.0.10", [at("4.0.10")], [at("4.0.9")])).toMatch(/4\.0\.9/)
	})

	it("names the missing manifests", () => {
		expect(rolloutRefusal("pause", "4.0.1", [], [])).toBe("no local manifests")
	})

	it("compares local and live manifests apart from stagingPercentage", () => {
		const live = withVersionedFileUrls(win, "4.0.0")

		expect(sameApartFromStaging(win, `stagingPercentage: 30\n${live}`, "4.0.0")).toBe(true)
		expect(sameApartFromStaging(`stagingPercentage: 10\n${win}`, live, "4.0.0")).toBe(true)
		expect(sameApartFromStaging(win, live.replace("size: 500", "size: 501"), "4.0.0")).toBe(false)
		// The live copy names the versioned files the Worker serves; one with bare names or another version is not it.
		expect(sameApartFromStaging(win, win, "4.0.0")).toBe(false)
		expect(sameApartFromStaging(win, live, "4.0.1")).toBe(false)
	})

	it("returns null when they match", () => {
		expect(rolloutRefusal("percentage", "4.0.1", [at("4.0.1")], [at("4.0.1")])).toBeNull()
		expect(rolloutRefusal("pause", "4.0.1", [at("4.0.1"), at("4.0.1")], [at("4.0.1"), at("4.0.1")])).toBeNull()
	})
})

describe("fetchFresh", () => {
	// A server that sends the headers when `headers` is set, then never finishes the response.
	async function stalling(headers: boolean): Promise<{ server: Server; url: URL }> {
		const server = createServer((_request, response) => {
			if (headers) {
				response.writeHead(200, { "Content-Type": "text/plain" })
				response.write("partial")
			}
		})

		await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))

		return { server, url: new URL(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}/latest.yml`) }
	}

	it("aborts a request whose answer never starts", async () => {
		const { server, url } = await stalling(false)

		try {
			await expect(fetchFresh(url, 100)).rejects.toMatchObject({ name: "TimeoutError" })
		} finally {
			server.closeAllConnections()
			server.close()
		}
	})

	it("aborts a body that stops arriving", async () => {
		const { server, url } = await stalling(true)

		try {
			const response = await fetchFresh(url, 200)

			expect(response.status).toBe(200)
			await expect(response.text()).rejects.toMatchObject({ name: "TimeoutError" })
		} finally {
			server.closeAllConnections()
			server.close()
		}
	})
})
