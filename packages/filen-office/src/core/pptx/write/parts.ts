import { relationshipKind } from "../../docx/index"
import {
	CONTENT_TYPES_PART,
	ContentTypes,
	OpcError,
	removablePreviews,
	ZipError,
	editContentTypes,
	joinBytes,
	partKey,
	relationshipsPartName,
	relativeTarget,
	type OpcPackage,
	type PartBytes,
	type PartChange,
	type Relationship,
	type ZipChanges
} from "../../opc/index"
import { DEFLATE_HELD, storedByType } from "../../opc/mediaPolicy"
import { parseRelationships, RelationshipIds } from "../../opc/relationships"
import { formerName, issuedNames, noteFormerName, noteIssuedNames } from "../../presentation/issuedNames"
import { PresentationError, refused, type Refused, type SlideRef } from "../../presentation/model"
import { noteRestoredMedia } from "../../presentation/restoredMedia"
import { DIAGRAM_CONTENT_TYPES } from "../../smartart/edit"
import { XmlEditor, XmlError, decodeUtf8, encodeUtf8, escapeAttribute, parseXml, utf8Named, type XmlDocument } from "../../xml/index"
import type { PartsApi, PptxPartKind } from "./types"

// The package as a save edits it: names for new parts, relationships with their ids, content types, and the
// referential integrity of slide copies and removals (ECMA-376 Part 2 §8–§9: every relationship target exists,
// nothing is left unreferenced by a removal). Part names here are zip item names (no leading "/"), as core/opc
// keeps them; the model's names carry a leading "/". Everything is collected in memory and turned into one set of
// zip changes at the end, so an error midway leaves nothing half written.

export const RELATIONSHIPS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/"
const MS_RELATIONSHIPS_2007 = "http://schemas.microsoft.com/office/2007/relationships/"
const MS_RELATIONSHIPS_2011 = "http://schemas.microsoft.com/office/2011/relationships/"
const PML = "application/vnd.openxmlformats-officedocument.presentationml."
const DML = "application/vnd.openxmlformats-officedocument.drawingml."
export const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n'
const RELS_NAMESPACE = "http://schemas.openxmlformats.org/package/2006/relationships"

export const RELATIONSHIP_TYPES: { readonly [K in PptxPartKind]: string } = {
	slide: `${RELATIONSHIPS}slide`,
	notesSlide: `${RELATIONSHIPS}notesSlide`,
	slideLayout: `${RELATIONSHIPS}slideLayout`,
	slideMaster: `${RELATIONSHIPS}slideMaster`,
	theme: `${RELATIONSHIPS}theme`,
	image: `${RELATIONSHIPS}image`,
	media: `${MS_RELATIONSHIPS_2007}media`,
	chart: `${RELATIONSHIPS}chart`,
	chartStyle: `${MS_RELATIONSHIPS_2011}chartStyle`,
	chartColors: `${MS_RELATIONSHIPS_2011}chartColorStyle`,
	embeddedWorkbook: `${RELATIONSHIPS}package`,
	oleObject: `${RELATIONSHIPS}oleObject`,
	diagramData: `${RELATIONSHIPS}diagramData`,
	diagramLayout: `${RELATIONSHIPS}diagramLayout`,
	diagramStyle: `${RELATIONSHIPS}diagramQuickStyle`,
	diagramColors: `${RELATIONSHIPS}diagramColors`,
	diagramDrawing: `${MS_RELATIONSHIPS_2007}diagramDrawing`,
	comments: `${RELATIONSHIPS}comments`,
	commentAuthors: `${RELATIONSHIPS}commentAuthors`,
	font: `${RELATIONSHIPS}font`,
	other: `${RELATIONSHIPS}customData`
}

export const PART_CONTENT_TYPES = {
	slide: `${PML}slide+xml`,
	notesSlide: `${PML}notesSlide+xml`,
	slideLayout: `${PML}slideLayout+xml`,
	slideMaster: `${PML}slideMaster+xml`,
	notesMaster: `${PML}notesMaster+xml`,
	handoutMaster: `${PML}handoutMaster+xml`,
	presentation: `${PML}presentation.main+xml`,
	presProps: `${PML}presProps+xml`,
	viewProps: `${PML}viewProps+xml`,
	tableStyles: `${PML}tableStyles+xml`,
	theme: "application/vnd.openxmlformats-officedocument.theme+xml",
	chart: `${DML}chart+xml`,
	comments: `${PML}comments+xml`,
	commentAuthors: `${PML}commentAuthors+xml`,
	coreProperties: "application/vnd.openxmlformats-package.core-properties+xml",
	extendedProperties: "application/vnd.openxmlformats-officedocument.extended-properties+xml",
	relationships: "application/vnd.openxmlformats-package.relationships+xml",
	xml: "application/xml"
} as const

// Where each kind of new part goes and what it is called (PowerPoint's own layout: ppt/slides/slideN.xml…).
const NAME_TEMPLATES: { readonly [K in PptxPartKind]: readonly [string, string, string] } = {
	slide: ["ppt/slides/", "slide", ".xml"],
	notesSlide: ["ppt/notesSlides/", "notesSlide", ".xml"],
	slideLayout: ["ppt/slideLayouts/", "slideLayout", ".xml"],
	slideMaster: ["ppt/slideMasters/", "slideMaster", ".xml"],
	theme: ["ppt/theme/", "theme", ".xml"],
	image: ["ppt/media/", "image", ""],
	media: ["ppt/media/", "media", ""],
	chart: ["ppt/charts/", "chart", ".xml"],
	chartStyle: ["ppt/charts/", "style", ".xml"],
	chartColors: ["ppt/charts/", "colors", ".xml"],
	embeddedWorkbook: ["ppt/embeddings/", "Microsoft_Excel_Worksheet", ".xlsx"],
	oleObject: ["ppt/embeddings/", "Microsoft_Excel_97-2003_Worksheet", ".xls"],
	diagramData: ["ppt/diagrams/", "data", ".xml"],
	diagramLayout: ["ppt/diagrams/", "layout", ".xml"],
	diagramStyle: ["ppt/diagrams/", "quickStyle", ".xml"],
	diagramColors: ["ppt/diagrams/", "colors", ".xml"],
	diagramDrawing: ["ppt/diagrams/", "drawing", ".xml"],
	comments: ["ppt/comments/", "comment", ".xml"],
	commentAuthors: ["ppt/", "commentAuthors", ".xml"],
	font: ["ppt/fonts/", "font", ".fntdata"],
	other: ["ppt/", "part", ".bin"]
}

const EXTENSIONS: ReadonlyMap<string, string> = new Map([
	["image/png", ".png"],
	["image/jpeg", ".jpeg"],
	["image/gif", ".gif"],
	["image/bmp", ".bmp"],
	["image/tiff", ".tiff"],
	["image/svg+xml", ".svg"],
	["image/x-emf", ".emf"],
	["image/x-wmf", ".wmf"],
	["image/webp", ".webp"],
	// Media: every type an inserted medium is served as (a concrete declared type, else its sniffed container's), so
	// readers that pick a player by extension find one.
	["video/mp4", ".mp4"],
	["video/quicktime", ".mov"],
	["video/webm", ".webm"],
	["video/x-matroska", ".mkv"],
	["video/ogg", ".ogv"],
	["video/mpeg", ".mpg"],
	["video/mp2t", ".ts"],
	["video/3gpp", ".3gp"],
	["video/x-ms-wmv", ".wmv"],
	["video/x-ms-asf", ".asf"],
	["video/x-msvideo", ".avi"],
	["audio/mpeg", ".mp3"],
	["audio/mp3", ".mp3"],
	["audio/mp4", ".m4a"],
	["audio/x-m4a", ".m4a"],
	["audio/aac", ".aac"],
	["audio/x-wav", ".wav"],
	["audio/wav", ".wav"],
	["audio/ogg", ".ogg"],
	["audio/webm", ".webm"],
	["audio/x-matroska", ".mka"],
	["audio/x-ms-wma", ".wma"],
	["audio/aiff", ".aiff"],
	["audio/x-aiff", ".aiff"],
	["audio/flac", ".flac"],
	["audio/x-flac", ".flac"],
	["audio/midi", ".mid"],
	["audio/amr", ".amr"],
	["audio/basic", ".au"],
	["audio/x-caf", ".caf"]
])

// A part name's extension (with its dot) for a content type, or undefined for one without a known extension.
export function partExtension(contentType: string): string | undefined {
	return EXTENSIONS.get(contentType.toLowerCase())
}

// Relationship kinds whose targets a duplicated slide gets its own copy of (the targets belong to one slide: a notes
// slide points back at it, comments and charts are edited per slide); everything else is shared (layouts, images,
// media, fonts, hyperlinks).
const COPIED_KINDS: ReadonlySet<string> = new Set([
	"notesSlide",
	"comments",
	"chart",
	"chartUserShapes",
	"package",
	"chartStyle",
	"chartColorStyle",
	"themeOverride",
	"diagramData",
	"diagramLayout",
	"diagramQuickStyle",
	"diagramColors",
	"diagramDrawing",
	"vmlDrawing"
])

const MODERN_COMMENTS = "http://schemas.microsoft.com/office/2018/10/relationships/comments"
const CHARTEX = "http://schemas.microsoft.com/office/2014/relationships/chartEx"

export function copiedKind(type: string): boolean {
	return type === MODERN_COMMENTS || type === CHARTEX || COPIED_KINDS.has(relationshipKind(type) ?? "")
}

function diagramKind(type: string): boolean {
	return relationshipKind(type)?.startsWith("diagram") === true
}

export interface PendingRelationship {
	readonly id: string
	readonly type: string
	// Target part name (zip item name), or the URL of an external target.
	readonly target: string
	readonly external: boolean
}

// What a copy of slides and their masters may still take in bytes, and what it took: a package part no edit touched, by
// part key, is read once however many of them show it, and the same bytes count once.
export interface ExportTake {
	left: number
	readonly read: Map<string, Uint8Array>
	readonly counted: Set<Uint8Array>
}

export interface ExportedPart {
	readonly bytes: Uint8Array
	readonly contentType: string
	readonly relationships: readonly PendingRelationship[]
}

// One part's relationships as edited: the base ones (removed or retargeted) and new ones.
class RelationshipsEdit {
	readonly source: string
	readonly base: readonly Relationship[]
	readonly removed = new Set<string>()
	readonly retargeted = new Map<string, string>()
	readonly added: PendingRelationship[] = []
	private readonly ids = new RelationshipIds()
	private readonly dropped: ReadonlySet<string>
	// Whether the part's own markup names an id, one that nothing has.
	private readonly named: (id: string) => boolean

	constructor(
		source: string,
		base: readonly Relationship[],
		retired: Iterable<string> = [],
		dropped: ReadonlySet<string> = new Set(),
		named: (id: string) => boolean = () => false
	) {
		this.source = source
		this.base = base
		this.dropped = dropped
		this.named = named

		for (const relationship of base) this.ids.take(relationship.id)
		for (const id of retired) this.ids.take(id)
	}

	get changed(): boolean {
		return this.removed.size > 0 || this.retargeted.size > 0 || this.added.length > 0
	}

	// Live relationships: base ones not removed (retargets applied), then the added ones.
	all(): PendingRelationship[] {
		const out: PendingRelationship[] = []

		for (const relationship of this.base) {
			if (this.removed.has(relationship.id)) continue

			const target = this.retargeted.get(relationship.id) ?? (relationship.external ? relationship.target : relationship.partName)

			if (target === undefined) continue

			out.push({ id: relationship.id, type: relationship.type, target, external: relationship.external })
		}

		return [...out, ...this.added]
	}

	byId(id: string): PendingRelationship | undefined {
		return this.all().find(relationship => relationship.id === id)
	}

