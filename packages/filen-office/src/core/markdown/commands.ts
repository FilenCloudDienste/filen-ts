import { EditorSelection, type ChangeSpec, type EditorState, type SelectionRange, type StateCommand } from "@codemirror/state"

// Markdown formatting for the editor's shortcuts (editor.bold and friends), as plain CodeMirror commands
// over every selection range.
export const MARKDOWN_MARKERS = {
	bold: "**",
	strikethrough: "~~",
	code: "`"
} as const

type Span = { from: number; to: number }
type Deletion = { from: number; to: number }

// The strings that go in at `from` and `to`, and the markers inside that they replace.
type Wrap = Span & { open: string; close: string; deletions: Deletion[] }

// One formatting toggle over a span of text: the deletions that take the formatting off (null when the
// span is not formatted), and the edit that puts it on (null when no edit can).
type Format = {
	unwrap: (state: EditorState, span: Span) => Deletion[] | null
	wrap: (state: EditorState, span: Span) => Wrap | null
	// Code spans may hold a line break, so they split only at blank lines; emphasis splits at every line.
	joinLines: boolean
}

const SPACE = /\s/u

// The block markers a line starts with: quotes, list items with their task box, and a heading, each but
// the quote followed by whitespace or the end of the line.
const BLOCK_PREFIX = /^(?:[ \t]*(?:>[ \t]?|(?:[-*+]|\d{1,9}[.)])(?:[ \t]+\[[ xX]\])?(?:\s|$)))*(?:[ \t]*(#{1,6})(?:\s|$))?/u

// The optional closing sequence of a heading, which is not part of its text.
const HEADING_CLOSE = /[ \t]+#+[ \t]*$/u

function blockPrefix(line: string): { length: number; heading: boolean } {
	const match = BLOCK_PREFIX.exec(line)

	return { length: match?.[0].length ?? 0, heading: match?.[1] !== undefined }
}

// The non-blank, whitespace-trimmed parts of [from, to] after their block prefixes: one per line, or one
// per paragraph with `joinLines`. CommonMark ignores a closing delimiter preceded by whitespace, a marker
// before a block prefix destroys the block, and no inline span crosses a block, so markers only ever go
// around these.
function segments(state: EditorState, from: number, to: number, joinLines: boolean): Span[] {
	const spans: Span[] = []
	const lastLine = state.doc.lineAt(to).number
	let joins = false

	for (let number = state.doc.lineAt(from).number; number <= lastLine; number++) {
		const line = state.doc.line(number)
		const prefix = blockPrefix(line.text)
		const start = Math.max(from, line.from + prefix.length)
		const close = prefix.heading ? line.from + line.text.search(HEADING_CLOSE) : line.to
		const span = trimmed(state, start, Math.min(to, close > start ? close : line.to))
		const last = spans[spans.length - 1]

		if (span === null) {
			joins = false

			continue
		}

		if (joins && prefix.length === 0 && last !== undefined) {
			last.to = span.to
		} else {
			spans.push(span)
		}

		joins = joinLines && !prefix.heading
	}

	return spans
}

// [from, to] without the whitespace at its edges; null when nothing else is left.
function trimmed(state: EditorState, from: number, to: number): Span | null {
	const text = from < to ? state.sliceDoc(from, to) : ""
	const content = text.trim()

	if (content === "") {
		return null
	}

	const start = from + text.length - text.trimStart().length

	return { from: start, to: start + content.length }
}

// Where something inserted for a selection without content goes: after the block prefix of its first line,
// within the selection.
function contentStart(state: EditorState, { from, to }: SelectionRange): number {
	const line = state.doc.lineAt(from)

	return Math.max(from, Math.min(to, line.from + blockPrefix(line.text).length))
}

// The space missing at `pos` when it directly follows a block marker that needs one.
function markerGap(state: EditorState, pos: number): string {
	const line = state.doc.lineAt(pos)
	const { length } = blockPrefix(line.text)

	return length > 0 && pos === line.from + length && !/[\s>]$/u.test(line.text.slice(0, length)) ? " " : ""
}

// Where an empty pair goes: the cursor, unless that is in front of a block prefix or at the start of a line
// the selection only reaches through its line break.
function emptyPairPosition(state: EditorState, range: SelectionRange): number {
	if (range.empty) {
		return range.head
	}

	const line = state.doc.lineAt(range.head)
	const reached = range.head === line.from && range.from < line.from && line.length > 0

	return reached || range.head < line.from + blockPrefix(line.text).length ? contentStart(state, range) : range.head
}

// Toggles `format` on one selection range. Every non-blank line (or paragraph) is formatted on its
// own; the selection is taken off only when every part that can be formatted is, otherwise the
// unformatted parts get it. A selection that is exactly one part keeps the content selected with the
// markers outside it; any other keeps covering the whole edited span so a second toggle finds the same
// parts.
function toggleFormat(range: SelectionRange, state: EditorState, format: Format) {
	const spans = range.empty ? [] : segments(state, range.from, range.to, format.joinLines)

	if (spans.length === 0) {
		// Nothing but whitespace and block markers (or nothing) selected: an empty pair at the cursor, or the
		// cursor inside an empty pair takes the pair out again.
		const pos = emptyPairPosition(state, range)
		const cursor = { from: pos, to: pos }
		const deletions = format.unwrap(state, cursor)

		if (deletions !== null) {
			const changes = state.changes(deletions)

			return { changes, range: EditorSelection.cursor(changes.mapPos(pos, -1)) }
		}

		const wrap = format.wrap(state, cursor)

		if (wrap === null) {
			return { changes: [], range }
		}

		const open = (range.empty ? "" : markerGap(state, pos)) + wrap.open

		return { changes: { from: pos, insert: open + wrap.close }, range: EditorSelection.cursor(pos + open.length) }
	}

	const unwraps = spans.map(span => format.unwrap(state, span))
	const wraps = spans.flatMap((span, index) => (unwraps[index] === null ? (format.wrap(state, span) ?? []) : []))
	const changes = state.changes(
		wraps.length === 0
			? unwraps.flatMap(deletions => deletions ?? [])
			: wraps.flatMap((wrap): ChangeSpec[] => [
					{ from: wrap.from, insert: wrap.open },
					...wrap.deletions,
					{ from: wrap.to, insert: wrap.close }
				])
	)
	const only = spans.length === 1 ? spans[0] : undefined
	const exact = only !== undefined && only.from === range.from && only.to === range.to

	if (exact) {
		return { changes, range: EditorSelection.range(changes.mapPos(range.from, 1), changes.mapPos(range.to, -1)) }
	}

	// A wrap takes in a marker the selection stops before.
	const from = Math.min(range.from, wraps[0]?.from ?? range.from)
	const to = Math.max(range.to, wraps[wraps.length - 1]?.to ?? range.to)

	return { changes, range: EditorSelection.range(changes.mapPos(from, -1), changes.mapPos(to, 1)) }
}

// A command applying `edit` to every selection range as one user input.
function byRange(edit: (range: SelectionRange, state: EditorState) => { changes: ChangeSpec; range: SelectionRange }): StateCommand {
	return ({ state, dispatch }) => {
		if (state.readOnly) {
			return false
		}

		dispatch(
			state.update(
				state.changeByRange(range => edit(range, state)),
				{ scrollIntoView: true, userEvent: "input" }
			)
		)

		return true
	}
}

// The length of the run of `char` ending at `pos`.
function runBefore(state: EditorState, pos: number, char: string): number {
	let start = pos

	while (start > 0 && state.sliceDoc(start - 1, start) === char) {
		start--
	}

	return pos - start
}

// The length of the run of `char` starting at `pos`.
function runAfter(state: EditorState, pos: number, char: string): number {
	const length = state.doc.length
	let end = pos

	while (end < length && state.sliceDoc(end, end + 1) === char) {
		end++
	}

	return end - pos
}

// The backtick runs in `text`: the longest one, and whether one is exactly `size` long (which would
// close a code span with a `size` fence early).
function backtickRuns(text: string, size: number): { longest: number; hasSize: boolean } {
	let longest = 0
	let hasSize = false
	let run = 0

	for (let index = 0; index <= text.length; index++) {
		if (text.charCodeAt(index) === 96) {
			run++

			continue
		}

		if (run > 0) {
			longest = Math.max(longest, run)
			hasSize ||= run === size
			run = 0
		}
	}

	return { longest, hasSize }
}

// Inline code per CommonMark 6.1: the fence is one backtick longer than the longest run inside, and
// content starting or ending with a backtick gets one space of padding on each side (which a renderer
// strips again). Unwrapping takes off both fences in full, with their padding.
const inlineCode: Format = {
	joinLines: true,
	unwrap: (state, span) => {
		const text = state.sliceDoc(span.from, span.to)
		const lead = text.length - text.replace(/^`+/u, "").length

		if (lead > 0 && lead < text.length) {
			const trail = text.length - text.replace(/`+$/u, "").length
			let start = lead
			let end = text.length - trail

			if (trail === lead) {
				if (
					end - start >= 2 &&
					text.charAt(start) === " " &&
					text.charAt(end - 1) === " " &&
					text.slice(start, end).trim() !== ""
				) {
					start++
					end--
				}

				if (!backtickRuns(text.slice(start, end), lead).hasSize) {
					return [
						{ from: span.from, to: span.from + start },
						{ from: span.from + end, to: span.to }
					]
				}
			}
		}

		const before = runBefore(state, span.from, "`")

		if (before > 0 && before === runAfter(state, span.to, "`")) {
			return backtickRuns(text, before).hasSize
				? null
				: [
						{ from: span.from - before, to: span.from },
						{ from: span.to, to: span.to + before }
					]
		}

		if (
			(text.startsWith("`") || text.endsWith("`")) &&
			state.sliceDoc(span.from - 1, span.from) === " " &&
			state.sliceDoc(span.to, span.to + 1) === " "
		) {
			const fence = runBefore(state, span.from - 1, "`")

			if (fence > 0 && fence === runAfter(state, span.to + 1, "`") && !backtickRuns(text, fence).hasSize) {
				return [
					{ from: span.from - 1 - fence, to: span.from },
					{ from: span.to, to: span.to + 1 + fence }
				]
			}
		}

		return null
	},
	wrap: (state, span) => {
		const text = state.sliceDoc(span.from, span.to)
		const fence = "`".repeat(backtickRuns(text, 0).longest + 1)
		const pad = text.startsWith("`") || text.endsWith("`") ? " " : ""

		return { ...span, open: fence + pad, close: pad + fence, deletions: [] }
	}
}

// A delimiter run, and whether it can open or close emphasis.
type Run = { from: number; length: number; open: boolean; close: boolean }

// Two matched delimiters of `size` characters each, by where they start.
type Pair = { open: number; close: number; size: number }

const PUNCTUATION = /[\p{P}\p{S}]/u

// Delimiter runs, after everything whose characters are no delimiters: escapes, code spans, link targets
// with their title, HTML tags and <autolinks>, and bare URLs up to their trailing punctuation.
const DELIMITERS =
	/\\[\s\S]|(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)|\]\([ \t]*(?:<[^<>]*>|(?:\\.|[^\s()\\]|\((?:\\.|[^\s()\\])*\))*)(?:[ \t]+(?:"[^"]*"|'[^']*'))?[ \t]*\)|<[a-z/!][^<>]*>|(?:https?:\/\/|www\.)[^\s<\]]*[^\s<\]?!.,:*_~'")]|\*+|_+|~+/giu

