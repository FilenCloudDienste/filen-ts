import type { PdfAnnotationInfo, PdfAnnotationRef, PdfPoint, PdfRect, PdfTextFont } from "@filen/office/core/pdfedit/annotations"
import type { PdfCommandResult } from "@filen/office/core/pdfedit"
import { growTextBox } from "@filen/office/core/pdfedit/textBoxGrow"
import { isEmbeddedTextFont } from "@filen/office/core/pdfedit/textFonts"
import type { PdfEditSessionModel } from "@filen/office/react/pdfedit"
import type { PdfAnnotationStore } from "@/features/pdf/annotations/annotationStore"
import { textBoxStyle } from "@/features/pdf/annotations/annotationTools.logic"
import { textFontStack, textWidths } from "@/features/pdf/fillSign/fillSign.logic"
import { loadFillTextFace } from "@/features/pdf/fillSign/signatureRender"
import { log } from "@/lib/log"

// Text boxes that grow with their text: while it is typed (the annotation layer), and with every change of an existing
// box's text or face, as one command.

export interface TextBoxLook {
	readonly font: PdfTextFont
	readonly size: number
	readonly border: number
	readonly anchor?: PdfPoint | undefined
	readonly turn?: number | undefined
}

// `rect` grown inside the page's `box` until it shows `text`; `rect` itself where it does already.
export function fitTextBox(rect: PdfRect, box: PdfRect, text: string, look: TextBoxLook): PdfRect {
	const stack = textFontStack(look.font)

	return growTextBox(rect, box, { ...look, text, measure: parts => textWidths(parts, look.size, stack) })
}

export function textBoxLook(info: PdfAnnotationInfo): TextBoxLook {
	const { font, size } = textBoxStyle(info)

	return { font, size, border: info.width, anchor: info.anchor, turn: info.turn }
}

// Registers the bundled face a text box is set in, so its editor shows and measures it; null for a standard face.
export function loadTextBoxFace(font: PdfTextFont): Promise<void> | null {
	return isEmbeddedTextFont(font) ? loadFillTextFace(font) : null
}

const lineFeeds = (text: string): string => text.replace(/\r\n?/gu, "\n")

// The `rect` the text box `ref` needs for the changed text or face, from the box as the editor has it now; nothing where
// it stays as it is, or is no text box. A failed read leaves the change without it.
export async function grownRect(
	session: PdfEditSessionModel,
	ref: PdfAnnotationRef,
	change: { readonly text?: string; readonly font?: PdfTextFont }
): Promise<{ readonly rect?: PdfRect }> {
	try {
		const [read] = await session.engine.call("annotations", { pages: [ref.page] })
		const info = read?.annotations.find(entry => entry.id === ref.id)

		if (read === undefined || info?.type !== "FreeText") return {}

		const look = textBoxLook(info)
		const text = change.text ?? info.text
		const font = change.font ?? look.font

		if (font === look.font && lineFeeds(text) === lineFeeds(info.text)) return {}

		// The page as the engine numbers it (its pages may have moved since the change was asked for).
		const [[page]] = await Promise.all([session.engine.call("pages", { from: read.page, count: 1 }), loadTextBoxFace(font)])

		if (page === undefined) return {}

		const rect = fitTextBox(info.rect, [0, 0, page.width, page.height], text, { ...look, font })

		return rect === info.rect ? {} : { rect }
	} catch (error) {
		log.warn("pdf", "text box not fitted to its text", { error })

		return {}
	}
}

// Replaces an annotation's text or note; a text box grows with it.
export async function changeText(
	session: PdfEditSessionModel,
	store: PdfAnnotationStore,
	ref: PdfAnnotationRef,
	text: string
): Promise<PdfCommandResult> {
	return store.mayBeTextBox(ref)
		? session.dispatchText("annotations.text", { ...ref, text, ...(await grownRect(session, ref, { text })) })
		: session.dispatch("annotations.text", { ...ref, text })
}
