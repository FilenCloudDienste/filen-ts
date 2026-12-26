import { relationshipKind } from "../../docx/index"
import { partKey, type Relationship, Relationships } from "../../opc/index"
import type { CarriedPart, CarriedRelationship } from "../../presentation/edit/ops"
import { refused, type Refused } from "../../presentation/model"
import { Namespaces, NodeKind, XmlEditor, parseXml, type XmlDocument } from "../../xml/index"
import { carryRelationship, heldRelationshipIds, heldRelationships, releasedMediaBytes } from "./parts"

// Pasted markup on a slide (the shape op "paste"): the relationships it names in the part it was copied from are given
// to the slide it lands on, each under an id the slide has free, and the markup's relationship attributes (r:embed,
// r:link, r:id… under any prefix bound to the relationships namespace) renamed to match. ECMA-376 Part 2 §9.3: an id is
// unique within its part's relationships, so the copied ids mean nothing on another slide until they are given.

const RELATIONSHIP_NAMESPACES: ReadonlySet<string> = new Set([
	"http://schemas.openxmlformats.org/officeDocument/2006/relationships",
	"http://purl.oclc.org/ooxml/officeDocument/relationships"
])

// Every relationship attribute of the markup's elements: [element, qualified name, id].
function relationshipAttributes(document: XmlDocument): [number, string, string][] {
	const namespaces = new Namespaces(document, { lenient: true })
	const out: [number, string, string][] = []

	for (let node = 0; node < document.count; node++) {
		if (document.kinds[node] !== NodeKind.Element || document.attributeSpans(node).length === 0) continue

		for (const attribute of document.attributes(node)) {
			const colon = attribute.name.indexOf(":")

			if (colon <= 0 || attribute.value === "") continue

			const prefix = attribute.name.slice(0, colon)

			if (prefix !== "xmlns" && RELATIONSHIP_NAMESPACES.has(namespaces.uri(node, prefix) ?? ""))
				out.push([node, attribute.name, attribute.value])
		}
	}

	return out
}

// The relationship ids markup names (one self-contained element, its namespaces declared on it).
export function namedRelationshipIds(raw: Uint8Array): Set<string> {
	return new Set(relationshipAttributes(parseXml(raw)).map(([, , id]) => id))
}

// The markup with its relationship ids renamed by `rename` (ids it does not list kept).
export function renameRelationshipIds(raw: Uint8Array, rename: ReadonlyMap<string, string>): Uint8Array {
	if (rename.size === 0) return raw

	const document = parseXml(raw)
	const editor = new XmlEditor(document)

	for (const [node, name, id] of relationshipAttributes(document)) {
		const to = rename.get(id)

		if (to !== undefined) editor.setAttribute(node, name, to)
	}

	return editor.changed ? editor.serialize() : raw
}

// A link's element (a:hlinkClick, a:hlinkHover, a:hlinkMouseOver) whose slide has left the deck made a jump to the next
// slide, as PowerPoint leaves it. `id`: the relationship it names the slide by.
export function linkToNextSlide(editor: XmlEditor, document: XmlDocument, node: number, id: string): void {
	for (const attribute of document.attributes(node))
		if (attribute.value === id && attribute.name.endsWith(":id")) editor.setAttribute(node, attribute.name, "")

	editor.setAttribute(node, "action", "ppaction://hlinkshowjump?jump=nextslide")
}

// The markup with its links that name one of the relationships `ids` made jumps to the next slide.
export function linksToNextSlide(raw: Uint8Array, ids: ReadonlySet<string>): Uint8Array {
	const document = parseXml(raw)
	const editor = new XmlEditor(document)

	for (const [node, , id] of relationshipAttributes(document))
		if (ids.has(id) && /^hlink(Click|Hover|MouseOver)$/u.test(document.localName(node))) linkToNextSlide(editor, document, node, id)

	return editor.changed ? editor.serialize() : raw
}

