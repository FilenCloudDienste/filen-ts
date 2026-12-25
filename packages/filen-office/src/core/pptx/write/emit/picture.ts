import { PICTURE_EXTENSIONS } from "../../../drawingml/picture"
import { insertedImage, insertedImageWritten, pictureFillOf, type PictureFill } from "../../../presentation/edit/apply/picture"
import { adjustXml } from "../../../presentation/render/markup"
import { refused, type ColorModel, type EdgeFractions, type Refused, type ShapeNode } from "../../../presentation/model"
import type { PictureAdjust } from "../../../presentation/edit/ops"
import { isRefused } from "../../../presentation/refusal"
import type { Relationships } from "../../../opc/index"
import type { DeckTally } from "../../../presentation/budget"
import type { XmlDocument } from "../../../xml/index"
import { readBlipFill, readColor, svgBlip } from "../../read/drawing"
import { G, partReader, type PartReader } from "../../read/xml"
import type { EmitPiece, EmitResult, PptxEmitFamily } from "../types"
import {
	IMAGE_RELATIONSHIP,
	Pieces,
	attr,
	childElements,
	endTag,
	newCNvPr,
	readerOf,
	shapeElement,
	sourceNode,
	spPrXml,
	startTag,
	styleXml,
	unmodeledAttributes,
	type EmitContext
} from "./shape"

// The picture family's PresentationML: p:pic (ECMA-376 Part 1 §19.3.1.37). A picture with no typed fill is the shape
// family's (its p:blipFill kept as source). A typed fill (an edit: crop, adjustments, another image) writes
// p:blipFill from the model: a:blip naming the image's part (an inserted image added as a new part here), its
// adjustments, a:srcRect and a:stretch or a:tile; what the model does not hold of the source a:blip (its other
// effects, its extension list) stays, but for the extensions about its image (asvg:svgBlip, a14:imgProps) once the
// fill shows another one. A picture an op made is written whole.

const ROTATION: ReadonlySet<string> = new Set(["rotWithShape"])
const ADJUST_LOCALS: ReadonlySet<string> = new Set(["lum", "grayscl", "biLevel", "duotone", "alphaModFix"])

function edges(name: string, value: EdgeFractions | undefined): string {
	return value === undefined ? "" : `<a:${name}${attr("l", value.l)}${attr("t", value.t)}${attr("r", value.r)}${attr("b", value.b)}/>`
}

// The image's relationship id: an existing part related from the owner, an inserted image added as a part (one part
// per image in a save, however many shapes and backgrounds use it; a save that wrote it makes it that part).
export function imageId(context: EmitContext, fill: Pick<PictureFill, "part" | "inserted">): string | Refused {
	if (fill.part !== undefined) return context.parts.relate(fill.part, IMAGE_RELATIONSHIP)
	if (fill.inserted === undefined) return refused("malformed", "A picture fill naming no image")

	const image = insertedImage(context.deck, fill.inserted)

	if (image !== undefined) return context.parts.addPart("image", image.bytes, image.contentType, { shared: image.bytes }).rId

	// One a committed save wrote: the part it became, related again.
	const written = insertedImageWritten(context.deck, fill.inserted)

	if (written === undefined) return refused("stale", `The inserted image ${String(fill.inserted)} is not held`)

	return context.parts.relate(written.part, IMAGE_RELATIONSHIP)
}

// Whether the fill shows another image than the source a:blip (its r:embed, else its svgBlip's, as readBlipFill reads
// it).
function otherImage(context: EmitContext, r: PartReader, blip: number, fill: PictureFill): boolean {
	if (fill.inserted !== undefined) return true

	const id = r.rel(blip, "embed") ?? r.rel(svgBlip(r, blip), "embed")

	if (id === undefined || fill.part === undefined) return false

	const relationships = context.relationships
	const name = relationships?.byId(id)?.partName
	const part = relationships === undefined ? context.parts.target(id) : name === undefined ? undefined : `/${name}`

	return part !== undefined && part !== fill.part
}

// The extension list of a blip whose image is another one now, without the extensions about the image it had.
function keptExtensions(context: EmitContext, r: PartReader, list: number, out: Pieces): void {
	const kept = childElements(r.document, list).filter(ext => !PICTURE_EXTENSIONS.has(r.attr(ext, "uri") ?? ""))

	if (kept.length === 0) return

	out.append([startTag(context, list)])

	for (const ext of kept) out.hole(ext)

	out.text(endTag(context, list))
}

