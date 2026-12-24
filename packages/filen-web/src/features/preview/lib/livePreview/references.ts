import { syntaxTree } from "@codemirror/language"
import type { EditorState, Text } from "@codemirror/state"

// Where the live preview's links and images point: their own destination, or the definition ([label]: url) their
// label names. The grammar reads any [text] as a reference, defined or not.

type SyntaxTree = ReturnType<typeof syntaxTree>
type SyntaxNode = SyntaxTree["topNode"]

export interface LinkDefinitions {
	// Normalized label to URL; the first definition of a label wins.
	readonly urls: ReadonlyMap<string, string>
	// The labels alone, to compare what two states define.
	readonly labels: string
}

// The quote and list marks a line opens with, then a label. Matched on every line: linear, and it ends at the first
// character of ordinary text.
const LINE = /^(?:[ \t>]|[-*+][ \t]|\d{1,9}[.)][ \t])*\[/
// A definition's label, up to its colon or the line's end (it may go on in the next line).
const LABEL = /\[(?:[^\\[\]]|\\.){1,999}(?:\]:|$)/y

const LIST_MARK = /(?:[-*+]|\d{1,9}[.)])(?=[ \t]|$)/y
// A backtick fence's info holds no backtick: that is inline code.
const FENCE_OPEN = /`{3,}(?=[^`]*$)|~{3,}/y
const FENCE_CLOSE = /(`{3,}|~{3,})[ \t]*$/y

// Labels match case-insensitively, whitespace collapsed (CommonMark).
function normalizeLabel(label: string): string {
	return label.slice(1, -1).trim().replace(/\s+/g, " ").toLowerCase()
}

// <spaced url> keeps its angle brackets in the source.
function unwrapUrl(url: string): string {
	return url.startsWith("<") && url.endsWith(">") ? url.slice(1, -1) : url
}

// The URL after a definition's colon; null where the line is no definition (a title may follow the URL, nothing else).
function definedUrl(rest: string): string | null {
	const text = rest.trim()
	const end = text.startsWith("<") ? text.indexOf(">") + 1 : text.search(/[ \t]/)

	if (text === "" || end === 0) {
		return null
	}

	const after = end === -1 ? "" : text.slice(end).trimStart()

	return after === "" || /^["'(]/.test(after) ? unwrapUrl(end === -1 ? text : text.slice(0, end)) : null
}

// The source of [from, to] in `node`, without the quote marks a wrapped line repeats.
function unquoted(doc: Text, node: SyntaxNode, from: number, to: number): string {
	let text = ""
	let pos = from

	node.cursor().iterate(child => {
		if (child.name === "QuoteMark" && child.from >= pos && child.to <= to) {
			text += doc.sliceString(pos, child.from)
			pos = child.to
		}
	})

	return text + doc.sliceString(pos, to)
}

// Reads lines the parse has not reached, one after the other, following quotes, list items and fences as the grammar
// does; whether a line goes on a paragraph is not tracked. Each line gives the position its own text starts at, or -1
// where it is blank or code.
function blockLines(): (line: string) => number {
	// The blocks around the line, outermost first: a quote (null), or a list item by its text's indentation.
	const blocks: (number | null)[] = []
	let fence: string | null = null

	return line => {
		let pos = 0
		let column = 0
		// The column the innermost block's text starts at.
		let base = 0
		let depth = 0

		const advance = (to: number): void => {
			for (; pos < to; pos++) {
				column += line.charCodeAt(pos) === 9 ? 4 - (column % 4) : 1
			}
		}
		const blankAt = (at: number): boolean => at < line.length && (line.charCodeAt(at) === 32 || line.charCodeAt(at) === 9)
		const skipBlanks = (): void => {
			while (blankAt(pos)) {
				advance(pos + 1)
			}
		}
		const quote = (): void => {
			advance(blankAt(pos + 1) ? pos + 2 : pos + 1)
			base = column
			skipBlanks()
		}

		skipBlanks()

		for (const indent of blocks) {
			if (indent === null) {
				if (line[pos] !== ">") {
					break
				}

				quote()
			} else {
				if (pos < line.length && column < base + indent) {
					break
				}

				base += indent
			}

			depth++
		}

		// A fence ends with the block it is in.
		if (depth < blocks.length) {
			blocks.length = depth
			fence = null
		}

		if (fence !== null) {
			FENCE_CLOSE.lastIndex = pos

			if (column < base + 4 && FENCE_CLOSE.exec(line)?.[1]?.startsWith(fence) === true) {
				fence = null
			}

			return -1
		}

		while (pos < line.length && column < base + 4) {
			if (line[pos] === ">") {
				quote()
				blocks.push(null)

				continue
			}

			LIST_MARK.lastIndex = pos

			if (LIST_MARK.test(line)) {
				advance(LIST_MARK.lastIndex)

				const after = column

				skipBlanks()

				// Text five columns on is indented code in the item.
				const start = pos === line.length || column >= after + 5 ? after + 1 : column

				blocks.push(start - base)
				base = start

				continue
			}

			FENCE_OPEN.lastIndex = pos
			fence = FENCE_OPEN.exec(line)?.[0] ?? null

			return fence === null ? pos : -1
		}

		return -1
	}
}

// Found by the text's lines, for the parse stops a way past the viewport while definitions often end the document. A
// line the tree covers is read from the tree, one beyond it as it stands.
function readDefinitions(doc: Text, tree: SyntaxTree): LinkDefinitions {
	const urls = new Map<string, string>()
	const textStart = blockLines()
	// The quote or list the parse stopped in may go on beyond it.
	const lastBlock = tree.topNode.lastChild?.from ?? 0
	let from = 0

	const define = (label: string, url: string): void => {
		const key = normalizeLabel(label)

		if (!urls.has(key)) {
			urls.set(key, url)
		}
	}

	for (const line of doc.iterLines()) {
		const start = from
		const covered = start < tree.length

		from += line.length + 1

		const own = !covered || (tree.length < doc.length && from > lastBlock) ? textStart(line) : -1

		if (covered) {
			LABEL.lastIndex = (LINE.exec(line)?.[0].length ?? 0) - 1

			const label = LABEL.lastIndex < 0 ? null : LABEL.exec(line)

			if (label === null) {
				continue
			}

			let node: SyntaxNode | null = tree.resolveInner(start + label.index, 1)

			while (node !== null && node.name !== "LinkReference") {
				node = node.parent
			}

			const labelNode = node?.getChild("LinkLabel") ?? null
			const urlNode = node?.getChild("URL") ?? null

			if (node !== null && labelNode !== null && urlNode !== null) {
				define(unquoted(doc, node, labelNode.from, labelNode.to), unwrapUrl(doc.sliceString(urlNode.from, urlNode.to)))
			}

			continue
		}

		LABEL.lastIndex = own

		const label = own !== -1 && line[own] === "[" ? LABEL.exec(line) : null
		const url = label?.[0].endsWith("]:") !== true ? null : definedUrl(line.slice(LABEL.lastIndex))

		if (label !== null && url !== null) {
			define(label[0].slice(0, -1), url)
		}
	}

	return { urls, labels: [...urls.keys()].join("\n") }
}

const cache = new WeakMap<Text, { readonly tree: SyntaxTree; readonly definitions: LinkDefinitions }>()

// The document's definitions, read once per text and parse, and only when something asks (a reference in the stretch).
export function linkDefinitions(state: EditorState): LinkDefinitions {
	const tree = syntaxTree(state)
	const known = cache.get(state.doc)

	if (known?.tree === tree) {
		return known.definitions
	}

	const definitions = readDefinitions(state.doc, tree)

	cache.set(state.doc, { tree, definitions })

	return definitions
}

// The URL a Link or Image node points at, as written ("" for "[a]()"); null for a footnote and for a label nothing
// defines, which is plain text.
export function linkTarget(state: EditorState, node: SyntaxNode): string | null {
	const marks = node.getChildren("LinkMark")
	const open = marks[0]
	const close = marks[1]

	if (open === undefined || close === undefined) {
		return null
	}

	// Past the closing bracket: the text may hold a bare URL of its own.
	const url = node.getChildren("URL").find(child => child.from > close.from)

	if (url !== undefined) {
		return unwrapUrl(state.sliceDoc(url.from, url.to))
	}

	if (marks.length > 2) {
		return ""
	}

	const label = node.getChild("LinkLabel")
	const written = label === null ? "" : unquoted(state.doc, node, label.from, label.to)
	// [text][label]; [label][] and [label] name themselves.
	const name = written.length > 2 ? written : unquoted(state.doc, node, open.to - 1, close.to)

	return name.startsWith("[^") ? null : (linkDefinitions(state).urls.get(normalizeLabel(name)) ?? null)
}
