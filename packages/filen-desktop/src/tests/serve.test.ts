import { describe, expect, it, vi } from "vitest"
import { net, protocol } from "electron"
import type { OfflineRouteDeps } from "../main/offline/route.ts"
import { contentTypeFor, devServerUrl, registerAppProtocol, registerDevProxy, resolveRequest } from "../main/serve.ts"

vi.mock("electron", () => ({ protocol: { handle: vi.fn() }, net: { fetch: vi.fn() } }))

const navigation = { method: "GET", secFetchMode: "navigate", accept: "text/html" }
const subresource = { method: "GET", secFetchMode: "no-cors", accept: "*/*" }

describe("resolveRequest", () => {
	it("serves index.html for the root", () => {
		expect(resolveRequest("/", navigation)).toEqual({ kind: "file", relPath: "index.html", onMissing: "index" })
	})

	it("falls back to index.html for a deep-link navigation", () => {
		expect(resolveRequest("/drive/abc", navigation)).toEqual({ kind: "file", relPath: "drive/abc", onMissing: "index" })
	})

	it("treats a GET without Sec-Fetch-Mode that accepts HTML as a navigation", () => {
		expect(resolveRequest("/notes", { method: "GET", secFetchMode: null, accept: "text/html,*/*" })).toMatchObject({
			onMissing: "index"
		})
	})

	it("404s a missing asset instead of answering with HTML", () => {
		expect(resolveRequest("/assets/old-123.js", subresource)).toEqual({
			kind: "file",
			relPath: "assets/old-123.js",
			onMissing: "notFound"
		})
	})

	it("fails a download the service worker never saw", () => {
		expect(resolveRequest("/sw/download/x", navigation)).toEqual({ kind: "brokenDownload" })
	})

	it.each(["/../../etc/passwd", "/%2e%2e/%2e%2e/etc/passwd", "/assets/..%2f..%2fsecret", "/%E0%A4%A"])("refuses %s", pathname => {
		expect(resolveRequest(pathname, subresource)).toEqual({ kind: "notFound" })
	})

	it("refuses methods other than GET and HEAD", () => {
		expect(resolveRequest("/", { ...navigation, method: "POST" })).toEqual({ kind: "notFound" })
	})
})

describe("devServerUrl", () => {
	it("maps the app's path and query onto the dev server", () => {
		expect(devServerUrl("filen://app/src/main.tsx?t=1", "http://localhost:5173")).toBe("http://localhost:5173/src/main.tsx?t=1")
		expect(devServerUrl("filen://app/", "http://localhost:5173")).toBe("http://localhost:5173/")
	})

	it("fails a download the service worker never saw", () => {
		expect(devServerUrl("filen://app/sw/download/abc", "http://localhost:5173")).toBeNull()
	})
})

describe("contentTypeFor", () => {
	it("pins wasm and the PDF viewer's data files", () => {
		expect(contentTypeFor("assets/pdfjs-6.4.299/wasm/openjpeg.wasm")).toBe("application/wasm")
		expect(contentTypeFor("assets/pdfjs-6.4.299/cmaps/UniJIS-UTF16-H.bcmap")).toBe("application/octet-stream")
		expect(contentTypeFor("assets/pdfjs-6.4.299/standard_fonts/FoxitSerif.pfb")).toBe("application/octet-stream")
		expect(contentTypeFor("assets/pdfjs-6.4.299/iccs/CGATS001Compat-v2-micro.icc")).toBe("application/octet-stream")
	})

	it("leaves every other type to Chromium's own mapping", () => {
		expect(contentTypeFor("assets/index-abc.js")).toBeNull()
		expect(contentTypeFor("index.html")).toBeNull()
	})
})

describe("the offline route in both handlers", () => {
	const uuid = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"

	function offlineDeps(): OfflineRouteDeps & { opened: string[] } {
		const opened: string[] = []

		return {
			opened,
			localPath: id => (id === uuid ? `/store/${id}` : null),
			missing: () => undefined,
			stat: () => Promise.resolve({ size: 3 }),
			open: path => {
				opened.push(path)

				return new ReadableStream<Uint8Array>({
					start: controller => {
						controller.enqueue(new TextEncoder().encode("abc"))
						controller.close()
					}
				})
			}
		}
	}

	function handlerOf(register: (deps: OfflineRouteDeps) => void, deps: OfflineRouteDeps): (request: Request) => Promise<Response> {
		vi.mocked(protocol.handle).mockClear()
		register(deps)

		const handler = vi.mocked(protocol.handle).mock.calls[0]?.[1]

		if (handler === undefined) {
			throw new Error("no handler registered")
		}

		return async request => handler(request) as Promise<Response>
	}

	it.each([
		["app protocol", (deps: OfflineRouteDeps) => registerAppProtocol("filen", "/dist", [], deps)],
		["dev proxy", (deps: OfflineRouteDeps) => registerDevProxy("filen", "http://localhost:5173", deps)]
	])("%s serves a subresource and refuses navigations", async (_name, register) => {
		const deps = offlineDeps()
		const handle = handlerOf(register, deps)
		const url = `filen://app/__offline/${uuid}`

		const served = await handle(new Request(url, { headers: { "sec-fetch-mode": "no-cors", "sec-fetch-dest": "video" } }))

		expect(served.status).toBe(200)
		expect(await served.text()).toBe("abc")

		const navigate = await handle(new Request(url, { headers: { "sec-fetch-mode": "navigate" } }))
		const htmlAccept = await handle(new Request(url, { headers: { accept: "text/html,*/*" } }))

		expect(navigate.status).toBe(404)
		expect(htmlAccept.status).toBe(404)
		expect(navigate.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'")
		expect(deps.opened).toHaveLength(1)
		expect(net.fetch).not.toHaveBeenCalled()
	})
})
