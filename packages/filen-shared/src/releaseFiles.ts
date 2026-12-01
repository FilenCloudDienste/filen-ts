/**
 * Release file names, stable-version order and the file URLs of the desktop update manifests the release Worker serves.
 * Shared by the Worker, its plain-Node release scripts and the desktop feed scripts (plain Node, imported relatively),
 * so it stays import-free and free of Node-only APIs.
 */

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

// The scalar's quote and its unescaped content, or null for a double-quoted scalar with escapes.
function scalar(raw: string): { quote: string; inner: string; value: string } | null {
	if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) {
		const inner = raw.slice(1, -1)

		return { quote: "'", inner, value: inner.replaceAll("''", "'") }
	}

	if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
		const inner = raw.slice(1, -1)

		return inner.includes("\\") ? null : { quote: '"', inner, value: inner }
	}

	return { quote: "", inner: raw, value: raw }
}

/**
 * The manifest with every file URL that is a bare release file name (`files[].url` and the top-level legacy `path`)
 * turned into `../releases/<version>/<name>`. Served from /desktop/latest/, that resolves to the version's immutable
 * copy, so electron-updater, which finds the installed version's blockmap by swapping the version inside the file URL's
 * path, asks for /desktop/releases/<installed>/<name>.blockmap. Absolute URLs, paths and every other byte are kept.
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

const STABLE_VERSION_PARTS = /^(\d+)\.(\d+)\.(\d+)$/

/**
 * Negative when stable version `a` is older than `b`, compared numerically per part (4.0.9 is older than 4.0.10); NaN
 * when either is not x.y.z.
 */
export function compareStableVersions(a: string, b: string): number {
	const left = STABLE_VERSION_PARTS.exec(a)
	const right = STABLE_VERSION_PARTS.exec(b)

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
