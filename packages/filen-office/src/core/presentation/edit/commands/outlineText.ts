import { matchBlocks } from "../../../odt/write/match"
import type { Paragraph, ParaProps, Run, RunProps, ShapeNode, TextBody } from "../../model"

// The Outline view's text: a slide's title and its body placeholder, each paragraph a line of plain text with its list
// level, and the edits of such lines written back into the body, any number at once. Lines not changed keep their
// paragraph; changed, split and joined ones keep what was not changed: the paragraph's properties and the runs (with
// their formatting, fields and kept content) around each changed stretch. Typed text takes the run properties of the
// first character it replaces; inserted text those of the text before it, and a link only inside of it. A line break
// inside a paragraph (a:br) is OUTLINE_BREAK in the line, as PowerPoint's plain text writes it.

export const OUTLINE_BREAK = "\v"
// The deepest list level (a:pPr@lvl, ECMA-376 §21.1.2.2.7: 0 to 8).
export const OUTLINE_MAX_LEVEL = 8
// One list level's step when a paragraph holds its own indents (0.5 inch, EMU).
export const LEVEL_STEP = 457_200

export interface OutlineLine {
	readonly text: string
	readonly level: number
}

function clampLevel(level: number): number {
	return Math.max(0, Math.min(OUTLINE_MAX_LEVEL, Math.trunc(level) || 0))
}

function runLength(run: Run): number {
	return run.kind === "br" ? 1 : run.text.length
}

export function paragraphOutlineText(paragraph: Paragraph): string {
	let text = ""

	for (const run of paragraph.runs) text += run.kind === "br" ? OUTLINE_BREAK : run.text

	return text
}

function outlineLine(paragraph: Paragraph): OutlineLine {
	return { text: paragraphOutlineText(paragraph), level: clampLevel(paragraph.pPr.lvl ?? 0) }
}

export function outlineLines(body: TextBody | undefined): OutlineLine[] {
	return (body?.paragraphs ?? []).map(outlineLine)
}

// The title placeholder (title, ctrTitle) and the body placeholder (body, obj, subTitle) the Outline view edits: the
// first of each among the slide's own shapes, as PowerPoint's outline takes them.
export function outlineTitleShape(shapes: readonly ShapeNode[]): ShapeNode | undefined {
	return shapes.find(shape => shape.kind === "sp" && (shape.ph?.type === "title" || shape.ph?.type === "ctrTitle"))
}

export function outlineBodyShape(shapes: readonly ShapeNode[]): ShapeNode | undefined {
	return shapes.find(
		shape => shape.kind === "sp" && (shape.ph?.type === "body" || shape.ph?.type === "obj" || shape.ph?.type === "subTitle")
	)
}

// `text` as runs with `rPr`: a:r runs between a:br breaks.
function textRuns(text: string, rPr: RunProps): Run[] {
	const out: Run[] = []
	const pieces = text.split(OUTLINE_BREAK)

	for (const [index, piece] of pieces.entries()) {
		if (index > 0) out.push({ kind: "br", rPr })
		if (piece !== "") out.push({ kind: "r", text: piece, rPr })
	}

	return out
}

function isHighSurrogate(code: number): boolean {
	return code >= 0xd800 && code <= 0xdbff
}

// `rPr` without its links: itself when it has none (runs merge by their properties object).
function withoutLinks(rPr: RunProps): RunProps {
	if (rPr.hlinkClick === undefined && rPr.hlinkMouseOver === undefined) return rPr

	const { hlinkClick: _click, hlinkMouseOver: _mouseOver, ...rest } = rPr

	return rest
}

