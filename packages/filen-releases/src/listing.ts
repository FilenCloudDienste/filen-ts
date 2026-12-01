import type { ReleasesBucket, StoredObject } from "./bucket.ts"
import { isStableVersion } from "./layout.ts"

// The most list calls one index page makes; a longer listing is cut off rather than costing unbounded R2 operations.
export const MAX_LIST_PAGES = 20

export interface IndexRow {
	href: string
	label: string
	size?: number
	uploaded?: Date
	note?: string
}

function versionParts(version: string): number[] {
	return version.split(".").map(Number)
}

// Stable x.y.z versions newest first, then any other name in lexicographic order.
export function compareVersionsDesc(a: string, b: string): number {
	const stableA = isStableVersion(a)
	const stableB = isStableVersion(b)

	if (stableA !== stableB) {
		return stableA ? -1 : 1
	}

	if (!stableA) {
		return a < b ? -1 : a > b ? 1 : 0
	}

	const partsA = versionParts(a)
	const partsB = versionParts(b)

	for (let i = 0; i < 3; i++) {
		const difference = (partsB[i] ?? 0) - (partsA[i] ?? 0)

		if (difference !== 0) {
			return difference
		}
	}

	return 0
}

// Every object and delimited prefix directly under prefix, up to MAX_LIST_PAGES pages.
export async function listAll(bucket: ReleasesBucket, prefix: string): Promise<{ objects: StoredObject[]; prefixes: string[] }> {
	const objects: StoredObject[] = []
	const prefixes: string[] = []
	let cursor: string | undefined

	for (let page = 0; page < MAX_LIST_PAGES; page++) {
		const listed = await bucket.list(cursor === undefined ? { prefix, delimiter: "/" } : { prefix, delimiter: "/", cursor })

		objects.push(...listed.objects)
		prefixes.push(...listed.delimitedPrefixes)

		if (!listed.truncated || listed.cursor === undefined) {
			break
		}

		cursor = listed.cursor
	}

	return { objects, prefixes }
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }

function escapeHtml(text: string): string {
	return text.replace(/[&<>"']/g, char => ESCAPES[char] ?? char)
}

// hrefs are decoded paths; each segment is percent-encoded here.
function encodePath(path: string): string {
	return path.split("/").map(encodeURIComponent).join("/")
}

function cell(value: string | undefined): string {
	return `<td>${value === undefined ? "" : escapeHtml(value)}</td>`
}

export function renderIndex(title: string, rows: IndexRow[]): string {
	const body = rows
		.map(
			row =>
				`<tr><td><a href="${escapeHtml(encodePath(row.href))}">${escapeHtml(row.label)}</a></td>${cell(
					row.size === undefined ? undefined : String(row.size)
				)}${cell(row.uploaded?.toISOString())}${cell(row.note)}</tr>`
		)
		.join("\n")

	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,sans-serif;margin:2rem}td{padding:0.25rem 2rem 0.25rem 0}</style>
</head>
<body>
<h1>${escapeHtml(title)}</h1>
<table>
${body}
</table>
</body>
</html>
`
}
