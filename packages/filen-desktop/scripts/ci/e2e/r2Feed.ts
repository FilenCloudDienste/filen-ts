import {
	copyFileSync,
	createReadStream,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync
} from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import path from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import type { ReadableStream as WebReadableStream } from "node:stream/web"
import { pathToFileURL } from "node:url"
import type { ReleasesBucket, StoredObject, StoredObjectBody } from "@filen/releases/bucket"
import { isManifestName, isStableVersion } from "../../../../filen-releases/src/releaseFiles.ts"
import { DESKTOP_FEED_URL, DESKTOP_POINTER_KEY, serializePointer } from "../../../../filen-releases/src/layout.ts"
import { fail, TestFailure, type FeedRequest, type FeedServer } from "../support.ts"

// The update feed as it ships: the release-download Worker (packages/filen-releases) answers every request, over a
// bucket on the local file system laid out as R2 is. The scripts run under plain Node without node_modules, so the
// Worker is the CI bundle named by FILEN_E2E_RELEASES_WORKER; the imports above from @filen/releases are types only, and
// the release rules and layout are imported by relative path.

export const RELEASES_WORKER_ENV = "FILEN_E2E_RELEASES_WORKER"

const FEED_PATH = new URL(DESKTOP_FEED_URL).pathname

export interface ReleasesWorker {
	fetch(request: Request, env: { RELEASES: ReleasesBucket }): Promise<Response>
}

export interface R2FeedOptions {
	// The release files, served under `version`.
	dir: string
	version: string
	names: readonly string[]
	// A multi-range request fails the run instead of being logged only.
	strictRanges: boolean
	// The installed release: its blockmaps are stored under its version, where the served manifest's file urls send
	// the updater for the old blockmap of a differential download.
	previous?: { dir: string; version: string }
	// A fresh Worker per call (the Worker's createWorker); defaults to the bundle's. The pre-launch probe gets its own,
	// because a Worker remembers a missing pointer for a while.
	worker?: () => ReleasesWorker
}

export interface R2FeedServer extends FeedServer {
	// Where the release files are requested (/desktop/releases/<X.Y.Z>/): the served manifests name them there.
	releasePath: string
	// Every Range header sent, in order.
	ranges: string[]
	// Rejects at the first multi-range request when strictRanges is set; never settles otherwise.
	failed: Promise<never>
	// Rewrites the pointer to a stored release (`version` or its X.Y.Z), as a rollout does; the next request reads it.
	setPointer(pointer: ReleasePointer): void
	// Stores the served release's files again under the newer `version` (X.Y.Z), every manifest offering that version:
	// a release made of the same bytes, for the pointer to move on to.
	storeCopy(version: string): void
}

export interface ReleasePointer {
	version: string
	// Absent: the whole rollout.
	stagingPercentage?: number
}

const MANIFEST_VERSION = /^version: .*$/m

// The pointer's bytes, as the release scripts write them.
export function pointerText(pointer: ReleasePointer): string {
	try {
		return serializePointer(pointer)
	} catch (error) {
		fail(`the pointer cannot be written: ${error instanceof Error ? error.message : String(error)}`)
	}
}

// `text`, a manifest, offering `version` instead.
export function reversioned(text: string, version: string, name: string): string {
	if (!MANIFEST_VERSION.test(text)) {
		fail(`${name} has no top-level version line`)
	}

	return text.replace(MANIFEST_VERSION, `version: ${version}`)
}

function etagOf(size: number, mtimeMs: number): string {
	return `"${String(size)}-${String(mtimeMs)}"`
}

function storedObject(key: string, size: number, mtimeMs: number): StoredObject {
	return {
		key,
		size,
		httpEtag: etagOf(size, mtimeMs),
		uploaded: new Date(mtimeMs),
		writeHttpMetadata: () => undefined
	}
}

function fileStat(file: string): { size: number; mtimeMs: number } | null {
	const stat = statSync(file, { throwIfNoEntry: false })

	return stat?.isFile() === true ? { size: stat.size, mtimeMs: stat.mtimeMs } : null
}

