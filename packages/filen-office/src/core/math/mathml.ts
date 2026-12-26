import { writeOmml, type OmmlContent, type OmmlNode, type OmmlScript, type OmmlStyle } from "./ommlWriter"
import { ACCENT_MARKS } from "./omml"
import { Namespaces, NodeKind, type XmlDocument } from "../xml/index"
import { MATH_FRAME_BOX, MATH_FRAME_NOTATIONS, type MathColumnAlign } from "./tree"

// A formula object's MathML (ODF 1.3 Part 3 §16: "Object N/content.xml" holding a MathML 2 math element, as
// LibreOffice Math writes it) read as Office Math, the form slide equations are held in: tokens as runs, the
// layout schemata (fractions, radicals, scripts, under and over scripts, tables) as their Office Math objects, an
// operator with limits as an n-ary, fenced rows as delimiters. What has no Office Math form (a phantom, an alignment
// mark) is left out. Elements nested past MAX_DEPTH or more than MAX_ELEMENTS of them are no equation (the object
// keeps its replacement picture).

const MATHML = "http://www.w3.org/1998/Math/MathML"
const MAX_DEPTH = 64
const MAX_ELEMENTS = 20_000
// Objects a row nests that its markup does not (operators in a chain, items of fences): the rest reads flat, so a
// long row stays well below the nesting an equation is written at (MAX_OMML_NESTING).
const MAX_ROW_NESTING = 8

const NARY: ReadonlySet<string> = new Set([..."∑∏∐∫∬∭∮∯∰∱∲∳⋀⋁⋂⋃⨀⨁⨂⨄⨆⨌"])
// Fences by character, where the operator dictionary (MathML 2 appendix F) and not the markup says fence.
const FENCES = /^[\p{Ps}\p{Pe}\p{Pi}\p{Pf}|‖∣∥⦀⎰⎱⌜⌝⌞⌟↑↓↕⇑⇓⇕/\\]$/u
// Those that are also operators between two terms: where one states no form, it is no fence's other end.
const INFIX_FENCES: ReadonlySet<string> = new Set([..."↑↓↕⇑⇓⇕/\\"])
const SCRIPTED: ReadonlySet<string> = new Set(["msub", "msup", "msubsup", "munder", "mover", "munderover"])
const NO_PAIRS: ReadonlyMap<number, number> = new Map()
const FUNCTION_APPLICATION = "⁡"

// An Office Math operator, fence or separator character (m:chr, m:begChr, m:endChr, m:sepChr) is one character
// (ST_Char); "" is none.
function isChar(text: string): boolean {
	return [...text].length <= 1
}
// Characters an mover or munder draws as a bar (m:bar) rather than an accent.
const OVER_BARS: ReadonlySet<string> = new Set(["‾", "¯", "̅"])
const UNDER_BARS: ReadonlySet<string> = new Set(["_", "‾", "¯", "̲"])

const VARIANTS: Readonly<Record<string, { readonly style?: OmmlStyle; readonly script?: OmmlScript }>> = {
	normal: { style: "p" },
	bold: { style: "b" },
	italic: { style: "i" },
	"bold-italic": { style: "bi" },
	"double-struck": { script: "double-struck" },
	script: { script: "script" },
	"bold-script": { script: "script", style: "b" },
	fraktur: { script: "fraktur" },
	"bold-fraktur": { script: "fraktur", style: "b" },
	"sans-serif": { script: "sans-serif", style: "p" },
	"bold-sans-serif": { script: "sans-serif", style: "b" },
	"sans-serif-italic": { script: "sans-serif", style: "i" },
	"sans-serif-bold-italic": { script: "sans-serif", style: "bi" },
	monospace: { script: "monospace", style: "p" }
}

export interface FormulaMath {
	// The equation as the model holds it (an m:oMathPara, m: prefixed, undeclared).
	readonly omml: string
	// Its size in hundredths of a point, where the formula states one.
	readonly size?: number
}

