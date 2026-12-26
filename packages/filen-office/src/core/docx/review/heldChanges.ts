import { concatBytes, indexOfBytes } from "../../xml/bytes"
import { esc } from "../../odt/wml"
import { decodeUtf8, encodeUtf8, parseXml, type XmlDocument } from "../../xml/index"
import { equalBytes } from "../write/bytes"

// The tracked changes of a part the docx writer wrote, as a save to another format holds them. The editor records what
// Word does; what the format has no form for is left out of the save there, the edit itself staying:
//   - both: a move is a deletion where the text was and an insertion where it went (ODF 1.3 Part 3 §5.5.2 has no other
//     change; RTF would name the move's two ends), another's insertion since deleted the deletion alone, as both are read,
//     and a deleted or inserted row its cells' text (no change of a table, §5.5; RTF 1.9.1 "Table Row Revision Tracking"
//     has an author and a date alone; the RTF writer refuses a row put in without text);
//   - ODF: no property a change replaced (§5.5.6 is of text, which a comment's reference is none of), no table of contents
//     deleted (its entries' text is), no paragraph mark deleted where the deletion's record cannot hold the paragraph after
//     it, and none inserted. An insertion over a paragraph mark has a form there, but both paragraphs open locked with it
//     (OdtPlan.changeOpaque): the text beside the mark is recorded, the mark is not.
//     A field in a change is a w:fldSimple there, as the translation has it, not the complex one Word's changes hold.

export type HeldFormat = "odt" | "rtf"

const STORIES = /^word\/(?:document|header\d*|footer\d*|footnotes|endnotes|comments)\.xml$/u
const PROPERTIES: ReadonlySet<string> = new Set([
	"w:pPrChange",
	"w:tblPrChange",
	"w:tblPrExChange",
	"w:tblGridChange",
	"w:trPrChange",
	"w:tcPrChange"
])
const MOVE_RANGES: ReadonlySet<string> = new Set(["w:moveFromRangeStart", "w:moveFromRangeEnd", "w:moveToRangeStart", "w:moveToRangeEnd"])
const DELETIONS: ReadonlySet<string> = new Set(["w:del", "w:moveFrom"])
const INSERTIONS: ReadonlySet<string> = new Set(["w:ins", "w:moveTo"])
const DELETED_TEXT: ReadonlyMap<string, string> = new Map([
	["w:t", "w:delText"],
	["w:instrText", "w:delInstrText"]
])
const FIELD_MARKS: ReadonlySet<string> = new Set(["w:rPr", "w:fldChar", "w:instrText", "w:delInstrText"])
// What a part's changes are written with. One that has nothing the format lacks a form for is not read.
const Sign = { Insertion: 1, Deletion: 2, Move: 4, Row: 8, Field: 16, Property: 32 } as const
const LESS_THAN = 0x3c
// The tags that say so: a part is looked through once for all of them.
const SIGNS = (
	[
		["<w:ins ", Sign.Insertion],
		["<w:del ", Sign.Deletion],
		["<w:move", Sign.Move],
		["</w:trPr>", Sign.Row],
		["<w:fldChar ", Sign.Field],
		["<w:rPr><w:ins ", Sign.Property],
		["<w:rPr><w:del ", Sign.Property],
		["<w:rPrChange ", Sign.Property],
		...[...PROPERTIES].map(name => [`<${name} `, Sign.Property] as const)
	] as const
).map(([tag, sign]) => ({ tag: encodeUtf8(tag), sign }))
// By their fourth byte, the first that tells tags apart.
const SIGNS_BY_BYTE = new Map(SIGNS.map(({ tag }) => [tag[3], SIGNS.filter(other => other.tag[3] === tag[3])]))
// What the changes of a part the ODF translator wrote are written with.
const OWN_SIGNS = ["<w:ins ", "<w:del ", "<w:rPrChange "].map(encodeUtf8)
// Fields the ODT writer takes as complex ones.
const COMPLEX = /^\s*(?:TOC|PAGEREF)\b/u

interface Splice {
	readonly from: number
	readonly to: number
	readonly text: string
}

