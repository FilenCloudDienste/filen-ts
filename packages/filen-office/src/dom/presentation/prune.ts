import { INSERTED_PREFIX, insertedPartId } from "../../core/presentation/inserted"
import { DIAGRAM_CONTENT_TYPES } from "../../core/smartart/edit"
import { insertedMediaWritten } from "../../core/presentation/edit/apply/media"
import {
	diagramOwnerTargets,
	diagramRelationshipOwner,
	diagramRelationshipTargets,
	insertedDiagramParts
} from "../../core/presentation/edit/apply/smartart"
import {
	dropWrittenImages,
	holdsInsertedImages,
	writtenImagesIn,
	insertedImageWritten,
	insertedImageWrittenFor,
	pruneInsertedImages,
	type StillNamed
} from "../../core/presentation/edit/apply/picture"
import { backgroundRaw } from "../../core/presentation/background"
import { heldPageMarkup } from "../../core/presentation/edit/apply/design"
import { heldTimingMarkup, timingSoundHrefs, timingSoundIds } from "../../core/presentation/edit/apply/timing"
import { transitionRaw } from "../../core/presentation/edit/apply/transition"
import { holdsChartVersions, isHeldChart, pruneChartVersions } from "../../core/presentation/edit/apply/chart"
import { isRawPart, restoredParts, type DeckOp, type InsertedImage, type PastedShape, type RawPart } from "../../core/presentation/edit/ops"
import type { PartChange } from "../../core/opc/index"
import { hasHeldOdpMedia, keepHeldOdpMedia } from "../../core/odp/write/save"
import { odpWriteSource } from "../../core/odp/write/source"
import { isRestoredMedia, noteRestoredMedia } from "../../core/presentation/restoredMedia"
import { forEachShape } from "../../core/presentation/shapes"
import {
	carryRelationship,
	handOnParts,
	hasReleasedMedia,
	heldRelationships,
	keepReleasedMedia,
	missingHeldMedia,
	namesId
} from "../../core/pptx/write/parts"
import type { TimingTree } from "../../core/anim/model"
import type { Deck, ShapeNode, SlideNode, SlideRef, SourceRef } from "../../core/presentation/model"
import { decodeUtf8, NodeKind, transcodeUtf16, type XmlDocument } from "../../core/xml/index"
import type { EngineSession } from "./engine"
import type { DeckHistory, HistoryStep } from "../../core/presentation/edit/history"
import { sessionEdits, SHARED_SHARE } from "./engine/edit"
import { saveHistoryOf } from "./save"
import { odpParts } from "./engine/open/odp"
import { pptxParts } from "./engine/open/pptx"

// The parts a session's saves authored (diagram parts, pictures and media they added) and which of them a save leaves
// out: those neither the deck as it is now nor any step the history still holds can reach. A picture replaced, or a
// diagram written anew, keeps its earlier parts while an undo or redo may name them again; once the history lets go of
// those steps, the next save drops them, with their relationships, content types and manifest entries. Parts of the
// source file are never left out: only what this session wrote is judged.
//
// Reach is judged by name, conservatively (a name found anywhere keeps the part):
//   - the deck: every parsed node, read whole (part names in fills, frames, media; inserted images and media by their
//     registry ids, which name the parts a save wrote them to), and the held markup its diagram frames name;
//   - the history: every held step's op and inverse, raw bytes included (a restore's parts, held diagram data naming
//     pictures by pending ids, a deleted slide's relationships);
//   - pptx: what the parts reached relate in turn (a diagram's pictures); a part some unparsed or unauthored part
//     relates stays; ODP: a part the content.xml or styles.xml the save writes names stays (the writer judges that,
//     core/odp/write/save.ts, on the bytes it writes: its copied pages are the package's).

const AUTHORED_PPTX = /^ppt\/(?:diagrams|media)\/[^/]+$/u
const MEDIA_PPTX = /^ppt\/media\/[^/]+$/u
const AUTHORED_ODP = /^(?:Pictures|Media)\/[^/]+$/u
// Pending ids in held bytes (a diagram's r:embed, a copied shape's markup).
const INSERTED_NAMES = new RegExp(`${INSERTED_PREFIX}(\\d+)`, "gu")
const CHUNK = 8192

// The platform's UTF-8 decoder (one native pass); hosts without one (Hermes) take the bytes as one-byte characters,
// which keeps the ASCII names and ids searched for as they are (no other byte lowers into one).
const UTF8 = (() => {
	const constructor = (globalThis as { TextDecoder?: new () => { decode(bytes: Uint8Array): string } }).TextDecoder

	return typeof constructor === "function" ? new constructor() : undefined
})()

function textOf(bytes: Uint8Array): string {
	if (UTF8 !== undefined) return UTF8.decode(bytes)

	let text = ""

	for (let at = 0; at < bytes.length; at += CHUNK)
		text += String.fromCharCode.apply(null, bytes.subarray(at, Math.min(bytes.length, at + CHUNK)) as unknown as number[])

	return text
}
const MAX_DEPTH = 256
// Byte fields that hold no markup: a chart's embedded workbook, a custom path's commands, a timegraph's state.
const BINARY_FIELDS = new Set(["workbook", "commands", "state"])

const authored = new WeakMap<Deck, Set<string>>()

// A part name as compared here: no leading "/" or pending-id prefix, lower case.
function key(name: string): string {
	let value = name

	if (value.startsWith("part:")) value = value.slice("part:".length)

	while (value.startsWith("/")) value = value.slice(1)

	return value.toLowerCase()
}

// The entries a written save added that are the session's own from now on (zip names).
export function authoredEntries(deck: Deck, added: readonly PartChange[] | undefined): string[] {
	const pattern = deck.format === "odp" ? AUTHORED_ODP : AUTHORED_PPTX

	return (added ?? []).map(change => change.name).filter(name => pattern.test(name) && !isRestoredMedia(deck, name))
}

