import type { Node } from "prosemirror-model"
import type { StoryDoc } from "../../edit/build"
import type { DocxEditContext } from "../../edit/context"
import { nodeHidden } from "../../edit/hidden"
import { NO_SOURCE, docxSchema, type DrawingOverrides } from "../../edit/schema"
import type { DocxEditorSession } from "../../edit/session"
import { Item, RevisionView, type StoryPart } from "../../model/index"
import type { SliceClock } from "../../../opc/index"
import { NodeKind, decodeUtf8, encodeUtf8, parseXml, type XmlDocument } from "../../../xml/index"
import { partReader } from "../../model/reader"
import { firstItemAt } from "../items"
import { W_NAMESPACE } from "../source"
import { DocxWriteError } from "../values"
import type { PartContributor, SaveParts, WrittenStories } from "./index"

// Footnotes and endnotes parts. A new note's w:footnote / w:endnote (its id) is appended to its part (the
// document's, or one the save makes from a template holding Word's separator notes); a source note whose
// every reference the edits deleted leaves its part, as Word deletes a note with its reference. Separator
// notes are never touched.

const nodes = docxSchema.nodes

type NoteKind = "footnote" | "endnote"

// Parts holding a copied note (stories/clone.ts cloneNote, laid out from a part of its own): the notes part the
// save writes the copy into, and the one it was copied from.
const NOTE_COPIES = new WeakMap<StoryPart, { readonly into: StoryPart; readonly from: StoryPart | undefined }>()

export function registerNoteCopy(copy: StoryPart, into: StoryPart, from: StoryPart | undefined): void {
	NOTE_COPIES.set(copy, { into, from })
}

// The notes part a copied note's part is written into, if `part` holds one.
export function noteCopyTarget(part: StoryPart): StoryPart | undefined {
	return NOTE_COPIES.get(part)?.into
}

// The notes part a copied note's part was copied from, if `part` holds one.
export function noteCopySource(part: StoryPart): StoryPart | undefined {
	return NOTE_COPIES.get(part)?.from
}

function prefixOf(part: StoryPart): string {
	const prefix = part.reader.namespaces.prefixFor(part.document.documentElement(), W_NAMESPACE)

	if (prefix === undefined) throw new DocxWriteError("unsupported", `${part.name} does not bind WordprocessingML`)

	return prefix
}

function qualified(prefix: string, local: string): string {
	return prefix === "" ? local : `${prefix}:${local}`
}

// A new note's container, appended to its part.
function container(story: StoryDoc) {
	const own = story.story
	const kind = own.kind

	// A copied note is a story of a part of its own (noteCopyTarget): new to the notes part it goes into.
	const target = noteCopyTarget(story.part)

	if ((kind !== "footnote" && kind !== "endnote") || (own.item >= 0 && target === undefined) || own.id === undefined) return undefined
	if (!/^\d{1,10}$/.test(own.id) || Number(own.id) < 1) throw new DocxWriteError("missingSource", `A new ${kind} without an id`)

	const part = target ?? story.part
	const document = part.document
	const prefix = prefixOf(part)
	const tag = qualified(prefix, kind)

	return {
		open: `<${tag} ${qualified(prefix, "id")}="${own.id}">`,
		close: `</${tag}>`,
		at: document.contentEnd(document.documentElement())
	}
}

const R_URIS: ReadonlySet<string> = new Set([
	"http://schemas.openxmlformats.org/officeDocument/2006/relationships",
	"http://purl.oclc.org/ooxml/officeDocument/relationships"
])
const O_URI = "urn:schemas-microsoft-com:office:office"

// Whether attribute `name` of element `node` names a relationship: one of the relationships namespace, or VML's
// o:relid (v:imagedata, v:fill). The one rule of the save, its orphan search and gate 2 and of a note's copy
// (stories/clone.ts).
export function namesRelationship(namespaces: ReturnType<typeof partReader>["namespaces"], node: number, name: string): boolean {
	const colon = name.indexOf(":")

	if (colon <= 0 || name.startsWith("xmlns")) return false

	const uri = namespaces.uri(node, name.slice(0, colon)) ?? ""

	return R_URIS.has(uri) || (uri === O_URI && name.slice(colon + 1) === "relid")
}

// The root start tag of a self-closing root (a part holding no story yet) as an open tag: its "/>" made ">", every
// other byte as the source has it.
export function openedRoot(document: XmlDocument): string {
	const root = document.documentElement()

	return `${decodeUtf8(document.bytes, document.start(root), document.end(root) - 2)}>`
}

