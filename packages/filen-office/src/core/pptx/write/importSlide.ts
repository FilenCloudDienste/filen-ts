import { relationshipKind } from "../../docx/index"
import { parseRelationships, partKey } from "../../opc/index"
import type { RawPart } from "../../presentation/edit/ops"
import { claimedIndex, claimPlaceholders, freeIdx, MAX_IDX, sameIndex } from "../../presentation/inherit"
import { refused, type Placeholder, type PlaceholderType, type Refused } from "../../presentation/model"
import { concatBytes } from "../../xml/bytes"
import { NodeKind, parseXml, XmlEditor } from "../../xml/index"
import { G, partReader, type PartReader } from "../read/xml"
import { zoomObjects } from "../read/zoom"
import { linksToNextSlide, linkToNextSlide } from "./carry"
import { inScope } from "./emit/comment"
import { copiedKind, PART_CONTENT_TYPES, relationshipsPartBytes, type PendingRelationship } from "./parts"

// A slide of another deck pasted with this deck's theme (PowerPoint's "Use Destination Theme"), or onto its own layout
// held here with its master ("Keep Source Formatting"): the parts its copy holds (splice.ts exportSlides) made this
// deck's. The slide is related to `layout` and its placeholders take the
// layout's placeholder indices by type (a placeholder whose written idx the layout lacks would inherit nothing:
// MS-OI29500 §2.1.1127(b)); its jumps to slides of its deck become "next slide" jumps, as a removal writes them; a
// PowerPoint Zoom, whose mc:Choice names a slide or section of that deck, becomes its Fallback's pictures; its notes
// are related to this deck's notes master, or left out where the deck has none in its package.

export interface ImportTarget {
	// Model part names.
	readonly layout: string
	readonly placeholders: readonly { readonly type: PlaceholderType; readonly idx: number }[]
	readonly notesMaster?: string
	// The name this deck gives a part the slide came with (its own when not given); `owned`: one no two slides share.
	readonly partName?: (part: RawPart, owned: boolean) => string
}

function zip(name: string): string {
	return name.startsWith("/") ? name.slice(1) : name
}

function relationshipsOf(part: RawPart): PendingRelationship[] {
	if (part.rels === undefined) return []

	return parseRelationships(part.rels, zip(part.name)).all.flatMap(relationship => {
		const target = relationship.external ? relationship.target : relationship.partName

		return target === undefined ? [] : [{ id: relationship.id, type: relationship.type, target, external: relationship.external }]
	})
}

const SHAPES: ReadonlySet<string> = new Set(["sp", "pic", "grpSp", "graphicFrame", "cxnSp"])

// The slide's markup with each Zoom object that has a Fallback replaced by the Fallback's shapes; undefined with none.
function withoutZooms(r: PartReader): Uint8Array | undefined {
	const document = r.document
	const editor = new XmlEditor(document)
	let done = 0

	for (let node = 1; node < document.count; node++) {
		if (document.start(node) < done || !r.is(node, G.MC, "AlternateContent") || zoomObjects(r, node).length === 0) continue

		const fallback = r.child(node, G.MC, "Fallback")
		const outer = r.namespaces.inScope(document.parent(node))
		const shapes: Uint8Array[] = []
		let drawn = false

		for (let child = r.first(fallback); child >= 0; child = r.next(child)) {
			const own = new Set(document.attributes(child).map(attribute => attribute.name))
			const scope = [...r.namespaces.inScope(fallback)].filter(([prefix]) => !own.has(prefix === "" ? "xmlns" : `xmlns:${prefix}`))

			drawn ||= r.group(child) === G.P && SHAPES.has(r.local(child))
			shapes.push(inScope(document.raw(child), new Map(scope), outer))
		}

		if (!drawn) continue

		editor.replace(node, concatBytes(shapes))
		done = document.end(node)
	}

	return editor.changed ? editor.serialize() : undefined
}

// The slide's markup with its Zooms their pictures, its jumps to `jumps` made "next slide" and its placeholders given
// the layout's indices.
function slideMarkup(source: Uint8Array, jumps: ReadonlySet<string>, target: ImportTarget): Uint8Array {
	const read = partReader(parseXml(source))
	const bytes = withoutZooms(read) ?? source
	const r = bytes === source ? read : partReader(parseXml(bytes))
	const document = r.document
	const editor = new XmlEditor(document)
	const placeholders: (Pick<Placeholder, "type" | "idx" | "idxWritten"> & { readonly node: number })[] = []

	for (let node = 1; node < document.count; node++) {
		if (document.kinds[node] !== NodeKind.Element) continue

		if (r.group(node) === G.A && /^hlink(Click|Hover|MouseOver)$/u.test(r.local(node))) {
			const id = r.rel(node, "id")

			if (id === undefined || !jumps.has(id)) continue

			linkToNextSlide(editor, document, node, id)

			continue
		}

		if (r.is(node, G.P, "ph")) {
			// Read as the reader reads it; an index that is no xsd:unsignedInt (idx="x", idx="-1") is taken out and the
			// placeholder treated as having none.
			const idx = r.int(node, "idx")
			const valid = idx !== undefined && idx >= 0 && idx <= MAX_IDX

			if (!valid && r.attr(node, "idx") !== undefined) editor.removeAttribute(node, "idx")

			placeholders.push({
				node,
				type: (r.attr(node, "type") ?? "obj") as PlaceholderType,
				...(valid ? { idx, idxWritten: true } : { idx: 0 })
			})
		}
	}

	// Kept where the layout has its index for the same kind of placeholder; else an unused one of its type, then of its
	// class.
	const claims = claimPlaceholders(placeholders, target.placeholders, sameIndex)

	// An index for one the layout has nothing for: none of the layout's (a written idx matches by idx alone, whatever
	// its type) nor the slide's.
	let spare = freeIdx([...target.placeholders, ...placeholders])

	for (const [k, ph] of placeholders.entries()) {
		const match = claims[k]

		if (match === undefined) {
			// Inherits from the master by type instead.
			if (target.placeholders.some(each => each.idx === ph.idx)) editor.setAttribute(ph.node, "idx", String(spare++))

			continue
		}

		const index = claimedIndex(ph, match, target.placeholders)

		if (index?.idxWritten === true) editor.setAttribute(ph.node, "idx", String(index.idx))
		else if (index !== undefined) editor.removeAttribute(ph.node, "idx")
	}

	return editor.changed ? editor.serialize() : bytes
}

