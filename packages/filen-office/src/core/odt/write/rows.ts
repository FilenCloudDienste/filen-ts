import type { UnitTree } from "./plan"

// Where a table's edited rows go among its source's (Part 3 §9.1.3 table:table-row, §9.1.6 table:table-header-rows): a
// row's repetition as header is the element it sits in, so a new row goes inside or outside that, and where the header
// rows change the element's bounds move.

export interface SourceRow {
	readonly node: number
	// table:number-rows-repeated.
	readonly repeat: number
	// The table:table-header-rows it is in (-1: none).
	readonly header: number
}

export interface TableRows {
	readonly sources: readonly SourceRow[]
	// Each translated row's source row (an index into `sources`: a repeated row is several translated ones).
	readonly rowOf: readonly number[]
	// For each edited row the translated row it is written from (-1: a new one), in order.
	readonly partners: Int32Array
	// Whether each edited row is that row unchanged.
	readonly kept: Uint8Array
	// Whether each edited row is a header row.
	readonly headers: readonly boolean[]
}

const ROW_ELEMENTS: ReadonlySet<string> = new Set(["table-header-rows", "table-rows", "table-row-group"])

// The elements around a row in its table, innermost first.
function elementsAround({ document }: UnitTree, row: number): number[] {
	const out: number[] = []

	for (let at = document.parent(row); at >= 0 && ROW_ELEMENTS.has(document.localName(at)); at = document.parent(at)) out.push(at)

	return out
}

interface Span {
	readonly start: number
	readonly end: number
}

export interface PlacedRows {
	// Each edited row's place: its source row's span, or an empty one where it is written new, with what goes before and
	// after it there.
	readonly rows: readonly (Span & { readonly before: string; readonly after: string })[]
	// What goes: rows and the tags of elements holding them (spans in the unit's document), and tags put beside kept rows.
	readonly replacements: readonly (Span & { readonly text: string })[]
}

// The places of a table's edited rows. `moved`: the source's one header element taken off, and one put around the rows
// that are header rows now; else each header element stays. Undefined where the rows have no such place.
export function placeRows(tree: UnitTree, table: TableRows, moved: boolean): PlacedRows | undefined {
	const { document } = tree
	const { sources, rowOf, partners, headers } = table
	const count = sources.length
	const spanOf = (node: number): Span => ({ start: document.start(node), end: document.end(node) })
	const source = (index: number): SourceRow => sources[index] ?? { node: -1, repeat: 1, header: -1 }

	if (count === 0) return undefined

	// Source rows an edited one is written in.
	const kept = new Uint8Array(count)
	const inPlace = headers.map((_header, row) => rowOf[partners[row] ?? -1] ?? -1)

	// A repeated row's copies are kept together, or each is written anew.
	inPlace.forEach((index, row) => {
		if (index >= 0 && (source(index).repeat === 1 || table.kept[row] === 1)) kept[index] = 1
	})

	const leading = headers.indexOf(false) < 0 ? headers.length : headers.indexOf(false)
	const containers = [...new Set(sources.map(row => row.header).filter(node => node >= 0))]
	const replacements: (Span & { text: string })[] = []
	const unwrapped = new Set<number>()
	// An element's tags taken off, its rows left.
	const unwrap = (node: number): void => {
		const { start, end } = spanOf(node)

		unwrapped.add(node)
		replacements.push({ start, end: document.contentStart(node), text: "" })
		replacements.push({ start: document.contentEnd(node), end, text: "" })
	}

	if (moved) {
		const parent = document.parent(source(0).header >= 0 ? source(0).header : source(0).node)
		let last = 0

		sources.forEach((row, index) => {
			if (row.header >= 0) last = index
		})
		inPlace.forEach((index, row) => {
			if (row < leading) last = Math.max(last, index)
		})

		// Header rows only at the top, and all those concerned in one element that takes both.
		if (headers.includes(true, leading) || containers.length > 1 || document.localName(parent) === "table-rows") return undefined
		if (containers.length === 1 && source(0).header < 0) return undefined

		for (let index = 0; index <= last; index++) {
			const row = source(index)

			if (document.parent(row.header >= 0 ? row.header : row.node) !== parent) return undefined
		}

		for (const container of containers) unwrap(container)

		// Rows out of it stand beside the others: all of them in a table:table-rows, or none.
		for (const node of new Set(sources.map(row => document.parent(row.node))))
			if (document.localName(node) === "table-rows" && document.parent(node) === parent) unwrap(node)
	}

	const tag = containers[0] === undefined ? undefined : document.name(containers[0])
	const prefix = document.prefix(source(0).node)
	const name = tag ?? `${prefix === "" ? "" : `${prefix}:`}table-header-rows`
	const placed: (Span & { before: string; after: string })[] = []
	// Elements a new row went into.
	const taken = new Set<number>()
	let previous = -1

	for (const [row, header] of headers.entries()) {
		const index = inPlace[row] ?? -1
		const before = moved && leading > 0 && row === 0 ? `<${name}>` : ""
		const after = moved && leading > 0 && row === leading - 1 ? `</${name}>` : ""

		if (index >= 0 && kept[index] === 1) {
			const span = spanOf(source(index).node)

			if (!moved && source(index).header >= 0 !== header) return undefined
			if (before !== "") replacements.push({ start: span.start, end: span.start, text: before })
			if (after !== "") replacements.push({ start: span.end, end: span.end, text: after })

			placed.push({ ...span, before: "", after: "" })
			previous = index

			continue
		}

		const container = previous < 0 ? source(0).header : source(previous).header
		let beside = source(Math.max(0, previous)).node
		let at = previous < 0 ? document.start(beside) : document.end(beside)

		if (!moved && header) {
			// Beside the header rows, never after others.
			if (container < 0) return undefined
		} else if (!moved && container >= 0) {
			// Past the header rows: before the first other row, else after their element.
			for (let next = previous + 1; next < count; next++) if (source(next).header === container && kept[next] === 1) return undefined

			const next = sources.findIndex((item, k) => k > previous && item.header !== container)

			at = next < 0 ? document.end(container) : document.start(source(next).node)
			beside = next < 0 ? container : source(next).node
		}

		for (const node of elementsAround(tree, beside)) taken.add(node)

		placed.push({ start: at, end: at, before, after })
	}

	// Rows gone: one by one, or with the outermost element where none is left in it.
	const around = sources.map(row => elementsAround(tree, row.node))
	const gone = new Set<number>()

	around.forEach((elements, index) => {
		if (kept[index] === 1) for (const node of elements) taken.add(node)
	})
	around.forEach((elements, index) => {
		if (kept[index] === 0) gone.add(elements.findLast(node => !taken.has(node) && !unwrapped.has(node)) ?? source(index).node)
	})

	for (const node of gone) replacements.push({ ...spanOf(node), text: "" })

	return { rows: placed, replacements }
}
