import type { EmitPiece } from "../../../pptx/write/types"
import {
	insertedImage,
	insertedImageWritten,
	noteSourcePictureSize,
	pictureFillOf,
	sourcePictureSize,
	type PictureFill,
	type PictureSize
} from "../../../presentation/edit/apply/picture"
import type { DeckOp, InsertedImage, PictureAdjust } from "../../../presentation/edit/ops"
import { isIssuedName } from "../../../presentation/issuedNames"
import { refused, type Deck, type EdgeFractions, type FillProps, type Refused, type ShapeNode } from "../../../presentation/model"
import { findShape } from "../../../presentation/edit/changes"
import { crc32, type Slicing } from "../../../opc/index"
import { decodeUtf8, escapeAttribute } from "../../../xml/index"
import { MAX_SIZED_PICTURE_BYTES, pictureSize } from "../../../opc/pictureSize"
import type { OdpPackageView } from "../../read/document"
import { pictureAdjust, pictureOf } from "../../read/shapes"
import type { Fragment } from "../../read/context"
import type { OdpEmitContext, OdpEmitFamily, OdpStylesApi } from "../emit"
import { OdpStyles, declared, hexColor, percent, pt, setProperty, styleChanges, type StyleChanges } from "../styles"
import { IDENTITY, OdpShapeWriter, boxMarkup, canonicalBox, familyFragment, newElementCommon, pictureMirror, placed } from "./shape"
import { isRefused } from "../../../presentation/refusal"
import { sameBytes } from "../../../docx/write/bytes"

// The picture family's ODF markup: a draw:frame holding draw:image (ODF 1.3 Part 3 §10.3.4). The frame's box, name,
// title and click action are the shape family's (a source frame is patched there); the picture's fill is written
// here: draw:image naming its Pictures/ entry (an inserted image added to the package as one), and in the frame's
// graphic style its crop as fo:clip (§20.180: top, right, bottom, left of the picture's own size, which an inserted
// image knows) and its adjustments as draw:luminance, draw:contrast, draw:color-mode and draw:image-opacity
// (§20.123, §20.120, §20.121, §20.125). A new frame's border and shadow are the shape family's.

const EXTENSIONS: Readonly<Record<string, string>> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/gif": "gif",
	"image/svg+xml": "svg",
	// What a page of another deck brings (its own pictures' types).
	"image/bmp": "bmp",
	"image/webp": "webp",
	"image/tiff": "tif",
	"image/x-wmf": "wmf",
	"image/wmf": "wmf",
	"image/x-emf": "emf",
	"image/emf": "emf"
}

// Entries an image of this save already became, by registry id and by content (one entry per distinct image however
// many frames or backgrounds show it, whatever ids the ops gave it).
interface SavedImages {
	readonly ids: Map<number, string>
	readonly byCrc: Map<number, { readonly path: string; readonly bytes: Uint8Array }[]>
}

const entries = new WeakMap<OdpStylesApi, SavedImages>()

// The package path of an inserted image: named by its content and registry id, past every name the package has or a
// package of the session had (an earlier session's insert of the same image has its name), added once per save.
function insertedEntry(styles: OdpStylesApi, deck: Deck, id: number, image: InsertedImage): string {
	let held = entries.get(styles)

	if (held === undefined) {
		held = { ids: new Map(), byCrc: new Map() }
		entries.set(styles, held)
	}

	const known = held.ids.get(id)

	if (known !== undefined) return known

	const crc = crc32(image.bytes)
	const sameCrc = held.byCrc.get(crc) ?? []
	const same = sameCrc.find(entry => sameBytes(entry.bytes, image.bytes))?.path

	if (same !== undefined) {
		held.ids.set(id, same)

		return same
	}

	const stem = `Pictures/inserted-${crc.toString(16).padStart(8, "0")}-${String(id)}`
	const extension = EXTENSIONS[image.contentType] ?? "bin"
	let path = `${stem}.${extension}`

	for (let k = 2; styles.hasEntry?.(path) === true || isIssuedName(deck, path); k++) path = `${stem}-${String(k)}.${extension}`

	styles.addEntry(path, image.bytes, image.contentType)
	held.ids.set(id, path)
	held.byCrc.set(crc, [...sameCrc, { path, bytes: image.bytes }])

	return path
}

// The package entry (no leading slash) a picture fill shows: an inserted image added once per distinct content, one a
// save wrote the entry it became, a source image its own entry.
export function pictureFillEntry(context: OdpEmitContext, fill: Extract<FillProps, { kind: "picture" }>): string | Refused {
	const image = imageOf(context, fill)

	return isRefused(image) ? image : image.path
}

