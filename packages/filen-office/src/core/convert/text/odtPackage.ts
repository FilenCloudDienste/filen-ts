import { PARAGRAPH_MARK_PROPERTIES, PARAGRAPH_PROPERTIES, RUN_PROPERTIES } from "../../docx/write/order.generated"
import { decodeUtf8, encodeUtf8, escapeAttribute, escapeText, NodeKind, parseXml, type XmlDocument } from "../../xml/index"
import type { LossyCounts } from "./report"
import { relsName, STORY } from "./shared"

// The ODT translation as a standalone .docx. The translation is the viewer's and the ODT writer's (which reads it back
// against the source), so it keeps what serves them; written out as a file it is made to stand on its own:
// - the translator's origin markers (w:rsidR = a content.xml offset on runs) are left out: internal offsets are no
//   revision session ids;
// - its flow-with-text compatibility setting (ODF 1.3 Part 3 §20.267, for this engine's layout) is left out:
//   w:compatSetting's w:name is an enumeration (§17.15.3.4) without it; documents with anchored drawings report it;
// - so are its object-line-height setting (lines of only as-char objects as tall as they are), which documents with
//   inline drawings report, and its paragraph-padding setting (borders inside the indents and joined, padding beside
//   no line as a border that draws nothing), which documents with start or end borders or such padding report, and
//   with a line kept apart from the next paragraph's (w:frame, style:join-border false: Word and LibreOffice join
//   paragraphs whose borders agree, and w:frame is Word's frame effect on a line);
// - so is its line-gap setting (lines measured as LibreOffice measures them), unreported: no content goes, and a
//   .docx's lines are laid out by its reader's own rules;
// - so is its hyphenation-chars setting (ODF's minimum characters before and after a break and word length),
//   unreported: w:autoHyphenation stays, and a .docx's breaks are its reader's patterns and rules;
// - border spacing in whole points (the translation keeps padding to the twip; ST_PointMeasure holds whole points);
// - property children in schema order (CT_RPr, CT_PPr, CT_ParaRPr: Part 4 wml.xsd);
// - font family lists (ODF svg:font-family) as their first family: ST_String of w:rFonts is at most 31 characters;
// - revision ids unique (one id per annotation; the translator gives one change region's id to each of its
//   spans);
// - a hyperlink inside a tracked change written as a tracked change inside the hyperlink (CT_RunTrackChange holds
//   run content, not w:hyperlink: Part 4 wml.xsd EG_ContentRunContent);
// - a simple field inside a tracked change written as a complex one in its place (the same rule for w:fldSimple), one
//   holding only runs of one insertion (the translator puts it inside the field, which it leaves unchanged) as a
//   complex one whole inside a single w:ins, and the text a deletion holds as w:delText;
// - bookmark names of at most 40 characters (ST_String maxLength 40 of w:bookmarkStart w:name), their
//   REF/PAGEREF fields and anchors renamed with them;
// - the translator's field codes that name ODF elements, variables or entries the package does not have (they
//   would not update) written as their results; bookmark names as field instructions can name them;
// - comment marks inside a comment's own text moved out (a comment holds no comment of its own);
// - each header, footer, notes and comments part with the relationships it names (the translator records them all on
//   the main document part);
// - StarView metafile pictures (an ODF object's replacement image, or a picture the source holds as one) left empty
//   (the frame kept) and their parts left out, each reported: Word shows no SVM image; a picture bullet of one is left
//   out with its levels' w:lvlPicBulletId, so they show their "•" w:lvlText.

const NUMBERING = "word/numbering.xml"
const PROPERTY_PARTS = new Set(["word/styles.xml", NUMBERING])
const SETTINGS = "word/settings.xml"
const DOCUMENT_RELS = "word/_rels/document.xml.rels"
const REVISIONS = new Set(["ins", "del", "moveFrom", "moveTo"])
const BORDER_SIDES = new Set(["top", "left", "bottom", "right", "start", "end", "between", "bar"])
const COMMENT_MARKS = new Set(["commentRangeStart", "commentRangeEnd", "commentReference"])
const FONT_ATTRIBUTES = ["w:ascii", "w:hAnsi", "w:eastAsia", "w:cs"]
const MAX_FONT = 31
const MAX_BOOKMARK = 40

