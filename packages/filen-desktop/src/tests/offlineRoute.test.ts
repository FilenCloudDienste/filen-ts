import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, test, vi } from "vitest"
import { isOfflineRequest, nodeOfflineFs, serveOffline, type OfflineRouteDeps } from "../main/offline/route.ts"

const UUID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
const OTHER = "11111111-2222-4333-8444-555555555555"
const EMPTY = "22222222-3333-4444-8555-666666666666"
const GONE = "33333333-4444-4555-8666-777777777777"

function fakeDeps(): OfflineRouteDeps & { missing: ReturnType<typeof vi.fn<(uuid: string) => void>>; opened: string[]; statted: string[] } {
	const files = new Map<string, Uint8Array>([
		[`/store/${UUID}`, new TextEncoder().encode("0123456789")],
		[`/store/${EMPTY}`, new Uint8Array(0)]
	])
	const opened: string[] = []
	const statted: string[] = []

	return {
		opened,
		statted,
		localPath: uuid => (uuid === UUID || uuid === EMPTY || uuid === GONE ? `/store/${uuid}` : null),
		missing: vi.fn<(uuid: string) => void>(),
		stat: path => {
			statted.push(path)

			const bytes = files.get(path)

			return Promise.resolve(bytes === undefined ? null : { size: bytes.byteLength })
		},
		open: (path, range) => {
			opened.push(path)

			const bytes = files.get(path) ?? new Uint8Array(0)

			return new ReadableStream<Uint8Array>({
				start: controller => {
					controller.enqueue(bytes.slice(range.start, range.end + 1))
					controller.close()
				}
			})
		}
	}
}

function request(path: string, init: { method?: string; headers?: Record<string, string> } = {}): Request {
	return new Request(`filen://app${path}`, {
		method: init.method ?? "GET",
		headers: { "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image", ...init.headers }
	})
}