// The edit's parts with their tracked changes as `format` holds them; the edit itself where that changes none.
// `translated`: a part as the file was read, whose own changes stay. `apart`: tells the paragraphs of an edited part whose
// marks no deletion can take there, asked where the edit deleted one.
export function heldParts(
	parts: ReadonlyMap<string, Uint8Array>,
	translated: (name: string) => Uint8Array | undefined,
	format: HeldFormat,
	apart?: (name: string, edited: XmlDocument) => ((paragraph: number) => boolean) | undefined
): ReadonlyMap<string, Uint8Array> {
	let out: Map<string, Uint8Array> | undefined

	for (const [name, bytes] of parts) {
		if (!STORIES.test(name) || !signed(bytes, format)) continue

		const held = heldChanges(bytes, translated(name), format, document => apart?.(name, document))

		if (held !== bytes) (out ??= new Map(parts)).set(name, held)
	}

	return out ?? parts
}

function signed(part: Uint8Array, format: HeldFormat): boolean {
	let signs = 0
	const has = (sign: number): boolean => (signs & sign) !== 0

	for (let at = part.indexOf(LESS_THAN); at >= 0; at = part.indexOf(LESS_THAN, at + 1)) {
		const tags = SIGNS_BY_BYTE.get(part[at + 3])

		if (tags === undefined) continue

		for (const { tag, sign } of tags) {
			if (has(sign) || !startsAt(part, tag, at)) continue

			signs |= sign

			if (
				has(Sign.Move) ||
				(has(Sign.Deletion) && has(Sign.Insertion | Sign.Row)) ||
				(has(Sign.Insertion) && has(Sign.Row)) ||
				(format === "odt" && (has(Sign.Property) || (has(Sign.Field) && has(Sign.Insertion | Sign.Deletion))))
			)
				return true
		}
	}

	return false
}

function startsAt(part: Uint8Array, tag: Uint8Array, at: number): boolean {
	for (let k = 1; k < tag.length; k++) if (part[at + k] !== tag[k]) return false

	return true
}