export interface FormulaContent {
	readonly content: OmmlContent
	// Its size in hundredths of a point, where the formula states one.
	readonly size?: number
}

type OmmlNary = Extract<OmmlNode, { kind: "nary" }>

// A no-break space at either end of text stands for a space, which MathML trims there (core/math/omml.ts writes it).
function edgeSpaces(text: string): string {
	let from = 0
	let to = text.length

	while (from < to && text.charCodeAt(from) === 0xa0) from++
	while (to > from && text.charCodeAt(to - 1) === 0xa0) to--

	return " ".repeat(from) + text.slice(from, to) + " ".repeat(text.length - to)
}

// An alignment list (mtr's and mtable's columnalign); a value no column takes is undefined.
function alignments(list: string | undefined): readonly (MathColumnAlign | undefined)[] {
	const values = list?.split(/[ \t\r\n]+/u).filter(value => value !== "") ?? []

	return values.map(value => (value === "left" || value === "center" || value === "right" ? value : undefined))
}

class Limit extends Error {}

class Reader {
	private elements = 0
	// Objects nested by rows alone around what is being read (MAX_ROW_NESTING).
	private nested = 0
	private readonly document: XmlDocument
	private readonly namespaces: Namespaces

	constructor(document: XmlDocument) {
		this.document = document
		this.namespaces = new Namespaces(document, { lenient: true })
	}

	// A MathML element's local name; undefined for any other element.
	local(node: number): string | undefined {
		return this.namespaces.elementUri(node) === MATHML ? this.document.localName(node) : undefined
	}

	private attribute(node: number, name: string): string | undefined {
		return this.document.attribute(node, name)
	}

	children(node: number): number[] {
		const out: number[] = []

		for (let child = this.document.firstChildElement(node); child >= 0; child = this.document.nextSiblingElement(child)) {
			const local = this.local(child)

			if (local !== undefined && local !== "annotation" && local !== "annotation-xml") out.push(child)
		}

		return out
	}

	private token(node: number): string {
		// XML white space only: a no-break space is text (MathML 2 §2.4.6).
		return this.document
			.textContent(node)
			.replace(/[ \t\r\n]+/gu, " ")
			.replace(/^ | $/gu, "")
	}

	// One child as content (an argument of a schema).
	argument(node: number | undefined, variant: string | undefined, depth: number): OmmlContent {
		return node === undefined ? [] : this.node(node, variant, depth)
	}

	// A row of elements; an n-ary takes what follows it as its body (operators in a row nest), a function name the
	// element after its application operator, a pair of stretching fences what is between them.
	row(nodes: readonly number[], variant: string | undefined, depth: number): OmmlContent {
		const pairs = nodes.length > 1 && this.nested < MAX_ROW_NESTING ? this.pairs(nodes) : undefined
		const lone = pairs === undefined ? undefined : this.lone(nodes, pairs, variant, depth)

		if (lone !== undefined) return [lone]

		const out: OmmlNode[] = []

		for (let k = 0; k < nodes.length; k++) {
			const item = this.item(nodes, k, pairs ?? NO_PAIRS, variant, depth)

			for (const node of item.content) out.push(node)
			k = item.last
		}

		return out
	}

	// What starts at `k` of a row, and its last element: the operators there around their operand.
	private item(
		nodes: readonly number[],
		k: number,
		pairs: ReadonlyMap<number, number>,
		variant: string | undefined,
		depth: number
	): { readonly content: OmmlContent; readonly last: number } {
		const operators: OmmlNary[] = []
		let at = k

		while (at < nodes.length && (operators.length === 0 || this.nested + operators.length <= MAX_ROW_NESTING)) {
			const nary = this.nary(nodes[at] as number, variant, depth)

			if (nary === undefined) break

			operators.push(nary)
			at++
		}

		let content: OmmlContent = []
		let last = at

		if (at < nodes.length) {
			const around = Math.max(0, operators.length - 1)

			this.nested += around

			const operand = this.operand(nodes, at, pairs, variant, depth)

			this.nested -= around
			content = operand.content
			last = operand.last
		}

		for (const operator of operators.reverse()) content = [{ ...operator, base: content }]

		return { content, last }
	}

