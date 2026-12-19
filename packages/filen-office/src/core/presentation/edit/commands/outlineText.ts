import type { Paragraph, ParaProps, Run, RunProps, ShapeNode, TextBody } from "../../model"

// The Outline view's text: a slide's title and its body placeholder, each paragraph a line of plain text with its list
// level, and the edit of such a line written back into the body. A changed line keeps what it did not change: its
// paragraph's properties, the runs (with their formatting, fields and kept content) before and after the changed
// stretch; the typed text takes the run properties of the first character it replaces. A line break inside a
// paragraph (a:br) is OUTLINE_BREAK in the line, as PowerPoint's plain text writes it.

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

export function outlineLines(body: TextBody | undefined): OutlineLine[] {
	return (body?.paragraphs ?? []).map(paragraph => ({ text: paragraphOutlineText(paragraph), level: clampLevel(paragraph.pPr.lvl ?? 0) }))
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

// The run properties typed text at `at` takes: the character at `at`'s, else the one before it, else the paragraph's
// end properties.
function rPrAt(paragraph: Paragraph, at: number): RunProps {
	let offset = 0
	let before: RunProps | undefined

	for (const run of paragraph.runs) {
		const length = runLength(run)

		if (run.kind !== "opaque") {
			if (offset <= at && at < offset + length) return run.rPr
			if (offset + length <= at) before = run.rPr
		}

		offset += length
	}

	return before ?? paragraph.endRPr ?? {}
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

function withLevel(pPr: ParaProps, level: number): ParaProps {
	const current = clampLevel(pPr.lvl ?? 0)

	if (level === current) return pPr

	// Own indents move with the level; inherited ones come from the level's style.
	const moved: ParaProps =
		pPr.marL === undefined
			? { ...pPr, lvl: level }
			: { ...pPr, lvl: level, marL: Math.max(0, pPr.marL + (level - current) * LEVEL_STEP) }

	if (level !== 0 || moved.marL !== undefined) return moved

	const { lvl: _lvl, ...rest } = moved

	return rest
}

// The paragraph with its outline text and level made `line`'s.
function editParagraph(paragraph: Paragraph, line: OutlineLine): Paragraph {
	const old = paragraphOutlineText(paragraph)
	const pPr = withLevel(paragraph.pPr, line.level)

	if (old === line.text) return pPr === paragraph.pPr ? paragraph : { ...paragraph, pPr }

	const limit = Math.min(old.length, line.text.length)
	let prefix = 0

	while (prefix < limit && old.charCodeAt(prefix) === line.text.charCodeAt(prefix)) prefix++

	// Never between the halves of a surrogate pair.
	if (prefix > 0 && isHighSurrogate(old.charCodeAt(prefix - 1))) prefix--

	let suffix = 0

	while (suffix < limit - prefix && old.charCodeAt(old.length - 1 - suffix) === line.text.charCodeAt(line.text.length - 1 - suffix))
		suffix++

	if (suffix > 0 && isHighSurrogate(old.charCodeAt(old.length - suffix - 1))) suffix--

	const range = wholeRuns(paragraph, prefix, old.length - suffix)
	const typed = line.text.slice(range.start, line.text.length - (old.length - range.end))

	return { ...paragraph, pPr, runs: spliceRuns(paragraph, range.start, range.end, typed, rPrAt(paragraph, range.start)) }
}

// A paragraph for a line the body did not have, formatted as `template` (the paragraph before it, else the body's first):
// its properties at the line's level, its first run's properties; it names no source paragraph.
function newParagraph(template: Paragraph | undefined, line: OutlineLine): Paragraph {
	const rPr = template === undefined ? {} : (template.runs.find(run => run.kind !== "opaque")?.rPr ?? template.endRPr ?? {})
	const base: ParaProps = template?.pPr ?? {}
	const pPr = withLevel(base, line.level)

	return {
		pPr,
		runs: textRuns(line.text, rPr),
		...(template?.endRPr === undefined ? {} : { endRPr: template.endRPr })
	}
}

function sameLine(a: OutlineLine, b: OutlineLine): boolean {
	return a.text === b.text && a.level === b.level
}

// The body with its paragraphs made `lines` (each line's level kept as the body has it when `levels` is false: a
// title's); undefined when nothing changes. Lines are matched to paragraphs by the unchanged lines before and after the
// edit; the changed ones pair up in order, the rest are added or removed.
export function outlineEditBody(
	body: TextBody | undefined,
	lines: readonly OutlineLine[],
	options: { readonly levels: boolean }
): TextBody | undefined {
	const paragraphs = body?.paragraphs ?? []
	const old = outlineLines(body)
	const wanted =
		lines.length === 0
			? [{ text: "", level: 0 }]
			: lines.map((line, index) => ({
					text: line.text,
					level: options.levels ? clampLevel(line.level) : (old[index]?.level ?? old[old.length - 1]?.level ?? 0)
				}))

	// An empty body stays as it is while its one line stays empty.
	if (old.length === 0 && wanted.length === 1 && wanted[0]?.text === "") return undefined

	let prefix = 0

	while (prefix < old.length && prefix < wanted.length && sameLine(old[prefix] as OutlineLine, wanted[prefix] as OutlineLine)) prefix++

	let suffix = 0

	while (
		suffix < old.length - prefix &&
		suffix < wanted.length - prefix &&
		sameLine(old[old.length - 1 - suffix] as OutlineLine, wanted[wanted.length - 1 - suffix] as OutlineLine)
	)
		suffix++

	if (prefix === old.length && prefix === wanted.length) return undefined

	const out: Paragraph[] = paragraphs.slice(0, prefix)
	const oldMiddle = paragraphs.slice(prefix, paragraphs.length - suffix)
	const newMiddle = wanted.slice(prefix, wanted.length - suffix)

	for (const [index, line] of newMiddle.entries()) {
		const paragraph = oldMiddle[index]

		out.push(paragraph === undefined ? newParagraph(out[out.length - 1] ?? paragraphs[0], line) : editParagraph(paragraph, line))
	}

	out.push(...paragraphs.slice(paragraphs.length - suffix))

	return { bodyPr: body?.bodyPr ?? {}, ...(body?.lstStyle === undefined ? {} : { lstStyle: body.lstStyle }), paragraphs: out }
}