function heldChanges(
	edited: Uint8Array,
	translated: Uint8Array | undefined,
	format: HeldFormat,
	apartIn: (document: XmlDocument) => ((paragraph: number) => boolean) | undefined
): Uint8Array {
	const document = parseXml(edited)
	const odt = format === "odt"
	const own = odt && translated !== undefined ? ownChanges(translated) : undefined
	const splices: Splice[] = []
	// The first of the paragraphs that deleted marks join each paragraph so far with.
	const firsts = new Map<number, number>()
	// Where what was taken out last or stays as it was read, moved-away content and deleted content end.
	let taken = 0
	let movedTo = 0
	let deletedTo = 0
	const splice = (from: number, to: number, text: string): void => {
		splices.push({ from, to, text })
	}
	const take = (node: number): void => {
		taken = document.end(node)
		splice(document.start(node), taken, "")
	}
	const rename = (node: number, name: string): void => {
		const { length } = document.name(node)
		const start = document.start(node) + 1

		splice(start, start + length, name)

		if (document.isSelfClosing(node)) return

		const close = document.contentEnd(node) + 2

		splice(close, close + length, name)
	}
	let isApart: ((paragraph: number) => boolean) | undefined
	// Puts change `name` of `node` around those of what it holds that `holds` tells, and around nothing else.
	const around = (node: number, name: string, holds: (child: number) => boolean): void => {
		const tag = `<${name}${decodeUtf8(edited.subarray(document.start(node) + 1 + document.name(node).length, document.openEnd(node)))}`
		let open = false

		splice(document.start(node), document.openEnd(node), "")

		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
			if (MOVE_RANGES.has(document.name(child)) || holds(child) === open) continue

			splice(document.start(child), document.start(child), open ? `</${name}>` : tag)
			open = !open
		}

		splice(document.contentEnd(node), document.end(node), open ? `</${name}>` : "")
	}
	let indexRuns: ReadonlySet<number> | undefined
	// A paragraph's deleted mark, where the deletion's record can hold the paragraph after it.
	const joins = (paragraph: number, change: number): boolean => {
		const next = document.nextSiblingElement(paragraph)
		const first = firsts.get(paragraph) ?? paragraph

		if (next < 0 || document.name(next) !== "w:p" || !joinable(document, first, next) || endsSection(document, paragraph)) return false

		if (own === undefined || !ownMark(own, document, change)) {
			isApart ??= apartIn(document) ?? (() => false)

			if (isApart(paragraph)) return false
		}

		firsts.set(next, first)

		return true
	}
	// Whether a paragraph's mark stays inserted, deleted or both.
	const mark = (node: number, paragraph: number): boolean =>
		!odt || (DELETIONS.has(document.name(node)) ? joins(paragraph, node) : own !== undefined && ownMark(own, document, node))
	// An insertion of text goes around what is not deleted in it. Moved text deleted where it went is gone, as typed text is.
	const insertion = (node: number): void => {
		const name = document.name(node)
		const moved = name === "w:moveTo"
		const inside = DELETIONS.has(document.name(document.parent(node)))

		if (moved && inside) {
			take(node)

			return
		}

		around(node, "w:ins", child => !inside && !DELETIONS.has(document.name(child)))
	}
	// Whether each table asked about holds inserted text, which records its inserted rows.
	const inserted = new Map<number, boolean>()
	const insertsText = (row: number): boolean => {
		const table = enclosing(document, row, "w:tbl")
		const inserts = inserted.get(table) ?? holdsInsertedText(document, table)

		inserted.set(table, inserts)

		return inserts
	}
	const deletion = (node: number): void => {
		if (document.name(document.parent(node)) === "w:moveTo" || holdsMoved(document, node)) {
			take(node)

			return
		}

		deletedTo = Math.max(deletedTo, document.end(node))

		const moved = document.name(node) === "w:moveFrom"

		if (moved) movedTo = document.end(node)

		const runs = odt ? (indexRuns ??= tocRuns(document)) : undefined

		if (runs !== undefined && childOf(document, node, child => runs.has(child)) >= 0) around(node, "w:del", child => !runs.has(child))
		else if (moved) rename(node, "w:del")
	}

	// The runs that end the fields rewritten.
	const ends = new Set<number>()

	for (let node = document.documentElement(); node < document.count; node++) {
		const start = document.start(node)
		const name = document.name(node)

		if (start < taken) continue

		if (odt && name === "w:r") {
			const field = ends.has(node) ? undefined : changedField(document, node)

			if (ends.has(node)) {
				taken = document.end(node)
				splice(start, taken, "</w:fldSimple>")
			} else if (field !== undefined) {
				taken = document.end(field.separate)
				splice(start, taken, `<w:fldSimple w:instr="${esc(field.code)}"${field.locked ? ' w:fldLock="1"' : ""}>`)
				ends.add(field.end)
			}

			continue
		}

		if (own !== undefined && (DELETIONS.has(name) || INSERTIONS.has(name) || name === "w:rPrChange")) {
			const paragraph = asRead(own, document, node)

			// (A mark deleted there still joins the paragraphs after it with those before.)
			if (paragraph >= 0) {
				if (DELETIONS.has(name) && markOf(document, document.parent(node)) === paragraph) joins(paragraph, node)

				taken = document.end(paragraph)

				continue
			}
		}

		if ((odt && PROPERTIES.has(name)) || MOVE_RANGES.has(name)) take(node)
		else if (DELETIONS.has(name) || INSERTIONS.has(name)) {
			const deletes = DELETIONS.has(name)
			const holder = document.parent(node)
			const paragraph = document.name(holder) === "w:rPr" ? markOf(document, holder) : -1

			if (document.name(holder) === "w:trPr") {
				if (deletes || odt || insertsText(node)) take(node)
			} else if (paragraph >= 0) {
				if (!mark(node, paragraph)) take(node)
				else if (name === "w:moveFrom" || name === "w:moveTo") rename(node, deletes ? "w:del" : "w:ins")
			} else if (!document.isSelfClosing(node)) {
				if (deletes) deletion(node)
				else insertion(node)
			}
		} else if (odt && name === "w:rPrChange" && (start < deletedTo || onReference(document, node))) take(node)
		else if (indexRuns?.has(document.parent(node)) === true) {
			if (name === "w:delInstrText") rename(node, "w:instrText")
		} else if (start < movedTo) {
			const deleted = DELETED_TEXT.get(name)

			if (deleted !== undefined) rename(node, deleted)
		}
	}

	const held = spliced(edited, splices)

	return firsts.size > 0 ? joinedDeletions(held, own) : held
}

