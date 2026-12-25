import { OpcError, partKey, type ZipArchive } from "../../../core/opc/index"
import { MAX_SIZED_PICTURE_BYTES, entryPictureSize, pictureSize, type PictureSize } from "../../../core/opc/pictureSize"
import {
	insertedImage,
	insertedImageWritten,
	noteSourcePictureSize,
	pictureFillOf,
	sourcePictureSize,
	type PictureFill
} from "../../../core/presentation/edit/apply/picture"
import { releasedMediaBytes } from "../../../core/pptx/write/parts"
import { findShape } from "../../../core/presentation/edit/changes"
import { PresentationError, type ShapeRef } from "../../../core/presentation/model"
import { isRefused } from "../../../core/presentation/refusal"
import type { CallContext } from "../engine"
import type { PictureFormat } from "../protocol"
import { withClipReading } from "./edit"
import { odpParts } from "./open/odp"
import { pptxParts } from "./open/pptx"
import { viewParts } from "./view"

// The picture capability: a picture's crop and adjustments as an edit of it starts from (its typed fill, else its
// source's), and its image's own size, read once when the Picture tab opens a dialog or a crop. Queued with the
// commands, prepared as a picture op is.

// The archive a source image is streamed from (its header only); undefined for a package held in memory.
function archiveOf(deck: CallContext["session"]["deck"]): ZipArchive | undefined {
	const odp = odpParts(deck)

	if (odp !== undefined) return odp.odf.archive

	try {
		return pptxParts(deck)?.opc.zip
	} catch (error) {
		if (error instanceof OpcError) return undefined

		throw error
	}
}

// The image's own size: an inserted image's, one a save wrote (its header's), a source one's from its entry's header
// (streamed until the header is in, noted for the deck as an ODP crop notes it).
async function imageSize(context: CallContext, fill: PictureFill | undefined): Promise<PictureSize | undefined> {
	const deck = context.session.deck

	if (fill?.inserted !== undefined) {
		const held = insertedImage(deck, fill.inserted)

		return held === undefined ? insertedImageWritten(deck, fill.inserted)?.pixels : { width: held.width, height: held.height }
	}

	if (fill?.part === undefined) return undefined

	const known = sourcePictureSize(deck, fill.part)

	if (known !== undefined) return known

	const parts = viewParts(deck)
	const key = partKey(fill.part)
	const entry = parts?.opc.entry(key)

	// One an undo put back after a save let it go: what is held of it.
	const held = entry === undefined ? releasedMediaBytes(deck, fill.part)?.bytes : undefined

	if (parts === undefined || (entry?.uncompressedSize ?? held?.length ?? Infinity) > MAX_SIZED_PICTURE_BYTES) return undefined

	const archive = archiveOf(deck)
	const size =
		entry === undefined
			? pictureSize(held ?? new Uint8Array(0))
			: archive === undefined
				? pictureSize(await parts.opc.read(key, context.slicing))
				: await entryPictureSize(archive, entry, parts.contentTypes.typeOf(key))

	if (size === undefined || !(size.width > 0) || !(size.height > 0)) return undefined

	noteSourcePictureSize(deck, fill.part, size)

	return size
}

export function pictureFormat(context: CallContext, target: ShapeRef): Promise<PictureFormat> {
	const deck = context.session.deck

	return withClipReading(context, { family: "picture", kind: "adjust", target, adjust: undefined }, async reading => {
		const node = deck.nodes.get(target.slide)
		const shape = node === undefined ? undefined : findShape(node.shapes, target.id)?.shape

		if (node === undefined || shape === undefined) throw new PresentationError("notFound", `shape ${String(target.id)}`)
		if (shape.kind !== "pic" || shape.media !== undefined)
			throw new PresentationError("unsupported", `shape ${String(target.id)} is not a picture`)

		const fill = pictureFillOf(shape) ?? reading.pictureFill?.(node, shape)

		if (isRefused(fill)) throw new PresentationError(fill.reason, fill.detail ?? "pictureFormat")

		const size = await imageSize(context, fill)

		return {
			...(fill?.crop === undefined ? {} : { crop: fill.crop }),
			...(fill?.adjust === undefined ? {} : { adjust: fill.adjust }),
			...(size === undefined ? {} : { size: { width: size.width, height: size.height } })
		}
	})
}

export const pictureCapability = { pictureFormat }