// The values of attributes naming relationships (namesRelationship) in markup `bytes` written for `part` (whose root
// declares what it uses), each a relationship id, with the byte span of the value: [from, to] by id.
export function relationshipUses(part: StoryPart, bytes: Uint8Array): Map<string, number[]> {
	const document = part.document
	const root = document.documentElement()
	const open = document.isSelfClosing(root)
		? encodeUtf8(openedRoot(document))
		: document.bytes.subarray(document.start(root), document.openEnd(root))
	const close = encodeUtf8(`</${document.name(root)}>`)
	const whole = new Uint8Array(open.length + bytes.length + close.length)

	whole.set(open, 0)
	whole.set(bytes, open.length)
	whole.set(close, open.length + bytes.length)

	const parsed = parseXml(whole)
	const namespaces = partReader(parsed).namespaces
	const out = new Map<string, number[]>()

	for (let node = 0; node < parsed.count; node++) {
		if (parsed.kinds[node] !== NodeKind.Element) continue

		const spans = parsed.attributeSpans(node)

		for (let k = 0; k < spans.length; k += 4) {
			if (!namesRelationship(namespaces, node, decodeUtf8(whole, spans[k] ?? 0, spans[k + 1] ?? 0))) continue

			const from = (spans[k + 2] ?? 0) - open.length
			const to = (spans[k + 3] ?? 0) - open.length

			if (from < 0 || to > bytes.length) continue

			const id = decodeUtf8(bytes, from, to)
			const list = out.get(id)

			if (list === undefined) out.set(id, [from, to])
			else list.push(from, to)
		}
	}

	return out
}

// The relationship ids a whole part's markup `bytes` names (namesRelationship).
export function relationshipIdsOf(bytes: Uint8Array): Set<string> {
	return relationshipIdsIn(parseXml(bytes))
}

// The relationship ids parsed markup `document` names (namesRelationship).
export function relationshipIdsIn(document: XmlDocument): Set<string> {
	const bytes = document.bytes
	const namespaces = partReader(document).namespaces
	const out = new Set<string>()

	for (let node = 0; node < document.count; node++) {
		if (document.kinds[node] !== NodeKind.Element) continue

		const spans = document.attributeSpans(node)

		for (let k = 0; k < spans.length; k += 4) {
			if (namesRelationship(namespaces, node, decodeUtf8(bytes, spans[k] ?? 0, spans[k + 1] ?? 0)))
				out.add(decodeUtf8(bytes, spans[k + 2] ?? 0, spans[k + 3] ?? 0))
		}
	}

	return out
}

type References = Readonly<Record<NoteKind, ReadonlyMap<string, readonly number[]>>>

// The note references among a story part's items, by kind and note id (read once per part).
const REFERENCES = new WeakMap<StoryPart, References>()

function referencesOf(part: StoryPart): References {
	const steps = referenceSteps(part)

	for (;;) {
		const step = steps.next()

		if (step.done === true) return step.value
	}
}

// Items looked at between looks at the clock.
const ITEM_STEP = 16_384

// referencesOf a step at a time.
function* referenceSteps(part: StoryPart): Generator<void, References> {
	const known = REFERENCES.get(part)

	if (known !== undefined) return known

	const footnote = new Map<string, number[]>()
	const endnote = new Map<string, number[]>()

	for (let item = 0; item < part.count; item++) {
		if (item % ITEM_STEP === ITEM_STEP - 1) yield

		const kind = part.kinds[item]
		const map = kind === Item.FootnoteReference ? footnote : kind === Item.EndnoteReference ? endnote : undefined
		const id = map === undefined ? undefined : part.id(item)

		if (map === undefined || id === undefined) continue

		const list = map.get(id)

		if (list === undefined) map.set(id, [item])
		else list.push(item)
	}

	const found = { footnote, endnote }

	REFERENCES.set(part, found)

	return found
}

// What a story document holds of note references: those its note_ref nodes make ("kind:id"), and the source
// ranges written as their bytes (atoms, locked blocks), which keep whatever reference is inside them. What a tracked
// change hides in a view is not held in it; Markup, the save's, holds everything.
interface HeldReferences {
	readonly ids: ReadonlySet<string>
	readonly ranges: HeldRanges
}

// Ranges of items by their start, `RANGE` numbers each: start, end and the furthest end of it and those before it.
type HeldRanges = Int32Array
const RANGE = 3

