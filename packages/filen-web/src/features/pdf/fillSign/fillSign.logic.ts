import type { PdfEmbeddedTextFont, PdfTextFont } from "@filen/office/core/pdfedit/annotations"
import { fillTextFont, type PdfFillFont } from "@filen/office/core/pdfedit/textFonts"
import type { PdfFillMark } from "@filen/office/dom/pdfedit/fillSign"
import type { PdfPageRect, PdfSignatureRole, PdfVisualSignature } from "@filen/office/core/pdfedit/visualSignature"
import { signatureAspect } from "@filen/office/core/pdfedit/visualSignature"
import type { PlacementRect } from "@filen/office/react/pdfedit"

// Fill & Sign's placement geometry: what each tool puts down by default, and the conversions between the page's
// bottom-left user space (the viewport's, keyboard placement's) and MuPDF's page space (y down) the commands take.
// All sizes in points.

export type FillSignMode =
	| { readonly kind: "text" }
	| { readonly kind: "mark"; readonly mark: PdfFillMark }
	| { readonly kind: "signature"; readonly role: PdfSignatureRole }

// Each Fill & Sign tool's mode, by tool id (tools/fillSign.tool.tsx). The tools share one overlay component that reads its
// mode here, so switching between them keeps the page surface mounted and focused (the ribbon keeps focus on the page; a
// component of its own per tool would remount it, and focus would fall back to the preview dialog).
export const FILL_SIGN_MODES: ReadonlyMap<string, FillSignMode> = new Map<string, FillSignMode>([
	["fillSign.text", { kind: "text" }],
	["fillSign.check", { kind: "mark", mark: "check" }],
	["fillSign.cross", { kind: "mark", mark: "cross" }],
	["fillSign.dot", { kind: "mark", mark: "dot" }],
	["fillSign.signature", { kind: "signature", role: "signature" }],
	["fillSign.initials", { kind: "signature", role: "initials" }]
])

export const FILL_TEXT_SIZE = 12
// The text box a keyboard placement starts with (the typed text then sizes the box).
export const FILL_TEXT_BOX = { width: 160, height: 20 } as const
// Line height of placed text, in font sizes; and the room around it, so another viewer's layout never wraps it.
const LINE_HEIGHT = 1.2
const TEXT_PADDING = 4
const TEXT_SLACK = 1.1

const MARK_SIZES: Readonly<Record<PdfFillMark, number>> = { check: 14, cross: 12, dot: 8 }
const SIGNATURE_WIDTH: Readonly<Record<PdfSignatureRole, number>> = { signature: 160, initials: 60 }
const SIGNATURE_MAX_HEIGHT: Readonly<Record<PdfSignatureRole, number>> = { signature: 70, initials: 40 }

export function markSize(mark: PdfFillMark): { readonly width: number; readonly height: number } {
	return { width: MARK_SIZES[mark], height: MARK_SIZES[mark] }
}

// A signature's default size on the page: its role's width, its own aspect, no taller than its role allows.
export function signatureSize(signature: PdfVisualSignature, role: PdfSignatureRole): { readonly width: number; readonly height: number } {
	const aspect = signatureAspect(signature)
	const height = Math.min(SIGNATURE_WIDTH[role] / aspect, SIGNATURE_MAX_HEIGHT[role])

	return { width: height * aspect, height }
}

// A rectangle of the bottom-left user space as MuPDF's page space, on a page `height` points tall.
export function pageBox(rect: PlacementRect, height: number): PdfPageRect {
	return [rect.x, height - rect.y - rect.height, rect.x + rect.width, height - rect.y]
}

// The box typed text takes, its top left kept at `rect`'s: as wide as its longest line (measured), as tall as its lines.
export function textBox(rect: PlacementRect, lineWidths: readonly number[], size: number): PlacementRect {
	const width = Math.max(...lineWidths, size) * TEXT_SLACK + TEXT_PADDING * 2
	const height = Math.max(1, lineWidths.length) * size * LINE_HEIGHT + TEXT_PADDING
	const top = rect.y + rect.height

	return { x: rect.x, y: top - height, width, height }
}

// The family a bundled face is registered under while Fill & Sign text is typed in it (signatureRender.ts): a name of
// its own, so the box shows and measures the very face its subset embeds, never an installed font of the same name.
export function fillFaceFamily(font: PdfEmbeddedTextFont): string {
	return `Filen Fill ${font}`
}

// The CSS font stack each face is shown and measured in: a bundled face first (once loaded), a standard face where
// installed; then a font with its advance widths (Arimo Arial's, Tinos Times New Roman's, Cousine Courier New's,
// Carlito Calibri's, Caladea Cambria's), then a generic family.
const FONT_STACKS: Readonly<Record<PdfTextFont, string>> = {
	Helv: "Helvetica, Arial, Arimo, sans-serif",
	TiRo: '"Times New Roman", Times, Tinos, serif',
	Cour: '"Courier New", Courier, Cousine, monospace',
	Arimo: `"${fillFaceFamily("Arimo")}", Arimo, Arial, Helvetica, sans-serif`,
	Tinos: `"${fillFaceFamily("Tinos")}", Tinos, "Times New Roman", Times, serif`,
	Cousine: `"${fillFaceFamily("Cousine")}", Cousine, "Courier New", Courier, monospace`,
	Carlito: `"${fillFaceFamily("Carlito")}", Carlito, Calibri, sans-serif`,
	Caladea: `"${fillFaceFamily("Caladea")}", Caladea, Cambria, Georgia, serif`
}

export function textFontStack(font: PdfTextFont): string {
	return FONT_STACKS[font]
}

export function fillFontStack(font: PdfFillFont): string {
	return textFontStack(fillTextFont(font))
}

let measure: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null

// Widths of `parts` in the font `stack` at `size` points.
export function textWidths(parts: readonly string[], size: number, stack: string): number[] {
	measure ??=
		typeof OffscreenCanvas === "function"
			? new OffscreenCanvas(1, 1).getContext("2d")
			: document.createElement("canvas").getContext("2d")

	const context = measure

	// Without a canvas: a monospace face's advance, wider than any proportional face's average.
	if (context === null) return parts.map(part => part.length * size * 0.6)

	context.font = `${String(size)}px ${stack}`

	return parts.map(part => context.measureText(part).width)
}

// Widths of `text`'s lines in `font` at `size` points.
export function lineWidths(text: string, size: number, font: PdfFillFont): number[] {
	return textWidths(text.split("\n"), size, fillFontStack(font))
}