// R2's onlyIf, If-None-Match only: false when the stored object matches it. The Worker passes the request's
// conditional headers on; the updater sends none, and the harness's own checks send If-None-Match alone.
function passesIfNoneMatch(headers: Headers | undefined, etag: string): boolean {
	const ifNoneMatch = headers?.get("If-None-Match") ?? null

	if (ifNoneMatch === null) {
		return true
	}

	const tags = ifNoneMatch.split(",").map(tag => tag.trim().replace(/^W\//, ""))

	return !tags.includes("*") && !tags.includes(etag)
}

/**
 * The subset of R2 the Worker uses, over `<root>/<key>`; of onlyIf, If-None-Match alone (passesIfNoneMatch). Bodies are
 * streamed from the file (opened only when read), so a ranged request reads only its range. Listing a prefix that
 * names no directory is empty, as on R2.
 */
export function fsBucket(root: string): ReleasesBucket {
	const fileOf = (key: string) => path.join(root, ...key.split("/"))

	return {
		head: async key => {
			const stat = fileStat(fileOf(key))

			return stat === null ? null : storedObject(key, stat.size, stat.mtimeMs)
		},
		get: async (key, options) => {
			const file = fileOf(key)
			const stat = fileStat(file)

			if (stat === null) {
				return null
			}

			const meta = storedObject(key, stat.size, stat.mtimeMs)

			if (!passesIfNoneMatch(options?.onlyIf, meta.httpEtag)) {
				return meta
			}

			const start = options?.range?.offset ?? 0
			const end = options?.range === undefined ? stat.size : Math.min(stat.size, start + options.range.length)
			let body: ReadableStream<Uint8Array> | null = null
			const open = (): ReadableStream<Uint8Array> => {
				body ??=
					end <= start
						? new ReadableStream<Uint8Array>({ start: controller => controller.close() })
						: (Readable.toWeb(createReadStream(file, { start, end: end - 1 })) as ReadableStream<Uint8Array>)

				return body
			}
			const object: StoredObjectBody = {
				...meta,
				get body() {
					return open()
				},
				text: () => new Response(open()).text()
			}

			return object
		},
		list: async ({ prefix, delimiter }) => {
			const slash = prefix.lastIndexOf("/")
			const base = prefix.slice(0, slash + 1)
			const start = prefix.slice(slash + 1)
			const directory = fileOf(base.slice(0, -1))
			const entries = existsSync(directory)
				? readdirSync(directory, { withFileTypes: true }).filter(entry => entry.name.startsWith(start))
				: []
			const objects: StoredObject[] = []
			const delimitedPrefixes: string[] = []

			for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
				const key = `${base}${entry.name}`

				if (entry.isDirectory()) {
					delimitedPrefixes.push(`${key}${delimiter}`)
				} else if (entry.isFile()) {
					const stat = statSync(path.join(entry.parentPath, entry.name))

					objects.push(storedObject(key, stat.size, stat.mtimeMs))
				}
			}

			return { objects, delimitedPrefixes, truncated: false }
		}
	}
}

async function bundledWorker(): Promise<() => ReleasesWorker> {
	const bundle = process.env[RELEASES_WORKER_ENV] ?? ""

	if (bundle === "") {
		fail(`${RELEASES_WORKER_ENV} is not set: it names the release Worker bundle (pnpm --filter @filen/releases run bundle)`)
	}

	const loaded = (await import(pathToFileURL(path.resolve(bundle)).href)) as { createWorker?: unknown }
	const { createWorker } = loaded

	if (typeof createWorker !== "function") {
		fail(`${bundle} does not export createWorker`)
	}

	return () => (createWorker as () => ReleasesWorker)()
}

function decoded(pathname: string): string {
	try {
		return decodeURIComponent(pathname)
	} catch {
		return pathname
	}
}

// A hard link where the file system allows one, else a copy.
function place(from: string, to: string): void {
	try {
		linkSync(from, to)
	} catch {
		copyFileSync(from, to)
	}
}

/**
 * Serves `names` from `dir` (and every *.blockmap there, so the updater can download differentially) as the live
 * release, through the Worker, at http://127.0.0.1:<port>/desktop/latest/. Before the pointer is written, a probe
 * must see the Worker answer 503, as it does before the first release. The layout sits beside `dir` (so files can be
 * hard-linked) and is removed on close().
 *
 * The Worker serves stable versions only; a prerelease is stored under its X.Y.Z, which only names the directory: the
 * updater reads the version from the manifest. The Worker points the manifest's file urls at that directory, so a
 * prerelease's old blockmap url (the manifest version swapped for the installed one in the path) is its new one.
 */
export async function startR2Feed(options: R2FeedOptions): Promise<R2FeedServer> {
	const workerFor = options.worker ?? (await bundledWorker())
	const coreOf = (version: string) => /^\d+\.\d+\.\d+/.exec(version)?.[0] ?? fail(`${version} is not a semver version`)
	const release = coreOf(options.version)
	const root = mkdtempSync(path.join(path.dirname(path.resolve(options.dir)), "r2-feed-"))
	const releaseDir = path.join(root, "desktop", "releases", release)
	const names = new Set([...options.names, ...readdirSync(options.dir).filter(name => name.endsWith(".blockmap"))])

	mkdirSync(releaseDir, { recursive: true })

	for (const name of names) {
		place(path.join(options.dir, name), path.join(releaseDir, name))
	}

	if (options.previous !== undefined) {
		const { dir, version } = options.previous
		const previousDir = path.join(root, "desktop", "releases", version)

		if (!isStableVersion(version) || version === release) {
			fail(`${version} cannot be stored beside ${release} as the installed release`)
		}

		mkdirSync(previousDir, { recursive: true })

		for (const name of readdirSync(dir).filter(entry => entry.endsWith(".blockmap"))) {
			place(path.join(dir, name), path.join(previousDir, name))
		}
	}

	const bucket = fsBucket(root)
	const requests: FeedRequest[] = []
	const ranges: string[] = []
	let worker = workerFor()
	let reject: (error: TestFailure) => void = () => undefined
	const failed = new Promise<never>((_resolve, rejectWith) => {
		reject = rejectWith
	})

	// Awaited by whoever needs it; an unwatched rejection must not end the process.
	failed.catch(() => undefined)

	const handle = async (request: IncomingMessage, response: ServerResponse, origin: string): Promise<void> => {
		const url = new URL(request.url ?? "/", origin)
		// Recorded even when it is not valid percent-encoding; the Worker answers that with a 404.
		const pathname = decoded(url.pathname)
		const range = request.headers.range
		const record: FeedRequest = {
			path: pathname.startsWith(FEED_PATH) ? pathname.slice(FEED_PATH.length) : pathname,
			status: 0,
			bytes: 0,
			...(range === undefined ? {} : { range })
		}

		requests.push(record)

		if (range !== undefined) {
			ranges.push(range)

			if (range.includes(",")) {
				if (options.strictRanges) {
					record.status = 400
					response.writeHead(400, { "Cache-Control": "no-store" }).end()
					reject(new TestFailure(`multi-range request ${range} for ${record.path}: the updater must send single ranges`))

					return
				}

				console.log(`r2 feed: multi-range request ${range} for ${record.path} (allowed for this from-version)`)
			}
		}

		const headers = new Headers()

		for (const [name, value] of Object.entries(request.headers)) {
			for (const item of typeof value === "string" ? [value] : (value ?? [])) {
				headers.append(name, item)
			}
		}

		const answer = await worker.fetch(new Request(url, { method: request.method ?? "GET", headers }), { RELEASES: bucket })

		record.status = answer.status
		response.writeHead(answer.status, Object.fromEntries(answer.headers))

		if (answer.body === null) {
			response.end()

			return
		}

		const body = Readable.fromWeb(answer.body as WebReadableStream<Uint8Array>)

		body.on("data", (chunk: Buffer) => {
			record.bytes += chunk.length
		})
		await pipeline(body, response)
	}

	const server = createServer((request, response) => {
		const { port } = server.address() as AddressInfo

		handle(request, response, `http://127.0.0.1:${String(port)}`).catch((error: unknown) => {
			console.log(`r2 feed: ${request.url ?? ""}: ${error instanceof Error ? error.message : String(error)}`)
			response.destroy()
		})
	})

	await new Promise<void>((resolve, rejectListen) => {
		server.once("error", rejectListen)
		server.listen(0, "127.0.0.1", resolve)
	})

	const { port } = server.address() as AddressInfo
	const url = `http://127.0.0.1:${String(port)}${FEED_PATH}`
	const close = () =>
		new Promise<void>(resolve => {
			server.closeAllConnections()
			server.close(() => resolve())
		}).finally(() => rmSync(root, { recursive: true, force: true }))

	try {
		const probe = await fetch(`${url}latest.yml`)

		await probe.body?.cancel()

		if (probe.status !== 503) {
			fail(`the Worker answered ${String(probe.status)} for latest.yml before a release was live, expected 503`)
		}

		console.log(`r2 feed: latest.yml answered 503 before the pointer`)
	} catch (error) {
		await close()

		throw error
	}

	// The probe is not the updater's; what follows starts from a Worker that never saw the bucket without a release.
	requests.length = 0
	ranges.length = 0
	const releasesDir = path.join(root, "desktop", "releases")
	// A Worker remembers the pointer for POINTER_TTL_MS: a fresh one reads the rewrite at its first request.
	const setPointer = (pointer: ReleasePointer): void => {
		const version = coreOf(pointer.version)

		if (!existsSync(path.join(releasesDir, version))) {
			fail(`the pointer names ${version}, which is not stored`)
		}

		writeFileSync(path.join(root, ...DESKTOP_POINTER_KEY.split("/")), pointerText({ ...pointer, version }))
		worker = workerFor()
	}

	setPointer({ version: release })

	return {
		url,
		releasePath: `/desktop/releases/${release}/`,
		requests,
		ranges,
		failed,
		setPointer,
		storeCopy: version => {
			const copyDir = path.join(releasesDir, version)

			if (!isStableVersion(version) || existsSync(copyDir)) {
				fail(`${version} cannot be stored as a copy of ${release}`)
			}

			mkdirSync(copyDir)

			for (const name of names) {
				if (isManifestName(name)) {
					writeFileSync(path.join(copyDir, name), reversioned(readFileSync(path.join(releaseDir, name), "utf8"), version, name))
				} else {
					place(path.join(releaseDir, name), path.join(copyDir, name))
				}
			}
		},
		// Nothing stalls here.
		release: () => undefined,
		close
	}
}