	add(type: string, target: string, external: boolean, id?: string): string {
		let next = id === undefined || this.ids.has(id) ? this.ids.next() : id

		while (next !== id && (this.dropped.has(next) || this.named(next))) next = this.ids.next()

		this.ids.take(next)
		this.added.push({ id: next, type, target, external })

		return next
	}

	// A relationship under an id of its own that no live relationship has (a retired one an undo's markup names).
	restore(type: string, target: string, id: string, external = false): void {
		this.ids.take(id)
		this.added.push({ id, type, target, external })
	}

	remove(id: string): void {
		const index = this.added.findIndex(relationship => relationship.id === id)

		if (index >= 0) this.added.splice(index, 1)
		else this.removed.add(id)
	}

	retarget(id: string, target: string): void {
		const index = this.added.findIndex(relationship => relationship.id === id)
		const added = this.added[index]

		if (added !== undefined) this.added[index] = { ...added, target }
		else this.retargeted.set(id, target)
	}

	// The .rels part: the base one spliced (removed relationships dropped, retargets in place, additions appended),
	// or a new one.
	serialize(baseBytes: Uint8Array | undefined): Uint8Array {
		const line = (relationship: PendingRelationship): string => {
			const target = relationship.external ? relationship.target : relativeTarget(this.source, relationship.target)

			return `<Relationship Id="${escapeAttribute(relationship.id)}" Type="${escapeAttribute(relationship.type)}" Target="${escapeAttribute(target)}"${relationship.external ? ' TargetMode="External"' : ""}/>`
		}

		if (baseBytes === undefined) {
			return encodeUtf8(`${XML_DECLARATION}<Relationships xmlns="${RELS_NAMESPACE}">${this.added.map(line).join("")}</Relationships>`)
		}

		const document = parseXml(baseBytes)
		const editor = new XmlEditor(document)
		const root = document.documentElement()
		const prefix = document.prefix(root)

		for (let node = document.firstChildElement(root); node >= 0; node = document.nextSiblingElement(node)) {
			const id = document.attribute(node, "Id")

			if (id === undefined) continue
			if (this.removed.has(id)) {
				editor.remove(node)

				continue
			}

			const target = this.retargeted.get(id)

			if (target !== undefined) editor.setAttribute(node, "Target", relativeTarget(this.source, target))
		}

		const lines = this.added.map(line).join("")

		if (lines !== "") editor.append(root, prefix === "" ? lines : lines.replaceAll("<Relationship ", `<${prefix}:Relationship `))

		return editor.serialize()
	}
}

// A relationships part listing `relationships` of `source` (a zip name), their internal targets relative to it.
export function relationshipsPartBytes(source: string, relationships: readonly PendingRelationship[]): Uint8Array {
	const lines = relationships.map(relationship => {
		const target = relationship.external ? relationship.target : relativeTarget(source, relationship.target)

		return `<Relationship Id="${escapeAttribute(relationship.id)}" Type="${escapeAttribute(relationship.type)}" Target="${escapeAttribute(target)}"${relationship.external ? ' TargetMode="External"' : ""}/>`
	})

	return encodeUtf8(`${XML_DECLARATION}<Relationships xmlns="${RELS_NAMESPACE}">${lines.join("")}</Relationships>`)
}

interface Released {
	// The owner's part key.
	readonly owner: string
	readonly relationship: PendingRelationship
	readonly with?: string
}

interface AddedPart {
	readonly name: string
	readonly contentType: string
	bytes: PartBytes | undefined
	// Media and images are stored, never deflated again.
	readonly compress: boolean
	readonly crc32?: number
}

export interface SaveNotice {
	readonly kind: "jumpRetargeted"
	// The part whose action pointed at a removed slide.
	readonly part: string
}

// A relationship of the emitted part under a given id (one its parts' markup names already): true when the part has it
// (made now, or there already with that target and type), false when the id holds another.
export interface RelatingWithId {
	// replaceable: whether the part the id relates now may be let go of for it (nothing else of the part names it).
	relateWithId(target: string, type: string, id: string, replaceable?: (part: string) => boolean): boolean
	// A part the emitted markup stops naming: it goes with the save when nothing relates it once every part is written
	// (and no step the history holds names it).
	letGo(part: string): void
	// The part `part` is a copy of (a duplicated slide's own copy, made by this save); undefined for any other part.
	copiedFrom(part: string): string | undefined
	// The ids of the emitted part's relationships of `type` that this save's emits did not make.
	relationshipIds(type: string): readonly string[]
	// The type of the emitted part's relationship `id`; undefined when it has none by that id.
	relationshipType(id: string): string | undefined
	// Whether relationship `id` of the emitted part, let go of by an earlier save, was to a part the package still has:
	// another's by now (the slide this one was copied from).
	heldToAnother(id: string): boolean
}

// What the session's history names, for the deck's next save (dom/presentation/prune.ts prunePlan.hold; undefined: not
// known, so nothing an emit lets go of is left out), and the parts that save's emits let go of (for the session to
// leave out once nothing names them): by deck.
const deckHeld = new WeakMap<object, readonly string[] | undefined>()
const deckReleased = new WeakMap<object, readonly string[]>()

export function holdDeckParts(deck: object, parts: readonly string[] | undefined): void {
	deckHeld.set(deck, parts)
}

export function heldDeckParts(deck: object): readonly string[] | undefined {
	return deckHeld.has(deck) ? deckHeld.get(deck) : []
}

function zipNameOf(part: string): string {
	return part.startsWith("/") ? part.slice(1) : part
}

// Every part name a package of the deck's session has had (core/presentation/issuedNames.ts, shared with ODP): a part a
// save adds never takes one, so nothing a step the history holds still names (a slide an undo restores relates the
// parts it had) is handed to another part.
export { issuedNames as issuedPartNames } from "../../presentation/issuedNames"

// Media a save let go of (a picture, a medium, an embedded object, a chart, a diagram or a link of the source deleted):
// what each owner related, by its relationship id, with the part's bytes when the part left the package, while a step
// the history holds names the part (an undo puts the shape back: the save writing it relates them again, the part
// re-added). What a part that left related (a chart its workbook) is held with that part as its owner. By deck, then
// owner part key.
// A pasted element's relationships (carryRelationship) are held the same way, under the ids its markup names.
interface ReleasedMedia {
	readonly type: string
	// The part (a zip name), or an external target's URL.
	readonly name: string
	readonly contentType: string | undefined
	readonly bytes: Uint8Array | undefined
	readonly external?: true
	// Related with the relationship of this id, which names its target (a pasted diagram's drawing, by its data part).
	readonly with?: string
	// A part the package never had (a damaged source): related again as it was.
	readonly absent?: true
	// Held for a copy of the slide it was held for: a part a copied slide gets its own copy of (copiedKind) is written as
	// one.
	readonly copied?: true
}

const releasedMedia = new WeakMap<object, Map<string, Map<string, ReleasedMedia>>>()

// Whether a held relationship lacks the bytes of its part (a link's slide is no part of what holds it).
function lacksBytes(media: ReleasedMedia): boolean {
	return media.external !== true && media.bytes === undefined && relationshipKind(media.type) !== "slide"
}

// Relationship ids released media had, by deck and owner part key: never given to another relationship (an undo's
// markup names them).
const retiredIds = new WeakMap<object, Map<string, Set<string>>>()
// Ids emits or a removal dropped a relationship of, by deck and owner part key: no new relationship is given one (an undo's markup
// may name it still), but one an emit relates under that very id.
const droppedIds = new WeakMap<object, Map<string, Set<string>>>()

// The slides the dropped ids related, by deck, then "<owner part key>|<id>".
const droppedJumps = new WeakMap<object, Map<string, SlideRef>>()

// The relationship kinds of media a slide's markup names (pictures, video, audio, embedded objects) and of the parts a
// frame owns (its chart, its diagram's, its ink; a diagram's drawing goes with its data, releaseDrawings).
const MEDIA_KINDS: ReadonlySet<string> = new Set(["image", "video", "audio", "media", "oleObject", "package", "hdphoto"])
const FRAME_KINDS: ReadonlySet<string> = new Set([
	"chart",
	"diagramData",
	"diagramLayout",
	"diagramQuickStyle",
	"diagramColors",
	"customXml"
])
// Whether a relationship goes with the shape whose markup named it: a medium's (embedded or linked), a frame's part, a
// link's address.
function releasable({ type, external }: PendingRelationship): boolean {
	const kind = relationshipKind(type) ?? ""

	return MEDIA_KINDS.has(kind) || (external ? kind === "hyperlink" : type === CHARTEX || FRAME_KINDS.has(kind))
}

// What addPart gives for a deleted slide: no part.
const GONE_SLIDE = "ppt/slides/"

// The kinds whose parts are only ever streamed or read by range (core/opc/mediaPolicy.ts): never held as bytes.
const STREAMED_KINDS: ReadonlySet<string> = new Set(["video", "audio", "media"])

export function hasReleasedMedia(deck: object): boolean {
	return (releasedMedia.get(deck)?.size ?? 0) > 0
}

// What `owner` (a part name) related by relationship `id` before a save let it go, while an undo may name it again.
export function releasedMediaRelationship(
	deck: object,
	owner: string,
	id: string
): { readonly type: string; readonly name: string; readonly external: boolean } | undefined {
	const media = releasedMedia.get(deck)?.get(partKey(owner))?.get(id)

	return media === undefined ? undefined : { type: media.type, name: media.name, external: media.external === true }
}

// A part the session's edits hold whole outside the released media (one a slide's delete held), as the package had it.
export interface HeldPart {
	readonly name: string
	readonly contentType: string
	readonly bytes: Uint8Array
	readonly rels?: Uint8Array
	// Targets of its relationships the package did not have (RawPart.absent).
	readonly absent?: readonly string[]
}

// `leaving`: asked for a part the package still has, which a save takes out; none is answered for it otherwise.
type FindHeldPart = (part: string, leaving: boolean) => HeldPart | undefined

const heldParts = new WeakMap<object, FindHeldPart>()

// Where the deck's edits answer for the parts they hold (dom/presentation/engine/edit.ts): asked for a part released media
// name without its bytes.
export function findHeldParts(deck: object, find: FindHeldPart): void {
	heldParts.set(deck, find)
}

// What a held part relates, held with that part as its owner, as for one a save let go of (releasedMedia).
function carryHeldRelationships(deck: object, part: HeldPart): void {
	if (part.rels === undefined || releasedMedia.get(deck)?.has(partKey(part.name)) === true) return

	for (const { id, type, target, external, partName } of parseRelationships(part.rels, zipNameOf(part.name)).all)
		if (external || partName !== undefined)
			carryRelationship(deck, part.name, id, {
				type,
				target: external ? target : (partName ?? target),
				external,
				absent: !external && part.absent?.some(name => partKey(name) === partKey(partName ?? target)) === true
			})
}

interface MissingMedia {
	readonly owner: string
	readonly id: string
	readonly type: string
	readonly name: string
}

// The media and frame parts each held part relates, read once per part.
const relatedMedia = new WeakMap<HeldPart, readonly MissingMedia[]>()

// The media and frame parts the held `parts` of a deleted slide relate that are not among them (another slide showed them
// then).
export function missingHeldMedia(parts: readonly HeldPart[]): MissingMedia[] {
	const own = new Set(parts.map(part => partKey(part.name)))

	return parts.flatMap(part => {
		let related = relatedMedia.get(part)

		if (related === undefined) {
			related =
				part.rels === undefined
					? []
					: parseRelationships(part.rels, zipNameOf(part.name)).all.flatMap(({ id, type, target, external, partName }) =>
							external || partName === undefined || !releasable({ id, type, target, external })
								? []
								: [{ owner: part.name, id, type, name: partName }]
						)
			relatedMedia.set(part, related)
		}

		return related.filter(({ name }) => !own.has(partKey(name)))
	})
}

