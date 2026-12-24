import type { PDFDocument, PDFObject } from "mupdf"
import { PDF_REDUCE_SETTINGS, reducedImageSize, type PdfReduceLevel } from "../../../core/pdfedit/reduce"
import { isFatalEngineError } from "../context"
import type { MupdfModule } from "../protocol"
import { at, deref, isTrue, MAX_DEPTH, MAX_NODES, nameOf, numbers, pageAnnots, ref } from "./objects"

// Downsamples the images of a document made for a smaller copy (core/pdfedit/reduce.ts): each image drawn by a page,
// a Form XObject it draws or an annotation's appearance, bounded by the largest page drawing it. An image is redrawn
// at its new size (MuPDF decodes it scaled where the format allows) and written as JPEG, only when that is smaller
// than its stream. Left as they are: image masks, images with a colour-key /Mask, alpha inside JPEG 2000, 1-bit and
// fax/JBIG2 images (bilevel scans, already compact), colour spaces other than grey and RGB (CMYK, separations,
// indexed: a conversion would change their colours), images larger than `maxSourcePixels` (their decoding would
// pass the memory budget), images whose soft mask has /Matte (ISO 32000 §11.6.5.3: the mask must keep its image's
// size, and the image's colours are premultiplied with the matte), and images MuPDF fails to load (the page is drawn
// without them). Any other soft mask stays as it is: its size need not match its image's.

export const PDF_REDUCE_WRITE_OPTIONS = "garbage=deduplicate,compress,compress-images,compress-fonts,objstms"

const BILEVEL_FILTERS = new Set(["JBIG2Decode", "CCITTFaxDecode"])

interface Drawn {
	readonly image: PDFObject
	// The longer side of the largest page drawing it, in points.
	longest: number
}

// Image object number → the image and its largest page. Empty when the walk passes `maxNodes`: an image seen only
// on the pages walked so far could be drawn larger on a page not walked.
function drawnImages(document: PDFDocument, maxNodes: number): Map<number, Drawn> {
	const images = new Map<number, Drawn>()
	// Form XObject, resource dictionary and XObject dictionary number → the largest page it was walked for: one shared
	// by many pages is walked again only for a larger one.
	const walked = new Map<number, number>()
	let nodes = 0

	// Whether `object` (unresolved) was walked for a page at least as large; marks it walked for this one.
	const walkedFor = (object: PDFObject, longest: number): boolean => {
		if (!object.isIndirect()) return false

		const number = object.asIndirect()

		if ((walked.get(number) ?? 0) >= longest) return true

		walked.set(number, longest)

		return false
	}

	const visitForm = (form: PDFObject, longest: number, depth: number): void => {
		if (!form.isIndirect() || walkedFor(form, longest)) return

		visitResources(ref(form, "Resources"), longest, depth + 1)
	}

	// `resources` unresolved, to know a shared dictionary.
	const visitResources = (resources: PDFObject, longest: number, depth: number): void => {
		if (depth > MAX_DEPTH || walkedFor(resources, longest)) return

		const entry = ref(resources, "XObject")

		if (walkedFor(entry, longest)) return

		const xobjects = deref(entry)

		if (!xobjects.isDictionary()) return

		xobjects.forEach(value => {
			if (++nodes > maxNodes || !value.isIndirect()) return

			const subtype = nameOf(ref(value, "Subtype"))

			if (subtype === "Image") {
				const number = value.asIndirect()
				const known = images.get(number)

				if (known === undefined) images.set(number, { image: value, longest })
				else known.longest = Math.max(known.longest, longest)
			} else if (subtype === "Form") {
				visitForm(value, longest, depth)
			}
		})
	}

	const count = document.countPages()

	for (let index = 0; index < count && nodes <= maxNodes; index++) {
		const page = document.findPage(index)
		const box = numbers(page.getInheritable("MediaBox"))

		if (box === null || box.length < 4) continue

		const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = box
		const unit = at(page, "UserUnit")
		const longest = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) * (unit.isNumber() && unit.asNumber() > 0 ? unit.asNumber() : 1)

		visitResources(page.getInheritable("Resources"), longest, 0)

		for (const annot of pageAnnots(page)) {
			const normal = ref(annot, "AP", "N")
			const resolved = deref(normal)

			if (resolved.isStream()) {
				visitForm(normal, longest, 0)
			} else if (resolved.isDictionary()) {
				resolved.forEach(state => {
					visitForm(state, longest, 0)
				})
			}
		}
	}

	return nodes > maxNodes ? new Map() : images
}

