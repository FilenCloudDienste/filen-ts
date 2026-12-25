import type { SourceRef } from "../presentation/model"
import { NodeKind, type XmlDocument } from "../xml/index"

// An element of one document found again in another written from it (a save's rewrite, a slide's copy): by the path
// from the root, each step an element's name and its position among same-named siblings, and for a shape its cNvPr id
// too, and for a time node its cTn id (the position then counts only siblings with that id, which a source may
// repeat).

export interface PathStep {
	readonly name: string
	readonly id: string | undefined
	readonly ordinal: number
}

const ELEMENT = NodeKind.Element

// The identity of an element among its siblings: a shape-like element's cNvPr id (a p:nv*Pr child holding a
// p:cNvPr), a time node's p:cTn id (its own p:cTn child, or its behaviour's p:cBhvr/p:cMediaNode one; unique on a
// slide, ECMA-376 §19.5.33), or undefined.
function shapeId(document: XmlDocument, node: number): string | undefined {
	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
		const local = document.localName(child)

		if (local === "cTn") return timeId(document, child)

		if (local === "cBhvr" || local === "cMediaNode") {
			for (let inner = document.firstChildElement(child); inner >= 0; inner = document.nextSiblingElement(inner)) {
				if (document.localName(inner) === "cTn") return timeId(document, inner)
			}
		}

		if (!local.startsWith("nv") || !local.endsWith("Pr")) continue

		for (let inner = document.firstChildElement(child); inner >= 0; inner = document.nextSiblingElement(inner)) {
			if (document.localName(inner) === "cNvPr") return document.attribute(inner, "id")
		}
	}

	return undefined
}

function timeId(document: XmlDocument, cTn: number): string | undefined {
	const id = document.attribute(cTn, "id")

	return id === undefined ? undefined : `cTn:${id}`
}

export function structuralPath(document: XmlDocument, node: number): readonly PathStep[] | undefined {
	if (node < 0 || node >= document.count || document.kind(node) !== ELEMENT) return undefined

	const steps: PathStep[] = []

	for (let at = node; at > 0 && document.kind(at) === ELEMENT; at = document.parent(at)) {
		const name = document.name(at)
		const id = shapeId(document, at)
		let ordinal = 0

		for (
			let sibling = document.firstChildElement(document.parent(at));
			sibling >= 0 && sibling !== at;
			sibling = document.nextSiblingElement(sibling)
		) {
			if (document.name(sibling) === name && (id === undefined || shapeId(document, sibling) === id)) ordinal++
		}

		steps.push({ name, id, ordinal })
	}

	return steps.reverse()
}

export function resolvePath(document: XmlDocument, path: readonly PathStep[] | undefined): number | undefined {
	if (path === undefined || path.length === 0) return undefined

	let node = document.documentElement()
	const [root, ...rest] = path

	if (root === undefined || node < 0 || document.name(node) !== root.name) return undefined

	for (const step of rest) {
		node = childAt(document, node, step)

		if (node < 0) return movedShape(document, path)
	}

	return node
}

function childAt(document: XmlDocument, node: number, step: PathStep): number {
	let ordinal = 0

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
		if (document.name(child) !== step.name) continue
		if (step.id !== undefined && shapeId(document, child) !== step.id) continue
		if (ordinal++ === step.ordinal) return child
	}

	return -1
}

// A shape moved into or out of a group (grouped, ungrouped) has another path in the document written since: it is
// found by its cNvPr id, unique on a slide (ECMA-376 §19.3.1.12), and the rest of the path is taken from it. Where the
// branches of one mc:AlternateContent share the id, a shape that was in a branch is the one in the same branch; any
// other shared id finds nothing.
function movedShape(document: XmlDocument, path: readonly PathStep[]): number | undefined {
	let anchor = path.length - 1

	while (anchor >= 0 && (path[anchor]?.id === undefined || path[anchor]?.id?.startsWith("cTn:") === true)) anchor--

	const step = path[anchor]

	if (step === undefined) return undefined

	const found = shapesById(document).get(`${step.name} ${step.id ?? ""}`) ?? []
	let node = found.length === 1 ? (found[0] as number) : sameBranch(document, path.slice(0, anchor + 1), found)

	for (let k = anchor + 1; k < path.length && node >= 0; k++) node = childAt(document, node, path[k] as PathStep)

	return node < 0 ? undefined : node
}