// `parts` are about to be held no more: each relationship held without the bytes of one of them takes them, and what
// that part relates in turn.
export function handOnParts(deck: object, parts: readonly HeldPart[]): void {
	if (!hasReleasedMedia(deck)) return

	const left = new Map(parts.map(part => [partKey(part.name), part]))

	for (let found = true; found && left.size > 0;) {
		found = false

		for (const byId of [...(releasedMedia.get(deck)?.values() ?? [])])
			for (const media of [...byId.values()]) {
				const part = lacksBytes(media) ? left.get(partKey(media.name)) : undefined

				if (part === undefined) continue

				left.delete(partKey(part.name))
				holdPartBytes(deck, part.name, part.bytes, part.contentType)
				carryHeldRelationships(deck, part)
				found = true
			}
	}
}

// The bytes of a part a save let go of, held for an undo (by part name).
export function releasedMediaBytes(deck: object, part: string): { readonly bytes: Uint8Array; readonly contentType: string } | undefined {
	const key = partKey(part)

	for (const byId of releasedMedia.get(deck)?.values() ?? [])
		for (const media of byId.values())
			if (media.external !== true && partKey(media.name) === key && media.bytes !== undefined && media.contentType !== undefined)
				return { bytes: media.bytes, contentType: media.contentType }

	// Held without its bytes, which a slide's delete holds.
	const held = unreadMedia(deck, name => name === key) === undefined ? undefined : heldParts.get(deck)?.(part, false)

	if (held === undefined) return undefined

	carryHeldRelationships(deck, held)

	return { bytes: held.bytes, contentType: held.contentType }
}

// The bytes of a part held for an undo by a save that let it go, or by the deck's edits (an imported slide's picture no
// save has written).
export function heldPartBytes(deck: object, part: string): { readonly bytes: Uint8Array; readonly contentType: string } | undefined {
	return releasedMediaBytes(deck, part) ?? heldParts.get(deck)?.(part, false)
}

// A relationship held without its part's bytes, whose part key passes `test`.
function unreadMedia(deck: object, test: (key: string) => boolean): ReleasedMedia | undefined {
	for (const byId of releasedMedia.get(deck)?.values() ?? [])
		for (const media of byId.values()) if (lacksBytes(media) && media.absent !== true && test(partKey(media.name))) return media

	return undefined
}

// The bytes of a part that leaves the package (or may), given to every relationship held for it without them: which of
// them an undo names, or is let go of first, is not known yet.
export function holdPartBytes(deck: object, part: string, bytes: Uint8Array, contentType: string | undefined): void {
	const key = partKey(part)

	for (const byId of releasedMedia.get(deck)?.values() ?? [])
		for (const [id, media] of byId)
			if (lacksBytes(media) && partKey(media.name) === key)
				byId.set(id, { ...media, bytes, contentType: media.contentType ?? contentType })
}

// A relationship a pasted element's markup names under `id` that `owner` (a slide part) does not have: held as
// released media are, so the render resolves it and the save writing the slide relates it under that id (the part
// added from `bytes` when the package has none by its name). The id is never handed to another relationship.
export function carryRelationship(
	deck: object,
	owner: string,
	id: string,
	relationship: {
		readonly type: string
		readonly target: string
		readonly external?: boolean
		readonly contentType?: string
		readonly bytes?: Uint8Array
		readonly with?: string
		readonly absent?: boolean
		readonly copied?: boolean
	}
): void {
	const key = partKey(owner)
	let owners = releasedMedia.get(deck)

	if (owners === undefined) {
		owners = new Map()
		releasedMedia.set(deck, owners)
	}

	const byId = owners.get(key) ?? new Map<string, ReleasedMedia>()

	owners.set(key, byId)
	byId.set(id, {
		type: relationship.type,
		name: relationship.target,
		contentType: relationship.contentType,
		bytes: relationship.bytes,
		...(relationship.external === true ? { external: true as const } : {}),
		...(relationship.with === undefined ? {} : { with: relationship.with }),
		...(relationship.absent === true ? { absent: true as const } : {}),
		...(relationship.copied === true ? { copied: true as const } : {})
	})
	noteId(retiredIds, deck, key, id)
}

function noteId(into: WeakMap<object, Map<string, Set<string>>>, deck: object, owner: string, id: string): void {
	let ids = into.get(deck)

	if (ids === undefined) {
		ids = new Map()
		into.set(deck, ids)
	}

	ids.set(owner, (ids.get(owner) ?? new Set()).add(id))
}

// A part a carried relationship holds (a pasted chart, its workbook…; a picture a save let go of): its bytes and the
// relationships carried for it as its owner, until a save writes it. Undefined for a part nothing holds.
export function carriedPart(
	deck: object,
	part: string
):
	| {
			readonly bytes: Uint8Array
			readonly contentType: string
			readonly relationships: readonly {
				readonly id: string
				readonly type: string
				readonly name: string
				readonly external: boolean
				readonly absent?: true
			}[]
	  }
	| undefined {
	const held = releasedMediaBytes(deck, part)

	if (held === undefined) return undefined

	return { ...held, relationships: [...heldRelationships(deck, part)].map(([id, relationship]) => ({ id, ...relationship })) }
}

// The released and carried relationships `owner` holds, by id.
export function heldRelationships(
	deck: object,
	owner: string
): ReadonlyMap<string, { readonly type: string; readonly name: string; readonly external: boolean; readonly absent?: true }> {
	const out = new Map<string, { readonly type: string; readonly name: string; readonly external: boolean; readonly absent?: true }>()

	for (const [id, media] of releasedMedia.get(deck)?.get(partKey(owner)) ?? [])
		out.set(id, {
			type: media.type,
			name: media.name,
			external: media.external === true,
			...(media.absent === undefined ? {} : { absent: media.absent })
		})

	return out
}

// The relationship ids `owner` holds for released or carried relationships, and ids retired there: not free for
// another relationship.
export function heldRelationshipIds(deck: object, owner: string): ReadonlySet<string> {
	return retiredIds.get(deck)?.get(partKey(owner)) ?? new Set()
}

// The ids `owner` had relationships under that emits or a removal dropped.
export function droppedRelationshipIds(deck: object, owner: string): ReadonlySet<string> {
	return droppedIds.get(deck)?.get(partKey(owner)) ?? new Set()
}

// The slide `owner`'s relationship `id` was to before a save took the slide out.
export function droppedJump(deck: object, owner: string, id: string): SlideRef | undefined {
	return droppedJumps.get(deck)?.get(`${partKey(owner)}|${id}`)
}

// Lets go of released media no step the history holds names: `named` (owner part key → relationship ids the held
// markup of its shapes names). `parts`: keys of the parts a frame names itself (a diagram's do), whichever slide related them.
export function keepReleasedMedia(
	deck: object,
	named: ReadonlyMap<string, ReadonlySet<string>>,
	parts: ReadonlySet<string> = new Set()
): void {
	const owners = releasedMedia.get(deck)

	if (owners === undefined) return

	// Bytes let go of here that a kept relationship lacks go to it.
	const loose = new Map<string, ReleasedMedia>()
	const holds = (ids: ReadonlySet<string> | undefined, id: string, media: ReleasedMedia): boolean =>
		ids?.has(id) === true ||
		(media.with !== undefined && ids?.has(media.with) === true) ||
		(diagramKind(media.type) && parts.has(partKey(media.name)))
	// A kept relationship's target keeps what is held for it as an owner (a pasted chart's workbook), transitively.
	const kept = new Set<string>()
	const keep = (owner: string): void => {
		if (kept.has(owner)) return

		kept.add(owner)

		for (const media of owners.get(owner)?.values() ?? []) if (media.external !== true) keep(partKey(media.name))
	}

	for (const [owner, byId] of owners) {
		const ids = named.get(owner)

		for (const [id, media] of byId) if (holds(ids, id, media)) keep(partKey(media.name))
	}

	for (const [owner, byId] of owners) {
		const ids = named.get(owner)

		if (!kept.has(owner))
			for (const [id, media] of byId)
				if (!holds(ids, id, media)) {
					byId.delete(id)

					if (media.bytes !== undefined) loose.set(partKey(media.name), media)
				}

		if (byId.size === 0) owners.delete(owner)
	}

	for (const { name, bytes, contentType } of loose.values()) if (bytes !== undefined) holdPartBytes(deck, name, bytes, contentType)
}

// The parts of the package the last snapshot of a deck leaves out of its file, for what is deleted while it uploads.
const deckLeaving = new WeakMap<object, ReadonlySet<string>>()

export function noteDeckLeaving(deck: object, parts: readonly string[]): void {
	deckLeaving.set(deck, new Set(parts.map(partKey)))
}

export function leavesDeck(deck: object, part: string): boolean {
	return deckLeaving.get(deck)?.has(partKey(part)) === true
}

export function noteDeckReleased(deck: object, parts: readonly string[]): void {
	deckReleased.set(deck, parts)
}

export function releasedDeckParts(deck: object): readonly string[] {
	return deckReleased.get(deck) ?? []
}

// The editable package: one per save. Base parts are read through `opc`; every document a writer edits is loaded
// first (loadDocument), so the PartsApi calls the emit families make stay synchronous.
export class PackageWriter {
	readonly opc: OpcPackage
	readonly contentTypes: ContentTypes
	readonly notices: SaveNotice[] = []
	// Targets of copied relationships that the base package already lacked.
	readonly inheritedMissing = new Set<string>()
	// Held parts an undone slide or shape brought back, added under their own names: a chart version whose home this is may
	// replace it (its bytes are only the held state).
	readonly restored = new Set<string>()
	// The links of parts added from what is held for them (restoreMedia) to slides no part of the package written is, yet
	// or any more.
	readonly lostJumps: { readonly source: string; readonly relationship: PendingRelationship }[] = []
	private readonly documents = new Map<string, XmlDocument>()
	private readonly editors = new Map<string, XmlEditor>()
	private readonly replaced = new Map<string, PartBytes>()
	private readonly relationshipEdits = new Map<string, RelationshipsEdit>()
	private readonly added = new Map<string, AddedPart>()
	// Relationships this save's emits made (api: addPart, relate, relateWithId), as "<owner key>|<id>".
	private readonly emitted = new Set<string>()
	// Parts this save added as copies of another (copyPart): the source's model name, by the copy's key.
	private readonly copies = new Map<string, string>()
	// Targets of relationships an emit dropped (unrelate), removed with their orphans when nothing relates them.
	private readonly unrelated: string[] = []
	// Parts added under an addPart `shared` key in this save.
	private readonly sharedParts = new WeakMap<object, string>()
	private readonly removed = new Set<string>()
	private readonly overrides = new Map<string, string>()
	// Every name taken: base parts (removed ones too: a removed name is never reused in the same save) and new ones.
	private readonly taken = new Set<string>()
	// Names no new part is allocated (issue()), and the deck whose session issued them.
	private issued: ReadonlySet<string> = new Set()
	private deck: object | undefined
	private allRelationships: Map<string, readonly Relationship[]> | undefined
	// Relationship ids each new part's markup came with (seed()).
	readonly seeded = new Map<string, readonly string[]>()
	// Edits made on a part's final bytes, after everything else (a jump to a removed slide in a part also spliced).
	private readonly patches = new Map<string, { name: string; patch: (document: XmlDocument, editor: XmlEditor) => void }[]>()

	constructor(opc: OpcPackage, contentTypes: ContentTypes) {
		this.opc = opc
		this.contentTypes = contentTypes

		for (const entry of opc.entries()) this.taken.add(partKey(entry.name))
	}

	// A writer whose output is read back (exportPart) and never saved: the deck's issued names avoided and what pasted
	// elements carried written as a save writes them, with nothing noted for the deck's own saves.
	private scratch = false

	exportFor(deck: object): void {
		this.issued = issuedNames(deck)
		this.deck = deck
		this.scratch = true
	}

