import { createHash } from "node:crypto"
import { writeSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
// Relative, not @filen/releases: the plain-Node CI jobs that run these scripts have no node_modules to resolve a package from.
import { isStableVersion } from "../../filen-releases/src/releaseFiles.ts"
import { fetchFresh, manifestRequestTimeoutMs, summedManifests } from "./feed.ts"

// Downloads a version's manifests from its stored copies on R2, through the release Worker's versioned route
// (desktop/releases/<version>/, next to the feed's latest/), and checks each against the version's stored SHA256SUMS.
// The route serves a version whatever state its GitHub release is in, so a rollback or promote reads exactly what the
// pointer will serve.
//
//   node scripts/storedManifests.ts <dir> <feed url> <version>

const [dir, feedArg, version, ...extra] = process.argv.slice(2)

// Written synchronously: process.exit does not wait for a pending write to a pipe (asynchronous on macOS).
function fail(message: string): never {
	writeSync(2, `::error::${message}\n`)
	process.exit(1)
}

if (!dir || !feedArg || !version || extra.length > 0) {
	fail("usage: node scripts/storedManifests.ts <dir> <feed url> <version>")
}

if (!isStableVersion(version)) {
	fail(`${version} is not a stable X.Y.Z version`)
}

const base = new URL(`../releases/${version}/`, feedArg.endsWith("/") ? feedArg : `${feedArg}/`)

async function download(name: string): Promise<Uint8Array> {
	const url = new URL(encodeURIComponent(name), base)

	try {
		const response = await fetchFresh(url, manifestRequestTimeoutMs)

		if (!response.ok) {
			fail(`${url.href}: HTTP ${response.status}`)
		}

		return new Uint8Array(await response.arrayBuffer())
	} catch (error) {
		fail(`${url.href}: ${error instanceof Error ? error.message : String(error)}`)
	}
}

let manifests: { name: string; sha256: string }[]

try {
	manifests = summedManifests(new TextDecoder().decode(await download("SHA256SUMS")))
} catch (error) {
	fail(error instanceof Error ? error.message : String(error))
}

await mkdir(dir, { recursive: true })

for (const { name, sha256 } of manifests) {
	const bytes = await download(name)

	if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
		fail(`${name} on R2 does not match the SHA256SUMS stored with it`)
	}

	await writeFile(path.join(dir, name), bytes)
	console.log(`${name}: downloaded from ${base.href}`)
}
