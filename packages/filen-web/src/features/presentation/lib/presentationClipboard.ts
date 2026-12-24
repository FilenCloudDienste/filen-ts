import {
	clipHtml,
	clipIdOf,
	clipPartNames,
	clipPlainText,
	importSlidesOp,
	insertTextBoxOp,
	pasteShapesOp,
	pasteSlidesOps,
	xmlSafeText,
	type DeckOp,
	type Format,
	type Paragraph,
	type PasteRefusal,
	type PresentationClip,
	type PresentationRefusal,
	type SlideClip,
	type SlideRef,
	type Xfrm
} from "@filen/office/core/presentation"
import type { ClipPartsResult, ClipSlidesResult, PresentationSessionApi } from "@filen/office/dom/presentation"
import type { PreviewKey } from "@/lib/i18n"
import type { PastedHtml } from "@/features/presentation/lib/pastedHtml"

// The presentation editor's clipboard, one for every open deck (PowerPoint keeps one clipboard for all its windows):
// the clip the last Cut or Copy made, with the session it came from, so a paste reaches another deck. The system
// clipboard gets its text, HTML naming the clip, and a picture where there is one; a paste reads the clipboard and
// pastes the clip when the HTML on it names it (or, where the browser gives no HTML back, its text is the clip's),
// else the other app's picture, formatted text (lib/pastedHtml.ts) or text. Slides pasted into another deck take its
// theme (PowerPoint's "Use Destination Theme": each on its matching layout), or into a PresentationML deck with Paste
// Special keep their own master, layouts and theme ("Keep Source Formatting"); slides of a deck of another format than
// the one they go into go through a copy of it in that format (HeldClip.convert). Paste Special chooses how the clip
// or another app's content goes in.

// The formats a deck takes slides of another deck in (a 97–2003 deck is only viewed).
export type SlideTargetFormat = Exclude<Format, "ppt">

export interface HeldClip {
	readonly id: string
	readonly clip: PresentationClip
	// The deck's session it came from (its parts and slides are asked for by a paste into another deck).
	readonly source: Pick<PresentationSessionApi, "clipParts" | "clipSlides">
	// Slides as a paste into a deck of `format` (another than theirs) takes them: from a copy of their deck in that
	// format (a PresentationML copy with its masters, for `designs`).
	readonly convert?: (slides: readonly SlideRef[], designs: boolean, format: SlideTargetFormat) => Promise<ClipSlidesResult>
}

let held: HeldClip | undefined

export function holdClip(
	clip: PresentationClip,
	source: HeldClip["source"],
	id: string = crypto.randomUUID(),
	convert?: HeldClip["convert"]
): HeldClip {
	held = { id, clip, source, ...(convert === undefined ? {} : { convert }) }

	return held
}

export function heldClip(): HeldClip | undefined {
	return held
}

// The clip a closing deck's session made goes with it when a paste elsewhere would need that session (its parts).
export function releaseClipsOf(source: HeldClip["source"]): void {
	if (held?.source !== source) return

	const clip = held.clip

	// A cut's slides hold what another deck takes of them; copied ones are the deck's to hand over.
	if (clip.kind === "slides" ? clip.foreign === undefined : clipPartNames(clip).length > 0) held = undefined
}

export function forgetClips(): void {
	held = undefined
}

// What a copy gives the system clipboard: its text and HTML naming it.
export function clipboardPayload(clip: HeldClip): { readonly text: string; readonly html: string } {
	return { text: clipPlainText(clip.clip.text), html: clipHtml(clip.id, clip.clip.text) }
}

// What the clipboard holds as a paste reads it; null: the browser gave nothing (a read it refused).
export interface PastedData {
	readonly text: string
	readonly html: string
	readonly files: readonly File[]
}

// The held clip a paste of `data` pastes: the one its HTML names; with no HTML read back (a browser that hands a page
// text only), the held clip when the text is its own; with nothing read at all, the held clip.
export function clipOfPaste(data: PastedData | null, clip: HeldClip | undefined = held): HeldClip | undefined {
	if (clip === undefined) return undefined
	if (data === null) return clip

	const id = clipIdOf(data.html)

	if (id !== undefined) return id === clip.id ? clip : undefined

	return data.html === "" && data.files.length === 0 && data.text !== "" && data.text === clipboardPayload(clip).text ? clip : undefined
}

export type ClipboardScope = "shapes" | "slides"

export type PastePlan =
	| { readonly kind: "shapes"; readonly slide: SlideRef; readonly op: DeckOp }
	| { readonly kind: "slides"; readonly ops: readonly DeckOp[]; readonly select: number }
	| { readonly kind: "refused"; readonly reason: PasteRefusal | PresentationRefusal }

export interface PasteTarget {
	readonly session: Pick<PresentationSessionApi, "clipParts" | "clipSlides">
	readonly format: Format
	readonly order: readonly SlideRef[]
	// The slide in view and its index.
	readonly current: number
	readonly slide: SlideRef | undefined
	// Its shapes' boxes.
	readonly boxes: readonly Xfrm[]
}