// A committed save: the entries it added are the session's, those it left out are gone (with the aliases of the
// inserted images written to them, but for those an edit made while the save was in flight names again).
export function commitAuthoredEntries(
	session: EngineSession,
	added: readonly string[] | undefined,
	pruned: readonly string[] | undefined
): void {
	const deck = session.deck
	const aliases = writtenImagesIn(deck, pruned ?? [])

	if (aliases.length > 0) dropWrittenImages(deck, aliases, stillNamed(session, saveHistoryOf(deck)?.steps))

	if ((added === undefined || added.length === 0) && (pruned === undefined || pruned.length === 0)) return

	let set = authored.get(deck)

	if (set === undefined) {
		set = new Set()
		authored.set(deck, set)
	}

	for (const name of pruned ?? [])
		// The source's own medium: added again by a slide an undo puts back, it is the source's still (its name is given to
		// no other bytes).
		if (!set.delete(key(name)) && MEDIA_PPTX.test(name)) noteRestoredMedia(deck, name)
	for (const name of added ?? []) set.add(key(name))
}

// Markup searched for part names: decoded as it is collected, lowered once on the first search (most saves search
// none: every authored part is reached by name).
class Markup {
	readonly texts: string[] = []
	private lowered: string[] | undefined

	// A UTF-16 part (its byte order mark) is transcoded first.
	add(bytes: Uint8Array): void {
		const little = bytes[0] === 0xff && bytes[1] === 0xfe

		this.texts.push(textOf(little || (bytes[0] === 0xfe && bytes[1] === 0xff) ? transcodeUtf16(bytes, 2, little) : bytes))
		this.lowered = undefined
	}

	// Whether any text names the part (its last two path segments: a relationship's relative target, a pending id, a
	// full name; part keys are lower case).
	names(part: string): boolean {
		const tail = part.split("/").slice(-2).join("/")

		this.lowered ??= this.texts.map(text => text.toLowerCase())

		return this.lowered.some(text => text.includes(tail))
	}
}

// What the deck and the history name: part keys, and the markup to search for names.
interface Reach {
	readonly names: Set<string>
	readonly markup: Markup
	// The names (not a held part's own, whose bytes an undo writes back) the history holds: what an undo or redo may
	// name again.
	readonly history: Set<string>
	// Diagram data parts with pictures of their own a step holds the bytes of (an undo writes them back there).
	readonly held: Set<string>
	// Every name but a held part's own.
	readonly byName: Set<string>
	// Inserted image registry ids and held chart versions ("chart:N") named anywhere (the registries' prune).
	readonly images: Set<number>
	readonly charts: Set<string>
	// The held ("raw:") names whose markup was searched.
	readonly expanded: Set<string>
}

function emptyReach(): Reach {
	return {
		names: new Set(),
		markup: new Markup(),
		history: new Set(),
		byName: new Set(),
		held: new Set(),
		images: new Set(),
		charts: new Set(),
		expanded: new Set()
	}
}

function nameIn(reach: Reach, name: string): void {
	reach.names.add(name)
	reach.byName.add(name)
}

// A part name has a path ("/ppt/media/image1.png", "Pictures/1.png") or is one the session holds; text runs and the
// like are none.
function isPartName(value: string): boolean {
	return value.length > 1 && value.length < 1024 && (value.includes("/") || isRawPart(value))
}

function isSourceRef(value: unknown): value is { readonly format: string; readonly part: string } {
	const candidate = value as { readonly format?: unknown; readonly part?: unknown } | null

	return typeof candidate === "object" && candidate !== null && typeof candidate.format === "string" && typeof candidate.part === "string"
}

function isRawPartValue(value: object): value is RawPart {
	const candidate = value as Partial<RawPart>

	return candidate.bytes instanceof Uint8Array && typeof candidate.contentType === "string" && typeof candidate.name === "string"
}

// A held part's content type is markup (its relationships always are): a picture's or a video's bytes name no parts.
function isMarkup(contentType: string): boolean {
	const type = (contentType.split(";")[0] ?? "").trim().toLowerCase()

	return type.endsWith("xml")
}

function isInsertedImage(value: object): value is InsertedImage {
	const candidate = value as Partial<InsertedImage>

	return candidate.bytes instanceof Uint8Array && typeof candidate.contentType === "string" && typeof candidate.width === "number"
}

