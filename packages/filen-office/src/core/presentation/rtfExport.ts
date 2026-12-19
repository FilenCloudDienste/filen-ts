import { encodeText } from "../rtf/write/encode"
import { RtfOut, latin1Bytes } from "../rtf/write/out"
import { writeNewPicture } from "../rtf/write/picture"
import type { Paragraph, RunProps, TextBody } from "./model"
import type { NotesParagraph, NotesRun } from "./output"

// A deck as a word processor document (Rich Text Format, Microsoft RTF Specification 1.9.1): the outline (each slide's
// title as a level-1 outline paragraph, its body placeholder's paragraphs below it at their list levels), and handouts
// (a table row per slide: its number, its picture, its speaker notes beside it). Text is written as encode.ts writes
// it (\uN with an ANSI fallback); the character formatting kept is bold, italic, underline, strike-through, raised or
// lowered text and an explicit size.

const CODEPAGE = 1252
// Letter, 1-inch margins (twips).
const TEXT_WIDTH = 9360
// One list level's indent in the outline (twips).
const LEVEL_INDENT = 360
const TITLE_HALF_POINTS = 32
const BODY_HALF_POINTS = 24
// The highest \outlinelevel (0-8).
const MAX_OUTLINE_LEVEL = 8

function header(out: RtfOut): void {
	out.rtf("{").word("rtf", 1).word("ansi").word("ansicpg", CODEPAGE).word("deff", 0).word("uc", 1)
	out.rtf("{").word("fonttbl").rtf("{").word("f", 0).word("fswiss").rtf(" Calibri;}}")
	out.word("paperw", 12240).word("paperh", 15840).word("margl", 1440).word("margr", 1440).word("margt", 1440).word("margb", 1440)
	out.word("viewkind", 1)
}

function text(out: RtfOut, value: string): void {
	const lines = value.split("\n")

	for (const [index, line] of lines.entries()) {
		if (index > 0) out.word("line")

		out.bytes(latin1Bytes(encodeText(line, CODEPAGE).rtf))
	}
}

interface CharFormat {
	readonly b?: boolean
	readonly i?: boolean
	readonly u?: boolean
	readonly strike?: boolean
	readonly script?: "sup" | "sub"
	// Half-points.
	readonly size?: number
}

function run(out: RtfOut, value: string, format: CharFormat): void {
	if (value === "") return

	out.rtf("{")

	if (format.b === true) out.word("b")
	if (format.i === true) out.word("i")
	if (format.u === true) out.word("ul")
	if (format.strike === true) out.word("strike")
	if (format.script === "sup") out.word("super")
	if (format.script === "sub") out.word("sub")
	if (format.size !== undefined) out.word("fs", format.size)

	text(out, value)
	out.rtf("}")
}

function runFormat(rPr: RunProps): CharFormat {
	const baseline = rPr.baseline ?? 0

	return {
		...(rPr.b === undefined ? {} : { b: rPr.b }),
		...(rPr.i === undefined ? {} : { i: rPr.i }),
		...(rPr.u === undefined || rPr.u === "none" ? {} : { u: true }),
		...(rPr.strike === undefined || rPr.strike === "noStrike" ? {} : { strike: true }),
		...(baseline > 0 ? { script: "sup" as const } : baseline < 0 ? { script: "sub" as const } : {}),
		// Hundredths of a point to half-points, within what RTF's \fs holds.
		...(rPr.sz === undefined || !Number.isFinite(rPr.sz) ? {} : { size: Math.min(3276, Math.max(2, Math.round(rPr.sz / 50))) })
	}
}

function paragraphRuns(out: RtfOut, paragraph: Paragraph): void {
	for (const piece of paragraph.runs) {
		if (piece.kind === "br") out.word("line")
		else if (piece.kind === "opaque") run(out, piece.text, {})
		else run(out, piece.text, runFormat(piece.rPr))
	}
}

function levelOf(paragraph: Paragraph): number {
	return Math.max(0, Math.min(MAX_OUTLINE_LEVEL - 1, Math.trunc(paragraph.pPr.lvl ?? 0) || 0))
}

// A slide of the outline: its title placeholder's text and its body placeholder's (either may be absent).
export interface OutlineSlide {
	readonly title?: TextBody | undefined
	readonly body?: TextBody | undefined
}