	// A part as this writer's edits leave it: its bytes, content type and relationships; undefined for none, refused past
	// what `take` has left (before a package part is read).
	async exportPart(name: string, take: ExportTake): Promise<ExportedPart | Refused | undefined> {
		const key = partKey(name)
		const added = this.added.get(key)
		const editor = this.editors.get(key)
		const replaced = this.replaced.get(key)
		const entry = this.opc.entry(key)
		const contentType = this.typeOf(name)

		if (contentType === undefined) return undefined

		let bytes: Uint8Array | undefined

		if (editor?.changed === true) bytes = editor.serialize()
		else if (replaced !== undefined) bytes = await joinBytes(replaced)
		else if (added !== undefined) bytes = added.bytes === undefined ? undefined : await this.bytesOf(added)
		else if (entry !== undefined && !this.removed.has(key)) {
			bytes = take.read.get(key)

			if (bytes === undefined) {
				if (entry.uncompressedSize > take.left) return refused("tooLarge", "the copied parts")

				bytes = await this.opc.read(entry.name)
				take.read.set(key, bytes)
			}
		}

		if (bytes === undefined) return undefined

		if (!take.counted.has(bytes)) {
			take.counted.add(bytes)
			take.left -= bytes.length
		}

		if (take.left < 0) return refused("tooLarge", "the copied parts")

		return { bytes, contentType, relationships: (await this.loadRelationships(added?.name ?? entry?.name ?? name)).all() }
	}

	// The names the deck's session has issued (issuedPartNames), this package's and `named` (those its nodes hold) among
	// them from now on: allocate never gives them out (a name the model chose is still claimed as it is).
	issue(deck: object, named: Iterable<string>): void {
		noteIssuedNames(deck, named)
		noteIssuedNames(
			deck,
			Array.from(this.opc.entries(), entry => entry.name)
		)
		this.issued = issuedNames(deck)
		this.deck = deck
	}

	// A name for the logical part `key` names (its owner and role): the one a save of the deck's session gave it, when
	// the package written has no part by it (a redo writing it again), else a new one (allocate), its own from now on.
	allocateOwn(key: string, kind: PptxPartKind | undefined, contentType: string, like?: string): string {
		const deck = this.deck
		const own = deck === undefined ? undefined : formerName(deck, key)
		const name = own !== undefined && this.claim(own) ? own : this.allocate(kind, contentType, like)

		if (deck !== undefined && !this.scratch) noteFormerName(deck, key, name)

		return name
	}

	// Whether this save adds `name` with these bytes.
	adds(name: string, bytes: Uint8Array): boolean {
		const added = this.added.get(partKey(name))?.bytes

		return added instanceof Uint8Array && equalBytes(added, bytes)
	}

	// The part exists after the edits so far.
	exists(name: string): boolean {
		const key = partKey(name)

		return this.added.has(key) || (this.opc.has(name) && !this.removed.has(key))
	}

	isAdded(name: string): boolean {
		return this.added.has(partKey(name))
	}

	// Replaced in place by this save (its relationships kept).
	isReplaced(name: string): boolean {
		return this.replaced.has(partKey(name))
	}

	isRemoved(name: string): boolean {
		return this.removed.has(partKey(name))
	}

	typeOf(name: string): string | undefined {
		const key = partKey(name)

		return this.added.get(key)?.contentType ?? this.overrides.get(key) ?? this.contentTypes.typeOf(name)
	}

	// A free name for a new part of `kind` (slideN with the next free N…), or after `like` ("ppt/charts/chart3.xml"
	// gives the next free "ppt/charts/chartN.xml").
	allocate(kind: PptxPartKind | undefined, contentType: string, like?: string): string {
		let directory: string
		let base: string
		let extension: string

		if (like !== undefined) {
			const slash = like.lastIndexOf("/")
			const file = like.slice(slash + 1)
			const dot = file.lastIndexOf(".")
			const stem = dot > 0 ? file.slice(0, dot) : file

			directory = like.slice(0, slash + 1)
			base = withoutTrailingDigits(stem)
			extension = dot > 0 ? file.slice(dot) : ""
		} else {
			const template = NAME_TEMPLATES[kind ?? "other"]

			directory = template[0]
			base = template[1]
			extension = template[2] === "" ? (partExtension(contentType) ?? ".bin") : template[2]
		}

		for (let n = 1; ; n++) {
			const name = `${directory}${base}${String(n)}${extension}`

			if (!this.taken.has(partKey(name)) && !this.issued.has(partKey(name))) {
				this.take(name)

				return name
			}
		}
	}

	// Claims `name` for a new part when it is free (a name the model already chose); false when taken.
	claim(name: string): boolean {
		if (this.taken.has(partKey(name))) return false

		this.take(name)

		return true
	}

	// Issued at once: what is pasted or duplicated while this save uploads takes no name it writes.
	private take(name: string): void {
		this.taken.add(partKey(name))

		if (this.deck !== undefined && !this.scratch) noteIssuedNames(this.deck, [name])
	}

	async loadDocument(name: string): Promise<XmlDocument> {
		const key = partKey(name)
		const held = this.documents.get(key)

		if (held !== undefined) return held

		const added = this.added.get(key)
		const document = added !== undefined ? parseXml(await this.bytesOf(added)) : await this.opc.xml(name)

		this.documents.set(key, document)

		return document
	}

	document(name: string): XmlDocument | undefined {
		return this.documents.get(partKey(name))
	}

	// The one editor of a loaded part.
	editor(name: string): XmlEditor {
		const key = partKey(name)
		let editor = this.editors.get(key)

		if (editor === undefined) {
			const document = this.documents.get(key)

			if (document === undefined) throw new PresentationError("failed", `The part ${name} was not loaded before its edit`)

			editor = new XmlEditor(document)
			this.editors.set(key, editor)
		}

		return editor
	}

	hasEditor(name: string): boolean {
		return this.editors.has(partKey(name))
	}

	// Replaces a base part's bytes whole (a part rebuilt rather than spliced).
	replace(name: string, bytes: PartBytes): void {
		const key = partKey(name)
		const added = this.added.get(key)

		if (added !== undefined) added.bytes = bytes
		else this.replaced.set(key, bytes)
	}

	// A copy's media relationships (releasable) its written markup names by no id: the copy's shape was deleted, or its
	// frame was written into a chart part of its own (a chart the session holds). The parts this save copied for them go,
	// with what only they related, unless something else relates them. (Notes and comments are related by type, never
	// named.)
	async dropUnnamedCopies(name: string): Promise<void> {
		const added = this.added.get(partKey(name))
		const edit = this.relationshipEdits.get(partKey(name))

		if (added !== undefined && edit !== undefined) await this.releaseUnnamed(name, edit, decodeUtf8(await this.bytesOf(added)))
	}

	// Of `candidates` (part keys), those a part this save writes names (the save's own output, whatever the session
	// predicted): by a relationship id its markup names, or, from a slide, the drawing relationship its diagram data
	// names (dsp:dataModelExt@relId); with what those relate in turn.
	async namedByWritten(candidates: ReadonlySet<string>): Promise<Set<string>> {
		const named = new Set<string>()

		if (candidates.size === 0) return named

		const texts = new Map<string, string>()
		const textOf = async (key: string): Promise<string> => {
			let text = texts.get(key)

			if (text === undefined) {
				const added = this.added.get(key)
				const replaced = this.replaced.get(key)
				const editor = this.editors.get(key)
				const entry = this.opc.entry(key)
				const bytes =
					added !== undefined
						? await this.bytesOf(added)
						: replaced !== undefined
							? await joinBytes(replaced)
							: editor?.changed === true
								? editor.serialize()
								: entry === undefined
									? new Uint8Array(0)
									: await this.opc.read(entry.name)

				text = decodeUtf8(bytes)
				texts.set(key, text)
			}

			return text
		}
		const live = this.liveRelationships(await this.everyRelationship())
		const written = new Set([
			...this.added.keys(),
			...this.replaced.keys(),
			...[...this.editors].filter(([, editor]) => editor.changed).map(([key]) => key)
		])

		for (const [key, { all }] of live) {
			const relationships = all.filter(relationship => !relationship.external)
			const hits = relationships.filter(relationship => candidates.has(partKey(relationship.target)))

			if (hits.length === 0) continue

			// A part this save writes names them by its markup.
			const text = written.has(key) ? await textOf(key) : undefined
			// Any part's drawing relationships the diagram data it relates names, where this save writes the one or the
			// other (data written in place names the drawing of the slide that relates it).
			const drawingIds = new Set<string>()

			for (const relationship of relationships) {
				const data = partKey(relationship.target)

				if (relationshipKind(relationship.type) !== "diagramData" || (!written.has(key) && !written.has(data))) continue

				for (const match of (await textOf(data)).matchAll(/(?<![:\w])relId=["']([^"']+)["']/gu)) drawingIds.add(match[1] ?? "")
			}

			for (const relationship of hits)
				if ((text !== undefined && namesId(text, relationship.id)) || drawingIds.has(relationship.id))
					named.add(partKey(relationship.target))
		}

		// What a part kept relates stays with it.
		for (const queue = [...named]; queue.length > 0;) {
			const key = queue.pop() as string

			for (const relationship of live.get(key)?.all ?? []) {
				const target = partKey(relationship.target)

				if (!relationship.external && candidates.has(target) && !named.has(target)) {
					named.add(target)
					queue.push(target)
				}
			}
		}

		return named
	}

	private async bytesOf(part: AddedPart): Promise<Uint8Array> {
		if (part.bytes === undefined) throw new PresentationError("failed", `The new part ${part.name} has no content`)
		return part.bytes instanceof Uint8Array ? part.bytes : joinBytes(part.bytes)
	}

	// A new part under `name` (claimed or allocated before), with its content type as an Override.
	add(name: string, contentType: string, bytes: PartBytes | undefined, options: { compress?: boolean; crc32?: number } = {}): void {
		const key = partKey(name)

		this.taken.add(key)
		this.added.set(key, {
			name,
			contentType,
			bytes,
			compress: options.compress ?? !storedByType(contentType, bytes?.length ?? 0),
			...(options.crc32 === undefined ? {} : { crc32: options.crc32 })
		})
	}

	setOverride(name: string, contentType: string): void {
		this.overrides.set(partKey(name), contentType)
	}

	// Removes a part and its relationships part.
	remove(name: string): void {
		const key = partKey(name)

		if (this.added.delete(key)) {
			this.relationshipEdits.delete(key)

			return
		}

		if (!this.opc.has(name)) return

		this.removed.add(key)
		this.editors.delete(key)
		this.replaced.delete(key)
	}

	async loadRelationships(source: string): Promise<RelationshipsEdit> {
		const key = partKey(source)
		let edit = this.relationshipEdits.get(key)

		if (edit === undefined) {
			// "" is the package itself, which is no part.
			const base = this.added.has(key) || (source !== "" && !this.opc.has(source)) ? [] : (await this.opc.relationships(source)).all

			let markup: string | undefined

			edit = new RelationshipsEdit(
				this.opc.entry(source)?.name ?? source,
				base,
				this.deck === undefined ? [] : heldRelationshipIds(this.deck, key),
				this.deck === undefined ? undefined : droppedRelationshipIds(this.deck, key),
				id => {
					const document = this.documents.get(key)

					if (document === undefined) return false

					markup ??= decodeUtf8(document.bytes)

					return namesId(markup, id)
				}
			)
			this.relationshipEdits.set(key, edit)
		}

		return edit
	}

	relationshipsOf(source: string): RelationshipsEdit {
		const edit = this.relationshipEdits.get(partKey(source))

		if (edit === undefined) throw new PresentationError("failed", `The relationships of ${source} were not loaded before their edit`)

		return edit
	}

	// The zip name of a part this save added, its relationships edit made (a new part has none to load).
	private addedSource(part: string): string {
		const name = part.startsWith("/") ? part.slice(1) : part
		const key = partKey(name)

		if (!this.added.has(key)) throw new PresentationError("failed", `${name} is not a part this save added`)
		if (!this.relationshipEdits.has(key)) this.relationshipEdits.set(key, new RelationshipsEdit(name, []))

		return name
	}

