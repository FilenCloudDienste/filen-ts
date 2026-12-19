import { customGeometry } from "../../../core/convert/presentation/pptxServices"
import { drawingReader } from "../../../core/drawingml/reader"
import { G, partReader } from "../../../core/pptx/read/xml"
import { findShape } from "../../../core/presentation/edit/changes"
import { resolveShape } from "../../../core/presentation/inherit"
import { PresentationError, type Geometry, type ShapeRef } from "../../../core/presentation/model"
import type { CallContext } from "../engine"
import { withClipReading } from "./edit"
import { pptxParts } from "./open/pptx"

// The geometry capability: a shape's outline as it resolves (its own, else its placeholder chain's, else a plain
// shape's rectangle), read from its source when no edit typed it. Queued with the commands, the slide prepared as a
// props edit of the shape prepares it; what Edit Points starts from.

const RECT: Geometry = { kind: "preset", preset: "rect", guides: [] }

export function shapeGeometry(context: CallContext, target: ShapeRef): Promise<Geometry | null> {
	const deck = context.session.deck

	return withClipReading(context, { family: "shape", kind: "setProps", target, props: { geometry: undefined } }, () => {
		const node = deck.nodes.get(target.slide)
		const shape = node === undefined ? undefined : findShape(node.shapes, target.id)?.shape

		if (node === undefined || shape === undefined) throw new PresentationError("notFound", `shape ${String(target.id)}`)

		const parts = pptxParts(deck)
		const resolved = resolveShape(
			deck,
			target.slide,
			shape,
			parts === undefined ? undefined : { document: part => parts.document(part) }
		)
		const source = resolved.geometry

		if (source === undefined) return shape.kind === "sp" ? RECT : null
		if (source.kind === "props") return source.value
		if (source.src.format !== "pptx") return null

		const document = parts?.document(source.src.part)

		if (document === undefined) return null

		const reader = partReader(document)
		const element = source.src.node
		const kind = reader.local(element)

		if (kind === "custGeom") {
			const box = resolved.xfrm

			return box === undefined ? null : customGeometry(drawingReader(reader.document, reader.namespaces), element, box)
		}

		if (kind !== "prstGeom") return null

		// a:avLst (ECMA-376 Part 1 §20.1.9.5): the preset's adjust values the shape overrides.
		const guides = reader
			.children(reader.child(element, G.A, "avLst"), G.A, "gd")
			.map(gd => ({ name: reader.attr(gd, "name") ?? "", formula: reader.attr(gd, "fmla") ?? "" }))
			.filter(guide => guide.name !== "" && guide.formula !== "")

		return { kind: "preset", preset: reader.attr(element, "prst") ?? "rect", guides }
	})
}

export const geometryCapability = { shapeGeometry }
