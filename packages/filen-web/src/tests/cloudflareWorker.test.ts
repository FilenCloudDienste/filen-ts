import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"

// The production Worker (cloudflare/worker.ts), which Cloudflare runs on every asset miss and first for /sw/*: a page
// load gets index.html, any other miss a real 404 (never index.html, which _headers would mark immutable under
// /assets/*), and /sw/* a download that fails.

// A Workers runtime global the /sw/ answer uses, defined before the Worker module loads.
Reflect.set(
	globalThis,
	"FixedLengthStream",
	class extends TransformStream<Uint8Array, Uint8Array> {
		constructor(_length: number) {
			super()
		}
	}
)

const { default: worker } = await import("../../cloudflare/worker")

function env() {
	const fetch = vi.fn((request: Request) => Promise.resolve(new Response(`index for ${new URL(request.url).pathname}`, { status: 200 })))

	return { env: { ASSETS: { fetch } }, fetch }
}

describe("the production Worker", () => {
	it("answers a page load of an app route with index.html", async () => {
		const { env: bindings, fetch } = env()
		const response = await worker.fetch(
			new Request("https://app.example/drive/abc", { headers: { "Sec-Fetch-Mode": "navigate", Accept: "text/html" } }),
			bindings
		)

		expect(response.status).toBe(200)
		expect(await response.text()).toBe("index for /")
		expect(fetch).toHaveBeenCalledTimes(1)
	})

	it("answers a page load from a browser without Sec-Fetch-Mode by its Accept header", async () => {
		const { env: bindings } = env()
		const response = await worker.fetch(new Request("https://app.example/notes/x", { headers: { Accept: "text/html,*/*" } }), bindings)

		expect(await response.text()).toBe("index for /")
	})

	it("answers a public link with index.html for a client that sends neither Sec-Fetch-Mode nor text/html", async () => {
		for (const path of ["/f/deadbeef-0000-4000-8000-0123456789ab", "/d/deadbeef-0000-4000-8000-0123456789ab"]) {
			for (const headers of [{ Accept: "*/*" }, {}]) {
				const { env: bindings } = env()
				const response = await worker.fetch(new Request(`https://app.example${path}`, { headers }), bindings)

				expect(response.status).toBe(200)
				expect(await response.text()).toBe("index for /")
			}
		}
	})

	it("gives a public link requested as anything but a page a 404", async () => {
		const { env: bindings, fetch } = env()

		for (const init of [{ headers: { "Sec-Fetch-Mode": "cors", Accept: "*/*" } }, { method: "POST" }]) {
			const response = await worker.fetch(new Request("https://app.example/f/deadbeef-0000-4000-8000-0123456789ab", init), bindings)

			expect(response.status).toBe(404)
		}

		expect(fetch).not.toHaveBeenCalled()
	})

	it("gives a missing script or worker file a real 404, never index.html", async () => {
		const { env: bindings, fetch } = env()

		for (const headers of [{ "Sec-Fetch-Mode": "no-cors", Accept: "*/*" }, { "Sec-Fetch-Mode": "same-origin" }, { Accept: "*/*" }]) {
			const response = await worker.fetch(new Request("https://app.example/assets/gone-abc123.js", { headers }), bindings)

			expect(response.status).toBe(404)
			expect(response.headers.get("Cache-Control")).toBe("no-store")
		}

		expect(fetch).not.toHaveBeenCalled()
	})

	it("never answers a write with the app", async () => {
		const { env: bindings } = env()
		const response = await worker.fetch(
			new Request("https://app.example/drive", { method: "POST", headers: { "Sec-Fetch-Mode": "navigate", Accept: "text/html" } }),
			bindings
		)

		expect(response.status).toBe(404)
	})

	it("fails a /sw/ request that reached the server, page load or not", async () => {
		const { env: bindings, fetch } = env()
		const response = await worker.fetch(
			new Request("https://app.example/sw/download/x", { headers: { "Sec-Fetch-Mode": "navigate", Accept: "text/html" } }),
			bindings
		)

		expect(response.status).toBe(503)
		expect(fetch).not.toHaveBeenCalled()
	})

	it("serves the native apps' password autofill association as JSON", async () => {
		const { env: bindings, fetch } = env()

		for (const [path, expected] of [
			["/.well-known/apple-app-site-association", { webcredentials: { apps: ["7YTW5D2K7P.io.filen.app"] } }],
			[
				"/.well-known/assetlinks.json",
				[
					{
						relation: ["delegate_permission/common.get_login_creds"],
						target: { namespace: "android_app", package_name: "io.filen.app" }
					}
				]
			]
		] as const) {
			const response = await worker.fetch(new Request(`https://app.example${path}`, { headers: { Accept: "*/*" } }), bindings)

			expect(response.status).toBe(200)
			expect(response.headers.get("Content-Type")).toBe("application/json")
			expect(response.headers.get("Cache-Control")).toBe("public, max-age=3600")
			expect(await response.json()).toMatchObject(expected)
		}

		expect(fetch).not.toHaveBeenCalled()
	})

	// Tabs still running the previous app request these forever: an avatar that falls back to this image on every load
	// error (a missing file made that an endless 404 loop through the Worker) and a service worker poll every 15 s.
	it("serves the previous app's polled files as static assets, outside the Worker", () => {
		const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)))

		expect(read("../../public/img/fallbackAvatar.webp").subarray(8, 12).toString("latin1")).toBe("WEBP")
		// Those tabs compare the body exactly, untrimmed.
		expect(read("../../public/sw/ping").toString("utf8")).not.toBe("OK")
		const runWorkerFirst = /"run_worker_first":\s*\[([^\]]*)\]/.exec(read("../../wrangler.jsonc").toString("utf8"))?.[1] ?? ""

		expect(runWorkerFirst).toContain('"/sw/*"')
		expect(runWorkerFirst).toContain('"!/sw/ping"')
	})
})