	// Whether relationship id `id` of `owner`, which nothing has now, may be given to one of `type` to `target`: a free id,
	// or one a save let go of for that very part (an undo writes it again) or for a diagram's drawing, which its data
	// names by that id whatever part it is written to.
	private givesAgain(owner: string, id: string, type: string, target: string): boolean {
		const own = this.deck === undefined ? undefined : releasedMediaRelationship(this.deck, owner, id)

		if (own === undefined) return true

		return (
			!own.external &&
			own.type === type &&
			(type === RELATIONSHIP_TYPES.diagramDrawing || partKey(zipNameOf(own.name)) === partKey(target))
		)
	}

	// A relationship from `source` to `target` of `type`, reused when one exists.
	relate(source: string, target: string, type: string, external = false): string {
		const edit = this.relationshipsOf(source)
		const key = external ? target : partKey(target)

		if (!external && !this.exists(target)) this.writeHeld(target)

		for (const relationship of edit.all()) {
			if (
				relationship.type === type &&
				relationship.external === external &&
				(external ? relationship.target : partKey(relationship.target)) === key
			) {
				return relationship.id
			}
		}

		return edit.add(type, target, external)
	}

	// The PartsApi of the emits for `owner`.
	api(owner: string): PartsApi & RelatingWithId {
		const ownerName = owner.startsWith("/") ? owner.slice(1) : owner
		const made = (rId: string): string => {
			this.emitted.add(`${partKey(ownerName)}|${rId}`)

			return rId
		}

		return {
			letGo: part => {
				const name = part.startsWith("/") ? part.slice(1) : part

				this.unrelated.push(name)
				this.released.push(name)
			},
			relationshipType: id => this.relationshipsOf(ownerName).byId(id)?.type,
			heldToAnother: id => {
				const held = this.deck === undefined ? undefined : releasedMediaRelationship(this.deck, ownerName, id)

				return (
					held !== undefined &&
					!held.external &&
					this.relationshipsOf(ownerName).byId(id) === undefined &&
					this.exists(zipNameOf(held.name))
				)
			},
			relationshipIds: type =>
				this.relationshipsOf(ownerName)
					.all()
					.flatMap(relationship =>
						relationship.type === type &&
						!relationship.external &&
						!this.emitted.has(`${partKey(ownerName)}|${relationship.id}`)
							? [relationship.id]
							: []
					),
			copiedFrom: part => this.copies.get(partKey(part.startsWith("/") ? part.slice(1) : part)),
			relateWithId: (target, type, id, replaceable) => {
				const edit = this.relationshipsOf(ownerName)
				const to = target.startsWith("/") ? target.slice(1) : target
				const held = edit.all().find(relationship => relationship.id === id)

				if (held !== undefined) {
					if (held.external || held.type !== type) return false
					if (partKey(held.target) === partKey(to)) return true
					if (replaceable?.(`/${held.target}`) !== true) return false

					edit.retarget(id, to)
					this.unrelated.push(held.target)
					made(id)

					return true
				}

				if (!this.givesAgain(ownerName, id, type, to)) return false
				if (!this.exists(to)) this.writeHeld(to)

				edit.restore(type, to, id)
				made(id)

				return true
			},
			owner,
			addPart: (kind, content, contentType, options) => {
				// The slide a diagram's link goes to, gone from the deck, is none of the diagram's pictures: its link is left
				// unrelated (splice.ts diagramLinks).
				if (kind === "image" && contentType === PART_CONTENT_TYPES.slide) return { part: `/${GONE_SLIDE}`, rId: options?.id ?? "" }

				const shared = options?.shared === undefined ? undefined : this.sharedParts.get(options.shared)

				if (shared !== undefined) return { part: `/${shared}`, rId: made(this.relate(ownerName, shared, RELATIONSHIP_TYPES[kind])) }

				const former = options?.name === undefined ? undefined : zipNameOf(options.name)
				const name = former !== undefined && this.claim(former) ? former : this.allocate(kind, contentType)

				if (options?.shared !== undefined) this.sharedParts.set(options.shared, name)

				this.add(name, contentType, content, options?.crc32 === undefined ? {} : { crc32: options.crc32 })

				const source = options?.from === undefined ? ownerName : this.addedSource(options.from)
				const type = RELATIONSHIP_TYPES[kind]
				const edit = this.relationshipsOf(source)
				let rId = options?.id

				if (rId === undefined) rId = this.relate(source, name, type)
				else if (edit.byId(rId) === undefined && this.givesAgain(source, rId, type, name)) edit.restore(type, name, rId)
				else rId = edit.add(type, name, false, rId)

				return { part: `/${name}`, rId: source === ownerName ? made(rId) : rId }
			},
			relateFrom: (from, target, type, options) => {
				const source = this.addedSource(from)
				const external = options?.external === true
				const to = external ? target : target.startsWith("/") ? target.slice(1) : target

				if (to === GONE_SLIDE) return options?.id ?? ""
				if (options?.id === undefined) return this.relate(source, to, type, external)
				// One no package of the session had (a damaged source's chart without its workbook) is no damage of this save.
				if (!external && !this.exists(to) && !this.writeHeld(to) && !this.issued.has(partKey(to)))
					this.inheritedMissing.add(partKey(to))

				return this.relationshipsOf(source).add(type, to, external, options.id)
			},
			has: part => {
				const name = part.startsWith("/") ? part.slice(1) : part

				return this.exists(name) || this.writeHeld(name)
			},
			relate: (target, type, external) =>
				made(
					this.relate(
						ownerName,
						external === true ? target : target.startsWith("/") ? target.slice(1) : target,
						type,
						external === true
					)
				),
			target: rId => {
				const relationship = this.relationshipsOf(ownerName).byId(rId)

				if (relationship !== undefined) return relationship.external ? undefined : `/${relationship.target}`

				// One a pasted element names that the save relates once it writes the part (restoreMedia).
				const held = this.deck === undefined ? undefined : releasedMedia.get(this.deck)?.get(partKey(ownerName))?.get(rId)

				if (held === undefined || held.external === true) return undefined

				// A copied slide's own part: made now, so what the emit writes into it is its copy, not the original's part.
				if (held.copied === true && copiedKind(held.type)) {
					this.restoreMedia(ownerName, `"${rId}"`)

					const own = this.relationshipsOf(ownerName).byId(rId)

					if (own !== undefined) return `/${own.target}`
				}

				return `/${held.name.startsWith("/") ? held.name.slice(1) : held.name}`
			},
			removePart: part => this.remove(part.startsWith("/") ? part.slice(1) : part),
			replacePart: (part, content) => {
				const name = part.startsWith("/") ? part.slice(1) : part

				// One a save let go of comes back under its name first (an undo): written in its place, with what it relates.
				if ((!this.exists(name) && !this.writeHeld(name)) || (this.isAdded(name) && !this.restored.has(partKey(name)))) return false

				this.replace(name, content)

				return true
			},
			replaceCopy: (part, content) => {
				const name = part.startsWith("/") ? part.slice(1) : part

				if (!this.copies.has(partKey(name))) return false

				this.replace(name, content)

				return true
			},
			unrelate: (rId, undrawn) => {
				const edit = this.relationshipsOf(ownerName)
				const relationship = edit.byId(rId)

				if (relationship === undefined) return

				edit.remove(rId)

				if (this.deck !== undefined && !this.scratch) noteId(droppedIds, this.deck, partKey(ownerName), rId)
				if (!relationship.external) this.unrelated.push(relationship.target)
				if (relationshipKind(relationship.type) === "diagramDrawing")
					(undrawn === true ? this.undrawn : this.unrelatedDrawings).push({ owner: partKey(ownerName), relationship })
			},
			targetFrom: (from, rId) => {
				const relationship = this.relationshipEdits.get(partKey(from.startsWith("/") ? from.slice(1) : from))?.byId(rId)

				return relationship === undefined || relationship.external ? undefined : `/${relationship.target}`
			},
			editor: part => this.editor(part.startsWith("/") ? part.slice(1) : part)
		}
	}

	// Every base relationships part, parsed once (removals look for what still references a part).
	async everyRelationship(): Promise<Map<string, readonly Relationship[]>> {
		if (this.allRelationships !== undefined) return this.allRelationships

		const out = new Map<string, readonly Relationship[]>()

		for (const entry of this.opc.entries()) {
			const match = /^(.*?)_rels\/([^/]*)\.rels$/iu.exec(entry.name)

			if (match === null) continue

			const source = `${match[1] ?? ""}${match[2] ?? ""}`

			if (source !== "" && !this.opc.has(source)) continue

			out.set(partKey(source), (await this.opc.relationships(source)).all)
		}

		this.allRelationships = out

		return out
	}

	// Copies `source` and the parts only it should own (COPIED_KINDS, recursively) under new names (`name` when given
	// and free); what relates a part below them back to `backFrom` (its notes slide to the original slide) points at
	// `backTo` instead. `copies`: the copies made so far under one copied relationship, by the source's key. Returns the
	// new name.
	async copyPart(
		source: string,
		like: string | undefined,
		backFrom?: string,
		backTo?: string,
		name?: string,
		copies = new Map<string, string>()
	): Promise<string> {
		const contentType = this.typeOf(source) ?? PART_CONTENT_TYPES.xml
		const target =
			name !== undefined && !this.opc.has(name) && this.claim(name) ? name : this.allocate(undefined, contentType, like ?? source)

		this.add(target, contentType, await this.opc.read(source), { compress: this.opc.entry(source)?.method !== 0 })
		this.copies.set(partKey(target), `/${source}`)
		// Named before what it relates is copied: a part below that relates this one relates the copy.
		copies.set(partKey(source), target)
		await this.copyRelationships(source, target, backFrom ?? source, backTo ?? target, undefined, undefined, copies)

		return target
	}

	// The relationships of `from` given to `to`: copied targets for COPIED_KINDS, the same targets otherwise; ids kept
	// (the copied markup names them). `nameOf` picks the name of a copied target (a notes slide the model named). A part's
	// own links to `backFrom` (a slide's to itself, its notes text's to the slide) stay links to it, as the model has
	// them. Below one relationship each part is copied once (`copies`), however often and in whatever cycle it is related.
	async copyRelationships(
		from: string,
		to: string,
		backFrom: string,
		backTo: string,
		nameOf?: (relationship: PendingRelationship) => string | undefined,
		keep?: (relationship: PendingRelationship) => boolean,
		copies?: Map<string, string>
	): Promise<void> {
		// The source's relationships as the base has them (edits to the original in this save are its own).
		const base: PendingRelationship[] = this.added.has(partKey(from))
			? (await this.loadRelationships(from)).all()
			: (await this.opc.relationships(from)).all.flatMap(relationship => {
					const target = relationship.external ? relationship.target : relationship.partName

					return target === undefined
						? []
						: [{ id: relationship.id, type: relationship.type, target, external: relationship.external }]
				})
		const edit = await this.loadRelationships(to)
		const given = new Set(edit.all().map(relationship => relationship.id))

		this.seed(to, keep === undefined ? base : base.filter(relationship => keep(relationship)))

		const back = partKey(from) === partKey(backFrom) ? undefined : partKey(backFrom)
		const backs = base.filter(relationship => !relationship.external && partKey(relationship.target) === back)
		const text = backs.length > 0 && this.typeOf(from) === PART_CONTENT_TYPES.notesSlide ? await this.writtenText(from) : ""
		const links = new Set(backs.filter(({ id }) => namesId(text, id)))

		for (const relationship of base) {
			if (keep?.(relationship) === false) continue

			let target = relationship.target

			if (!relationship.external) {
				// A target the source already lacked (a damaged package) is copied as it is, and remembered as the source's.
				if (!this.opc.has(target)) this.inheritedMissing.add(partKey(target))

				if (partKey(target) === back) target = links.has(relationship) ? target : backTo
				else if (copiedKind(relationship.type) && this.opc.has(target))
					target =
						copies?.get(partKey(target)) ??
						(await this.copyPart(target, undefined, backFrom, backTo, nameOf?.(relationship), copies))
			}

			// Under its own id, one retired for an undo included (the copied markup names it).
			if (given.has(relationship.id)) edit.add(relationship.type, target, relationship.external)
			else edit.restore(relationship.type, target, relationship.id, relationship.external)

			given.add(relationship.id)
		}

		// A link shares the relationship back: the copy gets one of its own.
		const shared = backs[0]

		if (shared !== undefined && links.size === backs.length) edit.add(shared.type, backTo, false)
	}