// The run properties text typed over [start, end) takes: those of the character at `start` when it is replaced or
// the text goes inside its run; else, without links, those of the text before it, of what follows (a paragraph's
// start, or after a field or a break), or the paragraph's end properties.
function typedRPr(paragraph: Paragraph, start: number, end: number): RunProps {
	let offset = 0
	let before: RunProps | undefined
	let beforeText = false
	let after: RunProps | undefined

	for (const run of paragraph.runs) {
		const runStart = offset

		offset += runLength(run)

		if (run.kind === "opaque") continue
		if (runStart <= start && start < offset && (end > start || runStart < start)) return run.rPr

		if (offset <= start) {
			before = run.rPr
			beforeText = run.kind === "r"
		} else after ??= run.rPr
	}

	return withoutLinks((beforeText ? before : (after ?? before)) ?? paragraph.endRPr ?? {})
}

// The paragraph's runs with [start, end) of its outline text replaced by `text`. A field, a break or kept content the
// range cuts into is replaced whole (the range grows to its edges first, so the caller's text covers it).
function spliceRuns(paragraph: Paragraph, start: number, end: number, text: string, rPr: RunProps): Run[] {
	const before: Run[] = []
	const after: Run[] = []
	let offset = 0

	for (const run of paragraph.runs) {
		const length = runLength(run)
		const runStart = offset
		const runEnd = offset + length

		offset = runEnd

		if (runEnd <= start) {
			before.push(run)
			continue
		}

		if (runStart >= end) {
			after.push(run)
			continue
		}

		// Inside the range (wholeRuns grew it past any other run it cut into): replaced.
		if (run.kind !== "r") continue

		const head = run.text.slice(0, Math.max(0, start - runStart))
		const tail = run.text.slice(Math.min(length, Math.max(0, end - runStart)))

		if (head !== "") before.push({ kind: "r", text: head, rPr: run.rPr })
		if (tail !== "") after.push({ kind: "r", text: tail, rPr: run.rPr })
	}

	return mergeRuns([...before, ...textRuns(text, rPr), ...after])
}

// Adjacent a:r runs sharing one properties object as one run.
function mergeRuns(runs: readonly Run[]): Run[] {
	const out: Run[] = []

	for (const run of runs) {
		const last = out[out.length - 1]

		if (run.kind === "r" && last?.kind === "r" && last.rPr === run.rPr)
			out[out.length - 1] = { kind: "r", text: last.text + run.text, rPr: run.rPr }
		else out.push(run)
	}

	return out
}

// The range [start, end) grown to the edges of a field, break or kept content it cuts into.
function wholeRuns(paragraph: Paragraph, start: number, end: number): { start: number; end: number } {
	let offset = 0
	let from = start
	let to = end

	for (const run of paragraph.runs) {
		const length = runLength(run)
		const runStart = offset
		const runEnd = offset + length

		offset = runEnd

		if (run.kind === "r" || length === 0) continue
		if (runStart < from && from < runEnd) from = runStart
		if (runStart < to && to < runEnd) to = runEnd
	}

	return { start: from, end: to }
}

// The properties at `level` (undefined: as they are).
function withLevel(pPr: ParaProps, level: number | undefined): ParaProps {
	const current = clampLevel(pPr.lvl ?? 0)

	if (level === undefined || level === current) return pPr

	// Own indents move with the level; inherited ones come from the level's style.
	const moved: ParaProps =
		pPr.marL === undefined
			? { ...pPr, lvl: level }
			: { ...pPr, lvl: level, marL: Math.max(0, pPr.marL + (level - current) * LEVEL_STEP) }

	if (level !== 0 || moved.marL !== undefined) return moved

	const { lvl: _lvl, ...rest } = moved

	return rest
}

// A line asked for; no level: its paragraph's (a title's).
interface WantedLine {
	readonly text: string
	readonly level: number | undefined
}

// The old side's [start, end) become the new side's [from, to): characters of a text, or paragraphs and lines.
interface Edit {
	readonly start: number
	readonly end: number
	readonly from: number
	readonly to: number
}

// A break, a character of a script written without spaces, a word, blanks, or any other character.
const TOKENS =
	/\v|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]|[\p{L}\p{N}\p{M}_]+|[^\S\v]+|[^]/gu
