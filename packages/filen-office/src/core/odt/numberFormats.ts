// style:num-format (Part 3 §19.500) as w:numFmt: the formats page numbers and notes take (an unknown one is none of
// theirs), which list levels take with more.
export const NUMBER_FORMATS: Readonly<Record<string, string>> = {
	"1": "decimal",
	a: "lowerLetter",
	A: "upperLetter",
	i: "lowerRoman",
	I: "upperRoman"
}

// text:start-numbering-at (Part 3 §19.856) of footnotes as w:numRestart. "chapter" restarts at each chapter heading,
// which WordprocessingML has no form for: read as each section, the nearest.
export const NOTE_RESTARTS: Readonly<Record<string, string>> = { document: "continuous", chapter: "eachSect", page: "eachPage" }