// `part` where deleted paragraph marks join paragraphs: deletions side by side by one author at one time are one there, as
// the record of the marks' deletion holds the text of each paragraph as one. Two of the file stay two.
function joinedDeletions(part: Uint8Array, own: OwnChanges | undefined): Uint8Array {
	const document = parseXml(part)
	const splices: Splice[] = []
	const names = ["w:author", "w:date"]
	const isOwn = (node: number): boolean => own?.nodes.has(document.attribute(node, "w:id") ?? "") === true
	const merge = (paragraph: number): void => {
		let last = -1

		for (let node = document.firstChildElement(paragraph); node >= 0; node = document.nextSiblingElement(node)) {
			const deletion = document.name(node) === "w:del" && !document.isSelfClosing(node)

			if (
				deletion &&
				last >= 0 &&
				names.every(name => document.attribute(node, name) === document.attribute(last, name)) &&
				!(isOwn(last) && isOwn(node))
			)
				splices.push({ from: document.contentEnd(last), to: document.openEnd(node), text: "" })

			last = deletion ? node : -1
		}
	}
	let joined = -1

	for (let node = document.documentElement(); node < document.count; node++) {
		if (document.name(node) !== "w:p") continue

		const deleted = childNamed(document, childNamed(document, childNamed(document, node, "w:pPr"), "w:rPr"), "w:del") >= 0

		if (deleted || node === joined) merge(node)
		if (deleted) joined = document.nextSiblingElement(node)
	}

	return spliced(part, splices)
}

function spliced(bytes: Uint8Array, splices: readonly Splice[]): Uint8Array {
	if (splices.length === 0) return bytes

	const out: Uint8Array[] = []
	let at = 0

	for (const { from, to, text } of [...splices].sort((a, b) => a.from - b.from)) {
		out.push(bytes.subarray(at, from))

		if (text !== "") out.push(encodeUtf8(text))

		at = to
	}

	out.push(bytes.subarray(at))

	return concatBytes(out)
}

// The paragraph whose mark run properties `rPr` are, or -1.
function markOf(document: XmlDocument, rPr: number): number {
	const pPr = document.parent(rPr)

	return pPr >= 0 && document.name(pPr) === "w:pPr" ? document.parent(pPr) : -1
}

// The nearest element `name` that `node` is in, or -1.
function enclosing(document: XmlDocument, node: number, name: string): number {
	let at = document.parent(node)

	while (at >= 0 && document.name(at) !== name) at = document.parent(at)

	return at
}

function holdsInsertedText(document: XmlDocument, table: number): boolean {
	for (let at = table + 1; table >= 0 && at < document.count && document.start(at) < document.end(table); at++)
		if (INSERTIONS.has(document.name(at)) && !document.isSelfClosing(at)) return true

	return false
}

// Whether a deletion holds nothing but text moved there.
function holdsMoved(document: XmlDocument, deletion: number): boolean {
	let held = false

	for (let child = document.firstChildElement(deletion); child >= 0; child = document.nextSiblingElement(child)) {
		if (MOVE_RANGES.has(document.name(child))) continue
		if (document.name(child) !== "w:moveTo") return false

		held = true
	}

	return held
}

// Whether the marks deleted up to paragraph `next` can be recorded where paragraph `first` is: the deletion's record holds
// the paragraphs it joined, which are where it is (its list and level) and no headings (Translator.deletedParagraph).
function joinable(document: XmlDocument, first: number, next: number): boolean {
	const from = placeOf(document, first)
	const to = placeOf(document, next)

	return !to.heading && (to.list === from.list || (from.heading && to.list === ""))
}

// Where a paragraph's own properties put it: its list and level, and whether it is a heading.
function placeOf(document: XmlDocument, paragraph: number): { readonly list: string; readonly heading: boolean } {
	const pPr = childNamed(document, paragraph, "w:pPr")
	const numPr = childNamed(document, pPr, "w:numPr")
	const value = (name: string): string => document.attribute(childNamed(document, numPr, name), "w:val") ?? "0"
	const numId = numPr < 0 ? "0" : value("w:numId")

	return { list: numId === "0" ? "" : `${numId}:${value("w:ilvl")}`, heading: childNamed(document, pPr, "w:outlineLvl") >= 0 }
}

function endsSection(document: XmlDocument, paragraph: number): boolean {
	return childNamed(document, childNamed(document, paragraph, "w:pPr"), "w:sectPr") >= 0
}

function childNamed(document: XmlDocument, node: number, name: string): number {
	return childOf(document, node, child => document.name(child) === name)
}

