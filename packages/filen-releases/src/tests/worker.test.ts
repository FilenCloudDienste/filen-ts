import { withVersionedFileUrls } from "../releaseFiles.ts"
import { withStagingPercentage } from "../stagingPercentage.ts"
import { afterEach, describe, expect, it, vi } from "vitest"
import { DESKTOP_POINTER_KEY } from "../layout.ts"
import { POINTER_TTL_MS, createWorker } from "../worker.ts"
import { FakeBucket } from "./fakeBucket.ts"

const ORIGIN = "https://releases.filen.io"

function setup(): {
	bucket: FakeBucket
	clock: { now: number }
	fetch: (path: string, method?: string, headers?: Record<string, string>) => Promise<Response>
} {
	const bucket = new FakeBucket()
	const clock = { now: 0 }
	const worker = createWorker(() => clock.now)

	bucket.put("desktop/releases/4.0.0/latest.yml", "version: 4.0.0\n")
	bucket.put("desktop/releases/4.0.0/Filen_win.exe", "old installer")
	bucket.put("desktop/releases/4.0.1/latest.yml", "version: 4.0.1\n")
	bucket.put("desktop/releases/4.0.1/Filen_win.exe", "installer")
	bucket.put(DESKTOP_POINTER_KEY, '{"version":"4.0.1"}\n')

	return {
		bucket,
		clock,
		fetch: (path, method = "GET", headers = {}) =>
			worker.fetch(new Request(`${ORIGIN}${path}`, { method, headers }), { RELEASES: bucket })
	}
}

function pointerGets(bucket: FakeBucket): number {
	return bucket.calls.filter(call => call === `get ${DESKTOP_POINTER_KEY}`).length
}

// Keeps the first pointer get pending until the returned function answers it with the given text.
function holdFirstPointerGet(bucket: FakeBucket): (text: string) => void {
	const get = bucket.get.bind(bucket)
	const held = Promise.withResolvers<string>()
	let first = true

	bucket.get = async (key, options) => {
		const object = await get(key, options)

		if (!first || key !== DESKTOP_POINTER_KEY || object === null) {
			return object
		}

		first = false

		return { ...object, body: new Blob([]).stream(), text: () => held.promise }
	}

	return held.resolve
}

function expectUnavailable(response: Response): void {
	expect(response.status).toBe(503)
	expect(response.headers.get("Cache-Control")).toBe("no-store")
	expect(response.headers.get("Retry-After")).toBe("60")
}

function silenceErrors(): ReturnType<typeof vi.spyOn> {
	return vi.spyOn(console, "error").mockImplementation(() => undefined)
}