// The entry a fill's image is and the image's own size (for its crop): an inserted image still held is added, one a
// save wrote is the entry it became, a source image is its own entry.
function imageOf(
	context: OdpEmitContext,
	fill: PictureFill
): { readonly path: string; readonly inserted: boolean; readonly size: PictureSize | undefined } | Refused {
	if (fill.inserted !== undefined) {
		const image = insertedImage(context.deck, fill.inserted)

		if (image !== undefined)
			return {
				path: insertedEntry(context.styles, context.deck, fill.inserted, image),
				inserted: true,
				size: pictureSize(image.bytes)
			}

		const written = insertedImageWritten(context.deck, fill.inserted)

		if (written === undefined) return refused("stale", `The inserted image ${String(fill.inserted)} is not held`)

		return { path: entryPath(written.part), inserted: true, size: written.pixels }
	}

	if (fill.part === undefined) return refused("malformed", "A picture fill naming no image")

	return { path: entryPath(fill.part), inserted: false, size: sourcePictureSize(context.deck, fill.part) }
}

function entryPath(part: string): string {
	return part.startsWith("/") ? part.slice(1) : part
}

// Before a crop of a source picture applies or is taken off, or another image takes the place of a cropped one: its
// image's own size from the entry's header, which the crop's fo:clip is written in (the engine awaits this; apply refuses
// the crop when the size stays unknown; an undo of the other two writes the crop again).
export async function prepareOdpPictureOp(deck: Deck, op: DeckOp, opc: OdpPackageView, slicing?: Slicing): Promise<void> {
	// A crop with its box (Fill, an aspect ratio, a crop handle) comes as one step.
	if (op.family === "batch") {
		for (const each of op.ops) await prepareOdpPictureOp(deck, each, opc, slicing)

		return
	}

	if (op.family !== "picture" || (op.kind !== "replace" && op.kind !== "crop")) return

	const node = deck.nodes.get(op.target.slide)
	const shape = node === undefined ? undefined : findShape(node.shapes, op.target.id)?.shape
	const fill = shape === undefined ? undefined : pictureFillOf(shape)

	if ((op.kind === "replace" || op.crop === undefined) && fill?.crop === undefined) return
	if (fill?.part === undefined || fill.inserted !== undefined || sourcePictureSize(deck, fill.part) !== undefined) return

	const name = entryPath(fill.part)

	// An image an undo brought back is read from what the session holds: no entry until a save writes it again.
	if (!opc.has(name) || (opc.entry(name)?.uncompressedSize ?? 0) > MAX_SIZED_PICTURE_BYTES) return

	const size = pictureSize(await opc.read(name, slicing))

	if (size !== undefined && size.width > 0 && size.height > 0) noteSourcePictureSize(deck, fill.part, size)
}

// A picture's adjustments in its frame's graphic style; those ODF has are written also when one it has not is refused.
export function pictureAdjustChanges(changes: StyleChanges, adjust: PictureAdjust): Refused | undefined {
	setProperty(changes, "graphic", "draw:luminance", percent((adjust.brightness ?? 0) / 1000))
	setProperty(changes, "graphic", "draw:contrast", percent((adjust.contrast ?? 0) / 1000))
	setProperty(
		changes,
		"graphic",
		"draw:color-mode",
		adjust.grayscale === true ? "greyscale" : adjust.biLevel !== undefined ? "mono" : "standard"
	)
	setProperty(changes, "graphic", "draw:image-opacity", percent(100 - Math.max(0, Math.min(100_000, adjust.alpha ?? 0)) / 1000))

	if (adjust.duotone !== undefined) {
		for (const color of adjust.duotone) {
			const hex = hexColor(color)

			if (isRefused(hex)) return hex
		}

		return refused("unsupported", "a duotone picture in ODF")
	}

	return undefined
}

// A picture's crop as fo:clip, in lengths of its own size.
export function pictureCropChanges(changes: StyleChanges, crop: EdgeFractions, size: PictureSize): void {
	const length = (fraction: number, whole: number): string => pt((fraction / 100_000) * whole)

	setProperty(
		changes,
		"graphic",
		"fo:clip",
		`rect(${length(crop.t, size.height)}, ${length(crop.r, size.width)}, ${length(crop.b, size.height)}, ${length(crop.l, size.width)})`
	)
}

// The frame's graphic style changes the fill needs: its crop in lengths of the image's own size, and the adjustments.
// `kept`: the frame shows its source's own image, whose fo:clip stays where the image's size is not known (its crop
// was never edited: apply refuses that). `held`: the graphic properties the frame's style has.
function fillChanges(
	fill: PictureFill,
	size: PictureSize | undefined,
	kept: boolean,
	held: ReadonlyMap<string, string> | undefined,
	changes: StyleChanges = styleChanges()
): StyleChanges | Refused {
	const crop = fill.crop

	if (crop === undefined) {
		if (size !== undefined || !kept) setProperty(changes, "graphic", "fo:clip", null)
	} else if (size !== undefined) {
		pictureCropChanges(changes, crop, size)
	} else if (!kept) {
		return refused("unsupported", "cropping a picture whose size is not known")
	}

	// A fill without adjustments sets back those the style has (an undo across the save that wrote them).
	const adjust = fill.adjust ?? (held === undefined || pictureAdjust(held) === undefined ? undefined : {})

	if (adjust !== undefined) {
		const failed = pictureAdjustChanges(changes, adjust)

		if (failed !== undefined) return failed
	}

	return changes
}

function imageElement(path: string): string {
	return `<draw:image xlink:href="${escapeAttribute(path)}" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"><text:p/></draw:image>`
}