// The outline as RTF, in chunks of bytes.
export function outlineRtf(slides: readonly OutlineSlide[]): Uint8Array[] {
	const out = new RtfOut()

	header(out)

	for (const slide of slides) {
		const titles = slide.title?.paragraphs ?? []

		// A slide without a title still starts its own outline entry (an empty title paragraph).
		out.word("pard").word("plain").word("outlinelevel", 0).word("sb", 240).word("sa", 60).word("b").word("fs", TITLE_HALF_POINTS)

		for (const [index, paragraph] of titles.entries()) {
			// A title's paragraphs are one heading, line broken as PowerPoint's outline shows them.
			if (index > 0) out.word("line")

			paragraphRuns(out, paragraph)
		}

		out.word("par")

		for (const paragraph of slide.body?.paragraphs ?? []) {
			const level = levelOf(paragraph)

			out.word("pard")
				.word("plain")
				.word("outlinelevel", level + 1)
				.word("li", LEVEL_INDENT * (level + 1))
				.word("sa", 60)
			out.word("fs", BODY_HALF_POINTS)
			paragraphRuns(out, paragraph)
			out.word("par")
		}
	}

	out.rtf("}")

	return out.finish()
}

// --- Handouts ---

// Columns of a handout row (twips): the slide number, the slide, its notes.
const NUMBER_WIDTH = 720
const SLIDE_WIDTH = 4680
// The slide picture's width inside its cell (its padding left out), in twips.
const PICTURE_WIDTH = SLIDE_WIDTH - 216
const EMU_PER_TWIP = 635

export function handoutsRtfHead(): Uint8Array[] {
	const out = new RtfOut()

	header(out)
	// Each row closes its own groups, so the head ends without an open control word.
	out.rtf("\r\n")

	return out.finish()
}

function notesRuns(out: RtfOut, runs: readonly NotesRun[]): void {
	for (const piece of runs) {
		run(out, piece.text, {
			...(piece.b === true ? { b: true } : {}),
			...(piece.i === true ? { i: true } : {}),
			...(piece.u === true ? { u: true } : {}),
			...(piece.strike === true ? { strike: true } : {}),
			...(piece.script === undefined ? {} : { script: piece.script })
		})
	}
}

export interface HandoutSlide {
	// The slide's number (from 1).
	readonly number: number
	// The slide as a PNG or JPEG, and its proportions (height over width).
	readonly picture: Uint8Array
	readonly aspect: number
	readonly notes: readonly NotesParagraph[]
	// The picture's description (a reader's alternative text).
	readonly description: string
}

function rowDefinition(out: RtfOut): void {
	out.word("trowd").word("trgaph", 108).word("trleft", 0).word("trkeep")

	for (const right of [NUMBER_WIDTH, NUMBER_WIDTH + SLIDE_WIDTH, TEXT_WIDTH]) out.word("clvertalt").word("cellx", right)
}

// One slide's row: its number, its picture and its notes beside it.
export function handoutsRtfSlide(slide: HandoutSlide): Uint8Array[] {
	const out = new RtfOut()
	const aspect = Number.isFinite(slide.aspect) && slide.aspect > 0 ? slide.aspect : 0.5625
	const heightTwips = Math.max(1, Math.round(PICTURE_WIDTH * aspect))

	rowDefinition(out)
	out.word("pard").word("plain").word("intbl").word("fs", BODY_HALF_POINTS)
	text(out, String(slide.number))
	out.word("cell")
	out.word("pard").word("plain").word("intbl").word("qc")
	writeNewPicture(
		{ bytes: slide.picture, cx: PICTURE_WIDTH * EMU_PER_TWIP, cy: heightTwips * EMU_PER_TWIP, description: slide.description },
		CODEPAGE,
		out
	)
	out.word("cell")

	if (slide.notes.length === 0) out.word("pard").word("plain").word("intbl").word("fs", BODY_HALF_POINTS)

	for (const [index, paragraph] of slide.notes.entries()) {
		if (index > 0) out.word("par")

		const level = Math.max(0, Math.min(MAX_OUTLINE_LEVEL, Math.trunc(paragraph.level) || 0))

		out.word("pard").word("plain").word("intbl").word("fs", BODY_HALF_POINTS)

		if (level > 0) out.word("li", LEVEL_INDENT * level)
		if (paragraph.align === "ctr") out.word("qc")
		if (paragraph.align === "r") out.word("qr")
		if (paragraph.align === "just") out.word("qj")
		if (paragraph.marker !== undefined && paragraph.marker !== "") run(out, `${paragraph.marker}\t`, {})

		notesRuns(out, paragraph.runs)
	}

	out.word("cell")
	// The row's properties again before \row (RTF 1.9.1 "Table definitions": a reader takes them at the end of the row).
	rowDefinition(out)
	out.word("row").rtf("\r\n")

	return out.finish()
}

export function handoutsRtfTail(): Uint8Array[] {
	const out = new RtfOut()

	out.word("pard").word("par").rtf("}")

	return out.finish()
}
