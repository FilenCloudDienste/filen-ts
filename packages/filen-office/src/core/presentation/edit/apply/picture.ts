import { imageWithinBudget } from "../../../opc/mediaPolicy"
import { DEFAULT_PRESENTATION_BUDGETS } from "../../budget"
import {
	refused,
	type Deck,
	type EdgeFractions,
	type FillProps,
	type Refused,
	type ShapeNode,
	type ShapeRef,
	type SlideNode
} from "../../model"
import type { ApplyContext, ApplyFamily, ApplyResult, Inverse, Touch } from "../apply"
import { cloneModel, findShape, type ShapeAt } from "../changes"
import type { InsertedImage, OpOf, PictureAdjust, PictureOp } from "../ops"
import { applyShape, imageInverse, replaceInverse, restoringProps } from "./shape"
import { isRefused } from "../../refusal"

// The picture ops on the model, in place. A picture's image, crop and adjustments are its typed picture fill
// (`props.fill`, model.ts): the fill is read from the source at the first edit (PictureReading) and written whole by
// the picture emitters from then on. An image an op inserts lives in the deck's image registry until a save gives it
// a part: the fill names it by its registry id (`inserted`), the render serves it as "inserted:<id>", the emitters add
// its part. Every op but insert is undone by putting the prior fill back (fillInverse), an ODP picture's new image by putting
// its frame back (imageInverse).

// A picture fill with its adjustments (a:blip's a:lum, a:grayscl, a:biLevel, a:duotone, a:alphaModFix, §20.1.8;
// ODF draw:luminance, draw:contrast, draw:color-mode, draw:opacity). Present: they replace the source's; absent: a
// pptx source's stay, an ODP picture has none (its reader types what the style holds).
export type PictureFill = Extract<FillProps, { kind: "picture" }> & { readonly adjust?: PictureAdjust }

// What the engine adds to ApplyContext for pictures: the fill a picture's source holds (p:blipFill, draw:image).
export interface PictureReading extends ApplyContext {
	pictureFill(slide: SlideNode, shape: ShapeNode): PictureFill | Refused | undefined
}

// The image types a picture may hold (the docx preparePicture pipeline re-encodes anything else).
const IMAGE_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/gif", "image/svg+xml"])

// Inserted images by deck, by registry id. A redo applies the op as applied, whose fill names its id again. Ids are
// never reused (a freed id stays an alias), so `next` only grows.
interface ImageRegistry {
	readonly images: Map<number, InsertedImage>
	// The id each held image has, by its own object: ops arrive by structured clone, so one object is one image, and a
	// redo of an op whose applied form names no id (Change Picture, a poster) registers it again under that id.
	readonly ids: WeakMap<InsertedImage, number>
	// Images a committed save wrote: their bytes are the package's now (see commitInsertedImages).
	readonly written: Map<number, WrittenImage>
	// The images freed into an alias, by their own object (an op redone after the save names it again).
	readonly writtenFrom: WeakMap<InsertedImage, number>
	// Aliases whose part a later save left out, by registry id: a restore that brings that part back (a pptx cut's held
	// parts) makes the alias good again.
	readonly dropped: Map<number, WrittenImage>
	next: number
}

const registries = new WeakMap<Deck, ImageRegistry>()

function registryOf(deck: Deck): ImageRegistry {
	let registry = registries.get(deck)

	if (registry === undefined) {
		registry = { images: new Map(), ids: new WeakMap(), written: new Map(), writtenFrom: new WeakMap(), dropped: new Map(), next: 1 }
		registries.set(deck, registry)
	}

	return registry
}

export function insertedImage(deck: Deck, id: number): InsertedImage | undefined {
	return registries.get(deck)?.images.get(id)
}

// An image into the deck's registry: the id it has already (a redo: still held, or written by a save since, its
// alias), `id` when the op as applied names it held, else a new id.
export function registerInsertedImage(deck: Deck, image: InsertedImage, id: number | undefined): number {
	const registry = registryOf(deck)
	const written = registry.writtenFrom.get(image)

	if (written !== undefined && registry.written.has(written)) return written

	const held = registry.ids.get(image)

	if (held !== undefined && registry.images.get(held) === image) return held
	if (id !== undefined && id > 0 && registry.images.get(id) === image) return id

	const next = registry.next++

	registry.images.set(next, image)
	registry.ids.set(image, next)

	return next
}