function rank(order: readonly string[]): Map<string, number> {
	return new Map(order.map((name, k) => [name, k]))
}

const RUN_RANK = rank(RUN_PROPERTIES)
const MARK_RANK = rank(PARAGRAPH_MARK_PROPERTIES)
const PARAGRAPH_RANK = rank(PARAGRAPH_PROPERTIES)

// The first family of an ODF font family list ("'Liberation Serif', 'Times New Roman'").
function firstFamily(value: string): string {
	const first = (value.split(",")[0] ?? "").trim().replace(/^(['"])(.*)\1$/u, "$2")

	return first.slice(0, MAX_FONT)
}

interface Walk {
	readonly document: XmlDocument
	readonly part: string
	// Relationship ids the part names.
	readonly named: Set<string>
	// Relationship ids, among those the part reads, of StarView metafile pictures.
	readonly svm: ReadonlySet<string>
	// w:numPicBulletId values of the picture bullets left out (CT_Numbering puts them ahead of the levels naming them).
	readonly svmBullets: Set<string>
	readonly state: PackageState
}

interface PackageState {
	nextRevision: number
	readonly bookmarks: Bookmarks
	fieldsAsText: number
	commentMarksMoved: number
	// Paragraph border lines whose w:frame (style:join-border false) was left out.
	apartLines: number
	// Comments (by id) whose reference the comments part held.
	readonly referenced: Set<string>
	// Pictures whose StarView metafile was left out.
	svmPictures: number
}

// `changes` maps an attribute to its new value, or to undefined to leave it out.
function attributesMarkup(document: XmlDocument, node: number, changes: ReadonlyMap<string, string | undefined>): string {
	let out = `<${document.name(node)}`

	for (const attribute of document.attributes(node)) {
		const value = changes.has(attribute.name) ? changes.get(attribute.name) : attribute.value

		if (value !== undefined) out += ` ${attribute.name}="${escapeAttribute(value)}"`
	}

	return document.isSelfClosing(node) ? `${out}/>` : `${out}>`
}

function renamed(instruction: string, bookmarks: Bookmarks): string {
	// A name quoted (one with spaces, quotes or backslashes, §17.16.1) or bare.
	return instruction.replace(
		/(\b(?:REF|PAGEREF|NOTEREF)\s+)"((?:[^"\\]|\\.)*)"|(\b(?:REF|PAGEREF|NOTEREF)\s+|\\l\s+"?)([^\s"\\]+)/gu,
		(match, quotedHead: string | undefined, quoted: string | undefined, head: string | undefined, name: string | undefined) => {
			const to = bookmarks.renamed.get(quoted === undefined ? (name ?? "") : quoted.replace(/\\(.)/gu, "$1"))

			return to === undefined ? match : `${quotedHead ?? head ?? ""}${to}`
		}
	)
}

// The translator's field codes that are not fields a .docx can update: DOCPROPERTY naming the ODF element a field was
// read from (metadata, dates, chapters, form fields), DOCVARIABLE naming an ODF variable (the package has no
// w:docVars), CITATION naming a bibliography entry (it has no sources part), and references to a bookmark the
// document does not have. Written as their shown result (a field's result is its content).
// "reported": the translation already counts it (fieldAsText, for variables); "new": counted here; undefined: a field.
function staticField(instruction: string, bookmarks: Bookmarks): "reported" | "new" | undefined {
	const words = instruction.trim().split(/\s+/u)
	const code = (words[0] ?? "").toUpperCase()

	if (code === "DOCVARIABLE") return "reported"
	if (code === "DOCPROPERTY" || code === "CITATION") return "new"
	if ((code === "REF" || code === "NOTEREF" || code === "PAGEREF") && !bookmarks.names.has((words[1] ?? "").toLowerCase())) return "new"

	return undefined
}

// The tracked change around an element, in its own paragraph.
type Change = "deleted" | "other" | undefined

function changeInside(document: XmlDocument, node: number, around: Change): Change {
	if (document.prefix(node) !== "w") return around

	const local = document.localName(node)

	if (local === "p") return undefined
	if (local === "del") return "deleted"

	return REVISIONS.has(local) ? (around ?? "other") : around
}

interface Piece {
	readonly node: number
	// Its new markup; undefined: its own bytes.
	readonly markup: string | undefined
}

function pieceMarkup(document: XmlDocument, piece: Piece): string {
	return piece.markup ?? decodeUtf8(document.raw(piece.node))
}

// An element's children, rewritten where they need it, added to `out`: a simple field written otherwise as its pieces.
// Whether any changed. `change`: the tracked change around the children.
function rewriteChildren(walk: Walk, node: number, change: Change, out: Piece[]): boolean {
	const { document, state } = walk
	const inWord = document.prefix(node) === "w"
	let changed = false

	for (let child = document.firstChild(node); child >= 0; child = document.nextSibling(child)) {
		if (document.kind(child) !== NodeKind.Element) {
			out.push({ node: child, markup: undefined })

			continue
		}

		const local = document.prefix(child) === "w" ? document.localName(child) : ""

		if (walk.part === "word/comments.xml" && inWord && COMMENT_MARKS.has(local)) {
			if (local === "commentReference") state.referenced.add(document.attribute(child, "w:id") ?? "")

			state.commentMarksMoved++
			out.push({ node: child, markup: "" })
			changed = true

			continue
		}

		if (local === "fldSimple") {
			const instruction = renamed(document.attribute(child, "w:instr") ?? "", state.bookmarks)
			const kind = staticField(instruction, state.bookmarks)
			const insertion = kind === undefined && change === undefined ? insertionOf(document, child) : undefined

			if (kind !== undefined || change !== undefined || insertion !== undefined) {
				if (kind === "new") state.fieldsAsText++

				if (kind !== undefined) rewriteChildren(walk, child, change, out)
				else complexField(walk, child, instruction, change, insertion, out)

				changed = true

				continue
			}
		}

		const markup = rewrite(walk, child, change)

		if (markup !== undefined) changed = true

		out.push({ node: child, markup })
	}

	return changed
}

// A simple field inside a tracked change as a complex one (§17.16.18), or one holding only runs of `insertion` as one
// whole inside it: the editor and the ODT converter read a field only where its begin and end have the same parent.
// Its characters and code have the properties of its result's first run, which a complex field's are read from.
function complexField(walk: Walk, node: number, instruction: string, change: Change, insertion: number | undefined, out: Piece[]): void {
	const { document, state } = walk
	const first = firstRun(document, node)
	const properties = first < 0 ? -1 : document.firstChildElement(first)
	const rPr =
		properties >= 0 && document.name(properties) === "w:rPr"
			? pieceMarkup(document, { node: properties, markup: rewrite(walk, properties, change) })
			: ""
	const run = (content: string): string => `<w:r>${rPr}${content}</w:r>`
	const locked = document.attribute(node, "w:fldLock")
	const code = change === "deleted" ? "w:delInstrText" : "w:instrText"
	const begin =
		run(`<w:fldChar w:fldCharType="begin"${locked === undefined ? "" : ` w:fldLock="${escapeAttribute(locked)}"`}/>`) +
		run(`<${code} xml:space="preserve">${escapeText(instruction)}</${code}>`) +
		run('<w:fldChar w:fldCharType="separate"/>')
	const end = run('<w:fldChar w:fldCharType="end"/>')

	if (insertion === undefined) {
		out.push({ node, markup: begin })
		rewriteChildren(walk, node, change, out)
		out.push({ node, markup: end })

		return
	}

	const open = attributesMarkup(document, insertion, new Map([["w:id", String(state.nextRevision++)]]))
	const result: Piece[] = []

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
		rewriteChildren(walk, child, "other", result)

	out.push({ node, markup: `${open}${begin}${result.map(piece => pieceMarkup(document, piece)).join("")}${end}</w:ins>` })
}

// A field's first run, at any depth, or -1.
function firstRun(document: XmlDocument, node: number): number {
	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
		const run = document.name(child) === "w:r" ? child : firstRun(document, child)

		if (run >= 0) return run
	}

	return -1
}