	// What stands at `k` of a row, and its last element: a function with its argument (operators and functions in it
	// nest), a fenced pair, an element.
	private operand(
		nodes: readonly number[],
		k: number,
		pairs: ReadonlyMap<number, number>,
		variant: string | undefined,
		depth: number
	): { readonly content: OmmlContent; readonly last: number } {
		const next = nodes[k + 1]

		if (next !== undefined && this.local(next) === "mo" && this.token(next) === FUNCTION_APPLICATION) {
			const name = this.node(nodes[k] as number, variant, depth)
			let argument: { readonly content: OmmlContent; readonly last: number } = { content: [], last: k + 1 }

			if (k + 2 < nodes.length && this.nested < MAX_ROW_NESTING) {
				this.nested++
				argument = this.item(nodes, k + 2, pairs, variant, depth)
				this.nested--
			} else if (k + 2 < nodes.length) argument = this.group(nodes, k + 2, pairs, variant, depth)

			return { content: [{ kind: "function", name, base: argument.content }], last: argument.last }
		}

		return this.group(nodes, k, pairs, variant, depth)
	}

	private group(
		nodes: readonly number[],
		k: number,
		pairs: ReadonlyMap<number, number>,
		variant: string | undefined,
		depth: number
	): { readonly content: OmmlContent; readonly last: number } {
		const last = pairs.get(k)

		if (last !== undefined && last > k && this.stretches(nodes[k] as number) && this.stretches(nodes[last] as number)) {
			const delimiter = this.delimiter(nodes, pairs, k, last, variant, depth)

			if (delimiter !== undefined) return { content: [delimiter], last }
		}

		return { content: this.node(nodes[k] as number, variant, depth), last: k }
	}

	// An operator with limits (or none) that is an n-ary: its operator and limits, its body still to come.
	private nary(node: number, variant: string | undefined, depth: number): OmmlNary | undefined {
		const local = this.local(node)
		const operator = (at: number | undefined): string | undefined => {
			if (at === undefined || this.local(at) !== "mo") return undefined

			const text = this.token(at)

			return NARY.has(text) || (this.attribute(at, "largeop") === "true" && text !== "" && isChar(text)) ? text : undefined
		}

		if (local === "mo") {
			const text = operator(node)

			return text === undefined ? undefined : { kind: "nary", operator: text, location: null, sub: null, sup: null, base: [] }
		}

		const parts = this.children(node)
		const text = operator(parts[0])

		if (text === undefined) return undefined

		const limit = (at: number | undefined): OmmlContent | null => (at === undefined ? null : this.argument(at, variant, depth + 1))

		switch (local) {
			case "msub":
				return { kind: "nary", operator: text, location: "subSup", sub: limit(parts[1]), sup: null, base: [] }
			case "msup":
				return { kind: "nary", operator: text, location: "subSup", sub: null, sup: limit(parts[1]), base: [] }
			case "msubsup":
				return { kind: "nary", operator: text, location: "subSup", sub: limit(parts[1]), sup: limit(parts[2]), base: [] }
			case "munder":
				return { kind: "nary", operator: text, location: "undOvr", sub: limit(parts[1]), sup: null, base: [] }
			case "mover":
				return { kind: "nary", operator: text, location: "undOvr", sub: null, sup: limit(parts[1]), base: [] }
			case "munderover":
				return { kind: "nary", operator: text, location: "undOvr", sub: limit(parts[1]), sup: limit(parts[2]), base: [] }
			default:
				return undefined
		}
	}

