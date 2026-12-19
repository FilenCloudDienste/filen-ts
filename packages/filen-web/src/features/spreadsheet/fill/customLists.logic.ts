// The user's custom lists (Excel's Edit Custom Lists, Calc's Sort Lists): each its entries in order, which the fill
// handle and the Series dialog's AutoFill step through as through the day and month names.

export type CustomLists = readonly (readonly string[])[]

// What one entry, one list and all lists hold at most: every fill reads them.
export const MAX_LIST_ENTRY = 80
export const MAX_LIST_ENTRIES = 2000
export const MAX_LISTS = 1000

// A list as typed: entries one per line or apart by commas, as Excel's dialog takes them, blank ones left out.
export function parseListEntries(text: string): string[] {
	return text
		.split(/[\n,]/)
		.map(entry => entry.trim())
		.filter(entry => entry !== "")
}

// A list as the entries box shows it: one entry per line.
export function listText(list: readonly string[]): string {
	return list.join("\n")
}

// Why a typed list cannot be kept, or null: it needs two entries, none too long, and not too many.
export function listProblem(entries: readonly string[]): "tooFew" | "tooLong" | "tooMany" | null {
	if (entries.length < 2) return "tooFew"
	if (entries.length > MAX_LIST_ENTRIES) return "tooMany"
	if (entries.some(entry => entry.length > MAX_LIST_ENTRY)) return "tooLong"

	return null
}

// Stored lists as kept: each list's entries trimmed, a list that is no longer one (fewer than two entries) dropped.
export function keptLists(lists: CustomLists): CustomLists {
	return lists
		.slice(0, MAX_LISTS)
		.map(list =>
			list
				.slice(0, MAX_LIST_ENTRIES)
				.map(entry => entry.trim().slice(0, MAX_LIST_ENTRY))
				.filter(entry => entry !== "")
		)
		.filter(list => list.length >= 2)
}