// Lets go of every held image whose id `reachable` does not hold (nothing in the deck or the history names it any
// more). Never between a save's emit and its commit: the commit finds what the save wrote among the held images.
export function pruneInsertedImages(deck: Deck, reachable: ReadonlySet<number>): void {
	const registry = registries.get(deck)

	if (registry === undefined) return

	for (const [id, image] of registry.images) {
		if (reachable.has(id)) continue

		registry.images.delete(id)
		registry.ids.delete(image)
	}
}

// An image a cut's slides took along, back under the id the registry let go of: ids are never reused, so no other
// image ever had it, and every fill and held markup naming it ("inserted:<id>") names it again. An id held or written
// is left as it is.
export function reinstateInsertedImage(deck: Deck, id: number, image: InsertedImage): void {
	const registry = registryOf(deck)

	if (!Number.isInteger(id) || id <= 0 || id >= registry.next || registry.images.has(id) || registry.written.has(id)) return

	registry.images.set(id, image)
	registry.ids.set(image, id)
	registry.dropped.delete(id)
}

// The deepest a lost image is looked for (a slide's nodes nest far less).
const MAX_LOST_DEPTH = 64

// Whether `value` (shapes, a slide's nodes) names by a picture fill anywhere in it (a shape's, a child's, a line's, a
// cell's, the background's) an inserted image the registry let go of and no save wrote, but for those `carried` (an
// op brings them back itself): a copy kept outside the deck and the history (the page's clipboard) after the steps
// naming it were let go of. No save could write a slide that names it. A deck that never held an inserted image names
// none.
export function namesLostImage(deck: Deck, value: unknown, carried?: ReadonlySet<number>): boolean {
	const registry = registries.get(deck)

	if (registry === undefined) return false

	const lost = (item: unknown, depth: number): boolean => {
		if (typeof item !== "object" || item === null || depth > MAX_LOST_DEPTH || ArrayBuffer.isView(item)) return false

		if (Array.isArray(item)) return item.some(each => lost(each, depth + 1))

		const record = item as Record<string, unknown>
		const fill = item as { readonly kind?: unknown; readonly inserted?: unknown }
		const id = fill.inserted

		if (
			fill.kind === "picture" &&
			typeof id === "number" &&
			!registry.images.has(id) &&
			!registry.written.has(id) &&
			carried?.has(id) !== true
		)
			return true

		for (const name in record) if (Object.hasOwn(record, name) && lost(record[name], depth + 1)) return true

		return false
	}

	return lost(value, 0)
}

// Whether the deck holds any inserted image a save has not written (what a prune could let go of).
export function holdsInsertedImages(deck: Deck): boolean {
	return (registries.get(deck)?.images.size ?? 0) > 0
}

// Whether the deck holds any inserted image, held or written by a save (what a clip may name).
export function namesInsertedImages(deck: Deck): boolean {
	const registry = registries.get(deck)

	return registry !== undefined && (registry.images.size > 0 || registry.written.size > 0)
}

// An inserted image a committed save wrote, once its registry entry was freed: the part it lives in from then on
// (pptx "/ppt/media/image3.png", ODP "Pictures/…"), and the facts the emitters took from its bytes. A fill (in the
// model or an undo step) that still names "inserted:<id>" is that part.
export interface WrittenImage {
	readonly part: string
	readonly contentType: string
	readonly width: number
	readonly height: number
	// Its pixel size as the file's header says (an ODP crop is in its units), undefined when unread.
	readonly pixels: { readonly width: number; readonly height: number } | undefined
}

export function insertedImageWritten(deck: Deck, id: number): WrittenImage | undefined {
	return registries.get(deck)?.written.get(id)
}

// The aliases whose part is among `parts` (zip names a committed save left out), by registry id.
export function writtenImagesIn(deck: Deck, parts: readonly string[]): number[] {
	const registry = registries.get(deck)

	if (registry === undefined || registry.written.size === 0 || parts.length === 0) return []

	const gone = new Set(parts.map(partName))

	return [...registry.written].filter(([, written]) => gone.has(partName(written.part))).map(([id]) => id)
}

