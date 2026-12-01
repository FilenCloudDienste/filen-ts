import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { withVersionedFileUrls } from "@filen/releases/releaseFiles"
import { createWorker } from "@filen/releases/worker"
import type { UpdateInfo } from "electron-updater"
import { Provider, resolveFiles } from "electron-updater/out/providers/Provider.js"
import { afterEach, describe, expect, it, vi } from "vitest"
import { parseFeed } from "../../scripts/feed.ts"
import { RELEASES_WORKER_ENV, startR2Feed, type R2FeedServer, type ReleasesWorker } from "../../scripts/ci/e2e/r2Feed.ts"

const dirs: string[] = []
const servers: R2FeedServer[] = []
const ZIP = Buffer.alloc(1000, 7)
const ZIP_SHA512 = createHash("sha512").update(ZIP).digest("base64")
const MANIFEST = `version: 4.0.1\nfiles:\n  - url: Filen_mac_arm64.zip\n    sha512: ${ZIP_SHA512}\n    size: 1000\npath: Filen_mac_arm64.zip\nsha512: ${ZIP_SHA512}\n`
const SERVED = withVersionedFileUrls(MANIFEST, "4.0.1")
const ZIP_PATH = "/desktop/releases/4.0.1/Filen_mac_arm64.zip"

afterEach(async () => {
	for (const server of servers.splice(0)) {
		await server.close()
	}

	for (const dir of dirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true })
	}
})

function releaseDir(): string {
	const dir = mkdtempSync(path.join(os.tmpdir(), "filen-e2e-r2-"))

	dirs.push(dir)
	writeFileSync(path.join(dir, "Filen_mac_arm64.zip"), ZIP)
	writeFileSync(path.join(dir, "Filen_mac_arm64.zip.blockmap"), "blockmap")
	writeFileSync(path.join(dir, "latest-mac.yml"), MANIFEST)

	return dir
}

async function start(
	strictRanges: boolean,
	worker: () => ReleasesWorker = createWorker,
	previous?: { dir: string; version: string }
): Promise<R2FeedServer> {
	const dir = releaseDir()
	const server = await startR2Feed({
		dir,
		version: "4.0.1",
		names: ["latest-mac.yml", "Filen_mac_arm64.zip"],
		strictRanges,
		worker,
		...(previous === undefined ? {} : { previous })
	})

	servers.push(server)

	return server
}

