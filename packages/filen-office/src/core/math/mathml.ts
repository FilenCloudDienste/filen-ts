import { writeOmml, type OmmlContent, type OmmlNode, type OmmlScript, type OmmlStyle } from "./ommlWriter"
import { Namespaces, NodeKind, type XmlDocument } from "../xml/index"

// A formula object's MathML (ODF 1.3 Part 3 §16: "Object N/content.xml" holding a MathML 2 math element, as
// LibreOffice Math writes it) read as Office Math, the form slide equations are held in: tokens as runs, the
// layout schemata (fractions, radicals, scripts, under and over scripts, tables) as their Office Math objects, an
// operator with limits as an n-ary, fenced rows as delimiters. What has no Office Math form (a phantom, an alignment
// mark) is left out. Elements nested past MAX_DEPTH or more than MAX_ELEMENTS of them are no equation (the object
// keeps its replacement picture).

const MATHML = "http://www.w3.org/1998/Math/MathML"
const MAX_DEPTH = 64
const MAX_ELEMENTS = 20_000

const NARY: ReadonlySet<string> = new Set([..."∑∏∐∫∬∭∮∯∰∱∲∳⋀⋁⋂⋃⨀⨁⨂⨄⨆⨌"])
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

class Limit extends Error {}

class Reader {
	private elements = 0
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
		return this.document.textContent(node).replace(/\s+/gu, " ").trim()
	}

	// One child as content (an argument of a schema).
	argument(node: number | undefined, variant: string | undefined, depth: number): OmmlContent {
		return node === undefined ? [] : this.node(node, variant, depth)
	}

	// A row of elements; an n-ary takes the element after it as its body, a function name the one after its
	// application operator.
	row(nodes: readonly number[], variant: string | undefined, depth: number): OmmlContent {
		const out: OmmlNode[] = []

		for (let k = 0; k < nodes.length; k++) {
			const node = nodes[k] as number
			const nary = this.nary(node, variant, depth)

			if (nary !== undefined) {
				const body = nodes[k + 1]

				if (body !== undefined) k++

				out.push({ ...nary, base: this.argument(body, variant, depth) })

				continue
			}

			const next = nodes[k + 1]

			if (next !== undefined && this.local(next) === "mo" && this.token(next) === FUNCTION_APPLICATION) {
				const argument = nodes[k + 2]

				out.push({ kind: "function", name: this.node(node, variant, depth), base: this.argument(argument, variant, depth) })
				k += argument === undefined ? 1 : 2

				continue
			}

			for (const item of this.node(node, variant, depth)) out.push(item)
		}

		return out
	}

	// An operator with limits (or none) that is an n-ary: its operator and limits, its body still to come.
	private nary(node: number, variant: string | undefined, depth: number): Extract<OmmlNode, { kind: "nary" }> | undefined {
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
		if (kind === "mtext" || kind === "ms") return [{ kind: "run", text: kind === "ms" ? `"${text}"` : text, normal: true }]

		const look = variant === undefined ? undefined : VARIANTS[variant]
		const letters = /\p{L}/u.test(text)
		// A name of several letters (and an operator spelled in letters) is upright in MathML, italic in a math run.
		const upright = look === undefined && letters && (kind === "mo" || (kind === "mi" && [...text].length > 1))
		const style = look?.style ?? (upright ? "p" : undefined)

		return [
			{
				kind: "run",
				text,
				...(style === undefined ? {} : { style }),
				...(look?.script === undefined ? {} : { script: look.script })
			}
		]
	}

	// A row fenced by operators (a delimiter): its fences, separators and items.
	private fenced(parts: readonly number[], variant: string | undefined, depth: number): OmmlNode | undefined {
		const first = parts[0]
		const last = parts[parts.length - 1]
		const fence = (at: number | undefined, form: string): boolean =>
			at !== undefined &&
			this.local(at) === "mo" &&
			(this.attribute(at, "fence") === "true" || this.attribute(at, "form") === form) &&
			this.attribute(at, "separator") !== "true" &&
			isChar(this.token(at))

		if (parts.length < 2 || !fence(first, "prefix") || !fence(last, "postfix")) return undefined

		const items: OmmlContent[] = []
		let separator: string | undefined
		let item: number[] = []

		for (const part of parts.slice(1, -1)) {
			if (this.local(part) === "mo" && this.attribute(part, "separator") === "true") {
				// A separator of several characters has no delimiter form: the row is read as it is written.
				if (!isChar(this.token(part))) return undefined

				separator ??= this.token(part)
				items.push(this.row(item, variant, depth))
				item = []
			} else {
				item.push(part)
			}
		}

		items.push(this.row(item, variant, depth))

		return {
			kind: "delimiter",
			open: this.token(first as number),
			close: this.token(last as number),
			...(separator === undefined ? {} : { separator }),
			items
		}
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
			if (accent && over) return { kind: "accent", character, base }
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

				if (isChar(open) && isChar(close))
					return [
						{
							kind: "delimiter",
							open,
							close,
							...(separators[0] === undefined ? { separator: "" } : { separator: separators[0] }),
							items
						}
					]

				// Fences of several characters have no delimiter form: written out as operators around the items.
				const out: OmmlNode[] = [...this.run(open, variant, "mo")]

				for (const [k, content] of items.entries()) {
					if (k > 0)
						for (const item of this.run(separators[Math.min(k - 1, separators.length - 1)] ?? "", variant, "mo")) out.push(item)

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
				return [
					{
						kind: "matrix",
						rows: this.children(node)
							.filter(row => this.local(row) === "mtr" || this.local(row) === "mlabeledtr")
							.map(row => {
								const cells = this.children(row).filter(cell => this.local(cell) === "mtd")

								return (this.local(row) === "mlabeledtr" ? cells.slice(1) : cells).map(cell =>
									this.row(this.children(cell), variant, next)
								)
							})
					}
				]
			case "menclose":
				return [{ kind: "borderBox", base: this.row(this.children(node), variant, next) }]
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
