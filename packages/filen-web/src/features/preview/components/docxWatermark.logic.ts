import { parseDocxEditorCommand, type DocxEditorCommand, type DocxWatermarkLayout } from "@filen/office/core/docx/edit"
import type { DocxCurrentWatermark } from "@filen/office/core/docx/paged"
import type { PreviewKey } from "@/lib/i18n"

// The Watermark dialog's form (Word's Design > Watermark > Custom Watermark): none, text (its font, colour, layout and
// transparency) or a picture (its scale and washout), and the command it sends.

export type DocxWatermarkKind = "none" | "text" | "picture"
// Word's picture scales, in percent; "auto" fits the picture to the margins.
export const WATERMARK_SCALES = ["auto", 50, 100, 150, 200, 500] as const

// "keep": the document's own picture at the size it has (offered while that picture stays).
export type DocxWatermarkScale = (typeof WATERMARK_SCALES)[number] | "keep"

// Word's watermark texts, offered as suggestions.
export const WATERMARK_TEXTS: readonly PreviewKey[] = [
	"previewDocxWatermarkConfidential",
	"previewDocxWatermarkDoNotCopy",
	"previewDocxWatermarkDraft",
	"previewDocxWatermarkSample",
	"previewDocxWatermarkUrgent",
	"previewDocxWatermarkAsap"
]

// VML's silver, Word's watermark colour.
export const WATERMARK_SILVER = "C0C0C0"
const DEFAULT_FONT = "Calibri"

export interface DocxWatermarkForm {
	readonly kind: DocxWatermarkKind
	readonly text: string
	readonly font: string
	// RRGGBB.
	readonly color: string
	readonly semitransparent: boolean
	readonly layout: DocxWatermarkLayout
	// The picture chosen (a media handle), or null: none yet, or the document's own one kept.
	readonly picture: { readonly handle: number; readonly name: string } | null
	readonly scale: DocxWatermarkScale
	readonly washout: boolean
	// The document's watermark as the dialog opened: a picture of its own stays unless another is chosen.
	readonly opened: DocxCurrentWatermark | null
}

// The form the dialog opens with: the document's watermark, else Word's (`text` its first suggestion).
export function watermarkForm(current: DocxCurrentWatermark | null, text: string): DocxWatermarkForm {
	const own = current?.kind === "text" ? current : undefined

	return {
		kind: current === null ? "text" : current.kind,
		text: own?.text ?? text,
		font: own?.font ?? DEFAULT_FONT,
		color: own?.color ?? WATERMARK_SILVER,
		semitransparent: own?.semitransparent ?? true,
		layout: own?.layout ?? "diagonal",
		picture: null,
		scale: current?.kind === "picture" ? "keep" : "auto",
		washout: current?.kind === "picture" ? current.washout : true,
		opened: current
	}
}

// Whether the text is one a watermark takes, as the editor decides it.
export function watermarkTextValid(text: string): boolean {
	return parseDocxEditorCommand({ type: "page.watermark", watermark: { kind: "text", text } }) !== undefined
}

// Whether the font name is one a watermark takes.
export function watermarkFontValid(font: string): boolean {
	return parseDocxEditorCommand({ type: "page.watermark", watermark: { kind: "text", text: "A", font } }) !== undefined
}

// Whether the form says what the document's watermark already is on every page (applying it would only remake it,
// losing a size of its own); one only some pages show is put on every page.
function unchanged(form: DocxWatermarkForm): boolean {
	const opened = form.opened

	if (opened === null || opened.partial === true || opened.kind !== form.kind) return false

	if (opened.kind === "picture") return form.picture === null && form.scale === "keep" && form.washout === opened.washout

	return (
		form.text === opened.text &&
		form.font.trim() === opened.font &&
		form.color === opened.color &&
		form.semitransparent === opened.semitransparent &&
		form.layout === opened.layout
	)
}

// page.watermark with what the form says, or null when it says nothing to send (no text, no picture chosen nor one
// of the document's own to keep, no watermark to remove, the watermark the document has).
export function watermarkCommand(form: DocxWatermarkForm): DocxEditorCommand | null {
	if (unchanged(form)) {
		return null
	}

	if (form.kind === "none") {
		return form.opened === null ? null : { type: "page.watermark", watermark: null }
	}

	if (form.kind === "picture") {
		// No picture chosen: the document's own stays, at the size it has or the scale the form says, with the
		// washout it says. A picture chosen while the size is kept is fitted to the margins.
		if (form.picture === null && form.opened?.kind !== "picture") {
			return null
		}

		const command = {
			type: "page.watermark",
			watermark: {
				kind: "picture",
				...(form.picture === null ? {} : { media: form.picture.handle }),
				...(form.scale === "auto" || form.scale === "keep" ? {} : { scale: form.scale }),
				...(form.scale === "keep" && form.picture === null ? { keepSize: true } : {}),
				washout: form.washout
			}
		}

		return parseDocxEditorCommand(command) ?? null
	}

	const command = {
		type: "page.watermark",
		watermark: {
			kind: "text",
			text: form.text,
			font: form.font.trim(),
			color: form.color,
			semitransparent: form.semitransparent,
			layout: form.layout
		}
	}

	return parseDocxEditorCommand(command) ?? null
}