// p:blipFill of a typed fill; `source` the source p:blipFill (its a:blip's other children and attributes kept).
export function blipFillXml(context: EmitContext, fill: PictureFill, source: number): readonly EmitPiece[] | Refused {
	const r = readerOf(context)
	const blip = r === undefined || source < 0 ? -1 : r.child(source, G.A, "blip")
	const id = imageId(context, fill)

	if (typeof id !== "string") return id

	// A model without rotWithShape keeps the source's.
	const out = new Pieces().text(
		`<p:blipFill${unmodeledAttributes(context, source, fill.rotWithShape === undefined ? new Set() : ROTATION)}${attr("rotWithShape", fill.rotWithShape)}>`
	)
	const adjust = fill.adjust === undefined ? undefined : adjustXml(fill.adjust)

	out.text(
		`<a:blip r:embed="${id}"${unmodeledAttributes(context, blip, new Set(["r:embed", "r:link"])).replace(/ r:(?:embed|link)="[^"]*"/gu, "")}>`
	)

	const replaced = r !== undefined && blip >= 0 && otherImage(context, r, blip, fill)

	for (let child = blip < 0 || r === undefined ? -1 : r.first(blip); child >= 0 && r !== undefined; child = r.next(child)) {
		const adjusting = r.group(child) === G.A && ADJUST_LOCALS.has(r.local(child))

		// The model's adjustments go before the source's other effects and its extension list.
		if (adjust !== undefined && adjusting) continue
		if (r.local(child) === "extLst") {
			if (adjust !== undefined) out.text(adjust)
			if (replaced) keptExtensions(context, r, child, out)
			else out.hole(child)
		} else out.hole(child)
	}

	if (adjust !== undefined && (blip < 0 || r?.child(blip, G.A, "extLst") === -1)) out.text(adjust)

	out.text("</a:blip>").text(edges("srcRect", fill.crop))

	if (fill.tile !== undefined) {
		const tile = fill.tile

		out.text(
			`<a:tile${attr("tx", tile.tx)}${attr("ty", tile.ty)}${attr("sx", tile.sx)}${attr("sy", tile.sy)}${attr("flip", tile.flip)}${attr("algn", tile.algn)}/>`
		)
	} else {
		const stretch = fill.stretch
		const whole = stretch === undefined || (stretch.l === 0 && stretch.t === 0 && stretch.r === 0 && stretch.b === 0)

		out.text(`<a:stretch>${whole ? "<a:fillRect/>" : edges("fillRect", stretch)}</a:stretch>`)
	}

	return out.text("</p:blipFill>").out
}

// The p:spPr (and p:style) of a new p:pic: its box, outline, line and effects as a new p:sp's, without its picture fill
// (p:blipFill's). It is written as no placeholder, so its outline is a rectangle unless it has one.
export function newPictureProps(context: EmitContext, shape: ShapeNode): readonly EmitPiece[] | Refused {
	const { ph: _ph, ...bare } = shape
	const { fill: _fill, ...props } = shape.props ?? {}
	const spPr = spPrXml(context, { ...bare, props }, "p:spPr", -1, undefined)

	if (!(spPr instanceof Pieces)) return spPr

	return (shape.style === undefined ? spPr : spPr.text(styleXml(shape.style))).out
}

function newPicture(context: EmitContext, shape: ShapeNode, fill: PictureFill): EmitResult {
	if (shape.xfrm === undefined) return refused("unsupported", "A new picture without a box")

	const blipFill = blipFillXml(context, fill, -1)

	if (!Array.isArray(blipFill)) return blipFill as Refused

	const spPr = newPictureProps(context, shape)

	if (isRefused(spPr)) return spPr

	const cNvPr = newCNvPr(context, shape)

	if (isRefused(cNvPr)) return cNvPr

	return new Pieces()
		.text("<p:pic><p:nvPicPr>")
		.append(cNvPr)
		.text('<p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>')
		.append(blipFill as readonly EmitPiece[])
		.append(spPr)
		.text("</p:pic>")
		.markup()
}

