import type { Node } from "prosemirror-model"
import { DEFAULT_EDIT_STRINGS } from "../edit/strings"
import { docxSchema } from "../edit/schema"
import { hasSwitch, parseFieldCode, switchOf, type FieldCode } from "./code"

// Indexes (ECMA-376 Part 1 §17.16.5.31 INDEX, §17.16.5.80 XE): the XE entries of a document collected, merged by
// their text ("Main:Sub" levels, up to seven), sorted as the language sorts and listed with the pages they are on,
// one line each (subentries after a tab per level), or the \t cross-reference ("See Fruit") an entry has in place
// of a page. Switches read: \e the separator before the pages, \l between pages, \h a heading per first letter, \f
// the entries of one type. A result is a single run of text: Word's Index N paragraph styles and \c columns are
// not drawn, nor \b and \i page number formatting.

const nodes = docxSchema.nodes
const marks = docxSchema.marks

// Word's text for an index without entries (en-US; a host's own is DocxEditStrings.noIndexEntries).
export const NO_INDEX_ENTRIES = DEFAULT_EDIT_STRINGS.noIndexEntries

const MAX_LEVELS = 7

interface Entry {
	readonly name: string
	// Page indexes the entry is on, with their numbers as shown.
	readonly pages: Map<number, string>
	readonly see: string[]
	readonly children: Map<string, Entry>
}

function entry(name: string): Entry {
	return { name, pages: new Map(), see: [], children: new Map() }
}

// An XE field's levels: its text split at unescaped colons, "\:" a literal one.
function levels(text: string): string[] {
	return text
		.split(/(?<!\\):/)
		.map(level => level.replace(/\\:/g, ":").trim())
		.filter(level => level !== "")
		.slice(0, MAX_LEVELS)
}

// Word's Insert Index: a heading per first letter.
export const INDEX_FIELD_CODE = ' INDEX \\h "A" '

// An XE field's code for an entry (and subentry): the colon and quote are what the code itself uses. `see` writes the
// reference to another entry (DocxEditStrings.indexSee), without the quotes and backslashes that would end it.
export function indexEntryCode(
	input: { entry: string; subentry?: string; see?: string; bold?: boolean; italic?: boolean },
	see: (term: string) => string = DEFAULT_EDIT_STRINGS.indexSee
): string {
	const text = [input.entry, input.subentry].filter(part => part !== undefined).join(":")

	return ` XE "${text}"${input.see === undefined ? "" : ` \\t "${see(input.see).replace(/["\\]/g, "")}"`}${input.bold === true ? " \\b" : ""}${input.italic === true ? " \\i" : ""} `
}

// Where an index entry is: the page index and its number as shown; undefined while not laid out.
export type IndexPageOf = (pos: number) => { readonly index: number; readonly text: string } | undefined

// The letter whose heading `name` is under ("#" for anything but a letter): its first one in upper case, without its
// marks or stroke and split from a ligature where `collator` tells no difference ("Ä" is "A" in German, a letter in
// Swedish), and "Å" for the "Aa" that is one in Danish and Norwegian.
function indexLetter(name: string, collator: Intl.Collator, language: string | undefined): string {
	const text = name.normalize("NFC")

	if (/^aa/i.test(text) && collator.compare("Aa", "Å") === 0) return "Å"

	const letter = firstCharacter(firstCharacter(text).toLocaleUpperCase(language))

	if (!/\p{L}/u.test(letter)) return "#"

	const plain = BASE_LETTERS[letter] ?? letter.normalize("NFD").replace(/\p{M}/gu, "").normalize("NFC")

	return collator.compare(plain, letter) === 0 ? firstCharacter(plain) : letter
}

// The ligatures and stroked letters Unicode has no decomposition for.
const BASE_LETTERS: Readonly<Record<string, string>> = { Æ: "AE", Œ: "OE", Đ: "D", Ð: "D", Ħ: "H", Ł: "L", Ø: "O" }

function firstCharacter(text: string): string {
	const point = text.codePointAt(0)

	return point === undefined ? "" : String.fromCodePoint(point)
}

// The result of an INDEX field with `code` over the XE fields of `doc` (deleted ones left out), `noEntries` without
// any; undefined while a page is not known.
export function indexResult(
	code: FieldCode,
	doc: Node,
	pageOf: IndexPageOf,
	language: string | undefined,
	noEntries: string = NO_INDEX_ENTRIES
): string | undefined {
	const filter = switchOf(code, "f")?.arg?.toLowerCase()
	const root = entry("")
	let missing = false

	doc.descendants((node, pos) => {
		if (missing) return false
		if (node.type !== nodes.field) return node.type !== nodes.locked_block && !node.isLeaf
		if (marks.deletion.isInSet(node.marks) !== undefined || marks.move_from.isInSet(node.marks) !== undefined) return false

		const xe = parseFieldCode(node.attrs["instruction"] as string)

		if (xe.type !== "XE") return false
		if (filter !== undefined && switchOf(xe, "f")?.arg?.toLowerCase() !== filter) return false

		const path = levels(xe.args[0] ?? "")

		if (path.length === 0) return false

		let at = root

		for (const name of path) {
			let child = at.children.get(name)

			if (child === undefined) {
				child = entry(name)
				at.children.set(name, child)
			}

			at = child
		}

		const see = switchOf(xe, "t")?.arg

		if (see !== undefined) {
			if (!at.see.includes(see)) at.see.push(see)

			return false
		}

		const page = pageOf(pos)

		if (page === undefined) missing = true
		else at.pages.set(page.index, page.text)

		return false
	})

	if (missing) return undefined
	if (root.children.size === 0) return noEntries

	const collator = new Intl.Collator(language, { sensitivity: "base", numeric: true })
	const entrySeparator = switchOf(code, "e")?.arg ?? ", "
	const pageSeparator = switchOf(code, "l")?.arg ?? ", "
	const heading = hasSwitch(code, "h") ? (switchOf(code, "h")?.arg ?? "") : undefined
	const lines: string[] = []
	let letter: string | undefined

	const sorted = (parent: Entry): Entry[] => [...parent.children.values()].sort((a, b) => collator.compare(a.name, b.name))

	const write = (at: Entry, depth: number): void => {
		const pages = [...at.pages].sort((a, b) => a[0] - b[0]).map(([, text]) => text)
		const refs = [...pages, ...at.see]

		lines.push(`${"\t".repeat(depth)}${at.name}${refs.length === 0 ? "" : `${entrySeparator}${refs.join(pageSeparator)}`}`)

		for (const child of sorted(at)) write(child, depth + 1)
	}

	for (const top of sorted(root)) {
		if (heading !== undefined) {
			const group = indexLetter(top.name, collator, language)

			// Headings the language sorts as one letter are one, however its entries write it.
			if (letter === undefined || (group === "#" || letter === "#" ? group !== letter : collator.compare(group, letter) !== 0)) {
				// \h "A": the letter in place of the "A"; any other text as it is.
				if (letter !== undefined || heading !== "") lines.push(heading.replace(/A/i, group))

				letter = group
			}
		}

		write(top, 0)
	}

	return lines.join("\n")
}
