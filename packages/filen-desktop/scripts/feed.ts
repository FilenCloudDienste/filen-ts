import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { stat } from "node:fs/promises"
import type { Readable } from "node:stream"
// Relative, not @filen/shared: the plain-Node CI jobs that run these scripts have no node_modules to resolve it from.
import { MANIFEST_TOP_LINE as topLine, manifestLines, unquoteManifestScalar as unquote } from "../../filen-shared/src/manifestLines.ts"
import { compareStableVersions, withVersionedFileUrls } from "../../filen-shared/src/releaseFiles.ts"
import { canonicalStagingPercentage, parseStagingPercentage, withStagingPercentage } from "../../filen-shared/src/stagingPercentage.ts"

// The electron-updater manifests (latest*.yml) as electron-builder writes them: flat top-level scalars plus one
// `files` list of flat maps. Only that shape is read, so anything else fails parsing instead of being skipped. Lines
// end in `\n` only (js-yaml's dump); a CRLF manifest is not electron-builder output and fails (manifestLines).

export interface FeedFile {
	url: string
	sha512: string
	size: number
	isAdminRightsRequired: boolean
}

export interface Feed {
	top: Map<string, string>
	files: FeedFile[]
}

export const feedManifests = {
	mac: ["latest-mac.yml"],
	win: ["latest.yml"],
	linux: ["latest-linux.yml", "latest-linux-arm64.yml"]
} as const

export type FeedPlatform = keyof typeof feedManifests

// Deadlines for one feed request, body included, so a server that stops answering fails that request instead of
// holding the job until its own timeout.
export const manifestRequestTimeoutMs = 10_000
export const fileRequestTimeoutMs = 15 * 60_000

// Fetches past every cache, aborting (TimeoutError) once timeoutMs has passed, also while the body is being read.
export async function fetchFresh(url: URL, timeoutMs: number): Promise<Response> {
	return fetch(url, { cache: "no-store", headers: { "Cache-Control": "no-cache" }, signal: AbortSignal.timeout(timeoutMs) })
}

export function isFeedPlatform(value: string | undefined): value is FeedPlatform {
	return value !== undefined && Object.hasOwn(feedManifests, value)
}

const entryStart = /^\s+-\s+([A-Za-z][\w-]*):\s+(.*)$/
const entryLine = /^\s+([A-Za-z][\w-]*):\s+(.*)$/

function toFile(fields: Map<string, string>, manifest: string): FeedFile {
	const url = fields.get("url")
	const sha512 = fields.get("sha512")
	const size = Number(fields.get("size"))

	if (!url || !sha512 || !Number.isSafeInteger(size)) {
		throw new Error(`${manifest}: a files entry lacks url, sha512 or size`)
	}

	return { url, sha512, size, isAdminRightsRequired: fields.get("isAdminRightsRequired") === "true" }
}

// js-yaml, which clients load the manifest with, throws on a duplicated mapping key, failing every update check.
function setOnce(map: Map<string, string>, key: string, value: string, manifest: string): void {
	if (map.has(key)) {
		throw new Error(`${manifest}: duplicate key "${key}"`)
	}

	map.set(key, value)
}

export function parseFeed(text: string, manifest: string): Feed {
	const top = new Map<string, string>()
	const files: FeedFile[] = []
	let entry: Map<string, string> | null = null

	for (const line of manifestLines(text, manifest)) {
		if (line.trim() === "") {
			continue
		}

		const start = entryStart.exec(line)

		if (start) {
			if (entry) {
				files.push(toFile(entry, manifest))
			}

			entry = new Map([[start[1] ?? "", unquote(start[2] ?? "")]])

			continue
		}

		const field = entryLine.exec(line)

		if (field && entry) {
			setOnce(entry, field[1] ?? "", unquote(field[2] ?? ""), manifest)

			continue
		}

		const key = topLine.exec(line)

		if (!key) {
			throw new Error(`${manifest}: unexpected line "${line}"`)
		}

		if (entry) {
			files.push(toFile(entry, manifest))
			entry = null
		}

		setOnce(top, key[1] ?? "", unquote(key[2] ?? ""), manifest)
	}

	if (entry) {
		files.push(toFile(entry, manifest))
	}

	if (files.length === 0) {
		throw new Error(`${manifest}: no files entries`)
	}

	return { top, files }
}

