import {
	across,
	along,
	CLEAR_MARGIN,
	extent,
	lineEndAt,
	narrowTarget,
	onNextRow,
	ROW_CLEARANCE,
	SAME_ROW,
	WORD_GAP,
	wrapsText,
	type TextEditChar,
	type TextEditTarget,
	type TextPlace
} from "./target"

// How much of a target an edit replaces, the smallest part first: the changed words alone while the new ones fit where
// they stood, so their neighbours stay as drawn; else the rest of their line with them, laid out after them, then the
// lines beside it on the same baseline; else the whole block, wrapped to its width. A block whose lines do not all stand
// one under the other (a table's cells, bullets beside their items) has no order to lay it out in: there only the lines
// under each other around the change are laid out again, a change over several of them only takes glyphs out or sets text
// of its own in place of all, and any other is refused ("crowded"), as is one that would print over text that stays. A
// part the page cannot lose alone ("unsafe") is tried larger. A block of several styles would lose all but one, so there
// a line runs into the empty margin before the block is wrapped again for it.

// The part of a target's text replaced, and what replaces it.
export interface TextSpanChange {
	readonly start: number
	readonly end: number
	readonly text: string
}

// "unchanged": nothing was replaced, the new text only ends in line breaks the old one has not.
export type TextFitOutcome = "applied" | "unchanged" | "unsafe" | "crowded"

interface LaidOut {
	readonly width: number
	// Each line's start and end along the baseline from the part's origin; an empty one ends where it starts.
	readonly extents: readonly (readonly [number, number])[]
}

interface Line {
	readonly start: number
	readonly end: number
	readonly target: TextEditTarget
}

// Of the size: how far new text may reach into a glyph that stood right against it, and past the edge of a wrapped
// block before the block is wrapped again for it.
const TOUCH = 0.05
const EDGE_SLACK = 1
// Of the size: how far other text may reach into the height of a line that stood there already (tight line spacing).
const STOOD_CLOSE = 0.3

export async function fitTextEdit<T extends LaidOut>(
	target: TextEditTarget,
	change: TextSpanChange,
	layOut: (part: TextEditTarget, text: string) => Promise<T | null>,
	// Puts laid out text (null: none) in place of the part's glyphs; false when the page would lose more than those.
	replace: (part: TextEditTarget, overlay: T | null) => Promise<boolean>
): Promise<TextFitOutcome> {
	const { text, size, clear } = target
	const { start, end, text: added } = onItsLine(text, withoutLastBreaks(text, change))

	if (added === text.slice(start, end)) return "unchanged"

	const lineEnd = lineEndAt(text, end)
	const lines = linesOf(target)
	const wraps = wrapsText(target)
	const slack = wraps ? ([Math.min(EDGE_SLACK * size, clear[0]), Math.min(EDGE_SLACK * size, clear[1])] as const) : clear
	// A line typed anew reads in its own direction, not in the old one's.
	const retyped = end === lineEnd && lines.some(line => line.start === start)
	let unsafe = false

	const attempt = async (part: TextEditTarget, laid: string, fits: (overlay: T) => boolean): Promise<boolean> => {
		const overlay = await layOut(retyped ? { ...part, frame: { ...part.frame, rightToLeft: undefined } } : part, laid)

		if (overlay !== null && !fits(overlay)) return false
		if (await replace(part, overlay)) return true

		unsafe = true

		return false
	}
	const attemptTo = async (to: number, reach: readonly [number, number]): Promise<boolean> => {
		const part = narrowTarget(target, start, to)

		return (
			part !== null &&
			(await attempt(part, added + text.slice(end, to).replaceAll("\n", " "), ({ width }) => width <= roomFor(target, part, reach)))
		)
	}
	// Not for a gap between words without a glyph of its own.
	const inLine = !(text.slice(start, end) + added).includes("\n") && narrowTarget(target, start, end) !== null
	const rowEnd = rowEndAt(target, start, end)

	if (inLine) for (const to of new Set([end, lineEnd, rowEnd])) if (await attemptTo(to, slack)) return "applied"

	// Past the block's edge where nothing stands beside it.
	const attemptMargin = async (): Promise<boolean> => inLine && wraps && (await attemptTo(rowEnd, clear))

	if (target.mixed && (await attemptMargin())) return "applied"

	const whole = text.slice(0, start) + added + text.slice(end)
	const attemptBlock = (): Promise<boolean> => {
		const room = blockWidth(target)
		const growth = clear[readsLeft(target) ? 0 : 1]
		const rows = lines.filter((line, index) => index === 0 || isUnder(lines[index - 1], line)).length

		const part = wraps ? target : withWidth(target, room + growth)

		// A word that cannot be wrapped may be wider than the block.
		return attempt(
			part,
			whole,
			overlay => overlay.width <= room + growth + CLEAR_MARGIN * size && !coversOthers(target, part, overlay, rows)
		)
	}

	if (lines.every((line, index) => index === 0 || isUnder(lines[index - 1], line))) {
		if (await attemptBlock()) return "applied"
	} else {
		const run = paragraphAt(target, lines, start, end)

		if (run !== null) {
			const room = roomFor(target, run, slack)
			const part = withWidth(run, room)
			const laid = text.slice(run.start, start) + added + text.slice(end, run.end)
			const fits = (overlay: T): boolean =>
				overlay.width <= room + TOUCH * size && !coversKept(target, run, overlay) && !coversOthers(target, part, overlay, run.rows)

			if (await attempt(part, laid, fits)) return "applied"
		}

		const removed = removedBy(target, { start, end, text: added })
		const gone = removed === null ? null : narrowTarget(target, removed.start, removed.end)

		if (gone !== null) {
			if (await replace(gone, null)) return "applied"

			unsafe = true
		} else if (isTypedAnew(text, whole) && (await attemptBlock())) return "applied"
	}

	if (!target.mixed && (await attemptMargin())) return "applied"

	return unsafe ? "unsafe" : "crowded"
}