	private run(text: string, variant: string | undefined, kind: "mi" | "mn" | "mo" | "mtext" | "ms"): OmmlContent {
		if (text === "") return []
		if (kind === "mtext" || kind === "ms") return [{ kind: "run", text: kind === "ms" ? `"${text}"` : edgeSpaces(text), normal: true }]

		const look = variant === undefined ? undefined : VARIANTS[variant]
		const letters = /\p{L}/u.test(text)
		// A name of several letters (and an operator spelled in letters) is upright in MathML, italic in a math run.
		const upright = look === undefined && letters && (kind === "mo" || (kind === "mi" && [...text].length > 1))
		const style = look?.style ?? (upright ? "p" : undefined)

		const run = (part: string): OmmlNode => ({
			kind: "run",
			text: part,
			...(style === undefined ? {} : { style }),
			...(look?.script === undefined ? {} : { script: look.script })
		})

		if (!text.includes("&")) return [run(text)]

		// An ampersand is text: in a math run it is an alignment point.
		return text
			.split(/(&)/u)
			.flatMap(part => (part === "" ? [] : part === "&" ? [{ kind: "run", text: part, normal: true }] : [run(part)]))
	}

	// An empty operator that states a fence's form is the side of a pair that has none (\right.).
	private fence(node: number): boolean {
		if (this.local(node) !== "mo" || this.attribute(node, "separator") === "true") return false
		if (this.attribute(node, "fence") === "true") return true

		const text = this.token(node)
		const form = this.attribute(node, "form")

		return text === "" ? form === "prefix" || form === "postfix" : FENCES.test(text)
	}

	// A fence whose partner the row does not show: one that states no form, or the base of a script.
	private open(node: number): boolean {
		const scripted = SCRIPTED.has(this.local(node) ?? "")
		const fence = scripted ? this.children(node)[0] : node

		if (fence === undefined || !this.fence(fence)) return false

		return this.attribute(fence, "form") === undefined ? !INFIX_FENCES.has(this.token(fence)) : scripted
	}

	private stretches(node: number): boolean {
		return this.attribute(node, "stretchy") !== "false"
	}

	// The fences of a row that state their form, matched by depth: each one's index to its partner's.
	private pairs(nodes: readonly number[]): ReadonlyMap<number, number> {
		const open: number[] = []
		let pairs: Map<number, number> | undefined

		for (const [k, node] of nodes.entries()) {
			const form = this.attribute(node, "form")

			if ((form !== "prefix" && form !== "postfix") || !this.fence(node)) continue

			if (form === "prefix") {
				open.push(k)
				continue
			}

			const from = open.pop()

			if (from !== undefined) (pairs ??= new Map()).set(from, k).set(k, from)
		}

		return pairs ?? NO_PAIRS
	}

	// A row fenced by operators at both its ends (a delimiter), not by fences of two pairs.
	private fenced(parts: readonly number[], variant: string | undefined, depth: number): OmmlNode | undefined {
		const last = parts.length - 1
		const fence = (at: number, form: string): boolean => {
			const node = parts[at] as number

			return this.fence(node) && (this.attribute(node, "fence") === "true" || this.attribute(node, "form") === form)
		}

		if (last < 1 || !fence(0, "prefix") || !fence(last, "postfix")) return undefined

		const pairs = this.pairs(parts)

		return (pairs.get(0) ?? last) === last && (pairs.get(last) ?? 0) === 0
			? this.delimiter(parts, pairs, 0, last, variant, depth)
			: undefined
	}

	// A row with a stretching fence at one end only (\left\{ ... \right.); not where another fence states no form or
	// carries a script, as it may be the other end.
	private lone(
		nodes: readonly number[],
		pairs: ReadonlyMap<number, number>,
		variant: string | undefined,
		depth: number
	): OmmlNode | undefined {
		const last = nodes.length - 1
		const alone = (at: number, form: string): boolean => {
			const node = nodes[at] as number

			return (
				this.attribute(node, "form") === form &&
				!pairs.has(at) &&
				this.stretches(node) &&
				this.fence(node) &&
				this.token(node) !== ""
			)
		}
		const left = alone(0, "prefix")

		if (!left && !alone(last, "postfix")) return undefined
		if (nodes.some(node => this.open(node))) return undefined

		return left ? this.delimiter(nodes, pairs, 0, nodes.length, variant, depth) : this.delimiter(nodes, pairs, -1, last, variant, depth)
	}