export async function hashStream(stream: Readable): Promise<{ sha512: string; size: number }> {
	const hash = createHash("sha512")
	let size = 0

	for await (const chunk of stream) {
		const buffer = chunk as Buffer

		hash.update(buffer)
		size += buffer.length
	}

	return { sha512: hash.digest("base64"), size }
}

export async function hashFile(path: string): Promise<{ sha512: string; size: number } | null> {
	const info = await stat(path).catch(() => null)

	if (!info?.isFile()) {
		return null
	}

	return hashStream(createReadStream(path))
}

/**
 * Rewrites every sha512/size in a manifest from the files on disk (the root `sha512` follows `path`). Line-based, so
 * the rest of the manifest keeps electron-builder's exact bytes. Returns the new text and the urls that changed.
 */
export function rewriteFeed(
	text: string,
	actual: ReadonlyMap<string, { sha512: string; size: number }>
): { text: string; changed: string[] } {
	const changed = new Set<string>()
	const lines = text.split("\n")
	const root = parseFeed(text, "manifest").top.get("path")
	let url: string | null = null

	const out = lines.map(line => {
		const start = entryStart.exec(line)

		if (start) {
			url = start[1] === "url" ? unquote(start[2] ?? "") : null

			return line
		}

		const field = entryLine.exec(line)

		if (field && url !== null) {
			const real = actual.get(url)
			const indent = line.slice(0, line.indexOf(field[1] ?? ""))

			if (real && field[1] === "sha512" && unquote(field[2] ?? "") !== real.sha512) {
				changed.add(url)

				return `${indent}sha512: ${real.sha512}`
			}

			if (real && field[1] === "size" && Number(field[2]) !== real.size) {
				changed.add(url)

				return `${indent}size: ${real.size}`
			}

			return line
		}

		url = null

		const key = topLine.exec(line)
		const real = root === undefined ? undefined : actual.get(root)

		if (key?.[1] === "sha512" && root !== undefined && real && unquote(key[2] ?? "") !== real.sha512) {
			changed.add(root)

			return `sha512: ${real.sha512}`
		}

		return line
	})

	return { text: out.join("\n"), changed: [...changed] }
}

/**
 * Lists `files` after the manifest's last `files` entry, in electron-builder's entry shape (isAdminRightsRequired only
 * when set). The root `path` and `sha512` keep naming files[0]. A url already listed, or listed twice, throws: clients
 * pick the first entry that matches, so a second one would never be read.
 */
export function appendFeedFiles(text: string, files: readonly FeedFile[]): string {
	const listed = new Set(parseFeed(text, "manifest").files.map(file => file.url))

	for (const file of files) {
		if (listed.has(file.url)) {
			throw new Error(`manifest: ${file.url} is already listed`)
		}

		listed.add(file.url)
	}

	const lines = text.split("\n")
	let inFiles = false
	let last = -1

	for (const [index, line] of lines.entries()) {
		if (entryStart.test(line) || entryLine.test(line)) {
			if (inFiles) {
				last = index
			}

			continue
		}

		inFiles = line === "files:"
	}

	if (last === -1) {
		throw new Error("manifest: no files entries to append after")
	}

	const added = files.flatMap(file => [
		`  - url: ${file.url}`,
		`    sha512: ${file.sha512}`,
		`    size: ${String(file.size)}`,
		...(file.isAdminRightsRequired ? ["    isAdminRightsRequired: true"] : [])
	])

	lines.splice(last + 1, 0, ...added)

	return lines.join("\n")
}