const BLANK = /^[^\S\v]+$/

// `edit` without the characters its two sides start and end with alike, never between the halves of a surrogate pair.
function trimEdit(old: string, text: string, { start, end, from, to }: Edit): Edit {
	const limit = Math.min(end - start, to - from)
	let prefix = 0

	while (prefix < limit && old.charCodeAt(start + prefix) === text.charCodeAt(from + prefix)) prefix++

	if (prefix > 0 && isHighSurrogate(old.charCodeAt(start + prefix - 1))) prefix--

	let suffix = 0

	while (suffix < limit - prefix && old.charCodeAt(end - 1 - suffix) === text.charCodeAt(to - 1 - suffix)) suffix++

	if (suffix > 0 && isHighSurrogate(old.charCodeAt(end - suffix - 1))) suffix--

	return { start: start + prefix, end: end - suffix, from: from + prefix, to: to - suffix }
}

// The edits making `old` into `text`, in order: what differs between their words in common (blanks are none). One edit
// when those are under a quarter of the shorter text and words around them were replaced: a text typed anew does not
// take on the formatting of single old words.
function textEdits(old: string, text: string): Edit[] {
	const oldTokens = old.match(TOKENS) ?? []
	const newTokens = text.match(TOKENS) ?? []
	const shorter = Math.min(oldTokens.length, newTokens.length)
	let prefix = 0
	let suffix = 0

	while (prefix < shorter && oldTokens[prefix] === newTokens[prefix]) prefix++

	while (suffix < shorter - prefix && oldTokens[oldTokens.length - 1 - suffix] === newTokens[newTokens.length - 1 - suffix]) suffix++

	// Between the tokens both start and end with, a blank matches none.
	const keys = (tokens: readonly string[], side: string): string[] =>
		tokens.map((token, index) =>
			index >= prefix && index < tokens.length - suffix && BLANK.test(token) ? `${side} ${String(index)}` : token
		)
	const matched = matchBlocks(keys(oldTokens, "old"), keys(newTokens, "new"))
	const edits: Edit[] = []
	const add = (edit: Edit): void => {
		const trimmed = trimEdit(old, text, edit)

		if (trimmed.start < trimmed.end || trimmed.from < trimmed.to) edits.push(trimmed)
	}
	let common = 0
	// Where the text after the last word in common starts, and the token read.
	let kept = { start: 0, from: 0 }
	let start = 0
	let from = 0
	let next = 0

	for (const [index, token] of oldTokens.entries()) {
		const pair = matched[index] ?? -1

		if (pair >= 0) {
			while (next < pair) from += newTokens[next++]?.length ?? 0

			add({ start: kept.start, end: start, from: kept.from, to: from })
			next++
			from += token.length
			common += token.length
			kept = { start: start + token.length, from }
		}

		start += token.length
	}

	add({ start: kept.start, end: old.length, from: kept.from, to: text.length })

	return common * 4 < Math.min(old.length, text.length) && edits.some(edit => edit.start < edit.end && edit.from < edit.to)
		? [trimEdit(old, text, { start: 0, end: old.length, from: 0, to: text.length })]
		: edits
}

function isBlank(text: string): boolean {
	return text.trim() === ""
}

function countOf(text: string, separator: string): number {
	return text.split(separator).length - 1
}