	// The delimiter of the fences at `first` and `last` (either outside the row: none on that side), its items split at
	// the separators between them that are like the first (it has one separator character, another one is part of its
	// item); undefined when a fence or a separator is several characters, which have no delimiter
	// form (the row is read as it is written).
	private delimiter(
		nodes: readonly number[],
		pairs: ReadonlyMap<number, number>,
		first: number,
		last: number,
		variant: string | undefined,
		depth: number
	): OmmlNode | undefined {
		const character = (at: number): string => {
			const node = nodes[at]

			return node === undefined ? "" : this.token(node)
		}
		const open = character(first)
		const close = character(last)

		if (!isChar(open) || !isChar(close)) return undefined

		const cuts: number[] = []
		let separator: string | undefined

		for (let k = first + 1; k < last; k++) {
			const partner = pairs.get(k)

			if (partner !== undefined && partner > k) {
				k = partner
			} else if (this.local(nodes[k] as number) === "mo" && this.attribute(nodes[k] as number, "separator") === "true") {
				const text = character(k)

				if (!isChar(text)) return undefined

				if (text === (separator ??= text)) cuts.push(k)
			}
		}

		const items: OmmlContent[] = []
		let from = first + 1

		this.nested++

		for (const cut of [...cuts, last]) {
			items.push(this.row(nodes.slice(from, cut), variant, depth))
			from = cut + 1
		}

		this.nested--

		return { kind: "delimiter", open, close, ...(separator === undefined ? {} : { separator }), items }
	}

	// A table; a column is aligned as the first of its cells that states it is (its own, its row's or the table's).
	private table(node: number, variant: string | undefined, depth: number): OmmlNode {
		const all = alignments(this.attribute(node, "columnalign"))
		const columns: (MathColumnAlign | undefined)[] = []
		const rows: OmmlContent[][] = []

		for (const row of this.children(node)) {
			const local = this.local(row)

			if (local !== "mtr" && local !== "mlabeledtr") continue

			const own = alignments(this.attribute(row, "columnalign"))
			const cells = this.children(row).filter(cell => this.local(cell) === "mtd")

			// A labelled row's first cell is its label.
			rows.push(
				(local === "mlabeledtr" ? cells.slice(1) : cells).map((cell, k) => {
					columns[k] ??=
						alignments(this.attribute(cell, "columnalign"))[0] ??
						own[Math.min(k, own.length - 1)] ??
						all[Math.min(k, all.length - 1)]

					return this.row(this.children(cell), variant, depth)
				})
			)
		}

		return {
			kind: "matrix",
			rows,
			...(columns.some(align => align === "left" || align === "right") ? { columns: columns.map(align => align ?? "center") } : {})
		}
	}

	// An enclosure (menclose) as the lines its notation names; a full box for a notation with none of them.
	private enclosed(node: number, base: OmmlContent): OmmlNode {
		let frame = 0

		for (const name of (this.attribute(node, "notation") ?? "").split(/[ \t\r\n]+/u)) {
			if (name === "box") frame |= MATH_FRAME_BOX

			for (const [bit, notation] of MATH_FRAME_NOTATIONS) if (name === notation) frame |= bit
		}

		return { kind: "borderBox", base, ...(frame === 0 || frame === MATH_FRAME_BOX ? {} : { frame }) }
	}

	private scriptOver(
		local: "munder" | "mover",
		base: OmmlContent,
		mark: number | undefined,
		node: number,
		variant: string | undefined,
		depth: number
	): OmmlNode {
		const character = mark !== undefined && this.local(mark) === "mo" ? this.token(mark) : undefined
		const over = local === "mover"

		if (character !== undefined && [...character].length === 1) {
			const accent = this.attribute(node, over ? "accent" : "accentunder") === "true"

			if (accent && (over ? OVER_BARS : UNDER_BARS).has(character)) return { kind: "bar", position: over ? "top" : "bot", base }
			if (accent && over) return { kind: "accent", character: ACCENT_MARKS.get(character) ?? character, base }
			if (this.attribute(mark as number, "stretchy") === "true")
				return { kind: "groupChar", character, position: over ? "top" : "bot", base }
		}

		return { kind: "limit", position: over ? "upper" : "lower", base, limit: this.argument(mark, variant, depth) }
	}