// The parts a shape clip of another deck names, asked of the deck it came from.
async function partsOf(clip: HeldClip, names: readonly string[]): Promise<ClipPartsResult> {
	if (names.length === 0) return { ok: true, parts: [] }

	try {
		return await clip.source.clipParts(names)
	} catch {
		// Its deck closed meanwhile.
		return { ok: false, refusal: "notFound" }
	}
}

// Slides of another deck as a deck of `format` takes them, as their deck hands them over (a cut's, as they were cut:
// of a deck of that format); with `designs`, their masters too (a cut's asked of its deck by their refs: masters stay
// when their slides are cut).
async function slidesOf(clip: HeldClip, made: SlideClip, designs: boolean, format: SlideTargetFormat): Promise<ClipSlidesResult> {
	try {
		if (made.foreign !== undefined) {
			if (made.format !== format) return { ok: false, refusal: "unsupported" }
			if (!designs) return { ok: true, slides: made.foreign }

			const masters = [...new Set(made.foreign.flatMap(slide => (slide.design === undefined ? [] : [slide.design.master])))]
			const asked = await clip.source.clipSlides([], masters)

			return asked.ok ? { ok: true, slides: made.foreign, designs: asked.designs ?? [] } : asked
		}

		if (made.format !== format)
			return clip.convert === undefined ? { ok: false, refusal: "unsupported" } : await clip.convert(made.slides, designs, format)

		return designs ? await clip.source.clipSlides(made.slides, true) : await clip.source.clipSlides(made.slides)
	} catch {
		// Its deck closed meanwhile.
		return { ok: false, refusal: "notFound" }
	}
}

// What a paste of `clip` does here: shapes onto the slide in view, slides after it; slides of another deck with their
// own masters for `keep` "source" (into a PresentationML deck).
export async function planPaste(clip: HeldClip, target: PasteTarget, keep: "destination" | "source" = "destination"): Promise<PastePlan> {
	const sameDeck = clip.source === target.session
	const made = clip.clip

	if (made.kind === "slides") {
		if (!sameDeck) {
			const format = target.format

			// Their own masters go into a PresentationML deck only (an ODP page takes the deck's theme).
			if (format === "ppt" || (keep === "source" && format !== "pptx")) return { kind: "refused", reason: "unsupported" }
			// A cut's slides are no longer in the deck a copy in another format would be made of.
			if (made.held !== undefined && (made.foreign === undefined || made.format !== format))
				return { kind: "refused", reason: "unsupported" }

			const slides = await slidesOf(clip, made, keep === "source", format)

			if (!slides.ok) return { kind: "refused", reason: slides.refusal }

			const op = importSlidesOp(slides.slides, target.order, target.current, keep === "source" ? (slides.designs ?? []) : undefined)

			return typeof op === "string" ? { kind: "refused", reason: op } : { kind: "slides", ops: [op], select: target.current + 1 }
		}

		const ops = pasteSlidesOps(made, target.order, target.current, sameDeck)

		return typeof ops === "string" ? { kind: "refused", reason: ops } : { kind: "slides", ops, select: target.current + 1 }
	}

	if (target.slide === undefined) return { kind: "refused", reason: "notFound" }

	const names = sameDeck ? [] : clipPartNames(made)
	const parts = await partsOf(clip, names)

	if (!parts.ok) return { kind: "refused", reason: parts.refusal }

	const op = pasteShapesOp(made, {
		slide: target.slide,
		boxes: target.boxes,
		sameDeck,
		format: target.format,
		parts: new Map(parts.parts.map(part => [part.name, part] as const))
	})

	return typeof op === "string" ? { kind: "refused", reason: op } : { kind: "shapes", slide: target.slide, op }
}

// Another app's plain text as paragraphs, one a line, tabs kept (what XML cannot carry taken out).
export function plainParagraphs(text: string): Paragraph[] {
	return text
		.replace(/\r\n?/gu, "\n")
		.replace(/\n$/u, "")
		.split("\n")
		.map(line => {
			const clean = xmlSafeText(line)

			return { pPr: {}, runs: clean === "" ? [] : [{ kind: "r" as const, text: clean, rPr: {} }] }
		})
}

// A text box insert (insertTextBoxOp) holding `paragraphs`, each over the box's own paragraph properties; anchored at
// the bottom ("b"), text past the box's height runs up.
export function pastedParagraphsOp(op: DeckOp, paragraphs: readonly Paragraph[], anchor?: "b"): DeckOp {
	if (op.family !== "shape" || op.kind !== "insert" || op.shape.text === undefined || paragraphs.length === 0) return op

	const body = op.shape.text
	const first = body.paragraphs[0] ?? { pPr: {}, runs: [] }

	return {
		...op,
		shape: {
			...op.shape,
			text: {
				...body,
				...(anchor === undefined ? {} : { bodyPr: { ...body.bodyPr, anchor } }),
				paragraphs: paragraphs.map(paragraph => ({ ...first, ...paragraph, pPr: { ...first.pPr, ...paragraph.pPr } }))
			}
		}
	}
}