// The slide's relationships with the ones held for it (released by a save for an undo, carried for a paste): what its
// held markup names until a save writes them.
export function withHeldRelationships(deck: object, part: string, base: Relationships): Relationships {
	const held = heldRelationships(deck, part)

	if (held.size === 0) return base

	const extra: Relationship[] = []

	for (const [id, entry] of held) {
		if (base.byId(id) !== undefined) continue

		const name = entry.name.startsWith("/") ? entry.name.slice(1) : entry.name

		extra.push({ id, type: entry.type, target: entry.name, external: entry.external, partName: entry.external ? undefined : name })
	}

	return extra.length === 0 ? base : new Relationships([...base.all, ...extra])
}

// The relationships held for `from` held for `to` too, a copy of it, under the same ids: the copy's shapes name them, and
// neither part's later pastes or saves touch the other's. (A diagram's copy names held parts of its own, so none of them
// goes `with` another.) A copy a redo makes again holds what was pasted on it under ids `from` may have given since to
// a paste that is undone: only an id `from`'s shapes name (`named`) takes the place of one of those.
export function copyHeldRelationships(deck: object, from: string, to: string, named: () => ReadonlySet<string>): void {
	const own = heldRelationships(deck, to)
	let ids: ReadonlySet<string> | undefined

	for (const [id, { type, name, external }] of heldRelationships(deck, from)) {
		const had = own.get(id)

		if (had !== undefined && (had.external !== external || partKey(had.name) !== partKey(name)) && !(ids ??= named()).has(id)) continue

		carryRelationship(deck, to, id, {
			type,
			target: name,
			external,
			...(external ? {} : releasedMediaBytes(deck, name)),
			copied: true
		})
	}
}

export interface CarryInput {
	readonly deck: object
	// The slide part (a model name, "/ppt/slides/slide2.xml").
	readonly part: string
	// Its relationships in the package; for a slide no save wrote yet, those of the part its first save copies (none for
	// one written from the model).
	readonly relationships: Relationships
	// That part, when the slide has none of its own: the ids held for it are not free either.
	readonly source?: string
	// Whether this deck has a part by that name now (the package's, or one a save let go of whose bytes are held).
	readonly has: (name: string) => boolean
	// Whether that part was a slide of this deck that has been deleted since.
	readonly deleted: (name: string) => boolean
	// Whether the package has a part by that name with other bytes (a save wrote it from an edit since).
	readonly rewritten: (name: string, bytes: Uint8Array) => boolean
	// A name of this deck's own for a part of another deck (its stem and extension kept, its number a free one).
	readonly name: (like: string) => string
}

const ID = /^[A-Za-z_][\w.-]*$/u
// The ids a paste gives: never the "rId<n>" a save counts on with (RelationshipIds), as one under way gives ids of the
// slide the session does not know yet.
const CARRIED_ID = "rIdP"

function sameTarget(relationship: Relationship, type: string, target: string, external: boolean): boolean {
	return (
		relationship.type === type &&
		relationship.external === external &&
		(external ? relationship.target === target : partKey(relationship.partName ?? "") === partKey(target))
	)
}

// The data part's drawing reference (dsp:dataModelExt@relId, MS-ODRAWXML §2.3.4: an id of the slide's relationships)
// renamed by `rename`; the bytes as they are when it names none of them.
function renameDrawingReference(bytes: Uint8Array, rename: ReadonlyMap<string, string>): Uint8Array {
	if (rename.size === 0) return bytes

	const document = parseXml(bytes)
	const editor = new XmlEditor(document)

	for (let node = 0; node < document.count; node++) {
		if (document.kinds[node] !== NodeKind.Element || document.localName(node) !== "dataModelExt") continue

		for (const attribute of document.attributes(node)) {
			const to = attribute.name === "relId" ? rename.get(attribute.value) : undefined

			if (to !== undefined) editor.setAttribute(node, "relId", to)
		}
	}

	return editor.changed ? editor.serialize() : bytes
}