// Line breaks typed after the last word (the field opens with the caret there) set nothing on the page: the replaced
// text ends in the blanks it had.
function withoutLastBreaks(text: string, change: TextSpanChange): TextSpanChange {
	if (change.end !== text.length) return change

	const blanks = /\s*$/u.exec(text.slice(change.start))?.[0] ?? ""

	return { ...change, text: change.text.replace(/\s*\n\s*$/u, () => blanks) }
}

// Text typed at a line's end comes as a change of the next line's first word (or, on the last line, of the line before
// it): without the lines it leaves as they are, and with a word of its own line where nothing else is left of it.
function onItsLine(text: string, change: TextSpanChange): TextSpanChange {
	let { start, end, text: added } = change
	const before = text.slice(start, end)
	const head = before.lastIndexOf("\n") + 1

	if (head > 0 && added.startsWith(before.slice(0, head))) {
		start += head
		added = added.slice(head)
	}

	const feed = text.indexOf("\n", start)

	if (feed !== -1 && feed < end && added.endsWith(text.slice(feed, end))) {
		added = added.slice(0, added.length - (end - feed))
		end = feed
	}

	if (start === end) {
		const word = /\S*[^\S\n]*$/u.exec(text.slice(0, start))?.[0] ?? ""

		start -= word.length
		added = word + added
	}

	return { start, end, text: added }
}

function linesOf(target: TextEditTarget): Line[] {
	const lines: Line[] = []
	let start = 0

	for (const text of target.text.split("\n")) {
		const line = narrowTarget(target, start, start + text.length)

		if (line !== null) lines.push({ start, end: start + text.length, target: line })

		start += text.length + 1
	}

	return lines
}

// Whether the target's lines are set from the right.
function readsLeft({ frame }: TextEditTarget): boolean {
	return frame.end !== undefined
}

function blockWidth(target: TextEditTarget): number {
	const [dx, dy] = target.frame.direction

	return target.frame.width ?? extent(target.chars, point(target), dx, dy)[1]
}

// The target's lines wrapped at `width` from the edge they start at; lines set from the right end where its text did.
function withWidth(target: TextEditTarget, width: number): TextEditTarget {
	const { origin, direction, end } = target.frame
	const back = end === undefined ? 0 : end - width

	return {
		...target,
		frame: {
			...target.frame,
			origin: [origin[0] + back * direction[0], origin[1] + back * direction[1]],
			width,
			end: end === undefined ? Math.min(width, blockWidth(target)) : width
		}
	}
}