function sourceBlipFill(r: PartReader | undefined, source: number): number {
	return r === undefined || source < 0 ? -1 : r.child(source, G.P, "blipFill")
}

export function pictureElement(context: EmitContext, shape: ShapeNode): EmitResult {
	const fill = pictureFillOf(shape)

	if (fill === undefined) return shapeElement(context, shape)

	const r = readerOf(context)
	const source = sourceNode(context, shape.src)

	if (source < 0 || r === undefined) return newPicture(context, shape, fill)

	const blipFill = sourceBlipFill(r, source)
	// The shape family writes the rest (non-visual properties, spPr without the picture fill, which is p:blipFill's).
	const { fill: _fill, ...props } = shape.props ?? {}
	const { props: _props, ...bare } = shape
	const rest = shapeElement(context, Object.keys(props).length === 0 ? bare : { ...bare, props })

	if (rest.kind !== "markup") return rest

	const markup = blipFillXml(context, fill, blipFill)

	if (!Array.isArray(markup)) return markup as Refused

	const out = new Pieces()
	let replaced = false

	for (const piece of rest.pieces) {
		if (blipFill >= 0 && typeof piece === "object" && !(piece instanceof Uint8Array) && piece.hole === blipFill) {
			out.append(markup as readonly EmitPiece[])
			replaced = true
		} else {
			out.append([piece])
		}
	}

	// CT_Picture requires p:blipFill; a source without one cannot take the edit.
	if (!replaced) return refused("malformed", "A picture without p:blipFill")

	return out.markup()
}

// A source picture's own fill (its p:blipFill read as the model's picture fill), for the first edit of it; undefined
// when it has none. `relationships` are those of the part the picture's slide is.
export function sourcePictureFill(
	document: XmlDocument,
	shape: ShapeNode,
	relationships: Relationships,
	tally: DeckTally
): PictureFill | undefined {
	const src = shape.src

	if (src?.format !== "pptx") return undefined

	const r = partReader(document)
	const node = r.child(src.node, G.P, "blipFill")
	const fill =
		node < 0
			? undefined
			: readBlipFill({ reader: r, part: src.part, epoch: src.epoch, relationships, tally, action: () => undefined }, node)

	if (fill?.kind !== "picture") return undefined

	const adjust = blipAdjust(r, r.child(node, G.A, "blip"))

	return adjust === undefined ? fill : { ...fill, adjust }
}

// The adjustments a source a:blip holds (ADJUST_LOCALS, the inverse of render/markup.ts adjustXml); undefined for none.
// A typed fill writes them from the model in their place, so what is read here is what an edit keeps.
function blipAdjust(r: PartReader, blip: number): PictureAdjust | undefined {
	const adjust: { -readonly [K in keyof PictureAdjust]: PictureAdjust[K] } = {}

	for (let child = blip < 0 ? -1 : r.first(blip); child >= 0; child = r.next(child)) {
		if (r.group(child) !== G.A) continue

		switch (r.local(child)) {
			case "alphaModFix":
				adjust.alpha = 100_000 - Math.max(0, Math.min(100_000, r.percent(child, "amt") ?? 100_000))
				break
			case "biLevel":
				adjust.biLevel = r.percent(child, "thresh") ?? 0
				break
			case "duotone": {
				const colors: ColorModel[] = []

				for (let color = r.first(child); color >= 0; color = r.next(color)) {
					const read = readColor(r, color)

					if (read !== undefined) colors.push(read)
				}

				const [first, second] = colors

				if (first !== undefined && second !== undefined) adjust.duotone = [first, second]

				break
			}
			case "grayscl":
				adjust.grayscale = true
				break
			case "lum": {
				const bright = r.percent(child, "bright")
				const contrast = r.percent(child, "contrast")

				if (bright !== undefined) adjust.brightness = bright
				if (contrast !== undefined) adjust.contrast = contrast

				break
			}
			default:
				break
		}
	}

	return Object.keys(adjust).length === 0 ? undefined : adjust
}

export const emitPptxPicture: PptxEmitFamily = {
	emit: (request, context) => {
		const shape = request.shape

		if (shape === undefined) return refused("failed", "A picture emit without a shape")

		return pictureElement(context, shape)
	}
}
