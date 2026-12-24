// Containers (block quotes, list items, footnotes) a document may nest before it is shown as its source. The parser
// recurses once per level and takes quadratic time in the depth: a few KB of "- - - -" freeze the tab, then overflow
// the stack.
export const MAX_MARKDOWN_NESTING = 100

const LINE_BREAK = /\r\n|[\r\n]/
const FOOTNOTE = String.raw`\[\^(?:[^\]\\\r\n]|\\[^\r\n])+\]:`
// An ordered marker has at most nine digits; a list marker ends in whitespace or the line's end, ">" needs neither.
const MARKER = new RegExp(String.raw`>|(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$)|${FOOTNOTE}`, "y")
// A line nested MAX_MARKDOWN_NESTING deep: a tab is four columns, so its prefix may be half as long.
const DEEP_LINE = new RegExp(String.raw`(?:^|[\r\n\uFEFF])(?:[ \t>*+\-\d.)]|${FOOTNOTE}){${String(MAX_MARKDOWN_NESTING / 2)}}`)
const FENCE_OPEN = /^(?:(`{3,})[^`]*|(~{3,})[^]*)$/
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/
// HTML, display math and an indented fence may hold a fence's line as their own text: with one of them in the document,
// a line alone no longer tells what is inside a fence.
const FENCE_HOLDER = /(?:^|[\r\n])(?: {0,3}(?:<|\$\$)| {1,3}(?:```|~~~))/

// Where the thematic break ending the line starts ("- - -" is a rule, not three lists), its length without one.
function ruleStart(line: string): number {
	let char: string | null = null
	let start = line.length
	let count = 0

	for (let at = line.length - 1; at >= 0; at--) {
		const current = line.charAt(at)

		// Only these two are the parser's whitespace: any other after the run makes it text.
		if (current === " " || current === "\t") {
			continue
		}

		if ((current !== "-" && current !== "*") || (char !== null && current !== char)) {
			break
		}

		char = current
		start = at
		count++
	}

	return count >= 3 ? start : line.length
}

// The lines, the fenced ones blank where that can be told.
function linesOutsideFences(source: string): string[] {
	const lines = source.split(LINE_BREAK)

	if (FENCE_HOLDER.test(source)) {
		return lines
	}

	let fence: string | null = null

	return lines.map(line => {
		if (fence !== null) {
			if (FENCE_CLOSE.exec(line)?.[1]?.startsWith(fence) === true) {
				fence = null
			}

			return ""
		}

		const open = FENCE_OPEN.exec(line)

		if (open === null) {
			return line
		}

		fence = open[1] ?? open[2] ?? null

		return ""
	})
}

// A line's markers each open or continue one container, and every list item it continues takes two columns.
function containersNestTooDeep(lines: readonly string[]): boolean {
	let deepest = 0

	for (const line of lines) {
		const rule = ruleStart(line)
		let markers = 0
		let columns = 0
		let at = 0

		while (at < rule) {
			if (line[at] === " " || line[at] === "\t") {
				columns += line[at] === " " ? 1 : 4
				at++

				continue
			}

			MARKER.lastIndex = at

			if (!MARKER.test(line)) {
				break
			}

			markers++
			// The space after a marker is the marker's.
			at = line[MARKER.lastIndex] === " " ? MARKER.lastIndex + 1 : MARKER.lastIndex
		}

		if (markers > 0) {
			deepest = Math.max(deepest, Math.min(deepest, Math.floor(columns / 2)) + markers)

			if (deepest > MAX_MARKDOWN_NESTING) {
				return true
			}
		}
	}

	return false
}

// Whether the containers of `text` nest too deep to parse. Takes one pass, without parsing, and errs only towards true:
// where a line starts with about as many markers as the limit or twice that many columns of indentation. Covers nesting
// only: other markup can still take the parser long (thousands of inline delimiters in one paragraph, a very wide table).
export function markdownNestsTooDeep(text: string): boolean {
	if (!DEEP_LINE.test(text)) {
		return false
	}

	// The parser drops a leading byte order mark.
	return containersNestTooDeep(linesOutsideFences(text.startsWith("\uFEFF") ? text.slice(1) : text))
}

// The grammar to read `texts` with: none ("") for markdown nested too deep, which its parser would freeze the tab on.
export function affordableGrammar(tag: string, ...texts: readonly string[]): string {
	return tag === "markdown" && texts.some(markdownNestsTooDeep) ? "" : tag
}
