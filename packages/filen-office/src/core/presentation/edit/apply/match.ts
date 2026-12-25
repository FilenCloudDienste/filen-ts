import type { ShapeNode } from "../../model"

// The shape a re-read of held markup gives for each shape of a typed copy, among siblings: by order when both lists
// are the same shapes in the same order (kind and name at every place); else by id (a pptx shape's own; an ODP shape's only
// with the same name, its reader numbering shapes by place), as when an edit changed the order, else by a name and kind only one shape has. ODP readers number
// shapes by their place in the page, so after a save took a shape out the same ids name other shapes; most of its shapes
// have no name, and one never stands for a placeholder of another kind. A shape found no way has no match.
export function matchShapes(typed: readonly ShapeNode[], read: readonly ShapeNode[]): (ShapeNode | undefined)[] {
	const inOrder =
		typed.length === read.length &&
		typed.every((shape, k) => {
			const other = read[k]

			return other !== undefined && shape.kind === other.kind && shape.name === other.name && samePlaceholder(shape, other)
		})

	if (inOrder) return [...read]

	const byId = new Map<number, ShapeNode>()
	const byName = new Map<string, ShapeNode[]>()
	const used = new Set<ShapeNode>()

	for (const shape of read) {
		byId.set(shape.sourceId ?? shape.id, shape)

		const key = `${shape.kind}\u0000${shape.name}`
		const list = byName.get(key)

		if (list === undefined) byName.set(key, [shape])
		else list.push(shape)
	}

	const same = (a: ShapeNode, b: ShapeNode): boolean => a.kind === b.kind && a.name === b.name && samePlaceholder(a, b)

	return typed.map(shape => {
		const byIdMatch = byId.get(shape.sourceId ?? shape.id)

		// A pptx id is the shape's own (cNvPr id); an ODP reader's is its place, so its name must agree too.
		const trusted =
			byIdMatch !== undefined && (byIdMatch.src?.format === "pptx" ? byIdMatch.kind === shape.kind : same(byIdMatch, shape))

		if (byIdMatch !== undefined && trusted && !used.has(byIdMatch)) {
			used.add(byIdMatch)

			return byIdMatch
		}

		const named = byName.get(`${shape.kind}\u0000${shape.name}`)

		const only = named?.length === 1 ? named[0] : undefined

		if (only !== undefined && shape.name !== "" && !used.has(only) && samePlaceholder(shape, only)) {
			used.add(only)

			return only
		}

		return undefined
	})
}

// The same among the shapes of two versions of one ODP page: one whose element (`markup`) both have is that element, then
// one whose element has the same id; one an edit of the page changed (a new slide size scales every shape), the element
// that shows the same, in order where several do and none of those came or went; any other is taken by its name, or by
// order where nothing came or went; never by its place, which any edit moves.
export function matchElements(
	typed: readonly ShapeNode[],
	read: readonly ShapeNode[],
	markup: (shape: ShapeNode) => string | undefined
): (ShapeNode | undefined)[] {
	const out: (ShapeNode | undefined)[] = typed.map(() => undefined)
	const ownId = (shape: ShapeNode): string | undefined => OWN_ID.exec(markup(shape) ?? "")?.[1]
	const passes: readonly (readonly [keyOf: (shape: ShapeNode) => string | undefined, counted: boolean])[] = [
		[markup, false],
		[ownId, false],
		// Shapes without a name or text all show the same: with one of them gone, another would take its element.
		[shown, true]
	]

	for (const [keyOf, counted] of passes) {
		const taken = new Set(out)
		const byKey = new Map<string, ShapeNode[]>()
		const wanted = new Map<string, number>()

		if (out.every(match => match !== undefined)) break

		for (const shape of read) {
			const key = taken.has(shape) ? undefined : keyOf(shape)
			const list = key === undefined ? undefined : byKey.get(key)

			if (list !== undefined) list.push(shape)
			else if (key !== undefined) byKey.set(key, [shape])
		}

		const keys = typed.map((shape, k) => (out[k] === undefined ? keyOf(shape) : undefined))

		if (counted) {
			for (const key of keys) if (key !== undefined) wanted.set(key, (wanted.get(key) ?? 0) + 1)
			for (const [key, list] of byKey) if (list.length !== wanted.get(key)) byKey.delete(key)
		}

		keys.forEach((key, k) => {
			if (key !== undefined) out[k] = byKey.get(key)?.shift()
		})
	}

	const taken = new Set(out)
	const rest = typed.filter((_, k) => out[k] === undefined)
	const matches = matchShapes(
		rest,
		read.filter(shape => !taken.has(shape))
	)

	rest.forEach((shape, k) => {
		if (shape.name !== "" || typed.length === read.length) out[typed.indexOf(shape)] = matches[k]
	})

	return out
}

// The id a shape's element has of its own.
const OWN_ID = /^<[^>]*?\s(?:xml|draw):id="([^"]*)"/u

// What a shape shows whatever its size, place and look: its kind, its name and its content, its members' too.
function shown(shape: ShapeNode): string {
	const { frame, props } = shape
	const words = (body: ShapeNode["text"]): unknown =>
		body?.paragraphs.map(paragraph => paragraph.runs.map(run => (run.kind === "r" ? run.text : run.kind)))
	const fill = props?.fill

	return JSON.stringify([
		shape.kind,
		shape.name,
		shape.ph?.type,
		shape.ph?.idx,
		fill !== undefined && fill !== "none" && fill.kind === "picture" ? fill.part : undefined,
		words(shape.text),
		frame?.kind,
		frame?.kind === "table" ? frame.table.rows.map(row => row.cells.map(cell => words(cell.text))) : undefined,
		frame !== undefined && "part" in frame ? frame.part : undefined,
		shape.children?.map(shown)
	])
}

function samePlaceholder(shape: ShapeNode, read: ShapeNode): boolean {
	return read.src?.format === "pptx" || (shape.ph?.type === read.ph?.type && shape.ph?.idx === read.ph?.idx)
}