function newPicture(
	context: OdpEmitContext,
	styles: OdpStyles,
	writer: OdpShapeWriter,
	shape: ShapeNode,
	fill: PictureFill
): string | Refused {
	const xfrm = shape.xfrm

	if (xfrm === undefined) return refused("unsupported", "A new picture without a box")
	const image = imageOf(context, fill)

	if (isRefused(image)) return image

	// Its border and shadow as a new shape's, and no border unless it has one.
	const { ln, effects } = shape.props ?? {}
	const drawn = writer.propsChanges({
		...shape,
		props: { ...(ln === undefined ? {} : { ln }), ...(effects === undefined ? {} : { effects }) }
	})

	if (isRefused(drawn)) return drawn

	const changes = fillChanges(fill, image.size, false, undefined, drawn)

	if (isRefused(changes)) return changes

	if (ln === undefined) setProperty(changes, "graphic", "draw:stroke", "none")
	setProperty(changes, "graphic", "draw:fill", "none")

	const held = canonicalBox(shape, placed(xfrm, context.mapping ?? IDENTITY))
	const mirror = pictureMirror(held)

	if (mirror !== undefined) setProperty(changes, "graphic", "style:mirror", mirror)

	const style = styles.derived("graphic", undefined, changes)
	const common = newElementCommon(shape, styles)

	if (isRefused(common.listeners)) return common.listeners

	return `<draw:frame${common.attributes} draw:style-name="${escapeAttribute(style)}"${boxMarkup(held)}>${imageElement(image.path)}${common.listeners}${common.alt}</draw:frame>`
}

// The source frame's draw:image elements (LibreOffice writes an SVG with a PNG of it beside it).
function sourceImages(fragment: Fragment, node: number): number[] {
	const document = fragment.document
	const images: number[] = []

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
		if (fragment.name(child) === "draw:image") images.push(child)

	return images
}

// The graphic properties of the source frame's own style: the one the shape writer derives the edited one from.
function ownGraphic(styles: OdpStyles, fragment: Fragment, node: number): ReadonlyMap<string, string> | undefined {
	const attributes = fragment.attributes(node)
	const presentation = attributes.get("presentation:style-name")
	const name = presentation ?? attributes.get("draw:style-name")
	const style = name === undefined ? undefined : styles.style(presentation === undefined ? "graphic" : "presentation", name)

	return style?.properties.get("graphic")?.attributes
}

export const emitOdpPicture: OdpEmitFamily = {
	emit(request, context) {
		const shape = request.shape

		if (shape === undefined) return refused("failed", "a picture emit without a shape")
		if (!(context.styles instanceof OdpStyles)) return refused("failed", "the save's styles")

		const styles = context.styles
		const fill = pictureFillOf(shape)
		const fragment = familyFragment(styles, context, shape)
		const writer = new OdpShapeWriter(context, fragment, request.slide, () => undefined)
		const node = writer.sourceNode(shape)

		if (fill === undefined) return refused("unsupported", "a picture emit for a shape without a picture fill")

		if (node === undefined || fragment === undefined) {
			const markup = newPicture(context, styles, writer, shape, fill)

			return isRefused(markup) ? markup : { kind: "markup", pieces: [markup] }
		}

		const images = sourceImages(fragment, node)
		const image = imageOf(context, fill)

		if (isRefused(image)) return image
		if (images.length === 0) return refused("malformed", "a picture frame without its draw:image")

		const shown = pictureOf(fragment, images)
		const kept = shown === `/${image.path}`
		const own = ownGraphic(styles, fragment, node)
		const changes = fillChanges(fill, image.size, kept && !image.inserted, own)

		if (isRefused(changes)) return changes

		// The crop and adjustments go into the style the shape writer derives for the frame (with its mirror).
		const pieces = writer.element(
			shape,
			context.mapping ?? IDENTITY,
			{
				xfrm: true,
				alt: true,
				name: true,
				hidden: true,
				actions: context.aspects?.actions === true,
				ln: context.aspects?.ln === true,
				effects: context.aspects?.effects === true,
				...(context.aspects?.pristine === undefined ? {} : { pristine: context.aspects.pristine })
			},
			true,
			changes
		)

		if (isRefused(pieces)) return pieces

		const out: EmitPiece[] = []

		// Spans of the source frame are written as their text: the shape writer nests this markup in the frame it
		// patches, which takes markup only (a picture frame's children are small).
		for (const piece of pieces) {
			if (!kept && typeof piece === "object" && !(piece instanceof Uint8Array) && images.includes(piece.hole)) {
				// Another image: its own draw:image in place of every one the frame offers (LibreOffice writes an SVG with a
				// PNG beside it, and shows the one it ranks best).
				if (piece.hole === images[0]) out.push(declared(imageElement(image.path), fragment.namespaces.inScope(piece.hole)))
			} else if (typeof piece === "object" && !(piece instanceof Uint8Array)) {
				out.push(decodeUtf8(fragment.document.raw(piece.hole)))
			} else if (piece instanceof Uint8Array) {
				out.push(decodeUtf8(piece))
			} else {
				out.push(piece)
			}
		}

		return { kind: "markup", pieces: out }
	}
}
