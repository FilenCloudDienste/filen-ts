// E2e views of the OPFS kv. The password canary's (e2e/helpers/passwordCanary.ts): every row whose key or stored value
// holds a needle. Values are envelope strings (@filen/shared/session), so the needle is also matched in the form JSON
// writes it in. The macro specs': a digest of every row, to show a run changed nothing. Only the e2e hooks import this.

type EntriesPage = (prefix: string, after: string | null, limit: number) => Promise<[string, string][]>

const PAGE_ROWS = 2000

// The needle as it appears inside a JSON string literal (quotes, backslashes and control characters escaped).
function jsonEscaped(needle: string): string {
	return JSON.stringify(needle).slice(1, -1)
}

export function kvRowHolds(key: string, raw: string, needle: string): boolean {
	const escaped = jsonEscaped(needle)

	return key.includes(needle) || raw.includes(needle) || raw.includes(escaped)
}

// The keys of every row that holds the needle, read a page at a time so no single message carries the whole store.
export async function kvKeysHolding(entriesPage: EntriesPage, needle: string): Promise<string[]> {
	const found: string[] = []
	let after: string | null = null

	for (;;) {
		const rows = await entriesPage("", after, PAGE_ROWS)

		for (const [key, raw] of rows) {
			if (kvRowHolds(key, raw, needle)) {
				found.push(key)
			}
		}

		if (rows.length < PAGE_ROWS) {
			return found
		}

		after = rows.at(-1)?.[0] ?? null
	}
}

// FNV-1a over the UTF-16 units of a value: enough to tell a changed row from an unchanged one in a test.
function fnv1a(text: string): string {
	let hash = 0x811c9dc5

	for (let i = 0; i < text.length; i++) {
		hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193)
	}

	return (hash >>> 0).toString(16).padStart(8, "0")
}

// Every row of the kv as "key hash:length", in key order, read a page at a time: two snapshots are equal exactly when
// no row was added, removed or changed between them (to the hash's certainty), without carrying the values out.
export async function kvRowDigests(entriesPage: EntriesPage): Promise<string[]> {
	const digests: string[] = []
	let after: string | null = null

	for (;;) {
		const rows = await entriesPage("", after, PAGE_ROWS)

		for (const [key, raw] of rows) {
			digests.push(`${key} ${fnv1a(raw)}:${String(raw.length)}`)
		}

		if (rows.length < PAGE_ROWS) {
			return digests
		}

		after = rows.at(-1)?.[0] ?? null
	}
}
