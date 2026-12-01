/**
 * Top-level lines of an electron-updater manifest (latest*.yml) as electron-builder writes it with js-yaml: flat
 * `key: value` scalars at column 0. Shared by the desktop feed scripts and the release upload plan (plain Node,
 * imported relatively), so it stays import-free and free of Node-only APIs.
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