// The runs of `char` in `text`, which starts at `offset`, and what they can do (CommonMark 6.2).
function delimiterRuns(text: string, offset: number, char: string): Run[] {
	const runs: Run[] = []

	for (const match of text.matchAll(DELIMITERS)) {
		const run = match[0]

		if (!run.startsWith(char)) {
			continue
		}

		const before = text.charAt(match.index - 1)
		const after = text.charAt(match.index + run.length)
		const spaceBefore = before === "" || SPACE.test(before)
		const spaceAfter = after === "" || SPACE.test(after)
		const punctuationBefore = PUNCTUATION.test(before)
		const punctuationAfter = PUNCTUATION.test(after)
		const left = !spaceAfter && (!punctuationAfter || spaceBefore || punctuationBefore)
		const right = !spaceBefore && (!punctuationBefore || spaceAfter || punctuationAfter)

		runs.push({
			from: offset + match.index,
			length: run.length,
			open: left && (char !== "_" || !right || punctuationBefore),
			close: right && (char !== "_" || !left || punctuationAfter)
		})
	}

	return runs
}

// Matches every closing run with the nearest openers before it, as CommonMark's "process emphasis" does.
// Strikethrough (GFM) takes whole runs of one or two tildes, and only two of the same length.
function delimiterPairs(runs: readonly Run[], char: string): Pair[] {
	const pairs: Pair[] = []
	const openers: { run: Run; from: number; length: number }[] = []

	for (const run of runs) {
		let { from, length } = run
		let index = run.close ? openers.length - 1 : -1

		while (length > 0) {
			const opener = openers[index]

			if (opener === undefined) {
				break
			}

			let size = Math.min(2, opener.length, length)

			if (char === "~") {
				size = opener.length === length && length <= 2 ? length : 0
			} else if (
				(opener.run.close || run.open) &&
				(opener.run.length + run.length) % 3 === 0 &&
				(opener.run.length % 3 !== 0 || run.length % 3 !== 0)
			) {
				size = 0
			}

			if (size === 0) {
				index--

				continue
			}

			opener.length -= size
			pairs.push({ open: opener.from + opener.length, close: from, size })
			from += size
			length -= size
			openers.length = opener.length > 0 ? index + 1 : index
			index = openers.length - 1
		}

		if (run.open && length > 0) {
			openers.push({ run, from, length })
		}
	}

	return pairs
}