// The edits making `old` into `text`, lines joined by `separator`, when what changed is where lines end: nothing but
// blanks around them, or one join or split with text typed or removed there. Undefined for any other change.
function lineEndEdits(old: string, text: string, separator: string): Edit[] | undefined {
	const edits: Edit[] = []
	const skipBlanks = (side: string, at: number): number => {
		while (at < side.length && (side[at] === separator || isBlank(side[at] ?? ""))) at++

		return at
	}

	for (let start = 0, from = 0; ;) {
		const end = skipBlanks(old, start)
		const to = skipBlanks(text, from)
		const edit = trimEdit(old, text, { start, end, from, to })
		const removed = old.slice(edit.start, edit.end)
		const typed = text.slice(edit.from, edit.to)

		if (old[end] !== text[to] || (removed.includes(separator) && typed.includes(separator))) break
		if (removed !== typed) edits.push(edit)
		if (end === old.length) return edits

		start = end + 1
		from = to + 1
	}

	const edit = trimEdit(old, text, { start: 0, end: old.length, from: 0, to: text.length })
	const removed = old.slice(edit.start, edit.end).split(separator)
	const typed = text.slice(edit.from, edit.to).split(separator)
	const paragraph = old.lastIndexOf(separator, edit.start - 1) + 1

	// Inside one line, or nothing left before it: the first paragraph was removed.
	if ((removed.length === 1 && typed.length === 1) || edit.start <= paragraph) return undefined
	if (typed.every(isBlank)) return [edit]
	if (!removed.every(isBlank) || removed.length > 1 === typed.length > 1) return undefined
	if (removed.length > 1) return [edit]

	// A line with all of the paragraph's text is that paragraph edited, next to an added line.
	const whole = old.slice(paragraph).split(separator, 1)[0] ?? ""
	const head = old.slice(paragraph, edit.start) + (typed[0] ?? "")
	const tail = (typed[typed.length - 1] ?? "") + whole.slice(edit.end - paragraph)

	return [head, tail].some(line => isBlank(lostText(whole, line))) ? undefined : [edit]
}

// What `text` does not have of `old`.
function lostText(old: string, text: string): string {
	return textEdits(old, text)
		.map(edit => old.slice(edit.start, edit.end))
		.join("")
}

// How many characters of `old` its edits into `text` keep.
function sharedLength(old: string, text: string): number {
	return old.length - lostText(old, text).length
}

// `edits` as the runs take them: an insertion that reads the same at the start of the run it is in goes there (a word
// typed before a link and starting as the link does), and one cutting into a field, a break or kept content covers it.
function runEdits(paragraph: Paragraph, old: string, text: string, edits: readonly Edit[]): Edit[] {
	const out: Edit[] = []

	for (const edit of edits) {
		let { start, end, from, to } = edit
		const last = out[out.length - 1]

		if (start === end) {
			const edge = runStart(paragraph, start)
			const passed = start - edge

			if (edge >= (last?.end ?? 0) && text.slice(from - passed, to).endsWith(old.slice(edge, start))) {
				start = end = edge
				from -= passed
				to -= passed
			}
		}

		const range = wholeRuns(paragraph, start, end)

		from -= start - range.start
		to += range.end - end

		// Both cut into the same field or kept content.
		if (last !== undefined && range.start < last.end) out[out.length - 1] = { ...last, end: range.end, to }
		else out.push({ ...range, from, to })
	}

	return out
}

// Where the run around `at` starts; `at` between two runs.
function runStart(paragraph: Paragraph, at: number): number {
	let offset = 0

	for (const run of paragraph.runs) {
		const end = offset + runLength(run)

		if (at < end) return offset

		offset = end
	}

	return at
}

// A character none of `texts` has, from the noncharacters on (U+FDD0).
function unusedCharacter(texts: readonly string[]): string {
	let code = 0xfdd0

	while (texts.some(text => text.includes(String.fromCharCode(code)))) code++

	return String.fromCharCode(code)
}

// The runs between the separators.
function cutRuns(runs: readonly Run[], separator: string): Run[][] {
	let current: Run[] = []
	const out = [current]

	for (const run of runs) {
		if (run.kind !== "r") {
			current.push(run)
			continue
		}

		for (const [index, piece] of run.text.split(separator).entries()) {
			if (index > 0) out.push((current = []))
			if (piece !== "") current.push(piece === run.text ? run : { kind: "r", text: piece, rPr: run.rPr })
		}
	}

	return out
}

