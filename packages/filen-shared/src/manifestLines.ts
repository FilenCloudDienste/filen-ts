/**
 * Lines of an electron-updater manifest (latest*.yml) as electron-builder writes it with js-yaml: `\n` line endings and
 * flat top-level `key: value` scalars at column 0. Shared by the desktop feed scripts and the release upload plan
 * (plain Node, imported relatively), so it stays import-free and free of Node-only APIs.
 */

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