// The first insertion in a field that holds nothing but runs inserted by one author at one time.
function insertionOf(document: XmlDocument, node: number): number | undefined {
	const first = document.firstChildElement(node)

	for (let child = first; child >= 0; child = document.nextSiblingElement(child)) {
		if (
			document.name(child) !== "w:ins" ||
			document.attribute(child, "w:author") !== document.attribute(first, "w:author") ||
			document.attribute(child, "w:date") !== document.attribute(first, "w:date") ||
			document.firstChildElement(child) < 0
		)
			return undefined

		for (let run = document.firstChildElement(child); run >= 0; run = document.nextSiblingElement(run))
			if (document.name(run) !== "w:r") return undefined
	}

	return first < 0 ? undefined : first
}

// The element's markup with every fix applied, or undefined when it needs none. `around`: the tracked change around it.
function rewrite(walk: Walk, node: number, around: Change): string | undefined {
	const { document, state } = walk
	const local = document.localName(node)
	const prefix = document.prefix(node)
	const changes = new Map<string, string | undefined>()

	if (walk.part === NUMBERING && prefix === "w") {
		if (local === "numPicBullet" && namesSvm(walk, node)) {
			walk.svmBullets.add(document.attribute(node, "w:numPicBulletId") ?? "")
			state.svmPictures++

			return ""
		}

		if (local === "lvlPicBulletId" && walk.svmBullets.has(document.attribute(node, "w:val") ?? "")) return ""
	}

	for (const attribute of document.attributes(node)) {
		if (!attribute.name.startsWith("r:")) continue

		// CT_Blip's r:embed is optional: the picture keeps its frame and draws nothing.
		if (attribute.name === "r:embed" && prefix === "a" && local === "blip" && walk.svm.has(attribute.value)) {
			changes.set("r:embed", undefined)
			state.svmPictures++
		} else walk.named.add(attribute.value)
	}

	// An embedded object's picture is locked for the ODT editor alone (frames.ts): here it is a picture as any other.
	if (prefix === "a" && local === "picLocks")
		for (const name of ["noRot", "noCrop"]) if (document.attribute(node, name) !== undefined) changes.set(name, undefined)

	if (prefix === "w") {
		if (REVISIONS.has(local) && document.attribute(node, "w:id") !== undefined) changes.set("w:id", String(state.nextRevision++))

		if (BORDER_SIDES.has(local)) {
			for (const [name, least] of [
				["w:space", 0],
				["w:sz", 2]
			] as const) {
				const value = document.attribute(node, name)

				if (value !== undefined && /^\d+\.\d+$/u.test(value)) changes.set(name, String(Math.max(least, Math.round(Number(value)))))
			}

			const line = document.attribute(node, "w:val")
			const parent = document.parent(node)

			if (
				document.attribute(node, "w:frame") === "1" &&
				line !== "none" &&
				line !== "nil" &&
				parent >= 0 &&
				document.localName(parent) === "pBdr"
			) {
				changes.set("w:frame", undefined)
				state.apartLines++
			}
		}

		if (local === "rFonts") {
			for (const name of FONT_ATTRIBUTES) {
				const value = document.attribute(node, name)

				if (value !== undefined && (value.length > MAX_FONT || value.includes(","))) changes.set(name, firstFamily(value))
			}
		}

		if (local === "bookmarkStart") {
			const to = state.bookmarks.renamed.get(document.attribute(node, "w:name") ?? "")

			if (to !== undefined) changes.set("w:name", to)
		}

		if (local === "hyperlink") {
			const to = state.bookmarks.renamed.get(document.attribute(node, "w:anchor") ?? "")

			if (to !== undefined) changes.set("w:anchor", to)
		}

		if (local === "fldSimple") {
			const instruction = document.attribute(node, "w:instr") ?? ""
			const to = renamed(instruction, state.bookmarks)

			if (to !== instruction) changes.set("w:instr", to)
		}
	}

	// Children, rewritten where they need it.
	const children: Piece[] = []
	const changed = rewriteChildren(walk, node, changeInside(document, node, around), children) || changes.size > 0

	if (prefix === "w" && local === "t" && around === "deleted") {
		const open = attributesMarkup(document, node, changes).replace("<w:t", "<w:delText")

		return document.isSelfClosing(node) ? open : `${open}${escapeText(document.textContent(node))}</w:delText>`
	}

	if (prefix === "w" && (local === "instrText" || local === "delInstrText")) {
		const text = document.textContent(node)
		const to = renamed(text, state.bookmarks)

		if (to !== text) return `${attributesMarkup(document, node, changes)}${escapeText(to)}</${document.name(node)}>`
	}

	// Property children in schema order.
	const order =
		prefix !== "w"
			? undefined
			: local === "rPr"
				? document.localName(document.parent(node)) === "pPr"
					? MARK_RANK
					: RUN_RANK
				: local === "pPr"
					? PARAGRAPH_RANK
					: undefined

	if (order !== undefined) {
		const last = order.size - 1
		const keyOf = (child: number): number =>
			document.kind(child) !== NodeKind.Element
				? -1
				: document.prefix(child) === "w"
					? (order.get(document.localName(child)) ?? last - 0.5)
					: last - 0.5
		const elements = children.filter(child => document.kind(child.node) === NodeKind.Element)
		// A property given twice reads as its last (as this engine's reader takes it): the earlier ones go.
		const lastOf = new Map<string, number>()

		elements.forEach((child, index) => {
			if (document.prefix(child.node) === "w") lastOf.set(document.localName(child.node), index)
		})

		const kept = elements.filter(
			(child, index) => document.prefix(child.node) !== "w" || lastOf.get(document.localName(child.node)) === index
		)
		let sorted = kept.length === elements.length

		for (let k = 1; k < kept.length && sorted; k++) {
			if (keyOf((kept[k - 1] as { node: number }).node) > keyOf((kept[k] as { node: number }).node)) sorted = false
		}

		if (!sorted) {
			const inner = kept
				.map((child, index) => ({ child, index, key: keyOf(child.node) }))
				.sort((a, b) => a.key - b.key || a.index - b.index)
				.map(({ child }) => pieceMarkup(document, child))
				.join("")

			return `${attributesMarkup(document, node, changes).replace(/\/>$/u, ">")}${inner}</${document.name(node)}>`
		}
	}

	// A hyperlink inside a tracked change: the change goes inside the hyperlink.
	if (prefix === "w" && REVISIONS.has(local) && children.some(child => isHyperlink(document, child.node))) {
		// Each piece of the change is an annotation of its own: one id each.
		let pieces = 0
		const open = (): string =>
			attributesMarkup(document, node, pieces++ === 0 ? changes : new Map([...changes, ["w:id", String(state.nextRevision++)]]))
		const close = `</${document.name(node)}>`
		let out = ""
		let run = ""
		const flush = (): void => {
			if (run !== "") out += `${open()}${run}${close}`
			run = ""
		}

		for (const child of children) {
			const markup = pieceMarkup(document, child)

			if (!isHyperlink(document, child.node)) {
				run += markup

				continue
			}

			flush()

			const link = child.node
			const linkOpen = markup.slice(0, startTagEnd(markup) + 1)
			const inner = markup.slice(linkOpen.length, markup.length - `</${document.name(link)}>`.length)

			out += linkOpen.endsWith("/>") ? linkOpen : `${linkOpen}${open()}${inner}${close}</${document.name(link)}>`
		}

		flush()

		return out
	}

	if (!changed) return undefined

	let out = attributesMarkup(document, node, changes)

	if (document.isSelfClosing(node)) return out

	for (const child of children) out += pieceMarkup(document, child)

	return `${out}</${document.name(node)}>`
}

