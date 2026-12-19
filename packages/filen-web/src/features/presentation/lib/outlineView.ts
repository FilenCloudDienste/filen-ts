import { OUTLINE_BREAK, OUTLINE_MAX_LEVEL, type OutlineLine } from "@filen/office/core/presentation"

// The Outline view's fields: a placeholder's lines as the text of a field, a line per paragraph, a tab per list level
// before a body line's text (a title's levels are not shown), and a line break inside a paragraph as OUTLINE_MARK.
// Text that would read back as markup is escaped by OUTLINE_ESCAPE before it: a literal OUTLINE_MARK, a body line's
// leading tab (else read as a level), line feeds and carriage returns (shown as their control pictures, else read as
// new lines), and OUTLINE_ESCAPE itself. The escape is invisible, so the field shows the text as it is.

// A paragraph's line break (a:br) as the field shows it, and as Shift+Enter types it.
export const OUTLINE_MARK = "↵"
// WORD JOINER: no width, no break opportunity.
export const OUTLINE_ESCAPE = "\u2060"

// Line feed and carriage return after OUTLINE_ESCAPE, as their control pictures (U+2424, U+240D).
const ESCAPED_LF = "\u2424"
const ESCAPED_CR = "\u240d"
// Characters escapeText changes anywhere, and those unescapeText reads.
const ESCAPED = new RegExp(`[\n\r${OUTLINE_BREAK}${OUTLINE_MARK}${OUTLINE_ESCAPE}]`)
const UNESCAPED = new RegExp(`[${OUTLINE_MARK}${OUTLINE_ESCAPE}]`)

function escapeText(text: string, leadingTab: boolean): string {
	if (!ESCAPED.test(text) && !(leadingTab && text.charCodeAt(0) === 9)) return text

	let out = ""

	for (let index = 0; index < text.length; index++) {
		const char = text.charAt(index)

		if (char === OUTLINE_BREAK) out += OUTLINE_MARK
		else if (char === "\n") out += OUTLINE_ESCAPE + ESCAPED_LF
		else if (char === "\r") out += OUTLINE_ESCAPE + ESCAPED_CR
		else if (char === OUTLINE_MARK || char === OUTLINE_ESCAPE || (leadingTab && index === 0 && char === "\t"))
			out += OUTLINE_ESCAPE + char
		else out += char
	}

	return out
}

function unescapeText(text: string): string {
	if (!UNESCAPED.test(text)) return text

	let out = ""

	for (let index = 0; index < text.length; index++) {
		const char = text.charAt(index)

		if (char === OUTLINE_MARK) out += OUTLINE_BREAK
		else if (char !== OUTLINE_ESCAPE) out += char
		else {
			// The escaped character, as it is (a lone escape at the end reads as nothing).
			const next = text.charAt(++index)

			out += next === ESCAPED_LF ? "\n" : next === ESCAPED_CR ? "\r" : next
		}
	}

	return out
}

export function outlineFieldText(lines: readonly OutlineLine[], levels: boolean): string {
	return lines.map(line => (levels ? "\t".repeat(line.level) : "") + escapeText(line.text, levels)).join("\n")
}

export function outlineFieldLines(value: string, levels: boolean): OutlineLine[] {
	return value.split(/\r?\n/).map(raw => {
		let level = 0

		while (levels && level < OUTLINE_MAX_LEVEL && raw.charCodeAt(level) === 9) level++

		return { text: unescapeText(raw.slice(level)), level }
	})
}

// Tab (`delta` 1) or Shift+Tab (-1) on the lines the selection [start, end) touches: a level more or less on each (a
// line already at the limit keeps its own); the selection follows the text. Undefined when no line changes.
export function outlineIndent(
	value: string,
	start: number,
	end: number,
	delta: 1 | -1
): { readonly value: string; readonly start: number; readonly end: number } | undefined {
	// A selection ending just after a line's break leaves the next line alone.
	const to = end > start && value[end - 1] === "\n" ? end - 1 : end
	const first = start === 0 ? 0 : value.lastIndexOf("\n", start - 1) + 1
	const lastBreak = value.indexOf("\n", to)
	const last = lastBreak < 0 ? value.length : lastBreak
	const edits: number[] = []
	let lineStart = first
	const out = value
		.slice(first, last)
		.split("\n")
		.map(line => {
			let tabs = 0

			while (tabs < line.length && line.charCodeAt(tabs) === 9) tabs++

			const at = lineStart

			lineStart += line.length + 1

			if (delta === 1 ? tabs >= OUTLINE_MAX_LEVEL : tabs === 0) return line

			edits.push(at)

			return delta === 1 ? `\t${line}` : line.slice(1)
		})

	if (edits.length === 0) return undefined

	// A tab added at a line's start moves a position at or after it; one removed moves a position after it.
	const moved = (position: number): number => {
		let next = position

		for (const at of edits) if (delta === 1 ? position >= at : position > at) next += delta

		return next
	}

	return { value: value.slice(0, first) + out.join("\n") + value.slice(last), start: moved(start), end: moved(end) }
}