describe("worker", () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("latest resolves through the pointer", async () => {
		const { fetch } = setup()

		const manifest = await fetch("/desktop/latest/latest.yml")

		expect(manifest.status).toBe(200)
		expect(manifest.headers.get("Cache-Control")).toBe("no-cache")
		expect(await manifest.text()).toBe("version: 4.0.1\n")

		const installer = await fetch("/desktop/latest/Filen_win.exe")

		expect(installer.status).toBe(302)
		expect(installer.headers.get("Location")).toBe("/desktop/releases/4.0.1/Filen_win.exe")
		expect(installer.headers.get("Cache-Control")).toBe("no-store")
		expect(installer.body).toBeNull()

		const pinned = await fetch("/desktop/releases/4.0.0/Filen_win.exe")

		expect(pinned.status).toBe(200)
		expect(pinned.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable")
		expect(await pinned.text()).toBe("old installer")

		const pinnedManifest = await fetch("/desktop/releases/4.0.1/latest.yml")

		expect(pinnedManifest.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable")
	})

	it("served manifest equals the locally staged manifest", async () => {
		const { bucket, fetch } = setup()
		const stored = withStagingPercentage("version: 4.0.1\npath: Filen_win.exe\n", 10)

		bucket.put("desktop/releases/4.0.1/latest.yml", stored, "text/yaml")
		bucket.put(DESKTOP_POINTER_KEY, '{"version":"4.0.1","stagingPercentage":50}\n')

		const staged = await fetch("/desktop/latest/latest.yml")
		const stagedBody = withStagingPercentage(withVersionedFileUrls(stored, "4.0.1"), 50)

		expect(staged.status).toBe(200)
		expect(staged.headers.get("Cache-Control")).toBe("no-cache")
		expect(staged.headers.get("Content-Type")).toBe("text/yaml")
		expect(staged.headers.get("ETag")).toBe('W/"etag-6-4.0.1-s50"')
		expect(staged.headers.get("Content-Length")).toBe(String(new TextEncoder().encode(stagedBody).byteLength))
		expect(await staged.text()).toBe(stagedBody)

		const ranged = await fetch("/desktop/latest/latest.yml", "GET", { Range: "bytes=0-3" })

		expect(ranged.status).toBe(200)
		expect(ranged.headers.get("Content-Range")).toBeNull()
		expect(await ranged.text()).toBe(stagedBody)

		const head = await fetch("/desktop/latest/latest.yml", "HEAD")

		expect(head.status).toBe(200)
		expect(head.headers.get("ETag")).toBe('W/"etag-6-4.0.1-s50"')
		expect(head.headers.get("Content-Length")).toBe(staged.headers.get("Content-Length"))
		expect(head.body).toBeNull()

		const unchanged = await fetch("/desktop/latest/latest.yml", "GET", { "If-None-Match": 'W/"etag-6-4.0.1-s50"' })

		expect(unchanged.status).toBe(304)
		expect(unchanged.headers.get("ETag")).toBe('W/"etag-6-4.0.1-s50"')
		expect(unchanged.body).toBeNull()

		// The pre-staging tag no longer matches.
		expect((await fetch("/desktop/latest/latest.yml", "GET", { "If-None-Match": '"etag-6"' })).status).toBe(200)
		expect((await fetch("/desktop/latest/latest.yml", "GET", { "If-Match": '"etag-6"' })).status).toBe(412)

		const pinned = await fetch("/desktop/releases/4.0.1/latest.yml")

		expect(pinned.headers.get("ETag")).toBe('"etag-6"')
		expect(await pinned.text()).toBe(stored)
		expect((await fetch("/desktop/latest/Filen_win.exe")).headers.get("Location")).toBe("/desktop/releases/4.0.1/Filen_win.exe")
	})

	it("served manifests point at the versioned release files", async () => {
		const { bucket, fetch } = setup()
		const stored = [
			"version: 4.0.1",
			"files:",
			"  - url: Filen_win.exe",
			"    sha512: winExe==",
			"    size: 500",
			"    blockMapSize: 1234",
			"    isAdminRightsRequired: true",
			"  - url: https://example.com/Filen_other.exe",
			"    sha512: other==",
			"    size: 7",
			"path: Filen_win.exe",
			"sha512: winExe==",
			""
		].join("\n")

		bucket.put("desktop/releases/4.0.1/latest.yml", stored)
		bucket.put(DESKTOP_POINTER_KEY, '{"version":"4.0.1","stagingPercentage":20}\n')

		const response = await fetch("/desktop/latest/latest.yml")

		expect(response.headers.get("ETag")).toBe('W/"etag-6-4.0.1-s20"')
		expect(await response.text()).toBe(
			[
				"stagingPercentage: 20",
				"version: 4.0.1",
				"files:",
				"  - url: ../releases/4.0.1/Filen_win.exe",
				"    sha512: winExe==",
				"    size: 500",
				"    blockMapSize: 1234",
				"    isAdminRightsRequired: true",
				"  - url: https://example.com/Filen_other.exe",
				"    sha512: other==",
				"    size: 7",
				"path: ../releases/4.0.1/Filen_win.exe",
				"sha512: winExe==",
				""
			].join("\n")
		)

		// The relative url resolves against the feed to the immutable copy, which the Worker serves.
		const file = new URL("../releases/4.0.1/Filen_win.exe", `${ORIGIN}/desktop/latest/`)

		expect(file.pathname).toBe("/desktop/releases/4.0.1/Filen_win.exe")
		expect(await (await fetch(file.pathname)).text()).toBe("installer")
		expect(await (await fetch("/desktop/releases/4.0.1/latest.yml")).text()).toBe(stored)
	})

	it("the manifest tag follows the pointer's version", async () => {
		const { bucket, fetch } = setup()

		bucket.put("desktop/releases/4.0.0/latest.yml", "version: 4.0.1\n")
		bucket.put(DESKTOP_POINTER_KEY, '{"version":"4.0.0"}\n')

		expect((await fetch("/desktop/latest/latest.yml")).headers.get("ETag")).toMatch(/-4\.0\.0-snone"$/)
	})

	it("a pointer without stagingPercentage serves the manifest fully rolled out", async () => {
		const { bucket, fetch } = setup()
		const stored = withStagingPercentage("version: 4.0.1\n", 10)

		bucket.put("desktop/releases/4.0.1/latest.yml", stored)

		const response = await fetch("/desktop/latest/latest.yml")
		const body = withStagingPercentage(stored, null)

		expect(response.headers.get("ETag")).toBe('W/"etag-6-4.0.1-snone"')
		expect(response.headers.get("Content-Length")).toBe(String(body.length))
		expect(await response.text()).toBe(body)
	})

	it("a 100 % pointer serves no staging key", async () => {
		const { bucket, fetch } = setup()
		const stored = withStagingPercentage("version: 4.0.1\n", 10)

		bucket.put("desktop/releases/4.0.1/latest.yml", stored)
		bucket.put(DESKTOP_POINTER_KEY, '{"version":"4.0.1","stagingPercentage":100}\n')

		const response = await fetch("/desktop/latest/latest.yml")

		expect(response.headers.get("ETag")).toBe('W/"etag-6-4.0.1-snone"')
		expect(await response.text()).toBe(withStagingPercentage(stored, null))
	})

	it("a 0 % pointer pauses the rollout", async () => {
		const { bucket, fetch } = setup()

		bucket.put(DESKTOP_POINTER_KEY, '{"version":"4.0.1","stagingPercentage":0}\n')

		const response = await fetch("/desktop/latest/latest.yml")

		expect(response.headers.get("ETag")).toBe('W/"etag-3-4.0.1-s0"')
		expect(await response.text()).toBe("stagingPercentage: 0\nversion: 4.0.1\n")
	})

	it("latest of a missing object redirects to the version, where it is a 404", async () => {
		const { bucket, fetch } = setup()
		const response = await fetch("/desktop/latest/Filen_mac.dmg")

		expect(response.status).toBe(302)
		expect(response.headers.get("Location")).toBe("/desktop/releases/4.0.1/Filen_mac.dmg")
		// The redirect reads only the pointer.
		expect(bucket.calls).toEqual([`get ${DESKTOP_POINTER_KEY}`])

		const missing = await fetch("/desktop/releases/4.0.1/Filen_mac.dmg")

		expect(missing.status).toBe(404)
		expect(missing.headers.get("Cache-Control")).toBe("no-store")
	})

	it("latest of a manifest that is not stored is a 404", async () => {
		const { fetch } = setup()
		const response = await fetch("/desktop/latest/latest-mac.yml")

		expect(response.status).toBe(404)
		expect(response.headers.get("Cache-Control")).toBe("no-store")
	})

	it("latest redirects encode the file name", async () => {
		const { fetch } = setup()
		const response = await fetch("/desktop/latest/Filen%20Setup%20%23x.exe")

		expect(response.headers.get("Location")).toBe("/desktop/releases/4.0.1/Filen%20Setup%20%23x.exe")
	})

	it("current.json is not public", async () => {
		const { bucket, fetch } = setup()

		expect((await fetch("/desktop/current.json")).status).toBe(404)
		expect(bucket.calls).toEqual([])

		// Resolves to the version directory, never to the pointer object.
		const latest = await fetch("/desktop/latest/current.json")

		expect(latest.headers.get("Location")).toBe("/desktop/releases/4.0.1/current.json")
		expect((await fetch("/desktop/releases/4.0.1/current.json")).status).toBe(404)
		expect(bucket.calls).toEqual([`get ${DESKTOP_POINTER_KEY}`, "get desktop/releases/4.0.1/current.json"])
	})

	it("latest without a pointer is 503 no-store", async () => {
		const bucket = new FakeBucket()
		const worker = createWorker(() => 0)

		bucket.put("desktop/releases/4.0.1/latest.yml", "version: 4.0.1\n")

		expectUnavailable(await worker.fetch(new Request(`${ORIGIN}/desktop/latest/latest.yml`), { RELEASES: bucket }))
		expectUnavailable(await worker.fetch(new Request(`${ORIGIN}/desktop/latest/`), { RELEASES: bucket }))
		// "Missing" is memoised too.
		expect(pointerGets(bucket)).toBe(1)
	})

	it.each(["", "{", '{"version":"4.0"}', '{"version":"4.0.1","stagingPercentage":101}'])("corrupt pointer is 503 (%j)", async text => {
		const { bucket, fetch } = setup()

		bucket.put(DESKTOP_POINTER_KEY, text)

		expectUnavailable(await fetch("/desktop/latest/Filen_win.exe"))
	})

	it("pointer memo expires after 30 s", async () => {
		const { bucket, clock, fetch } = setup()

		expect(await (await fetch("/desktop/latest/latest.yml")).text()).toBe("version: 4.0.1\n")

		bucket.put(DESKTOP_POINTER_KEY, '{"version":"4.0.0"}\n')
		clock.now = POINTER_TTL_MS - 1

		expect(await (await fetch("/desktop/latest/latest.yml")).text()).toBe("version: 4.0.1\n")
		expect(pointerGets(bucket)).toBe(1)

		clock.now = POINTER_TTL_MS

		expect(await (await fetch("/desktop/latest/latest.yml")).text()).toBe("version: 4.0.0\n")
		expect(pointerGets(bucket)).toBe(2)
	})

	it("a failed pointer read is not memoised", async () => {
		const { bucket, fetch } = setup()
		const get = bucket.get.bind(bucket)
		let fail = true

		bucket.get = async (key, options) => {
			if (fail) {
				fail = false

				throw new Error("R2 unavailable")
			}

			return get(key, options)
		}

		const logged = silenceErrors()

		expectUnavailable(await fetch("/desktop/latest/latest.yml"))
		expect(logged).toHaveBeenCalledOnce()
		expect((await fetch("/desktop/latest/latest.yml")).status).toBe(200)
	})

	it("a failed manifest read is 503 no-store", async () => {
		const { bucket, fetch } = setup()
		const get = bucket.get.bind(bucket)

		bucket.get = async (key, options) => {
			const object = await get(key, options)

			return key.endsWith("latest.yml") && object !== null && "text" in object
				? { ...object, text: () => Promise.reject(new Error("stream reset")) }
				: object
		}

		const logged = silenceErrors()

		expectUnavailable(await fetch("/desktop/latest/latest.yml"))
		expect(logged).toHaveBeenCalledOnce()
	})

	// The runtime never settles a read whose request ended, so no other request may depend on it.
	it("a pointer read that never settles does not hold up other requests", async () => {
		const { bucket, fetch } = setup()

		holdFirstPointerGet(bucket)

		void fetch("/desktop/latest/latest.yml")

		const responses = await Promise.all([fetch("/desktop/latest/latest.yml"), fetch("/desktop/latest/Filen_win.exe")])

		expect(responses.map(response => response.status)).toEqual([200, 302])
		// The first read to settle serves every later request.
		const gets = pointerGets(bucket)

		expect((await fetch("/desktop/latest/latest.yml")).status).toBe(200)
		expect(pointerGets(bucket)).toBe(gets)
	})

	it("a failed listing does not leave its pending pointer read to later requests", async () => {
		const { bucket, fetch } = setup()

		holdFirstPointerGet(bucket)
		vi.spyOn(bucket, "list").mockRejectedValueOnce(new Error("R2 unavailable"))

		const logged = silenceErrors()

		expectUnavailable(await fetch("/desktop/"))
		expect(logged).toHaveBeenCalledOnce()
		expect((await fetch("/desktop/")).status).toBe(200)
		expect((await fetch("/desktop/latest/latest.yml")).status).toBe(200)
	})

	it("a slow pointer read does not replace a newer one", async () => {
		const { bucket, clock, fetch } = setup()
		const release = holdFirstPointerGet(bucket)
		const slow = fetch("/desktop/latest/")

		bucket.put(DESKTOP_POINTER_KEY, '{"version":"4.0.0"}\n')
		clock.now = 1

		expect((await fetch("/desktop/latest/")).headers.get("Location")).toBe("/desktop/releases/4.0.0/")

		release('{"version":"4.0.1"}\n')

		expect((await slow).headers.get("Location")).toBe("/desktop/releases/4.0.1/")
		expect((await fetch("/desktop/latest/")).headers.get("Location")).toBe("/desktop/releases/4.0.0/")
	})

	it("the pointer memo's age counts from the start of the read", async () => {
		const { bucket, clock, fetch } = setup()
		const release = holdFirstPointerGet(bucket)
		const slow = fetch("/desktop/latest/")

		clock.now = POINTER_TTL_MS
		release('{"version":"4.0.0"}\n')

		expect((await slow).headers.get("Location")).toBe("/desktop/releases/4.0.0/")
		expect((await fetch("/desktop/latest/")).headers.get("Location")).toBe("/desktop/releases/4.0.1/")
	})

	it.each([
		"/desktop/latest/..%2Fcurrent.json",
		"/desktop/latest/a%2Fb",
		"/desktop/latest/a%5Cb",
		"/desktop/latest/%E0%A4%A",
		"/desktop/latest/%00",
		"/desktop/latest/a/b",
		"/desktop/releases/latest/x",
		"/desktop/releases/4.0/x",
		"/desktop/releases/4.0.1-beta.1/x",
		"/desktop/releases/4.0.1/a/b",
		"/desktop//latest/x",
		"/desktop/current.json",
		"/other",
		"//",
		"/desktop/releases//"
	])("refuses traversal and malformed segments (%s)", async path => {
		const { bucket, fetch } = setup()
		const response = await fetch(path)

		expect(response.status).toBe(404)
		expect(response.headers.get("Cache-Control")).toBe("no-store")
		expect(bucket.calls).toEqual([])
	})

	it("redirects", async () => {
		const { bucket, fetch } = setup()

		const desktop = await fetch("/desktop")

		expect(desktop.status).toBe(301)
		expect(desktop.headers.get("Location")).toBe("/desktop/")
		expect(desktop.headers.get("Cache-Control")).toBe("no-store")

		const version = await fetch("/desktop/releases/4.0.1")

		expect(version.status).toBe(301)
		expect(version.headers.get("Location")).toBe("/desktop/releases/4.0.1/")
		expect(version.headers.get("Cache-Control")).toBe("no-store")
		expect(bucket.calls).toEqual([])

		expect((await fetch("/desktop/releases/4.0")).status).toBe(404)

		const latest = await fetch("/desktop/latest/")

		expect(latest.status).toBe(302)
		expect(latest.headers.get("Location")).toBe("/desktop/releases/4.0.1/")
		expect(latest.headers.get("Cache-Control")).toBe("no-store")
	})

	it("other methods are 405", async () => {
		const { bucket, fetch } = setup()

		for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
			const response = await fetch("/desktop/latest/Filen_win.exe", method)

			expect(response.status).toBe(405)
			expect(response.headers.get("Allow")).toBe("GET, HEAD")
			expect(response.headers.get("Cache-Control")).toBe("no-store")
		}

		expect(bucket.calls).toEqual([])
	})

	it("HEAD of latest redirects as GET does", async () => {
		const { fetch } = setup()
		const response = await fetch("/desktop/latest/Filen_win.exe", "HEAD")

		expect(response.status).toBe(302)
		expect(response.headers.get("Location")).toBe("/desktop/releases/4.0.1/Filen_win.exe")
		expect(response.body).toBeNull()
	})

	it("HEAD of a release file is a 200 without a body", async () => {
		const { fetch } = setup()
		const response = await fetch("/desktop/releases/4.0.1/Filen_win.exe", "HEAD")

		expect(response.status).toBe(200)
		expect(response.headers.get("Content-Length")).toBe("9")
		expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable")
		expect(response.body).toBeNull()
	})
})

describe("index pages", () => {
	function serve(bucket: FakeBucket): (path: string, method?: string) => Promise<Response> {
		const worker = createWorker(() => 0)

		return (path, method = "GET") => worker.fetch(new Request(`${ORIGIN}${path}`, { method }), { RELEASES: bucket })
	}

	function expectIndex(response: Response): void {
		expect(response.status).toBe(200)
		expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8")
		expect(response.headers.get("Cache-Control")).toBe("public, max-age=60")
	}

	it("lists every version across pages, newest first, with latest on the pointer", async () => {
		const bucket = new FakeBucket(2)

		for (const version of ["4.0.0", "4.0.1", "4.0.2", "4.0.9", "4.0.10"]) {
			bucket.put(`desktop/releases/${version}/latest.yml`, "x")
		}

		bucket.put(DESKTOP_POINTER_KEY, '{"version":"4.0.2"}\n')

		const response = await serve(bucket)("/desktop/")
		const html = await response.text()

		expectIndex(response)

		const hrefs = [...html.matchAll(/href="\/desktop\/releases\/([^"/]+)\/"/g)].map(match => match[1])

		expect(hrefs).toEqual(["4.0.10", "4.0.9", "4.0.2", "4.0.1", "4.0.0"])
		expect(html).toContain('<tr><td><a href="/desktop/releases/4.0.2/">4.0.2/</a></td><td></td><td></td><td>latest</td></tr>')
		expect(html.match(/latest/g)).toHaveLength(1)
		expect(bucket.calls.filter(call => call.startsWith("list ")).length).toBe(3)
	})

	it("index never shows the rollout", async () => {
		const bucket = new FakeBucket()

		bucket.put("desktop/releases/4.0.0/latest.yml", "x")
		bucket.put("desktop/releases/4.0.1/latest.yml", "x")
		bucket.put(DESKTOP_POINTER_KEY, '{"version":"4.0.1","stagingPercentage":10}\n')

		const html = await (await serve(bucket)("/desktop/")).text()

		expect(html).toContain('<tr><td><a href="/desktop/releases/4.0.1/">4.0.1/</a></td><td></td><td></td><td>latest</td></tr>')
		// Every filled plain cell on the page is a note, and the only note is latest.
		expect(html.match(/<td>[^<]+<\/td>/g)).toEqual(["<td>latest</td>"])
	})

	it("without a pointer the desktop index is served without latest", async () => {
		const bucket = new FakeBucket()

		bucket.put("desktop/releases/4.0.1/latest.yml", "x")

		const response = await serve(bucket)("/desktop/")
		const html = await response.text()

		expectIndex(response)
		expect(html).toContain('href="/desktop/releases/4.0.1/"')
		expect(html).not.toContain("latest")
	})

	it("version index lists files with exact size and upload time", async () => {
		const bucket = new FakeBucket()
		const installer = "x".repeat(123_457)

		bucket.put("desktop/releases/4.0.1/latest.yml", "version: 4.0.1\n")
		bucket.put("desktop/releases/4.0.1/Filen Setup.exe", installer)
		bucket.put("desktop/releases/4.0.1/a\\b", "unservable")
		bucket.put("desktop/releases/4.0.10/latest.yml", "other")
		bucket.put("desktop/releases/4.0.2/a\\b", "unservable")

		const fetch = serve(bucket)
		const response = await fetch("/desktop/releases/4.0.1/")
		const html = await response.text()

		expectIndex(response)
		expect(html).toContain('href="/desktop/releases/4.0.1/Filen%20Setup.exe"')
		expect(html).toContain('href="/desktop/releases/4.0.1/latest.yml"')
		expect(html).not.toContain("a%5Cb")
		expect(html).not.toContain("4.0.10")
		expect(html).toContain("<td>123457</td>")
		expect(html).toContain("<td>2026-01-01T00:00:02.000Z</td>")
		expect(bucket.calls).toEqual(["list desktop/releases/4.0.1/"])

		const head = await fetch("/desktop/releases/4.0.1/", "HEAD")

		expectIndex(head)
		expect(head.body).toBeNull()

		// No servable object: an unknown version and one holding only unservable names.
		expect((await fetch("/desktop/releases/4.0.3/")).status).toBe(404)
		expect((await fetch("/desktop/releases/4.0.2/")).status).toBe(404)
	})

	it("landing page links to desktop", async () => {
		const bucket = new FakeBucket()
		const response = await serve(bucket)("/")

		expectIndex(response)
		expect(await response.text()).toContain('href="/desktop/"')
		expect(bucket.calls).toEqual([])
	})
})