// A paragraph for a line the body did not have, formatted as `template` (the paragraph before it, else the body's first):
// its properties at the line's level, its first run's properties without links; it names no source paragraph.
function newParagraph(template: Paragraph | undefined, line: WantedLine): Paragraph {
	const rPr = template === undefined ? {} : (template.runs.find(run => run.kind !== "opaque")?.rPr ?? template.endRPr ?? {})

	return copiedParagraph(template, line, textRuns(line.text, withoutLinks(rPr)))
}

function copiedParagraph(template: Paragraph | undefined, line: WantedLine, runs: Run[]): Paragraph {
	return {
		pPr: withLevel(template?.pPr ?? {}, line.level),
		runs,
		...(template?.endRPr === undefined ? {} : { endRPr: template.endRPr })
	}
}

// Appends `lines` made from `paragraphs`: one line edited, one split into several, or several joined. Both are read as
// one text with a separator between paragraphs, so runs follow their text. As many lines as paragraphs keep theirs; else
// the first line is the first paragraph with a text, and the others are copies of it.
function editBlock(paragraphs: readonly Paragraph[], lines: readonly WantedLine[], out: Paragraph[]): void {
	const oldTexts = paragraphs.map(paragraphOutlineText)
	const newTexts = lines.map(line => line.text)
	const first =
		paragraphs[
			Math.max(
				0,
				oldTexts.findIndex(text => !isBlank(text))
			)
		]
	const separator = unusedCharacter([...oldTexts, ...newTexts])
	const old = oldTexts.join(separator)
	const text = newTexts.join(separator)
	const flat: Paragraph = {
		pPr: {},
		runs: paragraphs.flatMap(({ runs }, index): Run[] => {
			const before = paragraphs[index - 1]

			// Text typed where two paragraphs join is formatted as the end of the first.
			return before === undefined ? [...runs] : [{ kind: "r", text: separator, rPr: typedRPr(before, Infinity, Infinity) }, ...runs]
		}),
		...(first?.endRPr === undefined ? {} : { endRPr: first.endRPr })
	}
	const edits = lineEndEdits(old, text, separator) ?? textEdits(old, text)
	let runs = flat.runs

	// From the last on, so that the offsets of those before stay.
	for (const { start, end, from, to } of runEdits(flat, old, text, edits).reverse())
		runs = spliceRuns({ pPr: {}, runs }, start, end, text.slice(from, to), typedRPr(flat, start, end))

	const lineRuns = cutRuns(runs, separator)

	for (const [index, line] of lines.entries()) {
		const own = lineRuns[index] ?? []
		const kept = paragraphs.length === lines.length ? paragraphs[index] : index === 0 ? first : undefined

		out.push(kept === undefined ? copiedParagraph(first, line, own) : { ...kept, pPr: withLevel(kept.pPr, line.level), runs: own })
	}
}

type Pair = readonly [paragraph: number, line: number]

// The pairs of `rows` and `columns` items weighing the most together, both in order; of equal ones the first row and
// column. O(rows * columns).
function heaviestPairs(rows: number, columns: number, weight: (row: number, column: number) => number): Pair[] {
	const weights = Array.from({ length: rows }, (_, row) =>
		Uint32Array.from({ length: columns }, (_column, column) => weight(row, column))
	)
	// What the rows from one on weigh at most with the columns from one on.
	const best = Array.from({ length: rows + 1 }, () => new Uint32Array(columns + 1))
	const most = (row: number, column: number): number => best[row]?.[column] ?? 0

	for (let row = rows - 1; row >= 0; row--)
		for (let column = columns - 1; column >= 0; column--)
			(best[row] ?? [])[column] = Math.max(
				most(row + 1, column),
				most(row, column + 1),
				most(row + 1, column + 1) + (weights[row]?.[column] ?? 0)
			)

	const pairs: Pair[] = []

	for (let row = 0, column = 0; most(row, column) > 0;) {
		const own = weights[row]?.[column] ?? 0

		if (own > 0 && most(row, column) === most(row + 1, column + 1) + own) pairs.push([row++, column++])
		else if (most(row, column) === most(row, column + 1)) column++
		else row++
	}

	return pairs
}