// What names an alias at the commit of the save that left its part out (an edit made while that save was in flight
// can name it again): the registry ids the deck or the history names, the part names a held restore brings back by
// name (a pptx cut's media), and the bytes an op carries by registry id (a paste's, a cut's restore).
export interface StillNamed {
	readonly named: ReadonlySet<number>
	readonly back: readonly string[]
	readonly carried: ReadonlyMap<number, InsertedImage>
}

// A committed save left out the parts of the aliases `ids` (writtenImagesIn): those nothing names go (a fill naming
// one later is refused up front, unless an op carries its bytes back). One named again meanwhile stays: as it is where
// a held restore brings its part back, else held again from the bytes an op carries (the next save writes it anew),
// else as it is.
export function dropWrittenImages(deck: Deck, ids: readonly number[], still: StillNamed): void {
	const registry = registries.get(deck)

	if (registry === undefined || ids.length === 0) return

	const back = new Set(still.back.map(partName))

	for (const id of ids) {
		const written = registry.written.get(id)

		if (written === undefined) continue

		if (!still.named.has(id)) {
			registry.written.delete(id)
			registry.dropped.set(id, written)

			continue
		}

		const image = still.carried.get(id)

		if (back.has(partName(written.part)) || image === undefined || registry.images.has(id)) continue

		registry.written.delete(id)
		registry.images.set(id, image)
		registry.ids.set(image, id)
	}
}

// The ids of dropped aliases whose part is among `parts` (a restore's held parts, which bring it back by name).
export function writtenImagesBack(deck: Deck, parts: readonly { readonly name: string }[]): number[] {
	const dropped = registries.get(deck)?.dropped

	if (dropped === undefined || dropped.size === 0 || parts.length === 0) return []

	const back = new Set(parts.map(part => partName(part.name)))

	return [...dropped].filter(([, written]) => back.has(partName(written.part))).map(([id]) => id)
}

// A dropped alias good again: the restore that names it brought its part back.
export function reviveWrittenImage(deck: Deck, id: number): void {
	const registry = registries.get(deck)
	const written = registry?.dropped.get(id)

	if (registry === undefined || written === undefined || registry.images.has(id)) return

	registry.dropped.delete(id)
	registry.written.set(id, written)
}

function partName(name: string): string {
	return (name.startsWith("/") ? name.slice(1) : name).toLowerCase()
}

// The part a committed save wrote an inserted image to, by the image itself (what a redo of its op names).
export function insertedImageWrittenFor(deck: Deck, image: InsertedImage): WrittenImage | undefined {
	const registry = registries.get(deck)
	const id = registry?.writtenFrom.get(image)

	return id === undefined ? undefined : registry?.written.get(id)
}

// The inserted images a save wrote: registry id → the name of the entry it added with the registry's own bytes.
export function insertedImagesAdded(deck: Deck, added: ReadonlyMap<object, string>): Map<number, string> {
	const out = new Map<number, string>()

	for (const [id, image] of registries.get(deck)?.images ?? []) {
		const name = added.get(image.bytes)

		if (name !== undefined) out.set(id, name)
	}

	return out
}

// After a save committed: each image it wrote (registry id → model part name) is freed and becomes an alias.
export function commitInsertedImages(
	deck: Deck,
	written: ReadonlyMap<number, string>,
	pixels: (bytes: Uint8Array) => { readonly width: number; readonly height: number } | undefined
): void {
	const registry = registries.get(deck)

	if (registry === undefined) return

	for (const [id, part] of written) {
		const image = registry.images.get(id)

		if (image === undefined) continue

		registry.images.delete(id)
		registry.ids.delete(image)
		registry.writtenFrom.set(image, id)
		registry.written.set(id, {
			part,
			contentType: image.contentType,
			width: image.width,
			height: image.height,
			pixels: pixels(image.bytes)
		})
	}
}

// The size of a source picture's image, read from its header by the engine before an op that needs it applies (an
// ODP crop is in lengths of the image's own size, fo:clip §20.180): by deck, by the fill's part. The units are the
// header's (pictureSize: points at the image's own resolution).
export interface PictureSize {
	readonly width: number
	readonly height: number
}