/** The manifest's top-level stagingPercentage: null when absent (100 %); a value outside 0-100 throws. */
export function stagingPercentage(feed: Feed, manifest: string): number | null {
	return parseStagingPercentage(feed.top.get("stagingPercentage"), manifest)
}

export type RolloutMode = "percentage" | "pause" | "rollback" | "promote"

const stableVersion = /^(\d+)\.(\d+)\.(\d+)$/

/**
 * Why a rollout must not touch the feed, or null. Every local manifest must be `version`; the live copy of each must
 * serve it (percentage, pause), something strictly newer (rollback, which re-points to an older stored release) or
 * something strictly older (promote, which points to a newer stored release). A null live copy is one the feed does not
 * serve; only promote accepts it, as the feed has no pointer yet or the live version lacks that manifest.
 */
export function rolloutRefusal(mode: RolloutMode, version: string, local: readonly Feed[], live: readonly (Feed | null)[]): string | null {
	if (!stableVersion.test(version)) {
		return `${version} is not a stable X.Y.Z version`
	}

	if (local.length === 0) {
		return "no local manifests"
	}

	if (local.length !== live.length) {
		return `${local.length} local manifests but ${live.length} live ones`
	}

	for (const feed of local) {
		const found = feed.top.get("version") ?? "missing"

		if (found !== version) {
			return `a local manifest is version ${found}, expected ${version}`
		}
	}

	for (const feed of live) {
		if (feed === null) {
			if (mode !== "promote") {
				return "the live feed does not serve every manifest"
			}

			continue
		}

		const served = feed.top.get("version") ?? "missing"

		if (mode === "promote") {
			if (!(compareStableVersions(served, version) < 0)) {
				return `the live feed serves ${served}; a promote needs a version newer than it, got ${version}`
			}

			continue
		}

		if (mode === "rollback" && !(compareStableVersions(version, served) < 0)) {
			return `the live feed serves ${served}; a rollback needs a version older than it, got ${version}`
		}

		if (mode !== "rollback" && served !== version) {
			return `the live feed serves ${served}, not ${version}`
		}
	}

	return null
}

/**
 * Whether a local manifest is the live one apart from its stagingPercentage, so staging or pausing the live release
 * republishes exactly its hashes and sizes. The live copy is the one the release Worker serves for `version`, with its
 * file urls pointed at that version's release files.
 */
export function sameApartFromStaging(localText: string, liveText: string, version: string): boolean {
	return withVersionedFileUrls(withStagingPercentage(localText, null), version) === withStagingPercentage(liveText, null)
}

/**
 * The stagingPercentage a rollout writes, null meaning no key: pause is 0, percentage the given value, rollback the
 * given value or 100 %, in canonical form.
 */
export function rolloutStaging(mode: RolloutMode, percentage: number | undefined): number | null {
	const value = mode === "pause" ? 0 : (percentage ?? (mode === "rollback" || mode === "promote" ? 100 : undefined))

	if (value === undefined) {
		throw new Error("percentage needs a value from 0 to 100")
	}

	return canonicalStagingPercentage(value)
}

const SUMS_LINE = /^([0-9a-f]{64}) [ *](.+)$/

/**
 * The manifests a GNU-format SHA256SUMS (as release-desktop.yml writes it) lists, with their SHA-256. Throws on a line
 * of any other shape, or when it lists no manifest.
 */
export function summedManifests(sums: string): { name: string; sha256: string }[] {
	const manifests: { name: string; sha256: string }[] = []

	for (const line of sums.split("\n")) {
		if (line === "") {
			continue
		}

		const match = SUMS_LINE.exec(line)

		if (!match?.[1] || !match[2]) {
			throw new Error(`SHA256SUMS: unexpected line ${JSON.stringify(line)}`)
		}

		if (/^latest.*\.yml$/.test(match[2])) {
			manifests.push({ name: match[2], sha256: match[1] })
		}
	}

	if (manifests.length === 0) {
		throw new Error("SHA256SUMS lists no latest*.yml")
	}

	return manifests
}
