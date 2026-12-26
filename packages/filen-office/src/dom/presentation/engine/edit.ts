import { prepareOdpPictureOp } from "../../../core/odp/write/emit/picture"
import { prepareChartOp, type ChartPartSource } from "../../../core/presentation/edit/apply/chart"
import { gluedIds } from "../../../core/presentation/edit/apply/connectors"
import { clearDormantNotes, dormantNotesOfBody, dormantNotesOfOrigin, setDormantNotes } from "./dormantNotes"
import { notesTarget } from "../../../core/presentation/notes"
import {
	PART_CONTENT_TYPES,
	RELATIONSHIP_TYPES,
	carriedPart,
	leavesDeck,
	findHeldParts,
	heldPartBytes,
	heldRelationships,
	holdPartBytes,
	modelName,
	issuedPartNames,
	releasedMediaBytes,
	relationshipsPartBytes
} from "../../../core/pptx/write/parts"
import { isIssuedName, noteIssuedNames } from "../../../core/presentation/issuedNames"
import { sameBytes } from "../../../core/docx/write/bytes"
import { resolvePath, structuralPath, visitSources } from "../../../core/pptx/sourcePath"
import { carryRelationships, copyHeldRelationships, namedRelationshipIds, withHeldRelationships } from "../../../core/pptx/write/carry"
import { importedSlideParts } from "../../../core/pptx/write/importSlide"
import { notesBoxOf, prepareReview } from "./review"
import { duplicateCarried } from "./clip"
import { proveOdpSlide } from "../../../core/odp/write/proof"
import { odpSourceReading } from "../../../core/odp/write/session"
import { odpWriteSource } from "../../../core/odp/write/source"
import { encodeUtf8, escapeAttribute, parseXml, type XmlDocument } from "../../../core/xml/index"
import { crc32, parseRelationships, partKey, relationshipsPartName, Relationships } from "../../../core/opc/index"
import type { PptxParts } from "../../../core/pptx/package"
import { fillOf, heldEffects, readLine, type ReadContext } from "../../../core/pptx/read/drawing"
import { readSlidePart } from "../../../core/pptx/read/slide"
import { G, P_MAIN, partReader, type PartReader } from "../../../core/pptx/read/xml"
import { sourcePictureFill } from "../../../core/pptx/write/emit/picture"
import { DeckTally } from "../../../core/presentation/budget"
import { inheritLevels } from "../../../core/presentation/inherit"
import { renumberedSlides } from "../../../core/presentation/slideNumbers"
import {
	applyAll,
	applyOp,
	heldBytesOf,
	opTouches,
	type DeckChanges,
	type Dirt,
	type Inverse,
	type Touch
} from "../../../core/presentation/edit/apply"
import type { PictureReading } from "../../../core/presentation/edit/apply/picture"
import { keepsMasterBoxes } from "../../../core/presentation/edit/apply/shape"
import {
	deckDefinitionType,
	diagramPartsOf,
	diagramPicturePartsOf,
	type SmartArtSourceReading
} from "../../../core/presentation/edit/apply/smartart"
import {
	footerAlike,
	footerCandidates,
	jumpTouches,
	overlayNode,
	rebindEpoch,
	revivedJumps,
	type SlideSourceReading
} from "../../../core/presentation/edit/apply/slide"
import {
	designInfo,
	designLayouts,
	foreignDesignPart,
	judgesEverySlide,
	predictedDesignTouches,
	predictedSizeTouches,
	type DesignReading
} from "../../../core/presentation/edit/apply/design"
import type { ComparingReading } from "../../../core/presentation/edit/apply/table"
import { inheritedDeclarations } from "../../../core/presentation/edit/canonical"
import { deckChanges, deckFingerprints, findShape, fingerprintTouches, orderKey, sameDigest } from "../../../core/presentation/edit/changes"
import {
	DeckHistory,
	opBytesOf,
	type HistoryStep,
	touchKey,
	UNKNOWN_FINGERPRINT,
	type Fingerprint,
	type FingerprintOf,
	type TouchKey
} from "../../../core/presentation/edit/history"
import {
	jumpsTo,
	OWNED_KINDS,
	partRemoval,
	planDelete,
	type PartOf,
	type PartReference,
	type ReferenceFacts
} from "../../../core/presentation/edit/integrity"
import { odpOpRefusal } from "../../../core/presentation/edit/odpRefusal"
import {
	heldNamesIn,
	isRawPart,
	RAW_PART_PREFIX,
	restoredParts,
	type DeckOp,
	type OpOf,
	type RawPart
} from "../../../core/presentation/edit/ops"
import { isMovable, proveSlide, type EmitFunction, type ProofTally } from "../../../core/presentation/edit/proof"
import { holdingGroups } from "../../../core/presentation/groupSpace"
import { nextShapeId } from "../../../core/presentation/ids"
import { sliceClock, type Slicing } from "../../../core/slicing"
import {
	PresentationError,
	refused,
	slideRef,
	slideViewAids,
	type Deck,
	type Refused,
	type ShapeNode,
	type ShapeRef,
	type SlideNode,
	type SlideRef,
	type SourceRef
} from "../../../core/presentation/model"
import type { TextSeed } from "../../../core/presentation/output"
import type { CallContext, EditCapability, EngineSession } from "../engine"
import type { BodyGone, CommandResult } from "../protocol"
import type { RefusedEdits } from "../refusedEdits"
import { bindSaveHistory, deckTurn, saveHistoryOf, type SaveHistory } from "../save"
import { heldSources, pruneReleased, slideMarkupIds } from "../prune"
import { isFlatOdpDeck, odpParts } from "./open/odp"
import type { OdpParts } from "../../../core/odp/read/document"
import { pptxParts } from "./open/pptx"
import { pinSlides, useSlide } from "./residency"
import { forgetThumbnailStamps } from "./thumbs"
import { autofitOp, textSeedOf } from "./text"
import { isRefused } from "../../../core/presentation/refusal"

// The edit capability: commands, undo and redo over the session's model, with the deck history (edit/history.ts).
// Before an op applies, every node it touches is parsed and its slide proved once (proof gate 1); the history
// records each step with what it touched before and after, so dirtiness is recomputed (edit/changes.ts). Commands
// run one at a time per session; the save capability runs its snapshot through the same queue (sessionEdits), so a
// snapshot never interleaves with an op.
//
// Source markup an inverse holds is read back as the deck's reader reads it, into documents the session keeps
// under "raw:" names: a shape's or slide's `src` names one after a save's rebase made its old ref stale.

// The shared parts a slide delete holds for its undo: at most this share of the history's byte budget.
export const SHARED_SHARE = 4
// Refs the session allocates sit above every ref the reader hands out.
const SESSION_REFS = 0x4000_0000

interface RawDocument {
	readonly document: XmlDocument
	// The part these bytes were (a slide restored from an inverse), for the writer.
	readonly part?: RawPart
	// A restored slide's: every part its restore entry held (the slide first, then its owned parts and the shared
	// ones its delete removed), for the writer to add back.
	readonly parts?: readonly RawPart[]
	// The part name the restored node has (free in the package and the session).
	readonly nodePart?: string
	// What a restored slide's or layout's held part names by relationship id.
	readonly relationships?: Relationships
}

export interface EditOptions {
	// The emitters proof gate 1 checks with (emitPptx by default).
	readonly emit?: EmitFunction
}

// Part bytes by part key: held while the deck's turn that read them runs, from then on only as long as something else
// holds the same array (a delete's inverse, a parsed document). What the history lets go of goes, and an undo or a redo
// of what it holds reads nothing again.
class PartBytes {
	private kept = false
	private readonly held = new Map<string, Uint8Array>()
	private readonly read = new Map<string, WeakRef<Uint8Array>>()

	get(key: string): Uint8Array | undefined {
		return this.held.get(key) ?? this.read.get(key)?.deref()
	}

	set(key: string, bytes: Uint8Array): void {
		this.held.set(key, bytes)
		this.read.set(key, new WeakRef(bytes))
	}

	// Holds what was read until the next turn ends.
	keep(): void {
		this.kept = true
	}

	endTurn(): void {
		if (!this.kept) this.held.clear()

		this.kept = false
	}
}

interface EpochCache {
	readonly epoch: number
	readonly bytes: PartBytes
	readonly relationships: Map<string, Relationships>
	// A slide part's root declarations, for reading held markup back when its document is not held (dropped by a
	// rebase that rewrote the part).
	readonly scopes: Map<string, string>
	facts?: Map<string, PartReference[]>
}

interface EditState {
	readonly history: DeckHistory
	readonly fingerprint: FingerprintOf
	readonly raw: Map<string, RawDocument>
	// Revisions of notes made again from dormant ones → the revision the page first saw for them (its retract names it).
	readonly origins: Map<number, number>
	// Slides proved (gate 1), with their tallies.
	readonly proved: Map<SlideRef, ProofTally>
	// Part bytes and relationships read for the current epoch (inverses and the reference graph).
	cache: EpochCache
	readonly allocatedParts: Set<string>
	// The names the parts of each pasted slide were given (importedNames).
	readonly imported: Map<SlideRef, Map<string, string>>
	// The new name a part without relationships of its own last took, by its very bytes: slides copied together share those
	// of a part they all show (parts.ts ExportTake).
	readonly importedAs: WeakMap<Uint8Array, string>
	// Each part's references, by its relationships part's zip entry (CRC-32 and size): a save's rebase copies the
	// entries it did not rewrite, so the graph is read again only where the save changed it.
	readonly references: Map<string, HeldReferences>
	nextRef: number
	nextRaw: number
	// Slides and layouts an undo restored onto the package's parts, with the parts their delete held and the epoch they
	// bound to.
	readonly restored: Map<SlideRef, { readonly parts: readonly RawPart[]; epoch: number }>
	// Copies a redo made again while a save was landing, bound to the part an earlier save wrote them to once it has
	// (bindWrittenCopy): the file it makes may not have that part.
	readonly unbound: Set<SlideRef>
	// The relationships of the held parts let go of (dropWrittenRestores), by their "raw:" names: what a slide was drawn
	// from before the save that wrote it names them still.
	readonly written: Map<string, Relationships>
	// The "raw:" names a cut's clip names: the page may paste it once nothing here names them any more.
	readonly cut: Set<string>
	// The epoch a save committed onto; its rebase starts the next one.
	committed: number | undefined
	// While a refused save's revert holds undone ops outside the history to apply again: the steps the history let go
	// of meanwhile, pruned for once it is done (the held ops may name the last copy of an image or chart version).
	deferred: HistoryStep[] | undefined
}

interface HeldReferences {
	readonly crc32: number
	readonly size: number
	readonly references: PartReference[]
}

const states = new WeakMap<EngineSession, EditState>()

function partsOf(session: EngineSession): PptxParts {
	const parts = pptxParts(session.deck)

	if (parts === undefined) throw new PresentationError("notImplemented", `editing ${session.deck.format}`)

	return parts
}

function stateOf(session: EngineSession): EditState {
	const held = states.get(session)

	if (held !== undefined) return held

	const raw = new Map<string, RawDocument>()
	const fingerprint = deckFingerprints(session.deck, src => sourceBytes(session, raw, src))
	const state: EditState = {
		history: new DeckHistory(fingerprint),
		fingerprint,
		raw,
		proved: new Map(),
		cache: { epoch: -1, bytes: new PartBytes(), relationships: new Map(), scopes: new Map() },
		allocatedParts: new Set(),
		imported: new Map(),
		importedAs: new WeakMap(),
		references: new Map(),
		nextRef: SESSION_REFS,
		nextRaw: 1,
		origins: new Map(),
		restored: new Map(),
		unbound: new Set(),
		written: new Map(),
		cut: new Set(),
		committed: undefined,
		deferred: undefined
	}

	states.set(session, state)
	// (One the package has is read there.)
	findHeldParts(session.deck, (part, leaving) =>
		leaving || pptxParts(session.deck)?.opc.has(part) === false
			? (heldRestorePart(state, session.deck, part) ?? historyPart(state.history, part))
			: undefined
	)
	// Steps the history let go of for good may have held the last name of an inserted image or a chart version.
	state.history.onRelease = steps => {
		if (state.deferred !== undefined) state.deferred.push(...steps)
		else pruneReleased(session, state.history, steps)
	}
	// A save takes back notes started and not typed in (the provisional step on top) before its snapshot, as retract()
	// would: the file never holds empty notes, and the page's open editor closes on them (the history as before them).
	// The page's editor may still be on them: they stay answered (dormant) and its first input makes them again.
	const settle = (): void => {
		// Restores this save's snapshot is about to hold are its own from here: its commit binds them.
		reconcileRestored(session, state)
		state.restored.clear()

		const step = state.history.provisionalTop()
		const revision = state.history.provisionalRevision()

		if (step === undefined || revision === undefined || step.op.family !== "notes") return

		const slide = step.op.slide
		const notes = notesTarget(session.deck, slide)
		const box = notes === undefined ? undefined : notesBoxOf(session.deck, notes)
		const list = session.deck.slides

		if (isRefused(applyAll(session.deck, step.inverse.ops, contextFor(session, state)))) return

		state.history.retract()

		if (notes !== undefined) setDormantNotes(session, { slide, op: step.op, notes, box, origin: originOf(state, revision) })

		changed(session, state, step.touches, list)
	}
	const saveHistory: SaveHistory = {
		get revision() {
			return state.history.revision
		},
		get dirty() {
			return state.history.dirty
		},
		get dirtyBytes() {
			return state.history.dirtyBytes
		},
		changes: () => deckChanges(session.deck, state.history, fingerprint),
		savePoint: () => state.history.beginSave(),
		commit: point => {
			state.committed = pptxParts(session.deck)?.epoch
			state.history.commit(point)
		},
		abandon: point => {
			state.history.abandon(point)
		},
		revert: (parts, edits) => revert(session, state, parts, {}, edits),
		settle,
		landed: () => {
			reconcileRestored(session, state)
			dropWrittenRestores(session, state)
		},
		steps: state.history
	}

	bindSaveHistory(session.deck, saveHistory)
	session.onClose(() => {
		const parts = pptxParts(session.deck)

		for (const name of raw.keys()) parts?.forget(name)

		raw.clear()
		state.written.clear()
		state.proved.clear()
		state.cache.relationships.clear()
		state.references.clear()
		// Closing: the deck and its registries go with the session, nothing to judge.
		findHeldParts(session.deck, () => undefined)
		state.history.onRelease = undefined
		state.history.clear()
	})

	return state
}

// An element's bytes with the namespace declarations of its ancestors below the root added to its start tag, so a
// copy reads on its own inside a part's root scope. Most elements need none (PresentationML declares at the root).
function withAncestorDeclarations(document: XmlDocument, node: number): Uint8Array {
	const raw = document.raw(node)
	const root = document.documentElement()

	if (node === root || document.parent(node) === root) return raw

	const atRoot = inheritedDeclarations(document, document.firstChildElement(root))
	const own = new Set(document.attributes(node).map(attribute => attribute.name))
	let extra = ""

	for (const [prefix, uri] of inheritedDeclarations(document, node)) {
		const name = prefix === "" ? "xmlns" : `xmlns:${prefix}`

		if (atRoot.get(prefix) === uri || own.has(name)) continue

		extra += ` ${name}="${escapeAttribute(uri)}"`
	}

	if (extra === "") return raw

	const nameEnd = 1 + encodeUtf8(document.name(node)).length
	const head = encodeUtf8(extra)
	const out = new Uint8Array(raw.length + head.length)

	out.set(raw.subarray(0, nameEnd), 0)
	out.set(head, nameEnd)
	out.set(raw.subarray(nameEnd), nameEnd + head.length)

	return out
}

// A read of an effect list or a line, which hold no picture, so it names none of the part's relationships.
function effectsContext(reader: PartReader, part: string, epoch: number): ReadContext {
	return { reader, part, epoch, relationships: new Relationships([]), tally: new DeckTally(), action: () => undefined }
}

// The document a pptx source ref reads, its node in it.
function sourceDocument(session: EngineSession, raw: ReadonlyMap<string, RawDocument>, src: SourceRef): XmlDocument | Refused {
	const held = raw.get(src.part)?.document

	if (held !== undefined) return held

	const parts = pptxParts(session.deck)

	if (parts === undefined) return refused("notImplemented", "source")
	// Held markup is of no epoch (a step the history holds may name it with the one it was held in).
	if (src.epoch !== parts.epoch && !isRawPart(src.part)) return refused("stale", src.part)

	return parts.document(src.part) ?? refused("notFound", src.part)
}

