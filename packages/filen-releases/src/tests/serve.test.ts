import { describe, expect, it } from "vitest"
import { SIZE_MEMO_CAP, notFound, noStore, serveObject } from "../serve.ts"
import { FakeBucket } from "./fakeBucket.ts"

const KEY = "desktop/releases/4.0.1/Filen_win.exe"
const URL_ = `https://releases.filen.io/${KEY}`
const CACHE = "public, max-age=31536000, immutable"
const BYTES = Uint8Array.from({ length: 1000 }, (_, i) => i % 251)

function setup(): FakeBucket {
	const bucket = new FakeBucket()

	bucket.put(KEY, BYTES, "application/x-msdownload")

	return bucket
}

function request(headers: Record<string, string> = {}, method = "GET"): Request {
	return new Request(URL_, { method, headers })
}

async function bodyBytes(response: Response): Promise<Uint8Array> {
	return new Uint8Array(await response.arrayBuffer())
}

function expectObjectHeaders(response: Response): void {
	expect(response.headers.get("Accept-Ranges")).toBe("bytes")
	expect(response.headers.get("ETag")).toBe('"etag-1"')
	expect(response.headers.get("Last-Modified")).toBe(new Date(Date.UTC(2026, 0, 1, 0, 0, 1)).toUTCString())
	expect(response.headers.get("Cache-Control")).toBe(CACHE)
}

describe("range matrix", () => {
	it("serves the whole object without a Range", async () => {
		const bucket = setup()
		const response = await serveObject(bucket, KEY, request(), CACHE)

		expect(response.status).toBe(200)
		expect(response.headers.get("Content-Length")).toBe("1000")
		expect(response.headers.get("Content-Type")).toBe("application/x-msdownload")
		expectObjectHeaders(response)
		expect(await bodyBytes(response)).toEqual(BYTES)
	})

	it.each([
		["bytes=0-99", 0, 99],
		["bytes=-500", 500, 999],
		["bytes=900-5000", 900, 999],
		["bytes=-5000", 0, 999],
		["Bytes=0-9", 0, 9]
	])("serves %s as a 206", async (range, start, end) => {
		const bucket = setup()
		const response = await serveObject(bucket, KEY, request({ Range: range }), CACHE)

		expect(response.status).toBe(206)
		expect(response.headers.get("Content-Range")).toBe(`bytes ${start}-${end}/1000`)
		expect(response.headers.get("Content-Length")).toBe(String(end - start + 1))
		expectObjectHeaders(response)
		expect(await bodyBytes(response)).toEqual(BYTES.slice(start, end + 1))
	})

	it.each(["bytes=1000-", "bytes=-0"])("answers %s with 416", async range => {
		const bucket = setup()
		const response = await serveObject(bucket, KEY, request({ Range: range }), CACHE)

		expect(response.status).toBe(416)
		expect(response.headers.get("Content-Range")).toBe("bytes */1000")
		expect(response.headers.get("Cache-Control")).toBe("no-store")
	})

	it.each(["bytes=0-1,5-6", "bytes=-", "bytes=5-3", "bytes=abc"])("ignores %s and serves the whole object", async range => {
		const bucket = setup()
		const response = await serveObject(bucket, KEY, request({ Range: range }), CACHE)

		expect(response.status).toBe(200)
		expect(response.headers.get("Content-Range")).toBeNull()
		expect(response.headers.get("Content-Length")).toBe("1000")
		expectObjectHeaders(response)
		expect(await bodyBytes(response)).toEqual(BYTES)
	})
})

describe("conditionals", () => {
	it("if-none-match returns 304", async () => {
		const bucket = setup()
		const response = await serveObject(bucket, KEY, request({ "If-None-Match": '"etag-1"' }), CACHE)

		expect(response.status).toBe(304)
		expect(response.body).toBeNull()
		expect(response.headers.get("ETag")).toBe('"etag-1"')
		expect(response.headers.get("Cache-Control")).toBe(CACHE)
	})

	it("if-none-match with a ranged request returns 304", async () => {
		const bucket = setup()
		const response = await serveObject(bucket, KEY, request({ "If-None-Match": '"etag-1"', Range: "bytes=0-9" }), CACHE)

		expect(response.status).toBe(304)
		expect(response.body).toBeNull()
	})

	it("if-modified-since at the upload time returns 304", async () => {
		const bucket = setup()
		const since = new Date(Date.UTC(2026, 0, 1, 0, 0, 1)).toUTCString()
		const response = await serveObject(bucket, KEY, request({ "If-Modified-Since": since }), CACHE)

		expect(response.status).toBe(304)
	})

	it("a stale if-none-match serves the object", async () => {
		const bucket = setup()
		const response = await serveObject(bucket, KEY, request({ "If-None-Match": '"etag-0"' }), CACHE)

		expect(response.status).toBe(200)
		expect(await bodyBytes(response)).toEqual(BYTES)
	})

	it("a failed if-match returns 412", async () => {
		const bucket = setup()
		const response = await serveObject(bucket, KEY, request({ "If-Match": '"etag-0"' }), CACHE)

		expect(response.status).toBe(412)
		expect(response.headers.get("Cache-Control")).toBe("no-store")
	})
})