function expectSecured(response: Response): void {
	expect(response.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'")
	expect(response.headers.get("x-content-type-options")).toBe("nosniff")
	expect(response.headers.get("cross-origin-resource-policy")).toBe("same-origin")
	expect(response.headers.get("cache-control")).toBe("no-store")
	expect(response.headers.get("accept-ranges")).toBe("bytes")
}

describe("serveOffline", () => {
	test("a stored uuid is served whole with the allowlisted type", async () => {
		const deps = fakeDeps()
		const response = await serveOffline(request(`/__offline/${UUID}?type=video%2Fmp4`), deps, false)

		expect(response.status).toBe(200)
		expect(response.headers.get("content-type")).toBe("video/mp4")
		expect(response.headers.get("content-length")).toBe("10")
		expect(response.headers.get("content-disposition")).toBeNull()
		expectSecured(response)
		expect(await response.text()).toBe("0123456789")
	})

	test("a range is served as 206 with its content-range", async () => {
		const response = await serveOffline(request(`/__offline/${UUID}`, { headers: { range: "bytes=2-5" } }), fakeDeps(), false)

		expect(response.status).toBe(206)
		expect(response.headers.get("content-range")).toBe("bytes 2-5/10")
		expect(response.headers.get("content-length")).toBe("4")
		expectSecured(response)
		expect(await response.text()).toBe("2345")
	})

	test("range answers match the service worker's", async () => {
		const ranged = async (uuid: string, range: string) =>
			serveOffline(request(`/__offline/${uuid}`, { headers: { range } }), fakeDeps(), false)

		const suffix = await ranged(UUID, "bytes=-3")

		expect(suffix.status).toBe(206)
		expect(suffix.headers.get("content-range")).toBe("bytes 7-9/10")
		expect(await suffix.text()).toBe("789")

		const open = await ranged(UUID, "bytes=4-")

		expect(open.headers.get("content-range")).toBe("bytes 4-9/10")
		expect(await open.text()).toBe("456789")

		const clamped = await ranged(UUID, "bytes=8-99")

		expect(clamped.headers.get("content-range")).toBe("bytes 8-9/10")
		expect(await clamped.text()).toBe("89")

		for (const header of ["bytes=10-", "bytes=x"]) {
			const unsatisfiable = await ranged(UUID, header)

			expect(unsatisfiable.status).toBe(416)
			expect(unsatisfiable.headers.get("content-range")).toBe("bytes */10")
			expect(unsatisfiable.headers.get("cache-control")).toBe("no-store")
			expect(unsatisfiable.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'")
		}

		const emptyRanged = await ranged(EMPTY, "bytes=0-")

		expect(emptyRanged.status).toBe(416)
		expect(emptyRanged.headers.get("content-range")).toBe("bytes */0")

		const deps = fakeDeps()
		const empty = await serveOffline(request(`/__offline/${EMPTY}`), deps, false)

		expect(empty.status).toBe(200)
		expect(empty.headers.get("content-length")).toBe("0")
		expect(await empty.text()).toBe("")
		expect(deps.opened).toEqual([])
	})

	test("an unlisted type is served as an attachment under a sandbox CSP", async () => {
		for (const type of ["text%2Fhtml", "application%2Fpdf", ""]) {
			const response = await serveOffline(request(`/__offline/${UUID}?type=${type}`), fakeDeps(), false)

			expect(response.status).toBe(200)
			expect(response.headers.get("content-type")).toBe("application/octet-stream")
			expect(response.headers.get("content-disposition")).toBe("attachment")
			expectSecured(response)
		}

		const untyped = await serveOffline(request(`/__offline/${UUID}`), fakeDeps(), false)

		expect(untyped.headers.get("content-type")).toBe("application/octet-stream")
		expect(untyped.headers.get("content-disposition")).toBe("attachment")
	})

	test("an inline SVG carries the sandbox CSP and nosniff", async () => {
		const response = await serveOffline(request(`/__offline/${UUID}?type=image%2Fsvg%2Bxml`), fakeDeps(), false)

		expect(response.status).toBe(200)
		expect(response.headers.get("content-type")).toBe("image/svg+xml")
		expect(response.headers.get("content-disposition")).toBeNull()
		expect(response.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'")
		expect(response.headers.get("x-content-type-options")).toBe("nosniff")
	})

	test("a navigation is refused, with and without Sec-Fetch headers", async () => {
		const deps = fakeDeps()
		const refused = [
			await serveOffline(
				request(`/__offline/${UUID}`, { headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" } }),
				deps,
				true
			),
			await serveOffline(new Request(`filen://app/__offline/${UUID}`, { headers: { accept: "text/html" } }), deps, true),
			await serveOffline(request(`/__offline/${UUID}?type=image%2Fsvg%2Bxml`), deps, true),
			...(await Promise.all(
				["document", "iframe", "frame", "embed", "object"].map(dest =>
					serveOffline(request(`/__offline/${UUID}?type=image%2Fsvg%2Bxml`, { headers: { "sec-fetch-dest": dest } }), deps, false)
				)
			))
		]

		for (const response of refused) {
			expect(response.status).toBe(404)
			expect(response.headers.get("cache-control")).toBe("no-store")
			expect(response.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'")
			expect(response.headers.get("x-content-type-options")).toBe("nosniff")
			expect(response.headers.get("cross-origin-resource-policy")).toBe("same-origin")
		}

		expect(deps.opened).toEqual([])
		expect(deps.statted).toEqual([])
	})

	test("the normalized type is the one sent", async () => {
		for (const raw of ["%EF%BB%BFimage%2Fpng", "Image%2FPNG", "%20image%2Fpng%20"]) {
			const response = await serveOffline(request(`/__offline/${UUID}?type=${raw}`), fakeDeps(), false)

			expect(response.status).toBe(200)
			expect(response.headers.get("content-type")).toBe("image/png")
			expect(response.headers.get("content-disposition")).toBeNull()
		}
	})

	test("a cross-site request is refused before the store is asked; every answer carries CORP", async () => {
		const deps = fakeDeps()
		const localPath = vi.spyOn(deps, "localPath")
		const crossSite = await serveOffline(request(`/__offline/${GONE}`, { headers: { "sec-fetch-site": "cross-site" } }), deps, false)

		expect(crossSite.status).toBe(404)
		expect(crossSite.headers.get("cross-origin-resource-policy")).toBe("same-origin")
		expect(localPath).not.toHaveBeenCalled()
		expect(deps.statted).toEqual([])
		expect(deps.missing).not.toHaveBeenCalled()

		const sameOrigin = await serveOffline(request(`/__offline/${UUID}`, { headers: { "sec-fetch-site": "same-origin" } }), deps, false)

		expect(sameOrigin.status).toBe(200)

		const unsatisfiable = await serveOffline(request(`/__offline/${UUID}`, { headers: { range: "bytes=10-" } }), deps, false)

		expect(unsatisfiable.headers.get("cross-origin-resource-policy")).toBe("same-origin")
		expect((await serveOffline(request(`/__offline/${OTHER}`), deps, false)).headers.get("cross-origin-resource-policy")).toBe(
			"same-origin"
		)
	})

	test("a copy that goes or shrinks after its stat errors the body and is reported missing", async () => {
		const failing: OfflineRouteDeps["open"] = () =>
			new ReadableStream<Uint8Array>({
				start: controller => {
					controller.error(Object.assign(new Error("gone"), { code: "ENOENT" }))
				}
			})
		const short: OfflineRouteDeps["open"] = () =>
			new ReadableStream<Uint8Array>({
				start: controller => {
					controller.enqueue(new TextEncoder().encode("0123"))
					controller.close()
				}
			})

		for (const open of [failing, short]) {
			const deps = { ...fakeDeps(), open }
			const response = await serveOffline(request(`/__offline/${UUID}`), deps, false)

			expect(response.status).toBe(200)
			await expect(response.text()).rejects.toThrow()
			expect(deps.missing).toHaveBeenCalledExactlyOnceWith(UUID)
		}

		const deps = fakeDeps()
		const whole = await serveOffline(request(`/__offline/${UUID}`, { headers: { range: "bytes=3-" } }), deps, false)

		expect(await whole.text()).toBe("3456789")
		expect(deps.missing).not.toHaveBeenCalled()
	})

	test("cancelling the body cancels the file stream", async () => {
		const cancel = vi.fn()
		const deps = {
			...fakeDeps(),
			open: () => new ReadableStream<Uint8Array>({ pull: controller => controller.enqueue(new Uint8Array(1)), cancel })
		}
		const response = await serveOffline(request(`/__offline/${UUID}`), deps, false)

		await response.body?.cancel("gone")

		expect(cancel).toHaveBeenCalledExactlyOnceWith("gone")
		expect(deps.missing).not.toHaveBeenCalled()
	})

	test("cancelling the body while a read is pending reports nothing missing", async () => {
		const deps = {
			...fakeDeps(),
			open: () => {
				let sent = false

				// One chunk, then a read that never settles until the stream is cancelled.
				return new ReadableStream<Uint8Array>(
					{
						pull: controller => {
							if (!sent) {
								sent = true
								controller.enqueue(new Uint8Array(1))

								return
							}

							return new Promise<void>(() => undefined)
						}
					},
					{ highWaterMark: 0 }
				)
			}
		}
		const response = await serveOffline(request(`/__offline/${UUID}`), deps, false)
		const reader = response.body?.getReader()

		await reader?.read()

		const pending = reader?.read()

		// Its pull is waiting on the file when the request goes.
		await new Promise(resolve => setTimeout(resolve, 0))
		await reader?.cancel("aborted")
		await pending
		// The pull the cancel cut short settles after it.
		await new Promise(resolve => setTimeout(resolve, 10))

		expect(deps.missing).not.toHaveBeenCalled()
	})

	test("a read error other than a missing file errors the body without reporting it missing", async () => {
		for (const code of ["EBUSY", "EACCES", "EMFILE", "EIO"]) {
			const deps = {
				...fakeDeps(),
				open: () =>
					new ReadableStream<Uint8Array>({
						start: controller => {
							controller.error(Object.assign(new Error(code), { code }))
						}
					})
			}
			const response = await serveOffline(request(`/__offline/${UUID}`), deps, false)

			await expect(response.text()).rejects.toThrow(code)
			expect(deps.missing).not.toHaveBeenCalled()
		}
	})

	test("a uuid the store does not hold answers 404 without touching the disk", async () => {
		const deps = fakeDeps()
		const localPath = vi.spyOn(deps, "localPath")
		const response = await serveOffline(request(`/__offline/${OTHER}`), deps, false)

		expect(response.status).toBe(404)
		expect(localPath).toHaveBeenCalledWith(OTHER)
		expect(deps.statted).toEqual([])
		expect(deps.opened).toEqual([])
		expect(deps.missing).not.toHaveBeenCalled()
	})

	test("a copy gone from disk is reported missing and answers 404", async () => {
		const deps = fakeDeps()
		const response = await serveOffline(request(`/__offline/${GONE}`), deps, false)

		expect(response.status).toBe(404)
		expect(deps.missing).toHaveBeenCalledExactlyOnceWith(GONE)
		expect(deps.opened).toEqual([])
	})

	test("only GET and HEAD are served; HEAD has no body", async () => {
		for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
			const deps = fakeDeps()
			const response = await serveOffline(request(`/__offline/${UUID}`, { method }), deps, false)

			expect(response.status).toBe(404)
			expect(deps.statted).toEqual([])
		}

		const deps = fakeDeps()
		const head = await serveOffline(request(`/__offline/${UUID}`, { method: "HEAD" }), deps, false)

		expect(head.status).toBe(200)
		expect(head.headers.get("content-length")).toBe("10")
		expect(head.body).toBeNull()
		expect(deps.opened).toEqual([])

		const headRange = await serveOffline(
			request(`/__offline/${UUID}`, { method: "HEAD", headers: { range: "bytes=2-5" } }),
			deps,
			false
		)

		expect(headRange.status).toBe(206)
		expect(headRange.headers.get("content-length")).toBe("4")
		expect(headRange.body).toBeNull()
		expect(deps.opened).toEqual([])
	})

	test("malformed paths answer 404", async () => {
		const deps = fakeDeps()

		for (const path of [
			"/__offline/",
			"/__offline/not-a-uuid",
			`/__offline/${UUID.toUpperCase()}`,
			`/__offline/${UUID}/`,
			`/__offline/${UUID}/x`,
			`/__offline/../${UUID}`,
			`/__offline/%2e%2e%2f${UUID}`
		]) {
			const response = await serveOffline(request(path), deps, false)

			expect(response.status).toBe(404)
		}

		expect(deps.statted).toEqual([])
	})
})

describe("isOfflineRequest", () => {
	test("matches the route prefix only", () => {
		expect(isOfflineRequest(`/__offline/${UUID}`)).toBe(true)
		expect(isOfflineRequest("/__offline/anything")).toBe(true)
		expect(isOfflineRequest("/__offline")).toBe(false)
		expect(isOfflineRequest("/assets/__offline/x")).toBe(false)
		expect(isOfflineRequest("/")).toBe(false)
	})
})

describe("nodeOfflineFs", () => {
	test("stats and streams an inclusive range; a missing file is null", async () => {
		const dir = await mkdtemp(path.join(tmpdir(), "filen-offline-route-"))

		try {
			const file = path.join(dir, "f")

			await writeFile(file, "0123456789")

			const fs = nodeOfflineFs()

			expect(await fs.stat(file)).toEqual({ size: 10 })
			expect(await fs.stat(path.join(dir, "none"))).toBeNull()
			expect(await fs.stat(path.join(file, "below"))).toBeNull()
			expect(await new Response(fs.open(file, { start: 2, end: 5 })).text()).toBe("2345")
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})
})