const sourceSizes = new WeakMap<Deck, Map<string, PictureSize>>()

export function sourcePictureSize(deck: Deck, part: string): PictureSize | undefined {
	return sourceSizes.get(deck)?.get(part)
}

export function noteSourcePictureSize(deck: Deck, part: string, size: PictureSize): void {
	let sizes = sourceSizes.get(deck)

	if (sizes === undefined) {
		sizes = new Map()
		sourceSizes.set(deck, sizes)
	}

	sizes.set(part, size)
}

// Whether an ODP crop of this fill can be written: the image's own size is known (an inserted image's bytes, a
// written one's header, a source one's as the engine read it).
function odpCropSized(deck: Deck, fill: PictureFill): boolean {
	if (fill.inserted !== undefined)
		return insertedImage(deck, fill.inserted) !== undefined || insertedImageWritten(deck, fill.inserted)?.pixels !== undefined

	return fill.part !== undefined && sourcePictureSize(deck, fill.part) !== undefined
}

export function checkImage(image: InsertedImage): Refused | undefined {
	if (!IMAGE_TYPES.has(image.contentType)) return refused("unsupported", `an image of type ${image.contentType}`)
	if (image.bytes.length === 0 || !(image.width > 0) || !(image.height > 0)) return refused("malformed", "an empty image")
	if (image.width * image.height > DEFAULT_PRESENTATION_BUDGETS.decodedPixels || !imageWithinBudget(image.bytes))
		return refused("tooLarge", `${String(image.width)} × ${String(image.height)} pixels`)

	return undefined
}

export function pictureFillOf(shape: ShapeNode): PictureFill | undefined {
	const fill = shape.props?.fill

	return fill !== undefined && fill !== "none" && fill.kind === "picture" ? fill : undefined
}

interface Found extends ShapeAt {
	readonly node: SlideNode
}

function picture(deck: Deck, target: { readonly slide: SlideNode["ref"]; readonly id: number }): Found | Refused {
	const node = deck.nodes.get(target.slide)

	if (node === undefined) return refused("notFound", `slide ${String(target.slide)} is not parsed`)

	const at = findShape(node.shapes, target.id)

	if (at === undefined) return refused("notFound", `shape ${String(target.id)}`)

	const shape = at.shape

	if (shape.kind !== "pic" || shape.media !== undefined) return refused("unsupported", `shape ${String(target.id)} is not a picture`)
	if (shape.lock !== undefined) return refused("locked", shape.lock)

	return { node, ...at }
}

// The fill an edit starts from: the picture's typed fill, else its source's.
function baseFill(found: Found, context: ApplyContext): PictureFill | Refused {
	const typed = pictureFillOf(found.shape)

	if (typed !== undefined) return typed

	const read = "pictureFill" in context ? (context as PictureReading).pictureFill(found.node, found.shape) : undefined

	if (read === undefined) return refused("notImplemented", "reading a source picture here")

	return read
}

function validEdges(edges: EdgeFractions): boolean {
	return (
		[edges.l, edges.t, edges.r, edges.b].every(value => Number.isFinite(value) && Math.abs(value) <= 10_000_000) &&
		edges.l + edges.r < 100_000 &&
		edges.t + edges.b < 100_000
	)
}

function validAdjust(adjust: PictureAdjust): boolean {
	const ranged = (value: number | undefined): boolean =>
		value === undefined || (Number.isFinite(value) && value >= -100_000 && value <= 100_000)

	return ranged(adjust.brightness) && ranged(adjust.contrast) && ranged(adjust.biLevel) && ranged(adjust.alpha)
}

// The inverse of giving a picture (or a medium's poster) another fill, made before it. A pptx picture read from the file
// goes back by its source bytes: a save writes the new fill into the markup its source is, and a typed fill says
// nothing of an adjustment that markup got since. ODP reads every picture's fill as its type, which its writer sets
// against the style and image the frame has.
export function fillInverse(target: ShapeRef, at: ShapeAt, context: ApplyContext): Inverse | Refused {
	if (at.shape.src?.format === "pptx") return replaceInverse(target.slide, at, context)

	const prior = pictureFillOf(at.shape)

	return { ops: [restoringProps(target, { fill: prior === undefined ? undefined : cloneModel(prior) })], bytes: 0 }
}