// Whether a picture bullet's v:imagedata is a StarView metafile.
function namesSvm(walk: Walk, node: number): boolean {
	const { document } = walk

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
		if (document.prefix(child) === "v" && document.localName(child) === "imagedata") {
			if (walk.svm.has(document.attribute(child, "r:id") ?? "")) return true
		} else if (namesSvm(walk, child)) return true
	}

	return false
}

// Where an element's start tag ends: its first ">" outside an attribute value ("…" or '…', which may hold ">").
function startTagEnd(markup: string): number {
	let quote = ""

	for (let at = 0; at < markup.length; at++) {
		const char = markup[at]

		if (quote !== "") {
			if (char === quote) quote = ""
		} else if (char === '"' || char === "'") quote = char
		else if (char === ">") return at
	}

	return -1
}

function isHyperlink(document: XmlDocument, node: number): boolean {
	return document.kind(node) === NodeKind.Element && document.prefix(node) === "w" && document.localName(node) === "hyperlink"
}

function rewritePart(walk: Walk): Uint8Array | undefined {
	const root = walk.document.documentElement()
	const markup = root < 0 ? undefined : rewrite(walk, root, undefined)

	if (markup === undefined) return undefined

	const bytes = walk.document.bytes

	return joinBytes([bytes.subarray(0, walk.document.start(root)), encodeUtf8(markup), bytes.subarray(walk.document.end(root))])
}