// Of `found`, shapes sharing an id, the one in the branch of an mc:AlternateContent `path` (the shape's) ends in, when
// they are all the branches of one; else -1.
function sameBranch(document: XmlDocument, path: readonly PathStep[], found: readonly number[]): number {
	const alternate = (name: string): boolean => name === "AlternateContent" || name.endsWith(":AlternateContent")
	const at = path.findLastIndex(step => alternate(step.name))
	const units = new Set(
		found.map(node => {
			let up = document.parent(node)

			while (up > 0 && !alternate(document.name(up))) up = document.parent(up)

			return up
		})
	)
	const [unit = -1] = units

	if (at < 0 || units.size !== 1 || unit <= 0) return -1

	let node = unit

	for (let k = at + 1; k < path.length && node >= 0; k++) node = childAt(document, node, path[k] as PathStep)

	return node
}

// The shape elements of a document by name and cNvPr id, built once per document.
const shapeIndexes = new WeakMap<XmlDocument, Map<string, number[]>>()

function shapesById(document: XmlDocument): Map<string, number[]> {
	let index = shapeIndexes.get(document)

	if (index !== undefined) return index

	index = new Map()

	for (let node = 0; node < document.count; node++) {
		if (document.kind(node) !== ELEMENT) continue

		const id = shapeId(document, node)

		if (id === undefined || id.startsWith("cTn:")) continue

		const key = `${document.name(node)} ${id}`

		const held = index.get(key)

		if (held === undefined) index.set(key, [node])
		else held.push(node)
	}

	shapeIndexes.set(document, index)

	return index
}

// The only element `local` of a slide whose cNvPr id is `id`, or -1.
export function shapeWithId(document: XmlDocument, local: string, id: number): number {
	const found = [...shapesById(document)].flatMap(([key, nodes]) =>
		key === `${local} ${String(id)}` || key.endsWith(`:${local} ${String(id)}`) ? nodes : []
	)

	return found.length === 1 ? (found[0] as number) : -1
}

export function isSourceRef(value: unknown): value is SourceRef {
	if (typeof value !== "object" || value === null) return false

	const ref = value as Partial<Record<keyof SourceRef, unknown>>

	return (ref.format === "pptx" || ref.format === "odp") && typeof ref.part === "string" && typeof ref.node === "number"
}

// Whether two refs index the same document (their nodes compare).
export function sameDocument(a: SourceRef, b: SourceRef): boolean {
	return a.part === b.part && a.epoch === b.epoch && (a.format !== "odp" || b.format !== "odp" || a.fragment === b.fragment)
}

// Rewrites every `src` under `root` in place (plain model objects, arrays and maps; typed arrays are skipped).
export function visitSources(root: unknown, remap: (src: SourceRef) => SourceRef): void {
	const seen = new Set<object>()
	const visit = (value: unknown): void => {
		if (typeof value !== "object" || value === null || ArrayBuffer.isView(value) || seen.has(value)) return

		seen.add(value)

		if (Array.isArray(value)) {
			for (const item of value) visit(item)

			return
		}

		if (value instanceof Map) {
			for (const item of value.values()) visit(item)

			return
		}

		if (value instanceof Set) return

		const record = value as Record<string, unknown>

		for (const key of Object.keys(record)) {
			const field = record[key]

			if (key === "src" && isSourceRef(field)) record[key] = remap(field)
			else visit(field)
		}
	}

	visit(root)
}
