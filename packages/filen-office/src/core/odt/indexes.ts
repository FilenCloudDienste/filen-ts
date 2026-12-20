// Tables of contents, of illustrations and of tables (Part 3 §8.3 to §8.5) as the TOC field (ECMA-376 Part 1
// §17.16.5.68) that builds the same entries, so the editor can update them: outline levels as \o and \u, source
// styles as \t, caption sequences as \c, links as \h, levels without page numbers as \n. undefined for an index
// whose definition no TOC field expresses (chapter scope, entries from index marks or object names, a caption
// reference other than the whole caption).

export interface IndexSourceReader {
	readonly name: (node: number) => string
	readonly attributes: (node: number) => ReadonlyMap<string, string>
	readonly children: (node: number) => Iterable<number>
	// The paragraph style name WordprocessingML gives an ODF paragraph style, undefined for none.
	readonly styleName: (odfName: string) => string | undefined
	// Whether the document holds table of contents marks (text:toc-mark...), which \o and \u do not collect.
	readonly hasTocMarks: () => boolean
}

const SOURCES: Readonly<Record<string, string>> = {
	"text:table-of-content": "text:table-of-content-source",
	"text:illustration-index": "text:illustration-index-source",
	"text:table-index": "text:table-index-source"
}

const TEMPLATES = new Set([
	"text:table-of-content-entry-template",
	"text:illustration-index-entry-template",
	"text:table-index-entry-template"
])

function flag(value: string | undefined, fallback: boolean): boolean {
	return value === undefined ? fallback : value === "true"
}

// A field argument quoted (§17.16.1): a quote or backslash escaped.
function quoted(value: string): string {
	return `"${value.replace(/["\\]/gu, "\\$&")}"`
}

export function indexInstruction(reader: IndexSourceReader, index: number): string | undefined {
	const sourceName = SOURCES[reader.name(index)]

	if (sourceName === undefined) return undefined

	let source = -1

	for (const child of reader.children(index)) if (reader.name(child) === sourceName) source = child

	if (source < 0) return undefined

	const attributes = reader.attributes(source)

	if ((attributes.get("text:index-scope") ?? "document") !== "document") return undefined

	let links = false
	const unnumbered = new Set<number>()
	const styles: string[] = []

	for (const child of reader.children(source)) {
		const name = reader.name(child)

		if (TEMPLATES.has(name)) {
			const level = Number(reader.attributes(child).get("text:outline-level") ?? "1")
			let page = false

			for (const part of reader.children(child)) {
				const partName = reader.name(part)

				if (partName === "text:index-entry-link-start") links = true
				else if (partName === "text:index-entry-page-number") page = true
			}

			if (!page && Number.isInteger(level) && level >= 1 && level <= 9) unnumbered.add(level)
		} else if (name === "text:index-source-styles") {
			const level = Number(reader.attributes(child).get("text:outline-level") ?? "")

			if (!Number.isInteger(level) || level < 1 || level > 9) return undefined

			for (const style of reader.children(child)) {
				if (reader.name(style) !== "text:index-source-style") continue

				const styleName = reader.styleName(reader.attributes(style).get("text:style-name") ?? "")

				// \t separates names and levels by "," or ";", and reads a name of digits only as a level (an empty one as none).
				if (styleName === undefined || /[,;"]/u.test(styleName) || /^\d*$/u.test(styleName.trim())) return undefined

				styles.push(`${styleName},${String(level)}`)
			}
		}
	}

	if (sourceName !== "text:table-of-content-source") {
		const sequence = attributes.get("text:caption-sequence-name")

		if (!flag(attributes.get("text:use-caption"), true) || sequence === undefined || sequence === "") return undefined
		if ((attributes.get("text:caption-sequence-format") ?? "text") !== "text") return undefined

		// Caption entries are all of level 1: an entry template without a page number omits it for them.
		return ` TOC${links ? " \\h" : ""} \\z \\c ${quoted(sequence)}${unnumbered.size > 0 ? ' \\n "1-1"' : ""} `
	}

	const outline = flag(attributes.get("text:use-outline-level"), true)
	const sourceStyles = flag(attributes.get("text:use-index-source-styles"), false) && styles.length > 0

	if (flag(attributes.get("text:use-index-marks"), true) && reader.hasTocMarks()) return undefined
	if (!outline && !sourceStyles) return undefined

	const levels = Math.min(9, Math.max(1, Number(attributes.get("text:outline-level") ?? "10") || 10))
	let omit = ""

	if (unnumbered.size > 0) {
		const sorted = [...unnumbered].filter(level => level <= levels).sort((a, b) => a - b)
		const from = sorted[0]
		const to = sorted[sorted.length - 1]

		if (from !== undefined && to !== undefined) {
			// \n takes one range of levels.
			if (to - from + 1 !== sorted.length) return undefined

			omit = ` \\n "${String(from)}-${String(to)}"`
		}
	}

	return (
		" TOC" +
		(outline ? ` \\o "1-${String(levels)}"` : "") +
		(links ? " \\h" : "") +
		" \\z" +
		(outline ? " \\u" : "") +
		(sourceStyles ? ` \\t ${quoted(styles.join(","))}` : "") +
		omit +
		" "
	)
}
