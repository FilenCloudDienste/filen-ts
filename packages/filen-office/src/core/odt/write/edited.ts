import { type PartBytes } from "../../opc/index"
import { decodeUtf8, encodeUtf8, NodeKind, parseXml, type XmlDocument } from "../../xml/index"
import { capBefore, isAttachedCap } from "../dropCap"
import { OdtWriteRefusal } from "./emit"
import {
	canonicalElement,
	childNamed,
	DEFAULT_NOTES,
	DEFAULT_NUMBERING,
	noteNumberingOf,
	notesKey,
	sectionNotes,
	StyleChains,
	unwrittenCarrier,
	type NoteNumbering,
	type NotesNumbering
} from "./meaning"
import { BODY_PART, indexOf, OdtPlan, type Segment } from "./plan"

// The edited WordprocessingML package as the docx writer wrote it, read against the translation it was made from.

export const RELS_PART = "word/_rels/document.xml.rels"

// Parts the writer reads nothing from: the package's bookkeeping, and document properties the translation has none of.
export const IGNORED_PARTS = new Set([
	"[Content_Types].xml",
	"_rels/.rels",
	"docProps/core.xml",
	"docProps/app.xml",
	"docProps/custom.xml",
	"word/fontTable.xml",
	"word/webSettings.xml"
])
// Header and footer parts: written into styles.xml's master pages (OdtWrite.writeStories).
const STORY_PART = /^word\/(header|footer)\d+\.xml$|^word\/_rels\/(header|footer)\d+\.xml\.rels$/u
const MEDIA_FOLDER = "word/media/"
const BOOKMARK_START = encodeUtf8("bookmarkStart")
const NOTE_PARTS = new Set(["word/footnotes.xml", "word/endnotes.xml", "word/comments.xml"])
// Their links and pictures: read with them (partRelationships).
const NOTE_RELS = new Set([...NOTE_PARTS].map(relsPartOf))
// Parts of comments' threads, states and durable ids: removed with the last comment.
const COMMENT_PARTS = new Set(["word/commentsExtended.xml", "word/commentsIds.xml", "word/commentsExtensible.xml"])

export function fnv(bytes: Uint8Array): number {
	let hash = 0x811c9dc5

	for (let k = 0; k < bytes.length; k++) hash = Math.imul(hash ^ (bytes[k] ?? 0), 0x01000193)

	return hash >>> 0
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false

	for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) return false

	return true
}

// Whether a translated block and an edited one are the same bytes, with the drop cap paragraphs one with them.
export function sameBlock(tDoc: XmlDocument, t: number, eDoc: XmlDocument, e: number): boolean {
	if (!equalBytes(tDoc.raw(t), eDoc.raw(e))) return false

	const tCap = capBefore(tDoc, t)
	const eCap = capBefore(eDoc, e)

	return tCap < 0 || eCap < 0 ? tCap === eCap : equalBytes(tDoc.raw(tCap), eDoc.raw(eCap))
}

const SECTION_BREAK = /<w:sectPr(?:\s[^>]*)?(?:\/>|>.*?<\/w:sectPr>)/su
export const NO_PROPERTIES = /<w:pPr(?:\/>|><\/w:pPr>)/u

// Whether an edited paragraph is a translated one but for the section break it ends with, of which its element says nothing.
export function sameButBreak(tDoc: XmlDocument, t: number, eDoc: XmlDocument, e: number): boolean {
	if (sameBlock(tDoc, t, eDoc, e)) return true
	if (t < 0 || e < 0 || tDoc.localName(t) !== "p" || eDoc.localName(e) !== "p") return false
	if ((!endsSection(tDoc, t) && !endsSection(eDoc, e)) || capBefore(tDoc, t) >= 0 || capBefore(eDoc, e) >= 0) return false

	const bare = (document: XmlDocument, block: number): string =>
		decodeUtf8(document.raw(block)).replace(SECTION_BREAK, "").replace(NO_PROPERTIES, "")

	return bare(tDoc, t) === bare(eDoc, e)
}

export function bodyOf(document: XmlDocument): number {
	const root = document.documentElement()

	for (let child = document.firstChildElement(root); child >= 0; child = document.nextSiblingElement(child)) {
		if (document.localName(child) === "body") return child
	}

	return -1
}

