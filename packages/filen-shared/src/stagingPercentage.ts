/**
 * electron-updater's `stagingPercentage`: the share of installs (0-100) a desktop update manifest is offered to. The
 * one place it is parsed and written, for the desktop feed scripts (plain Node) and the release Worker, so it stays
 * import-free and free of Node-only APIs. No key means 100 %; a key of 100 would exclude an install whose staging id
 * maps to exactly 1.0 (electron-updater offers only when `percentage < stagingPercentage`), so 100 is written as no
 * key. Parsing is stricter than electron-updater's parseInt on purpose: only the canonical 0-100 this module writes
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

/** The value written to a manifest: null (no key) for a full rollout, 100 included; anything outside 0-100 throws. */
export function canonicalStagingPercentage(value: number | null): number | null {
	if (value !== null && !VALID.test(String(value))) {
		throw invalid(KEY, String(value))
	}

	return value === 100 ? null : value
}

/**
 * The manifest with every top-level `stagingPercentage:` line dropped and, unless the canonical value is null,
 * `stagingPercentage: <value>` prepended. Every other byte is kept. The canonical serialization the release Worker
 * reproduces.
 */
export function withStagingPercentage(text: string, value: number | null): string {
	const canonical = canonicalStagingPercentage(value)
	const rest = text
		.split("\n")
		.filter(line => !line.startsWith(`${KEY}:`))
		.join("\n")

	return canonical === null ? rest : `${KEY}: ${canonical}\n${rest}`
}
