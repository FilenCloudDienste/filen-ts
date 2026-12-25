// style:num-format (Part 3 §19.500) as w:numFmt: the formats page numbers and notes take (an unknown one is none of
// theirs), which list levels take with more.
export const NUMBER_FORMATS: Readonly<Record<string, string>> = {
	"1": "decimal",
	a: "lowerLetter",
	A: "upperLetter",
	i: "lowerRoman",
	I: "upperRoman"
}

// The same formats as a page number field's \* switch (ECMA-376 Part 1 §17.16.4.3).
export const NUMBER_SWITCHES: ReadonlyMap<string, string> = new Map([
	["1", "Arabic"],
	["a", "alphabetic"],
	["A", "ALPHABETIC"],
	["i", "roman"],
	["I", "ROMAN"]
])

// Whether a text:page-number is of another page than the current one: its text:select-page and text:page-adjust (Part 3
// §7.3.3).
export function ofOtherPage(select: string | undefined, adjust: string | undefined): boolean {
	return (select ?? "current") !== "current" || (Number(adjust) || 0) !== 0
}

// The switch of a PAGE field standing for such a number: \* MERGEFORMAT (§17.16.4.3), which changes nothing it shows. The
// case of its letters after the first says which page, never all capitals, for the writer to tell one from another.
export function otherPageSwitch(select: string | undefined, adjust: string | undefined): string {
	const offset = Math.trunc(Number(adjust) || 0) % 341
	const which = 3 * (offset < 0 ? offset + 341 : offset) + (select === "next" ? 1 : select === "previous" ? 2 : 0)

	return `\\* M${[..."ergeformat"].map((letter, bit) => ((which >> bit) & 1 ? letter.toUpperCase() : letter)).join("")}`
}

export const OTHER_PAGE_SWITCH = /\\\* (?!MERGEFORMAT\b)M[Ee][Rr][Gg][Ee][Ff][Oo][Rr][Mm][Aa][Tt]\b/u

// text:start-numbering-at (Part 3 §19.856) of footnotes as w:numRestart. "chapter" restarts at each chapter heading,
// which WordprocessingML has no form for: read as each section, the nearest.
export const NOTE_RESTARTS: Readonly<Record<string, string>> = { document: "continuous", chapter: "eachSect", page: "eachPage" }
