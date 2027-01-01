import { symbolTable, symbolText, type SymbolTable } from "../symbolFonts"

// Word stores a symbol font's characters as the codes only that font draws: private-use code points
// (U+F020..U+F0FF), or 0x20..0xFF as they are. docx-preview writes them as stored, into the `content` of a list
// level's marker and into the spans of text, so a device without the font shows an empty box or an unrelated letter.

const CODES = /[!-~\u00a1-\u00ff\uf020-\uf0ff]+/g

// Strings of a CSS value, and the parts of one: an escape, or codes (never a quote or a backslash of the string).
const CSS_STRINGS = /"(?:[^"\\]|\\[^])*"|'(?:[^'\\]|\\[^])*'/g
const CSS_STRING_PARTS = /\\(?:[\da-f]{1,6}\s?|[^])|[!#-&(-[\]-~\u00a1-\u00ff\uf020-\uf0ff]+/gi

// Phones have no glyph for many of the characters the tables map to. For the bullets, arrows, boxes and marks documents
// use: the closest one in the blocks every system has (arrows, geometric shapes, miscellaneous symbols, dingbats).
const COMMON_SHAPES: ReadonlyMap<string, string> = new Map(
	(
		[
			// Squares, diamonds and circles.
			[0x1f78f, 0x25a1],
			[0x1f790, 0x25a1],
			[0x1f78e, 0x25fb],
			[0x1f79f, 0x25c6],
			[0x1f799, 0x25c6],
			[0x1f786, 0x25cb],
			[0x1f788, 0x25cb],
			[0x1f53e, 0x25cb],
			[0x1f53f, 0x25cb],
			[0x1f78a, 0x25c9],
			[0x1f78b, 0x25ce],
			// Stars.
			[0x1f7c5, 0x2726],
			[0x1f7cb, 0x2736],
			[0x1f7cf, 0x2738],
			[0x1f7d3, 0x2739],
			// Arrowheads and triangles.
			[0x2b98, 0x25c4],
			[0x2b99, 0x25b2],
			[0x2b9a, 0x27a2],
			[0x2b9b, 0x25bc],
			[0x1f780, 0x25c2],
			[0x1f781, 0x25b4],
			[0x1f782, 0x25b8],
			[0x1f783, 0x25be],
			// Arrows, then heavy ones: left, up, right, down, then the diagonals.
			[0x1f868, 0x2190],
			[0x1f869, 0x2191],
			[0x1f86a, 0x2192],
			[0x1f86b, 0x2193],
			[0x1f86c, 0x2196],
			[0x1f86d, 0x2197],
			[0x1f86e, 0x2198],
			[0x1f86f, 0x2199],
			[0x1f878, 0x2b05],
			[0x1f879, 0x2b06],
			[0x1f87a, 0x27a1],
			[0x1f87b, 0x2b07],
			[0x1f87c, 0x2196],
			[0x1f87d, 0x2197],
			[0x1f87e, 0x2198],
			[0x1f87f, 0x2199],
			// Crosses and checks, bare and boxed.
			[0x1f5f4, 0x2717],
			[0x1f5f6, 0x2718],
			[0x1f5f8, 0x2713],
			[0x1f5f5, 0x2612],
			[0x1f5f7, 0x2612],
			[0x2bbd, 0x2612],
			[0x1f5f9, 0x2611]
		] as const
	).map(([mapped, shape]) => [String.fromCodePoint(mapped), String.fromCodePoint(shape)])
)

// Characters some systems draw as a coloured emoji unless a variation selector asks for text.
const EMOJI = /(?![#*\d])\p{Emoji}/gu

const FIRST_FAMILY = /^\s*(?:"([^"]*)"|'([^']*)'|([^,]*))\s*,?\s*/

const RUNS = ["symbol", "dings"].map(name => `[style*="${name}" i]`).join(", ")

function firstFamily(style: CSSStyleDeclaration): { name: string; rest: string } {
	const families = style.getPropertyValue("font-family")
	const match = FIRST_FAMILY.exec(families)

	return { name: match?.[1] ?? match?.[2] ?? match?.[3] ?? "", rest: families.slice(match?.[0].length ?? 0) }
}

function drawn(table: SymbolTable, codes: string): string {
	return symbolText(table, codes)
		.replace(/./gsu, character => COMMON_SHAPES.get(character) ?? character)
		.replace(EMOJI, "$&\ufe0e")
}

// The run's own text. docx-preview puts superscript and subscript text in one element more; any other child (a tab, a
// text box) has text of its own.
function convertRun(run: HTMLElement, table: SymbolTable): boolean {
	let converted = false

	for (const holder of [run, ...Array.from(run.children).filter(child => /^su[bp]$/i.test(child.tagName))]) {
		for (const node of holder.childNodes) {
			if (node.nodeType !== Node.TEXT_NODE) continue

			const text = node.nodeValue ?? ""
			const shown = text.replace(CODES, codes => drawn(table, codes))

			if (shown !== text) {
				node.nodeValue = shown
				converted = true
			}
		}
	}

	return converted
}

function convertMarker(style: CSSStyleDeclaration, table: SymbolTable): boolean {
	const content = style.getPropertyValue("content")
	const shown = content.replace(CSS_STRINGS, string => {
		const quote = string.charAt(0)
		const inner = string.slice(1, -1).replace(CSS_STRING_PARTS, part => (part.startsWith("\\") ? part : drawn(table, part)))

		return quote + inner + quote
	})

	if (shown === content) return false

	style.setProperty("content", shown)

	return true
}

/**
 * Shows the symbol-font characters of a document docx-preview rendered into `root` as Unicode characters, in the font of the
 * text around them. A font the document embeds, or one of no known table, keeps its codes.
 *
 * `root` must be connected, and its style elements final: their rules are changed in place, never as text, so a later
 * write to one loses this.
 */
export function showDocxSymbols(root: ParentNode): void {
	const styles: CSSStyleDeclaration[] = []
	const embedded = new Set<string>()

	for (const element of root.querySelectorAll("style")) {
		for (const rule of element.sheet?.cssRules ?? []) {
			if (rule instanceof CSSStyleRule) styles.push(rule.style)
			else if (rule instanceof CSSFontFaceRule) embedded.add(firstFamily(rule.style).name.toLowerCase())
		}
	}

	const show = (style: CSSStyleDeclaration, convert: (table: SymbolTable) => boolean): void => {
		const { name, rest } = firstFamily(style)
		const table = embedded.has(name.toLowerCase()) ? undefined : symbolTable(name)

		if (table === undefined || !convert(table)) return

		if (rest === "") style.removeProperty("font-family")
		else style.setProperty("font-family", rest)
	}

	for (const style of styles) show(style, table => convertMarker(style, table))

	for (const run of root.querySelectorAll<HTMLElement>(RUNS)) show(run.style, table => convertRun(run, table))
}
