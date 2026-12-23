import { ellipsizedUtf8, fittedName } from "@filen/shared/driveKeepBoth"

// The names of converted and edited copies, NFC, the base cut to keep each within the drive's limit (fittedName).
// Worker modules use this too: import nothing heavy.

// The longest suffix kept whole: a list of pages has no bound of its own, and would leave no room for the name.
const MAX_SUFFIX_BYTES = 200

// The name without its last extension; a leading dot is no extension.
function copyBase(original: string): string {
	const normalized = original.normalize("NFC")
	const dot = normalized.lastIndexOf(".")

	return dot > 0 ? normalized.slice(0, dot) : normalized
}

// "budget.xls" → "budget.xlsx", or "budget (2).xlsx", "(3)"… while `taken` says the name is in use.
export async function convertedCopyName(original: string, extension: string, taken: (name: string) => Promise<boolean>): Promise<string> {
	const base = copyBase(original)

	for (let attempt = 1; ; attempt++) {
		const counter = attempt === 1 ? "" : ` (${String(attempt)})`
		const candidate = fittedName(base, `.${extension}`, (fitted, ext) => `${fitted}${counter}${ext}`)

		if (!(await taken(candidate))) {
			return candidate
		}
	}
}

// "photo.jpg" → "photo (edited).jpg", then "photo (edited 2).jpg"… as `suffix(n)` words it ("edited", "edited 2"),
// skipping names in `taken` (lowercased: names are case-insensitive).
export function editedCopyName(original: string, extension: string, suffix: (n: number) => string, taken: ReadonlySet<string>): string {
	const base = copyBase(original)
	const unnumbered = suffix(1)
	const kept = ellipsizedUtf8(unnumbered, MAX_SUFFIX_BYTES)

	for (let n = 1; ; n++) {
		// A cut suffix is numbered after the cut, so every n still gives another name.
		const words = kept === unnumbered ? suffix(n) : n === 1 ? kept : `${kept} ${String(n)}`
		const candidate = fittedName(base, `.${extension}`, (fitted, ext) => `${fitted} (${words})${ext}`)

		if (!taken.has(candidate.toLowerCase())) {
			return candidate
		}
	}
}
