import { isSingleRangeSyntax, parseRange } from "@filen/shared/byteRange"
import type { ReleasesBucket, StoredObject, StoredObjectBody } from "./bucket.ts"

// The most object sizes kept per bucket; the oldest entry goes first when full.
export const SIZE_MEMO_CAP = 512

// Object sizes per bucket, so a ranged GET skips the head round trip after the first request in an isolate. Only valid
// because served keys are immutable release objects (a pointer rewrite names other keys); only keys that exist are kept.
const sizes = new WeakMap<ReleasesBucket, Map<string, number>>()

function sizeMemo(bucket: ReleasesBucket): Map<string, number> {
	let memo = sizes.get(bucket)

	if (memo === undefined) {
		memo = new Map()
		sizes.set(bucket, memo)
	}

	return memo
}

function rememberSize(memo: Map<string, number>, key: string, size: number): void {
	if (!memo.has(key) && memo.size >= SIZE_MEMO_CAP) {
		const oldest = memo.keys().next()

		if (oldest.done !== true) {
			memo.delete(oldest.value)
		}
	}

	memo.set(key, size)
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

const CONDITIONAL_HEADERS = ["If-Match", "If-Unmodified-Since", "If-None-Match", "If-Modified-Since"] as const

function entityTags(header: string): string[] {
	return header.split(",").map(tag => tag.trim())
}

// HTTP dates have whole-second precision.
function uploadedSeconds(object: StoredObject): number {
	return Math.floor(object.uploaded.getTime() / 1000) * 1000
}

// The RFC 9110 §13.2.2 precondition order for GET/HEAD: If-Match (strong), else If-Unmodified-Since, fail with 412;
// then If-None-Match (weak), else If-Modified-Since, answer 304.
function evaluatePreconditions(object: StoredObject, headers: Headers): 200 | 304 | 412 {
	const ifMatch = headers.get("If-Match")

	if (ifMatch !== null) {
		const tags = entityTags(ifMatch)

		if (!tags.includes("*") && !tags.includes(object.httpEtag)) {
			return 412
		}
	} else {
		const since = Date.parse(headers.get("If-Unmodified-Since") ?? "")

		if (!Number.isNaN(since) && uploadedSeconds(object) > since) {
			return 412
		}
	}

	const ifNoneMatch = headers.get("If-None-Match")

	if (ifNoneMatch !== null) {
		const tags = entityTags(ifNoneMatch).map(tag => tag.replace(/^W\//, ""))

		return tags.includes("*") || tags.includes(object.httpEtag) ? 304 : 200
	}

	const since = Date.parse(headers.get("If-Modified-Since") ?? "")

	return !Number.isNaN(since) && uploadedSeconds(object) <= since ? 304 : 200
}

// A response for a failed precondition, or null when the request proceeds.
function preconditionResponse(object: StoredObject, request: Request, cacheControl: string): Response | null {
	const outcome = evaluatePreconditions(object, request.headers)

	if (outcome === 304) {
		return new Response(null, { status: 304, headers: validators(object, cacheControl) })
	}

	return outcome === 412 ? noStore(412) : null
}

// The text of a manifest that the Worker derives from the stored bytes.
export async function serveDerivedText(
	bucket: ReleasesBucket,
	key: string,
	request: Request,
	cacheControl: string,
	variant: string,
	derive: (text: string) => string
): Promise<Response> {
	// One get for GET and HEAD alike: the derived length needs the text, and manifests are small.
	const object = await bucket.get(key)

	// R2 returns a body whenever no onlyIf is passed.
	if (object === null || !hasBody(object)) {
		return notFound()
	}

	// A weak tag: the bytes change with the variant while the stored object stays the same. Last-Modified is left out
	// for the same reason, so only entity tags validate.
	const etag = `W/"${object.httpEtag.replace(/^"|"$/g, "")}-${variant}"`
	const ifMatch = request.headers.get("If-Match")

	// A weak tag never strong-matches (RFC 9110 §13.1.1).
	if (ifMatch !== null && !entityTags(ifMatch).includes("*")) {
		await object.body.cancel()

		return noStore(412)
	}

	const ifNoneMatch = request.headers.get("If-None-Match")

	if (ifNoneMatch !== null) {
		const tags = entityTags(ifNoneMatch)

		if (tags.includes("*") || tags.includes(etag) || tags.includes(etag.slice(2))) {
			await object.body.cancel()

			return new Response(null, { status: 304, headers: { ETag: etag, "Cache-Control": cacheControl } })
		}
	}

	const body = new TextEncoder().encode(derive(await object.text()))
	const headers = new Headers()

	object.writeHttpMetadata(headers)

	if (!headers.has("Content-Type")) {
		headers.set("Content-Type", "application/octet-stream")
	}

	headers.set("ETag", etag)
	headers.set("Cache-Control", cacheControl)
	headers.set("Content-Length", String(body.byteLength))

	return new Response(request.method === "HEAD" ? null : body, { status: 200, headers })
}

// HEAD reads metadata only, so it evaluates the preconditions here instead of in R2.
async function serveHead(bucket: ReleasesBucket, key: string, request: Request, cacheControl: string): Promise<Response> {
	const object = await bucket.head(key)

	if (object === null) {
		return notFound()
	}

	rememberSize(sizeMemo(bucket), key, object.size)

	return (
		preconditionResponse(object, request, cacheControl) ??
		new Response(null, { status: 200, headers: objectHeaders(object, cacheControl, object.size) })
	)
}

// GET or HEAD of one bucket object with a single byte range, conditionals and cache headers. Range is ignored on HEAD
// (RFC 9110 §14.2 defines it for GET only). Preconditions come before Range (§13.2.2): R2's onlyIf evaluates them on
// the get, and an unsatisfiable range evaluates them on the head metadata before answering 416.
export async function serveObject(bucket: ReleasesBucket, key: string, request: Request, cacheControl: string): Promise<Response> {
	if (request.method === "HEAD") {
		return serveHead(bucket, key, request, cacheControl)
	}

	const memo = sizeMemo(bucket)
	const rangeHeader = request.headers.get("Range")
	let range: { start: number; end: number; size: number } | null = null

	if (rangeHeader !== null && isSingleRangeSyntax(rangeHeader)) {
		let size = memo.get(key)
		let meta: StoredObject | null = null

		if (size === undefined) {
			meta = await bucket.head(key)

			if (meta === null) {
				return notFound()
			}

			size = meta.size
			rememberSize(memo, key, size)
		}

		// parseRange matches the unit in lowercase only.
		const parsed = parseRange(`bytes=${rangeHeader.trim().slice("bytes=".length)}`, size)

		if (parsed === null) {
			// Rare: only a conditional unsatisfiable range on a memoised size costs a head here.
			if (meta === null && CONDITIONAL_HEADERS.some(name => request.headers.has(name))) {
				meta = await bucket.head(key)

				if (meta === null) {
					memo.delete(key)

					return notFound()
				}
			}

			const precondition = meta === null ? null : preconditionResponse(meta, request, cacheControl)

			return precondition ?? noStore(416, { "Content-Range": `bytes */${size}` })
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

	rememberSize(memo, key, object.size)

	if (!hasBody(object)) {
		// R2 withheld the body, so a precondition failed; the local evaluation says which status (412 before 304).
		const precondition = preconditionResponse(object, request, cacheControl)

		if (precondition !== null) {
			return precondition
		}

		return request.headers.has("If-None-Match") || request.headers.has("If-Modified-Since")
			? new Response(null, { status: 304, headers: validators(object, cacheControl) })
			: noStore(412)
	}

	if (range === null) {
		return new Response(object.body, { status: 200, headers: objectHeaders(object, cacheControl, object.size) })
	}

	const headers = objectHeaders(object, cacheControl, range.end - range.start + 1)

	// The memoised size equals object.size under the immutable-key invariant.
	headers.set("Content-Range", `bytes ${range.start}-${range.end}/${range.size}`)

	return new Response(object.body, { status: 206, headers })
}