function pairDeletions({ open, close, size }: Pair): [Deletion, Deletion] {
	return [
		{ from: open, to: open + size },
		{ from: close, to: close + size }
	]
}

// `*` pairs of two are bold and of one italic (so `***` is both), `_` likewise; both tilde lengths strike.
function isMarker(pair: Pair, marker: string): boolean {
	return marker.startsWith("~") || pair.size === marker.length
}

const EMPHASIS = ["*", "_", "~"] as const

// Takes `marker` off `content` when the `lead` and `trail` characters around it hold a pair of it. They are
// no pair when each has its own partner inside, as in `**a** and **b**`. Otherwise a marker inside is a
// literal one, or half of a pair the selection cuts through, and the two around it still go.
function unwrapAround(state: EditorState, content: Span, lead: number, trail: number, marker: string): Deletion[] | null {
	const char = marker.charAt(0)
	const size = marker.length
	const start = content.from - lead
	const text = state.sliceDoc(content.from, content.to)
	const pairs = delimiterPairs(
		[
			{ from: start, length: lead, open: true, close: false },
			...delimiterRuns(text, content.from, char),
			{ from: content.to, length: trail, open: false, close: true }
		],
		char
	).filter(pair => isMarker(pair, marker))
	const spanning = pairs.find(pair => pair.open < content.from && pair.close >= content.to)

	if (spanning !== undefined) {
		return pairDeletions(spanning)
	}

	// A run of two is bold alone, unless `content` holds a part of the same run.
	const holds = (length: number, cut: boolean): boolean =>
		char === "~" ? length === size : length >= size && (length !== 2 || size === 2 || cut)

	if (!holds(lead, text.startsWith(char)) || !holds(trail, text.endsWith(char))) {
		return null
	}

	const line = state.doc.lineAt(content.from)
	const separate =
		pairs.some(pair => pair.open < content.from) &&
		pairs.some(pair => pair.close >= content.to) &&
		!delimiterPairs(delimiterRuns(line.text, line.from, char), char).some(
			pair => (pair.close >= start && pair.close < content.from) || (pair.open >= content.to && pair.open < content.to + trail)
		)

	return separate ? null : pairDeletions({ open: content.from - size, close: content.to, size })
}