// What a change takes out without adding anything visible; of the ranges that leave the same text, one of whole rows,
// else of whole lines (an item deleted with its bullet, not with the next one's). Null when it adds something.
function removedBy({ text, chars, offsets, size, frame }: TextEditTarget, change: TextSpanChange): { start: number; end: number } | null {
	const [dx, dy] = frame.direction
	const after = text.slice(0, change.start) + change.text + text.slice(change.end)
	const length = text.length - after.length
	const isEdge = (at: number): boolean => at === 0 || at === text.length || text[at - 1] === "\n"
	const startsRow = (at: number): boolean => {
		const index = offsets.findIndex(offset => offset >= at)
		const char = chars[index]
		const previous = chars[index - 1]

		return char === undefined || previous === undefined || onNextRow(previous, char, size, dx, dy)
	}
	const wholeness = (start: number, end: number): number =>
		!(isEdge(start) || (end === text.length && text[start] === "\n")) || !isEdge(end) ? 0 : startsRow(start) && startsRow(end) ? 2 : 1
	let best = change.text.trim().length === 0 ? { start: change.start, end: change.end } : null

	if (length <= 0) return best

	let first = after.length
	let last = 0

	while (first > 0 && text[first - 1 + length] === after[first - 1]) first--
	while (last < after.length && text[last] === after[last]) last++

	for (let start = first; start <= last; start++) {
		if (best === null || wholeness(start, start + length) > wholeness(best.start, best.end)) best = { start, end: start + length }
	}

	return best
}

// Whether new text has nothing of the old's lines: a single line, or others than those, not one for each.
function isTypedAnew(text: string, whole: string): boolean {
	const old = text.split("\n")
	const typed = whole.trim().split("\n")

	return typed.length === 1 || (typed.length !== old.length && !typed.some(line => line.trim().length > 0 && old.includes(line)))
}

function point({ frame }: TextEditTarget): { readonly x: number; readonly y: number } {
	return { x: frame.origin[0], y: frame.origin[1] }
}

function isUnder(above: Line | undefined, line: Line): boolean {
	if (above === undefined) return false

	const { x, y } = point(line.target)
	const { size, frame } = line.target

	return across(x, y, point(above.target), frame.direction[0], frame.direction[1]) > SAME_ROW * size
}

// The lines under each other that hold the change: each starts under the one before, with no other line beside it.
// Null when the change spans lines that do not.
function paragraphAt(
	target: TextEditTarget,
	lines: readonly Line[],
	from: number,
	to: number
): (TextEditTarget & { readonly start: number; readonly end: number; readonly rows: number }) | null {
	const { size } = target
	const [dx, dy] = target.frame.direction
	const startEdge = ({ frame }: TextEditTarget): number =>
		along(frame.origin[0], frame.origin[1], point(target), dx, dy) + (frame.end ?? 0)
	const continues = (index: number): boolean => {
		const line = lines[index]
		const above = lines[index - 1]

		return (
			line !== undefined &&
			above !== undefined &&
			isUnder(above, line) &&
			Math.abs(startEdge(line.target) - startEdge(above.target)) <= SAME_ROW * size &&
			lines.every(other => other === line || onNextRow(point(other.target), point(line.target), size, dx, dy))
		)
	}
	let first = lines.findIndex(line => from <= line.end)
	let last = lines.findIndex(line => to <= line.end)

	for (let index = first + 1; index <= last; index++) if (!continues(index)) return null

	while (continues(first)) first--
	while (continues(last + 1)) last++

	const head = lines[first]
	const tail = lines[last]
	const run = head === undefined || tail === undefined ? null : narrowTarget(target, head.start, tail.end)

	if (head === undefined || tail === undefined || run === null) return null

	const { x, y } = point(tail.target)
	const lineHeight = last > first ? across(x, y, point(head.target), dx, dy) / (last - first) : target.frame.lineHeight

	return { ...run, frame: { ...run.frame, lineHeight }, start: head.start, end: tail.end, rows: last - first + 1 }
}