// The parts under the names this deck gives them, their relationships with them: a part of another paste, or of the
// package, never goes by the same name. The slide and its notes are named with their nodes.
function named(parts: readonly RawPart[], partName: NonNullable<ImportTarget["partName"]>): RawPart[] {
	const owned = new Set<string>()

	for (const part of parts)
		for (const { type, target, external } of relationshipsOf(part)) if (!external && copiedKind(type)) owned.add(partKey(target))

	const names = new Map<string, string>()

	for (const part of parts.slice(1)) {
		if (part.contentType === PART_CONTENT_TYPES.notesSlide) continue

		const name = partName(part, owned.has(partKey(part.name)))

		if (partKey(name) !== partKey(part.name)) names.set(partKey(part.name), name)
	}

	if (names.size === 0) return [...parts]

	return parts.map(part => {
		const name = names.get(partKey(part.name)) ?? part.name
		const relationships = relationshipsOf(part)
		const moved = name !== part.name || relationships.some(({ target, external }) => !external && names.has(partKey(target)))

		if (!moved || part.rels === undefined) return name === part.name ? part : { ...part, name }

		return {
			...part,
			name,
			rels: relationshipsPartBytes(
				zip(name),
				relationships.map(relationship =>
					relationship.external
						? relationship
						: { ...relationship, target: zip(names.get(partKey(relationship.target)) ?? relationship.target) }
				)
			)
		}
	})
}

// A part the slide came with (a diagram's data or drawing) without the slides of its deck it links to: those links go to
// the next slide. (A notes slide names its own.)
function withoutSlideLinks(part: RawPart): RawPart {
	if (part.contentType === PART_CONTENT_TYPES.notesSlide) return part

	const relationships = relationshipsOf(part)
	const links = new Set(relationships.flatMap(({ id, type, external }) => (!external && relationshipKind(type) === "slide" ? [id] : [])))

	if (links.size === 0) return part

	const kept = relationships.filter(({ id }) => !links.has(id))
	const { rels: _rels, ...rest } = part

	return {
		...rest,
		bytes: linksToNextSlide(part.bytes, links),
		...(kept.length === 0 ? {} : { rels: relationshipsPartBytes(zip(part.name), kept) })
	}
}

export function importedSlideParts(parts: readonly RawPart[], target: ImportTarget): RawPart[] | Refused {
	const slide = parts[0]

	if (slide === undefined) return refused("malformed", "a pasted slide without its part")

	try {
		const jumps = new Set<string>()
		const dropped = new Set<string>()
		const slideRels: PendingRelationship[] = []

		for (const relationship of relationshipsOf(slide)) {
			const kind = relationship.external ? "" : (relationshipKind(relationship.type) ?? "")

			if (kind === "slideLayout") slideRels.push({ ...relationship, target: zip(target.layout) })
			else if (kind === "slide") jumps.add(relationship.id)
			else if (kind === "notesSlide" && target.notesMaster === undefined) dropped.add(partKey(relationship.target))
			else slideRels.push(relationship)
		}

		const out: RawPart[] = [
			{
				name: slide.name,
				contentType: slide.contentType,
				bytes: slideMarkup(slide.bytes, jumps, target),
				...(slideRels.length === 0 ? {} : { rels: relationshipsPartBytes(zip(slide.name), slideRels) })
			}
		]

		for (const each of parts.slice(1)) {
			if (dropped.has(partKey(each.name))) continue

			const part = withoutSlideLinks(each)
			const relationships = relationshipsOf(part)

			if (!relationships.some(relationship => relationshipKind(relationship.type) === "notesMaster")) {
				out.push(part)

				continue
			}

			const notesMaster = target.notesMaster

			if (notesMaster === undefined) continue

			const retargeted = relationships.map(relationship =>
				!relationship.external && relationshipKind(relationship.type) === "notesMaster"
					? { ...relationship, target: zip(notesMaster) }
					: relationship
			)

			out.push({ ...part, rels: relationshipsPartBytes(zip(part.name), retargeted) })
		}

		return target.partName === undefined ? out : named(out, target.partName)
	} catch {
		return refused("malformed", "a pasted slide's markup")
	}
}