// `pairs`: start and end of each range, in any order.
function heldRanges(pairs: readonly number[]): HeldRanges {
	const count = pairs.length / 2
	const start = (k: number): number => pairs[k * 2] ?? 0
	const order = new Uint32Array(count).map((_, k) => k).sort((a, b) => start(a) - start(b))
	const out = new Int32Array(count * RANGE)
	let reach = 0

	order.forEach((pair, k) => {
		const end = pairs[pair * 2 + 1] ?? 0

		reach = Math.max(reach, end)
		out[k * RANGE] = start(pair)
		out[k * RANGE + 1] = end
		out[k * RANGE + 2] = reach
	})

	return out
}

// The number of ranges starting at or before `item`.
function rangesUpTo(ranges: HeldRanges, item: number): number {
	let low = 0
	let high = ranges.length / RANGE

	while (low < high) {
		const middle = (low + high) >> 1

		if ((ranges[middle * RANGE] ?? 0) <= item) low = middle + 1
		else high = middle
	}

	return low
}

// Per view.
const HELD: readonly WeakMap<Node, HeldReferences>[] = [new WeakMap(), new WeakMap(), new WeakMap()]

export function heldBy(doc: Node, part: StoryPart, view: RevisionView): HeldReferences {
	const steps = heldSteps(doc, part, view)

	for (;;) {
		const step = steps.next()

		if (step.done === true) return step.value
	}
}

// The source ranges a drawing the editor made still writes: those of its group's members, or the element taken out of a
// source group (objects/group.ts).
function heldByDrawing(drawing: Node, part: StoryPart, ranges: number[]): void {
	const overrides = drawing.attrs["overrides"] as DrawingOverrides | null

	for (const member of overrides?.group ?? []) {
		const own = member.attrs["src"] as number

		if (own === NO_SOURCE) heldByDrawing(member, part, ranges)
		else ranges.push(own, part.end(own))
	}

	if (overrides?.member === undefined || overrides.part !== part.index) return

	const { document } = part

	ranges.push(firstItemAt(part, document.start(overrides.member)), firstItemAt(part, document.end(overrides.member)))
}

// Nodes looked at between looks at the clock.
const HELD_STEP = 2048

// heldBy a step at a time (a long document's body is long to walk).
export function* heldSteps(doc: Node, part: StoryPart, view: RevisionView): Generator<void, HeldReferences> {
	const cache = HELD[view] as WeakMap<Node, HeldReferences>
	const known = cache.get(doc)

	if (known !== undefined) return known

	const ids = new Set<string>()
	const ranges: number[] = []
	const stack: Node[] = [doc]
	let seen = 0

	while (stack.length > 0) {
		const parent = stack.pop() as Node

		for (let k = 0; k < parent.childCount; k++) {
			const node = parent.child(k)

			if (nodeHidden(node, view)) continue

			if (node.type === nodes.note_ref) {
				ids.add(`${String(node.attrs["kind"])}:${String(node.attrs["id"])}`)

				continue
			}

			const own: unknown = node.attrs["src"]

			if ((node.isAtom || node.type === nodes.locked_block) && typeof own === "number" && own !== NO_SOURCE) {
				// A complex field's bytes go to its end run.
				ranges.push(own, part.end(node.type === nodes.field ? (node.attrs["end"] as number) : own))

				continue
			}

			if (node.type === nodes.drawing) heldByDrawing(node, part, ranges)
			else if (!node.isLeaf) stack.push(node)
		}

		if (++seen % HELD_STEP === 0) yield
	}

	const held = { ids, ranges: heldRanges(ranges) }

	cache.set(doc, held)

	return held
}

// The written stories' note references read ahead in slices of `clock`, as orphanedNotes reads them.
export async function readNoteReferences(
	context: DocxEditContext,
	sessions: readonly DocxEditorSession[],
	docs: readonly Node[],
	clock: SliceClock
): Promise<void> {
	if (context.model.footnotes.size === 0 && context.model.endnotes.size === 0) return

	const drive = async (steps: Generator<void, unknown>): Promise<void> => {
		for (;;) {
			const step = steps.next()

			if (step.done === true) return
			if (clock.due) await clock.pause()
		}
	}

	for (const part of context.model.parts) if (part !== undefined) await drive(referenceSteps(part))

	for (const [k, session] of sessions.entries()) {
		const story = session.story.story

		if (story.kind === "footnote" || story.kind === "endnote" || story.kind === "comment" || story.item < 0) continue

		await drive(heldSteps(docs[k] ?? session.state.doc, session.story.part, RevisionView.Markup))
	}
}