// w:background of the main document, canonical; "" for none.
function backgroundOf(document: XmlDocument): string {
	const root = document.documentElement()

	for (let child = document.firstChildElement(root); child >= 0; child = document.nextSiblingElement(child)) {
		if (document.localName(child) === "background") return canonicalElement(document, child)
	}

	return ""
}

function blocksOf(document: XmlDocument, container: number): { blocks: number[]; section: number } {
	const blocks: number[] = []
	let section = -1

	for (let child = document.firstChildElement(container); child >= 0; child = document.nextSiblingElement(child)) {
		const local = document.localName(child)

		// Bookmark ends left between blocks (a paragraph that held a start was deleted) mark nothing: no block. A drop
		// cap's paragraph is one block with the paragraph after it.
		if (local === "sectPr") section = child
		else if (local !== "bookmarkStart" && local !== "bookmarkEnd" && local !== "proofErr" && !isAttachedCap(document, child))
			blocks.push(child)
	}

	return { blocks, section }
}

export type Relationships = Map<string, { target: string; external: boolean; type: string }>

export function relsPartOf(part: string): string {
	return part.replace(/^word\//u, "word/_rels/") + ".rels"
}

// The relationships of each part (by its name): its own over the document's, where the translation keeps every part's
// (an edit's new link or picture in a header or note is in that part's own). `partOf`: a part's bytes.
export function partRelationships(
	document: Relationships,
	partOf: (name: string) => Uint8Array | undefined
): (part: string | undefined) => Relationships {
	const byPart = new Map<string, Relationships>()

	return part => {
		if (part === undefined || part === BODY_PART) return document

		let known = byPart.get(part)

		if (known === undefined) {
			const own = partOf(relsPartOf(part))

			known = own === undefined ? document : new Map([...document, ...relationshipsOf(own)])
			byPart.set(part, known)
		}

		return known
	}
}

export function relationshipsOf(bytes: Uint8Array | undefined): Relationships {
	const out: Relationships = new Map()

	if (bytes === undefined) return out

	const document = parseXml(bytes)
	const root = document.documentElement()

	for (let child = document.firstChildElement(root); child >= 0; child = document.nextSiblingElement(child)) {
		out.set(document.attribute(child, "Id") ?? "", {
			target: document.attribute(child, "Target") ?? "",
			external: document.attribute(child, "TargetMode") === "External",
			type: document.attribute(child, "Type") ?? ""
		})
	}

	return out
}

// The section breaks among a body's blocks.
function endsSection(document: XmlDocument, block: number): boolean {
	const pPr = document.localName(block) === "p" ? childNamed(document, block, "pPr") : -1

	return pPr >= 0 && childNamed(document, pPr, "sectPr") >= 0
}

// An on/off property of settings (CT_OnOff: no w:val is on).
function onOff(document: XmlDocument, node: number): boolean {
	return !["0", "false", "off"].includes(document.attribute(node, "w:val") ?? "true")
}

export interface DocumentSettings {
	readonly tracking: boolean
	readonly mirror: boolean
	readonly evenAndOdd: boolean
	// Where notes go (ST_FtnPos, ST_EdnPos), the defaults where settings name none.
	readonly positions: { readonly footnote: string; readonly endnote: string }
	// How notes are numbered where a section numbers them no otherwise.
	readonly notes: NotesNumbering
	// w:documentProtection as it is, "" for none.
	readonly protection: string
	// Every other setting (revision ids and proofing state aside), canonical and sorted.
	readonly rest: string
}

// What settings.xml says, in the parts the writer reads apart.
export function settingsOf(document: XmlDocument): DocumentSettings {
	const rest: string[] = []
	let tracking = false
	let mirror = false
	let evenAndOdd = false
	let protection = ""
	const positions = { footnote: "pageBottom", endnote: "docEnd" }
	const notes = { ...DEFAULT_NOTES }
	const root = document.documentElement()

	for (let child = document.firstChildElement(root); child >= 0; child = document.nextSiblingElement(child)) {
		const local = document.localName(child)

		if (local === "trackRevisions") tracking = onOff(document, child)
		else if (local === "mirrorMargins") mirror = onOff(document, child)
		else if (local === "evenAndOddHeaders") evenAndOdd = onOff(document, child)
		else if (local === "documentProtection") protection = canonicalElement(document, child)
		else if (local === "footnotePr" || local === "endnotePr") {
			const kind = local === "footnotePr" ? "footnote" : "endnote"
			let other = ""

			notes[kind] = noteNumberingOf(document, child, DEFAULT_NUMBERING, item => {
				if (document.localName(item) === "pos") positions[kind] = document.attribute(item, "w:val") ?? ""
				else other += canonicalElement(document, item)
			})
			rest.push(`<${local}>${other}`)
		} else if (local !== "rsids" && local !== "proofState") rest.push(canonicalElement(document, child))
	}

	return { tracking, mirror, evenAndOdd, positions, notes, protection, rest: rest.sort().join("") }
}

// Notes, comments and others by w:id, as the bytes of their elements.
export function byId(document: XmlDocument | undefined): Map<string, { node: number; bytes: Uint8Array }> {
	const out = new Map<string, { node: number; bytes: Uint8Array }>()

	if (document === undefined) return out

	const root = document.documentElement()

	for (let child = document.firstChildElement(root); child >= 0; child = document.nextSiblingElement(child)) {
		out.set(document.attribute(child, "w:id") ?? "", { node: child, bytes: document.raw(child) })
	}

	return out
}

export interface CommentThread {
	readonly parent: string | undefined
	readonly done: boolean
}

function localOf(name: string): string {
	return name.slice(name.indexOf(":") + 1)
}

// Each comment's thread and state as commentsExtended keys them on its last paragraph's w14:paraId (MS-DOCX
// 2.5.3.1): the w:id of its thread's first comment, and whether it is resolved. A loop of parents threads nothing.
function threadsOf(comments: XmlDocument | undefined, extended: XmlDocument | undefined): Map<string, CommentThread> {
	const out = new Map<string, CommentThread>()

	if (comments === undefined) return out

	const byParaId = new Map<string, string>()
	const ids: string[] = []
	const root = comments.documentElement()

	for (let comment = comments.firstChildElement(root); comment >= 0; comment = comments.nextSiblingElement(comment)) {
		const id = comments.attribute(comment, "w:id") ?? ""
		let paraId: string | undefined

		for (let block = comments.firstChildElement(comment); block >= 0; block = comments.nextSiblingElement(block)) {
			if (comments.localName(block) !== "p") continue

			paraId = undefined

			for (const attribute of comments.attributes(block))
				if (localOf(attribute.name) === "paraId") paraId = attribute.value.toUpperCase()
		}

		ids.push(id)

		if (paraId !== undefined) byParaId.set(paraId, id)
	}

	const entries = new Map<string, { parent: string | undefined; done: boolean }>()

	if (extended !== undefined) {
		const top = extended.documentElement()

		for (let entry = extended.firstChildElement(top); entry >= 0; entry = extended.nextSiblingElement(entry)) {
			if (extended.localName(entry) !== "commentEx") continue

			let paraId: string | undefined
			let parent: string | undefined
			let done = false

			for (const attribute of extended.attributes(entry)) {
				const local = localOf(attribute.name)

				if (local === "paraId") paraId = byParaId.get(attribute.value.toUpperCase())
				else if (local === "paraIdParent") parent = byParaId.get(attribute.value.toUpperCase())
				else if (local === "done") done = attribute.value === "1" || attribute.value === "true"
			}

			if (paraId !== undefined) entries.set(paraId, { parent, done })
		}
	}

	for (const id of ids) {
		const seen = new Set([id])
		let parent: string | undefined

		for (let at = entries.get(id)?.parent; at !== undefined; at = entries.get(at)?.parent) {
			if (seen.has(at)) {
				parent = undefined

				break
			}

			seen.add(at)
			parent = at
		}

		out.set(id, { parent, done: entries.get(id)?.done ?? false })
	}

	return out
}

export interface WriteMode {
	// Gate 1: every block that may be rewritten is, each on its own; failures lock instead of refusing.
	readonly prove: boolean
	// Units rewritten though their blocks are unchanged (a reading that differed).
	readonly forced: ReadonlySet<number>
	// The numbered lists in the cells of an edited table are written anew, edited or not, and no kept list's start tag is
	// changed: for a save that did not read back otherwise.
	readonly plainLists: boolean
	// The page style every section starts at named anew, whatever break of the source each of its own was: for a save
	// that did not go through pairing them.
	readonly eachSection: boolean
	// Each section's page style besides written with the headers and footers it shows, whichever those are: for an edit that
	// made, took out or linked some.
	readonly regional?: boolean
	// Headers and footers the edit left are written anew too, where they can be: for a save whose sections read back
	// otherwise, the styles of their paragraphs having changed.
	readonly stories?: boolean
	// The save is made without what may be written anew of an edit but need not: for one that was refused with it.
	readonly plain?: boolean
}

export interface WriteResult {
	// content.xml as written, and styles.xml where it changed.
	readonly content: PartBytes
	readonly styles: PartBytes | undefined
	readonly segments: readonly Segment[]
	readonly written: number
	// Units that could not be written (Gate 1 only), with why; single blocks likewise.
	readonly failed: Map<number, string>
	readonly failedBlocks: Map<number, string>
	// And paragraphs in table cells, by translated node.
	readonly failedParagraphs: Map<number, string>
	readonly pictures: ReadonlyMap<string, Uint8Array>
	readonly pictureParts: ReadonlyMap<string, string>
	readonly contentChanged: boolean
}

// What the writer writes from: the edited body and stories, and what changed besides.
export class EditedDocument {
	readonly plan: OdtPlan
	readonly tBody: XmlDocument
	readonly eBody: XmlDocument
	readonly tBlocks: number[]
	readonly eBlocks: number[]
	readonly tSection: number
	readonly eSection: number
	readonly tRels: Relationships
	readonly eRels: Relationships
	private readonly ePartRels: (part: string | undefined) => Relationships
	readonly dirtyNotes = new Set<string>()
	readonly dirtyComments = new Set<string>()
	readonly eNotes: Record<"footnote" | "endnote", Map<string, { node: number; bytes: Uint8Array }>>
	readonly eComments: Map<string, { node: number; bytes: Uint8Array }>
	// Each edited comment's thread (the w:id of the comment it answers) and state, and the comments answered.
	readonly threads: Map<string, CommentThread>
	readonly answered = new Set<string>()
	readonly newStyles = new Map<string, number>()
	// Definitions the edit changed (w:abstractNumId -> before and after), and styles (w:styleId -> before and after).
	readonly changedLists = new Map<string, { before: number; after: number }>()
	readonly changedStyles = new Map<string, { before: number; after: number }>()
	// Edited blocks written though their bytes are as they were (a paragraph a section now starts at).
	readonly forced = new Set<number>()
	// Those of them written whole, not their start tag alone: a bookmark started before them starts at them now.
	readonly rewritten = new Set<number>()
	// Edited paragraphs that start a page style (a new section): the master page to name, "" for none.
	readonly masters = new Map<number, string>()
	// Those that restart the page numbering there (style:page-number): the number, or "auto" for none.
	readonly pageNumbers = new Map<number, string>()
	// Translated blocks that started a section the edit joined to the one before (its break removed): the edited block
	// written from one starts no page style for it (OdtWrite.unstart); whether it restarted the page numbering.
	readonly unstarted = new Map<number, boolean>()
	// Whether the edit's sections are other than the source's: more, fewer, elsewhere or set up anew.
	repaged = false
	// The meaning of the edited body (verify's, kept across writes).
	expected: { blocks: string[]; sections: string[] } | undefined
	// The edit switched tracking changes on (or off); undefined when it left it.
	tracking: boolean | undefined
	// The edit switched mirror margins (w:mirrorMargins) on or off; undefined when it left them.
	mirror: boolean | undefined
	// The edit switched different even and odd headers (w:evenAndOddHeaders) on or off; undefined when it left it.
	evenAndOdd: boolean | undefined
	// How the edit numbers each kind of note (every section alike, Part 3 §16.29.3) where it changed that: per kind,
	// only the fields it changed (a kind it left is absent), and undefined when it left both.
	notes: Partial<Record<keyof NotesNumbering, Partial<NoteNumbering>>> | undefined
	private eIndexes: Map<number, number> | undefined
	private tIndexes: Map<number, number> | undefined

	// A block's place among the edited (translated) body's blocks, -1 for none: indexed when first asked.
	eIndex(block: number): number {
		this.eIndexes ??= new Map(this.eBlocks.map((node, k) => [node, k]))

		return this.eIndexes.get(block) ?? -1
	}

	// The relationships of the edited part `document` is.
	relsOf(document: XmlDocument): Relationships {
		return this.ePartRels(this.plan.editedName(document))
	}

	tIndex(block: number): number {
		this.tIndexes ??= new Map(this.tBlocks.map((node, k) => [node, k]))

		return this.tIndexes.get(block) ?? -1
	}

	constructor(plan: OdtPlan) {
		this.plan = plan

		const tBody = plan.translatedXml(BODY_PART)
		const eBody = plan.editedXml(BODY_PART)

		if (tBody === undefined || eBody === undefined) throw new OdtWriteRefusal("part", "the edit has no document body")

		this.tBody = tBody
		this.eBody = eBody

		// The page colour is every page style's fill: the writer writes no change of it.
		if (backgroundOf(tBody) !== backgroundOf(eBody)) throw new OdtWriteRefusal("sections", "the edit changed the page colour")

		const t = blocksOf(tBody, bodyOf(tBody))
		const e = blocksOf(eBody, bodyOf(eBody))

		this.tBlocks = t.blocks
		this.eBlocks = e.blocks
		this.tSection = t.section
		this.eSection = e.section
		// A bookmark started between blocks (the paragraph holding its start was deleted) starts at the next paragraph,
		// which is written with it, and so is what holds that one.
		if (indexOf(eBody.bytes, BOOKMARK_START, 0) >= 0) {
			let started = false

			for (let node = 0; node < eBody.count; node++) {
				if (eBody.kinds[node] !== NodeKind.Element) continue

				const local = eBody.localName(node)

				if (local === "bookmarkStart") started ||= ["body", "tc"].includes(eBody.localName(eBody.parent(node)))
				else if (started && local === "p" && !unwrittenCarrier(eBody, node)) {
					for (let block = node; block > 0 && eBody.localName(block) !== "body"; block = eBody.parent(block)) {
						this.forced.add(block)
						this.rewritten.add(block)
					}

					started = false
				}
			}
		}

		this.tRels = relationshipsOf(plan.translation.parts.get(RELS_PART) as Uint8Array | undefined)
		this.eRels = relationshipsOf(plan.edits.parts.get(RELS_PART) ?? (plan.translation.parts.get(RELS_PART) as Uint8Array | undefined))
		this.ePartRels = partRelationships(this.eRels, name => plan.editedPart(name))
		this.checkParts()
		this.checkNotes()
		this.checkRestyled()

		for (const kind of ["footnote", "endnote"] as const) {
			const name = `word/${kind}s.xml`
			const before = byId(plan.translatedXml(name))
			const after = byId(plan.editedXml(name))

			for (const [id, note] of after) {
				const was = before.get(id)

				if (was === undefined || !equalBytes(was.bytes, note.bytes)) this.dirtyNotes.add(`${kind}:${id}`)
			}
		}

		this.eNotes = { footnote: byId(plan.editedXml("word/footnotes.xml")), endnote: byId(plan.editedXml("word/endnotes.xml")) }

		const comments = byId(plan.translatedXml("word/comments.xml"))

		this.eComments = byId(plan.editedXml("word/comments.xml"))

		for (const [id, comment] of this.eComments) {
			const was = comments.get(id)

			if (was === undefined || !equalBytes(was.bytes, comment.bytes)) this.dirtyComments.add(id)
		}

		const threads = threadsOf(plan.translatedXml("word/comments.xml"), plan.translatedXml("word/commentsExtended.xml"))

		this.threads = threadsOf(plan.editedXml("word/comments.xml"), plan.editedXml("word/commentsExtended.xml"))

		// A comment answering another, or resolved, or no longer, is written anew (LibreOffice's loext:parent-name
		// and loext:resolved), and so is a comment answered that has no name for a reply to give.
		for (const [id, thread] of this.threads) {
			const was = threads.get(id)

			if (was === undefined || was.parent !== thread.parent || was.done !== thread.done) this.dirtyComments.add(id)
		}

		for (const [id, thread] of this.threads) {
			if (thread.parent === undefined || !this.dirtyComments.has(id) || !this.eComments.has(thread.parent)) continue
			if (plan.translation.annotationNames?.has(thread.parent) !== true) this.dirtyComments.add(thread.parent)
		}

		for (const thread of this.threads.values()) if (thread.parent !== undefined) this.answered.add(thread.parent)
	}

	// Parts besides the body: what the writer can write of their changes, and refusals for the rest.
	private checkParts(): void {
		const plan = this.plan

		// A picture's part goes with its last drawing: the package's entry likewise (releasedPictures).
		for (const name of plan.edits.removed ?? []) {
			// A header's or footer's part goes with the last section naming it: the proof tells what each still shows.
			if (STORY_PART.test(name) && plan.translation.parts.has(name) && !this.names(name)) continue
			if (!NOTE_PARTS.has(name) && !NOTE_RELS.has(name) && !COMMENT_PARTS.has(name) && !name.startsWith(MEDIA_FOLDER))
				throw new OdtWriteRefusal("part", `the edit removed ${name}`)
		}

		for (const [name, bytes] of plan.edits.parts) {
			if (name === BODY_PART || name === RELS_PART || IGNORED_PARTS.has(name) || NOTE_PARTS.has(name)) continue

			const before = plan.translation.parts.get(name)

			if (before instanceof Uint8Array && equalBytes(before, bytes)) continue

			if (STORY_PART.test(name) || NOTE_RELS.has(name) || name.startsWith(MEDIA_FOLDER)) continue
			if (name === "word/styles.xml") this.checkStyles()
			else if (name === "word/numbering.xml") this.checkNumbering()
			else if (name === "word/settings.xml") this.checkSettings()
			// Threads and states are each comment's (threadsOf); durable ids and UTC dates: an annotation has its own
			// date (Part 3 §14.1).
			else if (COMMENT_PARTS.has(name)) continue
			else throw new OdtWriteRefusal("part", `the edit changed ${name}`)
		}
	}

	// Whether the edited body names part `name`.
	private names(name: string): boolean {
		return [...this.eRels].some(
			([id, { target }]) =>
				(target === `/${name}` || `word/${target}` === name) && indexOf(this.eBody.bytes, encodeUtf8(`"${id}"`), 0) >= 0
		)
	}

	// Styles: new ones are written to styles.xml; a changed paragraph or character style is written in place, any
	// other change is refused.
	private checkStyles(): void {
		const before = this.plan.translatedXml("word/styles.xml")
		const after = this.plan.editedXml("word/styles.xml")

		if (before === undefined || after === undefined) throw new OdtWriteRefusal("styles", "the edit removed the styles")

		const known = new Map<string, number>()
		const rootBefore = before.documentElement()

		for (let child = before.firstChildElement(rootBefore); child >= 0; child = before.nextSiblingElement(child)) {
			known.set(styleKey(before, child), child)
		}

		const root = after.documentElement()

		for (let child = after.firstChildElement(root); child >= 0; child = after.nextSiblingElement(child)) {
			const key = styleKey(after, child)
			const was = known.get(key)

			if (was === undefined) {
				if (after.localName(child) !== "style")
					throw new OdtWriteRefusal("styles", `the edit added ${after.localName(child)} to the styles`)

				this.newStyles.set(after.attribute(child, "w:styleId") ?? "", child)
			} else if (canonicalElement(before, was) !== canonicalElement(after, child)) {
				const type = after.attribute(child, "w:type")

				// A paragraph or character style is written where it is (its name kept); the rest are refused.
				if (after.localName(child) !== "style" || (type !== "paragraph" && type !== "character")) {
					throw new OdtWriteRefusal("styles", `the edit changed the style ${key}`)
				}

				this.changedStyles.set(after.attribute(child, "w:styleId") ?? "", { before: was, after: child })
			}
		}
	}

	// The paragraph styles that break the page before them, by themselves or by one they are based on, and did not.
	readonly restarted = new Set<string>()

	private checkRestyled(): void {
		const before = this.plan.translatedXml("word/styles.xml")
		const after = this.plan.editedXml("word/styles.xml")

		if (this.changedStyles.size === 0 || before === undefined || after === undefined) return

		const was = new StyleChains(before)
		const now = new StyleChains(after)

		for (let style = after.firstChildElement(after.documentElement()); style >= 0; style = after.nextSiblingElement(style)) {
			const id = after.attribute(style, "w:styleId") ?? ""

			if (after.attribute(style, "w:type") !== "paragraph" || !was.has(id)) continue

			const starts = now.paragraph(id).pPr.get("pageBreakBefore")
			const started = was.paragraph(id).pPr.get("pageBreakBefore")

			if (starts?.attributes.has("val") === false && started?.attributes.has("val") !== false) this.restarted.add(id)
		}
	}

	// Numbering: new w:num and w:abstractNum are written as lists; a changed w:abstractNum is written in place, any
	// other change is refused.
	private checkNumbering(): void {
		const before = this.plan.translatedXml("word/numbering.xml")
		const after = this.plan.editedXml("word/numbering.xml")

		if (after === undefined) throw new OdtWriteRefusal("numbering", "the edit removed the numbering")

		const known = new Map<string, number>()

		if (before !== undefined) {
			const root = before.documentElement()

			for (let child = before.firstChildElement(root); child >= 0; child = before.nextSiblingElement(child)) {
				known.set(numberingKey(before, child), child)
			}
		}

		const root = after.documentElement()

		for (let child = after.firstChildElement(root); child >= 0; child = after.nextSiblingElement(child)) {
			const key = numberingKey(after, child)
			const was = known.get(key)

			if (before === undefined || was === undefined || canonicalElement(before, was) === canonicalElement(after, child)) continue

			// A definition's levels are its list style's (kept by name, Part 3 §16.32); a w:num's overrides have no
			// form of their own there (a list restarts with text:continue-numbering or a start value of its own).
			if (after.localName(child) !== "abstractNum")
				throw new OdtWriteRefusal("numbering", `the edit changed the list definition ${key}`)

			this.changedLists.set(after.attribute(child, "w:abstractNumId") ?? "", { before: was, after: child })
		}
	}

	// Settings: the track switch, mirror margins and the even/odd headers switch are written (as text:tracked-changes
	// track-changes, style:page-usage and style:header-left / style:footer-left in styles.xml); a note position or
	// editing restriction ODF has no form for, and any other change, is refused.
	private checkSettings(): void {
		const before = this.plan.translatedXml("word/settings.xml")
		const after = this.plan.editedXml("word/settings.xml")

		if (before === undefined || after === undefined) throw new OdtWriteRefusal("settings", "the edit removed the settings")

		const was = settingsOf(before)
		const now = settingsOf(after)

		if (now.tracking !== was.tracking) this.tracking = now.tracking
		if (now.mirror !== was.mirror) this.mirror = now.mirror
		if (now.evenAndOdd !== was.evenAndOdd) this.evenAndOdd = now.evenAndOdd

		for (const kind of ["footnote", "endnote"] as const) {
			// Where LibreOffice puts notes (text:footnotes-position, Part 3 §19.851): footnotes at the page's foot or
			// the document's end, endnotes at the document's end; the translation writes no other.
			if (now.positions[kind] !== was.positions[kind])
				throw new OdtWriteRefusal("settings", `${kind}s placed at ${now.positions[kind]} have no form in an OpenDocument text`)
		}

		if (now.protection !== was.protection)
			throw new OdtWriteRefusal("settings", "an editing restriction has no form in an OpenDocument text")
		if (was.rest !== now.rest) throw new OdtWriteRefusal("settings", "the edit changed the document settings")
	}

	// Note numbering: the edit's, every section's alike (ODF numbers notes document-wide), written as
	// text:notes-configuration where it is not the translation's; sections numbering them apart are refused.
	private checkNotes(): void {
		const numbering = (document: XmlDocument, blocks: readonly number[], last: number, settings: XmlDocument | undefined) => {
			const base = settings === undefined ? DEFAULT_NOTES : settingsOf(settings).notes
			let read: { notes: NotesNumbering; key: string } | undefined
			const section = (sectPr: number): void => {
				const notes = sectionNotes(document, sectPr, base)
				const key = notesKey(notes)

				if (read === undefined) read = { notes, key }
				else if (key !== read.key)
					throw new OdtWriteRefusal("sections", "notes numbered apart by section have no form in an OpenDocument text")
			}

			for (const block of blocks) {
				if (document.localName(block) !== "p") continue

				for (let pPr = document.firstChildElement(block); pPr >= 0; pPr = document.nextSiblingElement(pPr)) {
					if (document.localName(pPr) !== "pPr") continue

					for (let child = document.firstChildElement(pPr); child >= 0; child = document.nextSiblingElement(child)) {
						if (document.localName(child) === "sectPr") section(child)
					}
				}
			}

			if (last >= 0) section(last)

			return read ?? { notes: base, key: notesKey(base) }
		}
		const now = numbering(this.eBody, this.eBlocks, this.eSection, this.plan.editedXml("word/settings.xml"))
		const was = numbering(this.tBody, this.tBlocks, this.tSection, this.plan.translatedXml("word/settings.xml"))

		if (now.key === was.key) return

		// Only the fields the edit changed: the rest of a configuration keeps what the translation could not show.
		const changed: { -readonly [K in keyof NotesNumbering]?: Partial<NoteNumbering> } = {}

		for (const kind of ["footnote", "endnote"] as const) {
			const edited = now.notes[kind]
			const translated = was.notes[kind]
			const fields = {
				...(edited.format === translated.format ? {} : { format: edited.format }),
				...(edited.start === translated.start ? {} : { start: edited.start }),
				...(edited.restart === translated.restart ? {} : { restart: edited.restart })
			}

			if (Object.keys(fields).length > 0) changed[kind] = fields
		}

		this.notes = changed
	}

	// A block's key for matching: its bytes, or a key of its own where a note or comment it holds changed.
	keys(document: XmlDocument, blocks: readonly number[], edited: boolean): string[] {
		return blocks.map((block, index) => {
			const bytes = document.raw(block)
			const cap = capBefore(document, block)

			if (edited && (this.touchesDirty(document, block) || (cap >= 0 && this.touchesDirty(document, cap)) || this.forced.has(block)))
				return `dirty${index}`

			return cap < 0 ? rawKey(bytes) : `${rawKey(document.raw(cap))}+${rawKey(bytes)}`
		})
	}

	// Whether a block holds a note or comment whose text the edit changed.
	touchesDirty(document: XmlDocument, block: number): boolean {
		if (this.dirtyNotes.size === 0 && this.dirtyComments.size === 0) return false

		const stack = [block]

		for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
			for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
				const local = document.localName(child)

				if (local === "footnoteReference" && this.dirtyNotes.has(`footnote:${document.attribute(child, "w:id") ?? ""}`)) return true
				if (local === "endnoteReference" && this.dirtyNotes.has(`endnote:${document.attribute(child, "w:id") ?? ""}`)) return true
				if (local === "commentRangeStart" && this.dirtyComments.has(document.attribute(child, "w:id") ?? "")) return true

				stack.push(child)
			}
		}

		return false
	}
}

function rawKey(bytes: Uint8Array): string {
	return `${fnv(bytes)}:${bytes.length}`
}

function styleKey(document: XmlDocument, node: number): string {
	const local = document.localName(node)

	return local === "style" ? `style:${document.attribute(node, "w:type") ?? ""}:${document.attribute(node, "w:styleId") ?? ""}` : local
}

function numberingKey(document: XmlDocument, node: number): string {
	const local = document.localName(node)

	return local === "num"
		? `num:${document.attribute(node, "w:numId") ?? ""}`
		: local === "abstractNum"
			? `abstract:${document.attribute(node, "w:abstractNumId") ?? ""}`
			: `${local}:${canonicalElement(document, node)}`
}
