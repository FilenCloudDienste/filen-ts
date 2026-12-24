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

export function sameLists(a: CustomLists, b: CustomLists): boolean {
	return a === b || (a.length === b.length && a.every((list, index) => listText(list) === listText(b[index] ?? [])))
}

// The edit from `base` to `edited` applied to `current`, which may have changed since `base` was read: lists are told
// apart by their entries. A list edited in place keeps its place, or is added when `current` no longer has it.
export function mergeLists(current: CustomLists, base: CustomLists, edited: CustomLists): CustomLists {
	if (sameLists(current, base)) return edited

	const before = base.map(listText)
	const after = new Set(edited.map(listText))
	const replaced = new Map<string, readonly string[]>()
	const added: (readonly string[])[] = []
	let next = 0

	for (const list of edited) {
		const at = before.indexOf(listText(list), next)
		const old = before[next]

		if (at !== -1) {
			next = at + 1
		} else if (old !== undefined && !after.has(old)) {
			replaced.set(old, list)
			next++
		} else {
			added.push(list)
		}
	}

	const removed = new Set(before.filter(text => !after.has(text)))
	const merged = new Map<string, readonly string[]>()
	const keep = (list: readonly string[]): void => {
		if (!merged.has(listText(list))) merged.set(listText(list), list)
	}

	for (const list of current) {
		const text = listText(list)
		const replacement = replaced.get(text)

		if (replacement !== undefined) {
			keep(replacement)
			replaced.delete(text)
		} else if (!removed.has(text)) {
			keep(list)
		}
	}

	for (const list of [...replaced.values(), ...added]) keep(list)

	return [...merged.values()]
}