// Paragraph and line pairs compared by the text they share; more of them pair up in order.
const MAX_PAIRS = 1 << 10

// The pairs of a paragraph and the line it was edited into, in order: those sharing the most text. As many lines as
// paragraphs were most likely edited in place: a pair then has to share over two thirds of the longer text, else over
// half of the shorter one.
function linkLines(texts: readonly string[], lines: readonly string[]): Pair[] {
	if (texts.length * lines.length > MAX_PAIRS) return []

	const inPlace = texts.length === lines.length

	return heaviestPairs(texts.length, lines.length, (paragraph, line) => {
		const old = texts[paragraph] ?? ""
		const text = lines[line] ?? ""
		const length = sharedLength(old, text)

		return (inPlace ? length * 3 > Math.max(old.length, text.length) * 2 : length * 2 > Math.min(old.length, text.length)) ? length : 0
	})
}

// Whether most of `part` is text of `whole`.
function isPartOf(part: string, whole: string): boolean {
	return sharedLength(part, whole) * 2 > part.length
}

// A linked paragraph and line with, inside `room`, the lines split off the paragraph (most of their text is what the
// line does not have of it) and the paragraphs joined into the line.
function linkedBlock(texts: readonly string[], lines: readonly string[], [paragraph, line]: Pair, room: Edit): Edit {
	const old = texts[paragraph] ?? ""
	const text = lines[line] ?? ""
	const removed = lostText(old, text)
	const typed = textEdits(old, text)
		.map(edit => text.slice(edit.from, edit.to))
		.join("")
	const joined = [paragraph]
	const split = [line]

	for (let index = room.start; index < room.end; index++)
		if (index !== paragraph && isPartOf(texts[index] ?? "", typed)) joined.push(index)

	for (let index = room.from; index < room.to; index++) if (index !== line && isPartOf(lines[index] ?? "", removed)) split.push(index)

	return { start: Math.min(...joined), end: Math.max(...joined) + 1, from: Math.min(...split), to: Math.max(...split) + 1 }
}

// The blocks of paragraphs and lines whose ends moved (lineEndEdits); undefined when more than that changed.
function lineEndBlocks(texts: readonly string[], lines: readonly string[]): Edit[] | undefined {
	if (texts.length === 0 || lines.length === 0) return undefined

	const separator = unusedCharacter([...texts, ...lines])
	const old = texts.join(separator)
	const text = lines.join(separator)
	const edits = lineEndEdits(old, text, separator)

	if (edits === undefined) return undefined

	const blocks: Edit[] = []
	let read = 0
	let paragraph = 0
	let line = 0

	for (const edit of edits) {
		// The text between two edits is the same on both sides.
		const kept = countOf(old.slice(read, edit.start), separator)
		const last = kept === 0 ? blocks.pop() : undefined
		const start = paragraph + kept
		const from = line + kept

		read = edit.end
		paragraph = start + countOf(old.slice(edit.start, edit.end), separator)
		line = from + countOf(text.slice(edit.from, edit.to), separator)
		blocks.push({ start: last?.start ?? start, end: paragraph + 1, from: last?.from ?? from, to: line + 1 })
	}

	return blocks
}

// The blocks of paragraphs and the lines edited from them, by the text they share.
function linkedBlocks(texts: readonly string[], lines: readonly string[]): Edit[] {
	const links = linkLines(texts, lines)
	const blocks: Edit[] = []

	for (const [index, link] of links.entries()) {
		const last = blocks[index - 1]
		const [end, to] = links[index + 1] ?? [texts.length, lines.length]

		blocks.push(linkedBlock(texts, lines, link, { start: last?.end ?? 0, end, from: last?.to ?? 0, to }))
	}

	return blocks
}

