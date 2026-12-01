import "./arkJitless.ts"
import { compareStableVersions, withVersionedFileUrls } from "@filen/shared/releaseFiles"
import { canonicalStagingPercentage, withStagingPercentage } from "@filen/shared/stagingPercentage"
import type { ReleasesBucket } from "./bucket.ts"
import { DESKTOP_POINTER_KEY, desktopReleaseKey, isManifestName, isObjectName, isStableVersion } from "./layout.ts"
import { listAll, renderIndex, type IndexRow } from "./listing.ts"
import { parsePointer, type ReleasePointer } from "./pointer.ts"
import { noStore, notFound, serveDerivedText, serveObject } from "./serve.ts"

export interface Env {
	RELEASES: ReleasesBucket
}

// How long an isolate trusts the pointer it read, "missing" included; a pointer rewrite is live everywhere after this.
export const POINTER_TTL_MS = 30_000

const MANIFEST_CACHE = "no-cache"
const RELEASE_CACHE = "public, max-age=31536000, immutable"
const INDEX_CACHE = "public, max-age=60"
const RELEASES_PREFIX = "desktop/releases/"

// No release is live yet (first deploy), the pointer is malformed or a request failed unexpectedly: ask clients to come
// back, never cache the answer.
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

function indexPage(request: Request, title: string, rows: IndexRow[]): Response {
	const body = new TextEncoder().encode(renderIndex(title, rows))

	return new Response(request.method === "HEAD" ? null : body, {
		status: 200,
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": INDEX_CACHE,
			"Content-Length": String(body.byteLength)
		}
	})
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

	// Versions newest first; only the pointer's version is marked, and never with its rollout.
	async function desktopIndex(request: Request, env: Env): Promise<Response> {
		const [pointer, listed] = await Promise.all([currentPointer(env), listAll(env.RELEASES, RELEASES_PREFIX)])
		const versions = listed.prefixes
			.map(prefix => prefix.slice(RELEASES_PREFIX.length, -1))
			.filter(isStableVersion)
			.sort((a, b) => compareStableVersions(b, a))

		return indexPage(request, "Filen desktop releases", [
			{ href: "/", label: "../" },
			...versions.map(version => ({
				href: `/desktop/releases/${version}/`,
				label: `${version}/`,
				...(version === pointer?.version ? { note: "latest" } : {})
			}))
		])
	}

	async function versionIndex(request: Request, env: Env, version: string): Promise<Response> {
		const prefix = `${RELEASES_PREFIX}${version}/`
		const { objects } = await listAll(env.RELEASES, prefix)
		// Only names the release route serves, so every row links to an object.
		const rows = objects
			.map(object => ({ name: object.key.slice(prefix.length), object }))
			.filter(({ name }) => isObjectName(name))
			.map(({ name, object }) => ({
				href: `/desktop/releases/${version}/${name}`,
				label: name,
				size: object.size,
				uploaded: object.uploaded
			}))

		if (rows.length === 0) {
			return notFound()
		}

		return indexPage(request, `Filen desktop ${version}`, [{ href: "/desktop/", label: "../" }, ...rows])
	}

	async function route(request: Request, env: Env, segments: string[]): Promise<Response> {
		if (segments.length === 1 && segments[0] === "") {
			return indexPage(request, "Filen releases", [{ href: "/desktop/", label: "Desktop" }])
		}

		if (segments[0] !== "desktop") {
			return notFound()
		}

		if (segments.length === 1) {
			return redirect(301, "/desktop/")
		}

		const [, area, first, second] = segments

		if (area === "" && segments.length === 2) {
			return desktopIndex(request, env)
		}

		if (area === "releases" && first !== undefined && isStableVersion(first) && second === "" && segments.length === 4) {
			return versionIndex(request, env, first)
		}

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

			// Any file but a manifest redirects to the version's immutable copy: a download, resumed or not, never splices two
			// versions, and no cache keeps serving a version the pointer has left.
			if (!isManifestName(first)) {
				return redirect(302, `/desktop/releases/${pointer.version}/${encodeURIComponent(first)}`)
			}

			// The rollout lives in the pointer, so a rollout change rewrites one small object and no manifest. File urls name
			// the version's immutable copies, where the updater finds the installed version's blockmap.
			const { version } = pointer
			const percentage = canonicalStagingPercentage(pointer.stagingPercentage ?? null)

			return serveDerivedText(
				env.RELEASES,
				desktopReleaseKey(version, first),
				request,
				MANIFEST_CACHE,
				`${version}-s${percentage ?? "none"}`,
				text => withStagingPercentage(withVersionedFileUrls(text, version), percentage)
			)
		}

		if (area === "releases" && first !== undefined && isStableVersion(first)) {
			if (segments.length === 3) {
				return redirect(301, `/desktop/releases/${first}/`)
			}

			if (second !== undefined && segments.length === 4 && isObjectName(second)) {
				return serveObject(env.RELEASES, desktopReleaseKey(first, second), request, RELEASE_CACHE)
			}
		}

		return notFound()
	}

	return {
		async fetch(request, env) {
			if (request.method !== "GET" && request.method !== "HEAD") {
				return noStore(405, { Allow: "GET, HEAD" })
			}

			const segments = pathSegments(new URL(request.url).pathname)

			if (segments === null) {
				return notFound()
			}

			try {
				return await route(request, env, segments)
			} catch (error) {
				console.error(error)

				return unavailable()
			}
		}
	}
}

export default createWorker()
