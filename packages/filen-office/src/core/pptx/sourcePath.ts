import type { SourceRef } from "../presentation/model"
import { decodeUtf8, NodeKind, type XmlDocument } from "../xml/index"

// An element of one document found again in another written from it (a save's rewrite, a slide's copy): by the path
// from the root, each step an element's name and its position among same-named siblings, and for a shape its cNvPr id
// too, and for a time node its cTn id (the position then counts only siblings with that id, which a source may
// repeat: shapes that share one are told apart by what they hold, counterparts).

export interface PathStep {
	readonly name: string
	readonly id: string | undefined
	readonly ordinal: number
	// Of a shape: the document the path was taken in, and its element there.
	readonly shape?: { readonly document: XmlDocument; readonly node: number }
}

const ELEMENT = NodeKind.Element

// The identity of an element among its siblings: a shape-like element's cNvPr id (a p:nv*Pr child holding a
// p:cNvPr), a time node's p:cTn id (its own p:cTn child, or its behaviour's p:cBhvr/p:cMediaNode one; unique on a
// slide, ECMA-376 §19.5.33), an mc:AlternateContent's first shape's (its branches repeat it), or undefined.
function shapeId(document: XmlDocument, node: number): string | undefined {
	if (document.localName(node) === "AlternateContent") return wrappedId(document, node)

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

const WRAPPED = "mc:"

// WRAPPED and the id of the first shape in an mc:AlternateContent's branches; undefined for one around anything else
// (a timing, a transition, an equation in a paragraph).
function wrappedId(document: XmlDocument, wrapper: number): string | undefined {
	for (let branch = document.firstChildElement(wrapper); branch >= 0; branch = document.nextSiblingElement(branch)) {
		for (let child = document.firstChildElement(branch); child >= 0; child = document.nextSiblingElement(child)) {
			const id = shapeId(document, child)

			if (id !== undefined && !isTimeId(id)) return `${WRAPPED}${id}`
		}
	}

	return undefined
}

function isTimeId(id: string): boolean {
	return id.startsWith("cTn:")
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

		steps.push({ name, id, ordinal, ...(id === undefined || isTimeId(id) ? {} : { shape: { document, node: at } }) })
	}

	return steps.reverse()
}

export function resolvePath(document: XmlDocument, path: readonly PathStep[] | undefined): number | undefined {
	if (path === undefined || path.length === 0) return undefined

	let node = document.documentElement()
	const [root, ...rest] = path

	if (root === undefined || node < 0 || document.name(node) !== root.name) return undefined

	for (let k = path.length - 1; k > 0; k--) {
		const { id, name, shape } = path[k] as PathStep
		const twin = shape === undefined ? undefined : counterparts(shape.document, document, `${name} ${String(id)}`)?.get(shape.node)

		// What it held may be there without it (a group ungrouped).
		if (twin === NO_TWIN) return movedShape(document, path, k + 1)
		if (twin !== undefined) return below(document, twin, path.slice(k + 1)) ?? movedShape(document, path, k + 1)
	}

	for (const step of rest) {
		node = childAt(document, node, step)

		if (node < 0) return movedShape(document, path)
	}

	return node
}

// The element `steps` lead to from `node`.
export function below(document: XmlDocument, node: number, steps: readonly PathStep[]): number | undefined {
	for (const step of steps) {
		node = childAt(document, node, step)

		if (node < 0) return undefined
	}

	return node
}

function childAt(document: XmlDocument, node: number, step: PathStep): number {
	let place = 0

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
		if (document.name(child) !== step.name) continue
		if (step.id !== undefined && shapeId(document, child) !== step.id) continue
		if (place++ === step.ordinal) return child
	}

	return -1
}

// A shape moved into or out of a group (grouped, ungrouped) has another path in the document written since: it is
// found by its cNvPr id, unique on a slide (ECMA-376 §19.3.1.12), and the rest of the path is taken from it. An id the
// document lacks or two elements share (an mc:AlternateContent's branches) is passed over for the next one outwards (the
// wrapper's, which moved whole: not where a shape outside it repeats the id), down to the step `first`.
function movedShape(document: XmlDocument, path: readonly PathStep[], first = 0): number | undefined {
	const index = shapesById(document)
	let shared: readonly number[] = []

	for (let anchor = path.length - 1; anchor >= first; anchor--) {
		const step = path[anchor]

		if (step?.id === undefined || isTimeId(step.id)) continue

		const found = index.get(`${step.name} ${step.id}`)

		if (found === undefined) continue

		if (found.length > 1) {
			shared = found
			continue
		}

		const node = found[0] as number

		if (step.id.startsWith(WRAPPED) && !shared.every(at => within(document, at, node))) return undefined

		return below(document, node, path.slice(anchor + 1))
	}

	return undefined
}

