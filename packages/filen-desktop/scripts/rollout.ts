import { writeSync } from "node:fs"
import { readdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
// Relative, not @filen/releases: the plain-Node CI jobs that run these scripts have no node_modules to resolve a package from.
import { isManifestName } from "../../filen-releases/src/releaseFiles.ts"
import { parseStagingPercentage, withStagingPercentage } from "../../filen-releases/src/stagingPercentage.ts"
import {
	fetchFresh,
	manifestRequestTimeoutMs,
	parseFeed,
	rolloutRefusal,
	rolloutStaging,
	sameApartFromStaging,
	type Feed,
	type RolloutMode
} from "./feed.ts"

// Stages, pauses, rolls back or promotes the desktop update feed by rewriting stagingPercentage in local copies of the
// manifests, which the upload leg then publishes as the feed's pointer. Refuses unless every local manifest is
// <version> and the live feed serves <version> (percentage, pause; then each local copy must equal the live one apart
// from stagingPercentage, once its file urls name <version>'s release files as the Worker serves them), a strictly
// newer version (rollback) or a strictly older one (promote; a manifest the feed does not serve, 404 or 503 without a
// pointer, is accepted). pause writes 0; percentage the given value; rollback and promote the given value or, without
// one, no key. 100 always writes no key.
//
//   node scripts/rollout.ts <dir> <feed url> <percentage|pause|rollback|promote> <version> [<0-100>]

const usage = "usage: node scripts/rollout.ts <dir> <feed url> <percentage|pause|rollback|promote> <version> [<0-100>]"
const modes: readonly RolloutMode[] = ["percentage", "pause", "rollback", "promote"]
const [dir, feedArg, modeArg, version, percentageArg, ...extra] = process.argv.slice(2)
const mode = modes.find(candidate => candidate === modeArg)

if (
	!dir ||
	!feedArg ||
	!mode ||
	!version ||
	extra.length > 0 ||
	(mode === "percentage" && percentageArg === undefined) ||
	(mode === "pause" && percentageArg !== undefined)
) {
	console.error(usage)
	process.exit(1)
}

// Written synchronously: process.exit does not wait for a pending write to a pipe (asynchronous on macOS).
function fail(message: string): never {
	writeSync(2, `::error::${message}\n`)
	process.exit(1)
}

const feedUrl = feedArg.endsWith("/") ? feedArg : `${feedArg}/`
const manifests = (await readdir(dir)).filter(isManifestName).sort()

if (manifests.length === 0) {
	fail(`no latest*.yml in ${dir}`)
}

let staging: number | null

try {
	staging = rolloutStaging(mode, parseStagingPercentage(percentageArg, "percentage") ?? undefined)
} catch (error) {
	fail(error instanceof Error ? error.message : String(error))
}

const texts = new Map<string, string>()
const liveTexts = new Map<string, string>()
const local: Feed[] = []
const live: (Feed | null)[] = []

for (const manifest of manifests) {
	const text = await readFile(path.join(dir, manifest), "utf8")
	const liveText = await fetchFresh(new URL(encodeURIComponent(manifest), feedUrl), manifestRequestTimeoutMs)
		.then(async response => {
			if (mode === "promote" && (response.status === 404 || response.status === 503)) {
				return null
			}

			if (!response.ok) {
				throw new Error(`HTTP ${response.status}`)
			}

			return response.text()
		})
		.catch((error: unknown) => fail(`${feedUrl}${manifest}: ${error instanceof Error ? error.message : String(error)}`))

	try {
		local.push(parseFeed(text, manifest))
		live.push(liveText === null ? null : parseFeed(liveText, manifest))
	} catch (error) {
		fail(error instanceof Error ? error.message : String(error))
	}

	texts.set(manifest, text)
	liveTexts.set(manifest, liveText ?? "")
}

const refusal = rolloutRefusal(mode, version, local, live)

if (refusal !== null) {
	fail(`${mode} ${version} refused: ${refusal}`)
}

for (const [manifest, text] of texts) {
	if ((mode === "percentage" || mode === "pause") && !sameApartFromStaging(text, liveTexts.get(manifest) ?? "", version)) {
		fail(`${mode} ${version} refused: ${manifest} differs from the live copy apart from stagingPercentage`)
	}
}

// Written one by one; a failed write exits non-zero, so the upload leg that follows never runs on a partial rewrite.

for (const [manifest, text] of texts) {
	await writeFile(path.join(dir, manifest), withStagingPercentage(text, staging))
	console.log(`${manifest}: ${mode} ${version}, stagingPercentage ${staging === null ? "none (100 %)" : staging}`)
}
