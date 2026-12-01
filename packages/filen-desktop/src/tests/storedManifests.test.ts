import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

const script = fileURLToPath(new URL("../../scripts/storedManifests.ts", import.meta.url))
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")

let server: Server
let feedUrl: string
let dir: string
let objects: Map<string, string>

function run(version: string): Promise<{ code: number; stderr: string }> {
	return new Promise(resolve => {
		execFile(process.execPath, [script, dir, feedUrl, version], (error, _stdout, stderr) => {
			resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stderr })
		})
	})
}

beforeEach(async () => {
	objects = new Map()
	server = createServer((request, response) => {
		const body = objects.get(request.url ?? "")

		response.writeHead(body === undefined ? 404 : 200)
		response.end(body)
	})
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
	feedUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/desktop/latest/`
	dir = path.join(await mkdtemp(path.join(tmpdir(), "stored-manifests-")), "manifests")
})

afterEach(async () => {
	server.close()
	await rm(path.dirname(dir), { recursive: true, force: true })
})

function store(version: string, files: Record<string, string>, sums: Record<string, string> = files): void {
	for (const [name, body] of Object.entries(files)) {
		objects.set(`/desktop/releases/${version}/${name}`, body)
	}

	objects.set(
		`/desktop/releases/${version}/SHA256SUMS`,
		Object.entries(sums)
			.map(([name, body]) => `${sha256(body)}  ${name}\n`)
			.join("")
	)
}

describe("storedManifests", () => {
	it("downloads the version's manifests from its stored copies", async () => {
		store("4.0.1", { "Filen_win.exe": "exe", "latest.yml": "version: 4.0.1\n", "latest-mac.yml": "version: 4.0.1\n#mac\n" })

		expect((await run("4.0.1")).code).toBe(0)
		expect((await readdir(dir)).sort()).toEqual(["latest-mac.yml", "latest.yml"])
		expect(await readFile(path.join(dir, "latest-mac.yml"), "utf8")).toBe("version: 4.0.1\n#mac\n")
	})

	it("refuses a manifest that does not match the stored SHA256SUMS", async () => {
		store("4.0.1", { "latest.yml": "version: 4.0.1\n" }, { "latest.yml": "other\n" })

		const result = await run("4.0.1")

		expect(result.code).toBe(1)
		expect(result.stderr).toContain("::error::latest.yml on R2 does not match")
	})

	it("refuses a version that is not stored", async () => {
		const result = await run("4.0.2")

		expect(result.code).toBe(1)
		expect(result.stderr).toContain("HTTP 404")
	})

	it("refuses a version that is not stable", async () => {
		expect((await run("4.0.2-beta.1")).code).toBe(1)
	})
})
