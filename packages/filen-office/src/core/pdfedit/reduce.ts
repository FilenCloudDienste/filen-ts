// Reducing a PDF's size: its images downsampled to a resolution and re-encoded as JPEG, and the file rewritten with
// duplicate objects merged and every stream compressed. An image is bounded by the largest page it is drawn on: no
// image is shown larger than its page, so pixels beyond the page's size at the target resolution are never seen
// (an image scaled up past its page and clipped is the exception, and loses detail in proportion).

export type PdfReduceLevel = "high" | "balanced" | "small"

export const PDF_REDUCE_LEVELS: readonly PdfReduceLevel[] = ["high", "balanced", "small"]

export interface PdfReduceSettings {
	// Pixels per inch an image keeps at most.
	readonly ppi: number
	// The JPEG quality a downsampled image is written with (0-100).
	readonly quality: number
}

export const PDF_REDUCE_SETTINGS: Readonly<Record<PdfReduceLevel, PdfReduceSettings>> = {
	high: { ppi: 300, quality: 85 },
	balanced: { ppi: 150, quality: 75 },
	small: { ppi: 96, quality: 60 }
}

// An image is downsampled only when it holds this much more than its target: a small reduction would cost a second
// lossy encoding for little.
export const PDF_REDUCE_THRESHOLD = 1.5

export function isPdfReduceLevel(value: unknown): value is PdfReduceLevel {
	return typeof value === "string" && (PDF_REDUCE_LEVELS as readonly string[]).includes(value)
}

// The pixel size an image of `width` × `height` is downsampled to when the largest page it is drawn on measures
// `pageLongestSide` points on its longer side; null when it is kept as it is.
export function reducedImageSize(
	width: number,
	height: number,
	pageLongestSide: number,
	level: PdfReduceLevel
): { readonly width: number; readonly height: number } | null {
	const longest = Math.max(width, height)

	if (!(longest > 0) || !(pageLongestSide > 0)) return null

	const target = (pageLongestSide / 72) * PDF_REDUCE_SETTINGS[level].ppi

	if (longest <= target * PDF_REDUCE_THRESHOLD) return null

	const scale = target / longest

	return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
}
