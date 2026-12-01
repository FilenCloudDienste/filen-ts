/**
 * The release rules: object and manifest names, stable versions and their order, the lines of an electron-updater
 * manifest and the file URLs of the desktop update manifests the release Worker serves. Shared by the Worker, its
 * plain-Node release scripts and the desktop feed scripts (plain Node, imported relatively), so it stays import-free
 * and free of Node-only APIs.
 */

/** A stable release version, x.y.z; groups 1-3 are its parts. Only stable releases are published. */
export const STABLE_VERSION = /^(\d+)\.(\d+)\.(\d+)$/

export function isStableVersion(version: string): boolean {
	return STABLE_VERSION.test(version)
}

const MANIFEST_NAME = /^latest.*\.yml$/

/** An electron-updater manifest (latest.yml, latest-mac.yml, latest-linux.yml, ...). */
export function isManifestName(name: string): boolean {
	return MANIFEST_NAME.test(name)
}

/** A top-level `key: value` line: group 1 the key, group 2 the raw scalar (absent for a bare `key:`). */
export const MANIFEST_TOP_LINE = /^([A-Za-z][\w-]*):(?:\s+(.*))?$/

/** A plain or quoted scalar's value: single quotes unescape `''`, double quotes are stripped. */
export function unquoteManifestScalar(value: string): string {
	const trimmed = value.trim()

	if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
		return trimmed.slice(1, -1).replaceAll("''", "'")
	}

	if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
		return trimmed.slice(1, -1)
	}

	return trimmed
}

/**
 * The manifest's lines. A `\r` anywhere throws: js-yaml's dump ends lines in `\n` only, so a CRLF manifest is not
 * electron-builder output, and reading it would leave a carriage return in every value.
 */
export function manifestLines(text: string, manifest: string): string[] {
	if (text.includes("\r")) {
		throw new Error(`${manifest}: unexpected line ending "\\r"; manifests end lines in "\\n" only`)
	}

	return text.split("\n")
}

/** A single path segment that cannot escape or split its version directory. */
export function isObjectName(name: string): boolean {
	if (name.length === 0 || name === "." || name === "..") {
		return false
	}

	for (let i = 0; i < name.length; i++) {
		const code = name.charCodeAt(i)

		// C0 controls, "/", "\" and DEL.
		if (code < 0x20 || code === 0x2f || code === 0x5c || code === 0x7f) {
			return false
		}
	}

	return true
}

// A files entry's url (any key may open the entry) or the top-level legacy path, as js-yaml dumps them.
const FILE_URL_LINE = /^(\s+(?:-\s+)?url:[ \t]+|path:[ \t]+)(.*)$/
const SCHEME = /^[A-Za-z][A-Za-z\d+.-]*:/

// The scalar's quote, its raw content and its value, or null for a double-quoted scalar with escapes or one with
// surrounding whitespace (a carriage return included), which js-yaml never writes.
function scalar(raw: string): { quote: string; inner: string; value: string } | null {
	if (raw.trim() !== raw) {
		return null
	}

	const first = raw[0]
	const quote = raw.length >= 2 && (first === "'" || first === '"') && raw.endsWith(first) ? first : ""
	const inner = quote === "" ? raw : raw.slice(1, -1)

	return quote === '"' && inner.includes("\\") ? null : { quote, inner, value: unquoteManifestScalar(raw) }
}

/**
 * The manifest with every file URL that is a bare release file name (`files[].url` and the top-level legacy `path`)
 * turned into `../releases/<version>/<name>`. Served from /desktop/latest/, that resolves to the version's immutable
 * copy, so electron-updater, which finds the installed version's blockmap by swapping the version inside the file URL's
 * path, asks for /desktop/releases/<installed>/<name>.blockmap. Absolute URLs, paths and every other byte are kept.
 * Lines are matched one by one, so the manifest must be electron-builder's flat dump: an indented `url:` line inside a
 * block scalar would be rewritten too (the feed scripts' parseFeed refuses any other shape).
 */
export function withVersionedFileUrls(text: string, version: string): string {
	if (!isObjectName(version)) {
		throw new Error(`Invalid release version: ${JSON.stringify(version)}`)
	}

	const prefix = `../releases/${version}/`

	return text
		.split("\n")
		.map(line => {
			const match = FILE_URL_LINE.exec(line)
			const parsed = match === null ? null : scalar(match[2] ?? "")

			if (match === null || parsed === null || !isObjectName(parsed.value) || SCHEME.test(parsed.value)) {
				return line
			}

			return `${match[1] ?? ""}${parsed.quote}${prefix}${parsed.inner}${parsed.quote}`
		})
		.join("\n")
}

/**
 * Negative when stable version `a` is older than `b`, compared numerically per part (4.0.9 is older than 4.0.10); NaN
 * when either is not x.y.z.
 */
export function compareStableVersions(a: string, b: string): number {
	const left = STABLE_VERSION.exec(a)
	const right = STABLE_VERSION.exec(b)

	if (!left || !right) {
		return Number.NaN
	}

	for (let part = 1; part <= 3; part++) {
		const difference = Number(left[part]) - Number(right[part])

		if (difference !== 0) {
			return difference
		}
	}

	return 0
}