	node(node: number, inherited: string | undefined, depth: number): OmmlContent {
		if (depth > MAX_DEPTH || ++this.elements > MAX_ELEMENTS) throw new Limit()

		const local = this.local(node)
		const variant = this.attribute(node, "mathvariant") ?? inherited
		const next = depth + 1

		switch (local) {
			case "mi":
			case "mn":
			case "mo":
			case "mtext":
			case "ms":
				return this.run(this.token(node), variant, local)
			case "mspace": {
				const width = Number.parseFloat(this.attribute(node, "width") ?? "")

				return [{ kind: "run", text: Number.isFinite(width) && width >= 0.9 ? " " : width >= 0.4 ? " " : " " }]
			}
			case "mrow": {
				const parts = this.children(node)
				const fenced = this.fenced(parts, variant, next)

				return fenced === undefined ? this.row(parts, variant, next) : [fenced]
			}
			case "math":
			case "mstyle":
			case "mpadded":
			case "merror":
				return this.row(this.children(node), variant, next)
			case "semantics":
			case "maction": {
				const first = this.children(node)[0]

				return first === undefined ? [] : this.node(first, variant, next)
			}
			case "mfenced": {
				const separators = [...(this.attribute(node, "separators") ?? ",").replace(/\s+/gu, "")]
				const open = this.attribute(node, "open") ?? "("
				const close = this.attribute(node, "close") ?? ")"
				const items = this.children(node).map(child => this.node(child, variant, next))

				const between = (k: number): string => separators[Math.min(k - 1, separators.length - 1)] ?? ""

				if (isChar(open) && isChar(close)) {
					const separator = between(1)
					const split: OmmlNode[][] = []

					// A separator unlike the first is part of its item, as in a fenced row.
					for (const [k, content] of items.entries()) {
						const item = k === 0 || between(k) === separator ? undefined : split.at(-1)

						if (item === undefined) split.push([...content])
						else item.push(...this.run(between(k), variant, "mo"), ...content)
					}

					return [{ kind: "delimiter", open, close, separator, items: split }]
				}

				// Fences of several characters have no delimiter form: written out as operators around the items.
				const out: OmmlNode[] = [...this.run(open, variant, "mo")]

				for (const [k, content] of items.entries()) {
					if (k > 0) for (const item of this.run(between(k), variant, "mo")) out.push(item)

					for (const item of content) out.push(item)
				}

				for (const item of this.run(close, variant, "mo")) out.push(item)

				return out
			}
			case "mfrac": {
				const [numerator, denominator] = this.children(node)
				const thickness = this.attribute(node, "linethickness")?.trim()
				const type =
					thickness === "0" || thickness === "0pt" || thickness === "0em"
						? "noBar"
						: this.attribute(node, "bevelled") === "true"
							? "skw"
							: undefined

				return [
					{
						kind: "fraction",
						...(type === undefined ? {} : { type }),
						numerator: this.argument(numerator, variant, next),
						denominator: this.argument(denominator, variant, next)
					}
				]
			}
			case "msqrt":
				return [{ kind: "radical", degree: null, base: this.row(this.children(node), variant, next) }]
			case "mroot": {
				const [base, index] = this.children(node)

				return [{ kind: "radical", degree: this.argument(index, variant, next), base: this.argument(base, variant, next) }]
			}
			case "msub":
			case "msup":
			case "msubsup": {
				const [base, first, second] = this.children(node)
				const script = (at: number | undefined): OmmlContent | null => (at === undefined ? null : this.node(at, variant, next))

				return [
					{
						kind: "script",
						base: this.argument(base, variant, next),
						sub: local === "msup" ? null : script(first),
						sup: local === "msub" ? null : script(local === "msup" ? first : second)
					}
				]
			}
			case "munder":
			case "mover": {
				const [base, mark] = this.children(node)

				return [this.scriptOver(local, this.argument(base, variant, next), mark, node, variant, next)]
			}
			case "munderover": {
				const [base, under, over] = this.children(node)
				const lower = this.scriptOver("munder", this.argument(base, variant, next), under, node, variant, next)

				return [this.scriptOver("mover", [lower], over, node, variant, next)]
			}
			case "mmultiscripts": {
				const parts = this.children(node)
				const split = parts.findIndex(part => this.local(part) === "mprescripts")
				const base = this.argument(parts[0], variant, next)
				const script = (at: number | undefined): OmmlContent | null =>
					at === undefined || this.local(at) === "none" ? null : this.node(at, variant, next)
				const post =
					split === 1 || parts.length < 3
						? base
						: [{ kind: "script" as const, base, sub: script(parts[1]), sup: script(parts[2]) }]

				if (split < 0) return post

				return [{ kind: "script", pre: true, base: post, sub: script(parts[split + 1]) ?? [], sup: script(parts[split + 2]) ?? [] }]
			}
			case "mtable":
				return [this.table(node, variant, next)]
			case "menclose":
				return [this.enclosed(node, this.row(this.children(node), variant, next))]
			default:
				// mphantom, maligngroup, malignmark, mglyph and what MathML 2 does not have: nothing drawn.
				return []
		}
	}
}