function sourceBytes(session: EngineSession, raw: ReadonlyMap<string, RawDocument>, src: SourceRef, whole = false): Uint8Array | Refused {
	if (src.format === "odp") {
		const odp = odpParts(session.deck)

		return odp === undefined ? refused("notImplemented", "source") : odpWriteSource(odp).sourceBytes(src)
	}

	const document = sourceDocument(session, raw, src)

	if (isRefused(document)) return document
	if (src.node <= 0 || src.node >= document.count) return refused("notFound", src.part)

	const wrapper = whole ? loneWrapper(document, src.node) : -1

	return withAncestorDeclarations(document, wrapper < 0 ? src.node : wrapper)
}

// The shape-level mc:AlternateContent a source element is alone in a branch of: what an inverse holds of it, so an undo
// after a save puts every branch back. -1 for a shape beside others in its branch (the wrapper is theirs too).
function loneWrapper(document: XmlDocument, node: number): number {
	const r = partReader(document)
	const branch = document.parent(node)

	if (!r.is(branch, G.MC, "Choice") && !r.is(branch, G.MC, "Fallback")) return -1

	const wrapper = document.parent(branch)
	const tree = document.parent(wrapper)

	if (!r.is(wrapper, G.MC, "AlternateContent") || (!r.is(tree, G.P, "spTree") && !r.is(tree, G.P, "grpSp"))) return -1

	return r.first(branch) === node && r.next(node) < 0 ? wrapper : -1
}

// Every branch of the outermost mc:AlternateContent of its tree or group holding a pptx source element, and the element;
// undefined outside one, or when the source is not at hand.
function alternateSource(
	session: EngineSession,
	raw: ReadonlyMap<string, RawDocument>,
	src: SourceRef
): { readonly branches: Uint8Array; readonly element: Uint8Array } | undefined {
	if (src.format !== "pptx") return undefined

	const document = sourceDocument(session, raw, src)

	if (isRefused(document) || src.node <= 0 || src.node >= document.count) return undefined

	const r = partReader(document)
	let unit = -1

	for (let up = document.parent(src.node); up > 0; up = document.parent(up)) {
		if (r.is(up, G.P, "spTree") || r.is(up, G.P, "grpSp")) break
		if (r.is(up, G.MC, "AlternateContent")) unit = up
	}

	return unit < 0 ? undefined : { branches: document.raw(unit), element: document.raw(src.node) }
}

function cacheOf(state: EditState, parts: PptxParts): EpochCache {
	if (state.cache.epoch !== parts.epoch)
		state.cache = { epoch: parts.epoch, bytes: new PartBytes(), relationships: new Map(), scopes: new Map() }

	return state.cache
}

async function relationshipsOf(state: EditState, parts: PptxParts, part: string): Promise<Relationships> {
	const cache = cacheOf(state, parts)
	const key = partKey(part)
	const held = cache.relationships.get(key)

	if (held !== undefined) return held

	const relationships = parts.opc.has(part) ? await parts.opc.relationships(part.slice(1)) : new Relationships([])

	cache.relationships.set(key, relationships)

	return relationships
}

async function readBytes(state: EditState, parts: PptxParts, part: string): Promise<void> {
	const cache = cacheOf(state, parts)
	const key = partKey(part)

	if (!parts.opc.has(part)) return

	cache.bytes.set(key, cache.bytes.get(key) ?? parts.document(part)?.bytes ?? (await parts.opc.read(part)))
}

// A part's root declarations when its parsed document is not held (read once per epoch from its bytes).
async function scopeOf(state: EditState, parts: PptxParts, part: string): Promise<void> {
	const cache = cacheOf(state, parts)
	const key = partKey(part)

	if (parts.document(part) !== undefined || cache.scopes.has(key) || !parts.opc.has(part)) return

	cache.scopes.set(key, rootScope(parseXml(await parts.opc.read(part))))
}

function kindOf(type: string): string {
	return type.slice(type.lastIndexOf("/") + 1)
}

function referencesOf(relationships: Relationships): PartReference[] {
	const out: PartReference[] = []

	for (const relationship of relationships.all) {
		if (relationship.external || relationship.partName === undefined) continue

		out.push({ kind: kindOf(relationship.type), part: `/${relationship.partName}` })
	}

	return out
}

// (A VML drawing relates parts too: its pictures, a legacy diagram's text.)
const XML_PART = /\.(?:xml|vml)$/iu
const XML_CONTENT = /[+/]xml$/iu

// A part's references: the ones held for its relationships entry when the entry is unchanged (same CRC-32 and size;
// an in-memory package's entries carry no CRC and are read), else read.
async function referencesFor(state: EditState, parts: PptxParts, part: string): Promise<PartReference[]> {
	const entry = parts.opc.entry(relationshipsPartName(parts.opc.entry(part)?.name ?? part.slice(1)))

	if (entry === undefined) return []

	const key = partKey(part)
	const held = state.references.get(key)

	if (held !== undefined && entry.crc32 !== 0 && held.crc32 === entry.crc32 && held.size === entry.uncompressedSize)
		return held.references

	const references = referencesOf(await relationshipsOf(state, parts, part))

	state.references.set(key, { crc32: entry.crc32, size: entry.uncompressedSize, references })

	return references
}

// Every XML part's references reachable from the presentation part, once per epoch (relationships parts a save left
// as they were are not read again), giving the host a turn whenever the slice is used up.
async function loadFacts(state: EditState, parts: PptxParts, slicing: Slicing | undefined): Promise<void> {
	const cache = cacheOf(state, parts)

	if (cache.facts !== undefined) return

	const clock = slicing === undefined ? undefined : sliceClock(slicing)
	const facts = new Map<string, PartReference[]>()
	const queue = [mainPart(parts)]
	const live = new Set<string>()

	while (queue.length > 0) {
		const part = queue.pop() as string

		if (facts.has(part) || !XML_PART.test(part)) continue
		if (clock?.due === true) await clock.pause()

		const references = await referencesFor(state, parts, part)

		facts.set(part, references)
		live.add(partKey(part))

		for (const reference of references) if (!facts.has(reference.part)) queue.push(reference.part)
	}

	// Parts gone from the package are forgotten.
	for (const key of state.references.keys()) if (!live.has(key)) state.references.delete(key)

	if (cacheOf(state, parts) === cache) cache.facts = facts
}

// The "raw:" name holding the part of a node restored from an inverse.
function rawNameOf(state: EditState, part: string): string | undefined {
	for (const [name, held] of state.raw) if ((held.nodePart ?? held.part?.name) === part) return name

	return undefined
}

function factsOf(state: EditState): ReferenceFacts {
	const facts = state.cache.facts ?? new Map<string, PartReference[]>()

	return {
		references: part => {
			const held = facts.get(part)

			if (held !== undefined) return held

			// A slide restored from an inverse refers to what its held relationships name.
			const raw = state.raw.get(rawNameOf(state, part) ?? "")?.part

			return raw?.rels === undefined ? undefined : referencesOf(parseRelationships(raw.rels, part.slice(1)))
		},
		parts: () => facts.keys()
	}
}

const MAIN_TYPE =
	/presentationml\.(?:presentation|slideshow|template)\.main\+xml$|powerpoint\.(?:presentation|slideshow|template)\.macroenabled\.main\+xml$/iu

function mainPart(parts: PptxParts): string {
	for (const entry of parts.opc.entries()) {
		const type = parts.contentTypes.typeOf(entry.name)

		if (type !== undefined && MAIN_TYPE.test(type)) return `/${entry.name}`
	}

	return "/ppt/presentation.xml"
}

// The parts a slide owns (edit/integrity.ts), depth first.
function ownedParts(facts: ReferenceFacts, part: string): string[] {
	const out: string[] = []
	const seen = new Set([part])
	const walk = (from: string, depth: number): void => {
		for (const reference of facts.references(from) ?? []) {
			if (seen.has(reference.part) || !OWNED_KINDS.has(reference.kind)) continue

			seen.add(reference.part)
			out.push(reference.part)
			if (depth < 8) walk(reference.part, depth + 1)
		}
	}

	walk(part, 0)

	return out
}

const PART_PREFIXES = {
	slide: "ppt/slides/slide",
	notesSlide: "ppt/notesSlides/notesSlide",
	theme: "ppt/theme/theme",
	slideMaster: "ppt/slideMasters/slideMaster",
	slideLayout: "ppt/slideLayouts/slideLayout"
} as const

function newPartName(state: EditState, deck: Deck, parts: PptxParts, kind: keyof typeof PART_PREFIXES): string {
	const prefix = PART_PREFIXES[kind]
	let highest = 0
	const see = (name: string): void => {
		const key = partKey(name)

		if (!key.startsWith(prefix.toLowerCase()) || !key.endsWith(".xml")) return

		const number = Number(key.slice(prefix.length, -4))

		if (Number.isInteger(number) && number > highest) highest = number
	}

	for (const entry of parts.opc.entries()) see(entry.name)
	for (const node of deck.nodes.values()) see(node.part)
	for (const name of state.allocatedParts) see(name)
	for (const name of issuedPartNames(deck)) see(name)

	const name = `/${prefix}${String(highest + 1)}.xml`

	state.allocatedParts.add(name)
	// Never given to another part by a save while what it names is undone.
	noteIssuedNames(deck, [name])

	return name
}

// A zip name for a part another deck had (a pasted picture's, a medium's), in its directory with its stem and extension
// and the next number nothing in the package, the session or a former package of it has.
function newMediaName(state: EditState, deck: Deck, parts: PptxParts, like: string): string {
	const name = like.startsWith("/") ? like.slice(1) : like
	const slash = name.lastIndexOf("/")
	const file = name.slice(slash + 1)
	const dot = file.lastIndexOf(".")
	const directory = slash < 0 ? "ppt/media/" : name.slice(0, slash + 1)
	const stem = (dot > 0 ? file.slice(0, dot) : file).replace(/\d+$/u, "") || "media"
	const extension = dot > 0 ? file.slice(dot) : ""
	const taken = new Set<string>([...state.allocatedParts].map(partKey))

	for (const entry of parts.opc.entries()) taken.add(partKey(entry.name))
	for (const issued of issuedPartNames(deck)) taken.add(issued)

	for (let n = 1; ; n++) {
		const candidate = `${directory}${stem}${String(n)}${extension}`

		if (taken.has(partKey(candidate))) continue

		state.allocatedParts.add(candidate)
		// Never given to another part by a save before the paste's own save writes it.
		noteIssuedNames(deck, [candidate])

		return candidate
	}
}

// The names given to the parts a pasted slide came with, by the part key each had: a redo of the paste gives them again
// (its later edits hold parts by them).
function importedNames(state: EditState, ref: SlideRef): Map<string, string> {
	let names = state.imported.get(ref)

	if (names === undefined) {
		names = new Map()
		state.imported.set(ref, names)
	}

	return names
}

// The name of a part a slide of another deck came with: its own, or the one it took on a slide pasted with it, where
// nothing of this deck has it or has the same bytes by it (one slides may share, `owned` false), else a new one.
function importedPartName(state: EditState, deck: Deck, parts: PptxParts, part: RawPart, owned: boolean): string {
	const zipName = part.name.replace(/^\//u, "")
	const alone = !owned && part.rels === undefined
	const holds = (name: string): boolean => {
		const entry = parts.opc.entry(name)
		const same = (held: RawPart): boolean => partKey(held.name) === partKey(name) && sameBytes(held.bytes, part.bytes)

		return entry === undefined
			? [...state.raw.values()].some(held => held.parts?.some(same) === true)
			: entry.uncompressedSize === part.bytes.length && entry.crc32 === crc32(part.bytes)
	}

	if (!owned && holds(zipName)) return part.name

	const last = alone ? state.importedAs.get(part.bytes) : undefined

	if (last !== undefined && holds(last)) return `/${last}`

	if (parts.opc.has(zipName) || state.allocatedParts.has(zipName) || isIssuedName(deck, zipName)) {
		const name = newMediaName(state, deck, parts, zipName)

		if (alone) state.importedAs.set(part.bytes, name)

		return `/${name}`
	}

	state.allocatedParts.add(zipName)
	noteIssuedNames(deck, [zipName])

	return part.name
}

// The declarations of a part document's root (what a held element is read inside).
function rootScope(document: XmlDocument | undefined): string {
	if (document === undefined) return ""

	let out = ""

	for (const [prefix, uri] of inheritedDeclarations(document, document.firstChildElement(document.documentElement()))) {
		if (uri === "") continue

		out += prefix === "" ? ` xmlns="${escapeAttribute(uri)}"` : ` xmlns:${prefix}="${escapeAttribute(uri)}"`
	}

	return out
}

function join(...pieces: (string | Uint8Array)[]): Uint8Array {
	const chunks = pieces.map(piece => (typeof piece === "string" ? encodeUtf8(piece) : piece))
	const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0))
	let at = 0

	for (const chunk of chunks) {
		out.set(chunk, at)
		at += chunk.length
	}

	return out
}

// A slide part (or the wrapper around a held shape) read as the pptx reader reads slides.
export function readPart(
	parts: PptxParts,
	ref: SlideRef,
	name: string,
	document: XmlDocument,
	relationships: Relationships,
	slideAt?: (part: string) => SlideRef | undefined
): SlideNode {
	return readSlidePart({
		ref,
		part: name,
		document,
		relationships,
		epoch: parts.epoch,
		// Re-read content is already in the deck's totals: a scratch tally holds it to the per-part budgets.
		tally: new DeckTally(parts.budgets),
		media: {
			contentType: part => parts.contentTypes.typeOf(part.slice(1)),
			size: part => parts.opc.entry(part)?.uncompressedSize
		},
		refOf: part => parts.refOf(part),
		themeOf: () => undefined,
		action: (reader, rels, node) => parts.action(reader, rels, node, slideAt)
	}).node
}

// Held under a "raw:" name the package answers too, so the renderer and the emitters resolve its refs.
function holdRaw(state: EditState, parts: PptxParts, document: XmlDocument, held: Omit<RawDocument, "document"> = {}): string {
	const name = `${RAW_PART_PREFIX}${String(state.nextRaw++)}`

	state.raw.set(name, { document, ...held })
	parts.adopt(name, document)

	return name
}

// A held part's name for its restored node when nothing in the package or the session has it, else a new one.
function freePartName(state: EditState, deck: Deck, parts: PptxParts, name: string, kind: keyof typeof PART_PREFIXES): string {
	const key = partKey(name)
	let taken = parts.opc.has(name) || state.allocatedParts.has(name)

	for (const node of deck.nodes.values()) if (!taken && partKey(node.part) === key) taken = true
	for (const held of state.raw.values()) if (!taken && held.nodePart !== undefined && partKey(held.nodePart) === key) taken = true

	if (taken) return newPartName(state, deck, parts, kind)

	state.allocatedParts.add(name)
	// A link to the slide it is of, pasted once that is gone, is one to a slide of this deck.
	noteIssuedNames(deck, [name])

	return name
}

// The package slide part whose bytes stand for a slide: its own, or for a slide an op made (a copy, read from its
// source's markup until written) its source's while that source is the current epoch's. A delete holds those bytes,
// as for any slide, so a restore after a save that dropped the source's parts reads the copy back from them.
function basePart(parts: PptxParts, slide: SlideNode): string | undefined {
	if (parts.opc.has(slide.part)) return slide.part

	const src = slide.src

	return src?.format === "pptx" && !isRawPart(src.part) && src.epoch === parts.epoch && parts.opc.has(src.part) ? src.part : undefined
}

// The part of a layout read from markup of a master no save wrote yet (a gallery's, a pasted one's): that markup, as the
// session holds it, since a save without the layout leaves its refs naming nothing. None for any other node.
function unsavedLayout(parts: PptxParts, deck: Deck, node: SlideNode): RawPart[] {
	const src = node.src
	const master = node.parent === undefined ? undefined : deck.nodes.get(node.parent)

	if (node.kind !== "layout" || master === undefined || src?.format !== "pptx" || isRawPart(src.part) || src.epoch !== parts.epoch)
		return []

	const document = parts.document(src.part)

	if (document === undefined) return []

	const rels =
		foreignDesignPart(deck, src.part)?.rels ??
		relationshipsPartBytes(node.part.slice(1), [
			{ id: "rId1", type: RELATIONSHIP_TYPES.slideMaster, target: master.part.slice(1), external: false }
		])

	return [{ name: node.part, contentType: PART_CONTENT_TYPES.slideLayout, bytes: document.bytes, rels }]
}

