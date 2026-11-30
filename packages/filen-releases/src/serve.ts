import { isSingleRangeSyntax, parseRange } from "@filen/shared/byteRange"
import type { ReleasesBucket, StoredObject, StoredObjectBody } from "./bucket.ts"

// Object sizes per bucket, so a ranged GET skips the head round trip after the first request in an isolate. Served
// keys are immutable release objects (a pointer rewrite names other keys), and only keys that exist are kept.
const sizes = new WeakMap<ReleasesBucket, Map<string, number>>()

function sizeMemo(bucket: ReleasesBucket): Map<string, number> {
	let memo = sizes.get(bucket)

	if (memo === undefined) {
		memo = new Map()
		sizes.set(bucket, memo)
	}

	return memo
}

// The Headers constructor's input; the node typings the package compiles against have no global HeadersInit.
type HeadersInit = ConstructorParameters<typeof Headers>[0]

export function noStore(status: number, headers?: HeadersInit): Response {
	const merged = new Headers(headers)

	merged.set("Cache-Control", "no-store")

	return new Response(null, { status, headers: merged })
}

export function notFound(): Response {
	return noStore(404)
}

function hasBody(object: StoredObjectBody | StoredObject): object is StoredObjectBody {
	return "body" in object
}

function validators(object: StoredObject, cacheControl: string): Headers {
	const headers = new Headers()

	headers.set("ETag", object.httpEtag)
	headers.set("Last-Modified", object.uploaded.toUTCString())
	headers.set("Cache-Control", cacheControl)

	return headers
}

function objectHeaders(object: StoredObject, cacheControl: string, length: number): Headers {
	const headers = new Headers()

	// May carry a stored Cache-Control; the validators below replace it.
	object.writeHttpMetadata(headers)

	if (!headers.has("Content-Type")) {
		headers.set("Content-Type", "application/octet-stream")
	}

	for (const [name, value] of validators(object, cacheControl)) {
		headers.set(name, value)
	}

	headers.set("Accept-Ranges", "bytes")
	headers.set("Content-Length", String(length))

	return headers
}

// HEAD reads metadata only, so it evaluates the 304 conditionals here (RFC 9110 §13.2.2) instead of in R2.
function headNotModified(object: StoredObject, request: Request): boolean {
	const ifNoneMatch = request.headers.get("If-None-Match")

	if (ifNoneMatch !== null) {
		return ifNoneMatch
			.split(",")
			.map(tag => tag.trim().replace(/^W\//, ""))
			.some(tag => tag === "*" || tag === object.httpEtag)
	}

	const since = Date.parse(request.headers.get("If-Modified-Since") ?? "")

	// HTTP dates have whole-second precision.
	return !Number.isNaN(since) && Math.floor(object.uploaded.getTime() / 1000) * 1000 <= since
}

async function serveHead(bucket: ReleasesBucket, key: string, request: Request, cacheControl: string): Promise<Response> {
	const object = await bucket.head(key)

	if (object === null) {
		return notFound()
	}

	sizeMemo(bucket).set(key, object.size)

	if (headNotModified(object, request)) {
		return new Response(null, { status: 304, headers: validators(object, cacheControl) })
	}

	return new Response(null, { status: 200, headers: objectHeaders(object, cacheControl, object.size) })
}

// GET or HEAD of one bucket object with a single byte range, conditionals and cache headers. Range is ignored on HEAD
// (RFC 9110 §14.2 defines it for GET only).
export async function serveObject(bucket: ReleasesBucket, key: string, request: Request, cacheControl: string): Promise<Response> {
	if (request.method === "HEAD") {
		return serveHead(bucket, key, request, cacheControl)
	}

	const memo = sizeMemo(bucket)
	const rangeHeader = request.headers.get("Range")
	let range: { start: number; end: number; size: number } | null = null

	if (rangeHeader !== null && isSingleRangeSyntax(rangeHeader)) {
		let size = memo.get(key)

		if (size === undefined) {
			const object = await bucket.head(key)

			if (object === null) {
				return notFound()
			}

			size = object.size
			memo.set(key, size)
		}

		const parsed = parseRange(rangeHeader, size)

		if (parsed === null) {
			return noStore(416, { "Content-Range": `bytes */${size}` })
		}

		range = { start: parsed.start, end: parsed.end, size }
	}

	const object = await bucket.get(
		key,
		range === null
			? { onlyIf: request.headers }
			: { range: { offset: range.start, length: range.end - range.start + 1 }, onlyIf: request.headers }
	)

	if (object === null) {
		memo.delete(key)

		return notFound()
	}

	memo.set(key, object.size)

	if (!hasBody(object)) {
		if (request.headers.has("If-None-Match") || request.headers.has("If-Modified-Since")) {
			return new Response(null, { status: 304, headers: validators(object, cacheControl) })
		}

		return noStore(412)
	}

	if (range === null) {
		return new Response(object.body, { status: 200, headers: objectHeaders(object, cacheControl, object.size) })
	}

	const headers = objectHeaders(object, cacheControl, range.end - range.start + 1)

	headers.set("Content-Range", `bytes ${range.start}-${range.end}/${range.size}`)

	return new Response(object.body, { status: 206, headers })
}