	// The relationship ids a new part's markup came with (a copy's or a restored part's): gate 2 tells an id this save
	// dropped from one the source already lacked.
	seed(name: string, relationships: readonly { readonly id: string }[]): void {
		this.seeded.set(
			partKey(name),
			relationships.map(relationship => relationship.id)
		)
	}

	// Every live relationship by source (part key): the base ones with this save's edits applied, and the new parts'.
	private liveRelationships(
		base: ReadonlyMap<string, readonly Relationship[]>
	): Map<string, { name: string; all: PendingRelationship[] }> {
		const live = new Map<string, { name: string; all: PendingRelationship[] }>()

		for (const [source, relationships] of base) {
			if (this.removed.has(source)) continue

			const edit = this.relationshipEdits.get(source)

			live.set(source, {
				name: this.opc.entry(source)?.name ?? source,
				all:
					edit?.all() ??
					relationships.flatMap(relationship => {
						const target = relationship.external ? relationship.target : relationship.partName

						return target === undefined
							? []
							: [{ id: relationship.id, type: relationship.type, target, external: relationship.external }]
					})
			})
		}

		for (const [source, edit] of this.relationshipEdits) {
			if (live.has(source) || this.removed.has(source) || !this.exists(edit.source)) continue

			live.set(source, { name: edit.source, all: edit.all() })
		}

		return live
	}

	// Parts a removal never takes with it (keepParts), by key.
	private readonly kept = new Set<string>()
	// Parts a step the history holds names (holdParts): never let go of when nothing relates them, by key.
	private readonly held = new Set<string>()
	private holdAll = false
	// Parts emits stopped naming (letGo), by zip name.
	private readonly released: string[] = []
	// Media relationships written slides stopped naming (releaseMedia), by owner part key; `with` as ReleasedMedia has it.
	private readonly releasing: Released[] = []
	// Diagram drawings emits unrelated: one whose diagram the save lets go of too is held with it (releaseDrawings).
	private readonly unrelatedDrawings: Released[] = []
	// Those of them no written data names in their place.
	private readonly undrawn: Released[] = []
	// Parts planned to go once every other part is written (planRemoval), by key.
	private readonly leaving = new Set<string>()
	// Released relationships this save holds whose part is in the package yet: its bytes are read when it goes.
	private readonly unread: Released[] = []

	// undefined: what the history names is not known, so no part an emit lets go of goes with this save.
	holdParts(parts: readonly string[] | undefined): void {
		if (parts === undefined) this.holdAll = true
		else for (const part of parts) this.held.add(partKey(part))
	}

	// The parts this save's emits stopped naming: from now on the session's to leave out once nothing names them.
	releasedParts(): readonly string[] {
		return this.released
	}

	// Parts that stay whatever removal would orphan them (a part an undo or redo may name again: the session's own, a
	// picture held diagram data names); one a removal leaves unrelated becomes the session's to leave out later.
	keepParts(parts: readonly string[]): void {
		for (const part of parts) this.kept.add(partKey(part))
	}

	// What removing `parts` takes with it: they and every part only they referenced, transitively, judged against every
	// surviving referrer (new parts included, so a copy keeps what it shares with a removed original). A part that was
	// already unreferenced is not touched. Returns the part keys that go.
	async planRemoval(parts: readonly string[]): Promise<Set<string>> {
		for (const part of parts) this.leaving.add(partKey(part))

		return this.plan(parts, this.liveRelationships(await this.everyRelationship()))
	}

	private plan(parts: readonly string[], live: ReadonlyMap<string, { name: string; all: PendingRelationship[] }>): Set<string> {
		const gone = new Set(parts.map(partKey))
		// Referrers of every internal target.
		const referrers = new Map<string, string[]>()

		for (const [source, { all }] of live) {
			for (const relationship of all) {
				if (relationship.external) continue

				const key = partKey(relationship.target)
				const list = referrers.get(key)

				if (list === undefined) referrers.set(key, [source])
				else if (list[list.length - 1] !== source) list.push(source)
			}
		}

		const candidates: string[] = []
		const seen = new Set<string>()
		// The diagram parts among them whose bytes the delete of their slide holds.
		const restorable = new Set<string>()
		const visit = (key: string): void => {
			for (const relationship of live.get(key)?.all ?? []) {
				if (relationship.external) continue

				const target = partKey(relationship.target)

				if (gone.has(target) || seen.has(target)) continue

				seen.add(target)
				candidates.push(target)

				if (this.deck !== undefined && diagramKind(relationship.type) && heldParts.get(this.deck)?.(target, true) !== undefined)
					restorable.add(target)
			}
		}

		for (const key of gone) visit(key)

		// A candidate goes when nothing outside the removed set references it; repeat until nothing changes.
		for (let changed = true; changed;) {
			changed = false

			for (const key of candidates) {
				if (gone.has(key) || !this.opc.has(key)) continue
				if ((referrers.get(key) ?? []).some(source => source !== key && !gone.has(source))) continue

				// A part the session may name again stays, the session's to leave out once nothing names it.
				if ((this.kept.has(key) && !restorable.has(key)) || this.heldLarge(key, live)) {
					this.released.push(this.opc.entry(key)?.name ?? key)

					continue
				}

				gone.add(key)
				visit(key)
				changed = true
			}
		}

		return gone
	}

	// Whether an earlier save's released relationship names part `key`, which no save could hold the bytes of
	// (removeUnrelated).
	private heldLarge(key: string, live: ReadonlyMap<string, { name: string; all: PendingRelationship[] }>): boolean {
		const held = this.deck === undefined ? undefined : unreadMedia(this.deck, name => name === key)

		if (held === undefined) return false

		const seen = new Set<string>()

		for (const queue = [key]; queue.length > 0;) {
			const at = queue.pop() as string

			if (seen.has(at)) continue
			if ((this.opc.entry(at)?.uncompressedSize ?? 0) > DEFLATE_HELD) return true

			seen.add(at)

			for (const { external, target } of live.get(at)?.all ?? []) if (!external) queue.push(partKey(target))
		}

		return STREAMED_KINDS.has(relationshipKind(held.type) ?? "")
	}

	// Removes `parts` and what they take with them (planRemoval). Relationships from surviving parts (new ones
	// included) to a removed one are handed to `dangling`. Returns the part keys removed.
	async removeWithOrphans(
		parts: readonly string[],
		dangling: (source: string, relationship: PendingRelationship) => Promise<void>
	): Promise<Set<string>> {
		const live = this.liveRelationships(await this.everyRelationship())
		const gone = this.plan(parts, live)

		await this.holdRemoved(gone)

		for (const key of gone) {
			const entry = this.opc.entry(key)

			if (entry !== undefined) this.remove(entry.name)
		}

		// Surviving parts that still point at a removed one.
		for (const [source, { name, all }] of live) {
			if (gone.has(source)) continue

			for (const relationship of all) {
				if (!relationship.external && gone.has(partKey(relationship.target))) await dangling(name, relationship)
			}
		}

		return gone
	}

	// A part's markup as this save writes it.
	async writtenText(name: string): Promise<string> {
		const key = partKey(name)
		const editor = this.editors.get(key)
		const added = this.added.get(key)
		const replaced = this.replaced.get(key)
		const entry = this.opc.entry(key)
		const bytes =
			editor?.changed === true
				? editor.serialize()
				: added?.bytes !== undefined
					? await this.bytesOf(added)
					: replaced !== undefined
						? await joinBytes(replaced)
						: entry === undefined
							? new Uint8Array(0)
							: await this.opc.read(entry.name)

		return decodeUtf8(bytes)
	}

	// Drops `source`'s relationship `id` to a part the save takes out (`slide`: the slide it was): an undo's markup may name
	// it still.
	async drop(source: string, id: string, slide: SlideRef | undefined): Promise<void> {
		const { deck } = this

		;(await this.loadRelationships(source)).remove(id)

		if (deck === undefined || this.scratch) return

		const owner = partKey(source)

		noteId(droppedIds, deck, owner, id)

		if (slide === undefined) return

		const jumps = droppedJumps.get(deck) ?? new Map<string, SlideRef>()

		droppedJumps.set(deck, jumps.set(`${owner}|${id}`, slide))
	}

	// The diagram data and drawing parts this save writes, and the parts lostJumps names.
	linkingParts(): string[] {
		const out = new Map(this.lostJumps.map(({ source }) => [partKey(source), source]))

		for (const key of [...this.added.keys(), ...this.replaced.keys(), ...this.editors.keys()]) {
			const name = this.added.get(key)?.name ?? this.opc.entry(key)?.name
			const type = name === undefined || !this.exists(name) ? undefined : this.typeOf(name)

			if (name !== undefined && (type === DIAGRAM_CONTENT_TYPES.data || type === DIAGRAM_CONTENT_TYPES.drawing)) out.set(key, name)
		}

		return [...out.values()].filter(name => this.exists(name))
	}

	// Whether media `owner` once related were released while a step the history holds names them.
	hasReleasedMedia(owner: string): boolean {
		return this.deck !== undefined && (releasedMedia.get(this.deck)?.get(partKey(owner))?.size ?? 0) > 0
	}

	// The media relationships of `owner` its source markup named and its written markup (`text`) names by no id (a
	// picture, medium, object, chart, diagram or linked shape deleted, an image replaced): dropped, their parts left to
	// removeUnrelated (gone when nothing relates them). A relationship the source already named by no id stays as it was,
	// as does one to a part the package lacks.
	// `held`: the markup a part this save adds was made from, held since its delete.
	async releaseMedia(owner: string, text: string, held?: Uint8Array): Promise<void> {
		const edit = await this.loadRelationships(owner)
		const entry = this.opc.entry(partKey(owner))
		const source = held !== undefined ? decodeUtf8(held) : entry === undefined ? "" : decodeUtf8(await this.opc.read(entry.name))

		// An equation written anew lets the picture its Fallback showed go without a step of the history naming it: held until
		// the next save, for one an undo during the upload puts back with its markup.
		const fallbacks = [...source.matchAll(FALLBACK)].map(match => match[0]).join("")

		for (const { id, target, external } of edit.all())
			if (!external && namesId(fallbacks, id) && !namesId(text, id)) this.held.add(partKey(target))

		await this.releaseUnnamed(owner, edit, text, id => namesId(source, id))
	}

	private async releaseUnnamed(
		owner: string,
		edit: RelationshipsEdit,
		text: string,
		named: (id: string) => boolean = () => true
	): Promise<void> {
		const diagrams: PendingRelationship[] = []

		for (const relationship of edit.all()) {
			if (!releasable(relationship) || namesId(text, relationship.id) || !named(relationship.id)) continue
			if (!relationship.external && !this.exists(relationship.target)) continue

			this.release(owner, edit, relationship)

			if (relationshipKind(relationship.type) === "diagramData") diagrams.push(relationship)
		}

		if (diagrams.length > 0) await this.releaseDrawings(owner, edit, diagrams, text)
	}

	private release(owner: string, edit: RelationshipsEdit, relationship: PendingRelationship, accompanies?: string): void {
		edit.remove(relationship.id)
		this.releasing.push({ owner: partKey(owner), relationship, ...(accompanies === undefined ? {} : { with: accompanies }) })

		if (!relationship.external) this.unrelated.push(relationship.target)
	}