function visit(value: unknown, deck: Deck, reach: Reach, seen: WeakSet<object>, depth: number): void {
	if (depth > MAX_DEPTH) return

	if (typeof value === "string") {
		const id = insertedPartId(value)

		if (id !== undefined) {
			const media = insertedMediaWritten(deck, id)
			const image = insertedImageWritten(deck, id)?.part

			reach.images.add(id)

			if (media !== undefined) nameIn(reach, key(media))
			if (image !== undefined) nameIn(reach, key(image))
		} else if (isHeldChart(value)) reach.charts.add(value.split("#")[0] ?? value)
		else if (isPartName(value)) nameIn(reach, key(value))

		return
	}

	if (typeof value !== "object" || value === null) return
	if (value instanceof Uint8Array) {
		reach.markup.add(value)

		return
	}
	if (ArrayBuffer.isView(value) || seen.has(value)) return

	seen.add(value)

	if (isRawPartValue(value)) {
		reach.names.add(key(value.name))

		if (isMarkup(value.contentType)) reach.markup.add(value.bytes)
		// Diagram data or a drawing with pictures of its own: an undo names it again, its relationships naming them (a
		// part's bytes come back, its relationships only with the part).
		if (
			(value.contentType === DIAGRAM_CONTENT_TYPES.data || value.contentType === DIAGRAM_CONTENT_TYPES.drawing) &&
			/:(?:embed|link)=["']/u.test(reach.markup.texts.at(-1) ?? "")
		)
			reach.held.add(key(value.name))
		if (value.rels !== undefined) reach.markup.add(value.rels)

		for (const name of value.absent ?? []) reach.names.add(key(name))

		return
	}

	// A diagram an insert op made, written by a save: a redo names those parts again.
	for (const part of insertedDiagramParts(deck, value)) nameIn(reach, key(part))

	// An inserted image (an op's, an undo's): the part a save wrote it to; its pixels are no names. It names no registry
	// id (a redo registers it again), but the steps that hold it name an image: 0, which no id is.
	if (isInsertedImage(value)) {
		const written = insertedImageWrittenFor(deck, value)?.part

		reach.images.add(0)

		if (written !== undefined) nameIn(reach, key(written))

		return
	}

	if (value instanceof Map) {
		for (const [k, v] of value) {
			visit(k, deck, reach, seen, depth + 1)
			visit(v, deck, reach, seen, depth + 1)
		}

		return
	}

	if (value instanceof Set || Array.isArray(value)) {
		for (const item of value as Iterable<unknown>) visit(item, deck, reach, seen, depth + 1)

		return
	}

	const record = value as Record<string, unknown>

	for (const name in record) {
		if (!Object.hasOwn(record, name)) continue

		const item = record[name]

		// An inserted image's registry id: the part a save wrote it to.
		if (name === "inserted" && typeof item === "number") {
			const written = insertedImageWritten(deck, item)?.part

			reach.images.add(item)

			if (written !== undefined) nameIn(reach, key(written))

			continue
		}

		if (item instanceof Uint8Array && BINARY_FIELDS.has(name)) continue
		// A source ref names the markup a shape or slide was read from, not a part it uses: only one the session holds
		// (re-read markup) is searched.
		if (name === "src" && isSourceRef(item)) {
			if (isRawPart(item.part)) nameIn(reach, key(item.part))

			continue
		}

		visit(item, deck, reach, seen, depth + 1)
	}
}

// The deck's parsed nodes, the held markup its frames name, and every step the history holds (and `retained`: steps
// the history may bring back).
function reachOf(
	session: EngineSession,
	heldMarkup: (name: string) => Uint8Array | undefined,
	history: DeckHistory | undefined,
	retained: readonly HistoryStep[] = []
): Reach {
	const deck = session.deck
	const reach = emptyReach()
	const seen = new WeakSet<object>()

	for (const node of deck.nodes.values()) visit(node, deck, reach, seen, 0)

	// Held markup (an edited diagram's data, a restored slide) named by the model; the package's own parts name what
	// they use by relationships (followed below), so only the session's are searched.
	for (const name of [...reach.names]) {
		const bytes = isRawPart(name) ? heldMarkup(name) : undefined

		if (bytes === undefined) continue

		reach.markup.add(bytes)
		reach.expanded.add(name)
	}

	// The history on its own (a step may hold objects the deck holds too: a deleted slide's copy of a frame): what it
	// names, whether or not the deck does.
	const steps: Reach = { ...emptyReach(), markup: reach.markup, images: reach.images, charts: reach.charts }
	const stepsSeen = new WeakSet<object>()

	const held = [...(history?.steps() ?? []), ...retained]
	// A redoable step's inverse is made again when it is redone: the parts it holds are not written back from it.
	const redoInverses: Reach = { ...steps, held: new Set() }
	const undoable = history?.depth.undo ?? 0

	held.forEach((step, at) => {
		visit(step.op, deck, steps, stepsSeen, 0)
		visit(step.lead, deck, steps, stepsSeen, 0)
		visit(step.inverse.ops, deck, at < undoable ? steps : redoInverses, stepsSeen, 0)
	})

	for (const name of steps.names) reach.names.add(name)
	for (const name of steps.held) reach.held.add(name)
	for (const name of steps.byName) {
		reach.byName.add(name)
		reach.history.add(name)
	}

	// Pending ids in held bytes name parts and inserted images.
	for (const text of reach.markup.texts)
		for (const match of text.matchAll(INSERTED_NAMES)) visit(`${INSERTED_PREFIX}${match[1] ?? ""}`, deck, reach, seen, 0)

	return reach
}

// The held markup a "raw:" name answers (pptx: the documents the session adopted; ODP holds none by name).
function heldMarkupOf(session: EngineSession): (name: string) => Uint8Array | undefined {
	const parts = pptxParts(session.deck)

	return name => parts?.document(`/${name}`)?.bytes ?? parts?.document(name)?.bytes
}

// The inserted images and chart versions nothing can name again let go of: neither the deck, nor a step the history
// holds (or may bring back), names them, by the same conservative search by name as the parts (held bytes included).
// Not while a save is in flight: its commit finds what it wrote among them. After a save committed, and once the
// history let go of steps that named any.
function pruneHeld(session: EngineSession, history: DeckHistory | undefined): void {
	const deck = session.deck

	if (history?.saving === true || (!holdsInsertedImages(deck) && !holdsChartVersions(deck))) return

	const retained = history?.retained() ?? []
	const reach = heldReach(session, history, retained)

	pruneInsertedImages(deck, reach.images)
	pruneChartVersions(
		deck,
		reach.charts,
		[...(history?.steps() ?? []), ...retained].flatMap(step => [
			step.op,
			...(step.lead === undefined ? [] : [step.lead]),
			...step.inverse.ops
		])
	)
}

// The registry ids and chart versions the deck and the history (and `retained`) name, held markup included.
function heldReach(session: EngineSession, history: DeckHistory | undefined, retained: readonly HistoryStep[]): Reach {
	const heldMarkup = heldMarkupOf(session)
	const reach = reachOf(session, heldMarkup, history, retained)
	const from = reach.markup.texts.length

	// Held markup only a step names (a deleted diagram's data, held as "raw:N" by the frame a delete's inverse holds):
	// searched for the registries only, the parts' prune plan judges the history's names on their own.
	for (const name of reach.history) {
		const bytes = isRawPart(name) && !reach.expanded.has(name) ? heldMarkup(name) : undefined

		if (bytes !== undefined) reach.markup.add(bytes)
	}

	for (const text of reach.markup.texts.slice(from))
		for (const match of text.matchAll(INSERTED_NAMES)) reach.images.add(Number(match[1] ?? ""))
	// Version names in held bytes (a chart frame's copy).
	for (const text of reach.markup.texts) for (const match of text.matchAll(/chart:(\d+)/gu)) reach.charts.add(`chart:${match[1] ?? ""}`)

	return reach
}

// What names the aliases a committed save left the parts of out (picture.ts dropWrittenImages): the deck and the
// history as they are at the commit, the parts their held restores bring back, and the images their ops carry.
function stillNamed(session: EngineSession, history: DeckHistory | undefined): StillNamed {
	const back: string[] = []
	const carried = new Map<number, InsertedImage>()
	const retained = history?.retained() ?? []
	const steps = [...(history?.steps() ?? []), ...retained]
	const visitOp = (op: DeckOp): void => {
		if (op.family === "batch") {
			for (const each of op.ops) visitOp(each)

			return
		}

		const images =
			op.family === "shape" && op.kind === "paste"
				? (op.images ?? [])
				: op.family === "shape" && op.kind === "duplicate"
					? (op.carried?.images ?? [])
					: op.family === "slide" && op.kind === "restore"
						? op.slides.flatMap(slide => {
								for (const part of slide.parts) back.push(part.name)

								return slide.images ?? []
							})
						: []

		for (const { id, image } of images) if (!carried.has(id)) carried.set(id, image)
	}

	for (const step of steps) for (const op of [step.op, ...(step.lead === undefined ? [] : [step.lead]), ...step.inverse.ops]) visitOp(op)

	return { named: heldReach(session, history, retained).images, back, carried }
}

// The inserted images (registry ids) `values` name, by the prune's own search: fills, pending ids in held bytes, and in
// the held markup they name ("raw:N", a diagram's data). What a cut's slides take along: once the history lets go of
// their delete, nothing the prune searches names them, and a paste of the cut names them again.
export function insertedImagesNamed(session: EngineSession, values: readonly unknown[]): number[] {
	const deck = session.deck
	const reach = emptyReach()
	const seen = new WeakSet<object>()
	const heldMarkup = heldMarkupOf(session)

	for (const value of values) visit(value, deck, reach, seen, 0)

	for (const name of reach.names) {
		const bytes = isRawPart(name) ? heldMarkup(name) : undefined

		if (bytes !== undefined) reach.markup.add(bytes)
	}

	for (const text of reach.markup.texts) for (const match of text.matchAll(INSERTED_NAMES)) reach.images.add(Number(match[1] ?? ""))

	return [...reach.images].filter(id => id > 0)
}

// After a committed save (its writes made aliases and homes): what nothing names any more is let go of.
export function pruneCommitted(session: EngineSession): void {
	pruneHeld(session, saveHistoryOf(session.deck)?.steps)
}

// Steps the history let go of for good: when any named an inserted image or a chart version, what nothing names any
// more is let go of (a step that named none cannot have held the last name of one).
export function pruneReleased(session: EngineSession, history: DeckHistory, released: readonly HistoryStep[]): void {
	const deck = session.deck
	const opc = pptxParts(deck)?.opc

	// A part a deleted slide was held with, the only bytes of it left (a save on its way may leave out one the package has).
	if (opc !== undefined && hasReleasedMedia(deck))
		handOnParts(
			deck,
			released
				.flatMap(step => [step.op, ...step.inverse.ops].flatMap(restoredParts))
				.filter(part => history.saving || !opc.has(part.name))
		)

	if (history.saving || (!holdsInsertedImages(deck) && !holdsChartVersions(deck))) return

	const reach = emptyReach()
	const seen = new WeakSet<object>()

	for (const step of released) {
		visit(step.op, deck, reach, seen, 0)
		visit(step.lead, deck, reach, seen, 0)
		visit(step.inverse.ops, deck, reach, seen, 0)
	}

	const names = (): boolean =>
		reach.images.size > 0 ||
		reach.charts.size > 0 ||
		reach.markup.texts.some(text => text.includes(INSERTED_PREFIX) || /chart:\d/u.test(text))

	if (names()) {
		pruneHeld(session, history)

		return
	}

	// Held markup the steps name ("raw:N": a deleted diagram's data, its pictures pending ids): a step whose last name
	// of an image was there let go of it too.
	const heldMarkup = heldMarkupOf(session)
	let added = false

	for (const name of reach.names) {
		const bytes = isRawPart(name) ? heldMarkup(name) : undefined

		if (bytes === undefined) continue

		reach.markup.add(bytes)
		added = true
	}

	if (added && names()) pruneHeld(session, history)
}

function candidates(deck: Deck, has: (name: string) => boolean): string[] {
	return [...(authored.get(deck) ?? [])].filter(has)
}

// The entries (zip names) the next save of `session` leaves out.
export async function prunableEntries(session: EngineSession): Promise<string[]> {
	const deck = session.deck

	if ((authored.get(deck)?.size ?? 0) === 0) return []

	const history = sessionEdits(session).history

	return deck.format === "odp" ? prunableOdp(session, history) : (await judgePptx(session, history)).prune
}

// What the next save of `session` does with the parts its saves authored: those it leaves out, and those a step the
// history holds names by name (pptx; not a held part's own, whose bytes an undo writes back), which it keeps even where
// a removed slide was their only referrer (a later save leaves them out once nothing can).
// `dropped`: the save's changes can have let media go (restoredMedia.ts mediaDropped); only then, or while media are
// held for an undo, is the history's markup searched for what it names.
export async function prunePlan(
	session: EngineSession,
	saving?: DeckHistory,
	dropped = false
): Promise<{ readonly prune: string[]; readonly keep: string[]; readonly hold: string[] | undefined; readonly own?: string[] }> {
	const deck = session.deck
	const made = (authored.get(deck)?.size ?? 0) > 0
	// The edit engine's history, when it is the one the save keeps (never made here: making it would take the deck as
	// it is now as saved).
	const history = saving ?? (made ? sessionEdits(session).history : undefined)

	if (deck.format === "odp") {
		// The entries the markup a step holds names (a deleted picture an undo puts back), and that of what an undo has put
		// back since the last save: kept for it when a save lets them go (core/odp/write/save.ts).
		const named = history === undefined || (!dropped && !hasHeldOdpMedia(deck)) ? undefined : heldMarkupNames(deck, history)

		if (named !== undefined) keepHeldOdpMedia(deck, named)

		return {
			prune: made ? prunableOdp(session, history) : [],
			keep: named === undefined ? [] : [...named],
			hold: [],
			own: [...(authored.get(deck) ?? [])]
		}
	}
	// The history unknown (no edit session the save keeps): nothing to leave out, and what the session holds unknown.
	if (history === undefined) return { prune: [], keep: [], hold: undefined }
	// Nothing authored and no step held: nothing to leave out, keep or hold.
	if (!made && history.steps().length === 0) {
		keepReleasedMedia(deck, new Map())

		return { prune: [], keep: [], hold: [] }
	}

	return judgePptx(session, history, dropped || hasReleasedMedia(deck))
}

const HREF = /\sxlink:href="([^"]+)"/gu
// What held markup names, read once per held bytes (a step keeps its bytes for its life).
const namedByHeld = new WeakMap<Uint8Array, readonly string[]>()