// Takes `marker` off when it sits just outside `span`, or else at its own ends, looking past other
// emphasis markers in between.
function unwrapMarker(state: EditorState, span: Span, marker: string): Deletion[] | null {
	for (const outside of [true, false]) {
		let { from, to } = span

		for (;;) {
			const char = EMPHASIS.find(candidate =>
				outside
					? runBefore(state, from, candidate) > 0 && runAfter(state, to, candidate) > 0
					: from < to && state.sliceDoc(from, from + 1) === candidate && state.sliceDoc(to - 1, to) === candidate
			)

			if (char === undefined) {
				break
			}

			let lead = outside ? runBefore(state, from, char) : runAfter(state, from, char)
			let trail = outside ? runAfter(state, to, char) : runBefore(state, to, char)

			// Nothing but markers inside: a pair around nothing, or around a literal one in the middle. Tildes
			// alone are a code fence.
			if (!outside && lead >= to - from) {
				lead = trail = Math.floor((to - from) / 2)

				if (lead === 0 || char === "~") {
					break
				}
			}

			const content = outside ? { from, to } : { from: from + lead, to: to - trail }
			const deletions = marker.startsWith(char) ? unwrapAround(state, content, lead, trail, marker) : null

			if (deletions !== null) {
				return deletions
			}

			if (lead !== trail) {
				break
			}

			from = outside ? from - lead : content.from
			to = outside ? to + trail : content.to
		}
	}

	return null
}

// Whether the character at `inner` is part of a word that would stop the emphasis marker ending (`step` -1)
// or starting (1) at `pos` from closing in front of it or opening behind it: `_` never does beside a word,
// `*` and `~` not with punctuation on their other side.
function breaksBeside(state: EditorState, pos: number, inner: number, step: -1 | 1): boolean {
	const word = state.sliceDoc(inner, inner + 1)
	const char = step < 0 ? state.sliceDoc(pos - 1, pos) : state.sliceDoc(pos, pos + 1)
	const far = step < 0 ? pos - runBefore(state, pos, char) - 1 : pos + runAfter(state, pos, char)

	return !SPACE.test(word) && !PUNCTUATION.test(word) && (char === "_" || PUNCTUATION.test(state.sliceDoc(far, far + 1)))
}

