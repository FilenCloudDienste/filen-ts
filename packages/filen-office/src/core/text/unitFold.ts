// Lower case for case-blind matching where every UTF-16 unit stays one, so offsets in the folded text are offsets in
// the text.

// Final sigma as sigma: lower-casing makes a capital one either by the letters around it, so the same letter of a
// search text and of the text searched could differ. Of text already lower-cased.
export function foldSigma(text: string): string {
	return text.includes("ς") ? text.replaceAll("ς", "σ") : text
}

// The whole text at once where that keeps its length (no unit expands, the common case), else each unit whose lower
// case is one unit.
export function foldText(text: string): string {
	const lower = text.toLowerCase()

	if (lower.length === text.length) return foldSigma(lower)

	let folded = ""

	for (let i = 0; i < text.length; i++) {
		const unit = text.charAt(i)
		const lowered = unit.toLowerCase()

		folded += lowered.length === 1 ? lowered : unit
	}

	return foldSigma(folded)
}
