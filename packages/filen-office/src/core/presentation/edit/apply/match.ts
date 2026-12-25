import type { ShapeNode } from "../../model"

// The shape a re-read of held markup gives for each shape of a typed copy, among siblings: by order when both lists
// are the same shapes in the same order (kind and name at every place); else by id (a pptx shape's own; an ODP shape's only
// with the same name, its reader numbering shapes by place), as when an edit changed the order, else by a name and kind only
// one shape has. ODP readers number shapes by their place in the page, so after a save took a shape out the same ids name
// other shapes; its placeholders, which seldom have a name, are told apart by what they are. A shape found no way has no match.
export function matchShapes(typed: readonly ShapeNode[], read: readonly ShapeNode[]): (ShapeNode | undefined)[] {
	// (An ODP element of another placeholder kind is never the shape's: no save writes the one from the other.)
	const samePlaceholder = (a: ShapeNode, b: ShapeNode): boolean => a.src?.format !== "odp" || a.ph?.type === b.ph?.type
	const same = (a: ShapeNode, b: ShapeNode): boolean => a.kind === b.kind && a.name === b.name && samePlaceholder(a, b)
	const inOrder = typed.length === read.length && typed.every((shape, k) => same(read[k] as ShapeNode, shape))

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

	const sameKind = (a: ShapeNode, b: ShapeNode): boolean => a.kind === b.kind && a.frame?.kind === b.frame?.kind

	const matches = typed.map(shape => {
		const byIdMatch = byId.get(shape.sourceId ?? shape.id)

		// A pptx id is the shape's own (cNvPr id), a deleted one's given again (a diagram inserted for a chart); an ODP reader's is its place, so its name must agree too.
		const trusted = byIdMatch !== undefined && (byIdMatch.src?.format === "pptx" ? sameKind(byIdMatch, shape) : same(byIdMatch, shape))

		if (byIdMatch !== undefined && trusted && !used.has(byIdMatch)) {
			used.add(byIdMatch)

			return byIdMatch
		}

		const [only, ...others] = byName.get(`${shape.kind}\u0000${shape.name}`)?.filter(each => samePlaceholder(each, shape)) ?? []
		const told = shape.name !== "" || (only?.src?.format === "odp" && only.ph !== undefined)

		if (only !== undefined && others.length === 0 && told && !used.has(only)) {
			used.add(only)

			return only
		}

		return undefined
	})
	const names = new Set(typed.map(shape => shape.name))

	// An ODP shape renamed since (to a name none had): the one still at its place, under a name no shape has now.
	return matches.map((match, k) => {
		const shape = typed[k] as ShapeNode
		const place = byId.get(shape.sourceId ?? shape.id)

		if (match !== undefined || shape.src?.format !== "odp" || place?.src?.format !== "odp") return match
		if (place.kind !== shape.kind || !samePlaceholder(place, shape) || used.has(place) || names.has(place.name)) return undefined
		if (byName.has(`${shape.kind}\u0000${shape.name}`)) return undefined

		used.add(place)

		return place
	})
}