// The size a math element states for all of it: an mstyle's mathsize in points (hundredths), reached through the
// wrappers LibreOffice writes (semantics, a row of one).
function statedSize(reader: Reader, document: XmlDocument, root: number): number | undefined {
	let node = root

	for (let depth = 0; depth < 8; depth++) {
		const children = reader.children(node)
		const only = children.length === 1 || reader.local(node) === "semantics" ? children[0] : undefined

		if (only === undefined) return undefined

		if (reader.local(only) === "mstyle") {
			const match = /^\s*(\d+(?:\.\d+)?)\s*pt\s*$/u.exec(document.attribute(only, "mathsize") ?? "")

			if (match !== null) return Math.round(Number(match[1]) * 100)
		}

		node = only
	}

	return undefined
}

// A formula `document`'s content (its root a MathML math element) and the size it states; undefined when it is none
// or too large.
export function mathmlContent(document: XmlDocument): FormulaContent | undefined {
	const root = document.documentElement()

	const reader = new Reader(document)

	if (root < 0 || reader.local(root) !== "math") return undefined

	let content: OmmlContent

	try {
		content = reader.node(root, undefined, 0)
	} catch (error) {
		if (error instanceof Limit) return undefined

		throw error
	}

	if (content.length === 0) return undefined

	const size = statedSize(reader, document, root)

	return size === undefined ? { content } : { content, size }
}

// The formula `document` (its root a MathML math element) as an equation; undefined when it is none or too large.
export function mathmlFormula(document: XmlDocument): FormulaMath | undefined {
	const read = mathmlContent(document)

	if (read === undefined) return undefined

	let omml: string

	try {
		// A formula object stands on its own: a display equation, whatever its math element's display.
		omml = writeOmml(read.content, { display: true })
	} catch (error) {
		// Objects nested deeper than an equation is written.
		if (error instanceof RangeError) return undefined

		throw error
	}

	return read.size === undefined ? { omml } : { omml, size: read.size }
}

// LibreOffice Math's base size (settings.xml config item BaseFontHeight, in points) in hundredths of a point.
export function baseFontSize(document: XmlDocument): number | undefined {
	const count = document.count

	for (let node = 0; node < count; node++) {
		if (document.kinds[node] !== NodeKind.Element || document.localName(node) !== "config-item") continue
		if (document.attribute(node, "config:name") !== "BaseFontHeight") continue

		const points = Number.parseFloat(document.textContent(node))

		return Number.isFinite(points) && points > 0 && points <= 1000 ? Math.round(points * 100) : undefined
	}

	return undefined
}