// What a slide's markup is read with: its relationships and its root's declarations, and those of the part its first save
// copies when no save wrote it yet.
async function readSlideFacts(state: EditState, parts: PptxParts, slide: SlideNode): Promise<void> {
	for (const part of new Set([slide.part, basePart(parts, slide) ?? slide.part])) {
		await relationshipsOf(state, parts, part)
		await scopeOf(state, parts, part)
	}
}

// The relationships a slide's markup names: its part's in the package, or for one no save wrote yet those of the part
// its first save copies (`source`: a duplicate's original, the part a delete held); none for one written from the model.
function slideRelationships(
	state: EditState,
	parts: PptxParts,
	slide: SlideNode
): { readonly relationships: Relationships; readonly source?: string } {
	const held = (part: string): Relationships => state.cache.relationships.get(partKey(part)) ?? new Relationships([])
	const raw = slide.src?.format === "pptx" ? state.raw.get(slide.src.part) : undefined

	if (parts.opc.has(slide.part) && (raw?.part === undefined || parts.refOf(slide.part) === slide.ref))
		return { relationships: held(slide.part) }

	if (raw?.part !== undefined) return { relationships: raw.relationships ?? new Relationships([]), source: raw.part.name }

	const source = basePart(parts, slide)

	return source === undefined ? { relationships: new Relationships([]) } : { relationships: held(source), source }
}

// Those with the ones held for the slide, and for the part it is copied from: what its shapes name now.
function namedRelationships(state: EditState, parts: PptxParts, deck: Deck, slide: SlideNode): Relationships {
	const { relationships, source } = slideRelationships(state, parts, slide)
	const own = withHeldRelationships(deck, slide.part, relationships)

	return source === undefined ? own : withHeldRelationships(deck, source, own)
}

// Relationship kinds a restored part may name outside what it held: the writer re-targets or drops slide jumps.
const RESTORE_UNCHECKED: ReadonlySet<string> = new Set(["slide"])

// A part a restored slide's restore held under its own name (a diagram part its frame names): the package lost it with
// a save after the slide's delete, and only a save after the restore writes it back. Until then it is read from here.
// Only while that held markup is still the slide's live source: once a save wrote the slide, the writer no longer adds
// the held parts back, so a name the package lacks is no live part (an undo holds its bytes again instead).
// One held for a copy of a slide (its original's as the copy was made) stands behind one held for the slide itself.
function heldRestorePart(state: EditState, deck: Deck, name: string): RawPart | undefined {
	const key = partKey(name)
	let copied: RawPart | undefined

	for (const [rawName, held] of state.raw) {
		if (held.parts === undefined) continue

		const part = held.parts.find(each => partKey(each.name) === key)

		if (part === undefined) continue

		for (const node of deck.nodes.values()) {
			if (node.src?.format !== "pptx" || node.src.part !== rawName) continue
			if (held.part !== undefined && partKey(held.part.name) === partKey(node.part)) return part

			copied ??= part
		}
	}

	return copied
}

// A part the delete of a slide or layout the history holds was read with: the last one deleted first (the undone
// steps after those).
function historyPart(history: DeckHistory, name: string): RawPart | undefined {
	const key = partKey(name)
	const steps = history.steps()
	const undoable = history.depth.undo

	for (const step of [...steps.slice(0, undoable).reverse(), ...steps.slice(undoable), ...history.retained()])
		for (const op of [...step.inverse.ops, step.op]) {
			const part = restoredParts(op).find(each => partKey(each.name) === key)

			if (part !== undefined) return part
		}

	return undefined
}

// A part held as released media are (another slide's shape deleted), with what it relates, as a restored slide holds
// one: nothing else keeps it once that shape's step is gone.
function releasedPart(deck: Deck, name: string): RawPart | undefined {
	const part = carriedPart(deck, name)

	if (part === undefined) return undefined

	const { bytes, contentType, relationships } = part
	const absent = relationships.flatMap(relationship => (relationship.absent === true ? [modelName(relationship.name)] : []))

	return {
		name,
		contentType,
		bytes,
		...(relationships.length === 0
			? {}
			: {
					rels: relationshipsPartBytes(
						withoutSlash(name),
						relationships.map(each => ({ ...each, target: each.name }))
					)
				}),
		...(absent.length === 0 ? {} : { absent })
	}
}

// A held part's document, adopted into the package's (as a read of it does: smartart.ts restoredPart); undefined for one
// that cannot be read.
function heldDocument(parts: PptxParts, part: string, bytes: Uint8Array): XmlDocument | undefined {
	if (bytes.length > parts.budgets.xmlPartBytes) return undefined

	try {
		const document = parseXml(bytes)

		parts.adopt(part, document)

		return document
	} catch {
		return undefined
	}
}

const heldPartRels = new WeakMap<RawPart, Relationships>()

