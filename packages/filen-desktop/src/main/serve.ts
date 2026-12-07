import { protocol, net } from "electron"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { headersFor, type HeaderRule } from "./headers.ts"
import { isOfflineRequest, serveOffline, type OfflineRouteDeps } from "./offline/route.ts"

export interface RequestInfo {
	method: string
	secFetchMode: string | null
	accept: string
}

export type Resolution =
	| { kind: "file"; relPath: string; onMissing: "index" | "notFound" }
	| { kind: "brokenDownload"; path: string }
	| { kind: "notFound" }

// The service worker owns /sw/ (filen-web src/lib/sw/protocol.ts). A request for it that reaches the shell is one
// the worker never saw; the page navigates to that URL to save, so anything but a failed load replaces the app.
const SW_PREFIX = "/sw/"

// A /sw/ request that reached main is logged by its route kind only (never the URL: its id names a registration), at
// most once per window and kind; the ones held back are counted in one line when the window ends.
const SW_BYPASS_LOG_WINDOW_MS = 60_000

export function swBypassKind(path: string): string {
	return path.startsWith(`${SW_PREFIX}download/`) ? "download" : "other"
}

// `path` is the decoded one routing went by.
export function createSwBypassLog(
	warn: (message: string) => void,
	now: () => number = Date.now
): (path: string, request: RequestInfo) => void {
	const kinds = new Map<string, { last: number; held: number; flush: ReturnType<typeof setTimeout> | null }>()

	return (path, request) => {
		const kind = swBypassKind(path)
		const at = now()
		let entry = kinds.get(kind)

		if (entry === undefined) {
			entry = { last: Number.NEGATIVE_INFINITY, held: 0, flush: null }
			kinds.set(kind, entry)
		}

		const line = `serve: a /sw/ request reached the shell, not the service worker kind=${kind}`

		if (at - entry.last < SW_BYPASS_LOG_WINDOW_MS) {
			const held = entry

			held.held++
			held.flush ??= setTimeout(
				() => {
					held.flush = null
					warn(`${line}: +${String(held.held)} more held back`)
					held.held = 0
				},
				Math.max(0, held.last + SW_BYPASS_LOG_WINDOW_MS - at)
			)

			return
		}

		entry.last = at
		warn(`${line} navigation=${String(isNavigation(request))}`)
	}
}

// Mirrors filen-web/cloudflare/worker.ts: a navigation that matches no file gets the SPA's index.html, any other
// miss a real 404, so a stale hashed asset is never answered with HTML.
export function isNavigation(request: RequestInfo): boolean {
	if (request.secFetchMode !== null) {
		return request.secFetchMode === "navigate"
	}

	return request.method === "GET" && request.accept.includes("text/html")
}

// The path a request routes by; null for one that does not decode.
function decodedPath(pathname: string): string | null {
	try {
		return decodeURIComponent(pathname)
	} catch {
		return null
	}
}

export function resolveRequest(pathname: string, request: RequestInfo): Resolution {
	if (request.method !== "GET" && request.method !== "HEAD") {
		return { kind: "notFound" }
	}

	const decoded = decodedPath(pathname)

	if (decoded === null) {
		return { kind: "notFound" }
	}

	if (decoded.split(/[/\\]/).includes("..")) {
		return { kind: "notFound" }
	}

	if (decoded.startsWith(SW_PREFIX)) {
		return { kind: "brokenDownload", path: decoded }
	}

	const relPath = decoded === "/" ? "index.html" : decoded.slice(1)

	return { kind: "file", relPath, onMissing: isNavigation(request) ? "index" : "notFound" }
}

async function fetchFile(distDir: string, relPath: string): Promise<Response | null> {
	try {
		const response = await net.fetch(pathToFileURL(path.join(distDir, relPath)).toString())

		return response.ok ? response : null
	} catch {
		return null
	}
}

// Types Chromium's file mapping does not know or does not pin: wasm is compiled only from application/wasm
// (WebAssembly.compileStreaming), and the PDF viewer's data files (character maps, Type 1 fonts, ICC profile) are
// opaque bytes.
const CONTENT_TYPES: Readonly<Record<string, string>> = {
	".wasm": "application/wasm",
	".bcmap": "application/octet-stream",
	".pfb": "application/octet-stream",
	".icc": "application/octet-stream"
}

export function contentTypeFor(relPath: string): string | null {
	return CONTENT_TYPES[path.posix.extname(relPath).toLowerCase()] ?? null
}

function withHeaders(response: Response, extra: Record<string, string>, contentType: string | null): Response {
	const headers = new Headers(response.headers)

	if (contentType !== null) {
		headers.set("content-type", contentType)
	}

	for (const [name, value] of Object.entries(extra)) {
		headers.set(name, value)
	}

	return new Response(response.body, { status: response.status, headers })
}

// Development against filen-web's Vite server (scripts/dev.ts): the page keeps the app's origin, which IPC trust and
// the storage partition are keyed on, while every request is answered by Vite with its own headers and SPA fallback.
export function devServerUrl(requestUrl: string, devOrigin: string): string | null {
	const { pathname, search } = new URL(requestUrl)

	return pathname.startsWith(SW_PREFIX) ? null : new URL(pathname + search, devOrigin).toString()
}

function requestInfo(request: Request): RequestInfo {
	return { method: request.method, secFetchMode: request.headers.get("sec-fetch-mode"), accept: request.headers.get("accept") ?? "" }
}

// Stored offline copies are main's to serve in development too: the dev server never sees them.
export function registerDevProxy(
	scheme: string,
	devOrigin: string,
	offline: OfflineRouteDeps,
	onSwBypass?: (pathname: string, request: RequestInfo) => void
): void {
	protocol.handle(scheme, request => {
		const { pathname } = new URL(request.url)

		if (isOfflineRequest(pathname)) {
			return serveOffline(request, offline, isNavigation(requestInfo(request)))
		}

		const target = devServerUrl(request.url, devOrigin)

		if (target === null) {
			onSwBypass?.(decodedPath(pathname) ?? pathname, requestInfo(request))

			return Response.error()
		}

		const headers = new Headers(request.headers)

		headers.delete("origin")

		return net.fetch(target, { method: request.method, headers, bypassCustomProtocolHandlers: true })
	})
}

export function registerAppProtocol(
	scheme: string,
	distDir: string,
	rules: readonly HeaderRule[],
	offline: OfflineRouteDeps,
	onSwBypass?: (pathname: string, request: RequestInfo) => void
): void {
	protocol.handle(scheme, async request => {
		const { pathname } = new URL(request.url)
		const info = requestInfo(request)

		if (isOfflineRequest(pathname)) {
			return serveOffline(request, offline, isNavigation(info))
		}

		const resolution = resolveRequest(pathname, info)

		if (resolution.kind === "brokenDownload") {
			onSwBypass?.(resolution.path, info)

			return Response.error()
		}

		const notFound = new Response(null, { status: 404, headers: { "cache-control": "no-store" } })

		if (resolution.kind === "notFound") {
			return notFound
		}

		const file =
			(await fetchFile(distDir, resolution.relPath)) ??
			(resolution.onMissing === "index" ? await fetchFile(distDir, "index.html") : null)

		return file === null ? notFound : withHeaders(file, headersFor(rules, pathname), contentTypeFor(resolution.relPath))
	})
}
