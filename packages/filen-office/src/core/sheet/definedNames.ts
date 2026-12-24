// Defined names as Excel takes them (ECMA-376 Part 1 §18.2.5 definedName; support.microsoft.com "Names in
// formulas"): a letter, "_" or "\" first, then letters, digits, "_", ".", "\", "?" and what scripts write within words
// (combining marks, joiners); never a cell's or an R1C1 reference's shape; at most 255 characters; unique whatever their
// case within their scope (the workbook, or one sheet). Built-in names are written with the _xlnm. prefix and shown
// without it.

export const MAX_DEFINED_NAME = 255

// The prefix a built-in name (Print_Area, _FilterDatabase) has in the file.
export const BUILT_IN_NAME_PREFIX = "_xlnm."

const NAME_CHAR = /[\p{L}\p{M}\p{N}_.\\?\u200C\u200D]/u
const NAME = new RegExp(`^[\\p{L}_\\\\]${NAME_CHAR.source}*$`, "u")
// What only continues the character before it: combining marks and joiners.
const CONTINUES = /[\p{M}\u200C\u200D]/u
// Picks how the character before it is drawn (text or emoji); not seen itself.
const VARIATION_SELECTOR = /[\uFE00-\uFE0F]/
// A cell's shape, in or past the grid (A1, XFD1048576, ZZZ9).
const CELL_SHAPED = /^[A-Za-z]{1,3}[0-9]+$/
// An R1C1 reference's shape: R, C, RC, R1, C1, R1C1.
const R1C1_SHAPED = /^(?:[Rr][0-9]*)?(?:[Cc][0-9]*)?$/

export type DefinedNameProblem =
	// Nothing typed.
	| "empty"
	| "tooLong"
	// A character a name cannot hold, or one it cannot start with.
	| "invalid"
	// Reads as a cell or an R1C1 reference, or as a logical value.
	| "reference"
	// A built-in name's prefix.
	| "reserved"

// Whether a name has the prefix of the built-in ones, whatever its case.
export function builtInName(name: string): boolean {
	return name.toLowerCase().startsWith(BUILT_IN_NAME_PREFIX)
}

// What is wrong with `name` as a new defined name's; null when nothing is.
export function definedNameProblem(name: string): DefinedNameProblem | null {
	if (name === "") return "empty"
	if (name.length > MAX_DEFINED_NAME) return "tooLong"
	if (builtInName(name)) return "reserved"
	if (!NAME.test(name)) return "invalid"
	if (CELL_SHAPED.test(name) || R1C1_SHAPED.test(name) || /^(?:TRUE|FALSE)$/i.test(name)) return "reference"

	return null
}

// A name as the user reads it: a built-in one without its prefix ("Print_Area").
export function shownDefinedName(name: string): string {
	return name.startsWith(BUILT_IN_NAME_PREFIX) ? name.slice(BUILT_IN_NAME_PREFIX.length) : name
}

// Whether two names are the same name (whatever their case, a built-in one with or without its prefix).
export function sameDefinedName(a: string, b: string): boolean {
	return shownDefinedName(a).toUpperCase() === shownDefinedName(b).toUpperCase()
}

// A name made from a label (Create from Selection), as Excel makes it: each character a name cannot hold as "_",
// "_" first when the first cannot start one or the name reads as a reference. A mark or joiner whose own character became
// "_" does too, so an emoji leaves nothing invisible in the name. Null for an empty label.
export function nameFromLabel(label: string): string | null {
	const trimmed = label.trim()

	if (trimmed === "") return null

	// Only the characters a name can keep are looked at: a label may be a whole cell's text.
	let name = ""
	let kept = 0
	let holds = false

	for (const char of trimmed) {
		if (kept === MAX_DEFINED_NAME) break

		holds = NAME_CHAR.test(char) && !VARIATION_SELECTOR.test(char) && (holds || !CONTINUES.test(char))
		name += holds ? char : "_"
		kept++
	}

	if (!/^[\p{L}_\\]/u.test(name) || definedNameProblem(name) === "reference") name = `_${name}`

	name = name.slice(0, MAX_DEFINED_NAME)

	return definedNameProblem(name) === null ? name : null
}