function joinBytes(pieces: readonly Uint8Array[]): Uint8Array {
	let length = 0

	for (const piece of pieces) length += piece.length

	const out = new Uint8Array(length)
	let at = 0

	for (const piece of pieces) {
		out.set(piece, at)
		at += piece.length
	}

	return out
}

interface Bookmarks {
	// Names a bookmark is written under, by its name (the translator's fields name it so, quoted where needed).
	readonly renamed: ReadonlyMap<string, string>
	// Every bookmark's written name, lower case (Word matches names case-insensitively).
	readonly names: ReadonlySet<string>
}

// Bookmark names as a .docx holds them: at most 40 characters, spaces, quotes and backslashes as "_" (Word takes no
// such name), unique case-insensitively.
function bookmarkNames(documents: Iterable<XmlDocument>): Bookmarks {
	const all: string[] = []

	for (const document of documents) {
		const id = document.nameIdOf("w:bookmarkStart")

		if (id < 0) continue

		for (let node = 0; node < document.count; node++)
			if (document.nameId(node) === id) all.push(document.attribute(node, "w:name") ?? "")
	}

	const kept = (name: string): boolean => name.length <= MAX_BOOKMARK && !/[\s"\\]/u.test(name)
	const names = new Set(all.filter(kept).map(name => name.toLowerCase()))
	const renamed = new Map<string, string>()

	for (const name of all) {
		if (kept(name) || renamed.has(name)) continue

		const plain = name.replace(/[\s"\\]/gu, "_")
		let to = plain.slice(0, MAX_BOOKMARK)

		for (let n = 1; names.has(to.toLowerCase()); n++) {
			const suffix = `_${String(n)}`

			to = `${plain.slice(0, MAX_BOOKMARK - suffix.length)}${suffix}`
		}

		names.add(to.toLowerCase())
		renamed.set(name, to)
	}

	return { renamed, names }
}

interface Relationship {
	readonly id: string
	readonly markup: string
	// The part an internal relationship targets, resolved against its source's folder.
	readonly part: string | undefined
}

const SVM_PART = /\.svm$/iu

// `base`: the source part's folder ("word/").
function relationshipsOf(bytes: Uint8Array | undefined, base = "word/"): Relationship[] {
	if (bytes === undefined) return []

	const document = parseXml(bytes)
	const root = document.documentElement()
	const out: Relationship[] = []

	for (let node = document.firstChildElement(root); node >= 0; node = document.nextSiblingElement(node)) {
		const target = document.attribute(node, "Target")
		const part = target === undefined || document.attribute(node, "TargetMode") === "External" ? undefined : resolvePart(base, target)

		out.push({ id: document.attribute(node, "Id") ?? "", markup: decodeUtf8(document.raw(node)), part })
	}

	return out
}

function resolvePart(base: string, target: string): string {
	const segments = target.startsWith("/") ? [] : base.split("/").filter(segment => segment !== "")

	for (const segment of target.split("/")) {
		if (segment === "" || segment === ".") continue

		if (segment === "..") segments.pop()
		else segments.push(segment)
	}

	return segments.join("/")
}

function svmIds(relationships: readonly Relationship[]): Set<string> {
	return new Set(relationships.filter(relationship => relationship.part !== undefined && SVM_PART.test(relationship.part)).map(r => r.id))
}

// The StarView metafile relationships no part names any longer left out, and the metafile parts no relationship targets.
function dropSvm(
	parts: Map<string, Uint8Array>,
	named: ReadonlyMap<string, ReadonlySet<string>>,
	relsOf: (name: string) => string,
	relationshipsByRels: Map<string, Relationship[]>,
	svmByRels: ReadonlyMap<string, ReadonlySet<string>>
): void {
	const dropped = new Set<string>()

	for (const [rels, svm] of svmByRels) {
		const relationships = relationshipsByRels.get(rels)

		if (svm.size === 0 || relationships === undefined) continue

		const still = new Set<string>()

		for (const [name, ids] of named) if (relsOf(name) === rels) for (const id of ids) if (svm.has(id)) still.add(id)

		const kept = relationships.filter(relationship => {
			if (!svm.has(relationship.id) || still.has(relationship.id)) return true
			if (relationship.part !== undefined) dropped.add(relationship.part)

			return false
		})

		if (kept.length === relationships.length) continue

		relationshipsByRels.set(rels, kept)
		parts.set(rels, relationshipsMarkup(kept))
	}

	if (dropped.size === 0) return

	for (const [name, bytes] of parts) {
		if (!name.endsWith(".rels")) continue

		const base = name.slice(0, name.indexOf("_rels/"))

		for (const relationship of relationshipsByRels.get(name) ?? relationshipsOf(bytes, base))
			if (relationship.part !== undefined) dropped.delete(relationship.part)
	}

	for (const part of dropped) parts.delete(part)
}

function relationshipsMarkup(relationships: readonly Relationship[]): Uint8Array {
	return encodeUtf8(
		`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationships.map(relationship => relationship.markup).join("")}</Relationships>`
	)
}

const FLOW_WITH_TEXT = /<w:compatSetting w:name="flow-with-text" w:uri="[^"]*" w:val="false"\/>/u
const ANCHOR = encodeUtf8("<wp:anchor")
const OBJECT_LINES = /<w:compatSetting w:name="object-line-height" w:uri="[^"]*" w:val="objects"\/>/u
const INLINE = encodeUtf8("<wp:inline")
// Lines measured as LibreOffice measures them; every translation carries it and a .docx's lines are its reader's.
const LINE_GAP = /<w:compatSetting w:name="line-gap" w:uri="[^"]*" w:val="[a-z]+"\/>/u
// ODF's hyphenation character counts; WordprocessingML has no setting for them.
const HYPHENATION = /<w:compatSetting w:name="hyphenation-chars" w:uri="[^"]*" w:val="[\d ]+"\/>/u
const PADDING = /<w:compatSetting w:name="paragraph-padding" w:uri="[^"]*" w:val="borders"\/>/u
const PARAGRAPH_BORDERS = encodeUtf8("<w:pBdr>")

