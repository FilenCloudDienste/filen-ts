import type { TFunction } from "i18next"
import { DEFAULT_PRESENTATION_BUDGETS } from "@filen/office/core/presentation"
import type { DriveItem } from "@/features/drive/lib/item"
import { itemTypeExtension } from "@/features/drive/lib/preview.logic"
import { isPictureFile, type DocxPictureRefusal } from "@/features/preview/lib/docxImages.logic"
import type { AnyNamespaceKey } from "@/lib/i18n"

// What a presentation takes of the pictures the DOCX editor prepares, and what it says of one it refuses (the
// preparation's reasons, with a presentation's own limits in place of Word's).

// The decoded pixels a picture may have, above Word's 20 megapixels.
export const PRESENTATION_PIXELS = DEFAULT_PRESENTATION_BUDGETS.decodedPixels

// The types the engine takes for a picture, a shape's fill and a SmartArt placeholder (WebP and SVG arrive as PNG).
export const SLIDE_PICTURE_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/gif"])

// A slide's background takes a BMP too.
export const BACKGROUND_PICTURE_TYPES: ReadonlySet<string> = new Set([...SLIDE_PICTURE_TYPES, "image/bmp"])

// Extensions of pictures the preparation refuses for a slide only once it has read them.
const NOT_ON_SLIDES: ReadonlySet<string> = new Set(["bmp", "ico", "tif", "tiff", "emf", "wmf"])

// The drive files the picture picker offers for a slide: HEIC and AVIF too, refused with a reason when picked, before
// any download.
export function isSlidePictureFile(item: DriveItem): boolean {
	return isPictureFile(item) && !NOT_ON_SLIDES.has(itemTypeExtension(item))
}

const REFUSAL_KEYS = {
	tooLarge: "previewPptxPictureTooLarge",
	pixels: "previewPptxPicturePixels",
	format: "previewPptxPictureFormat",
	heic: "previewPptxPictureHeic",
	avif: "previewPptxPictureAvif",
	corrupt: "previewDocxPictureCorrupt",
	// Never answered here: a presentation has neither limit.
	full: "previewDocxPictureFailed",
	place: "previewDocxPictureFailed",
	failed: "previewDocxPictureFailed"
} as const satisfies Readonly<Record<DocxPictureRefusal, AnyNamespaceKey<"preview">>>

export function pictureRefusalText(refusal: DocxPictureRefusal, t: TFunction<"preview">): string {
	return t(REFUSAL_KEYS[refusal], { max: PRESENTATION_PIXELS / 1_000_000 })
}
