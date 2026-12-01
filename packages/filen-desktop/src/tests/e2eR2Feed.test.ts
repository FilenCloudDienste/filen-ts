import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { createWorker } from "@filen/releases/worker"
import { afterEach, describe, expect, it, vi } from "vitest"
import { RELEASES_WORKER_ENV, startR2Feed, type R2FeedServer, type ReleasesWorker } from "../../scripts/ci/e2e/r2Feed.ts"

const dirs: string[] = []
const servers: R2FeedServer[] = []
const MANIFEST = "version: 4.0.1\nfiles:\n  - url: Filen_mac_arm64.zip\n    size: 1000\npath: Filen_mac_arm64.zip\n"
const ZIP = Buffer.alloc(1000, 7)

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

async function start(strictRanges: boolean, worker: () => ReleasesWorker = createWorker): Promise<R2FeedServer> {
	const dir = releaseDir()
	const server = await startR2Feed({
		dir,
		version: "4.0.1",
		names: ["latest-mac.yml", "Filen_mac_arm64.zip"],
		strictRanges,
		worker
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
		expect(await response.text()).toBe(MANIFEST)
		expect(server.requests).toEqual([{ path: "latest-mac.yml", status: 200, bytes: MANIFEST.length }])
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
		const response = await fetch(`${server.url}Filen_mac_arm64.zip`, { headers: { Range: "bytes=0-99" } })

		expect(response.status).toBe(206)
		expect((await response.arrayBuffer()).byteLength).toBe(100)
		expect(server.ranges).toEqual(["bytes=0-99"])
		expect(server.requests).toEqual([{ path: "Filen_mac_arm64.zip", status: 206, bytes: 100, range: "bytes=0-99" }])
	})

	it("strict mode fails on a multi-range request", async () => {
		const strict = await start(true)
		const refused = await fetch(`${strict.url}Filen_mac_arm64.zip`, { headers: { Range: "bytes=0-1,5-6" } })

		await refused.body?.cancel()
		await expect(strict.failed).rejects.toThrow(/multi-range request bytes=0-1,5-6 for Filen_mac_arm64\.zip/)

		const log = vi.spyOn(console, "log").mockImplementation(() => undefined)
		const lenient = await start(false)
		const whole = await fetch(`${lenient.url}Filen_mac_arm64.zip`, { headers: { Range: "bytes=0-1,5-6" } })

		expect(whole.status).toBe(200)
		expect((await whole.arrayBuffer()).byteLength).toBe(1000)
		expect(lenient.ranges).toEqual(["bytes=0-1,5-6"])
		expect(log).toHaveBeenCalledWith(expect.stringContaining("multi-range request bytes=0-1,5-6"))
	})

	it("blockmaps are served", async () => {
		const server = await start(false)
		const response = await fetch(`${server.url}Filen_mac_arm64.zip.blockmap`)

		expect(response.status).toBe(200)
		expect(await response.text()).toBe("blockmap")
	})

	it("answers conditional requests from the file's validators", async () => {
		const server = await start(false)
		const first = await fetch(`${server.url}Filen_mac_arm64.zip`)

		await first.body?.cancel()

		const etag = first.headers.get("ETag") ?? ""

		expect(etag).toMatch(/^"1000-[\d.]+"$/)

		const again = await fetch(`${server.url}Filen_mac_arm64.zip`, { headers: { "If-None-Match": etag } })

		expect(again.status).toBe(304)
	})

	it("startR2Feed without a worker needs the bundle", async () => {
		vi.stubEnv(RELEASES_WORKER_ENV, "")

		await expect(startR2Feed({ dir: releaseDir(), version: "4.0.1", names: ["latest-mac.yml"], strictRanges: false })).rejects.toThrow(
			/FILEN_E2E_RELEASES_WORKER is not set/
		)
	})
})
