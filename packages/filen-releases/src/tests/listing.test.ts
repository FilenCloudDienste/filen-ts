import { describe, expect, it } from "vitest"
import { DESKTOP_POINTER_KEY } from "../layout.ts"
import { MAX_LIST_PAGES, compareVersionsDesc, listAll, renderIndex } from "../listing.ts"
import { createWorker } from "../worker.ts"
import { FakeBucket } from "./fakeBucket.ts"

const ORIGIN = "https://releases.filen.io"

function serve(bucket: FakeBucket): (path: string, method?: string) => Promise<Response> {
	const worker = createWorker(() => 0)

	return (path, method = "GET") => worker.fetch(new Request(`${ORIGIN}${path}`, { method }), { RELEASES: bucket })
}

function listCalls(bucket: FakeBucket): number {
	return bucket.calls.filter(call => call.startsWith("list ")).length
}

function expectIndex(response: Response): void {
	expect(response.status).toBe(200)
	expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8")
	expect(response.headers.get("Cache-Control")).toBe("public, max-age=60")
}

describe("listing", () => {
	it("compareVersionsDesc puts numeric versions newest first, then the rest", () => {
		expect(["4.0.10", "4.0.9", "junk", "4.1.0"].sort(compareVersionsDesc)).toEqual(["4.1.0", "4.0.10", "4.0.9", "junk"])
		expect(["b", "4.0.0", "a"].sort(compareVersionsDesc)).toEqual(["4.0.0", "a", "b"])
	})

	it("escapes labels and builds hrefs from encoded segments", () => {
		const html = renderIndex("<b>'x'</b>", [{ href: "/desktop/releases/4.0.1/<img onerror=x>", label: "<img onerror=x>", note: '"&"' }])

		expect(html).not.toContain("<img")
		expect(html).not.toContain("<b>")
		expect(html).toContain("&lt;img onerror=x&gt;")
		expect(html).toContain("&lt;b&gt;&#39;x&#39;&lt;/b&gt;")
		expect(html).toContain("&quot;&amp;&quot;")
		expect(html).toContain('href="/desktop/releases/4.0.1/%3Cimg%20onerror%3Dx%3E"')
	})

	it("listAll stops after MAX_LIST_PAGES pages", async () => {
		const bucket = new FakeBucket(1)

		for (let i = 0; i < MAX_LIST_PAGES + 5; i++) {
			bucket.put(`desktop/releases/4.0.${i}/latest.yml`, "x")
		}

		const listed = await listAll(bucket, "desktop/releases/")

		expect(listed.prefixes).toHaveLength(MAX_LIST_PAGES)
		expect(listCalls(bucket)).toBe(MAX_LIST_PAGES)
	})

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
		expect(html.match(/latest/g)).toHaveLength(1)
		expect(html).toMatch(/4\.0\.2\/<\/a>.*latest/s)
		expect(html.indexOf("latest")).toBeLessThan(html.indexOf("4.0.1/</a>"))
		expect(listCalls(bucket)).toBe(3)
	})

	it("index never shows the rollout", async () => {
		const bucket = new FakeBucket()

		bucket.put("desktop/releases/4.0.0/latest.yml", "x")
		bucket.put("desktop/releases/4.0.1/latest.yml", "x")
		bucket.put(DESKTOP_POINTER_KEY, '{"version":"4.0.1","stagingPercentage":10}\n')

		const html = await (await serve(bucket)("/desktop/")).text()

		expect(html).toContain("latest")
		expect(html).not.toContain("10")
		expect(html).not.toContain("%")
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

	it("latest redirects to the pointer version", async () => {
		const bucket = new FakeBucket()

		bucket.put("desktop/releases/4.0.1/latest.yml", "x")
		bucket.put(DESKTOP_POINTER_KEY, '{"version":"4.0.1"}\n')

		const response = await serve(bucket)("/desktop/latest/")

		expect(response.status).toBe(302)
		expect(response.headers.get("Location")).toBe("/desktop/releases/4.0.1/")
		expect(response.headers.get("Cache-Control")).toBe("no-store")
	})

	it("version index lists files with exact size and upload time", async () => {
		const bucket = new FakeBucket()
		const installer = "x".repeat(123_457)

		bucket.put("desktop/releases/4.0.1/latest.yml", "version: 4.0.1\n")
		bucket.put("desktop/releases/4.0.1/Filen Setup.exe", installer)
		bucket.put("desktop/releases/4.0.10/latest.yml", "other")

		const fetch = serve(bucket)
		const response = await fetch("/desktop/releases/4.0.1/")
		const html = await response.text()

		expectIndex(response)
		expect(html).toContain('href="/desktop/releases/4.0.1/Filen%20Setup.exe"')
		expect(html).toContain('href="/desktop/releases/4.0.1/latest.yml"')
		expect(html).not.toContain("4.0.10")
		expect(html).toContain("123457")
		expect(html).toContain("2026-01-01T00:00:02.000Z")
		expect(bucket.calls).toEqual(["list desktop/releases/4.0.1/"])

		const head = await fetch("/desktop/releases/4.0.1/", "HEAD")

		expectIndex(head)
		expect(head.body).toBeNull()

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