describe("e2e R2 feed", () => {
	it("503 before the pointer, then serves through the Worker", async () => {
		const seen: string[] = []
		const server = await start(false, () => {
			const worker = createWorker()

			return {
				fetch: async (request, env) => {
					const response = await worker.fetch(request, env)

					seen.push(`${new URL(request.url).pathname} ${String(response.status)}`)

					return response
				}
			}
		})

		expect(seen).toEqual(["/desktop/latest/latest.yml 503"])
		expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/desktop\/latest\/$/)

		const response = await fetch(`${server.url}latest-mac.yml`)

		expect(response.status).toBe(200)
		expect(await response.text()).toBe(SERVED)
		expect(server.requests).toEqual([{ path: "latest-mac.yml", status: 200, bytes: SERVED.length }])
		expect(server.releasePath).toBe("/desktop/releases/4.0.1/")
	})

	it("refuses to start when the Worker serves before the pointer", async () => {
		const dir = releaseDir()

		await expect(
			startR2Feed({
				dir,
				version: "4.0.1",
				names: ["latest-mac.yml"],
				strictRanges: false,
				worker: () => ({ fetch: async () => new Response("x", { status: 200 }) })
			})
		).rejects.toThrow(/expected 503/)
	})

	it("single ranges pass", async () => {
		const server = await start(true)
		const response = await fetch(new URL("../releases/4.0.1/Filen_mac_arm64.zip", server.url), { headers: { Range: "bytes=0-99" } })

		expect(response.status).toBe(206)
		expect((await response.arrayBuffer()).byteLength).toBe(100)
		expect(server.ranges).toEqual(["bytes=0-99"])
		expect(server.requests).toEqual([
			{ path: "/desktop/releases/4.0.1/Filen_mac_arm64.zip", status: 206, bytes: 100, range: "bytes=0-99" }
		])
	})

	it("strict mode fails on a multi-range request", async () => {
		const strict = await start(true)
		const refused = await fetch(new URL(ZIP_PATH, strict.url), { headers: { Range: "bytes=0-1,5-6" } })

		await refused.body?.cancel()
		await expect(strict.failed).rejects.toThrow(
			/multi-range request bytes=0-1,5-6 for \/desktop\/releases\/4\.0\.1\/Filen_mac_arm64\.zip/
		)

		const log = vi.spyOn(console, "log").mockImplementation(() => undefined)
		const lenient = await start(false)
		const whole = await fetch(new URL(ZIP_PATH, lenient.url), { headers: { Range: "bytes=0-1,5-6" } })

		expect(whole.status).toBe(200)
		expect((await whole.arrayBuffer()).byteLength).toBe(1000)
		expect(lenient.ranges).toEqual(["bytes=0-1,5-6"])
		expect(log).toHaveBeenCalledWith(expect.stringContaining("multi-range request bytes=0-1,5-6"))
	})

	it("blockmaps are served", async () => {
		const server = await start(false)
		const response = await fetch(new URL(`${ZIP_PATH}.blockmap`, server.url))

		expect(response.status).toBe(200)
		expect(await response.text()).toBe("blockmap")
	})

	it("redirects a file under latest/ to the version's copy", async () => {
		const server = await start(false)
		const response = await fetch(`${server.url}Filen_mac_arm64.zip`, { redirect: "manual" })

		expect(response.status).toBe(302)
		expect(response.headers.get("Location")).toBe(ZIP_PATH)
		expect(server.requests).toEqual([{ path: "Filen_mac_arm64.zip", status: 302, bytes: 0 }])
	})

	it("lists a version that is not stored as empty, as R2 does", async () => {
		const server = await start(false)
		const response = await fetch(new URL("/desktop/releases/9.9.9/", server.url))

		expect(response.status).toBe(404)
	})

	it("records a request whose path is not valid percent-encoding", async () => {
		const server = await start(false)
		const response = await fetch(`${server.url}%E0%A4%A`)

		expect(response.status).toBe(404)
		expect(server.requests).toEqual([{ path: "%E0%A4%A", status: 404, bytes: 0 }])
	})

	it("answers conditional requests from the file's validators", async () => {
		const server = await start(false)
		const first = await fetch(new URL(ZIP_PATH, server.url))

		await first.body?.cancel()

		const etag = first.headers.get("ETag") ?? ""

		expect(etag).toMatch(/^"1000-[\d.]+"$/)

		const again = await fetch(new URL(ZIP_PATH, server.url), { headers: { "If-None-Match": etag } })

		expect(again.status).toBe(304)
	})

	it("the updater resolves the served urls to the versioned files and the installed version's blockmap", async () => {
		const previous = mkdtempSync(path.join(os.tmpdir(), "filen-e2e-r2-prev-"))

		dirs.push(previous)
		writeFileSync(path.join(previous, "Filen_mac_arm64.zip.blockmap"), "old blockmap")
		writeFileSync(path.join(previous, "Filen_mac_arm64.zip"), "not stored")

		const server = await start(false, createWorker, { dir: previous, version: "4.0.0" })
		const served = await (await fetch(`${server.url}latest-mac.yml`)).text()
		const feed = parseFeed(served, "latest-mac.yml")
		const info: UpdateInfo = {
			version: feed.top.get("version") ?? "",
			files: feed.files.map(file => ({ url: file.url, sha512: file.sha512, size: file.size })),
			path: feed.top.get("path") ?? "",
			sha512: feed.top.get("sha512") ?? "",
			releaseDate: ""
		}
		const [file] = resolveFiles(info, new URL(server.url))

		expect(file?.url.pathname).toBe("/desktop/releases/4.0.1/Filen_mac_arm64.zip")
		// The cached update keeps the bare name (AppUpdater's getCacheUpdateFileName).
		expect(path.basename(decodeURIComponent(file?.url.pathname ?? ""))).toBe("Filen_mac_arm64.zip")

		const [oldBlockmap, newBlockmap] = await Provider.prototype.getBlockMapFiles.call(
			null,
			file?.url ?? new URL(server.url),
			"4.0.0",
			"4.0.1"
		)

		expect(oldBlockmap?.pathname).toBe("/desktop/releases/4.0.0/Filen_mac_arm64.zip.blockmap")
		expect(newBlockmap?.pathname).toBe("/desktop/releases/4.0.1/Filen_mac_arm64.zip.blockmap")
		expect(await (await fetch(oldBlockmap ?? "")).text()).toBe("old blockmap")
		expect(await (await fetch(newBlockmap ?? "")).text()).toBe("blockmap")
		// Only the installed release's blockmaps are stored beside it.
		expect((await fetch(new URL("/desktop/releases/4.0.0/Filen_mac_arm64.zip", server.url))).status).toBe(404)
	})

	it("refuses to store the installed release over the served one", async () => {
		const previous = mkdtempSync(path.join(os.tmpdir(), "filen-e2e-r2-prev-"))

		dirs.push(previous)

		await expect(start(false, createWorker, { dir: previous, version: "4.0.1" })).rejects.toThrow(/cannot be stored beside 4\.0\.1/)
	})

	it("verifyFeed reads the Worker's feed back", async () => {
		const server = await start(false)
		const local = mkdtempSync(path.join(os.tmpdir(), "filen-e2e-r2-verify-"))

		dirs.push(local)
		writeFileSync(path.join(local, "latest-mac.yml"), MANIFEST)

		const { stdout } = await promisify(execFile)(process.execPath, [
			path.join(import.meta.dirname, "../../scripts/verifyFeed.ts"),
			local,
			server.url
		])

		expect(stdout).toContain("latest-mac.yml: published copy matches")
		expect(stdout).toContain("../releases/4.0.1/Filen_mac_arm64.zip: served copy matches (1000 bytes)")
		expect(server.requests.map(request => `${String(request.status)} ${request.path}`)).toEqual([
			"200 latest-mac.yml",
			"200 /desktop/releases/4.0.1/Filen_mac_arm64.zip"
		])
	})

	it("serves a pointer rewrite at the next request, staging percentage and a re-versioned copy included", async () => {
		const server = await start(false)
		const manifest = async () => (await fetch(`${server.url}latest-mac.yml`)).text()

		expect(await manifest()).toBe(SERVED)

		server.setPointer({ version: "4.0.1", stagingPercentage: 0 })
		expect(await manifest()).toBe(`stagingPercentage: 0\n${SERVED}`)

		server.setPointer({ version: "4.0.1", stagingPercentage: 50 })
		expect(await manifest()).toBe(`stagingPercentage: 50\n${SERVED}`)

		server.setPointer({ version: "4.0.1" })
		expect(await manifest()).toBe(SERVED)

		server.storeCopy("4.0.2")
		server.setPointer({ version: "4.0.2" })

		const copy = await manifest()

		expect(copy).toBe(withVersionedFileUrls(MANIFEST.replace("version: 4.0.1", "version: 4.0.2"), "4.0.2"))
		expect(Buffer.from(await (await fetch(new URL("/desktop/releases/4.0.2/Filen_mac_arm64.zip", server.url))).arrayBuffer())).toEqual(
			ZIP
		)
		expect(() => {
			server.storeCopy("4.0.2")
		}).toThrow(/cannot be stored/)
		expect(() => {
			server.setPointer({ version: "4.0.9" })
		}).toThrow(/not stored/)
		expect(() => {
			server.setPointer({ version: "4.0.1", stagingPercentage: 101 })
		}).toThrow(/stagingPercentage/)
	})

	it("startR2Feed without a worker needs the bundle", async () => {
		vi.stubEnv(RELEASES_WORKER_ENV, "")

		await expect(startR2Feed({ dir: releaseDir(), version: "4.0.1", names: ["latest-mac.yml"], strictRanges: false })).rejects.toThrow(
			/FILEN_E2E_RELEASES_WORKER is not set/
		)
	})
})
