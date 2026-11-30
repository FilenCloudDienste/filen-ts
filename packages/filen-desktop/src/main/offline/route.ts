import { createReadStream } from "node:fs"
import { stat } from "node:fs/promises"
import { Readable } from "node:stream"
import { parseRange } from "@filen/shared/byteRange"
import { DESKTOP_OFFLINE_ROUTE, desktopOfflineUuidOf } from "@filen/shared/desktop"
import { isAllowedInlineContentType } from "@filen/shared/inlineContentType"
import { errorCode } from "../atomicFile.ts"

export interface OfflineRouteDeps {
	localPath(uuid: string): string | null
	missing(uuid: string): void
	// null: no such file (ENOENT/ENOTDIR).
	stat(path: string): Promise<{ size: number } | null>
	// Inclusive end.
	open(path: string, range: { start: number; end: number }): ReadableStream<Uint8Array>
}

// Every answer, refusals included: the bytes are the user's own files, never trusted as a document of the app.
const BASE_HEADERS: Readonly<Record<string, string>> = {
	"cache-control": "no-store",
	"content-security-policy": "sandbox; default-src 'none'",
	"x-content-type-options": "nosniff"
}

// Destinations that would render the bytes as a document; only subresource reads are served.
const DOCUMENT_DESTINATIONS: ReadonlySet<string> = new Set(["document", "iframe", "frame", "embed", "object"])

export function isOfflineRequest(pathname: string): boolean {
	return pathname.startsWith(DESKTOP_OFFLINE_ROUTE)
}

function answer(status: number, extra: Record<string, string> = {}, body: ReadableStream<Uint8Array> | null = null): Response {
	return new Response(body, { status, headers: { ...BASE_HEADERS, ...extra } })
}

// navigation: serve.ts's isNavigation({ method, secFetchMode, accept }) for the request.
export async function serveOffline(request: Request, deps: OfflineRouteDeps, navigation: boolean): Promise<Response> {
	if (request.method !== "GET" && request.method !== "HEAD") {
		return answer(404)
	}

	const url = new URL(request.url)
	const uuid = desktopOfflineUuidOf(url.pathname)

	if (uuid === null || navigation || DOCUMENT_DESTINATIONS.has(request.headers.get("sec-fetch-dest") ?? "")) {
		return answer(404)
	}

	const localPath = deps.localPath(uuid)

	if (localPath === null) {
		return answer(404)
	}

	const stats = await deps.stat(localPath)

	if (stats === null) {
		deps.missing(uuid)

		return answer(404)
	}

	const { size } = stats
	const type = url.searchParams.get("type")
	const typeHeaders: Record<string, string> =
		type !== null && isAllowedInlineContentType(type)
			? { "content-type": type }
			: { "content-type": "application/octet-stream", "content-disposition": "attachment" }
	const served = { ...typeHeaders, "accept-ranges": "bytes", "cross-origin-resource-policy": "same-origin" }
	const head = request.method === "HEAD"
	const rangeHeader = request.headers.get("range")

	if (rangeHeader === null) {
		const body = head || size === 0 ? null : deps.open(localPath, { start: 0, end: size - 1 })

		return answer(200, { ...served, "content-length": String(size) }, body)
	}

	const range = parseRange(rangeHeader, size)

	if (range === null) {
		return answer(416, { "content-range": `bytes */${size}` })
	}

	const { start, end } = range

	return answer(
		206,
		{ ...served, "content-length": String(end - start + 1), "content-range": `bytes ${start}-${end}/${size}` },
		head ? null : deps.open(localPath, { start, end })
	)
}

export function nodeOfflineFs(): Pick<OfflineRouteDeps, "stat" | "open"> {
	return {
		stat: async path => {
			try {
				return { size: (await stat(path)).size }
			} catch (error) {
				const code = errorCode(error)

				if (code === "ENOENT" || code === "ENOTDIR") {
					return null
				}

				throw error
			}
		},
		open: (path, range) => Readable.toWeb(createReadStream(path, range)) as ReadableStream<Uint8Array>
	}
}