// Whether new text at `part` would print over the page's other text, or its lines after the `rows` it stood on past the
// page's edge.
function coversOthers(target: TextEditTarget, part: TextEditTarget, { extents }: LaidOut, rows: number): boolean {
	const { size } = target
	const [from, first] = offsetIn(target, part)

	return extents.some(([start, end], index) => {
		const row = first + index * part.frame.lineHeight

		return (
			end > start &&
			((index >= rows && row > target.below) ||
				target.others.some(
					other =>
						from + end > other.start + TOUCH * size &&
						from + start < other.end - TOUCH * size &&
						isAtRow(other, row, size, index < rows ? STOOD_CLOSE : 0)
				))
		)
	})
}

// How far along and under the target's first baseline the part's starts.
function offsetIn(target: TextEditTarget, part: TextEditTarget): readonly [number, number] {
	const { x, y } = point(part)
	const [dx, dy] = target.frame.direction

	return [along(x, y, point(target), dx, dy), across(x, y, point(target), dx, dy)]
}

// Whether other text reaches into a line on the baseline `row` by more than `close` of the size.
function isAtRow(other: TextPlace, row: number, size: number, close: number): boolean {
	return row - other.top > close * size && other.bottom - (row - ROW_CLEARANCE * size) > close * size
}

// Whether the lines of new text at `part` under its first would print over glyphs of the block that stay.
function coversKept(target: TextEditTarget, part: TextEditTarget, overlay: LaidOut): boolean {
	const [dx, dy] = part.frame.direction
	const origin = point(part)
	const [from, to] = part.frame.end === undefined ? [0, overlay.width] : [part.frame.end - overlay.width, part.frame.end]
	const bottom = (overlay.extents.length - 1) * part.frame.lineHeight + ROW_CLEARANCE * target.size
	const replaced = new Set<TextEditChar>(part.chars)

	return (
		overlay.extents.length > 1 &&
		target.chars.some(char => {
			if (replaced.has(char) || char.c.trim().length === 0 || !onNextRow(origin, char, target.size, dx, dy)) return false

			const down = across(char.x, char.y, origin, dx, dy)
			const [left, right] = extent([char], origin, dx, dy)

			return down > 0 && down < bottom && right > from && left < to
		})
	)
}

// The end of the text on the baseline of the change, over the lines beside it.
function rowEndAt({ text, chars, offsets, size, frame }: TextEditTarget, start: number, end: number): number {
	const first = chars[offsets.findIndex(offset => offset >= start)]
	const below =
		first === undefined
			? -1
			: chars.findIndex(
					(char, index) => (offsets[index] ?? 0) >= end && onNextRow(first, char, size, frame.direction[0], frame.direction[1])
				)
	const last = below === -1 ? chars.length - 1 : below - 1

	return Math.max(end, (offsets[last] ?? 0) + (chars[last]?.c.length ?? 0), lineEndAt(text, end))
}

// How wide new text at `part` may be, from the edge it starts at: to the next text on its baseline that stays (a word
// space before it, where there was one), and no further past the block's start and end edges than `reach`.
function roomFor(target: TextEditTarget, part: TextEditTarget, reach: readonly [number, number]): number {
	const { size } = target
	const [dx, dy] = part.frame.direction
	const origin = point(part)
	const leftward = part.frame.end !== undefined
	const [, width] = extent(part.chars, origin, dx, dy)
	const replaced = new Set<TextEditChar>(part.chars)
	let next = Infinity

	const keepOff = (left: number, right: number): void => {
		const near = leftward ? width - right : left

		// Not what stands behind the edge the text starts at.
		if (near + (right - left) / 2 > 0) next = Math.min(next, near)
	}

	for (const char of target.chars) {
		if (!replaced.has(char) && char.c.trim().length > 0 && !onNextRow(origin, char, size, dx, dy))
			keepOff(...extent([char], origin, dx, dy))
	}

	const [from, row] = offsetIn(target, part)

	for (const other of target.others) if (isAtRow(other, row, size, STOOD_CLOSE)) keepOff(other.start - from, other.end - from)

	if (next !== Infinity) next -= Math.max(-TOUCH * size, Math.min(next - width - TOUCH * size, WORD_GAP * size))

	const blockStart = along(target.frame.origin[0], target.frame.origin[1], origin, dx, dy)
	const edge = leftward ? width - blockStart + reach[0] : blockStart + blockWidth(target) + reach[1]

	return Math.min(next, edge + TOUCH * size)
}