// The first element in `node` that `holds` tells, or -1.
function childOf(document: XmlDocument, node: number, holds: (child: number) => boolean): number {
	for (let child = node < 0 ? -1 : document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
		if (holds(child)) return child

	return -1
}

// Whether a formatting change is of a run with nothing but a comment's reference, which shows nothing there.
function onReference(document: XmlDocument, change: number): boolean {
	const run = document.parent(document.parent(change))

	return (
		document.name(run) === "w:r" &&
		childNamed(document, run, "w:commentReference") >= 0 &&
		childOf(document, run, child => !/^w:(?:rPr|commentReference)$/u.test(document.name(child))) < 0
	)
}

interface ChangedField {
	readonly code: string
	readonly locked: boolean
	readonly separate: number
	readonly end: number
}

// The field run `begin` starts whole within one tracked change, undefined where it starts none or holds others.
function changedField(document: XmlDocument, begin: number): ChangedField | undefined {
	const change = document.name(document.parent(begin))

	if (!DELETIONS.has(change) && !INSERTIONS.has(change)) return undefined

	const characterOf = (run: number): number => childNamed(document, run, "w:fldChar")
	const typeOf = (run: number): string | undefined => document.attribute(characterOf(run), "w:fldCharType")

	if (typeOf(begin) !== "begin") return undefined

	let code = ""
	let separate = -1

	for (let run = document.nextSiblingElement(begin); run >= 0; run = document.nextSiblingElement(run)) {
		if (document.name(run) !== "w:r") return undefined

		const type = typeOf(run)

		if (type === "separate" && separate < 0) separate = run
		else if (type === "end") {
			const lock = document.attribute(characterOf(begin), "w:fldLock")

			return separate < 0 || COMPLEX.test(code)
				? undefined
				: { code, locked: lock === "1" || lock === "true" || lock === "on", separate, end: run }
		} else if (type !== undefined) return undefined
		else if (separate < 0) {
			if (childOf(document, run, child => !FIELD_MARKS.has(document.name(child))) >= 0) return undefined

			code += document.textContent(run)
		}
	}

	return undefined
}

// The runs that hold nothing but the code, start or end of a table of contents' field with deleted entries.
function tocRuns(document: XmlDocument): ReadonlySet<number> {
	const out = new Set<number>()
	const fields: { readonly runs: number[]; code: string; shown: boolean }[] = []

	for (let node = document.documentElement(); node < document.count; node++) {
		const name = document.name(node)

		if (name === "w:delText") for (const field of fields) field.shown = true
		if (name !== "w:fldChar" && name !== "w:instrText" && name !== "w:delInstrText") continue

		const run = document.parent(node)
		const type = name === "w:fldChar" ? document.attribute(node, "w:fldCharType") : undefined

		if (type === "begin") fields.push({ runs: [], code: "", shown: false })

		const field = fields.at(-1)

		if (field === undefined) continue
		if (childOf(document, run, child => !FIELD_MARKS.has(document.name(child))) < 0) field.runs.push(run)
		if (type === undefined) field.code += document.textContent(node)
		if (type !== "end") continue

		fields.pop()

		if (field.shown && /^\s*TOC\b/u.test(field.code)) for (const held of field.runs) out.add(held)
	}

	return out
}

// The tracked changes of a part as the file was read, by their w:id.
interface OwnChanges {
	readonly document: XmlDocument
	readonly nodes: ReadonlyMap<string, number>
}

function ownChanges(part: Uint8Array): OwnChanges | undefined {
	if (!OWN_SIGNS.some(sign => indexOfBytes(part, sign, 0) >= 0)) return undefined

	const document = parseXml(part)
	const nodes = new Map<string, number>()

	for (let node = document.documentElement(); node < document.count; node++) {
		const name = document.name(node)

		if (name === "w:del" || name === "w:ins" || name === "w:rPrChange") nodes.set(document.attribute(node, "w:id") ?? "", node)
	}

	return { document, nodes }
}

// The paragraph change `node` is in where the edit left it as it was read, or -1.
function asRead(own: OwnChanges, document: XmlDocument, node: number): number {
	const change = own.nodes.get(document.attribute(node, "w:id") ?? "")
	const before = change === undefined ? -1 : enclosing(own.document, change, "w:p")
	const paragraph = before < 0 ? -1 : enclosing(document, node, "w:p")

	if (paragraph < 0) return -1

	const was = own.document.raw(before)
	const is = document.raw(paragraph)

	return was.length === is.length && equalBytes(was, 0, is, 0, is.length) ? paragraph : -1
}

// Whether a paragraph mark's change is the file's.
function ownMark(own: OwnChanges, document: XmlDocument, node: number): boolean {
	const was = own.nodes.get(document.attribute(node, "w:id") ?? "")

	return (
		was !== undefined &&
		INSERTIONS.has(own.document.name(was)) === INSERTIONS.has(document.name(node)) &&
		markOf(own.document, own.document.parent(was)) >= 0
	)
}