const DIAGRAM_DATA = /\/diagramData$/u
// Relationships as a slide was given them (an op as applied holds them): a redo carries the same ones, a fresh copy never
// does, though a part it was made from may be held under the same id and name.
const APPLIED = new WeakSet<CarriedRelationship>()

// The relationships given to the slide and the markup renamed to the ids they took. A relationship the slide has or
// holds under the same id keeps it; any other takes the next free "rIdP<n>" (CARRIED_ID). A carried tree
// (a pasted chart, diagram, embedded object or ink) is named anew in this deck, part by part, and each part is given the
// relationships it had (held for it as their owner until a save writes it); a redo keeps the names it took. A slide a part
// links to is not carried: the link names this deck's slide, or goes to the next one where this deck does not have it.
export function carryRelationships(
	input: CarryInput,
	raws: readonly Uint8Array[],
	relationships: readonly CarriedRelationship[]
): { readonly raws: readonly Uint8Array[]; readonly relationships: readonly CarriedRelationship[] } | Refused {
	const held = heldRelationships(input.deck, input.part)
	const taken = new Set<string>([
		...input.relationships.all.map(relationship => relationship.id),
		...heldRelationshipIds(input.deck, input.part),
		...(input.source === undefined ? [] : heldRelationshipIds(input.deck, input.source))
	])
	let last = 0
	const free = (): string => {
		let id = `${CARRIED_ID}${String(++last)}`

		while (taken.has(id)) id = `${CARRIED_ID}${String(++last)}`

		return id
	}
	const rename = new Map<string, string>()
	const placedOut: { relationship: CarriedRelationship; id: string; target: string; tree?: CarriedPart[]; carry: boolean }[] = []
	const seen = new Set<string>()
	// Links to a slide deleted since the copy, or of another deck: jumps to the next slide in the markup, their relationships left behind.
	const dead = new Set<string>()
	// The same of the carried parts' own links, by the part's name in this deck.
	const deadIn = new Map<string, Set<string>>()

	for (const relationship of relationships) {
		const external = relationship.external === true
		const tree = relationship.tree

		if (!ID.test(relationship.id) || seen.has(relationship.id)) return refused("malformed", "a pasted relationship id")
		if (relationship.target === "") return refused("malformed", "a pasted relationship target")
		if (
			tree !== undefined &&
			(external ||
				relationship.bytes === undefined ||
				tree.length === 0 ||
				partKey(tree[0]?.name ?? "") !== partKey(relationship.target))
		)
			return refused("malformed", "a pasted part tree")

		seen.add(relationship.id)

		if (
			!external &&
			relationshipKind(relationship.type) === "slide" &&
			(relationship.jump === true || input.deleted(relationship.target))
		) {
			dead.add(relationship.id)

			continue
		}

		const own = held.get(relationship.id)
		// A part of another deck comes with its bytes: named in this deck, unless the op as applied names it already.
		const placed =
			APPLIED.has(relationship) &&
			!external &&
			relationship.bytes !== undefined &&
			own !== undefined &&
			!own.external &&
			partKey(own.name) === partKey(relationship.target) &&
			!(tree ?? [{ name: relationship.target, bytes: relationship.bytes }]).some(part => input.rewritten(part.name, part.bytes))
		let target = relationship.target

		if (!external && relationship.bytes !== undefined && !placed) target = input.name(relationship.target)
		if (!external && relationship.bytes === undefined && !input.has(target))
			return refused("stale", `the pasted part ${relationship.target} is not in the deck`)

		let named: CarriedPart[] | undefined

		if (tree !== undefined) {
			// Every part of the tree under a name of this deck (the target's taken above), its links to them renamed.
			const names = new Map<string, string>([[partKey(relationship.target), target]])

			for (const part of tree.slice(1)) {
				if (names.has(partKey(part.name))) return refused("malformed", "a pasted part tree names a part twice")

				names.set(partKey(part.name), placed ? part.name : input.name(part.name))
			}

			named = []

			for (const part of tree) {
				const links: CarriedPart["links"][number][] = []
				const name = names.get(partKey(part.name)) ?? part.name
				const gone = new Set<string>()

				for (const link of part.links) {
					if (link.external === true) {
						links.push({ id: link.id, type: link.type, target: link.target, external: true })

						continue
					}

					const slide = relationshipKind(link.type) === "slide"

					if (slide && ID.test(link.id) && (link.jump === true || input.deleted(link.target) || !input.has(link.target))) {
						gone.add(link.id)

						continue
					}

					const to = slide ? link.target : names.get(partKey(link.target))

					if (to === undefined || !ID.test(link.id)) return refused("malformed", "a pasted part tree relates outside itself")

					links.push({ id: link.id, type: link.type, target: to })
				}

				if (gone.size > 0) deadIn.set(name, gone)

				named.push({ name, contentType: part.contentType, bytes: part.bytes, links })
			}
		}

		const base = input.relationships.byId(relationship.id)
		let id = relationship.id
		let carry = false

		if (base === undefined || !sameTarget(base, relationship.type, target, external)) {
			const ownSame =
				own !== undefined &&
				own.type === relationship.type &&
				own.external === external &&
				(external ? own.name === target : partKey(own.name) === partKey(target))

			if (base !== undefined || !ownSame) id = free()

			taken.add(id)
			carry = true
		}

		if (id !== relationship.id) rename.set(relationship.id, id)

		placedOut.push({ relationship, id, target, ...(named === undefined ? {} : { tree: named }), carry })
	}

	const out: CarriedRelationship[] = []

	try {
		for (const entry of placedOut) {
			const { relationship, id, target } = entry
			// A diagram's data part names its drawing by the slide's id for it.
			const tree = entry.tree?.map(part => {
				const gone = deadIn.get(part.name)
				const own = gone === undefined ? part.bytes : linksToNextSlide(part.bytes, gone)
				const bytes = DIAGRAM_DATA.test(relationship.type) && part.name === target ? renameDrawingReference(own, rename) : own

				return bytes === part.bytes ? part : { ...part, bytes }
			})
			const bytes = tree?.[0]?.bytes ?? relationship.bytes
			const accompanies = relationship.with === undefined ? undefined : (rename.get(relationship.with) ?? relationship.with)

			if (entry.carry) {
				const external = relationship.external === true

				carryRelationship(input.deck, input.part, id, {
					type: relationship.type,
					target,
					external,
					// A part the package has let go of keeps the bytes held for it (this entry may be the one holding them).
					...(external || bytes !== undefined ? {} : releasedMediaBytes(input.deck, target)),
					...(relationship.contentType === undefined ? {} : { contentType: relationship.contentType }),
					...(bytes === undefined ? {} : { bytes }),
					...(accompanies === undefined ? {} : { with: accompanies })
				})
			}

			// Each part of the tree holds its own relationships, with the bytes of the parts they reach.
			for (const part of tree ?? [])
				for (const link of part.links) {
					const reached = link.external === true ? undefined : tree?.find(each => each.name === link.target)

					carryRelationship(input.deck, part.name, link.id, {
						type: link.type,
						target: link.target,
						external: link.external === true,
						...(reached === undefined ? {} : { bytes: reached.bytes, contentType: reached.contentType })
					})
				}

			const applied: CarriedRelationship = {
				...relationship,
				id,
				target,
				...(bytes === undefined ? {} : { bytes }),
				...(tree === undefined ? {} : { tree }),
				...(accompanies === undefined ? {} : { with: accompanies })
			}

			APPLIED.add(applied)
			out.push(applied)
		}

		return {
			raws: raws.map(raw => renameRelationshipIds(dead.size === 0 ? raw : linksToNextSlide(raw, dead), rename)),
			relationships: out
		}
	} catch {
		return refused("malformed", "pasted markup")
	}
}