// Appends `lines` made from `paragraphs`, none of which is one of them as it is. Lines sharing no text with a paragraph
// take those left over between the ones that do, in order, and are new ones past them.
function editGap(paragraphs: readonly Paragraph[], lines: readonly WantedLine[], first: Paragraph | undefined, out: Paragraph[]): void {
	const oldTexts = paragraphs.map(paragraphOutlineText)
	const newTexts = lines.map(line => line.text)
	let start = 0
	let from = 0
	const inOrder = (end: number, to: number): void => {
		const left = paragraphs.slice(start, end)

		for (const [index, line] of lines.slice(from, to).entries()) {
			const paragraph = left[index]

			if (paragraph === undefined) out.push(newParagraph(out[out.length - 1] ?? first, line))
			else editBlock([paragraph], [line], out)
		}
	}

	for (const block of lineEndBlocks(oldTexts, newTexts) ?? linkedBlocks(oldTexts, newTexts)) {
		inOrder(block.start, block.from)
		editBlock(paragraphs.slice(block.start, block.end), lines.slice(block.from, block.to), out)
		start = block.end
		from = block.to
	}

	inOrder(paragraphs.length, lines.length)
}

// Paragraph and line pairs compared for equal text and level; more of them are matched by their text alone.
const MAX_EQUAL_PAIRS = 1 << 16

// The pairs of a paragraph and the line with its text: as many as there are, of equal texts rather those of the same
// level, and those in the same place from the start or the end.
function equalLines(old: readonly OutlineLine[], lines: readonly WantedLine[]): Pair[] {
	if (old.length * lines.length > MAX_EQUAL_PAIRS)
		return Array.from(
			matchBlocks(
				old.map(line => line.text),
				lines.map(line => line.text)
			)
		).flatMap((line, paragraph): Pair[] => (line < 0 ? [] : [[paragraph, line]]))

	// More than the levels and places of all pairs add up to.
	const equal = 3 * Math.min(old.length, lines.length) + 1

	return heaviestPairs(old.length, lines.length, (paragraph, line) => {
		if (old[paragraph]?.text !== lines[line]?.text) return 0

		const samePlace = paragraph === line || old.length - paragraph === lines.length - line

		return equal + (old[paragraph]?.level === lines[line]?.level ? 2 : 0) + (samePlace ? 1 : 0)
	})
}

// The body with its paragraphs made `lines` (each line's level kept as the body has it when `levels` is false: a
// title's); undefined when nothing changes. Lines with a paragraph's text keep it; those between them are edited.
export function outlineEditBody(
	body: TextBody | undefined,
	lines: readonly OutlineLine[],
	options: { readonly levels: boolean }
): TextBody | undefined {
	const paragraphs = body?.paragraphs ?? []
	const wanted = (lines.length === 0 ? [{ text: "", level: 0 }] : lines).map((line): WantedLine => ({
		text: line.text,
		level: options.levels ? clampLevel(line.level) : undefined
	}))

	// An empty body stays as it is while its one line stays empty.
	if (paragraphs.length === 0 && wanted.length === 1 && wanted[0]?.text === "") return undefined

	const out: Paragraph[] = []
	let start = 0
	let from = 0

	for (const [index, pair] of equalLines(paragraphs.map(outlineLine), wanted)) {
		const paragraph = paragraphs[index]

		if (paragraph === undefined) continue

		editGap(paragraphs.slice(start, index), wanted.slice(from, pair), paragraphs[0], out)

		const pPr = withLevel(paragraph.pPr, wanted[pair]?.level)

		out.push(pPr === paragraph.pPr ? paragraph : { ...paragraph, pPr })
		start = index + 1
		from = pair + 1
	}

	editGap(paragraphs.slice(start), wanted.slice(from), paragraphs[0], out)

	if (out.length === paragraphs.length && out.every((paragraph, index) => paragraph === paragraphs[index])) return undefined

	return { bodyPr: body?.bodyPr ?? {}, ...(body?.lstStyle === undefined ? {} : { lstStyle: body.lstStyle }), paragraphs: out }
}