	// The drawings of the diagrams whose data `owner` let go of (`diagrams`): their relationships are the slide's, named
	// by the data (dsp:dataModelExt@relId). One the data of another diagram names stays; one no data names goes with the
	// last diagram. A diagram `text` (the owner's written markup) names again, not related yet (restoreMedia), is another.
	private async releaseDrawings(
		owner: string,
		edit: RelationshipsEdit,
		diagrams: readonly PendingRelationship[],
		text: string
	): Promise<void> {
		const { deck } = this
		const drawingIds = async (data: string): Promise<string[]> => {
			const held = deck === undefined || this.exists(data) ? undefined : releasedMediaBytes(deck, data)?.bytes
			const markup = held === undefined ? await this.writtenText(data) : decodeUtf8(held)

			return [...markup.matchAll(/(?<![:\w])relId=(?:"([^"]+)"|'([^']+)')/gu)].map(match => match[1] ?? match[2] ?? "")
		}
		const relationships = edit.all().filter(relationship => !relationship.external && this.exists(relationship.target))
		const back = [...(deck === undefined ? [] : heldRelationships(deck, owner))].flatMap(([id, { type, name }]) =>
			namesId(text, id) && edit.byId(id) === undefined ? [{ type, target: name }] : []
		)
		const others = [...relationships, ...back].filter(relationship => relationshipKind(relationship.type) === "diagramData")
		const kept = new Set<string>()
		const named = new Map<string, string>()

		for (const { target } of others) for (const id of await drawingIds(target)) kept.add(id)
		for (const { id: data, target } of diagrams) for (const id of await drawingIds(target)) named.set(id, data)

		for (const relationship of relationships) {
			if (relationshipKind(relationship.type) !== "diagramDrawing" || kept.has(relationship.id)) continue

			const data = named.get(relationship.id) ?? (others.length === 0 ? diagrams[0]?.id : undefined)

			if (data !== undefined) this.release(owner, edit, relationship, data)
		}

		// One the edit of another diagram of the slide unrelated before (emit/smartart.ts), no diagram left naming it.
		for (const dropped of this.unrelatedDrawings) {
			const data = named.get(dropped.relationship.id)

			if (dropped.owner === partKey(owner) && data !== undefined) this.releasing.push({ ...dropped, with: data })
		}

		// (Or by one written as it was, without a drawing: released with the others, removeUnrelated.)
		for (const [at, dropped] of this.undrawn.entries()) {
			const data = named.get(dropped.relationship.id)

			if (dropped.owner === partKey(owner) && data !== undefined) this.undrawn[at] = { ...dropped, with: data }
		}
	}

	// A part a paste carried (or a save let go of) that the package written lacks: added from its held bytes under its
	// own name, with what is held for it as an owner, once a part this save writes relates it (an edit of a pasted chart
	// or diagram before any save stored it). A held part as restored parts are: an edit's version may replace it.
	private writeHeld(name: string): boolean {
		const deck = this.deck
		const held = deck === undefined ? undefined : releasedMediaBytes(deck, name)

		if (deck === undefined || held === undefined || !this.claim(name)) return false

		this.add(name, held.contentType, held.bytes)
		this.restored.add(partKey(name))

		if (!this.scratch) noteRestoredMedia(deck, name)

		const owned = releasedMedia.get(deck)?.get(partKey(name))

		if (owned !== undefined && owned.size > 0) {
			this.addedSource(name)
			this.seed(
				name,
				[...owned.keys()].map(id => ({ id }))
			)
			this.restoreMedia(name, "", name, true)
		}

		return true
	}

	// The drawings held for `from` with a diagram's data that no longer names them as this save writes it for `owner` (an
	// edit went in between), but those a diagram of the slide shows (`shown`, by part key: one whose data never named it):
	// not related again, else a reader takes the drawing for the edited diagram's.
	async unshownDrawings(owner: string, from: string, shown: ReadonlySet<string>): Promise<Set<string>> {
		const deck = this.deck
		const byId = deck === undefined ? undefined : releasedMedia.get(deck)?.get(partKey(from))
		const out = new Set<string>()

		if (deck === undefined || byId === undefined) return out

		for (const [id, media] of byId) {
			if (media.with === undefined || shown.has(partKey(media.name))) continue

			const data = this.relationshipsOf(owner).byId(media.with)?.target ?? byId.get(media.with)?.name

			if (data === undefined) continue

			const held = this.exists(data) ? undefined : releasedMediaBytes(deck, data)?.bytes
			const text = held === undefined ? await this.writtenText(data) : decodeUtf8(held)

			if (!namesId(text, id)) out.add(id)
		}

		return out
	}

	// Released media `owner`'s written markup (`text`) names again (an undo put the shape back): related under their
	// ids, a part that left the package added again from its held bytes, under its own name where it is free. Carried
	// relationships (carryRelationship) are written the same way. `from`: the part whose held relationships these are
	// (a copy's source slide; the owner itself otherwise).
	// A part added here that a carried tree holds relationships for (a pasted chart's workbook, style and colours) is
	// given them all, whatever its markup names, and the parts they reach are added the same way. `copy`: `owner` is itself
	// a copy, so the parts it owns are new ones. `unshown`: held ids that stay held (unshownDrawings).
	restoreMedia(
		owner: string,
		text: string,
		from: string = owner,
		all = false,
		copy = false,
		unshown: ReadonlySet<string> = new Set()
	): void {
		const deck = this.deck
		const byId = deck === undefined ? undefined : releasedMedia.get(deck)?.get(partKey(from))

		if (deck === undefined || byId === undefined) return

		const edit = this.relationshipsOf(owner)
		const restored: { readonly name: string; readonly from: string; readonly copy: boolean }[] = []
		// What names a relationship held `with` another may be related under a new id (a frame written from the model).
		const relates = (target: string): boolean =>
			edit.all().some(relationship => !relationship.external && partKey(relationship.target) === partKey(target))

		for (const [id, media] of byId) {
			if (unshown.has(id)) continue

			const named =
				all ||
				namesId(text, id) ||
				(media.with !== undefined && (namesId(text, media.with) || relates(byId.get(media.with)?.name ?? "")))

			if (!named || edit.byId(id) !== undefined) continue

			if (media.external === true) {
				edit.restore(media.type, media.name, id, true)

				continue
			}

			let name = media.name
			// A part that stayed for another owner's sake is held for that one once it left too.
			const { bytes, contentType } = media.bytes === undefined ? (releasedMediaBytes(deck, name) ?? media) : media
			const own = (copy || media.copied === true) && copiedKind(media.type) && bytes !== undefined

			if (media.absent === true) this.inheritedMissing.add(partKey(name))
			else if (all && !this.exists(name) && relationshipKind(media.type) === "slide") {
				this.lostJumps.push({ source: owner, relationship: { id, type: media.type, target: zipNameOf(name), external: false } })

				// (A copy for another deck keeps it for that deck to rewrite.)
				if (!this.scratch) continue
			} else if (own || !this.exists(name)) {
				if (bytes === undefined || contentType === undefined) continue

				name = !own && this.claim(name) ? name : this.allocate(undefined, contentType, name)
				this.add(name, contentType, bytes)
				if (own) this.copies.set(partKey(name), `/${zipNameOf(media.name)}`)
				if (partKey(name) === partKey(media.name)) this.restored.add(partKey(name))
				if (!this.scratch) noteRestoredMedia(deck, name)

				const held = releasedMedia.get(deck)?.get(partKey(media.name))

				if (held !== undefined && held.size > 0) {
					this.addedSource(name)
					this.seed(
						name,
						[...held.keys()].map(each => ({ id: each }))
					)
					restored.push({ name, from: media.name, copy: own })
				}
			}

			edit.restore(media.type, name, id)
		}

		for (const each of restored) this.restoreMedia(each.name, "", each.from, true, each.copy)
	}

	// The base parts emits unrelated (PartsApi.unrelate) that nothing relates now, removed with what only they kept.
	async removeUnrelated(dangling: (source: string, relationship: PendingRelationship) => Promise<void>): Promise<void> {
		// A drawing whose data was written over by data that names none (an undo of a text edit a save drew): held for the
		// redo, which draws it again, and not left in the package.
		const undrawn = new Set(this.undrawn.map(({ relationship }) => partKey(relationship.target)))

		this.releasing.push(...this.undrawn.splice(0))

		if (this.unrelated.length === 0) return this.holdReleased()

		const live = this.liveRelationships(await this.everyRelationship())
		const related = new Set<string>()

		for (const { all } of live.values())
			for (const relationship of all) if (!relationship.external) related.add(partKey(relationship.target))

		const keys = [...new Set(this.unrelated.map(partKey))]
		// Media a written slide no longer names go whatever the history names: an undo adds them again from their held
		// bytes (restoreMedia). A medium (audio, video) or a part over DEFLATE_HELD is never held whole, nor is a part one
		// would go with (a chart's workbook): while a step the history holds names it, it stays in the package unrelated,
		// the session's to leave out once none does.
		// The session keeps the parts of the diagrams its saves wrote (`kept`), but those of one deleted leave as they do.
		const media = new Set<string>()
		const diagrams = new Set<string>()
		// What leaves with the save: the removed parts and the released ones, with all only they relate.
		const leaving =
			this.releasing.length === 0 ? new Set<string>() : this.plan([...this.leaving, ...keys.filter(key => !related.has(key))], live)
		const large = (key: string): boolean => {
			const seen = new Set<string>()

			for (const queue = [key]; queue.length > 0;) {
				const at = queue.pop() as string

				if (seen.has(at) || !leaving.has(at)) continue
				if ((this.opc.entry(at)?.uncompressedSize ?? 0) > DEFLATE_HELD) return true

				seen.add(at)

				for (const { external, target } of live.get(at)?.all ?? []) if (!external) queue.push(partKey(target))
			}

			return false
		}

		for (const released of this.releasing) {
			const { type, external, target } = this.sourceOf(released).relationship

			if (external) continue

			const key = partKey(target)
			const entry = this.opc.entry(key)

			if (
				entry === undefined ||
				!(this.added.has(released.owner) || this.holdAll || this.held.has(key)) ||
				!(STREAMED_KINDS.has(relationshipKind(type) ?? "") || large(key))
			) {
				media.add(key)

				if (diagramKind(type)) diagrams.add(key)

				continue
			}

			this.kept.add(key)

			if (!this.released.includes(entry.name)) this.released.push(entry.name)
		}

		const loose = keys.filter(
			key =>
				!related.has(key) &&
				(!this.kept.has(key) || (media.has(key) && (undrawn.has(key) || diagrams.has(key)))) &&
				(media.has(key) || (!this.held.has(key) && !(this.holdAll && this.released.some(name => partKey(name) === key)))) &&
				this.opc.entry(key) !== undefined
		)

		this.unrelated.length = 0

		// (One this save adds is held from the bytes it adds it with.)
		await this.holdReleased()

		this.dropAdded(keys, live)

		if (loose.length > 0) await this.removeWithOrphans(loose, dangling)
	}

	// Parts this save added (a copy's own) that nothing relates now go, with those only they relate (one another too).
	private dropAdded(keys: readonly string[], live: ReadonlyMap<string, { name: string; all: PendingRelationship[] }>): void {
		const reached = (from: readonly string[], within: (key: string) => boolean): Set<string> => {
			const out = new Set<string>()

			for (const queue = [...from]; queue.length > 0;) {
				const key = queue.pop() as string

				if (out.has(key) || !within(key)) continue

				out.add(key)

				for (const relationship of live.get(key)?.all ?? []) if (!relationship.external) queue.push(partKey(relationship.target))
			}

			return out
		}
		const loose = reached(keys, key => this.added.has(key) && !this.kept.has(key))

		if (loose.size === 0) return

		const related = [...live].flatMap(([source, { all }]) =>
			loose.has(source) ? [] : all.flatMap(({ external, target }) => (external ? [] : [partKey(target)]))
		)
		const stay = reached(related, key => loose.has(key))

		for (const key of loose) if (!stay.has(key)) this.remove(this.added.get(key)?.name ?? key)
	}

	// A relationship a copy made by this save let go of, as the part it was copied from: what an undo relates.
	private sourceOf(released: Released): Released {
		const copied = this.added.has(released.owner) ? this.copies.get(partKey(released.relationship.target)) : undefined

		return copied === undefined ? released : { ...released, relationship: { ...released.relationship, target: zipNameOf(copied) } }
	}

	// What the save released that a step the history holds names: kept for an undo (restoreMedia), with the part's
	// bytes once it leaves the package (holdRemoved); its relationship id never given out again.
	private async holdReleased(): Promise<void> {
		const deck = this.deck

		if (deck === undefined || this.scratch) return

		const held = new Set<string>()

		for (const released of this.releasing.splice(0)) {
			const { external, target } = released.relationship

			if (this.added.has(released.owner) || external || this.holdAll || this.held.has(partKey(target)))
				await this.holdAdded(deck, this.sourceOf(released), held)
		}
	}

	// `released` held, with the bytes of a part this save adds (a restored slide's) and all that part relates: no package
	// keeps them.
	private async holdAdded(deck: object, released: Released, held: Set<string>): Promise<void> {
		const { external, target } = released.relationship
		const key = partKey(target)
		const added = external ? undefined : this.added.get(key)

		this.hold(deck, released, added?.bytes === undefined ? undefined : await this.bytesOf(added))

		if (added === undefined || held.has(key)) return

		held.add(key)

		for (const relationship of this.relationshipEdits.get(key)?.all() ?? [])
			await this.holdAdded(deck, { owner: key, relationship }, held)
	}

	private hold(deck: object, released: Released, bytes?: Uint8Array): void {
		const { id, type, target, external } = released.relationship
		const entry = external ? undefined : this.opc.entry(partKey(target))
		const contentType = external ? undefined : this.typeOf(entry?.name ?? target)

		carryRelationship(deck, released.owner, id, {
			type,
			target: entry?.name ?? target,
			external,
			...(contentType === undefined ? {} : { contentType }),
			...(bytes === undefined ? {} : { bytes }),
			...(released.with === undefined ? {} : { with: released.with }),
			absent: !external && entry === undefined && !this.exists(target)
		})

		if (bytes === undefined && entry !== undefined) this.unread.push(released)
	}

	// The bytes of the held parts among those that go (whichever removal takes them), and what they related, held alike
	// with the part as owner. A medium's or a large part's are never among them: those stay (removeUnrelated, heldLarge).
	private async holdRemoved(gone: ReadonlySet<string>): Promise<void> {
		const deck = this.deck

		if (deck === undefined || this.scratch) return

		const read = new Map<string, Uint8Array>()
		const stay: Released[] = []

		// One an earlier save let go of, its part in the package until now for another slide's sake (a deleted slide
		// that is held with the part has the bytes).
		const { opc } = this
		const elsewhere = (key: string): boolean => heldParts.get(deck)?.(key, true) !== undefined

		for (const [owner, byId] of releasedMedia.get(deck) ?? [])
			for (const [id, media] of byId) {
				const key = partKey(media.name)

				if (media.external === true || media.bytes !== undefined || !gone.has(key) || opc.entry(key) === undefined) continue
				if (this.unread.some(each => partKey(each.relationship.target) === key) || elsewhere(key)) continue

				this.unread.push({
					owner,
					relationship: { id, type: media.type, target: media.name, external: false },
					...(media.with === undefined ? {} : { with: media.with })
				})
			}

		for (let released = this.unread.pop(); released !== undefined; released = this.unread.pop()) {
			const key = partKey(released.relationship.target)
			const entry = this.opc.entry(key)

			if (entry === undefined || !gone.has(key)) {
				stay.push(released)

				continue
			}

			let bytes = read.get(key)

			if (bytes === undefined) {
				bytes = await this.opc.read(entry.name)
				read.set(key, bytes)

				for (const { id, type, target, external, partName } of (await this.opc.relationships(entry.name)).all)
					if (external || partName !== undefined)
						this.hold(deck, {
							owner: key,
							relationship: { id, type, target: external ? target : (partName ?? target), external }
						})
			}

			this.hold(deck, released, bytes)
			holdPartBytes(deck, key, bytes, this.typeOf(entry.name))
		}

		this.unread.push(...stay)
	}

	patchAfter(name: string, patch: (document: XmlDocument, editor: XmlEditor) => void): void {
		const key = partKey(name)
		const list = this.patches.get(key) ?? []

		list.push({ name, patch })
		this.patches.set(key, list)
	}

	// Applies the patches to each part's final bytes.
	private async applyPatches(): Promise<void> {
		for (const [key, list] of this.patches) {
			const name = list[0]?.name ?? key

			// (One added by this save and taken out again too.)
			if (!this.exists(name)) continue

			const editor = this.editors.get(key)
			const added = this.added.get(key)
			let bytes: Uint8Array

			if (editor?.changed === true) bytes = editor.serialize()
			else if (added !== undefined) bytes = await this.bytesOf(added)
			else bytes = this.replaced.has(key) ? await joinBytes(this.replaced.get(key) ?? new Uint8Array(0)) : await this.opc.read(name)

			const document = parseXml(bytes)
			const patched = new XmlEditor(document)

			for (const { patch } of list) patch(document, patched)

			this.editors.delete(key)

			if (added !== undefined) added.bytes = patched.serialize()
			else this.replaced.set(key, patched.serialize())
		}

		this.patches.clear()
	}

	// The base package's preview pictures go with a save that changes anything: each is of the deck before the edit, and
	// the writer cannot draw another. A picture another part relates to stays, as does one the history names and one when
	// some relationships cannot be read. Returns the package's relationships without them (undefined: it has none).
	private async dropThumbnails(): Promise<RelationshipsEdit | undefined> {
		const thumbnails = removablePreviews(await this.opc.relationships(""))

		if (thumbnails.length === 0) return undefined

		const edit = await this.loadRelationships("")

		for (const thumbnail of thumbnails) edit.remove(thumbnail.id)

		const parts = thumbnails.flatMap(({ external, partName }) => (external || partName === undefined ? [] : [partName]))

		try {
			const live = [...this.liveRelationships(await this.everyRelationship()).values()].flatMap(({ all }) => all)

			for (const part of parts) {
				const key = partKey(part)

				if (this.kept.has(key) || this.held.has(key)) continue
				if (!live.some(relationship => !relationship.external && partKey(relationship.target) === key)) this.remove(part)
			}
		} catch (error) {
			if (!(error instanceof OpcError || error instanceof XmlError || error instanceof ZipError)) throw error
		}

		return edit
	}

	// The zip changes of everything edited: spliced and replaced parts, relationships, content types.
	async changes(): Promise<{ readonly changes: ZipChanges; readonly copies: number }> {
		await this.applyPatches()

		const replace: PartChange[] = []
		const add: PartChange[] = []
		const remove: string[] = []
		const changedKeys = new Set<string>()

		// A part whose new bytes equal its old ones stays a copy (a rewrite with nothing changed copies every entry).
		const replaceIfChanged = async (key: string, bytes: PartBytes): Promise<void> => {
			const entry = this.opc.entry(key)

			if (entry === undefined || changedKeys.has(key)) return

			const joined = await joinBytes(bytes)

			if (entry.uncompressedSize === joined.length) {
				const source = await this.opc.read(entry.name)

				// Edits are written over the part as parsed: as stored, or with another encoding declared.
				if (equalBytes(source, joined) || equalBytes(utf8Named(source), joined)) return
			}

			replace.push({ name: entry.name, bytes: joined })
			changedKeys.add(key)
		}

		for (const [key, editor] of this.editors) {
			if (editor.changed && !this.added.has(key)) await replaceIfChanged(key, editor.serialize())
		}

		for (const [key, bytes] of this.replaced) await replaceIfChanged(key, bytes)

		for (const [key, part] of this.added) {
			const editor = this.editors.get(key)
			const bytes = editor?.changed === true ? editor.serialize() : part.bytes

			if (bytes === undefined) throw new PresentationError("failed", `The new part ${part.name} has no content`)

			add.push({ name: part.name, bytes, compress: part.compress, ...(part.crc32 === undefined ? {} : { crc32: part.crc32 }) })
		}

		for (const [key, edit] of this.relationshipEdits) {
			if (this.removed.has(key)) continue

			const relsName = relationshipsPartName(edit.source)
			const relsEntry = this.opc.entry(relsName)

			if (this.added.has(key) || relsEntry === undefined) {
				if (edit.all().length > 0) {
					add.push({ name: relsName, bytes: edit.serialize(undefined) })

					// A package without a Default for .rels names each relationships part.
					if (this.contentTypes.typeOf(relsName) === undefined)
						this.overrides.set(partKey(relsName), PART_CONTENT_TYPES.relationships)
				}

				continue
			}

			if (!edit.changed) continue

			await replaceIfChanged(partKey(relsEntry.name), edit.serialize(await this.opc.read(relsEntry.name)))
		}

		if (replace.length > 0 || add.length > 0 || this.removed.size > 0) {
			const edit = await this.dropThumbnails()
			const entry = this.opc.entry(relationshipsPartName(""))

			if (edit !== undefined && entry !== undefined)
				await replaceIfChanged(partKey(entry.name), edit.serialize(await this.opc.read(entry.name)))
		}

		for (const key of this.removed) {
			const entry = this.opc.entry(key)

			if (entry === undefined) continue

			remove.push(entry.name)

			const rels = this.opc.entry(relationshipsPartName(entry.name))

			if (rels !== undefined) remove.push(rels.name)
		}

		const overrides = [
			...[...this.added.values()].map(part => ({ partName: part.name, contentType: part.contentType })),
			...[...this.overrides].map(([key, contentType]) => ({
				partName: this.opc.entry(key)?.name ?? add.find(change => partKey(change.name) === key)?.name ?? key,
				contentType
			}))
		]
		const removeOverrides = [...this.removed].map(key => this.opc.entry(key)?.name ?? key)

		if (overrides.length > 0 || removeOverrides.length > 0) {
			const entry = this.opc.entry(CONTENT_TYPES_PART)

			if (entry === undefined) throw new PresentationError("malformed", "The package has no [Content_Types].xml")

			replace.push({ name: entry.name, bytes: editContentTypes(await this.opc.read(entry.name), { overrides, removeOverrides }) })
			changedKeys.add(partKey(entry.name))
		}

		const removedEntries = new Set(remove.map(partKey))
		let copies = 0

		for (const entry of this.opc.entries()) {
			const key = partKey(entry.name)

			if (!changedKeys.has(key) && !removedEntries.has(key)) copies++
		}

		return { changes: { replace, add, remove }, copies }
	}
}

// The mc:Fallback elements of well-formed markup.
const FALLBACK = /<(?:[\w.-]+:)?Fallback[\s>][\s\S]*?<\/(?:[\w.-]+:)?Fallback\s*>/gu

// Whether markup names relationship `id` (as any attribute's value).
export function namesId(text: string, id: string): boolean {
	return text.includes(`"${id}"`) || text.includes(`'${id}'`)
}

// A part name's stem without its number ("slide12" → "slide"); a loop, where /\d+$/ would try every digit of a long run
// as its start.
export function withoutTrailingDigits(stem: string): string {
	let end = stem.length

	while (end > 0 && stem.charCodeAt(end - 1) >= 0x30 && stem.charCodeAt(end - 1) <= 0x39) end--

	return stem.slice(0, end)
}

export function zipName(modelPart: string): string {
	return modelPart.startsWith("/") ? modelPart.slice(1) : modelPart
}

export function modelName(zipPart: string): string {
	return zipPart.startsWith("/") ? zipPart : `/${zipPart}`
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false

	for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) return false

	return true
}

export { ContentTypes }
