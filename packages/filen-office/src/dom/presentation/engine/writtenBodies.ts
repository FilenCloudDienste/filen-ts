import type { Deck, Paragraph, ShapeNode, SlideRef, SourceRef } from "../../../core/presentation/model"
import { isRawPart } from "../../../core/presentation/edit/ops"
import { cellsOf } from "../../../core/presentation/shapes"
import type { DeckSnapshot } from "../../../core/presentation/edit/apply/smartart"
import type { PptxParts, RebasedPart } from "../../../core/pptx/package"
import { G, partReader, type PartReader } from "../../../core/pptx/read/xml"
import { below, structuralPath, visitSources } from "../../../core/pptx/sourcePath"
import { partKey } from "../../../core/opc/index"
import type { XmlDocument } from "../../../core/xml/index"
import { movedNode, type MovedNodes } from "../save"

// The paragraphs and table cells of a PPTX slide a save wrote. A save writes one a:p, a:tr and a:tc for each paragraph,
// row and cell of the model, so each is bound by its place in the body or table as the save's snapshot had it: its path in
// the document it was read from names another one where the save wrote some before it.

type Documents = { readonly from: XmlDocument; readonly to: XmlDocument }
type Content = Pick<ShapeNode, "text" | "frame">

function paragraphsOf(content: Content): Paragraph[] {
	return [...(content.text?.paragraphs ?? []), ...cellsOf(content).flatMap(cell => cell.text.paragraphs)]
}

// Whether a shape a snapshot saw has a paragraph or cell since that was not in it (an undo of its removal), read from the
// markup the shape is.
export function putsBack(seen: DeckSnapshot | undefined, shape: ShapeNode): boolean {
	const was = seen?.contents.get(shape)

	if (was === undefined || (was.text === shape.text && was.frame === shape.frame)) return false

	const known = (items: readonly { readonly src?: SourceRef }[]): Set<number | undefined> => new Set(items.map(({ src }) => src?.node))
	const [paragraphs, cells] = [known(paragraphsOf(was)), known(cellsOf(was))]
	const own = (src: SourceRef | undefined): boolean =>
		src !== undefined && src.part === shape.src?.part && src.epoch === shape.src.epoch && src.node > shape.src.node

	return (
		paragraphsOf(shape).some(({ src }) => own(src) && !paragraphs.has(src?.node)) ||
		cellsOf(shape).some(({ src }) => own(src) && !cells.has(src?.node))
	)
}

// `added`: the parts new in the file, each written from the document its node was read from.
export function bindWrittenBodies(
	deck: Deck,
	seen: DeckSnapshot | undefined,
	parts: PptxParts,
	epoch: number,
	rewritten: ReadonlyMap<string, Documents>,
	added: ReadonlyMap<SlideRef, RebasedPart>,
	resolved: MovedNodes
): void {
	if (seen === undefined) return

	for (const node of deck.nodes.values()) {
		const own = node.src
		const part = added.get(node.ref)
		const from = own === undefined ? undefined : parts.document(own.part)
		const to = part?.document
		const documents = part === undefined ? rewritten.get(partKey(node.part)) : from && to ? { from, to } : undefined

		if (own === undefined || documents === undefined) continue

		const key = partKey(own.part)

		// (A slide on markup the session holds stays there.)
		if (part === undefined && key !== partKey(node.part)) continue

		const isOwn = (src: SourceRef | undefined): src is SourceRef & { readonly format: "pptx" } =>
			src?.format === "pptx" && partKey(src.part) === key && (src.epoch === epoch - 1 || isRawPart(src.part))
		const visit = (shapes: readonly ShapeNode[]): void => {
			for (const shape of shapes) {
				const was = seen.contents.get(shape)
				const at = was === undefined || !isOwn(shape.src) ? undefined : movedNode(resolved, documents, shape.src.node)

				if (was !== undefined && at !== undefined) bind(shape, was, documents, at, isOwn, part?.part, epoch)

				visit(shape.children ?? [])
			}
		}

		visit(node.shapes)
	}
}

function bind(
	shape: ShapeNode,
	was: Content,
	documents: Documents,
	at: number,
	isOwn: (src: SourceRef | undefined) => src is SourceRef & { readonly format: "pptx" },
	part: string | undefined,
	epoch: number
): void {
	const { from, to } = documents
	const r = partReader(to)
	const cells = new Map<number, number[]>()
	const paragraphs = new Map<number, number[]>()
	const note = (places: Map<number, number[]>, items: readonly { readonly src?: SourceRef }[], nodes: readonly number[]): boolean => {
		if (items.length !== nodes.length) return false

		items.forEach(({ src }, k) => {
			if (isOwn(src)) places.set(src.node, [...(places.get(src.node) ?? []), nodes[k] as number])
		})

		return true
	}

	if (was.text !== undefined) note(paragraphs, was.text.paragraphs, r.children(r.child(at, G.P, "txBody"), G.A, "p"))

	if (was.frame?.kind === "table") {
		const { rows } = was.frame.table
		const written = r.children(tableOf(r, at), G.A, "tr")

		if (written.length !== rows.length) return

		rows.forEach((row, k) => {
			const nodes = r.children(written[k] as number, G.A, "tc")

			if (!note(cells, row.cells, nodes)) return

			row.cells.forEach((cell, c) => {
				note(paragraphs, cell.text.paragraphs, r.children(r.child(nodes[c] as number, G.A, "txBody"), G.A, "p"))
			})
		})
	}

	const move = (places: ReadonlyMap<number, number[]>, item: { src?: SourceRef }): void => {
		const src = item.src
		const nodes = isOwn(src) ? places.get(src.node) : undefined
		const node = nodes === undefined || nodes.length < 2 ? nodes?.[0] : nodes.shift()

		if (src === undefined || node === undefined) return

		const depth = structuralPath(from, src.node)?.length ?? 0

		visitSources(item, each => {
			if (!isOwn(each)) return each

			const found = each.node === src.node ? node : below(to, node, structuralPath(from, each.node)?.slice(depth) ?? [])

			return found === undefined ? each : { ...each, part: part ?? each.part, node: found, epoch }
		})
	}

	// (A paragraph once bound names none of the old document, so its cell leaves it.)
	for (const paragraph of paragraphsOf(shape)) move(paragraphs, paragraph)
	for (const cell of cellsOf(shape)) move(cells, cell)
}

function tableOf(r: PartReader, frame: number): number {
	return r.path(frame, G.A, "graphic", "graphicData", "tbl")
}