// What a held part relates, read once per part.
function heldPartRelationships(part: RawPart): Relationships {
	let relationships = heldPartRels.get(part)

	if (relationships === undefined) {
		relationships = part.rels === undefined ? new Relationships([]) : parseRelationships(part.rels, part.name.replace(/^\//u, ""))
		heldPartRels.set(part, relationships)
	}

	return relationships
}

function rawDocumentOf(state: EditState, part: string): XmlDocument | undefined {
	const name = rawNameOf(state, part)

	return name === undefined ? undefined : state.raw.get(name)?.document
}

// Whether a save is on its way, or its commit still moves the session onto the file it made: the parts of the package as
// it is now may not be the next one's.
function landing(state: EditState, parts: PptxParts): boolean {
	return state.history.saving || state.committed === parts.epoch
}

// The parts those of a slide or layout relate that the save on its way leaves out of its file, whatever else names them in
// the package as it is now.
function leavingParts(state: EditState, parts: PptxParts, deck: Deck, own: Iterable<string>): Set<string> {
	const out = new Set<string>()

	if (landing(state, parts))
		for (const name of own)
			for (const { kind, part } of factsOf(state).references(name) ?? [])
				if (!RESTORE_UNCHECKED.has(kind) && leavesDeck(deck, part) && parts.opc.has(part)) out.add(part)

	return out
}

// Slides and layouts an undo restored onto the package's parts while a save was in flight whose commit then moved the
// session onto a new file: where that file still holds their parts byte for byte they are bound to it, otherwise they
// read from the parts their delete held (as a slide restored after its delete was saved does), so they edit and save
// whole. Copies made again meanwhile are bound to the part the file has for them. As the save lands, before every op and
// before every save's snapshot (which then takes them over); costs nothing with no such node.
function reconcileRestored(session: EngineSession, state: EditState): void {
	if ((state.restored.size === 0 && state.unbound.size === 0) || session.deck.format === "odp") return

	const parts = pptxParts(session.deck)

	if (parts === undefined) return

	const deck = session.deck

	for (const [ref, held] of state.restored) {
		const node = deck.nodes.get(ref)

		if (node === undefined || !(deck.slides.includes(ref) || deck.layouts.includes(ref))) {
			// (A layout gone with its master, a theme undone, is back once the theme is redone.)
			if (held.parts[0]?.contentType !== PART_CONTENT_TYPES.slideLayout) state.restored.delete(ref)
			continue
		}

		if (held.epoch === parts.epoch) continue

		// Bound by the commit already: the file has the part it reads from (rebindSources). A new theme's layout names a
		// part no save has written.
		if (node.src?.format === "pptx" && !isRawPart(node.src.part) && node.src.epoch === parts.epoch && parts.opc.has(node.src.part)) {
			state.restored.delete(ref)
			continue
		}

		const notes = node.notes === undefined ? undefined : deck.nodes.get(node.notes)
		const same = (name: string, bytes: Uint8Array): boolean => {
			const entry = parts.opc.entry(name)

			return entry !== undefined && entry.uncompressedSize === bytes.length && entry.crc32 === crc32(bytes)
		}
		const kept = held.parts.every(
			part => same(part.name, part.bytes) && (part.rels === undefined || same(relationshipsPartName(part.name.slice(1)), part.rels))
		)

		if (kept) {
			rebindEpoch(node, parts.epoch)

			if (notes !== undefined) rebindEpoch(notes, parts.epoch)

			held.epoch = parts.epoch
			continue
		}

		const context = contextFor(session, state)
		const layout = node.kind === "layout" ? context.readLayout?.(ref, held.parts) : undefined
		const read =
			layout === undefined
				? context.readSlides(ref, held.parts, node.parent, notes !== undefined)
				: isRefused(layout)
					? layout
					: [layout]

		// Held parts that no longer read (a part they relate is gone): left bound as they are, refused when used.
		if (isRefused(read)) continue

		deck.nodes.set(ref, overlayNode(node, read[0]))

		if (notes !== undefined && read[1] !== undefined) deck.nodes.set(notes.ref, overlayNode(notes, read[1]))

		state.restored.delete(ref)
	}

	if (landing(state, parts)) return

	for (const ref of state.unbound) bindWrittenSlide(state, parts, deck, ref)

	state.unbound.clear()
}

// Lets go of what a slide, its notes or a layout an undo restored was read from (the parts its delete held, its
// document) once a save has written it and neither the deck nor a step the history holds names it.
function dropWrittenRestores(session: EngineSession, state: EditState): void {
	const { deck } = session

	// (What a save on its way took its snapshot of may be named by it alone.)
	if (state.history.saving) return

	const names = new Set<string>()

	for (const [name, { part }] of state.raw) if (part !== undefined && !state.cut.has(name)) names.add(name)

	// The nodes still read from theirs, without the walk.
	for (const { src } of deck.nodes.values()) if (src !== undefined) names.delete(src.part)

	if (names.size === 0) return

	const steps = [...state.history.steps(), ...state.history.retained()]

	for (const name of heldNamesIn([deck.nodes, ...steps.map(({ op, lead, inverse }) => [op, lead, inverse.ops])])) names.delete(name)

	for (const name of names) {
		const relationships = state.raw.get(name)?.relationships

		if (relationships !== undefined) state.written.set(name, relationships)

		state.raw.delete(name)
		pptxParts(deck)?.forget(name)
	}
}

// bindWrittenCopy for a slide or layout and its notes.
function bindWrittenSlide(state: EditState, parts: PptxParts, deck: Deck, ref: SlideRef): void {
	const node = deck.nodes.get(ref)
	const notes = node?.notes === undefined ? undefined : deck.nodes.get(node.notes)

	if (node !== undefined) bindWrittenCopy(state, parts, node)
	if (notes !== undefined) bindWrittenCopy(state, parts, notes)
}

// A copy a redo makes again under the part a save wrote it to: its sources, read from the markup it is a copy of, move
// into that part as they did when the save landed. A shape (with all in it) or a timing the part holds otherwise (an edit
// of the copy, undone with it) reads from that markup still, held under a "raw:" name.
function bindWrittenCopy(state: EditState, parts: PptxParts, node: SlideNode): void {
	const own = node.src

	if (own?.format !== "pptx" || partKey(own.part) === partKey(node.part) || parts.refOf(node.part) !== node.ref) return

	const from = parts.document(own.part)
	const to = parts.document(node.part)

	if (from === undefined || to === undefined) return

	const isOwn = (src: SourceRef | undefined): src is SourceRef & { readonly format: "pptx" } =>
		src?.format === "pptx" && src.epoch === own.epoch && partKey(src.part) === partKey(own.part)
	let raw: string | undefined
	// `value`, read from the element `element` and those in it.
	const move = (value: unknown, element: number): void => {
		const at = resolvePath(to, structuralPath(from, element))
		const same = at !== undefined && sameBytes(from.raw(element), to.raw(at))

		if (!same) raw ??= holdRaw(state, parts, from)

		visitSources(value, src =>
			!isOwn(src)
				? src
				: same
					? { ...src, part: node.part, node: src.node - element + at, epoch: parts.epoch }
					: { ...src, part: raw ?? src.part }
		)
	}
	const moveShapes = (shapes: readonly ShapeNode[]): void => {
		for (const shape of shapes)
			if (isOwn(shape.src)) move(shape, shape.src.node)
			else moveShapes(shape.children ?? [])
	}

	node.src = {
		...own,
		part: node.part,
		node: resolvePath(to, structuralPath(from, own.node)) ?? to.documentElement(),
		epoch: parts.epoch
	}
	moveShapes(node.shapes)
	if (isOwn(node.timing?.src)) move(node.timing, node.timing.src.node)
	visitSources(node, src => {
		if (!isOwn(src)) return src

		const held = { src }

		move(held, src.node)

		return held.src
	})
}

// The engine's half of the apply context: allocators, source bytes, and reading held markup back. Synchronous: what
// it reads was prepared (prepare()).
function contextFor(
	session: EngineSession,
	state: EditState
): SlideSourceReading & Partial<PictureReading & SmartArtSourceReading & DesignReading & ComparingReading> {
	if (session.deck.format === "odp") {
		const odp = odpParts(session.deck)

		if (odp === undefined) throw new PresentationError("notImplemented", "editing odp")

		return odpSourceReading(session.deck, odpWriteSource(odp), { next: () => slideRef(state.nextRef++) }, !isFlatOdpDeck(session.deck))
	}

	const parts = partsOf(session)
	const deck = session.deck
	const facts = factsOf(state)
	const cache = cacheOf(state, parts)
	const readHeld = (part: RawPart, ref: SlideRef, name: string, all?: readonly RawPart[]): SlideNode | Refused => {
		let document: XmlDocument

		try {
			document = parseXml(part.bytes)
		} catch {
			return refused("malformed", part.name)
		}

		const relationships = part.rels === undefined ? new Relationships([]) : parseRelationships(part.rels, part.name.slice(1))
		const node = readPart(
			parts,
			ref,
			holdRaw(state, parts, document, { part, nodePart: name, relationships, ...(all === undefined ? {} : { parts: all }) }),
			document,
			relationships
		)

		// The node has a part of its own again (the writer adds it there); its sources are the held document.
		node.part = name

		return node
	}

	// Shape markup read as a shape of `slide`, under a "raw:" name the package answers; `keep` false: the name is let go
	// once read (a comparison that drops the shape holds nothing for the session).
	const slideAt = (name: string): SlideRef | undefined =>
		deck.slides.find(ref => partKey(partOf(deck, parts)(ref) ?? "") === partKey(name))
	const readShapeMarkup = (slide: SlideNode, raw: Uint8Array, keep: boolean): ShapeNode | Refused => {
		const base = basePart(parts, slide) ?? slide.part
		const held =
			parts.document(slide.part) ??
			rawDocumentOf(state, slide.part) ??
			(slide.src === undefined ? undefined : state.raw.get(slide.src.part)?.document) ??
			parts.document(base)
		const scope = held === undefined ? (cache.scopes.get(partKey(base)) ?? "") : rootScope(held)
		const relationships = namedRelationships(state, parts, deck, slide)
		let document: XmlDocument

		try {
			document = parseXml(
				join(
					`<w:sld xmlns:w="${P_MAIN}"${scope}><w:cSld><w:spTree><w:nvGrpSpPr><w:cNvPr id="0" name=""/><w:cNvGrpSpPr/><w:nvPr/></w:nvGrpSpPr><w:grpSpPr/>`,
					raw,
					"</w:spTree></w:cSld></w:sld>"
				)
			)
		} catch {
			return refused("malformed", "held shape markup")
		}

		const name = holdRaw(state, parts, document)
		const shape = readPart(parts, slide.ref, name, document, relationships, slideAt).shapes[0]

		if (!keep) {
			state.raw.delete(name)
			parts.forget(name)
		}

		return shape === undefined ? refused("malformed", "held shape markup") : shape
	}

	// Every part a held one relates to is held or still in the package (a shared part too large to hold is gone once
	// the delete was saved): the part comes back whole or not at all. Each held part's references, by its name, and the
	// parts with those they share that another restored slide holds, which no save wrote back yet, or that a save let go
	// of with another slide's shape.
	// `layout`: the one a slide is put on, which the writer relates it to whichever its held part names.
	const heldReferences = (
		own: readonly RawPart[],
		layout?: SlideRef,
		notes = true
	): { readonly references: ReadonlyMap<string, PartReference[]>; readonly held: readonly RawPart[] } | Refused => {
		const held = [...own]
		const names = new Set(held.map(part => partKey(part.name)))
		const references = new Map<string, PartReference[]>()

		for (const part of held) {
			const list = part.rels === undefined ? [] : referencesOf(parseRelationships(part.rels, part.name.slice(1)))

			references.set(part.name, list)

			// (Notes the slide has no more are not written back.)
			if (!notes && part.contentType === PART_CONTENT_TYPES.notesSlide) continue

			for (const reference of list) {
				if (
					RESTORE_UNCHECKED.has(reference.kind) ||
					names.has(partKey(reference.part)) ||
					parts.opc.has(reference.part) ||
					part.absent?.includes(reference.part) === true ||
					(reference.kind === "slideLayout" && layout !== undefined && deck.layouts.includes(layout))
				)
					continue

				const shared = heldRestorePart(state, deck, reference.part) ?? releasedPart(deck, reference.part)

				if (shared === undefined) return refused("stale", `${reference.part} of the deleted part is no longer held`)

				names.add(partKey(shared.name))
				held.push(shared)
			}
		}

		return { references, held }
	}

	const reading: SlideSourceReading & PictureReading & SmartArtSourceReading & DesignReading & ComparingReading = {
		sourceBytes: src => sourceBytes(session, state.raw, src, true),
		keptSource: shape => (shape.src === undefined ? undefined : alternateSource(session, state.raw, shape.src)),
		epoch: parts.epoch,
		restoredLive: (ref, held) => {
			state.restored.set(ref, { parts: held, epoch: parts.epoch })
		},
		copied: (source, copy) => {
			copyHeldRelationships(deck, source.part, copy.part, () => {
				const ids = new Set(slideMarkupIds(source))

				for (const part of heldSources(source.shapes)) {
					const document = state.raw.get(part)?.document

					if (document !== undefined) for (const id of namedRelationshipIds(document.bytes)) ids.add(id)
				}

				return ids
			})

			// Of a slide an undo restored while a save is on its way: bound by its commit as that one is.
			const restored = state.restored.get(source.ref)

			if (restored !== undefined) state.restored.set(copy.ref, { ...restored })

			if (!landing(state, parts)) {
				bindWrittenSlide(state, parts, deck, copy.ref)

				return
			}

			state.unbound.add(copy.ref)

			// Of a copy whose original the save may leave out: read from what the original's delete held once it has.
			const from = basePart(parts, copy)

			if (restored !== undefined || from === undefined) return

			const original = deck.slides.find(ref => parts.partOf(ref) === from)

			if (original !== undefined) {
				// One an undo restored since is left out too, its delete's parts held with it.
				const again = state.restored.get(original)

				if (again !== undefined) state.restored.set(copy.ref, { ...again })

				return
			}

			const held = reading.rawParts(copy)

			if (!isRefused(held) && held.length > 0) state.restored.set(copy.ref, { parts: held, epoch: parts.epoch })
		},
		newShapeId: slide => nextShapeId(deck.nodes.get(slide)?.shapes ?? []),
		newSlideRef: () => slideRef(state.nextRef++),
		movable: shape => isMovable(shape, part => parts.document(part) ?? state.raw.get(part)?.document),
		sourceLine: src => {
			const document = sourceDocument(session, state.raw, src)

			if (isRefused(document)) return document
			if (src.node <= 0 || src.node >= document.count) return refused("notFound", src.part)

			const reader = partReader(document)
			const ln = reader.child(reader.child(src.node, G.P, "spPr"), G.A, "ln")
			// A line holds no picture fill (CT_LineProperties), so the read names none of the part's relationships.
			const context = {
				reader,
				part: src.part,
				epoch: src.epoch,
				relationships: new Relationships([]),
				tally: new DeckTally(),
				action: () => undefined
			}

			return ln < 0 ? undefined : readLine(context, ln)
		},
		sourceFill: src => {
			const document = sourceDocument(session, state.raw, src)

			if (isRefused(document)) return document
			if (src.node <= 0 || src.node >= document.count) return refused("notFound", src.part)

			const reader = partReader(document)
			const properties = reader.child(src.node, G.P, reader.local(src.node) === "grpSp" ? "grpSpPr" : "spPr")
			// A picture fill names an image through the slide's relationships.
			const context = {
				...effectsContext(reader, src.part, src.epoch),
				relationships: withHeldRelationships(deck, src.part, cache.relationships.get(partKey(src.part)) ?? new Relationships([]))
			}

			return properties < 0 ? undefined : fillOf(context, properties)
		},
		sourceEffects: src => {
			const document = sourceDocument(session, state.raw, src)

			if (isRefused(document)) return document
			if (src.node <= 0 || src.node >= document.count) return refused("notFound", src.part)

			const reader = partReader(document)

			return heldEffects(effectsContext(reader, src.part, src.epoch), reader.child(src.node, G.P, "spPr"))
		},
		styleEffects: (theme, idx) => {
			const document = parts.document(theme)

			if (document === undefined) return refused("notFound", theme)

			const reader = partReader(document)
			const scheme = reader.child(reader.child(document.documentElement(), G.A, "themeElements"), G.A, "fmtScheme")
			// The idx-th entry, as the renderer takes a style reference.
			let style = reader.first(reader.child(scheme, G.A, "effectStyleLst"))

			for (let k = 1; k < idx && style >= 0; k++) style = reader.next(style)

			return style < 0 ? undefined : heldEffects(effectsContext(reader, theme, parts.epoch), style)
		},
		styleLine: (theme, idx) => {
			const document = parts.document(theme)

			if (document === undefined) return refused("notFound", theme)

			const reader = partReader(document)
			const scheme = reader.child(reader.child(document.documentElement(), G.A, "themeElements"), G.A, "fmtScheme")
			let ln = reader.first(reader.child(scheme, G.A, "lnStyleLst"))

			for (let k = 1; k < idx && ln >= 0; k++) ln = reader.next(ln)

			return ln < 0 ? undefined : readLine(effectsContext(reader, theme, parts.epoch), ln)
		},
		readShape: (slide, raw) => readShapeMarkup(slide, raw, true),
		// Read under a "raw:" name as readShape reads, then let go: the comparison drops the shape.
		compareShape: (slide, raw) => readShapeMarkup(slide, raw, false),
		carry: (slide, raws, carried) => {
			const isSlide = (name: string): boolean => slideAt(name) !== undefined
			const result = carryRelationships(
				{
					deck,
					part: slide.part,
					...slideRelationships(state, parts, slide),
					// (A part only a slide put back, or a step of the history, holds is found there by the save that writes the
					// paste: findHeldParts. That save writes a slide the package lacks too: one put back.)
					has: name =>
						parts.opc.has(name) ||
						releasedMediaBytes(deck, name) !== undefined ||
						isSlide(name) ||
						(heldRestorePart(state, deck, name) ?? historyPart(state.history, name)) !== undefined,
					// (A link to one the package has still names it: written as a jump to the next slide while it is gone.)
					deleted: name => (parts.opc.has(name) || isIssuedName(deck, name)) && !isSlide(name) && parts.refOf(name) === undefined,
					rewritten: (name, bytes) => {
						const document = parts.opc.has(name) ? parts.document(name) : undefined

						return document !== undefined && !sameBytes(document.bytes, bytes)
					},
					name: like => newMediaName(state, deck, parts, like)
				},
				raws,
				carried
			)

			if (isRefused(result)) return result

			// A save on its way may leave out a part the paste shares with a slide deleted before it: held as the delete
			// read it (one over its budget is not: a save that would name it is refused).
			if (state.history.saving)
				for (const { target, bytes, external } of carried) {
					const read = external === true || bytes !== undefined ? undefined : cache.bytes.get(partKey(target))

					if (read !== undefined) holdPartBytes(deck, target, read, parts.contentTypes.typeOf(target.replace(/^\//u, "")))
				}

			// A carried tree's XML parts (a chart, a diagram's parts) read as the package's are: the frame reading them
			// back, the render and the chart and diagram tools find them before any save writes them.
			for (const relationship of result.relationships)
				for (const part of relationship.tree ?? []) {
					if (parts.document(part.name) !== undefined || !XML_CONTENT.test(part.contentType)) continue
					if (part.bytes.length > parts.budgets.xmlPartBytes) return refused("tooLarge", `the pasted part ${part.name}`)

					try {
						parts.adopt(part.name, parseXml(part.bytes))
					} catch {
						return refused("malformed", `the pasted part ${part.name}`)
					}
				}

			return result
		},
		leaving(slide) {
			const base = basePart(parts, slide)

			return base === undefined ? [] : [...leavingParts(state, parts, deck, [base, ...ownedParts(facts, base)])]
		},
		rawParts(slide, removed) {
			// A held list stands for the slide only while its held document is the node's live source: once a save wrote
			// the slide and the rebase moved its source into the package, the package's parts are the slide's.
			const held = slide.src?.format === "pptx" ? state.raw.get(slide.src.part) : undefined

			if (held?.part !== undefined) return held.parts ?? [held.part]

			const base = basePart(parts, slide)

			if (base === undefined) return unsavedLayout(parts, deck, slide)

			const out: RawPart[] = []
			const hold = (name: string): void => {
				const bytes = cache.bytes.get(partKey(name)) as Uint8Array
				const rels = cache.bytes.get(partKey(relationshipsPartName(name)))
				// Targets the package lacks already (a damaged source): restored as they were, never as new damage.
				const absent = (facts.references(name) ?? [])
					.filter(reference => !parts.opc.has(reference.part))
					.map(reference => reference.part)

				out.push({
					name,
					contentType: parts.contentTypes.typeOf(name.slice(1)) ?? "application/xml",
					bytes,
					...(rels === undefined ? {} : { rels }),
					...(absent.length === 0 ? {} : { absent })
				})
			}
			// An owned part the package does not have (the source's relationship already dangles) has nothing to hold.
			const own = [base, ...ownedParts(facts, base).filter(name => parts.opc.has(name))]

			for (const name of own) {
				if (cache.bytes.get(partKey(name)) === undefined) return refused("notFound", `part ${name} not read`)

				hold(name)
			}

			if (removed === undefined) return out

			// Shared parts the delete removes (read when they fit the budget): after its save they are gone.
			const named = new Set(own.map(partKey))

			for (const from of own) {
				for (const reference of facts.references(from) ?? []) {
					const key = partKey(reference.part)

					// (A slide one links to is held by its own delete.)
					if (RESTORE_UNCHECKED.has(reference.kind)) continue
					if (named.has(key) || !removed.has(reference.part) || cache.bytes.get(key) === undefined) continue

					named.add(key)
					hold(reference.part)
				}
			}

			return out
		},
		importSlide(ref, held, layout) {
			const node = deck.nodes.get(layout)

			if (node?.kind !== "layout") return refused("notFound", `layout ${String(layout)}`)

			// The deck's notes master once its package has it and lists it (one the session made has no part yet to relate to; a
			// save whose paste was undone since left a part of the name).
			const notesMaster = deck.notesMaster === undefined ? undefined : parts.partOf(deck.notesMaster)
			const names = importedNames(state, ref)
			const imported = importedSlideParts(held, {
				layout: node.part,
				partName: (part, owned) => {
					const given = names.get(partKey(part.name))
					// (One a save wrote for the paste a redo makes again is that slide's until the next.)
					const name = given === undefined || parts.opc.has(given) ? importedPartName(state, deck, parts, part, owned) : given

					names.set(partKey(part.name), name)

					return name
				},
				placeholders: node.shapes.flatMap(shape => (shape.ph === undefined ? [] : [{ type: shape.ph.type, idx: shape.ph.idx }])),
				...(notesMaster === undefined || !parts.opc.has(notesMaster) || parts.refOf(notesMaster) === undefined
					? {}
					: { notesMaster })
			})

			return isRefused(imported) ? imported : this.readSlides(ref, imported, layout)
		},
		readSlides(ref, held, layout, withNotes = true) {
			const slidePart = held[0]

			if (slidePart === undefined) return refused("malformed", "a restore without its slide part")

			const known = heldReferences(held, layout, withNotes)

			if (isRefused(known)) return known

			const { references } = known
			const slide = readHeld(slidePart, ref, freePartName(state, deck, parts, slidePart.name, "slide"), known.held)

			if (isRefused(slide)) return slide

			if (!withNotes) return [slide]

			const notesTarget = (references.get(slidePart.name) ?? []).find(reference => reference.kind === "notesSlide")
			const notesPart = notesTarget === undefined ? undefined : held.find(part => part.name === notesTarget.part)

			if (notesPart === undefined) return [slide]

			const notes = readHeld(notesPart, slideRef(state.nextRef++), freePartName(state, deck, parts, notesPart.name, "notesSlide"))

			if (isRefused(notes)) return notes

			slide.notes = notes.ref

			return [slide, notes]
		},
		readLayout(ref, held) {
			const layoutPart = held[0]

			if (layoutPart === undefined) return refused("malformed", "a restore without its layout part")

			const known = heldReferences(held)

			if (isRefused(known)) return known

			return readHeld(layoutPart, ref, freePartName(state, deck, parts, layoutPart.name, "slideLayout"), known.held)
		},
		newPart: kind => newPartName(state, deck, parts, kind),
		partFree: (name, ref) => {
			const key = partKey(name)

			if (parts.opc.has(name) && parts.refOf(name) !== ref) return false

			for (const node of deck.nodes.values()) if (partKey(node.part) === key) return false

			return true
		},
		facts,
		partOf: partOf(deck, parts),
		pictureFill(slide, shape) {
			if (shape.src?.format !== "pptx") return undefined

			const document = parts.document(shape.src.part) ?? state.raw.get(shape.src.part)?.document

			if (document === undefined) return refused("stale", "the picture's source is not held")

			return sourcePictureFill(document, shape, namedRelationships(state, parts, deck, slide), parts.tally)
		},
		// A diagram part prepare read (one the package no longer has is no part to name), or one an op held.
		diagramDocument: part => {
			if (isRawPart(part)) return state.raw.get(part)?.document
			if (parts.opc.has(part)) return parts.document(part)

			const held = heldRestorePart(state, deck, part) ?? carriedPart(deck, part)

			return held === undefined ? undefined : (parts.document(part) ?? heldDocument(parts, part, held.bytes))
		},
		namesDiagramPart: (slide, part) => {
			if (isRawPart(part) || parts.opc.has(part)) return true

			const node = deck.nodes.get(slide)
			const own = (node?.src?.format === "pptx" ? state.raw.get(node.src.part)?.parts : undefined)?.find(
				each => partKey(each.name) === partKey(part)
			)
			const document = parts.document(part)

			if (own !== undefined) return document !== undefined && sameBytes(own.bytes, document.bytes)

			const owner = node?.part

			return (
				owner !== undefined &&
				[...heldRelationships(deck, owner).values()].some(({ name, external }) => !external && partKey(name) === partKey(part))
			)
		},
		holdDiagram: (document, name) => {
			// An undo holds a part again under the name it had, so the frame reads as it did.
			if (name === undefined || !isRawPart(name) || state.raw.has(name)) return holdRaw(state, parts, document)

			state.raw.set(name, { document })
			parts.adopt(name, document)

			return name
		},
		releaseDiagram: name => {
			const held = state.raw.get(name)

			// Only a part an op held (no restored slide's markup, which the writer reads by name).
			if (held === undefined || held.part !== undefined || held.parts !== undefined || held.nodePart !== undefined) return

			state.raw.delete(name)
			parts.forget(name)
		},
		partsOfType: type => diagramPartsOfType(parts, type),
		heldPicture: part => (parts.opc.has(part) ? undefined : heldPartBytes(deck, part)),
		diagramRelationshipTarget: (part, id) => {
			const held = parts.opc.has(part) ? undefined : heldRestorePart(state, deck, part)
			const relationship = (held === undefined ? cache.relationships.get(partKey(part)) : heldPartRelationships(held))?.byId(id)

			return relationship === undefined || relationship.external || relationship.partName === undefined
				? undefined
				: `/${relationship.partName}`
		},
		// A design op's generated parts, held under their part names (the renderer and the writer resolve them). A master or
		// layout a redo makes again after a save that landed while it was undone is the part that save wrote: bound to it,
		// what the part holds otherwise (an edit undone too) read from the markup generated, held under a "raw:" name.
		holdDesign(part, ref) {
			let document: XmlDocument

			try {
				document = parseXml(part.bytes)
			} catch {
				return refused("malformed", part.name)
			}

			if (part.kind === "theme") {
				parts.adoptTheme(part.name, document)

				return undefined
			}

			const relationships = part.rels === undefined ? new Relationships([]) : parseRelationships(part.rels, part.name.slice(1))
			const written =
				ref !== undefined && parts.refOf(part.name) === undefined && parts.opc.has(part.name)
					? parts.document(part.name)
					: undefined

			if (ref !== undefined && written !== undefined) {
				const read = readPart(parts, ref, part.name, written, relationships)

				parts.bind(ref, part.kind === "slideMaster" ? "master" : "layout", part.name)

				if (sameDigest(read, readPart(parts, ref, part.name, document, relationships))) return read

				const made = readPart(parts, ref, holdRaw(state, parts, document), document, relationships)

				made.part = part.name

				return overlayNode(made, read, false)
			}

			parts.adopt(part.name, document)

			return readPart(parts, ref ?? slideRef(state.nextRef++), part.name, document, relationships)
		},
		newDesignPart: kind => newPartName(state, deck, parts, kind),
		themeBytes: part => parts.theme(part)?.document.bytes.slice(),
		newCarriedPart: like => newMediaName(state, deck, parts, like),
		// An XML part of another deck's master (a chart, a diagram's parts) read as the package's are.
		holdPart(part) {
			if (!XML_CONTENT.test(part.contentType) || parts.document(part.name) !== undefined) return undefined
			if (part.bytes.length > parts.budgets.xmlPartBytes) return refused("tooLarge", `the pasted part ${part.name}`)

			try {
				parts.adopt(part.name, parseXml(part.bytes))
			} catch {
				return refused("malformed", `the pasted part ${part.name}`)
			}

			return undefined
		}
	}

	return reading
}

// The package's parts of a content type ("/ppt/diagrams/layout1.xml"…), in package order.
function diagramPartsOfType(parts: PptxParts, type: string): string[] {
	const out: string[] = []

	for (const entry of parts.opc.entries()) if (parts.contentTypes.typeOf(entry.name) === type) out.push(`/${entry.name}`)

	return out
}

function partOf(deck: Deck, parts: PptxParts): PartOf {
	return ref => parts.partOf(ref) ?? deck.nodes.get(ref)?.part
}

function slidesOf(touches: readonly Touch[]): Set<SlideRef> {
	const out = new Set<SlideRef>()

	for (const touch of touches) if (touch.kind === "shape" || touch.kind === "slide") out.add(touch.slide)

	return out
}

async function prove(session: EngineSession, state: EditState, node: SlideNode, options: EditOptions): Promise<void> {
	if (state.proved.has(node.ref) || node.kind !== "slide") return

	// A slide the edits judged stays parsed (its tally reads this model).
	pinSlides(session, [node.ref])

	const parts = partsOf(session)
	const document = parts.document(node.part)

	if (document === undefined) return

	const lockedBefore = new Set<ShapeNode>()
	const held: number[] = []
	const collect = (shapes: readonly ShapeNode[]): void => {
		for (const shape of shapes) {
			const frame = shape.frame

			if (shape.lock !== undefined) lockedBefore.add(shape)
			if (frame?.kind === "smartart" && Object.values(frame).some(isRawPart)) held.push(shape.id)
			if (shape.children !== undefined) collect(shape.children)
		}
	}

	collect(node.shapes)
	state.proved.set(
		node.ref,
		proveSlide({
			deck: session.deck,
			slide: node,
			document,
			relationships: await relationshipsOf(state, parts, node.part),
			slidePart: partOf(session.deck, parts),
			// Shapes changed since the last save (made while a save wrote the slide, an undo or redo since): their model is
			// not their source's, so gate 1 does not prove them against it. Nor is one whose diagram the session
			// holds (an edit a redo made again as the save with it landed): its parts are not the slide's.
			edited: new Set([...(saveHistoryOf(session.deck)?.changes().parts.get(node.part)?.shapes.keys() ?? []), ...held]),
			...(options.emit === undefined ? {} : { emit: options.emit })
		})
	)

	const notify = (shapes: readonly ShapeNode[]): void => {
		for (const shape of shapes) {
			if (shape.lock === "proofFailed" && !lockedBefore.has(shape)) {
				session.emit({ type: "notice", notice: { kind: "lock", shape: { slide: node.ref, id: shape.id }, reason: "proofFailed" } })
			}

			if (shape.children !== undefined) notify(shape.children)
		}
	}

	notify(node.shapes)
}

// The slides a delete takes out or a restore brings back.
function namedSlides(op: OpOf<"slide"> & { kind: "delete" | "restore" }): Set<SlideRef> {
	return new Set(op.kind === "delete" ? op.slides : op.slides.map(({ ref }) => ref))
}

// What of a page an op may change without writing its shapes again: its transition, its background, its own
// attributes (hidden, name).
const AROUND_SHAPES: ReadonlySet<string> = new Set(["transition", "background", "attributes", "notes", "comments"])

// The pages an op changes only around their shapes (every touch of theirs one of AROUND_SHAPES): their shapes are
// written as they are, so they need no proof yet. A theme or size change and the slide ops rewrite shapes: none.
function aroundShapesOnly(op: DeckOp, touches: readonly Touch[]): Set<SlideRef> {
	const out = new Set<SlideRef>()
	const ops = op.family === "batch" ? op.ops : [op]

	if (ops.some(each => each.family === "slide" || (each.family === "design" && each.kind !== "setBackground"))) return out

	const rewritten = new Set<SlideRef>()

	for (const touch of touches) {
		if (touch.kind === "shape") rewritten.add(touch.slide)
		else if (touch.kind === "slide") {
			if (touch.dirt.kind === "slidePart" && AROUND_SHAPES.has(touch.dirt.part)) out.add(touch.slide)
			else rewritten.add(touch.slide)
		}
	}

	for (const ref of rewritten) out.delete(ref)

	return out
}

// An ODP op's slides parsed and proved (core/odp/write/proof.ts); a delete also parses the pages that link to the
// deleted ones by name, so their jumps are rewritten. ODF has no relationships: no reference graph to load.
async function prepareOdp(
	session: EngineSession,
	state: EditState,
	op: DeckOp,
	slicing: CallContext["slicing"] | undefined
): Promise<void> {
	const parts = odpParts(session.deck)

	if (parts === undefined) throw new PresentationError("notImplemented", "editing odp")

	const deck = session.deck
	const source = odpWriteSource(parts)
	const touches = opTouches(op)
	const slides = slidesOf(touches)
	const unproved = aroundShapesOnly(op, touches)

	// A theme or size change judges every slide (its master, its shapes): all parsed first.
	if (op.family === "design" && judgesEverySlide(op)) for (const ref of deck.slides) slides.add(ref)

	if (op.family === "slide") {
		if (op.kind === "delete" || op.kind === "hide" || op.kind === "move") for (const ref of op.slides) slides.add(ref)
		if (op.kind === "duplicate" || op.kind === "setLayout" || op.kind === "reset") slides.add(op.slide)
		if (op.kind === "delete") for (const ref of await source.linkingTo(op.slides, deck)) slides.add(ref)
		// A delete and a restore change the jumps to their slides: the pages they are on are proved while they say what their
		// markup does.
		if (op.kind === "delete" || op.kind === "restore")
			for (const { site } of jumpsTo(deck, namedSlides(op))) slides.add(site.shape.slide)
		// Pages of another deck take a layout of the master of the page they follow (apply/slide.ts importLayout).
		if (op.kind === "import")
			for (const ref of [deck.slides[op.at - 1], deck.slides[op.at]]) if (ref !== undefined) await parts.slide(ref, slicing)
	}

	// What is pasted may hold edits its markup does not: its page is proved without it.
	if (op.family === "shape" && op.kind === "paste") slides.add(op.slide)

	for (const ref of slides) {
		if (!deck.nodes.has(ref) && !deck.slides.includes(ref)) continue

		const node = await parts.slide(ref, slicing)

		// A page the op changes only around its shapes is proved when an op first rewrites them.
		if (state.proved.has(ref) || node.kind !== "slide" || unproved.has(ref)) continue

		const lockedBefore = new Set<ShapeNode>()
		const collect = (shapes: readonly ShapeNode[]): void => {
			for (const shape of shapes) {
				if (shape.lock !== undefined) lockedBefore.add(shape)
				if (shape.children !== undefined) collect(shape.children)
			}
		}
		const notify = (shapes: readonly ShapeNode[]): void => {
			for (const shape of shapes) {
				if (shape.lock === "proofFailed" && !lockedBefore.has(shape))
					session.emit({
						type: "notice",
						notice: { kind: "lock", shape: { slide: node.ref, id: shape.id }, reason: "proofFailed" }
					})
				if (shape.children !== undefined) notify(shape.children)
			}
		}

		collect(node.shapes)
		state.proved.set(ref, proveOdpSlide({ deck, slide: node, source }))
		notify(node.shapes)
	}

	// A crop of a source picture is written in lengths of its image's own size: read from the entry's header.
	await prepareOdpPictureOp(deck, op, parts.opc, slicing)
	// A chart op's chart object, its own table, a new workbook's cells (apply/chart.ts).
	await prepareChartOp(deck, op, odpChartSource(parts), slicing)
}

// An ODP page's copy reads from its source's markup and holds the locks the source's proof set, so it has that proof: its
// shapes may hold edits its source took since, which no markup says yet.
function shareProofs(state: EditState, op: DeckOp): void {
	if (op.family === "batch") {
		for (const each of op.ops) shareProofs(state, each)
	} else if (op.family === "slide" && op.kind === "duplicate" && op.ref !== undefined) {
		const tally = state.proved.get(op.slide)

		if (tally !== undefined) state.proved.set(op.ref, tally)
	}
}

// What the session reads its deck from: another after a save's commit.
function baseOf(session: EngineSession): unknown {
	return odpParts(session.deck) ?? pptxParts(session.deck)?.epoch
}

// What `read` makes of the deck. Its reads wait for a save's commit, which moves the session onto the file it made: what was
// read or planned from the one before is not that file's (a copy no save had written has a part of its own there, a
// source another place), so all of it is read again.
async function fromOneBase<T>(session: EngineSession, read: () => Promise<T>): Promise<T> {
	for (;;) {
		const base = baseOf(session)

		try {
			const made = await read()

			if (baseOf(session) === base) return made
		} catch (error) {
			if (baseOf(session) === base) throw error
		}
	}
}

// Everything a step's ops need before any of them applies (prepareOp).
async function prepare(
	session: EngineSession,
	state: EditState,
	ops: readonly DeckOp[],
	slicing: CallContext["slicing"] | undefined,
	options: EditOptions
): Promise<void> {
	await fromOneBase(session, async () => {
		for (const op of ops) await prepareOp(session, state, op, slicing, options)
	})
}

// Everything an op needs before it applies: its slides parsed and proved, their relationships, and for the
// structure ops the reference graph, the slides that jump to a deleted one, and the parts an inverse holds.
async function prepareOp(
	session: EngineSession,
	state: EditState,
	op: DeckOp,
	slicing: CallContext["slicing"] | undefined,
	options: EditOptions
): Promise<void> {
	reconcileRestored(session, state)

	// A batch's ops each, before any applies (they name what the deck has now).
	if (op.family === "batch") {
		for (const each of op.ops) await prepareOp(session, state, each, slicing, options)

		return
	}

	// A notes or comment op's slide, its comments and the deck's comment facts.
	await prepareReview(session, op, slicing)

	if (session.deck.format === "odp") return prepareOdp(session, state, op, slicing)

	const parts = partsOf(session)
	const deck = session.deck
	// Only a listed slide is read from the package (a deleted one's ref may still name its old part).
	const parse = async (ref: SlideRef): Promise<SlideNode | undefined> => {
		const held = deck.nodes.get(ref)

		if (held !== undefined) return held
		if (!deck.slides.includes(ref) || parts.partOf(ref) === undefined) return undefined

		return parts.slide(ref, slicing)
	}
	const slides = slidesOf(opTouches(op))

	// A delete of a master's placeholder gives the slides that take a box straight from it that box as their own
	// (apply/shape.ts withKeptBoxes): every slide is read to find them, those found are proved like any an op writes. One
	// that does not read shows no shape to give a box.
	if (op.family === "shape" && op.kind === "delete") {
		const master = deck.nodes.get(op.slide)

		if (
			master !== undefined &&
			keepsMasterBoxes(deck, master, op) &&
			op.shapes.some(id => findShape(master.shapes, id)?.shape.ph !== undefined)
		)
			for (const ref of deck.slides) {
				const node = await parse(ref).catch((error: unknown) => {
					if (error instanceof PresentationError) return undefined

					throw error
				})
				const layout = node?.parent === undefined ? undefined : deck.nodes.get(node.parent)

				if (
					node !== undefined &&
					layout?.parent === master.ref &&
					node.shapes.some(shape => shape.xfrm === undefined && inheritLevels(deck, node, shape).match === "master")
				)
					slides.add(ref)
				else if (node !== undefined) useSlide(session, ref)
			}
	}

	// A theme or size change judges every slide (its master, its shapes): all parsed first.
	if (op.family === "design" && judgesEverySlide(op)) for (const ref of deck.slides) slides.add(ref)

	if (op.family === "slide") {
		if (op.kind === "delete" || op.kind === "hide" || op.kind === "move" || op.kind === "setHeaderFooter")
			for (const ref of op.slides) slides.add(ref)
		if (op.kind === "duplicate" || op.kind === "setLayout" || op.kind === "reset") slides.add(op.slide)
	}

	// Header and Footer puts each slide's placeholders at its layout's: the layouts read first.
	if (op.family === "slide" && op.kind === "setHeaderFooter")
		for (const ref of op.slides) {
			const layout = (await parse(ref))?.parent

			if (layout !== undefined && !deck.nodes.has(layout) && deck.layouts.includes(layout)) await parts.slide(layout, slicing)
		}

	// A new slide shows the footers of the nearest slide on a layout alike (apply/slide.ts footerSource), else of the
	// slide it follows: the candidates and their layouts read in footerSource's order, up to the first one alike.
	if (op.family === "slide" && op.kind === "add") {
		const readLayout = async (ref: SlideRef | undefined): Promise<void> => {
			if (ref !== undefined && !deck.nodes.has(ref) && deck.layouts.includes(ref)) await parts.slide(ref, slicing)
		}

		await readLayout(op.layout)

		const layout = deck.nodes.get(op.layout)
		const at = Math.max(0, Math.min(op.at, deck.slides.length))

		// A layout the deck does not have refuses the add: nothing to read for it.
		if (layout?.kind === "layout")
			for (const index of footerCandidates(deck.slides.length, at)) {
				const ref = deck.slides[index] as SlideRef

				await readLayout((await parse(ref))?.parent)

				if (footerAlike(deck, ref, layout)) break
			}
	}

	// Slides of another deck take a layout of the master of the slide they follow: it and the layouts read first.
	if (op.family === "slide" && op.kind === "import") {
		for (const ref of [deck.slides[op.at - 1], deck.slides[op.at]]) if (ref !== undefined) await parse(ref)
		for (const ref of deck.layouts) if (!deck.nodes.has(ref)) await parts.slide(ref, slicing)
	}

	// A paste or a duplicate names no shape before it applies: its slide is read (its relationships, its scope) first.
	if (op.family === "shape" && (op.kind === "paste" || op.kind === "duplicate")) slides.add(op.slide)

	for (const ref of slides) {
		const node = await parse(ref)

		if (node === undefined) continue

		await readSlideFacts(state, parts, node)
		// A transition op writes no shape (the slide's p:transition only, emit/transition.ts), so its slides need no
		// shape proof; an op that writes shapes on them proves them when it comes.
		if (op.family !== "transition" && op.family !== "comment" && op.family !== "notes") await prove(session, state, node, options)
	}

	// A duplicate's source notes, read: the copy's notes are a copy of the model's (or none), never decided later from
	// the package (where an undo since the last save may have left notes the source no longer has).
	if (op.family === "slide" && op.kind === "duplicate") {
		const notes = deck.nodes.get(op.slide)?.notes

		if (notes !== undefined && !deck.nodes.has(notes)) await parts.slide(notes, slicing)
	}

	// The diagram parts a smartart op reads (apply/smartart.ts), parsed beside the package's other documents; one past
	// the XML part budget is not read (the op is refused).
	const definitionType = deckDefinitionType(op)

	for (const part of [...diagramPartsOf(deck, op), ...(definitionType === undefined ? [] : diagramPartsOfType(parts, definitionType))]) {
		if (isRawPart(part) || parts.document(part) !== undefined) continue

		if (!parts.opc.has(part)) {
			// A restored slide's frame names the diagram parts its restore held (no save since wrote them back).
			const held = heldRestorePart(state, deck, part) ?? carriedPart(deck, part)

			if (held === undefined) continue
			if (held.bytes.length > parts.budgets.xmlPartBytes) throw new PresentationError("tooLarge", `diagram part ${part}`)

			let document: XmlDocument

			try {
				document = parseXml(held.bytes)
			} catch {
				// Held markup that does not read: the file's fault, refused as such (never as a missing part).
				throw new PresentationError("malformed", `diagram part ${part}`)
			}

			parts.adopt(part, document)

			continue
		}

		if ((parts.opc.entry(part)?.uncompressedSize ?? 0) > parts.budgets.xmlPartBytes) continue

		parts.adopt(part, await parts.opc.xml(part))
	}

	// A picture put into a diagram whose data holds pictures of its own: that data part's relationships name them.
	for (const part of diagramPicturePartsOf(deck, op)) {
		// A pasted diagram's data no save stored yet relates its pictures through what the paste carried for it.
		if (!parts.opc.has(part) && carriedPart(deck, part) !== undefined)
			cacheOf(state, parts).relationships.set(partKey(part), withHeldRelationships(deck, part, new Relationships([])))

		await relationshipsOf(state, parts, part)
	}

	// A chart op's chart part, its embedded workbook, a new workbook's cells, an inserted chart's workbook.
	await prepareChartOp(deck, op, chartPartSource(session, parts), slicing)

	// A layout's delete judges every slide (none may follow it) and holds the layout's parts; its restore compares them.
	if (op.family === "slide" && (op.kind === "deleteLayout" || op.kind === "restoreLayout")) {
		const readHeld = async (part: string): Promise<void> => {
			await readBytes(state, parts, part)
			await readBytes(state, parts, relationshipsPartName(part))
		}

		if (op.kind === "restoreLayout") {
			for (const part of op.parts) if (parts.opc.has(part.name)) await readHeld(part.name)

			return
		}

		for (const ref of deck.slides) await parse(ref)

		await loadFacts(state, parts, slicing)

		const layout = deck.nodes.get(op.layout)
		const name = layout === undefined ? undefined : basePart(parts, layout)

		if (name === undefined) return

		const facts = factsOf(state)
		const own = new Set([name, ...ownedParts(facts, name)])

		for (const part of own) await readHeld(part)

		// The parts only the layout or its owned parts refer to (its picture, a diagram's picture) go with it on the next save: held within the same
		// budget as a slide delete's, so an undo after that save puts them back.
		const shared = [...partRemoval(deck, op.layout, facts, partOf(deck, parts))].filter(part => !own.has(part) && parts.opc.has(part))
		let size = 0

		for (const part of shared) size += parts.opc.entry(part)?.uncompressedSize ?? 0

		if (size <= state.history.limits.maxBytes / SHARED_SHARE) for (const part of shared) await readHeld(part)

		await readLeaving(state, parts, deck, own, shared, size)

		return
	}

	if (op.family !== "slide" || !(op.kind === "delete" || op.kind === "restore" || op.kind === "duplicate")) return

	await loadFacts(state, parts, slicing)

	const facts = factsOf(state)
	const graph = cacheOf(state, parts).facts ?? new Map<string, PartReference[]>()
	const read = async (part: string): Promise<void> => {
		await readBytes(state, parts, part)
		await readBytes(state, parts, relationshipsPartName(part))
	}

	if (op.kind === "restore") {
		for (const entry of op.slides) for (const part of entry.parts) await read(part.name)

		return
	}

	if (op.kind === "duplicate") return

	const named = op.slides.map(ref => {
		const node = deck.nodes.get(ref)

		return node === undefined ? parts.partOf(ref) : (basePart(parts, node) ?? node.part)
	})

	for (const name of named) if (name !== undefined) for (const part of [name, ...ownedParts(facts, name)]) await read(part)

	// Slides jumping to a deleted one are parsed and proved, so their jumps are rewritten (or the delete refused
	// on a locked shape).
	const targets = new Set(named)
	const gone = new Set(op.slides)

	for (const ref of deck.slides) {
		const part = parts.partOf(ref)

		if (part === undefined || deck.nodes.has(ref) || gone.has(ref)) continue
		if ((graph.get(part) ?? []).some(reference => reference.kind === "slide" && targets.has(reference.part))) await parse(ref)
	}

	for (const { site } of jumpsTo(deck, gone)) {
		const node = deck.nodes.get(site.shape.slide)

		if (node === undefined) continue

		await readSlideFacts(state, parts, node)
		await prove(session, state, node, options)
	}

	// The shared parts the delete removes (a picture only these slides show) are held with it, within a budget: an
	// undo after the save that removed them puts them back. Past the budget the undo is refused once they are gone.
	const own = new Set<string>()

	for (const name of named) if (name !== undefined) for (const part of [name, ...ownedParts(facts, name)]) own.add(part)

	const shared = planDelete(deck, op.slides, facts, partOf(deck, parts)).remove.filter(part => !own.has(part))
	let size = 0

	for (const part of shared) size += parts.opc.entry(part)?.uncompressedSize ?? 0

	if (size <= state.history.limits.maxBytes / SHARED_SHARE) for (const part of shared) await read(part)

	await readLeaving(state, parts, deck, own, shared, size)
}

// What a delete holds of leavingParts beside its `shared` parts of `size` bytes, as far as their budget goes.
async function readLeaving(
	state: EditState,
	parts: PptxParts,
	deck: Deck,
	own: Iterable<string>,
	shared: readonly string[],
	size: number
): Promise<void> {
	let held = size

	for (const part of leavingParts(state, parts, deck, own)) {
		if (shared.includes(part)) continue

		held += parts.opc.entry(part)?.uncompressedSize ?? 0

		if (held > state.history.limits.maxBytes / SHARED_SHARE) return

		await readBytes(state, parts, part)
		await readBytes(state, parts, relationshipsPartName(part))
	}
}

function unique(touches: readonly Touch[]): Touch[] {
	return [...new Map(touches.map(touch => [touchKey(touch), touch])).values()]
}

// The shapes whose jumps a restore brings back to life.
function revivedTouches(deck: Deck, op: DeckOp): Touch[] {
	if (op.family === "batch") return op.ops.flatMap(each => revivedTouches(deck, each))

	return op.family === "slide" && op.kind === "restore" ? jumpTouches(revivedJumps(deck, namedSlides(op))) : []
}

// What an op will touch, as far as the model tells before it applies: its own touches and the shapes and notes
// its inverse will name (the children of a group, a deleted slide's notes, the placeholders a reset or a layout
// change rewrites).
function predictedTouches(deck: Deck, op: DeckOp): Touch[] {
	if (op.family === "batch") return op.ops.flatMap(each => predictedTouches(deck, each))

	const out = [...opTouches(op)]

	if (op.family === "shape" && (op.kind === "ungroup" || op.kind === "group")) {
		const node = deck.nodes.get(op.slide)
		const ids =
			op.kind === "ungroup" ? (findShape(node?.shapes ?? [], op.group)?.shape.children ?? []).map(child => child.id) : op.shapes

		for (const id of ids) out.push({ kind: "shape", slide: op.slide, shape: id, dirt: { kind: "node" } })
	}

	// A pptx group holding shapes an op moves, copies or deletes is fitted to its members in the same step.
	if (op.family === "shape" && deck.format !== "odp") {
		const fits =
			op.kind === "setXfrm"
				? { slide: op.target.slide, ids: [op.target.id] }
				: op.kind === "setXfrms" && op.exact !== true
					? { slide: op.slide, ids: op.xfrms.map(each => each.id) }
					: op.kind === "delete" || op.kind === "duplicate" || op.kind === "align" || op.kind === "distribute"
						? { slide: op.slide, ids: op.shapes }
						: undefined
		const shapes = fits === undefined ? undefined : deck.nodes.get(fits.slide)?.shapes

		if (fits !== undefined && shapes !== undefined)
			for (const group of holdingGroups(shapes, new Set(fits.ids)))
				out.push({ kind: "shape", slide: fits.slide, shape: group.id, dirt: { kind: "xfrm" } })
	}

	// A move (an autofit's growth included) re-routes the connectors glued to what it moves (their boxes, their groups'
	// fitted to them); a delete unglues the ends that were on what it deletes (their nodes).
	{
		const moves =
			op.family === "shape"
				? op.kind === "setXfrm"
					? op.target.slide
					: (op.kind === "setXfrms" && op.exact !== true) ||
						  op.kind === "align" ||
						  op.kind === "distribute" ||
						  op.kind === "delete"
						? op.slide
						: undefined
				: op.family === "text" && op.kind === "setAutofitResult" && op.height !== undefined
					? op.target.slide
					: undefined
		const shapes = moves === undefined ? undefined : deck.nodes.get(moves)?.shapes
		const dirt = op.family === "shape" && op.kind === "delete" ? ({ kind: "node" } as const) : ({ kind: "xfrm" } as const)

		if (moves !== undefined && shapes !== undefined)
			for (const id of gluedIds(shapes)) out.push({ kind: "shape", slide: moves, shape: id, dirt })
	}

	// A content op on a shape backed by source is undone by replacing the shape (its node).
	if (
		(op.family === "shape" &&
			(op.kind === "setProps" ||
				op.kind === "patchLine" ||
				op.kind === "patchEffects" ||
				op.kind === "setStyle" ||
				op.kind === "setAlt" ||
				op.kind === "setAction")) ||
		(op.family === "text" && op.kind === "setStyleColor")
	) {
		out.push({ kind: "shape", slide: op.target.slide, shape: op.target.id, dirt: { kind: "node" } })
	}

	// Header and Footer changes or takes off the footer placeholders the slides have.
	if (op.family === "slide" && op.kind === "setHeaderFooter")
		for (const ref of op.slides)
			for (const shape of deck.nodes.get(ref)?.shapes ?? [])
				if (shape.ph?.type === "dt" || shape.ph?.type === "ftr" || shape.ph?.type === "sldNum")
					out.push({ kind: "shape", slide: ref, shape: shape.id, dirt: { kind: "node" } })

	if (op.family === "slide" && op.kind === "delete") {
		for (const ref of op.slides) {
			const notes = deck.nodes.get(ref)?.notes

			if (notes !== undefined) out.push({ kind: "slide", slide: notes, dirt: { kind: "node" } })
		}

		out.push(...jumpTouches(jumpsTo(deck, namedSlides(op))))
	}

	out.push(...revivedTouches(deck, op), ...predictedSizeTouches(deck, op), ...predictedDesignTouches(deck, op))

	if (op.family === "slide" && (op.kind === "reset" || op.kind === "setLayout")) {
		for (const shape of deck.nodes.get(op.slide)?.shapes ?? []) {
			if (shape.ph === undefined) continue

			const target = { kind: "shape", slide: op.slide, shape: shape.id } as const

			out.push({ ...target, dirt: { kind: "xfrm" } }, { ...target, dirt: { kind: "node" } })

			for (const group of ["geometry", "fill", "ln", "effects", "bevel", "bodyPr"] as const)
				out.push({ ...target, dirt: { kind: "props", group } })
		}
	}

	return out
}

const ABSENT_BEFORE: Fingerprint = { digest: "", exists: false }

const SHAPE_DIRTS: readonly Dirt[] = [
	{ kind: "node" },
	{ kind: "xfrm" },
	{ kind: "text" },
	...(["geometry", "fill", "ln", "effects", "bevel", "bodyPr", "style"] as const).map(group => ({ kind: "props", group }) as const)
]
const SLIDE_PART_DIRTS: readonly Dirt[] = (
	["background", "timing", "transition", "hf", "clrMapOvr", "attributes", "notes", "comments"] as const
).map(part => ({ kind: "slidePart", part }) as const)

// A whole node stands for every key under it (a shape's xfrm, groups and text; a slide's parts and every shape on
// it), so a step replacing or removing a node records what each of them was and became.
function expandTouches(deck: Deck, touches: readonly Touch[]): Touch[] {
	const out: Touch[] = [...touches]
	const shapeKeys = (slide: SlideRef, shapes: readonly ShapeNode[]): void => {
		for (const shape of shapes) {
			for (const dirt of SHAPE_DIRTS) out.push({ kind: "shape", slide, shape: shape.id, dirt })
			if (shape.children !== undefined) shapeKeys(slide, shape.children)
		}
	}

	for (const touch of touches) {
		if ((touch.kind !== "shape" && touch.kind !== "slide") || touch.dirt.kind !== "node") continue

		if (touch.kind === "shape") {
			for (const dirt of SHAPE_DIRTS) out.push({ kind: "shape", slide: touch.slide, shape: touch.shape, dirt })

			const children = findShape(deck.nodes.get(touch.slide)?.shapes ?? [], touch.shape)?.shape.children

			if (children !== undefined) shapeKeys(touch.slide, children)
		} else {
			for (const dirt of SLIDE_PART_DIRTS) out.push({ kind: "slide", slide: touch.slide, dirt })

			shapeKeys(touch.slide, deck.nodes.get(touch.slide)?.shapes ?? [])
		}
	}

	return unique(out)
}

// The sibling-order keys of every parent (the tree and each group) on the slides a whole node of `touches` is on.
function orderKeys(deck: Deck, touches: readonly Touch[]): TouchKey[] {
	const slides = new Set<SlideRef>()

	for (const touch of touches)
		if ((touch.kind === "shape" || touch.kind === "slide") && touch.dirt.kind === "node") slides.add(touch.slide)

	const out: TouchKey[] = []
	const groups = (slide: SlideRef, shapes: readonly ShapeNode[]): void => {
		for (const shape of shapes) {
			if (shape.kind !== "grpSp") continue

			out.push(orderKey(slide, shape.id))
			groups(slide, shape.children ?? [])
		}
	}

	for (const slide of slides) {
		const node = deck.nodes.get(slide)

		if (node === undefined) continue

		out.push(orderKey(slide, 0))
		groups(slide, node.shapes)
	}

	return out
}

// Tells the touches that lie on a node one of `named` names whole: that shape, or that slide or a shape on it.
export function coveringNodes(named: readonly Touch[]): (touch: Touch) => boolean {
	const slides = new Set<SlideRef>()
	const shapes = new Map<SlideRef, Set<number>>()

	for (const touch of named) {
		if ((touch.kind !== "shape" && touch.kind !== "slide") || touch.dirt.kind !== "node") continue

		if (touch.kind === "slide") slides.add(touch.slide)
		else {
			const ids = shapes.get(touch.slide)

			if (ids === undefined) shapes.set(touch.slide, new Set([touch.shape]))
			else ids.add(touch.shape)
		}
	}

	return touch =>
		(touch.kind === "shape" && (slides.has(touch.slide) || shapes.get(touch.slide)?.has(touch.shape) === true)) ||
		(touch.kind === "slide" && slides.has(touch.slide))
}

// What an op made, once applied: the touches its applied form names that its request did not (an allocated shape
// id, a new slide ref) and a new slide's notes.
function madeTouches(deck: Deck, requested: DeckOp, applied: DeckOp): Touch[] {
	if (requested.family === "batch" && applied.family === "batch")
		return applied.ops.flatMap((each, index) => madeTouches(deck, requested.ops[index] ?? each, each))

	const asked = new Set(opTouches(requested).map(touchKey))
	const out = opTouches(applied).filter(touch => !asked.has(touchKey(touch)))

	if (applied.family === "slide" && (applied.kind === "add" || applied.kind === "duplicate") && applied.ref !== undefined) {
		const notes = deck.nodes.get(applied.ref)?.notes

		if (notes !== undefined) out.push({ kind: "slide", slide: notes, dirt: { kind: "node" } })
	}

	return out
}

function burstOf(op: DeckOp): string | undefined {
	// A typed body with the box its autofit sized (autofitOp): the burst of its text.
	if (op.family === "batch") {
		const [text, box] = op.ops

		return op.ops.length === 2 &&
			text?.family === "text" &&
			text.kind === "setText" &&
			box?.family === "shape" &&
			box.kind === "setXfrm" &&
			box.target.slide === text.target.slide &&
			box.target.id === text.target.id
			? burstOf(text)
			: undefined
	}

	if (op.family === "text" && op.kind === "setText" && op.burst !== undefined) {
		return `text:${String(op.target.slide)}:${String(op.target.id)}:${String(op.burst)}`
	}

	if (op.family === "table" && op.kind === "setCellText" && op.burst !== undefined) {
		return `cell:${String(op.target.slide)}:${String(op.target.id)}:${String(op.row)}:${String(op.col)}:${String(op.burst)}`
	}

	return undefined
}

// `list` is the deck's slide list before the step: an apply replaces `deck.slides` and never changes it in place, so
// holding the array costs nothing and a step that left the list alone leaves the same array.
function changed(session: EngineSession, state: EditState, touches: readonly Touch[], list: readonly SlideRef[]): void {
	const deck = session.deck

	const touched = slidesOf(touches)

	// What the history's ops and fingerprints name stays parsed for the session, and its thumbnails are looked up from
	// its parsed model only.
	pinSlides(session, touched)
	forgetThumbnailStamps(session, touched)

	// The slide list (its order, and each slide's hidden flag) and the sections, re-sent when an op changed them. A
	// layout's or master's attributes (a rename) are no slide's: the few layouts and masters are looked up, not the slides.
	const listChanged = touches.some(
		touch =>
			(touch.kind === "presentation" && (touch.what === "slideList" || touch.what === "sections")) ||
			(touch.kind === "slide" &&
				touch.dirt.kind === "slidePart" &&
				touch.dirt.part === "attributes" &&
				!deck.layouts.includes(touch.slide) &&
				!deck.masters.includes(touch.slide))
	)
	const showChanged = touches.some(touch => touch.kind === "presentation" && touch.what === "show")
	const viewAidsChanged = touches.some(touch => touch.kind === "presentation" && touch.what === "viewAids")
	// The custom shows: edited, or a slide they hold deleted or put back.
	const customShowsChanged = touches.some(touch => touch.kind === "presentation" && touch.what === "customShows")
	// A design op: the slide size, or masters and layouts added or dropped (node touches on nodes no slide list holds).
	// A layout or master renamed, added or removed (the Slide Master view's commands) is one too.
	const designChanged = touches.some(
		touch =>
			(touch.kind === "presentation" && (touch.what === "size" || touch.what === "layoutList")) ||
			(touch.kind === "slide" &&
				(touch.dirt.kind === "node" || (touch.dirt.kind === "slidePart" && touch.dirt.part === "attributes")) &&
				(deck.masters.includes(touch.slide) || deck.layouts.includes(touch.slide) || !deck.nodes.has(touch.slide)))
	)

	session.emit({
		type: "changed",
		revision: state.history.revision,
		dirty: state.history.dirty,
		dirtyBytes: state.history.dirtyBytes,
		canUndo: state.history.canUndo,
		canRedo: state.history.canRedo,
		step: state.history.current,
		slides: changedSlides(deck, touches, list),
		...(listChanged || showChanged || customShowsChanged || designChanged || viewAidsChanged
			? {
					info: {
						...(listChanged
							? {
									slides: deck.slides.map(ref => ({
										ref,
										hidden: deck.nodes.get(ref)?.hidden ?? deck.hiddenSlides?.has(ref) ?? false
									})),
									sections: deck.sections
								}
							: {}),
						...(showChanged ? { show: deck.show } : {}),
						...(viewAidsChanged ? slideViewAids(deck) : {}),
						...(customShowsChanged ? { customShows: deck.customShows } : {}),
						...(designChanged
							? {
									size: { ...deck.size },
									layouts: designLayouts(deck),
									design: designInfo(deck, part => pptxParts(deck)?.theme(part))
								}
							: {})
					}
				}
			: {})
	})
}

// The slides a step changed: the ones it touched, those a list change renumbered (a slide-number field shows its place
// without the step touching it), and the layouts and masters it touched with every slide drawn on them (a slide not
// parsed now may be, its thumbnail stale). Removed refs are left out.
function changedSlides(deck: Deck, touches: readonly Touch[], list: readonly SlideRef[]): SlideRef[] {
	const touched = slidesOf(touches)
	const levels = new Set<SlideRef>()

	for (const ref of touched) if (deck.layouts.includes(ref) || deck.masters.includes(ref)) levels.add(ref)

	const inherits = (ref: SlideRef): boolean => {
		const node = deck.nodes.get(ref)

		if (node === undefined) return true

		for (let parent = node.parent; parent !== undefined; parent = deck.nodes.get(parent)?.parent) if (levels.has(parent)) return true

		return false
	}
	const out = new Set<SlideRef>(levels)

	if (list === deck.slides) {
		for (const ref of touched) if (deck.slides.includes(ref)) out.add(ref)
	} else {
		// The renumbered refs come from the list itself; a touched ref is checked against it once.
		const listed = new Set(deck.slides)

		for (const ref of touched) if (listed.has(ref)) out.add(ref)
		for (const ref of renumberedSlides(deck, list)) out.add(ref)
	}

	if (levels.size > 0) {
		for (const ref of deck.layouts) if (inherits(ref)) out.add(ref)
		for (const ref of deck.slides) if (inherits(ref)) out.add(ref)
	}

	return [...out]
}

// A slide delete turned jumps to the deleted slides into "next slide": the page is told (its inverse holds them).
function reportJumps(session: EngineSession, op: DeckOp, inverse: Inverse): void {
	if (op.family !== "slide" || op.kind !== "delete") return

	const jumps = inverse.ops.flatMap(back =>
		back.family === "slide" && back.kind === "restore" ? back.slides.flatMap(entry => entry.jumps ?? []) : []
	)

	if (jumps.length === 0) return

	const shapes = new Map<string, ShapeRef>()

	for (const { site } of jumps) shapes.set(`${String(site.shape.slide)}:${String(site.shape.id)}`, site.shape)

	session.emit({ type: "notice", notice: { kind: "jumpsRewritten", count: jumps.length, shapes: [...shapes.values()] } })
}

// The open body laid out again when the step touched its shape (none while the text capability is not built), or that
// the step took it away: nothing to seed, and nothing refused.
async function openBodyAfter(
	context: CallContext,
	open: ShapeRef | undefined,
	touches: readonly Touch[]
): Promise<{ readonly seed?: TextSeed; readonly gone?: BodyGone }> {
	if (open === undefined || !touches.some(touch => touch.kind === "shape" && touch.slide === open.slide && touch.shape === open.id))
		return {}

	const node = context.session.deck.nodes.get(open.slide)

	// (An undo of notes made with their text: their pane follows the slide's notes.)
	if (node === undefined) return {}

	const gone = goneBody(node, open)

	if (gone !== undefined) return { gone }

	try {
		// The seed itself (in this turn already: the capability's would wait on it to make dormant notes again).
		return { seed: await textSeedOf(context, open) }
	} catch (error) {
		if (error instanceof PresentationError && error.reason === "notImplemented") return {}

		throw error
	}
}

// Whether the shape or table cell `open` names is not in the model any more (a cell another covers holds no body).
function goneBody(node: SlideNode, { cell, ...target }: ShapeRef): BodyGone | undefined {
	const shape = findShape(node.shapes, target.id)?.shape

	if (shape === undefined) return {}
	if (cell === undefined) return undefined

	const rows = shape.frame?.kind === "table" ? shape.frame.table.rows : []
	let row = Math.min(cell.row, rows.length - 1)
	let col = Math.min(cell.col, (rows[row]?.cells.length ?? 0) - 1)

	while (col > 0 && rows[row]?.cells[col]?.hMerge === true) col--
	while (row > 0 && rows[row]?.cells[col]?.vMerge === true) row--

	if (row === cell.row && col === cell.col) return undefined

	return rows[row]?.cells[col] === undefined ? {} : { nearest: { ...target, cell: { row, col } } }
}

// Runs in the deck's turn: commands, undo, redo and a save's snapshot never interleave.
function serial<T>(session: EngineSession, task: () => Promise<T>): Promise<T> {
	return deckTurn(session.deck, async () => {
		try {
			return await task()
		} finally {
			states.get(session)?.cache.bytes.endTurn()
		}
	})
}

// A refused apply as a command result, carrying the detail its family built (for logs, never shown raw).
function refusedResult(result: Refused): CommandResult {
	return result.detail === undefined
		? { ok: false, refusal: result.reason }
		: { ok: false, refusal: result.reason, detail: result.detail }
}

function refusal(error: unknown): CommandResult {
	if (error instanceof PresentationError) return { ok: false, refusal: error.reason }

	throw error
}

// The history's accounting of a step: its op, its inverse's typed values and bytes, what the families hold off its
// inverse's ops (an ODP design step's copied pages, a comment restore's comments), and the fingerprints it keeps.
function inverseWithBytes(inverse: Inverse): Inverse {
	let bytes = 0

	for (const op of inverse.ops) bytes += opBytesOf(op) + heldBytesOf(op)

	return { ops: inverse.ops, bytes }
}

// Heap estimates (V8, measured on 60-step histories): a map entry with its fingerprint object, and a touch.
const FINGERPRINT_ENTRY = 400
const TOUCH_BYTES = 256

function fingerprintBytes(map: ReadonlyMap<TouchKey, Fingerprint>): number {
	let bytes = 0

	for (const [key, value] of map) bytes += FINGERPRINT_ENTRY + 2 * (key.length + value.digest.length) + 8 * (value.order?.length ?? 0)

	return bytes
}

// `open`: the body open in the text editor view, answered as a seed when the step touched it. `group`: the history
// group the step joins (DeckHistory).
async function command(context: CallContext, asked: DeckOp, options: EditOptions, open?: ShapeRef, group?: string): Promise<CommandResult> {
	const session = context.session
	const state = stateOf(session)
	return serial(session, async () => {
		if (session.deck.gate.length > 0) return { ok: false, refusal: "viewOnly" }

		// A duplicate's copy is made in this turn: undo, redo or an edit queued after it cannot land between the two.
		const op = await fromOneBase(session, () =>
			duplicateCarried(context, asked, async probe => {
				await prepare(session, state, [probe], context.slicing, options)

				return contextFor(session, state)
			})
		)

		await reviveFor(session, state, op, context.slicing, options)

		const revision = state.history.revision
		// A body PowerPoint autofits takes the fit of its new text in the same step.
		const fitted = await autofitOp(session, op, context.slicing)
		const result = await applyStep(session, state, fitted, context.slicing, options, group)

		// A grouped command's refusal names the history's revision as it left it (CommandResult).
		if (!result.ok) return group === undefined ? result : { ...result, revision: state.history.revision }

		if (open === undefined || state.history.revision === revision) return result

		return { ...result, ...(await openBodyAfter(context, open, state.history.peekUndo()?.touches ?? [])) }
	})
}

// The revision a page first saw for a step: notes made again from dormant ones keep their first one.
function originOf(state: EditState, revision: number): number {
	return state.origins.get(revision) ?? revision
}

// Makes dormant notes again (the same op: the same refs and part) when an op names their body, before it applies:
// as one provisional step, so the text that follows continues it.
async function reviveFor(
	session: EngineSession,
	state: EditState,
	op: DeckOp,
	slicing: CallContext["slicing"] | undefined,
	options: EditOptions
): Promise<void> {
	const named = "target" in op && typeof op.target === "object" ? (op.target as { readonly slide?: SlideRef }).slide : undefined

	if (named !== undefined) await revive(session, state, named, slicing, options)
}

async function revive(
	session: EngineSession,
	state: EditState,
	notes: SlideRef,
	slicing: CallContext["slicing"] | undefined,
	options: EditOptions
): Promise<void> {
	const dormant = dormantNotesOfBody(session, notes)

	if (dormant === undefined) return

	clearDormantNotes(session, dormant.slide)

	const slide = session.deck.nodes.get(dormant.slide)

	if (!session.deck.slides.includes(dormant.slide) || slide === undefined || slide.notes !== undefined) return

	const made = await applyStep(session, state, dormant.op, slicing, options)

	if (made.ok) state.origins.set(made.revision, dormant.origin)
}

// The text capability's half: a seed or a layout of a dormant notes body makes the notes again first (in the deck's
// turn, as any op).
// (Called before the capability checks its arguments: anything but a shape ref is the capability's to refuse.)
export async function reviveNotesFor(context: CallContext, shape: unknown): Promise<void> {
	if (typeof shape !== "object" || shape === null || !("slide" in shape)) return

	const session = context.session
	const notes = (shape as ShapeRef).slide

	if (dormantNotesOfBody(session, notes) === undefined) return

	const state = stateOf(session)

	await serial(session, () => revive(session, state, notes, context.slicing, {}))
}

// The first text put in notes the last step made (notes.setNotes on a slide, then setText on its notes body): one step
// with it, so a single undo takes the notes slide away with its text and nothing empty is left to save.
function continuesNotes(deck: Deck, history: DeckHistory, op: DeckOp): boolean {
	const top = history.peekUndo()

	if (top === undefined || top.op.family !== "notes" || top.op.kind !== "setNotes") return false
	if (op.family !== "text" || op.kind !== "setText") return false

	return deck.nodes.get(top.op.slide)?.notes === op.target.slide
}

// One op prepared, applied and pushed as a step (inside the deck's turn), joining `group` when given.
async function applyStep(
	session: EngineSession,
	state: EditState,
	op: DeckOp,
	slicing: CallContext["slicing"] | undefined,
	options: EditOptions,
	group?: string
): Promise<CommandResult> {
	try {
		await prepare(session, state, [op], slicing, options)
	} catch (error) {
		return refusal(error)
	}

	const deck = session.deck
	const predicted = expandTouches(deck, predictedTouches(deck, op))
	const before = fingerprintTouches(predicted, state.fingerprint)
	const ordersBefore = orderKeys(deck, predicted)

	for (const key of ordersBefore) before.set(key, state.fingerprint(key))

	// Notes started with nothing in them on a slide without notes: nothing the user sees yet (provisional).
	const provisional =
		op.family === "notes" && op.kind === "setNotes" && op.body.paragraphs.length === 0 && deck.nodes.get(op.slide)?.notes === undefined
	const list = deck.slides
	// A value the format cannot hold is refused here, where the user sets it: in the model it would refuse every save.
	const unheld = deck.format === "odp" ? odpOpRefusal(deck, op) : undefined
	const result = unheld ?? applyOp(deck, op, contextFor(session, state))

	if (result.kind === "refused") return refusedResult(result)
	// Nothing to undo means nothing changed (aligning one shape to itself): no step.
	if (result.inverse.ops.length === 0) return { ok: true, revision: state.history.revision, dirty: state.history.dirty }

	if (deck.format === "odp") shareProofs(state, result.op)

	const named = unique([
		...madeTouches(deck, op, result.op),
		...opTouches(result.op),
		...result.inverse.ops.flatMap(back => opTouches(back))
	])
	const touches = unique([...predicted, ...expandTouches(deck, named)])
	const full = new Map<TouchKey, Fingerprint>(before)
	const covered = coveringNodes(named)

	// What the op made (an allocated id or ref: first named once applied, under a node the op names) was absent before;
	// anything else it named only once applied is unknown before, so it reads dirty until its step leaves the saved range.
	for (const touch of touches) {
		const key = touchKey(touch)

		if (!full.has(key)) full.set(key, covered(touch) ? ABSENT_BEFORE : UNKNOWN_FINGERPRINT)
	}

	// Sibling orders: every parent on the touched slides was read before; one first seen now is a new group.
	for (const key of orderKeys(deck, touches)) if (!full.has(key)) full.set(key, ABSENT_BEFORE)

	const after = new Map<TouchKey, Fingerprint>()

	for (const key of full.keys()) after.set(key, state.fingerprint(key))

	const inverse = inverseWithBytes(result.inverse)
	const bytes = inverse.bytes + opBytesOf(result.op) + fingerprintBytes(full) + fingerprintBytes(after) + touches.length * TOUCH_BYTES

	const alone = { op: result.op, inverse, touches, before: full, after, bytes, burst: burstOf(result.op) }
	const step = group === undefined ? alone : { ...alone, group }

	// A group's step past the history budget would be trimmed away whole, so nothing could undo the group: the op is
	// taken back (its inverse prepared first, as an undo's) and refused "tooLarge", the history and the deck as they
	// were. Should taking it back fail, the op stays as a step of its own outside the group (the budget may trim the
	// group's step under it), refused "failed": the history matches the deck either way.
	if (!state.history.groupFits(step)) {
		const base = session.package

		if (await takenBack(session, state, result.inverse.ops, slicing, options)) {
			// A save's commit while the inverse was prepared read the op's keys with the op applied, and told the page
			// a dirty state read so: both follow the deck as it is again (no slide changed).
			if (session.package !== base) {
				state.history.reread(full.keys())
				session.emit({
					type: "changed",
					revision: state.history.revision,
					dirty: state.history.dirty,
					dirtyBytes: state.history.dirtyBytes,
					slides: []
				})
			}

			state.history.onRelease?.([{ ...step, id: 0 }])

			return { ok: false, refusal: "tooLarge" }
		}

		state.history.push(alone, { provisional })
		changed(session, state, touches, list)
		reportJumps(session, result.op, result.inverse)

		return { ok: false, refusal: "failed" }
	}

	const joins = group !== undefined && state.history.joinsTop({ group })

	state.history.push(step, { continues: continuesNotes(deck, state.history, result.op), provisional })
	changed(session, state, touches, list)
	reportJumps(session, result.op, result.inverse)

	return {
		ok: true,
		revision: state.history.revision,
		dirty: state.history.dirty,
		...(group === undefined ? {} : { group: joins ? "joined" : "started" })
	}
}

// An applied op's inverse prepared and applied before its step is pushed: whether the deck is as it was before it.
async function takenBack(
	session: EngineSession,
	state: EditState,
	inverse: readonly DeckOp[],
	slicing: CallContext["slicing"] | undefined,
	options: EditOptions
): Promise<boolean> {
	try {
		await prepare(session, state, inverse, slicing, options)
	} catch (error) {
		if (error instanceof PresentationError) return false

		throw error
	}

	return !isRefused(applyAll(session.deck, inverse, contextFor(session, state)))
}

// What a step does, in order: a continued one what the step it continues made first (its notes slide, then their text).
function stepOps(entry: HistoryStep): readonly DeckOp[] {
	return entry.lead === undefined ? [entry.op] : [entry.lead, entry.op]
}

// `top`: an undo of that step only (refused stale, nothing changed, while another is on top).
async function step(
	context: CallContext,
	direction: "undo" | "redo",
	open: ShapeRef | undefined,
	options: EditOptions,
	top?: number
): Promise<CommandResult> {
	const session = context.session
	const state = stateOf(session)

	return serial(session, async () => {
		const history = state.history

		if (top !== undefined && history.peekUndo()?.id !== top) return { ok: false, refusal: "stale" }

		// Notes started and left untyped are nothing the user sees: an undo takes them back and undoes what the user did
		// before them (the step they see), in the same call.
		if (direction === "undo") {
			const provisional = history.provisionalTop()

			if (provisional !== undefined) {
				const list = session.deck.slides
				const back = applyAll(session.deck, provisional.inverse.ops, contextFor(session, state))

				if (isRefused(back)) return refusedResult(back)

				history.retract()
				changed(session, state, provisional.touches, list)
			}
		}

		const entry = direction === "undo" ? history.peekUndo() : history.peekRedo()

		if (entry === undefined) return { ok: true, revision: history.revision, dirty: history.dirty }

		const ops = direction === "undo" ? entry.inverse.ops : stepOps(entry)
		const list = session.deck.slides

		try {
			await prepare(session, state, ops, context.slicing, options)
		} catch (error) {
			return refusal(error)
		}

		const result = applyAll(session.deck, ops, contextFor(session, state))

		if (isRefused(result)) return refusedResult(result)

		if (direction === "undo") {
			history.undone()
		} else {
			// A redo keeps the inverse it makes now (its bytes read from the base source as it is after any rebase).
			const fresh = result.inverses[0]

			if (fresh !== undefined) history.replaceInverse(entry, inverseWithBytes(fresh))

			history.redone()
		}

		changed(session, state, entry.touches, list)

		return { ok: true, revision: history.revision, dirty: history.dirty, ...(await openBodyAfter(context, open, entry.touches)) }
	})
}

// Takes back the step that made `revision` while it is still the last thing done (saves aside): its inverse applied
// and the history as it was before it (its redo branch back, no redo step left). Refused stale otherwise.
async function retract(context: CallContext, asked: number, options: EditOptions): Promise<CommandResult> {
	let revision = asked
	const session = context.session
	const state = stateOf(session)

	return serial(session, async () => {
		const history = state.history
		const dormant = dormantNotesOfOrigin(session, revision)

		// Taken back by a save already, and never made again: they are gone for good.
		if (dormant !== undefined) {
			clearDormantNotes(session, dormant.slide)

			return { ok: true, revision: history.revision, dirty: history.dirty }
		}

		// The revision the page names, or the one its notes were made again under (a keystroke after a save).
		const current = history.provisionalRevision()

		if (current !== undefined && current !== revision && originOf(state, current) === revision) revision = current

		const entry = history.retractable(revision)

		if (entry === undefined) return { ok: false, refusal: "stale" }

		try {
			await prepare(session, state, entry.inverse.ops, context.slicing, options)
		} catch (error) {
			return refusal(error)
		}

		// A prepare may have yielded: the step must still be the one to take back.
		if (history.retractable(revision) !== entry) return { ok: false, refusal: "stale" }

		const list = session.deck.slides
		const result = applyAll(session.deck, entry.inverse.ops, contextFor(session, state))

		if (isRefused(result)) return refusedResult(result)

		history.retract()
		changed(session, state, entry.touches, list)

		return { ok: true, revision: history.revision, dirty: history.dirty }
	})
}

// The parts a step changed (where each key it touched lives, before and after).
function stepParts(step: HistoryStep): Set<string> {
	const out = new Set<string>()

	for (const map of [step.before, step.after]) {
		for (const [key, value] of map) {
			if (value.part !== undefined) out.add(value.part)
			if (key.startsWith("p:")) out.add(key.slice(key.indexOf(":", 2) + 1))
		}
	}

	return out
}

// The steps that made what the writer refused reverted: undone from the newest, then the undone steps that did not
// make it applied again, oldest first (a new step each). What was refused: with `edits`, the steps since the save that
// change the shape's refused group (else those that made the shape whole: its insert, its slide copied); without, or
// when no step names it, every step whose net effect touches `parts`, until none of them differs from the saved state.
// The count of steps reverted. Runs inside the save's turn.
async function revert(
	session: EngineSession,
	state: EditState,
	parts: ReadonlySet<string>,
	options: EditOptions,
	edits?: RefusedEdits
): Promise<number> {
	const history = state.history
	// The keys a step changed, a whole node's marked when the step made it (a shape it made is named by that key alone).
	const keysOf = (entry: HistoryStep): readonly { readonly key: string; readonly made: boolean }[] => {
		const out: { key: string; made: boolean }[] = []

		for (const [key, before] of entry.before) {
			const after = entry.after.get(key)

			if (after !== undefined && after.digest === before.digest && after.exists === before.exists) continue

			const made = !before.exists && after?.exists === true

			if (made && key.startsWith("s:") && !key.endsWith(":n")) continue

			out.push({ key, made })
		}

		return out
	}
	// The steps since the anchor, also once the saved state left the timeline (undone past and its branch discarded):
	// against the saved state, a shape made since in place of one the save held (its id taken again) reads changed,
	// never made, so no step undone would take it back and the revert would undo and apply again every step.
	const since = history.sinceAnchor

	// The saved state lies ahead (undone past it): every step held, the save held too, so none takes back what was
	// refused (only the undone steps differ), whether the refusal names a shape or only parts.
	if (since === undefined) return 0

	const window = history.steps().slice(history.depth.undo - since, history.depth.undo)
	const dirty = (): readonly { readonly key: string; readonly made: boolean }[] =>
		[...history.dirtyTouchKeys()].map(key => ({ key, made: history.savedFingerprint(key)?.exists === false }))
	const tiers = edits === undefined ? [] : [edits.changes, edits.alters, edits.makes]
	const named = tiers.find(test => window.some(entry => keysOf(entry).some(each => test(each.key, each.made))))

	// What was refused differs from the saved state only by steps outside those since it (a slide delete the save
	// held, undone and its branch discarded): no step held takes it back, so nothing is reverted.
	if (named === undefined && history.sinceSaved === undefined && tiers.some(test => dirty().some(each => test(each.key, each.made))))
		return 0

	const related = (entry: HistoryStep): boolean =>
		named !== undefined ? keysOf(entry).some(each => named(each.key, each.made)) : [...stepParts(entry)].some(part => parts.has(part))
	let left = named === undefined ? undefined : window.filter(related).length
	const touched = (): boolean => {
		if (left !== undefined) return left > 0

		for (const part of deckChanges(session.deck, history, state.fingerprint).parts.keys()) if (parts.has(part)) return true

		return false
	}
	// Each step's ops, applied again as one step.
	const unrelated: (readonly DeckOp[])[] = []
	let count = 0
	const deferred: HistoryStep[] = []

	state.deferred = deferred

	try {
		await revertSteps()
	} finally {
		state.deferred = undefined
		state.cache.bytes.endTurn()

		if (deferred.length > 0) pruneReleased(session, history, deferred)
	}

	return count

	// Undoes, then applies the unrelated steps again (`count` the steps reverted).
	async function revertSteps(): Promise<void> {
		while (touched()) {
			const entry = history.peekUndo()

			if (entry === undefined) break

			try {
				await prepare(session, state, entry.inverse.ops, undefined, options)
			} catch {
				break
			}

			const list = session.deck.slides
			const result = applyAll(session.deck, entry.inverse.ops, contextFor(session, state))

			if (isRefused(result)) break

			history.undone()
			changed(session, state, entry.touches, list)

			if (related(entry)) {
				count++

				if (left !== undefined) left--
			} else unrelated.unshift(stepOps(entry))
		}

		for (const ops of unrelated) {
			const before = history.current
			let applied = true

			for (const op of ops) if (applied) applied = (await applyStep(session, state, op, undefined, options)).ok

			// A step that keeps a refused part changed after all goes again (a step named by `edits` never is one), as does
			// what a step whose op is refused made first.
			if (applied ? named === undefined && touched() : history.current !== before) takeBack()
			else if (applied) continue

			count++
		}
	}

	function takeBack(): void {
		const entry = history.peekUndo()
		const list = session.deck.slides
		const back = entry === undefined ? undefined : applyAll(session.deck, entry.inverse.ops, contextFor(session, state))

		if (entry === undefined || back === undefined || isRefused(back)) return

		history.undone()
		changed(session, state, entry.touches, list)
	}
}

// The edit capability, proving slides with `options.emit` (tests pass their own emitters).
// What a copy reads (engine/clip.ts), queued with the commands: the deck prepared as `op` would be (its slides parsed
// and proved, the parts a slide delete holds read) and the session's reading of its sources, handed to `task`. Nothing
// is applied.
export function withClipReading<T>(
	context: CallContext,
	op: DeckOp,
	task: (reading: SlideSourceReading & Partial<PictureReading>) => T | Promise<T>,
	options: EditOptions = {}
): Promise<T> {
	const session = context.session
	const state = stateOf(session)

	return serial(session, () =>
		fromOneBase(session, async () => {
			await prepare(session, state, [op], context.slicing, options)

			// (A cut's: its clip takes the slides' nodes along, and its delete, the next command, holds the parts read here.)
			if (op.family === "slide" && op.kind === "delete") {
				const { nodes } = session.deck

				state.cache.bytes.keep()

				for (const name of heldNamesIn(op.slides.map(ref => [nodes.get(ref), nodes.get(nodes.get(ref)?.notes ?? ref)])))
					state.cut.add(name)
			}

			return task(contextFor(session, state))
		})
	)
}

export function createEditCapability(options: EditOptions = {}): EditCapability {
	return {
		command: (context, op, open, group) => command(context, op, options, open, group),
		undo: (context, open, top) => step(context, "undo", open, options, top),
		redo: (context, open) => step(context, "redo", open, options),
		retract: (context, revision) => retract(context, revision, options)
	}
}

export const editCapability: EditCapability = createEditCapability()

// The ODP package's chart objects, and those a save let go of that the session holds.
export function odpChartSource(parts: OdpParts): ChartPartSource {
	return { opc: parts.opc, document: part => parts.document(part), objectEntries: path => parts.objectEntries(path) }
}

// The pptx package's chart parts, and those of a slide an undo restored after a save left its parts out: the bytes
// its delete held (a chart and its workbook read as they were).
export function chartPartSource(session: EngineSession, parts: PptxParts): ChartPartSource {
	const restored = (name: string): RawPart | undefined => {
		const key = partKey(name)

		for (const node of session.deck.nodes.values()) {
			const src = node.src

			if (src?.format !== "pptx" || !isRawPart(src.part)) continue

			const held = stateOf(session)
				.raw.get(src.part)
				?.parts?.find(each => partKey(each.name) === key)

			if (held !== undefined) return held
		}

		// A part of another deck's master a paste holds (a chart on its layout).
		return foreignDesignPart(session.deck, name)
	}
	const opc = parts.opc

	// A chart a paste carried (its workbook, its style) that no save wrote yet.
	const carried = (name: string): ReturnType<typeof carriedPart> => (opc.has(name) ? undefined : carriedPart(session.deck, name))

	return {
		opc: {
			entry: name => opc.entry(name) ?? restoredEntry(carried(name) ?? restored(name)),
			read: async (name, slicing) =>
				opc.has(name) ? opc.read(name, slicing) : ((carried(name) ?? restored(name))?.bytes ?? opc.read(name, slicing)),
			relationships: async name => {
				const pasted = carried(name)

				if (pasted !== undefined)
					return new Relationships(
						pasted.relationships.map(relationship => ({
							id: relationship.id,
							type: relationship.type,
							target: relationship.name,
							external: relationship.external,
							partName: relationship.external ? undefined : withoutSlash(relationship.name)
						}))
					)

				const held = opc.has(name) ? undefined : restored(name)

				if (held === undefined) return opc.relationships(name)

				return held.rels === undefined
					? new Relationships([])
					: parseRelationships(held.rels, held.name.startsWith("/") ? held.name.slice(1) : held.name)
			}
		},
		document: part => parts.document(part)
	}
}

function withoutSlash(name: string): string {
	return name.startsWith("/") ? name.slice(1) : name
}

function restoredEntry(part: { readonly bytes: Uint8Array } | undefined): { readonly uncompressedSize: number } | undefined {
	return part === undefined ? undefined : { uncompressedSize: part.bytes.length }
}

// What the save capability needs of a session's edits.
export interface SessionEdits {
	readonly history: DeckHistory
	// The changes against the saved state, now.
	changes(): DeckChanges
	// Runs `task` with commands queued until it ends (a save's snapshot).
	exclusive<T>(task: () => Promise<T>): Promise<T>
	// A document the session holds for re-read source markup ("raw:" names), and the part it was, for the writer.
	rawDocument(name: string): XmlDocument | undefined
	rawPart(name: string): RawPart | undefined
	// A restored slide's (its "raw:" name): every part its restore held, the slide first, for the writer to add back.
	rawParts(name: string): readonly RawPart[] | undefined
	// The relationships the held part of a restored slide (its "raw:" name) has; undefined for markup without any of its own.
	rawRelationships(name: string): Relationships | undefined
	// A part a slide an undo restored holds until a save adds it back.
	restoredPart(name: string): RawPart | undefined
	// The relationships a pptx slide's shapes name now, a slide's no save wrote yet included.
	relationships(slide: SlideNode): Promise<Relationships>
	// The proof tally of every slide proved so far.
	proofs(): ReadonlyMap<SlideRef, ProofTally>
	// Holds a diagram part's document under a "raw:" name, as an op holds one.
	holdDiagram(document: XmlDocument): string
	// Lets go of diagram parts ops held ("raw:" names) that a save wrote into the package's parts and no frame names now.
	releaseHeld(names: readonly string[]): void
}

export function sessionEdits(session: EngineSession): SessionEdits {
	const state = stateOf(session)

	return {
		history: state.history,
		changes: () => deckChanges(session.deck, state.history, state.fingerprint),
		exclusive: task => serial(session, task),
		// Held here, or by a save's rebase (engine/save.ts holdUnwritten).
		rawDocument: name => state.raw.get(name)?.document ?? (isRawPart(name) ? pptxParts(session.deck)?.document(name) : undefined),
		rawPart: name => state.raw.get(name)?.part,
		rawParts: name => state.raw.get(name)?.parts,
		rawRelationships: name => state.raw.get(name)?.relationships ?? state.written.get(name),
		restoredPart: name => heldRestorePart(state, session.deck, name),
		relationships: async slide => {
			const parts = partsOf(session)

			await readSlideFacts(state, parts, slide)

			return namedRelationships(state, parts, session.deck, slide)
		},
		proofs: () => state.proved,
		holdDiagram: document => holdRaw(state, partsOf(session), document),
		releaseHeld: names => {
			const parts = pptxParts(session.deck)

			for (const name of names) {
				const held = state.raw.get(name)

				// Only a part an op held (no restored slide's markup, which the writer reads by name).
				if (held === undefined || held.part !== undefined || held.parts !== undefined || held.nodePart !== undefined) continue

				state.raw.delete(name)
				parts?.forget(name)
			}
		}
	}
}