function setFill(
	found: Found,
	op: Exclude<PictureOp, { kind: "insert" }>,
	fill: PictureFill,
	context: ApplyContext,
	inverse = fillInverse(op.target, found, context)
): ApplyResult<typeof op> {
	if (isRefused(inverse)) return inverse

	found.shape.props = { ...found.shape.props, fill }
	found.node.revision++

	return { kind: "applied", inverse, op }
}

function insert(deck: Deck, op: OpOf<"picture"> & { kind: "insert" }, context: ApplyContext): ApplyResult<typeof op> {
	const checked = checkImage(op.image)

	if (checked !== undefined) return checked
	if (op.shape.kind !== "pic" || op.shape.xfrm === undefined) return refused("malformed", "a picture needs a pic shape with a box")

	const prior = pictureFillOf(op.shape)
	const id = registerInsertedImage(deck, op.image, prior?.inserted)
	const { part: _part, inserted: _inserted, ...rest } = prior ?? { kind: "picture" as const }
	// Stretched to the box unless the op tiles it (a:stretch with an empty a:fillRect, as written).
	const placed = rest.tile === undefined && rest.stretch === undefined ? { ...rest, stretch: { l: 0, t: 0, r: 0, b: 0 } } : rest
	const shape: ShapeNode = { ...op.shape, props: { ...op.shape.props, fill: { ...placed, kind: "picture", inserted: id } } }
	const result = applyShape.apply(
		deck,
		{ family: "shape", kind: "insert", slide: op.slide, shape, ...(op.index === undefined ? {} : { index: op.index }) },
		context
	)

	if (result.kind === "refused") return result

	const applied = result.op.family === "shape" && result.op.kind === "insert" ? result.op.shape : shape

	return { kind: "applied", inverse: result.inverse, op: { ...op, shape: { ...shape, id: applied.id } } }
}

function applyOne(deck: Deck, op: PictureOp, context: ApplyContext): ApplyResult<PictureOp> {
	if (op.kind === "insert") return insert(deck, op, context)

	const found = picture(deck, op.target)

	if (isRefused(found)) return found

	switch (op.kind) {
		case "replace": {
			const checked = checkImage(op.image)

			if (checked !== undefined) return checked

			const base = baseFill(found, context)

			if (isRefused(base)) return base

			// Change Picture keeps the box and the adjustments and resets the crop (as PowerPoint does).
			const { part: _part, inserted, crop: _crop, ...rest } = base
			const back = imageInverse(deck.format, found.node, found.shape, context)

			if (isRefused(back)) return back

			const id = registerInsertedImage(deck, op.image, inserted)

			return setFill(found, op, { ...rest, inserted: id }, context, back)
		}
		case "crop": {
			if (op.crop !== undefined && !validEdges(op.crop)) return refused("malformed", "a crop past the picture")

			const base = baseFill(found, context)

			if (isRefused(base)) return base

			if (op.crop !== undefined && deck.format === "odp" && !odpCropSized(deck, base))
				return refused("unsupported", "cropping a picture whose image size is not known")

			const { crop: _crop, ...rest } = base

			return setFill(found, op, op.crop === undefined ? rest : { ...rest, crop: { ...op.crop } }, context)
		}
		case "adjust": {
			if (op.adjust !== undefined && !validAdjust(op.adjust)) return refused("malformed", "an adjustment out of range")

			const base = baseFill(found, context)

			if (isRefused(base)) return base

			// Reset (undefined) writes no adjustments at all, not the source's.
			return setFill(found, op, { ...base, adjust: op.adjust === undefined ? {} : cloneModel(op.adjust) }, context)
		}
	}
}

export const applyPicture: ApplyFamily<PictureOp> = {
	apply: (deck, op, context) => applyOne(deck, op, context),
	touches: (op): readonly Touch[] =>
		op.kind === "insert"
			? [{ kind: "shape", slide: op.slide, shape: op.shape.id, dirt: { kind: "node" } }]
			: [{ kind: "shape", slide: op.target.slide, shape: op.target.id, dirt: { kind: "node" } }]
}
