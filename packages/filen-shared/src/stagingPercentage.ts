/**
 * electron-updater's `stagingPercentage`: the share of installs (0-100) a desktop update manifest is offered to. The
 * one place it is parsed and written, for the desktop feed scripts (plain Node) and the release Worker, so it stays
 * import-free and free of Node-only APIs. No key means 100 %; a key of 100 would exclude an install whose staging id
 * maps to exactly 1.0 (electron-updater offers only when `percentage < stagingPercentage`), so callers pass null for
 * 100. Parsing is stricter than electron-updater's parseInt on purpose: only the canonical 0-100 this module writes
 * passes, so a hand-edited value fails a check instead of meaning something else to clients.
 */

const KEY = "stagingPercentage"
const VALID = /^(?:100|[1-9]?\d)$/

function invalid(manifest: string, raw: string): Error {
	return new Error(`${manifest}: stagingPercentage must be an integer from 0 to 100, got "${raw}"`)
}

/** The manifest's top-level value: null when absent, otherwise an integer from 0 to 100; anything else throws. */
export function parseStagingPercentage(raw: string | undefined, manifest: string): number | null {
	if (raw === undefined) {
		return null
	}

	if (!VALID.test(raw)) {
		throw invalid(manifest, raw)
	}

	return Number(raw)
}

/**
 * The manifest with every top-level `stagingPercentage:` line dropped and, for a non-null value, `stagingPercentage:
 * <value>` prepended. Every other byte is kept. The canonical serialization the release Worker reproduces.
 */
export function withStagingPercentage(text: string, value: number | null): string {
	if (value !== null && !VALID.test(String(value))) {
		throw invalid(KEY, String(value))
	}

	const rest = text
		.split("\n")
		.filter(line => !line.startsWith(`${KEY}:`))
		.join("\n")

	return value === null ? rest : `${KEY}: ${value}\n${rest}`
}