describe("precondition order", () => {
	it("a failed if-match wins over a matching if-none-match", async () => {
		const bucket = setup()
		const response = await serveObject(bucket, KEY, request({ "If-Match": '"etag-0"', "If-None-Match": '"etag-1"' }), CACHE)

		expect(response.status).toBe(412)
		expect(response.headers.get("Cache-Control")).toBe("no-store")
	})

	it("a matching if-none-match on an unsatisfiable range returns 304", async () => {
		const bucket = setup()
		const response = await serveObject(bucket, KEY, request({ "If-None-Match": '"etag-1"', Range: "bytes=5000-" }), CACHE)

		expect(response.status).toBe(304)
		expect(response.headers.get("ETag")).toBe('"etag-1"')
	})

	it("a memoised size still evaluates preconditions before 416", async () => {
		const bucket = setup()

		await (await serveObject(bucket, KEY, request({ Range: "bytes=0-9" }), CACHE)).arrayBuffer()

		const response = await serveObject(bucket, KEY, request({ "If-Match": '"etag-0"', Range: "bytes=5000-" }), CACHE)

		expect(response.status).toBe(412)
		expect(bucket.calls).toEqual([`head ${KEY}`, `get ${KEY}`, `head ${KEY}`])
	})

	it("an unconditional unsatisfiable range on a memoised size needs no request", async () => {
		const bucket = setup()

		await (await serveObject(bucket, KEY, request({ Range: "bytes=0-9" }), CACHE)).arrayBuffer()

		const response = await serveObject(bucket, KEY, request({ Range: "bytes=5000-" }), CACHE)

		expect(response.status).toBe(416)
		expect(bucket.calls).toEqual([`head ${KEY}`, `get ${KEY}`])
	})
})

describe("HEAD", () => {
	it("answers with the headers and no body, from head alone", async () => {
		const bucket = setup()
		const response = await serveObject(bucket, KEY, request({}, "HEAD"), CACHE)

		expect(response.status).toBe(200)
		expect(response.body).toBeNull()
		expect(response.headers.get("Content-Length")).toBe("1000")
		expect(response.headers.get("Content-Type")).toBe("application/x-msdownload")
		expectObjectHeaders(response)
		expect(bucket.calls).toEqual([`head ${KEY}`])
	})

	it("answers a matching if-none-match with 304", async () => {
		const bucket = setup()
		const response = await serveObject(bucket, KEY, request({ "If-None-Match": '"etag-1"' }, "HEAD"), CACHE)

		expect(response.status).toBe(304)
		expect(response.headers.get("ETag")).toBe('"etag-1"')
	})

	it("answers a failed if-match with 412", async () => {
		const bucket = setup()
		const response = await serveObject(bucket, KEY, request({ "If-Match": '"etag-0"' }, "HEAD"), CACHE)

		expect(response.status).toBe(412)
		expect(response.headers.get("Cache-Control")).toBe("no-store")
	})
})

describe("missing objects", () => {
	it.each(["GET", "HEAD"])("%s of a missing key is a 404 no-store", async method => {
		const bucket = new FakeBucket()
		const response = await serveObject(bucket, KEY, request({}, method), CACHE)

		expect(response.status).toBe(404)
		expect(response.headers.get("Cache-Control")).toBe("no-store")
	})

	it("a ranged GET of a missing key is a 404 no-store", async () => {
		const bucket = new FakeBucket()
		const response = await serveObject(bucket, KEY, request({ Range: "bytes=0-9" }), CACHE)

		expect(response.status).toBe(404)
		expect(response.headers.get("Cache-Control")).toBe("no-store")
	})
})

describe("size memo", () => {
	it("two ranged GETs on one key log one head", async () => {
		const bucket = setup()

		await (await serveObject(bucket, KEY, request({ Range: "bytes=0-9" }), CACHE)).arrayBuffer()
		await (await serveObject(bucket, KEY, request({ Range: "bytes=10-19" }), CACHE)).arrayBuffer()

		expect(bucket.calls.filter(call => call.startsWith("head "))).toEqual([`head ${KEY}`])
	})

	it("a full GET fills the memo for later ranged GETs", async () => {
		const bucket = setup()

		await (await serveObject(bucket, KEY, request(), CACHE)).arrayBuffer()
		await (await serveObject(bucket, KEY, request({ Range: "bytes=0-9" }), CACHE)).arrayBuffer()

		expect(bucket.calls).toEqual([`get ${KEY}`, `get ${KEY}`])
	})
})

describe("size memo cap", () => {
	it(`keeps at most ${SIZE_MEMO_CAP} sizes and evicts the oldest`, async () => {
		const bucket = new FakeBucket()
		const keys = Array.from({ length: SIZE_MEMO_CAP + 1 }, (_, i) => `desktop/releases/4.0.1/file-${i}`)

		for (const key of keys) {
			bucket.put(key, "0123456789")
			await serveObject(bucket, key, request({}, "HEAD"), CACHE)
		}

		bucket.calls.length = 0

		const newest = keys[SIZE_MEMO_CAP] ?? ""
		const oldest = keys[0] ?? ""

		await (await serveObject(bucket, newest, request({ Range: "bytes=0-0" }), CACHE)).arrayBuffer()
		await (await serveObject(bucket, oldest, request({ Range: "bytes=0-0" }), CACHE)).arrayBuffer()

		expect(SIZE_MEMO_CAP).toBe(512)
		expect(bucket.calls).toEqual([`get ${newest}`, `head ${oldest}`, `get ${oldest}`])
	})
})

describe("error responses", () => {
	it("notFound is a no-store 404", () => {
		const response = notFound()

		expect(response.status).toBe(404)
		expect(response.headers.get("Cache-Control")).toBe("no-store")
	})

	it("noStore keeps the given headers", () => {
		const response = noStore(405, { Allow: "GET, HEAD" })

		expect(response.status).toBe(405)
		expect(response.headers.get("Allow")).toBe("GET, HEAD")
		expect(response.headers.get("Cache-Control")).toBe("no-store")
	})
})