// Another app's text pasted on the slide: a text box holding it, a paragraph a line.
export function pastedTextOp(op: DeckOp, text: string): DeckOp {
	return pastedParagraphsOp(op, plainParagraphs(text))
}

// A new one-line text box's height, PowerPoint's, and what each further line of its 18 pt text adds (EMU).
const CAPTION_HEIGHT = 369_332
const CAPTION_LINE = 277_892

// A caption's box holds the lines its paragraphs and breaks make; lines that wrap run up from it.
function captionHeight(caption: readonly Paragraph[]): number {
	const lines = caption.reduce((sum, { runs }) => sum + 1 + runs.filter(run => run.kind === "br").length, 0)

	return CAPTION_HEIGHT + Math.max(0, lines - 1) * CAPTION_LINE
}

// A table insert (insertTableOp, of the pasted table's size) holding the pasted cells and their merges; with a caption,
// one step inserting it above the table too.
export function pastedTableOp(op: DeckOp, table: Extract<PastedHtml, { kind: "table" }>): DeckOp {
	if (op.family !== "shape" || op.kind !== "insert" || op.shape.frame?.kind !== "table") return op

	const model = op.shape.frame.table
	const rows = model.rows.map((row, r) => ({
		...row,
		cells: row.cells.map((cell, c) => {
			const pasted = table.rows[r]?.[c]

			if (pasted === undefined) return cell

			const first = cell.text.paragraphs[0] ?? { pPr: {}, runs: [] }
			const paragraphs =
				pasted.paragraphs.length === 0
					? cell.text.paragraphs
					: pasted.paragraphs.map(paragraph => ({ ...first, ...paragraph, pPr: { ...first.pPr, ...paragraph.pPr } }))

			return {
				...cell,
				text: { ...cell.text, paragraphs },
				...(pasted.gridSpan === undefined ? {} : { gridSpan: pasted.gridSpan }),
				...(pasted.rowSpan === undefined ? {} : { rowSpan: pasted.rowSpan }),
				...(pasted.hMerge === true ? { hMerge: true } : {}),
				...(pasted.vMerge === true ? { vMerge: true } : {})
			}
		})
	}))

	const filled = { ...op, shape: { ...op.shape, frame: { ...op.shape.frame, table: { ...model, rows } } } }
	const box = op.shape.xfrm

	if (table.caption === undefined || box === undefined) return filled

	// The table moves down only where the caption would leave the slide.
	const height = captionHeight(table.caption)
	const top = Math.max(height, box.y)
	const caption = insertTextBoxOp(
		// A new table has a table style in every format but ODP.
		{ size: { cx: box.cx, cy: box.cy }, format: model.styleId === undefined ? "odp" : "pptx" },
		op.slide,
		op.shape.id + 1,
		{ ...box, y: top - height, cy: height }
	)

	return {
		family: "batch",
		kind: "batch",
		ops: [{ ...filled, shape: { ...filled.shape, xfrm: { ...box, y: top } } }, pastedParagraphsOp(caption, table.caption, "b")]
	}
}

// How Paste Special can paste what the clipboard holds: the app's own clip (or another app's HTML) with the slide's
// theme, another app's HTML with its own formatting, slides of another deck with this deck's theme or their own, its
// text alone, or its picture.
export type PasteChoice = "destination" | "source" | "slidesDestination" | "slidesSource" | "text" | "picture"

// `own`: the clip is the app's; "slides": slides of another deck that a paste here can give their own masters.
export function pasteChoices(data: PastedData, own: boolean | "slides"): PasteChoice[] {
	const choices: PasteChoice[] = []
	const html = own === false && data.html.trim() !== ""

	if (own === "slides") choices.push("slidesDestination", "slidesSource")
	else if (own || html) choices.push("destination")
	if (html) choices.push("source")
	if (data.text.trim() !== "") choices.push("text")
	if (data.files.some(file => file.type.startsWith("image/"))) choices.push("picture")

	return choices
}

// The message a refused Cut, Copy or Paste shows.
export function clipboardRefusalKey(reason: PasteRefusal | PresentationRefusal, pasting: boolean): PreviewKey {
	switch (reason) {
		case "locked":
			return "previewPptxEditorRefusedLocked"
		case "unsupported":
			return pasting ? "previewPptxClipboardNotHere" : "previewPptxClipboardNotCopied"
		case "notFound":
		case "stale":
			return pasting ? "previewPptxClipboardGone" : "previewPptxEditorRefusedStale"
		case "tooLarge":
			return "previewPptxClipboardTooLarge"
		case "viewOnly":
			return "previewPptxEditorRefusedViewOnly"
		default:
			return "previewPptxEditorRefused"
	}
}
