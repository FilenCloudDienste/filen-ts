import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import { Readable } from "node:stream"
import type { ReadableStream as WebReadableStream } from "node:stream/web"
import { setTimeout as sleep } from "node:timers/promises"
// Relative, not @filen/shared: the plain-Node CI jobs that run these scripts have no node_modules to resolve it from.
import { withVersionedFileUrls } from "../../filen-shared/src/releaseFiles.ts"
import { hashStream, parseFeed, stagingPercentage, type Feed } from "./feed.ts"

// Reads the published feed back the way an installed client does: each manifest must be byte-identical to the one
// released (and carry a valid stagingPercentage, if any) once its file urls name the version's release files, as the
// release Worker serves them, and every file it lists must download from the url it names with the listed sha512 and
// size. Manifests are retried for a while so a cache still serving the previous copy is not mistaken for a
// failure. --manifests-only checks the manifests alone and downloads no file (a rollout that only rewrote them).
//
//   node scripts/verifyFeed.ts <dir> <feed url> [--manifests-only]

const args = process.argv.slice(2)
const manifestsOnly = args.includes("--manifests-only")
const [dir, feedArg, ...extra] = args.filter(arg => arg !== "--manifests-only")

if (!dir || !feedArg || extra.length > 0) {
	console.error("usage: node scripts/verifyFeed.ts <dir> <feed url> [--manifests-only]")
	process.exit(1)
}

const feedUrl = feedArg.endsWith("/") ? feedArg : `${feedArg}/`
const attempts = 20
const retryDelayMs = 30_000
const failures: string[] = []

async function fetchFresh(url: URL): Promise<Response> {
	return fetch(url, { cache: "no-store", headers: { "Cache-Control": "no-cache" } })
}

async function remoteManifest(name: string, local: string): Promise<boolean> {
	for (let attempt = 1; attempt <= attempts; attempt++) {
		const response = await fetchFresh(new URL(encodeURIComponent(name), feedUrl)).catch((error: unknown) => {
			console.log(`${name}: ${error instanceof Error ? error.message : String(error)}`)

			return null
		})
		const text = response?.ok ? await response.text() : null

		if (text === local) {
			console.log(`${name}: published copy matches`)

			return true
		}

		console.log(`${name}: ${text === null ? `HTTP ${response?.status ?? "error"}` : "differs"} (attempt ${attempt}/${attempts})`)

		if (attempt < attempts) {
			await sleep(retryDelayMs)
		}
	}

	return false
}

const manifests = (await readdir(dir)).filter(name => /^latest.*\.yml$/.test(name)).sort()

if (manifests.length === 0) {
	failures.push(`no latest*.yml in ${dir}`)
}

for (const manifest of manifests) {
	const local = await readFile(path.join(dir, manifest), "utf8")
	let served: string
	let feed: Feed

	try {
		const released = parseFeed(local, manifest)

		stagingPercentage(released, manifest)
		served = withVersionedFileUrls(local, released.top.get("version") ?? "")
		feed = parseFeed(served, manifest)
	} catch (error) {
		failures.push(error instanceof Error ? error.message : String(error))

		continue
	}

	if (!(await remoteManifest(manifest, served))) {
		failures.push(`${feedUrl}${manifest} does not match the released manifest`)

		continue
	}

	if (manifestsOnly) {
		continue
	}

	for (const file of feed.files) {
		// As electron-updater resolves it: against the feed url.
		const url = new URL(file.url, feedUrl)
		const response = await fetchFresh(url)

		if (!response.ok || !response.body) {
			failures.push(`${url.href}: HTTP ${response.status}`)

			continue
		}

		const actual = await hashStream(Readable.fromWeb(response.body as WebReadableStream<Uint8Array>))

		if (actual.size !== file.size || actual.sha512 !== file.sha512) {
			failures.push(`${url.href}: served bytes do not match ${manifest} (size ${actual.size}, expected ${file.size})`)
		} else {
			console.log(`${file.url}: served copy matches (${actual.size} bytes)`)
		}
	}
}

if (failures.length > 0) {
	for (const failure of failures) {
		console.error(`::error::${failure}`)
	}

	process.exit(1)
}