function filters(dict: PDFObject): string[] {
	const filter = at(dict, "Filter")

	if (filter.isName()) return [filter.asName()]
	if (!filter.isArray()) return []

	const out: string[] = []

	for (let index = 0; index < filter.length; index++) {
		const entry = nameOf(filter.get(index))

		if (entry !== null) out.push(entry)
	}

	return out
}

function positive(object: PDFObject): number | null {
	return object.isNumber() && object.asNumber() > 0 ? object.asNumber() : null
}

// The images a page draws, downsampled for `level`; answers how many were rewritten. None when the resources walked
// pass `maxNodes`.
export function reduceImages(
	mupdf: MupdfModule,
	document: PDFDocument,
	level: PdfReduceLevel,
	maxSourcePixels: number,
	maxNodes: number = MAX_NODES
): number {
	const { quality } = PDF_REDUCE_SETTINGS[level]
	let rewritten = 0

	for (const { image, longest } of drawnImages(document, maxNodes).values()) {
		// A stream is one through its reference (the resolved dictionary does not say so).
		if (!image.isStream()) continue

		const dict = image.resolve()

		const width = positive(at(dict, "Width"))
		const height = positive(at(dict, "Height"))
		const bits = at(dict, "BitsPerComponent")
		const smaskInData = at(dict, "SMaskInData")

		if (
			width === null ||
			height === null ||
			width * height > maxSourcePixels ||
			isTrue(ref(dict, "ImageMask")) ||
			!ref(dict, "Mask").isNull() ||
			(smaskInData.isNumber() && smaskInData.asNumber() !== 0) ||
			!at(dict, "SMask", "Matte").isNull() ||
			(!bits.isNull() && !(bits.isNumber() && bits.asNumber() === 8)) ||
			filters(dict).some(filter => BILEVEL_FILTERS.has(filter))
		)
			continue

		const size = reducedImageSize(width, height, longest, level)

		if (size === null) continue

		let jpeg: ReturnType<typeof redrawn>

		try {
			jpeg = redrawn(mupdf, document, image, dict, size.width, size.height, quality)
		} catch (error) {
			if (error === "TRYLATER" || isFatalEngineError(error)) throw error

			continue
		}

		const stored = positive(at(dict, "Length"))

		if (jpeg === null || (stored !== null && jpeg.bytes.length >= stored)) continue

		image.writeRawStream(jpeg.bytes)
		dict.put("Width", size.width)
		dict.put("Height", size.height)
		dict.put("BitsPerComponent", 8)
		dict.put("ColorSpace", document.newName(jpeg.gray ? "DeviceGray" : "DeviceRGB"))
		dict.put("Filter", document.newName("DCTDecode"))

		for (const key of ["DecodeParms", "Decode", "SMaskInData"]) dict.delete(key)

		rewritten++
	}

	return rewritten
}

// The image drawn at `width` × `height` on white and encoded as JPEG; null when its colour space is not grey or RGB.
function redrawn(
	mupdf: MupdfModule,
	document: PDFDocument,
	image: PDFObject,
	dict: PDFObject,
	width: number,
	height: number,
	quality: number
): { readonly bytes: Uint8Array; readonly gray: boolean } | null {
	// Loaded without its soft mask, which would be applied to the drawing: the mask stays the image's own.
	const smask = ref(dict, "SMask")

	if (!smask.isNull()) dict.delete("SMask")

	let loaded

	try {
		loaded = document.loadImage(image)
	} finally {
		if (!smask.isNull()) dict.put("SMask", smask)
	}

	try {
		const space = loaded.getColorSpace()

		if (space === null || !(space.isGray() || space.isRGB()) || loaded.getMask() !== null) return null

		const gray = space.isGray()
		const pixmap = new mupdf.Pixmap(gray ? mupdf.ColorSpace.DeviceGray : mupdf.ColorSpace.DeviceRGB, [0, 0, width, height], false)

		try {
			pixmap.clear(255)

			const device = new mupdf.DrawDevice(mupdf.Matrix.identity, pixmap)

			try {
				device.fillImage(loaded, [width, 0, 0, height, 0, 0], 1)
				device.close()
			} finally {
				device.destroy()
			}

			return { bytes: pixmap.asJPEG(quality, false).slice(), gray }
		} finally {
			pixmap.destroy()
		}
	} finally {
		loaded.destroy()
		mupdf.shrinkStore(50)
	}
}
