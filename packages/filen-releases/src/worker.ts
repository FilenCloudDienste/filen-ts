import "./arkJitless.ts"
import { withStagingPercentage } from "@filen/shared/stagingPercentage"
import type { ReleasesBucket } from "./bucket.ts"
import { DESKTOP_POINTER_KEY, desktopReleaseKey, isManifestName, isObjectName, isStableVersion } from "./layout.ts"
import { parsePointer, type ReleasePointer } from "./pointer.ts"
import { noStore, notFound, serveDerivedText, serveObject } from "./serve.ts"

export interface Env {
	RELEASES: ReleasesBucket
}

// How long an isolate trusts the pointer it read, "missing" included; a pointer rewrite is live everywhere after this.
export const POINTER_TTL_MS = 30_000

const MANIFEST_CACHE = "no-cache"
const LATEST_CACHE = "public, max-age=300"
const RELEASE_CACHE = "public, max-age=31536000, immutable"

// No release is live yet (first deploy) or the pointer is malformed: ask clients to come back, never cache the answer.
function unavailable(): Response {
	return noStore(503, { "Retry-After": "60" })
}

function redirect(status: 301 | 302, location: string): Response {
	return noStore(status, { Location: location })
}

// The decoded path segments, or null when one is not valid percent-encoding.
function pathSegments(pathname: string): string[] | null {
	const segments = pathname.slice(1).split("/")

	try {
		return segments.map(segment => decodeURIComponent(segment))
	} catch {
		return null
	}
}

export function createWorker(now: () => number = Date.now): { fetch(request: Request, env: Env): Promise<Response> } {
	// Holds the in-flight read too, so concurrent requests in an isolate share one pointer get.
	let pointerMemo: { expires: number; pointer: Promise<ReleasePointer | null> } | null = null

	async function readPointer(env: Env): Promise<ReleasePointer | null> {
		const object = await env.RELEASES.get(DESKTOP_POINTER_KEY)

		if (object === null || !("text" in object)) {
			return null
		}

		return parsePointer(await object.text())
	}

	function currentPointer(env: Env): Promise<ReleasePointer | null> {
		const time = now()

		if (pointerMemo !== null && time < pointerMemo.expires) {
			return pointerMemo.pointer
		}

		const memo = { expires: time + POINTER_TTL_MS, pointer: readPointer(env) }

		pointerMemo = memo

		// A failed read is not remembered; the next request tries again.
		memo.pointer.catch(() => {
			if (pointerMemo === memo) {
				pointerMemo = null
			}
		})

		return memo.pointer
	}

	async function route(request: Request, env: Env, segments: string[]): Promise<Response> {
		if (segments[0] !== "desktop") {
			// "/" is the landing page, added with the index.
			return notFound()
		}

		if (segments.length === 1) {
			return redirect(301, "/desktop/")
		}

		const [, area, first, second] = segments

		if (area === "latest" && first !== undefined && segments.length === 3) {
			if (first === "") {
				const pointer = await currentPointer(env)

				return pointer === null ? unavailable() : redirect(302, `/desktop/releases/${pointer.version}/`)
			}

			if (!isObjectName(first)) {
				return notFound()
			}

			const pointer = await currentPointer(env)

			if (pointer === null) {
				return unavailable()
			}

			const key = desktopReleaseKey(pointer.version, first)

			if (isManifestName(first)) {
				// The rollout lives in the pointer, so a rollout change rewrites one small object and no manifest. 100 is a
				// full rollout, which carries no key.
				const percentage =
					pointer.stagingPercentage === undefined || pointer.stagingPercentage === 100 ? null : pointer.stagingPercentage

				return serveDerivedText(env.RELEASES, key, request, MANIFEST_CACHE, `s${percentage ?? "none"}`, text =>
					withStagingPercentage(text, percentage)
				)
			}

			return serveObject(env.RELEASES, key, request, LATEST_CACHE)
		}

		if (area === "releases" && first !== undefined && isStableVersion(first)) {
			if (segments.length === 3) {
				return redirect(301, `/desktop/releases/${first}/`)
			}

			if (second !== undefined && segments.length === 4 && isObjectName(second)) {
				return serveObject(env.RELEASES, desktopReleaseKey(first, second), request, RELEASE_CACHE)
			}
		}

		// Includes the "/desktop/" and "/desktop/releases/<version>/" indexes, added later.
		return notFound()
	}

	return {
		async fetch(request, env) {
			if (request.method !== "GET" && request.method !== "HEAD") {
				return noStore(405, { Allow: "GET, HEAD" })
			}

			const segments = pathSegments(new URL(request.url).pathname)

			return segments === null ? notFound() : route(request, env, segments)
		}
	}
}

export default createWorker()