function namedIn(bytes: Uint8Array, pattern: RegExp, normal: (name: string) => string): readonly string[] {
	let names = namedByHeld.get(bytes)

	if (names === undefined) {
		names = [...decodeUtf8(bytes, 0, bytes.length).matchAll(pattern)].map(match => normal(match[1] ?? ""))
		namedByHeld.set(bytes, names)
	}

	return names
}

// The entry an href names (an object's by its folder's name, with or without a slash after it).
function hrefEntry(href: string): string {
	return href.replace(/^\.\//u, "").replace(/\/$/u, "")
}

// The entries the markup the history holds names by href (ODP: a deleted shape's, a page's, a pasted one's), and the held
// markup the deck's own pages and shapes, and those the history holds, are read from: an edit after the undo that put one
// back drops the step holding it, and a later delete holds its slide or group without it. That markup, and a body an undo
// puts back, names some through an automatic style (a bullet's picture, a page's sound). A slide's effects name their
// sounds in its timing.
function heldMarkupNames(deck: Deck, history: DeckHistory): Set<string> {
	const out = new Set<string>()
	const add = (bytes: Uint8Array | undefined): void => {
		if (bytes !== undefined) for (const name of namedIn(bytes, HREF, hrefEntry)) out.add(name)
	}
	const parts = odpParts(deck)
	const source = parts === undefined ? undefined : odpWriteSource(parts)
	const addSource = (src: SourceRef | undefined): void => {
		if (src?.format === "odp" && isRawPart(src.part)) add(source?.fragmentOf(src)?.document.bytes)
	}
	const addShapes = (shapes: readonly ShapeNode[]): void => {
		forEachShape(shapes, shape => {
			addSource(shape.src)
		})
	}
	const addTiming = (timing: TimingTree | undefined): void => {
		if (timing === undefined) return

		for (const raw of heldTimingMarkup(timing)) add(raw)
		for (const href of timingSoundHrefs(timing)) out.add(hrefEntry(href))
	}
	const addNode = (node: SlideNode): void => {
		addSource(node.src)
		addShapes(node.shapes)
		addTiming(node.timing)
	}
	const addPasted = ({ raw, shape, members }: PastedShape): void => {
		add(raw)
		if (shape !== undefined) addShapes([shape])
		for (const member of members ?? []) addPasted(member)
	}
	const visit = (op: DeckOp): void => {
		if (op.family === "batch") for (const each of op.ops) visit(each)
		else if (op.family === "shape") {
			if (op.kind === "insert" || op.kind === "restore") add(op.raw)
			if (op.kind === "insert") addShapes([op.shape])
			else if (op.kind === "paste") for (const pasted of op.shapes) addPasted(pasted)
			else if (op.kind === "duplicate") for (const pasted of op.carried?.shapes ?? []) addPasted(pasted)
		} else if (op.family === "slide" && op.kind === "restore")
			for (const slide of op.slides) {
				for (const part of slide.parts) add(part.bytes)
				for (const node of slide.nodes ?? []) addNode(node)
			}
		else if (op.family === "design") for (const page of heldPageMarkup(op)) add(page)
		else if (op.family === "transition" && op.kind === "set") for (const page of op.raws ?? []) add(page)
		else if (op.family === "timing" && op.kind === "setTiming") addTiming(op.timing)
	}

	for (const step of history.steps()) for (const op of [step.op, ...step.inverse.ops]) visit(op)
	for (const node of deck.nodes.values()) addNode(node)

	// Which style a held body needs is not told apart: every one of the content (what is before its first page) and every
	// one a save retired counts. Only what a save lets go of is ever held.
	if (source !== undefined && history.steps().length > 0) {
		const { bytes, pages } = source.parts.content

		for (const styles of [decodeUtf8(bytes, 0, pages[0]?.start ?? bytes.length), ...source.retired.values()])
			for (const [, href = ""] of styles.matchAll(HREF)) out.add(hrefEntry(href))
	}

	return out
}

// A diagram frame names its parts by dgm:relIds r:dm, r:lo, r:qs and r:cs.
const RELATIONSHIP_ID = /\s[\w.-]+:(?:id|embed|link|pict|dm|lo|qs|cs)=["']([^"']+)["']/gu

// The part names a step of the history can bring a deleted slide or layout back under: those of its restores.
function restoredNames(history: DeckHistory): Map<SlideRef, Set<string>> {
	const out = new Map<SlideRef, Set<string>>()
	const add = (ref: SlideRef, name: string | undefined): void => {
		if (name === undefined || name === "") return

		const names = out.get(ref)

		if (names === undefined) out.set(ref, new Set([name]))
		else names.add(name)
	}
	const visit = (op: DeckOp): void => {
		if (op.family === "batch") for (const each of op.ops) visit(each)
		else if (op.family !== "slide") return
		else if (op.kind === "restore")
			for (const slide of op.slides) {
				add(slide.ref, slide.parts[0]?.name)
				add(slide.ref, slide.nodes?.[0]?.part)
			}
		else if (op.kind === "restoreLayout") {
			add(op.layout.ref, op.parts[0]?.name)
			add(op.layout.ref, op.layout.part)
		}
	}

	for (const step of history.steps()) for (const op of [step.op, ...step.inverse.ops]) visit(op)

	return out
}

// The held markup (raw parts) `shapes` and their members read from.
export function heldSources(shapes: readonly ShapeNode[], into = new Set<string>()): Set<string> {
	for (const { src, children } of shapes) {
		if (src?.format === "pptx" && isRawPart(src.part)) into.add(src.part)
		if (children !== undefined) heldSources(children, into)
	}

	return into
}

function named(raw: Uint8Array): readonly string[] {
	return namedIn(raw, RELATIONSHIP_ID, id => id)
}

function timingIds(timing: TimingTree): string[] {
	return [...heldTimingMarkup(timing).flatMap(named), ...timingSoundIds(timing)]
}

// The relationship ids the background, transition and timing of `node` name, held as markup.
export function slideMarkupIds({ background, transition, timing }: SlideNode): string[] {
	return [
		...[
			background === undefined ? undefined : backgroundRaw(background),
			transition === undefined ? undefined : transitionRaw(transition)
		].flatMap(raw => (raw === undefined ? [] : named(raw))),
		...(timing === undefined ? [] : timingIds(timing))
	]
}

// The relationship ids the shapes the history holds as markup (a deleted shape an undo puts back) name, by the part
// key of the slide they go back into (each name a slide deleted since had), and those the shapes read from held markup
// name that their slide's part does not relate (`related`): put there by a paste or an undo no save wrote yet. The
// backgrounds, transitions and timings held as markup count the same way, and so does what a slide deleted since showed, for what
// is held for it.
// A deleted slide or layout is held without the media others showed then: what its parts relate them by is held too
// (those of one op within the budget its delete had, SHARED_SHARE), so the last to show them leaves their bytes.
function heldShapeIds(
	deck: Deck,
	history: DeckHistory,
	sizeOf: (part: string) => number | undefined,
	related: (part: string, id: string) => boolean,
	bytesOf: (part: string) => Uint8Array | undefined
): Map<string, Set<string>> {
	const out = new Map<string, Set<string>>()
	const restored = restoredNames(history)
	const add = (part: string, ids: Iterable<string>): void => {
		const held = out.get(key(part)) ?? new Set<string>()

		for (const id of ids) held.add(id)

		out.set(key(part), held)
	}
	const note = (slide: SlideRef, ids: readonly string[]): void => {
		const names = new Set(restored.get(slide))
		const part = deck.nodes.get(slide)?.part

		if (part !== undefined) names.add(part)

		for (const name of names) add(name, ids)
	}
	// The ids the held markup of `shapes` names.
	const namedBy = (shapes: readonly ShapeNode[]): string[] =>
		[...heldSources(shapes)].flatMap(source => {
			const bytes = bytesOf(source)

			return bytes === undefined ? [] : named(bytes)
		})
	// The ids held for the drawings a slide's diagrams show again, which their data alone names.
	const drawingIds = (node: SlideNode): string[] => {
		const shown = new Set<string>()
		const show = (shapes: readonly ShapeNode[]): void => {
			for (const { frame, children } of shapes) {
				if (frame?.kind === "smartart" && frame.drawing !== undefined) shown.add(key(frame.drawing))
				if (children !== undefined) show(children)
			}
		}

		show(node.shapes)

		return shown.size === 0
			? []
			: [...heldRelationships(deck, node.part)]
					.filter(([, { name, external }]) => !external && shown.has(key(name)))
					.map(([id]) => id)
	}
	const noteDeleted = (slide: SlideRef, nodes: readonly SlideNode[]): void => {
		for (const [at, node] of nodes.entries()) {
			const ids = [...namedBy(node.shapes), ...slideMarkupIds(node)]

			if (ids.length === 0) continue

			for (const name of new Set([node.part, ...(at === 0 ? (restored.get(slide) ?? []) : [])])) {
				const held = heldRelationships(deck, name)

				add(
					name,
					ids.filter(id => held.has(id))
				)
			}
		}
	}
	const noteMissing = (op: DeckOp): void => {
		const related = missingHeldMedia(restoredParts(op))
		const missing = related.filter(({ name }) => sizeOf(name) !== undefined)

		// One gone since stays held (a copy may have been written without a relationship its markup does not name).
		for (const { owner, id, name } of related)
			if (sizeOf(name) === undefined && heldRelationships(deck, owner).has(id)) add(owner, [id])

		const sizes = new Map(missing.map(({ name }) => [key(name), sizeOf(name) ?? 0]))

		if ([...sizes.values()].reduce((sum, size) => sum + size, 0) > history.limits.maxBytes / SHARED_SHARE) return

		for (const { owner, id, type, name } of missing) {
			if (!heldRelationships(deck, owner).has(id)) carryRelationship(deck, owner, id, { type, target: name })

			add(owner, [id])
		}
	}
	const visit = (op: DeckOp): void => {
		if (op.family === "batch") {
			for (const each of op.ops) visit(each)

			return
		}

		if (op.family === "slide") {
			noteMissing(op)

			if (op.kind === "restore") for (const { ref, nodes } of op.slides) noteDeleted(ref, nodes ?? [])
			else if (op.kind === "restoreLayout") noteDeleted(op.layout.ref, [op.layout])

			return
		}

		if (op.family === "timing") {
			if (op.kind === "setTiming" && op.timing !== undefined) note(op.slide, timingIds(op.timing))

			return
		}

		if (op.family === "design" || op.family === "transition") {
			if ((op.kind !== "setBackground" && op.kind !== "set") || op.slides === "all") return

			for (const [at, slide] of op.slides.entries()) {
				const raw = op.raws?.[at]

				if (raw !== undefined) note(slide, named(raw))
			}

			return
		}

		// A body put back with the markup of its shape or cell.
		if (op.family === "text" || op.family === "table") {
			if ((op.kind === "setText" || op.kind === "setCellText") && op.raw !== undefined) note(op.target.slide, named(op.raw))

			return
		}

		if (op.family !== "shape") return

		// A paste's markup names the relationships it carried to its slide.
		if (op.kind === "paste" || op.kind === "duplicate") {
			for (const shape of (op.kind === "paste" ? op.shapes : op.carried?.shapes) ?? [])
				if (shape.raw !== undefined) note(op.slide, named(shape.raw))

			return
		}

		if (op.kind !== "insert" && op.kind !== "restore") return
		if (op.raw !== undefined) note(op.kind === "insert" ? op.slide : op.target.slide, named(op.raw))
		// A shape an undo put into a group is no part of the group's own markup: what the one it was read from names.
		if (op.kind === "insert") note(op.slide, namedBy([op.shape]))
	}

	for (const step of history.steps()) for (const op of [step.op, ...step.inverse.ops]) visit(op)

	for (const node of deck.nodes.values()) {
		const ids = [...namedBy(node.shapes), ...slideMarkupIds(node), ...drawingIds(node)].filter(id => !related(node.part, id))

		if (ids.length > 0) add(node.part, ids)
	}

	return out
}

function prunableOdp(session: EngineSession, history: DeckHistory | undefined): string[] {
	const parts = odpParts(session.deck)

	if (parts === undefined) return []

	const entries = new Map(parts.odf.archive.entries.map(entry => [key(entry.name), entry.name]))
	const list = candidates(session.deck, name => entries.has(name))

	if (list.length === 0) return []

	const reach = reachOf(session, () => undefined, history)
	return list.filter(name => !reach.names.has(name) && !reach.markup.names(name)).map(name => entries.get(name) as string)
}

// Every package relationship by source part key (cached per package once read).
interface Related {
	readonly id: string
	readonly target: string
}

const relationshipIndexes = new WeakMap<object, Promise<Map<string, Related[]>>>()

function relationshipIndex(session: EngineSession): Promise<Map<string, Related[]>> {
	const parts = pptxParts(session.deck)
	const pkg = session.package

	if (parts === undefined) return Promise.resolve(new Map())

	let index = relationshipIndexes.get(pkg)

	if (index === undefined) {
		const reading = (async () => {
			const out = new Map<string, Related[]>()

			for (const entry of parts.opc.entries()) {
				const match = /^(.*?)_rels\/([^/]*)\.rels$/iu.exec(entry.name)

				if (match === null) continue

				const source = `${match[1] ?? ""}${match[2] ?? ""}`

				if (source === "") continue

				const relationships = await parts.opc.relationships(source)

				out.set(
					key(source),
					relationships.all.flatMap(relationship =>
						relationship.external || relationship.partName === undefined
							? []
							: [{ id: relationship.id, target: key(relationship.partName) }]
					)
				)
			}

			return out
		})()

		index = reading
		relationshipIndexes.set(pkg, reading)
		reading.catch(() => {
			if (relationshipIndexes.get(pkg) === reading) relationshipIndexes.delete(pkg)
		})
	}

	return index
}

const DIAGRAM_DATA = /^ppt\/diagrams\/[^/]+\.xml$/u
const DRAWING_IDS = /\brelId=["']([^"']+)["']/gu

// The drawings a diagram data part names, through the slides that relate it.
async function drawingsOf(parts: NonNullable<ReturnType<typeof pptxParts>>, name: string, slides: readonly string[]): Promise<string[]> {
	const document = parts.document(`/${name}`)
	const bytes = document?.bytes ?? (parts.opc.has(name) ? await parts.opc.read(name) : undefined)

	if (bytes === undefined) return []

	const ids = [...decodeUtf8(bytes, 0, bytes.length).matchAll(DRAWING_IDS)].map(match => match[1] ?? "").filter(id => id !== "")
	const out: string[] = []

	for (const slide of slides) {
		const relationships = await parts.opc.relationships(slide)

		for (const id of ids) {
			const target = relationships.byId(id)?.partName

			if (target !== undefined) out.push(key(target))
		}
	}

	return out
}

// Whether an attribute of `document` names relationship `id` anywhere but in a shape of its tree whose id is not
// `kept` (one the model dropped).
function namedOutsideDropped(document: XmlDocument, id: string, kept: ReadonlySet<number>): boolean {
	for (let node = 0; node < document.count; node++) {
		if (document.kinds[node] !== NodeKind.Element) continue
		// Attributes that cannot be read keep what they may name.
		if (document.isMalformed(node)) return true
		if (document.attributeSpans(node).length === 0) continue
		if (!document.attributes(node).some(attribute => attribute.value === id && attribute.name.includes(":"))) continue

		let shape = node

		while (shape >= 0 && document.parent(shape) >= 0 && document.localName(document.parent(shape)) !== "spTree")
			shape = document.parent(shape)

		const tree = shape < 0 ? -1 : document.parent(shape)

		if (tree < 0 || document.localName(tree) !== "spTree") return true
		const shapeId = cNvPrId(document, shape)

		// A shape the model cannot tell by its id (an mc:AlternateContent at the top) keeps what it names.
		if (shapeId === undefined || kept.has(Number(shapeId))) return true
	}

	return false
}

// The id of a shape element's own non-visual properties (p:nvSpPr/p:cNvPr and its kin, the first one in it).
function cNvPrId(document: XmlDocument, shape: number): string | undefined {
	for (let child = document.firstChild(shape); child >= 0; child = document.nextSibling(child)) {
		if (document.kinds[child] !== NodeKind.Element || !document.localName(child).startsWith("nv")) continue

		for (let inner = document.firstChild(child); inner >= 0; inner = document.nextSibling(inner))
			if (document.kinds[inner] === NodeKind.Element && document.localName(inner) === "cNvPr") return document.attribute(inner, "id")
	}

	return undefined
}

async function judgePptx(
	session: EngineSession,
	history: DeckHistory | undefined,
	// Media may go with this save or are held for an undo (prunePlan).
	media = false
): Promise<{ prune: string[]; keep: string[]; hold: string[] }> {
	const parts = pptxParts(session.deck)

	if (parts === undefined) return { prune: [], keep: [], hold: [] }

	const entries = new Map([...parts.opc.entries()].map(entry => [key(entry.name), entry.name]))
	const list = candidates(session.deck, name => entries.has(name))

	const index = await relationshipIndex(session)
	const reach = reachOf(session, name => parts.document(`/${name}`)?.bytes ?? parts.document(name)?.bytes, history)
	const heldIds =
		history === undefined || !media
			? new Map<string, Set<string>>()
			: heldShapeIds(
					session.deck,
					history,
					part => parts.opc.entry(part)?.uncompressedSize,
					(part, id) => index.get(key(part))?.some(related => related.id === id) === true,
					name => parts.document(name)?.bytes
				)

	// What a deleted shape the history holds relates: a save that lets it go keeps its bytes for the undo. So it does for
	// the diagram parts a step names, and those a frame an undo or a redo put back names while the package lacks them.
	if (media)
		keepReleasedMedia(session.deck, heldIds, new Set([...reach.history, ...[...reach.byName].filter(name => !entries.has(name))]))

	// A released part left in the package unread (a medium, a part over DEFLATE_HELD) the slide no longer relates: the
	// records that survived for the held markup name it by relationship id (an action sound, an embedded object), so
	// it stays in use until no step does.
	const released: string[] = []

	for (const owner of heldIds.keys())
		for (const relationship of heldRelationships(session.deck, owner).values()) {
			const name = key(relationship.name)

			if (relationship.external || !entries.has(name)) continue

			released.push(name)
			reach.history.add(name)
		}

	for (const [owner, ids] of heldIds)
		for (const related of index.get(owner) ?? []) if (ids.has(related.id)) reach.history.add(related.target)
	// What the parts reached relate in turn: a node's own relationships may be dead (a replaced picture's), so only
	// parts reached by name lead on, never the nodes that relate them.
	const nodeParts = new Set([...session.deck.nodes.values()].map(node => key(node.part)))
	const live = new Set<string>()
	const referrers = new Map<string, string[]>()

	for (const [source, targets] of index)
		for (const { target } of targets) {
			const list = referrers.get(target)

			if (list === undefined) referrers.set(target, [source])
			else list.push(source)
		}

	// A node's markup as the package has it names the part (a relationship id of its own): whatever the model reads
	// of it (a picture the reader keeps unmodelled, a slide an undo restored), it is in use; unless only shapes of its
	// tree the model no longer has name it (a picture inserted, saved and undone: the save writes the slide without it).
	const markup = new Map<string, string>()
	const nodesByPart = new Map([...session.deck.nodes.values()].map(node => [key(node.part), node]))
	const namedByMarkup = async (source: string, target: string): Promise<boolean> => {
		let text = markup.get(source)
		const document = parts.document(`/${entries.get(source) ?? source}`)

		if (text === undefined) {
			const bytes = document?.bytes ?? (await read(entries.get(source)))

			text = bytes === undefined ? "" : decodeUtf8(bytes, 0, bytes.length)
			markup.set(source, text)
		}

		const whole = text
		const ids = (index.get(source) ?? []).filter(related => related.target === target && namesId(whole, related.id))
		const node = nodesByPart.get(source)

		if (ids.length === 0 || document === undefined || node === undefined) return ids.length > 0

		const kept = new Set(node.shapes.map(shape => shape.sourceId ?? shape.id))

		return ids.some(related => namedOutsideDropped(document, related.id, kept))
	}
	const read = async (name: string | undefined): Promise<Uint8Array | undefined> =>
		name !== undefined && parts.opc.has(name) ? parts.opc.read(name) : undefined

	// Everything the parts kept relate, a diagram's data its drawing included.
	const spreadInto = async (into: Set<string>, queue: string[]): Promise<void> => {
		for (let at = 0; at < queue.length; at++) {
			const name = queue[at] as string

			if (into.has(name) || nodeParts.has(name)) continue

			into.add(name)

			for (const { target } of index.get(name) ?? []) if (!into.has(target)) queue.push(target)

			// A diagram's data names its drawing by a relationship of the slide (dsp:dataModelExt@relId).
			if (DIAGRAM_DATA.test(name))
				for (const drawing of await drawingsOf(parts, name, referrers.get(name) ?? [])) if (!into.has(drawing)) queue.push(drawing)
		}
	}
	const spread = (queue: string[]): Promise<void> => spreadInto(live, queue)

	// Held data with pictures of its own names them through its package part's relationships (the writer relates them
	// from the data it writes): what that part relates is in use, not the part itself.
	const owned: string[] = []

	for (const name of reach.names) {
		if (!isRawPart(name)) continue

		const owner = diagramRelationshipOwner(session.deck, name)

		if (owner !== undefined) for (const { target } of index.get(key(owner)) ?? []) owned.push(target)
		for (const target of diagramRelationshipTargets(session.deck, name)?.values() ?? []) owned.push(key(target))
	}

	const pictures = new Set<string>()

	// Held data the deck's frames name, or a step the history holds writes back, names its pictures through the package
	// part it was read from (or the targets read for it): a removal never takes those while it is named.
	for (const name of new Set([...reach.held, ...[...reach.names].filter(isRawPart)])) {
		// A package part the step writes back keeps its own relationships; held bytes keep their owner's.
		const owner = isRawPart(name) ? diagramRelationshipOwner(session.deck, name) : name

		if (owner !== undefined) {
			for (const { target } of index.get(key(owner)) ?? []) pictures.add(target)
			for (const target of diagramOwnerTargets(session.deck, owner)?.values() ?? []) pictures.add(key(target))
		}
		for (const target of diagramRelationshipTargets(session.deck, name)?.values() ?? []) pictures.add(key(target))
	}

	// And the package pictures held diagram data names by pending ids (an edit's data, a copy's of it).
	for (const text of reach.markup.texts) for (const match of text.matchAll(/"(part:[^"]+)"/gu)) pictures.add(key(match[1] ?? ""))

	await spread([...[...reach.names].filter(name => entries.has(name) && !nodeParts.has(name)), ...owned, ...pictures, ...released])

	const roots = new Set(list.filter(name => !live.has(name)))
	const named = [...roots].filter(name => reach.markup.names(name))

	// Parts named by held text keep what they relate and, for a diagram's data, its drawing: with those reached by
	// name, what the session can name again.
	await spread(named)

	// What only the history can name again (with what it relates): kept even where a removed slide took it.
	const recalled = new Set<string>()

	await spreadInto(
		recalled,
		[...reach.history].filter(name => entries.has(name) && !nodeParts.has(name))
	)

	const reached = list.filter(name => recalled.has(name))
	// Any package part a step the history holds names, or writes diagram data back into (whose relationships name its
	// pictures), with what it relates: a save never lets go of one.
	const kept = new Set<string>()

	await spreadInto(
		kept,
		[...reach.history, ...reach.held].filter(name => entries.has(name) && !nodeParts.has(name))
	)

	const hold = [...kept].filter(name => entries.has(name)).map(name => entries.get(name) as string)
	const pictured = [...pictures].filter(name => entries.has(name)).map(name => entries.get(name) as string)

	if (list.length === 0) return { prune: [], keep: pictured, hold }

	const marked: string[] = []

	for (const name of roots)
		if (!live.has(name))
			for (const source of referrers.get(name) ?? [])
				if (nodeParts.has(source) && (await namedByMarkup(source, name))) {
					marked.push(name)

					break
				}

	// Parts a slide's markup names (as the package has it) stay, with what they relate.
	await spread(marked)

	for (const name of live) roots.delete(name)
	// Nor does one a step can bring back by the relationship its slide has still.
	for (const name of recalled) roots.delete(name)

	// A part related from anything but a parsed node or another part left out stays (its referrer is not judged here).
	for (let changed = true; changed;) {
		changed = false

		for (const name of roots) {
			if ((referrers.get(name) ?? []).every(source => nodeParts.has(source) || roots.has(source))) continue

			roots.delete(name)
			changed = true
		}
	}

	return {
		prune: [...roots].map(name => entries.get(name) as string),
		keep: [...reached.map(name => entries.get(name) as string), ...pictured],
		hold
	}
}
