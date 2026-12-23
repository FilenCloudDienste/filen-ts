import "./arkJitless.ts"
import { compareStableVersions, withVersionedFileUrls } from "./releaseFiles.ts"
import { canonicalStagingPercentage, withStagingPercentage } from "./stagingPercentage.ts"
import type { ReleasesBucket } from "./bucket.ts"
import {
	ANDROID_POINTER_KEY,
	DESKTOP_POINTER_KEY,
	PRODUCT_ARTIFACT,
	SUMS_OBJECT,
	desktopReleaseKey,
	isManifestName,
	isObjectName,
	isStableVersion,
	productReleaseKey
} from "./layout.ts"
import { listAll, renderIndex, type IndexRow } from "./listing.ts"
import { parseAndroidPointer, parsePointer, type AndroidPointer, type ReleasePointer } from "./pointer.ts"
import { noStore, notFound, serveDerivedText, serveObject } from "./serve.ts"

export interface Env {
	RELEASES: ReleasesBucket
}

// How long an isolate trusts the pointer it read, "missing" included; a pointer rewrite is live everywhere after this.
export const POINTER_TTL_MS = 30_000

const MANIFEST_CACHE = "no-cache"
const RELEASE_CACHE = "public, max-age=31536000, immutable"
const INDEX_CACHE = "public, max-age=60"
const ANDROID_PREFIX = "android/releases/"
const APK = PRODUCT_ARTIFACT.android
// One sha256sum line: the hash, a space, a space or "*", the name.
const SUMS_LINE = /^([0-9a-f]{64}) [ *](.+)$/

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

// The sha256 SUMS records for name, or null when it lists none (or the listing is malformed).
function sumOf(sums: string, name: string): string | null {
	for (const line of sums.split("\n")) {
		const match = SUMS_LINE.exec(line)

		if (match?.[2] === name) {
			return match[1] ?? null
		}
	}

	return null
}