// Whether the source ranges a story document holds of `part` keep one of `items`, shown in `view`.
export function holds(part: StoryPart, held: HeldReferences, items: readonly number[], view: RevisionView): boolean {
	for (const item of items) {
		for (let k = (rangesUpTo(held.ranges, item) - 1) * RANGE; k >= 0 && (held.ranges[k + 2] ?? 0) > item; k -= RANGE) {
			const from = held.ranges[k] ?? 0

			if (item >= (held.ranges[k + 1] ?? 0)) continue

			let at = item

			// The changes around the range are the document's (heldBy).
			while (at >= from && !part.hidden(at, view)) at = part.parent(at)

			if (at < from) return true
		}
	}

	return false
}

// Which of `sessions` (by index) `view` still shows a story of: a text box's goes with its drawing.
export function heldSessions(
	sessions: readonly DocxEditorSession[],
	docs: readonly Node[],
	view: RevisionView
): (index: number) => boolean {
	const known = new Map<number, boolean>()
	const held = (index: number): boolean => {
		const session = sessions[index]
		const story = session?.story.story

		if (session === undefined || story?.kind !== "textbox" || story.item < 0) return true

		const cached = known.get(index)

		if (cached !== undefined) return cached

		// Not in itself, however its drawings nest.
		known.set(index, false)

		const part = session.story.part
		const open = sessions.some(other => other.story.story.index === story.parent && other.story.part === part)
		const found = open
			? sessions.some(
					(other, k) =>
						k !== index &&
						other.story.part === part &&
						holds(part, heldBy(docs[k] ?? other.state.doc, part, view), [story.item], view) &&
						held(k)
				)
			: !part.hiddenByAncestor(story.item, view)

		known.set(index, found)

		return found
	}

	return held
}

// Source notes the edits took every reference of (in the stories the save writes), by part: the save cuts them
// out. A reference a paste or an undo put back, anywhere the save writes, keeps its note. In another `view` than the
// save's, a reference a tracked change hides there is none.
export function orphanedNotes(
	context: DocxEditContext,
	sessions: readonly DocxEditorSession[],
	docs: readonly Node[],
	view: RevisionView = RevisionView.Markup
): Map<StoryPart, number[]> {
	const out = new Map<StoryPart, number[]>()
	const model = context.model

	if (model.footnotes.size === 0 && model.endnotes.size === 0) return out

	// The stories that may hold references, written, by part.
	const written = new Map<number, { doc: Node; part: StoryPart }[]>()
	const held = heldSessions(sessions, docs, view)

	sessions.forEach((session, k) => {
		const story = session.story.story

		if (story.kind === "footnote" || story.kind === "endnote" || story.kind === "comment" || story.item < 0 || !held(k)) return

		const list = written.get(story.part) ?? []

		list.push({ doc: docs[k] ?? session.state.doc, part: session.story.part })
		written.set(story.part, list)
	})

	const referencedAnywhere = (key: string): boolean => {
		for (const list of written.values()) for (const entry of list) if (heldBy(entry.doc, entry.part, view).ids.has(key)) return true

		return false
	}

	for (const kind of ["footnote", "endnote"] as const) {
		for (const [id, story] of kind === "footnote" ? model.footnotes : model.endnotes) {
			if (story.noteType !== "normal" || story.item < 0) continue

			// A reference a written story's own nodes make keeps the note: asked first, as it is one lookup per
			// story.
			if (referencedAnywhere(`${kind}:${id}`)) continue

			let found = false
			let referenced = false

			for (const [index, part] of model.parts.entries()) {
				const items = referencesOf(part)[kind].get(id)

				if (items === undefined) continue

				found = true

				// A part none of whose stories is written keeps its references; a written story keeps those in
				// bytes it copies.
				const entries = written.get(index)

				if (
					entries === undefined
						? items.some(item => !part.hiddenByAncestor(item, view))
						: entries.some(entry => holds(entry.part, heldBy(entry.doc, entry.part, view), items, view))
				) {
					referenced = true

					break
				}
			}

			if (!found || referenced) continue

			const part = model.parts[story.part]

			if (part === undefined) continue

			const list = out.get(part)

			if (list === undefined) out.set(part, [story.item])
			else list.push(story.item)
		}
	}

	return out
}

export const noteParts: PartContributor = {
	container,
	removed: (parts: SaveParts, written: Omit<WrittenStories, "stories">) => orphanedNotes(parts.context, written.sessions, written.docs)
}