// The shapes `key` names in one document and in one written from it, by their elements, where either has several (a source
// may repeat an id): those that hold the most of the same markup go together, of equal ones those next in order. One left
// over has none (NO_TWIN). A shape in an mc:AlternateContent goes with its wrapper.
const twins = new WeakMap<XmlDocument, WeakMap<XmlDocument, Map<string, ReadonlyMap<number, number>>>>()

const NO_TWIN = -1

// More of them to compare than this are taken in their order.
const MAX_COMPARED = 200

function counterparts(from: XmlDocument, to: XmlDocument, key: string): ReadonlyMap<number, number> | undefined {
	const own = shapesById(from).get(key) ?? []
	const written = shapesById(to).get(key) ?? []

	if (own.length < 2 && written.length < 2) return undefined

	const byTarget = twins.get(from) ?? new WeakMap<XmlDocument, Map<string, ReadonlyMap<number, number>>>()
	const known = byTarget.get(to) ?? new Map<string, ReadonlyMap<number, number>>()
	let pairs = known.get(key)

	if (pairs === undefined) {
		pairs = paired(from, unwrapped(from, own), to, unwrapped(to, written))
		known.set(key, pairs)
		byTarget.set(to, known)
		twins.set(from, byTarget)
	}

	return pairs
}

function unwrapped(document: XmlDocument, shapes: readonly number[]): number[] {
	return shapes.filter(shape => {
		for (let up = document.parent(shape); up > 0; up = document.parent(up))
			if (document.localName(up) === "AlternateContent") return false

		return true
	})
}

function paired(from: XmlDocument, own: readonly number[], to: XmlDocument, written: readonly number[]): ReadonlyMap<number, number> {
	const pairs = new Map<number, number>()

	if (own.length < 2 && written.length < 2) return pairs

	const byMarkup = (document: XmlDocument, nodes: readonly number[]): Map<string, number[]> => {
		const groups = new Map<string, number[]>()

		for (const node of nodes) {
			const markup = decodeUtf8(document.raw(node))
			const same = groups.get(markup)

			if (same === undefined) groups.set(markup, [node])
			else same.push(node)
		}

		return groups
	}
	const unchanged = byMarkup(to, written)
	const taken = new Set<number>()

	// As many with the same markup in both: written as they were.
	for (const [markup, nodes] of byMarkup(from, own)) {
		const same = unchanged.get(markup) ?? []

		if (same.length !== nodes.length) continue

		nodes.forEach((node, k) => {
			pairs.set(node, same[k] as number)
			taken.add(same[k] as number)
		})
	}

	const rest = own.filter(node => !pairs.has(node))
	const free = written.filter(node => !taken.has(node))
	const compared = Math.max(rest.length, free.length) <= MAX_COMPARED
	const pieces = free.map(node => (compared ? piecesOf(to, node) : new Set<string>()))
	const matches = rest.flatMap((node, k) => {
		const mine = compared ? piecesOf(from, node) : new Set<string>()

		return free.flatMap((other, j) => {
			if (!compared && j !== k) return []

			let score = 0

			for (const piece of mine) if (pieces[j]?.has(piece) === true) score += piece.length

			return [{ node, other, score, apart: Math.abs(k - j) }]
		})
	})

	for (const { node, other } of matches.sort((a, b) => b.score - a.score || a.apart - b.apart)) {
		if (pairs.has(node) || taken.has(other)) continue

		pairs.set(node, other)
		taken.add(other)
	}

	for (const node of own) if (!pairs.has(node)) pairs.set(node, NO_TWIN)

	return pairs
}

// The markup of the elements two levels into a shape (of a wrapper, its first shape): its name, geometry, each paint and
// each paragraph.
function piecesOf(document: XmlDocument, shape: number): Set<string> {
	const pieces = new Set<string>()
	const top = document.localName(shape) === "AlternateContent" ? document.firstChildElement(document.firstChildElement(shape)) : shape

	if (top < 0) return pieces

	for (let part = document.firstChildElement(top); part >= 0; part = document.nextSiblingElement(part))
		for (let piece = document.firstChildElement(part); piece >= 0; piece = document.nextSiblingElement(piece))
			pieces.add(decodeUtf8(document.raw(piece)))

	return pieces
}

function within(document: XmlDocument, node: number, owner: number): boolean {
	let at = node

	while (at > owner) at = document.parent(at)

	return at === owner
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

		if (id === undefined || isTimeId(id)) continue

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

// Whether two refs name elements of one parsed document.
export function sameMarkup(a: SourceRef, b: SourceRef): boolean {
	const fragment = (src: SourceRef): number | undefined => (src.format === "odp" ? src.fragment : undefined)

	return a.format === b.format && a.part === b.part && a.epoch === b.epoch && fragment(a) === fragment(b)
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