function includes(bytes: Uint8Array, needle: Uint8Array): boolean {
	for (let at = bytes.indexOf(needle[0] ?? 0); at >= 0; at = bytes.indexOf(needle[0] ?? 0, at + 1)) {
		let k = 1

		while (k < needle.length && bytes[at + k] === needle[k]) k++

		if (k === needle.length) return true
	}

	return false
}

// Whether a part holds paragraph borders laid out as LibreOffice does under the translation's paragraph-padding
// setting where Word lays them out otherwise: one at the start or end (inside the indents, not outside), or one that
// draws nothing with spacing (padding beside no line).
function padded(bytes: Uint8Array): boolean {
	if (!includes(bytes, PARAGRAPH_BORDERS)) return false

	for (const match of decodeUtf8(bytes).matchAll(/<w:pBdr>(.*?)<\/w:pBdr>/gsu)) {
		const borders = match[1] ?? ""

		if (/<w:(?:left|right) w:val="(?!nil")/u.test(borders) || /w:val="none" w:sz="0" w:space="[1-9]/u.test(borders)) return true
	}

	return false
}

// The translation's parts (pictures read) made a standalone package; `withoutOrigins` already applied to stories.
export function standaloneParts(parts: Map<string, Uint8Array>, lossy: LossyCounts): void {
	const documents = new Map<string, XmlDocument>()

	for (const [name, bytes] of parts) if (STORY.test(name) || PROPERTY_PARTS.has(name)) documents.set(name, parseXml(bytes))

	const state: PackageState = {
		nextRevision: 1,
		bookmarks: bookmarkNames(documents.values()),
		fieldsAsText: 0,
		commentMarksMoved: 0,
		apartLines: 0,
		referenced: new Set(),
		svmPictures: 0
	}
	const named = new Map<string, Set<string>>()
	// Each part's relationships, read once: its own .rels part, else the main part's (the translator records them all
	// there).
	const relationshipsByRels = new Map<string, Relationship[]>()
	const relsOf = (name: string): string => (parts.has(relsName(name)) ? relsName(name) : DOCUMENT_RELS)
	const relationshipsIn = (rels: string): Relationship[] => {
		let read = relationshipsByRels.get(rels)

		if (read === undefined) {
			read = relationshipsOf(parts.get(rels), rels.slice(0, rels.indexOf("_rels/")))
			relationshipsByRels.set(rels, read)
		}

		return read
	}
	const svmByRels = new Map<string, Set<string>>()

	for (const [name, document] of documents) {
		const rels = relsOf(name)
		let svm = svmByRels.get(rels)

		if (svm === undefined) {
			svm = svmIds(relationshipsIn(rels))
			svmByRels.set(rels, svm)
		}

		const walk: Walk = { document, part: name, named: new Set(), svm, svmBullets: new Set(), state }
		const written = rewritePart(walk)

		if (written !== undefined) parts.set(name, written)

		named.set(name, walk.named)
	}

	if (state.svmPictures > 0) dropSvm(parts, named, relsOf, relationshipsByRels, svmByRels)

	lossy.add("unsupportedImage", state.svmPictures)
	lossy.add("commentRange", state.commentMarksMoved)
	lossy.add("fieldAsText", state.fieldsAsText)

	// A comment whose reference sat in another comment: referenced where its range starts, its range collapsed there.
	if (state.referenced.size > 0) {
		const main = parts.get("word/document.xml")

		if (main !== undefined) {
			let text = decodeUtf8(main)

			for (const id of state.referenced) {
				if (text.includes(`<w:commentReference w:id="${id}"/>`)) continue

				const start = `<w:commentRangeStart w:id="${id}"/>`

				text = text.includes(start)
					? text.replace(start, `${start}<w:commentRangeEnd w:id="${id}"/><w:r><w:commentReference w:id="${id}"/></w:r>`)
					: text
			}

			parts.set("word/document.xml", encodeUtf8(text))
		}
	}

	// Relationships each story part names, from the main part's.
	const relationships = relationshipsIn(DOCUMENT_RELS)

	for (const [name, ids] of named) {
		if (name === "word/document.xml" || !STORY.test(name) || ids.size === 0 || parts.has(relsName(name))) continue

		const own = relationships.filter(relationship => ids.has(relationship.id))

		if (own.length > 0) parts.set(relsName(name), relationshipsMarkup(own))
	}

	const settings = parts.get(SETTINGS)

	if (settings !== undefined) {
		const read = decodeUtf8(settings)
		let text = read

		if (FLOW_WITH_TEXT.test(text)) {
			text = text.replace(FLOW_WITH_TEXT, "")

			if ([...parts].some(([name, bytes]) => STORY.test(name) && includes(bytes, ANCHOR))) lossy.add("floatsOnAnchorPage")
		}

		if (OBJECT_LINES.test(text)) {
			text = text.replace(OBJECT_LINES, "")

			if ([...parts].some(([name, bytes]) => STORY.test(name) && includes(bytes, INLINE))) lossy.add("objectLineHeight")
		}

		text = text.replace(LINE_GAP, "").replace(HYPHENATION, "")

		if (PADDING.test(text)) {
			text = text.replace(PADDING, "")

			if (
				state.apartLines > 0 ||
				[...parts].some(([name, bytes]) => (STORY.test(name) || name === "word/styles.xml") && padded(bytes))
			)
				lossy.add("paragraphPadding")
		}

		if (text !== read) parts.set(SETTINGS, encodeUtf8(text))
	}
}