// Puts `marker` around `span` in place of the pairs of it the span already holds, including one whose
// other half sits just outside. A pair between other emphasis and a word that would break it stays.
function wrapMarker(state: EditorState, span: Span, marker: string): Wrap | null {
	const char = marker.charAt(0)
	const line = state.doc.lineAt(span.from)
	const start = span.from - runBefore(state, span.from, char)
	const end = span.to + runAfter(state, span.to, char)
	const pairs = delimiterPairs(delimiterRuns(line.text, line.from, char), char).filter(
		pair => pair.open >= start && pair.close + pair.size <= end && isMarker(pair, marker)
	)
	const from = Math.min(span.from, ...pairs.map(pair => pair.open))
	const to = Math.max(span.to, ...pairs.map(pair => pair.close + pair.size))
	const others = (pairs.length === 0 ? [] : EMPHASIS.filter(other => other !== char)).flatMap(other =>
		delimiterPairs(delimiterRuns(line.text, line.from, other), other)
	)
	const opens = new Set(others.map(pair => pair.open))
	const closes = new Set(others.map(pair => pair.close + pair.size))
	const deletions = pairs
		.map(pairDeletions)
		.filter(([open, close]) => {
			const separatesOpen = open.from > from && closes.has(open.from) && breaksBeside(state, open.from, open.to, -1)
			const separatesClose = close.to < to && opens.has(close.to) && breaksBeside(state, close.to, close.from - 1, 1)

			return !separatesOpen && !separatesClose
		})
		.flat()

	// Three tildes strike nothing, and open a code fence at the start of a line.
	if (
		char === "~" &&
		(state.sliceDoc(from - 1, from) === char ||
			state.sliceDoc(to, to + 1) === char ||
			(state.sliceDoc(from, from + 1) === char && !deletions.some(deletion => deletion.from === from)) ||
			(state.sliceDoc(to - 1, to) === char && !deletions.some(deletion => deletion.to === to)))
	) {
		return null
	}

	return { from, to, open: marker, close: marker, deletions }
}

function markerFormat(marker: string): Format {
	return {
		joinLines: false,
		unwrap: (state, span) => unwrapMarker(state, span, marker),
		wrap: (state, span) => wrapMarker(state, span, marker)
	}
}

// The code marker gets the CommonMark code-span rules; every other marker is a plain symmetric pair.
export function toggleInlineMarker(marker: string): StateCommand {
	const format = marker === MARKDOWN_MARKERS.code ? inlineCode : markerFormat(marker)

	return byRange((range, state) => toggleFormat(range, state, format))
}

const WORD_CHAR = /[\p{L}\p{N}_]/u

// Italic takes either marker off. It goes on as `_`, except mid-word (a word character right before or
// after the trimmed span), where CommonMark ignores `_` and only `*` renders.
const italic: Format = {
	joinLines: false,
	unwrap: (state, span) => unwrapMarker(state, span, "_") ?? unwrapMarker(state, span, "*"),
	wrap: (state, span) => {
		const marker =
			WORD_CHAR.test(state.sliceDoc(span.from - 1, span.from)) || WORD_CHAR.test(state.sliceDoc(span.to, span.to + 1)) ? "*" : "_"

		return wrapMarker(state, span, marker)
	}
}

export const toggleItalic: StateCommand = byRange((range, state) => toggleFormat(range, state, italic))

const URL_PLACEHOLDER = "url"

// Turns each selection into a markdown link. Selected text becomes the label with the url placeholder
// selected, ready to be typed over; a selected url becomes the target with the cursor in the empty label;
// nothing selected gives an empty link with the cursor in its label. Whitespace at the edges of the
// selection and the block prefix of its first line with text stay outside.
export const insertLink: StateCommand = byRange((range, state) => {
	const spans = segments(state, range.from, range.to, false)
	const from = spans[0]?.from ?? contentStart(state, range)
	const to = spans[spans.length - 1]?.to ?? from
	const text = state.sliceDoc(from, to)

	if (text.length === 0 || /^https?:\/\/\S+$/.test(text)) {
		const target = text.length === 0 ? URL_PLACEHOLDER : text
		const open = `${text.length === 0 && !range.empty ? markerGap(state, from) : ""}[`

		return {
			changes: { from, to, insert: `${open}](${target})` },
			range: EditorSelection.cursor(from + open.length)
		}
	}

	const urlStart = to + 3

	return {
		changes: [
			{ from, insert: "[" },
			{ from: to, insert: `](${URL_PLACEHOLDER})` }
		],
		range: EditorSelection.range(urlStart, urlStart + URL_PLACEHOLDER.length)
	}
})