export function createWorker(now: () => number = Date.now): { fetch(request: Request, env: Env): Promise<Response> } {
	// A pointer memoised per isolate for POINTER_TTL_MS. Only the settled value is kept, never the in-flight promise: a
	// read belongs to the request that started it, and once that request ends (its client left, or it already failed) the
	// runtime never settles the promise for the others.
	function pointerReader<T>(key: string, parse: (text: string) => T | null): (env: Env) => Promise<T | null> {
		let pointerMemo: { expires: number; pointer: T | null } | null = null

		async function readPointer(env: Env): Promise<T | null> {
			const object = await env.RELEASES.get(key)

			if (object === null || !("text" in object)) {
				return null
			}

			return parse(await object.text())
		}

		return async env => {
			const time = now()

			if (pointerMemo !== null && time < pointerMemo.expires) {
				return pointerMemo.pointer
			}

			const pointer = await readPointer(env)
			const expires = time + POINTER_TTL_MS

			// A slow read never replaces one that started later.
			if (pointerMemo === null || pointerMemo.expires <= expires) {
				pointerMemo = { expires, pointer }
			}

			return pointer
		}
	}

	const currentPointer: (env: Env) => Promise<ReleasePointer | null> = pointerReader(DESKTOP_POINTER_KEY, parsePointer)
	const androidPointer: (env: Env) => Promise<AndroidPointer | null> = pointerReader(ANDROID_POINTER_KEY, parseAndroidPointer)

	// Versions newest first; only the pointer's version is marked, and never with its rollout.
	async function productIndex<P extends { version: string }>(
		request: Request,
		env: Env,
		product: "desktop" | "android",
		title: string,
		live: Promise<P | null>,
		latestNote: (pointer: P) => string = () => "latest"
	): Promise<Response> {
		const releases = `${product}/releases/`
		const [pointer, listed] = await Promise.all([live, listAll(env.RELEASES, releases)])
		const versions = listed.prefixes
			.map(prefix => prefix.slice(releases.length, -1))
			.filter(isStableVersion)
			.sort((a, b) => compareStableVersions(b, a))

		return indexPage(request, title, [
			{ href: "/", label: "../" },
			...versions.map(version => ({
				href: `/${releases}${version}/`,
				label: `${version}/`,
				...(pointer !== null && version === pointer.version ? { note: latestNote(pointer) } : {})
			}))
		])
	}

	function desktopIndex(request: Request, env: Env): Promise<Response> {
		return productIndex(request, env, "desktop", "Filen desktop releases", currentPointer(env))
	}

	async function versionIndex(
		request: Request,
		env: Env,
		version: string,
		product: "desktop" | "android" = "desktop"
	): Promise<Response> {
		const prefix = `${product}/releases/${version}/`
		const { objects } = await listAll(env.RELEASES, prefix)
		// Only names the release route serves, so every row links to an object.
		const rows = objects
			.map(object => ({ name: object.key.slice(prefix.length), object }))
			.filter(({ name }) => isObjectName(name))
			.map(({ name, object }) => ({
				href: `/${prefix}${name}`,
				label: name,
				size: object.size,
				uploaded: object.uploaded
			}))

		if (rows.length === 0) {
			return notFound()
		}

		return indexPage(request, `Filen ${product === "desktop" ? "desktop" : "Android"} ${version}`, [
			{ href: `/${product}/`, label: "../" },
			...rows
		])
	}

	// A stored version's sums never change: remembered for the live version only, a missing or unlisted APK never.
	let sumMemo: { version: string; sha256: string } | null = null

	async function apkSum(env: Env, version: string): Promise<string | null> {
		if (sumMemo?.version === version) {
			return sumMemo.sha256
		}

		const object = await env.RELEASES.get(productReleaseKey("android", version, SUMS_OBJECT))
		const sha256 = object === null || !("text" in object) ? null : sumOf(await object.text(), APK)

		if (sha256 !== null) {
			sumMemo = { version, sha256 }
		}

		return sha256
	}

	// Serves the APK's version, hash and signing certificate from the pointer and the version's stored sums; a pointer
	// whose sums do not name the APK is unavailable, never a description without a hash.
	async function androidLatestJson(env: Env): Promise<Response> {
		const pointer = await androidPointer(env)

		if (pointer === null) {
			return unavailable()
		}

		const sha256 = await apkSum(env, pointer.version)

		if (sha256 === null) {
			return unavailable()
		}

		return new Response(
			JSON.stringify({
				version: pointer.version,
				versionCode: pointer.versionCode,
				apk: `/${ANDROID_PREFIX}${pointer.version}/${APK}`,
				sha256,
				certificateSha256: pointer.certificateSha256
			}),
			{ headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": MANIFEST_CACHE } }
		)
	}

	async function androidRoute(request: Request, env: Env, segments: string[]): Promise<Response> {
		if (segments.length === 1) {
			return redirect(301, "/android/")
		}

		const [, area, first, second] = segments

		if (area === "" && segments.length === 2) {
			return productIndex(
				request,
				env,
				"android",
				"Filen Android releases",
				androidPointer(env),
				pointer => `latest, signing certificate SHA-256 ${pointer.certificateSha256}`
			)
		}

		if (area === "latest.json" && segments.length === 2) {
			return androidLatestJson(env)
		}

		if (area === "latest" && first !== undefined && segments.length === 3) {
			if (first !== "" && !isObjectName(first)) {
				return notFound()
			}

			const pointer = await androidPointer(env)

			if (pointer === null) {
				return unavailable()
			}

			return redirect(302, `/${ANDROID_PREFIX}${pointer.version}/${encodeURIComponent(first)}`)
		}

		if (area === "releases" && first !== undefined && isStableVersion(first)) {
			if (segments.length === 3) {
				return redirect(301, `/${ANDROID_PREFIX}${first}/`)
			}

			if (second === "" && segments.length === 4) {
				return versionIndex(request, env, first, "android")
			}

			if (second !== undefined && segments.length === 4 && isObjectName(second)) {
				return serveObject(env.RELEASES, productReleaseKey("android", first, second), request, RELEASE_CACHE)
			}
		}

		return notFound()
	}

	async function route(request: Request, env: Env, segments: string[]): Promise<Response> {
		if (segments.length === 1 && segments[0] === "") {
			return indexPage(request, "Filen releases", [
				{ href: "/desktop/", label: "Desktop" },
				{ href: "/android/", label: "Android" }
			])
		}

		if (segments[0] === "android") {
			return androidRoute(request, env, segments)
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
