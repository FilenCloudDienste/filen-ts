import { isTokenTag, type MathElement, type MathNode } from "../../math/index"

// An equation's text in reading order (the tokens' text, fractions and scripts written linearly), for its
// alternate description and for drawing it where a PDF cannot carry the math layout.

const MAX_LENGTH = 4096

// A large operator (∑, ∏, ∫), the base an n-ary's limits sit above and below.
function isLimitBase(node: MathNode | undefined): boolean {
	return node !== undefined && typeof node !== "string" && node.tag === "mo" && node.attributes?.largeop === true
}

// A row in parentheses or another fence already.
function isFenced(children: readonly MathNode[]): boolean {
	const first = children[0]
	const last = children[children.length - 1]

	if (children.length < 2 || typeof first !== "object" || typeof last !== "object" || first.tag !== "mo" || last.tag !== "mo")
		return false
	if (first.attributes?.fence === true && last.attributes?.fence === true) return true

	// Typed parentheses: the first one closes with the last.
	let depth = 0

	for (let k = 0; k < children.length; k++) {
		const child = children[k]
		const token = typeof child === "object" && child.tag === "mo" ? child.children[0] : undefined

		if (token === "(") depth++
		else if (token === ")") depth--

		if (depth <= 0) return k === children.length - 1 && token === ")"
	}

	return false
}

// Normal text (an mtext holds a whole run) that reads as one thing: a word or number, a single character, or text in
// parentheses.
const SINGLE_TEXT = /^(?:.|[\p{L}\p{M}\p{N}.'’′″‴]+|\([^()]*\))$/su

// Whether a script or its base reads as one thing as it is: a single token, a fence, a radical (written with its own
// parentheses).
function isSingle(node: MathNode): boolean {
	let at = node

	while (typeof at !== "string") {
		if (at.tag === "mtext") return SINGLE_TEXT.test(String(at.children[0]).trim())
		if (isTokenTag(at.tag) || at.tag === "msqrt" || at.tag === "mroot") return true
		if (at.tag !== "mrow" && at.tag !== "mstyle") return false

		const only = at.children[0]

		if (at.children.length !== 1 || only === undefined) return isFenced(at.children)

		at = only
	}

	return true
}

// Where a line split at an alignment point reads on without a space: at a relation, or behind an operator. Two values
// side by side (a case and its condition) do not.
const JOINS_BEFORE = /^\s*[=<>≤≥≠≈≡∼≃≅≪≫∝∈∉⊂⊆⊃⊇←→↔⇐⇒⇔]/u
const JOINS_AFTER = /[=<>≤≥≠≈≡∼≃≅≪≫∝∈∉⊂⊆⊃⊇←→↔⇐⇒⇔+\-−±∓×÷·⋅*/]\s*$/u

export function mathText(tree: MathElement): string {
	const out: string[] = []
	let length = 0

	const visit = (node: MathNode, depth: number): void => {
		if (length >= MAX_LENGTH || depth > 64) return

		if (typeof node === "string") {
			out.push(node)
			length += node.length

			return
		}

		if (isTokenTag(node.tag)) {
			for (const child of node.children) visit(child, depth + 1)

			return
		}

		const children = node.children
		const part = (index: number): void => {
			const child = children[index]

			if (child !== undefined) visit(child, depth + 1)
		}
		// Whether nothing but white space was written since `from`.
		const blank = (from: number): boolean => {
			for (let k = from; k < out.length; k++) if (/\S/.test(out[k] ?? "")) return false

			return true
		}
		// A script behind its mark, or a base (no mark), in parentheses unless it reads as one thing; nothing for an
		// empty one.
		const grouped = (child: MathNode | undefined, mark = ""): void => {
			if (child === undefined) return

			const at = out.length
			const single = isSingle(child)

			out.push(single ? mark : `${mark}(`)
			visit(child, depth + 1)

			if (blank(at + 1)) out.length = at
			else if (!single) out.push(")")
		}
		// Pairs of a subscript and a superscript.
		const scripts = (nodes: readonly MathNode[]): void => {
			for (let k = 0; k < nodes.length; k++) grouped(nodes[k], k % 2 === 0 ? "_" : "^")
		}

		switch (node.tag) {
			case "mfrac":
				out.push("(")
				part(0)
				out.push(")/(")
				part(1)
				out.push(")")

				return
			case "msup":
				grouped(children[0])
				grouped(children[1], "^")

				return
			case "msub":
			case "msubsup":
				grouped(children[0])
				scripts(children.slice(1))

				return
			case "mmultiscripts": {
				const split = children.findIndex(child => typeof child !== "string" && child.tag === "mprescripts")

				if (split >= 0) {
					// Linear format: the scripts before the base in parentheses of their own.
					const at = out.length

					out.push("(")
					scripts(children.slice(split + 1))

					if (out.length === at + 1) out.length = at
					else out.push(")")
				}

				grouped(children[0])
				scripts(children.slice(1, split < 0 ? undefined : split))

				return
			}
			case "mtable": {
				// Matrices, equation arrays and equations of several lines: a space between cells (the parts of an
				// aligned line only where they do not read on), "; " between rows.
				let rows = 0

				for (const line of children) {
					let cells = 0

					for (const cell of typeof line === "string" ? [line] : line.children) {
						const at = out.length

						out.push(cells > 0 ? " " : rows > 0 ? "; " : "")
						visit(cell, depth + 2)

						if (blank(at + 1)) {
							out.length = at

							continue
						}
						if (
							cells > 0 &&
							node.aligned === true &&
							(JOINS_AFTER.test(out[at - 1] ?? "") ||
								JOINS_BEFORE.test(out.slice(at + 1).find(piece => /\S/.test(piece)) ?? ""))
						)
							out[at] = ""

						cells++
					}

					if (cells > 0) rows++
				}

				return
			}
			case "msqrt":
				out.push("√(")
				for (const child of children) visit(child, depth + 1)
				out.push(")")

				return
			case "mroot":
				// Linear format: the degree, then the radicand.
				out.push("√(")
				part(1)
				out.push("&")
				part(0)
				out.push(")")

				return
			case "munder":
			case "mover":
			case "munderover":
				// Only an n-ary operator's limits read as scripts; accents, bars and group characters stay as written.
				if (!isLimitBase(children[0]) || node.attributes?.accent === true || node.attributes?.accentunder === true) break

				part(0)

				if (node.tag !== "mover") {
					out.push("_(")
					part(1)
					out.push(")")
				}

				if (node.tag !== "munder") {
					out.push("^(")
					part(node.tag === "mover" ? 1 : 2)
					out.push(")")
				}

				return
		}

		for (const child of children) visit(child, depth + 1)
	}

	visit(tree, 0)

	return out.join("").replace(/\s+/g, " ").trim().slice(0, MAX_LENGTH)
}
