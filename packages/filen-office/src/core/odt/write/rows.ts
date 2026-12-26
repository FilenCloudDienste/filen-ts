import { LIKE_LIMIT, showsText } from "./cells"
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

// Between the cells of what a row shows (RowKeys).
export const CELL_END = "\u0001"

// What tells a table's rows: all a row is (`row`), and what its cells show (`text`, "" for nothing).
export interface RowKeys {
	readonly count: number
	readonly row: (index: number) => string
	readonly text: (index: number) => string
}

export interface MovedRows {
	readonly partners: Int32Array
	readonly moved: Int32Array
	// Each source row's edited one by either (-1: none).
	readonly to: Int32Array
	// The edited rows of neither, those that show nothing left out.
	readonly added: readonly number[]
}

// The source rows of the rows an edit moved past others, as sorting does (-1: not one it moved), and `partners` (each
// edited row's source row, in order; -1: none) without those it was paired with instead. One paired with a row that shows
// something else is the row it is the same as, unless that leaves another without its partner; one with no partner is
// one without either that shows the same. A row that shows nothing is never one that moved. Where the table has more rows
// than before, it counts as a new row and gives up its partner to a row that is the same as that partner.
export function movedRows(partners: Int32Array, was: RowKeys, now: RowKeys): MovedRows {
	const moved = new Int32Array(partners.length).fill(-1)
	// The edited row each source row is paired with, and those that show something else than their partner.
	const holders = new Int32Array(was.count).fill(-1)
	const loose: number[] = []

	partners.forEach((source, index) => {
		if (source >= 0) holders[source] = index
		if (source >= 0 && (now.row(index) === was.row(source) || now.text(index) === was.text(source))) return
		if (now.text(index) !== "") loose.push(index)
	})

	if (loose.length === 0) return { partners, moved, to: holders, added: [] }

	const strays = new Set(loose)
	const isNew = (index: number): boolean => now.count > was.count && now.text(index) === ""
	const takers = new Int32Array(was.count).fill(-1)
	const take = (index: number, source: number): void => {
		moved[index] = source
		takers[source] = index
	}
	const open = (index: number): boolean => (moved[index] ?? -1) < 0
	const pair = (rows: readonly number[], sources: readonly number[], key: "row" | "text"): void => {
		const alike = new Map<string, number[]>()

		for (const source of sources) {
			const known = alike.get(was[key](source))

			if (known === undefined) alike.set(was[key](source), [source])
			else known.push(source)
		}

		for (const known of alike.values()) known.reverse()

		for (const index of rows) {
			const source = alike.get(now[key](index))?.pop()

			if (source !== undefined) take(index, source)
		}
	}
	// Changed as well: the same in half its cells, and in more than in those of its partner (`even`: or in as many).
	const pairChanged = (rows: readonly number[], sources: readonly number[], even = false): void => {
		if (rows.length * sources.length > LIKE_LIMIT) return

		for (const index of rows) {
			const partner = partners[index] ?? -1
			let best = -1
			let most = partner < 0 ? 0 : sharedCells(was.text(partner), now.text(index))

			for (const source of sources) {
				const share = (takers[source] ?? -1) >= 0 ? 0 : sharedCells(was.text(source), now.text(index))

				if (share >= 0.5 && (share > most || (even && best < 0 && share === most))) [best, most] = [source, share]
			}

			if (best >= 0) take(index, best)
		}
	}
	const free = Array.from({ length: was.count }, (_unused, source) => source).filter(source => {
		const holder = holders[source] ?? -1

		return (holder < 0 || strays.has(holder) || isNew(holder)) && was.text(source) !== ""
	})

	pair(loose, free, "row")

	if (!loose.every(open)) pairChanged(loose.filter(open), free)

	// Another row is the partner of one of these: the source no row has that is as much like it, before that other gives
	// it up.
	const robbed = loose.filter(index => open(index) && (takers[partners[index] ?? -1] ?? -1) >= 0)

	if (robbed.length > 0) {
		const unused = free.filter(source => (holders[source] ?? -1) < 0 || !open(holders[source] ?? -1))

		pairChanged(robbed, unused, true)
	}

	// The row that gives up its partner has a source of its own, else it keeps it, and so on.
	for (const first of loose) {
		for (let index = first; index >= 0 && !open(index);) {
			const holder = holders[moved[index] ?? -1] ?? -1

			if (holder < 0 || !open(holder) || isNew(holder)) break

			takers[moved[index] ?? -1] = -1
			moved[index] = -1
			index = takers[partners[index] ?? -1] ?? -1
		}
	}

	const kept = partners.map((source, index) => (open(index) && (takers[source] ?? -1) < 0 ? source : -1))
	const used = new Set([...kept, ...moved])
	const left = free.filter(source => !used.has(source))
	const alone = (index: number): boolean => open(index) && (kept[index] ?? -1) < 0

	pair(loose.filter(alone), left, "text")
	pairChanged(loose.filter(alone), left)

	const to = new Int32Array(was.count).fill(-1)

	kept.forEach((source, index) => {
		const from = source < 0 ? (moved[index] ?? -1) : source

		if (from >= 0) to[from] = index
	})

	return { partners: kept, moved, to, added: loose.filter(alone) }
}

// Where a table's rows went, for the formulas naming them.
export interface RowPlaces {
	// Each source row's edited one (-1: none).
	readonly to: readonly number[]
	// Those of one row and of the rows from one to another (undefined: gone, or no longer together); none where all rows
	// are where they were.
	readonly row?: (index: number) => number | undefined
	readonly span?: (first: number, last: number) => readonly [number, number] | undefined
}

// A row without a partner is the one after the row before it, where that has none either.
export function rowPlaces(rows: MovedRows): RowPlaces {
	const to = [...rows.to]
	const from = new Int32Array(rows.partners.length).fill(-1)

	to.forEach((at, source) => {
		if (at >= 0) from[at] = source
	})
	to.forEach((at, source) => {
		const before = source === 0 ? -1 : (to[source - 1] ?? -1)

		if (at >= 0 || (source > 0 && before < 0) || from[before + 1] !== -1) return

		to[source] = before + 1
		from[before + 1] = source
	})

	if (to.every((at, source) => at === source)) return { to }

	const added = rows.added.filter(at => from[at] === -1)

	return {
		to,
		row: index => to[index],
		span: (first, last) => {
			const kept = to.slice(first, last + 1).filter(at => at >= 0)

			if (last >= to.length || kept.length === 0) return undefined

			const low = kept.reduce((least, at) => Math.min(least, at))
			const high = kept.reduce((most, at) => Math.max(most, at))

			// One missing may be a new row, which matters where it may have been past the others.
			if (kept.length <= last - first && (low !== to[first] || high !== to[last]) && added.some(at => at < low || at > high))
				return undefined

			// No other row of the source among them.
			for (let at = low; at <= high; at++) {
				const source = from[at] ?? -1

				if (source >= 0 && (source < first || source > last)) return undefined
			}

			return [low, high]
		}
	}
}

// How many of two rows' cells show the same in the same place, of those that show anything.
function sharedCells(was: string, now: string): number {
	const cells = was.split(CELL_END)
	const others = now.split(CELL_END)
	const shown = cells.filter((cell, k) => showsText(cell) || showsText(others[k] ?? ""))

	return cells.length === others.length && shown.length > 0
		? cells.filter((cell, k) => cell === others[k] && showsText(cell)).length / shown.length
		: 0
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
