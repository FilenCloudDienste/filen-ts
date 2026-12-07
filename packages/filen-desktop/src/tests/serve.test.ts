import { describe, expect, it, vi } from "vitest"
import { net, protocol } from "electron"
import type { OfflineRouteDeps } from "../main/offline/route.ts"
import {
	contentTypeFor,
	createSwBypassLog,
	devServerUrl,
	registerAppProtocol,
	registerDevProxy,
	resolveRequest,
	swBypassKind
} from "../main/serve.ts"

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
		expect(resolveRequest("/sw/download/x", navigation)).toEqual({ kind: "brokenDownload", path: "/sw/download/x" })
		expect(resolveRequest("/sw/%64ownload/x", navigation)).toEqual({ kind: "brokenDownload", path: "/sw/download/x" })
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

describe("a /sw/ request that reached the shell", () => {
	it("names the route kind only", () => {
		expect(swBypassKind("/sw/download/0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d")).toBe("download")
		expect(swBypassKind("/sw/other")).toBe("other")
	})

	it("logs once a minute per kind, then the ones held back in one line when the minute ends, never the id", () => {
		vi.useFakeTimers()

		try {
			const lines: string[] = []
			let now = 0
			const logBypass = createSwBypassLog(
				line => lines.push(line),
				() => now
			)

			logBypass("/sw/download/0a1b2c3d", subresource)
			now = 30_000
			logBypass("/sw/download/0a1b2c3d", subresource)
			logBypass("/sw/download/0a1b2c3d", navigation)
			// Another kind has its own minute.
			logBypass("/sw/other", subresource)

			expect(lines).toEqual([
				"serve: a /sw/ request reached the shell, not the service worker kind=download navigation=false",
				"serve: a /sw/ request reached the shell, not the service worker kind=other navigation=false"
			])

			// The burst ended in silence: its count still comes, once its minute is over.
			vi.advanceTimersByTime(30_000)
			expect(lines.at(-1)).toBe("serve: a /sw/ request reached the shell, not the service worker kind=download: +2 more held back")

			now = 60_000
			logBypass("/sw/download/0a1b2c3d", navigation)
			expect(lines.at(-1)).toBe("serve: a /sw/ request reached the shell, not the service worker kind=download navigation=true")
			expect(lines.join("\n")).not.toContain("0a1b2c3d")
		} finally {
			vi.useRealTimers()
		}
	})

	it("hands the dev proxy's bypass the decoded path too", async () => {
		vi.mocked(protocol.handle).mockClear()

		const seen: string[] = []

		registerDevProxy("filen", "http://localhost:5173", {} as OfflineRouteDeps, path => seen.push(path))

		const handler = vi.mocked(protocol.handle).mock.calls[0]?.[1]

		await handler?.(new Request("filen://app/sw/download/a%20b", { headers: { "sec-fetch-mode": "no-cors" } }))
		expect(seen).toEqual(["/sw/download/a b"])
	})

	it("names the kind by the decoded path routing went by", async () => {
		vi.mocked(protocol.handle).mockClear()

		const seen: string[] = []

		registerAppProtocol("filen", "/dist", [], {} as OfflineRouteDeps, path => seen.push(swBypassKind(path)))

		const handler = vi.mocked(protocol.handle).mock.calls[0]?.[1]

		await handler?.(new Request("filen://app/sw/%64ownload/x", { headers: { "sec-fetch-mode": "no-cors" } }))
		expect(seen).toEqual(["download"])
	})

	it.each([
		[
			"app protocol",
			(onSwBypass: (pathname: string) => void) => registerAppProtocol("filen", "/dist", [], {} as OfflineRouteDeps, onSwBypass)
		],
		[
			"dev proxy",
			(onSwBypass: (pathname: string) => void) =>
				registerDevProxy("filen", "http://localhost:5173", {} as OfflineRouteDeps, onSwBypass)
		]
	])("%s reports it and fails the load", async (_name, register) => {
		vi.mocked(protocol.handle).mockClear()

		const seen: string[] = []

		register(pathname => seen.push(pathname))

		const handler = vi.mocked(protocol.handle).mock.calls[0]?.[1]
		const response = (await handler?.(
			new Request("filen://app/sw/download/x", { headers: { "sec-fetch-mode": "navigate" } })
		)) as Response

		expect(response.type).toBe("error")
		expect(seen).toEqual(["/sw/download/x"])
	})
})
