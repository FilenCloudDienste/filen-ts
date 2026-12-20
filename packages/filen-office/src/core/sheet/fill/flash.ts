import type { SheetRange } from "../protocol"

// Flash Fill (Excel's Data > Flash Fill, Ctrl+E): a column's typed examples read as a pattern over the texts beside
// them, and the column's empty cells filled by it. A pattern is a run of parts, each a fixed text or a piece of one
// source column's text: whole, a run of its words, numbers, alphanumeric or non-space tokens (counted from either
// end), or one token's first character, as typed or in lower, upper or proper case. The pattern taken is the
// cheapest one every example agrees with: pieces before fixed text, letters and digits typed as fixed text costing
// the most, so "John Smith" → "J. Smith" reads as an initial, ". " and the last word.

declare module "../protocol" {
	interface SheetCommandMap {
		// The empty cells of column `col` inside `range` (the data around the active cell) filled by the pattern its
		// filled cells make of the range's other columns. Refused (noPattern) when they make none.
		"fill.flash": { readonly sheet: SheetId; readonly range: SheetRange; readonly col: number }
	}

	interface SheetRefusalReasons {
		// Flash Fill found no pattern in the examples.
		noPattern: true
	}
}

type TokenClass = 0 | 1 | 2 | 3
type Casing = 0 | 1 | 2 | 3

// Letters, digits, letters and digits, anything but white space.
const TOKEN_PATTERNS: readonly RegExp[] = [/\p{L}+/gu, /\p{N}+/gu, /[\p{L}\p{N}]+/gu, /\S+/gu]
const CASINGS: readonly Casing[] = [0, 1, 2, 3]

// Past these, a text is not read for a pattern (the search grows with both).
const FLASH_MAX_TEXT = 256
const MAX_TOKENS = 24
// The pattern search's states, at most: a pattern needing more is not found.
const MAX_STATES = 200_000

interface Token {
	readonly start: number
	readonly end: number
}

// A piece of a source text: whole (`kind` 0), tokens `from` to `to` of a class (1; negative counts from the end, -1
// the last), or one token's first character (2).
interface FlashPiece {
	readonly col: number
	readonly kind: 0 | 1 | 2
	readonly cls: TokenClass
	readonly from: number
	readonly to: number
	readonly casing: Casing
}

type FlashPart = { readonly text: string } | { readonly piece: FlashPiece }

interface FlashExample {
	// The source texts, by source column.
	readonly inputs: readonly string[]
	readonly output: string
}

function tokensOf(text: string, cls: TokenClass, cache: Map<string, Token[]>): Token[] {
	const key = `${String(cls)}\u0000${text}`
	let found = cache.get(key)

	if (found === undefined) {
		found = []

		for (const match of text.matchAll(TOKEN_PATTERNS[cls] as RegExp)) {
			found.push({ start: match.index, end: match.index + match[0].length })

			if (found.length > MAX_TOKENS) break
		}

		cache.set(key, found)
	}

	return found
}

function cased(text: string, casing: Casing): string {
	switch (casing) {
		case 0:
			return text
		case 1:
			return text.toLowerCase()
		case 2:
			return text.toUpperCase()
		case 3:
			return text
				.toLowerCase()
				.replace(/(^|[^\p{L}\p{N}'])(\p{L})/gu, (_, before: string, letter: string) => before + letter.toUpperCase())
	}
}

// The whole character (code point) at `start`: an astral one is a surrogate pair, never split.
function charAt(text: string, start: number): string {
	const code = text.codePointAt(start)

	return code === undefined ? "" : text.slice(start, start + (code > 0xffff ? 2 : 1))
}

function at(tokens: readonly Token[], index: number): Token | undefined {
	return tokens[index < 0 ? tokens.length + index : index]
}

// The piece's text out of `inputs`, or null where it has none (too few tokens).
function pieceText(piece: FlashPiece, inputs: readonly string[], cache: Map<string, Token[]> = new Map()): string | null {
	const text = inputs[piece.col] ?? ""

	if (piece.kind === 0) return text === "" ? null : cased(text, piece.casing)

	const tokens = tokensOf(text, piece.cls, cache)

	if (tokens.length > MAX_TOKENS) return null

	const first = at(tokens, piece.from)

	if (first === undefined) return null
	if (piece.kind === 2) return cased(charAt(text, first.start), piece.casing)

	const last = at(tokens, piece.to)

	if (last === undefined || last.end < first.start) return null

	return cased(text.slice(first.start, last.end), piece.casing)
}

// The pattern's text for one row, or null where a piece has none.
export function applyFlash(parts: readonly FlashPart[], inputs: readonly string[], cache: Map<string, Token[]> = new Map()): string | null {
	let out = ""

	for (const part of parts) {
		if ("text" in part) {
			out += part.text

			continue
		}

		const text = pieceText(part.piece, inputs, cache)

		if (text === null) return null

		out += text
	}

	return out
}

function isWordChar(char: string): boolean {
	return /[\p{L}\p{N}]/u.test(char)
}

function charCost(char: string): number {
	return isWordChar(char) ? 2 : 0.5
}

function indexCost(index: number): number {
	return index === 0 || index === -1 ? 0 : 0.1 * Math.min(Math.abs(index), Math.abs(index + 1))
}

// The most pieces read off the lead example's texts (those writing some stretch of its output), the most piece
// placements on its output, and the most part trials the search makes: past any of them no pattern is found.
const MAX_CANDIDATES = 50_000
const MAX_EDGES = 100_000
const MAX_STEPS = 1_000_000

// What is left of the limits above and MAX_STATES. One budget is spent by every search one fill makes (each round
// over a growing set of examples, and the retry without a header), so the fill as a whole stays within them.
interface FlashBudget {
	candidates: number
	edges: number
	states: number
	steps: number
}

function flashBudget(): FlashBudget {
	return { candidates: MAX_CANDIDATES, edges: MAX_EDGES, states: MAX_STATES, steps: MAX_STEPS }
}

type PieceShape = Omit<FlashPiece, "casing">

// The pieces a search can take, read once off the lead example (the first): every piece of its texts whose text the
// lead's output holds somewhere, ignoring case, with its cost. Each other example's texts for them are read once too,
// and kept across searches over a growing set of examples.
interface FlashContext {
	readonly lead: FlashExample
	readonly pieces: readonly PieceShape[]
	readonly costs: readonly number[]
	readonly texts: Map<FlashExample, ExampleTexts>
}

interface ExampleTexts {
	// Each piece's uncased text in the example, null where it has none or its output never holds it (ignoring case).
	readonly raws: readonly (string | null)[]
}

function tokenSets(text: string): Token[][] | null {
	if (text === "" || text.length > FLASH_MAX_TEXT) return null

	return TOKEN_PATTERNS.map((_, cls) => {
		const found: Token[] = []

		for (const match of text.matchAll(TOKEN_PATTERNS[cls] as RegExp)) {
			found.push({ start: match.index, end: match.index + match[0].length })

			if (found.length > MAX_TOKENS) break
		}

		return found
	})
}

// The piece's uncased text in `text` (tokenized as `sets`), or null where it has none.
function rawOf(piece: PieceShape, text: string, sets: Token[][]): string | null {
	if (piece.kind === 0) return text

	const tokens = sets[piece.cls] as Token[]

	if (tokens.length > MAX_TOKENS) return null

	const first = at(tokens, piece.from)

	if (first === undefined) return null
	if (piece.kind === 2) return charAt(text, first.start)

	const last = at(tokens, piece.to)

	return last === undefined || last.end < first.start ? null : text.slice(first.start, last.end)
}

function flashContext(lead: FlashExample, budget: FlashBudget): FlashContext | null {
	const lowerOutput = lead.output.toLowerCase()
	const pieces: PieceShape[] = []
	const costs: number[] = []
	const holds = new Map<string, boolean>()
	// Whether the lead's output holds `raw`, ignoring case: many pieces share a text.
	const held = (raw: string): boolean => {
		let found = holds.get(raw)

		if (found === undefined) {
			found = lowerOutput.includes(raw.toLowerCase())
			holds.set(raw, found)
		}

		return found
	}
	const add = (piece: PieceShape, cost: number): boolean => {
		pieces.push(piece)
		costs.push(cost)

		return --budget.candidates >= 0
	}

	for (let col = 0; col < lead.inputs.length; col++) {
		const text = lead.inputs[col] ?? ""
		const sets = tokenSets(text)

		if (sets === null) continue
		if (held(text) && !add({ col, kind: 0, cls: 0, from: 0, to: 0 }, 1)) return null

		for (const cls of [0, 1, 2, 3] as const) {
			const tokens = sets[cls] as Token[]
			const count = tokens.length

			if (count > MAX_TOKENS) continue

			for (let i = 0; i < count; i++) {
				const first = tokens[i] as Token

				if (held(charAt(text, first.start)))
					for (const from of [i, i - count])
						if (!add({ col, kind: 2, cls, from, to: from }, 1.2 + indexCost(from) + cls * 0.01)) return null

				for (let j = i; j < count; j++) {
					// A longer run from the same token is held only where this one is.
					if (!held(text.slice(first.start, (tokens[j] as Token).end))) break

					const base = 1 + (j > i ? 0.05 : 0) + cls * 0.01

					for (const from of [i, i - count])
						for (const to of [j, j - count])
							if (!add({ col, kind: 1, cls, from, to }, base + indexCost(from) + indexCost(to))) return null
				}
			}
		}
	}

	return { lead, pieces, costs, texts: new Map() }
}

function textsOf(context: FlashContext, example: FlashExample, budget: FlashBudget): ExampleTexts | null {
	const known = context.texts.get(example)

	if (known !== undefined) return known
	if ((budget.steps -= context.pieces.length) < 0) return null

	const lowerOutput = example.output.toLowerCase()
	const sets = example.inputs.map(tokenSets)
	const raws = context.pieces.map(piece => {
		const text = example.inputs[piece.col] ?? ""
		const tokens = sets[piece.col]
		const raw = tokens === null || tokens === undefined ? null : rawOf(piece, text, tokens)

		return raw !== null && lowerOutput.includes(raw.toLowerCase()) ? raw : null
	})
	const made = { raws }

	context.texts.set(example, made)

	return made
}

interface Open {
	readonly cost: number
	readonly state: number[]
	readonly parts: FlashPart[]
}

// The cheapest pattern every example agrees with, or null: a search over the examples' positions together, each
// step a part all of them can take where they stand. The search grows with the examples it is given: flashWrites
// gives it a few.
export function flashPattern(examples: readonly FlashExample[]): FlashPart[] | null {
	const lead = examples[0]
	const budget = flashBudget()
	const context = lead === undefined ? null : flashContext(lead, budget)

	return context === null ? null : search(context, examples, budget)
}

function search(context: FlashContext, examples: readonly FlashExample[], budget: FlashBudget): FlashPart[] | null {
	if (examples.some(example => example.output === "" || example.output.length > FLASH_MAX_TEXT)) return null

	const lead = context.lead
	const outputs = examples.map(example => example.output)
	const exampleRaws: (readonly (string | null)[])[] = []

	for (const example of examples) {
		const texts = textsOf(context, example, budget)

		if (texts === null) return null

		exampleRaws.push(texts.raws)
	}
	// Pieces whose texts are the same in every example are one to the search: the cheapest stands for them.
	const ids = new Map<string, number>()
	const kept = new Map<string, number>()
	const chosen: number[] = []

	for (let piece = 0; piece < context.pieces.length; piece++) {
		let signature = ""
		let usable = true

		for (const raws of exampleRaws) {
			const raw = raws[piece]

			if (raw === null || raw === undefined) {
				usable = false

				break
			}

			let id = ids.get(raw)

			if (id === undefined) {
				id = ids.size
				ids.set(raw, id)
			}

			signature += `${String(id)},`
		}

		if (!usable) continue

		const other = kept.get(signature)

		if (other === undefined) {
			kept.set(signature, chosen.length)
			chosen.push(piece)
		} else if ((context.costs[piece] ?? 0) < (context.costs[chosen[other] as number] ?? 0)) chosen[other] = piece
	}

	// The chosen pieces' placements on the lead's output, by start: piece index × 4 + casing.
	const leadRaws = exampleRaws[0] as readonly (string | null)[]
	const leadOutput = lead.output
	const lowerLead = leadOutput.toLowerCase()
	const byStart: number[][] = Array.from({ length: leadOutput.length }, () => [])

	for (let index = 0; index < chosen.length; index++) {
		const raw = leadRaws[chosen[index] as number] as string
		const lower = raw.toLowerCase()

		for (let start = lowerLead.indexOf(lower); start >= 0; start = lowerLead.indexOf(lower, start + 1)) {
			const stretch = leadOutput.slice(start, start + raw.length)

			for (const casing of CASINGS) {
				if (cased(raw, casing) !== stretch) continue
				if (--budget.edges < 0) return null

				byStart[start]?.push(index * 4 + casing)
			}
		}
	}

	// Each example's cased piece texts, made as the search first needs them.
	const casedTexts: (string | undefined)[][] = examples.map(() => [])
	const casedText = (k: number, index: number, casing: Casing): string => {
		const slot = index * 4 + casing
		const row = casedTexts[k] as (string | undefined)[]
		let text = row[slot]

		if (text === undefined) {
			text = cased((exampleRaws[k] as readonly (string | null)[])[chosen[index] as number] as string, casing)
			row[slot] = text
		}

		return text
	}
	const keyOf = (state: readonly number[]): string => state.join(",")
	const best = new Map<string, number>()
	// The open states by cost: a small binary heap.
	const heap: Open[] = []
	const push = (entry: Open): void => {
		heap.push(entry)

		for (let k = heap.length - 1; k > 0;) {
			const parent = (k - 1) >> 1

			if ((heap[parent] as Open).cost <= entry.cost) break

			heap[k] = heap[parent] as Open
			heap[parent] = entry
			k = parent
		}
	}
	const pop = (): Open | undefined => {
		const top = heap[0]
		const last = heap.pop()

		if (top === undefined || last === undefined || heap.length === 0) return top

		heap[0] = last

		for (let k = 0; ;) {
			const left = 2 * k + 1
			const right = left + 1
			let least = k

			if (left < heap.length && (heap[left] as Open).cost < (heap[least] as Open).cost) least = left
			if (right < heap.length && (heap[right] as Open).cost < (heap[least] as Open).cost) least = right
			if (least === k) break

			const swap = heap[k] as Open

			heap[k] = heap[least] as Open
			heap[least] = swap
			k = least
		}

		return top
	}
	const offer = (from: Open, next: number[], cost: number, part: () => FlashPart): void => {
		const nextCost = from.cost + cost
		const nextKey = keyOf(next)

		if ((best.get(nextKey) ?? Infinity) <= nextCost) return

		best.set(nextKey, nextCost)
		push({ cost: nextCost, state: next, parts: [...from.parts, part()] })
	}

	push({ cost: 0, state: outputs.map(() => 0), parts: [] })

	for (let open = pop(); open !== undefined; open = pop()) {
		const { state, cost } = open
		const position = state[0] ?? 0

		if ((best.get(keyOf(state)) ?? Infinity) < cost) continue
		if (state.every((place, k) => place === outputs[k]?.length)) return merged(open.parts)
		if (--budget.states < 0) return null

		for (const code of byStart[position] ?? []) {
			const index = code >> 2
			const casing = (code & 3) as Casing
			const length = (leadRaws[chosen[index] as number] as string).length
			const next: number[] = [position + length]

			if ((budget.steps -= examples.length) < 0) return null

			for (let k = 1; k < examples.length; k++) {
				const place = state[k] ?? 0
				const raw = (exampleRaws[k] as readonly (string | null)[])[chosen[index] as number] as string
				const text = casedText(k, index, casing)

				if (text.length !== raw.length || !(outputs[k] as string).startsWith(text, place)) break

				next.push(place + raw.length)
			}

			if (next.length === examples.length) {
				const shape = context.pieces[chosen[index] as number] as PieceShape

				offer(open, next, (context.costs[chosen[index] as number] ?? 0) + casing * 0.01, () => ({ piece: { ...shape, casing } }))
			}
		}

		// Fixed texts: each longer run of the lead's output from here, while every example's output goes on with it.
		let textCost = 1

		for (let end = position + 1; end <= leadOutput.length; end++) {
			const char = leadOutput.charAt(end - 1)
			const length = end - position
			let agreed = true

			textCost += charCost(char)

			for (let k = 1; k < examples.length && agreed; k++) agreed = outputs[k]?.charAt((state[k] ?? 0) + length - 1) === char

			if (!agreed) break

			offer(
				open,
				state.map(place => place + length),
				textCost,
				() => ({ text: leadOutput.slice(position, end) })
			)
		}
	}

	return null
}

// Fixed texts side by side as one.
function merged(parts: readonly FlashPart[]): FlashPart[] {
	const out: FlashPart[] = []

	for (const part of parts) {
		const last = out[out.length - 1]

		if (last !== undefined && "text" in last && "text" in part) out[out.length - 1] = { text: last.text + part.text }
		else out.push(part)
	}

	return out
}

// The examples the search starts from, and the most it takes: one more each time its pattern gets another wrong.
const FIRST_SEARCHED = 2
const MAX_SEARCHED = 8

// The cheapest pattern every example agrees with, the search kept to a few of them: its pattern is checked on the
// others by applying it, and the first it gets wrong joins the search. As the search's pattern is the cheapest its
// examples agree with, one the others agree with too is the cheapest of all. The lead's pieces and each searched
// example's texts for them are read once for all the searches.
function agreedPattern(examples: readonly FlashExample[], budget: FlashBudget): FlashPart[] | null {
	const lead = examples[0]
	const context = lead === undefined ? null : flashContext(lead, budget)

	if (context === null) return null

	const searched = examples.slice(0, FIRST_SEARCHED)
	const cache = new Map<string, Token[]>()

	for (;;) {
		const parts = search(context, searched, budget)

		if (parts === null) return null

		const wrong = examples.find(example => {
			// Each row's texts are its own: the cache is kept to one row.
			cache.clear()

			return !searched.includes(example) && applyFlash(parts, example.inputs, cache) !== example.output
		})

		if (wrong === undefined) return parts
		if (searched.length >= MAX_SEARCHED) return null

		searched.push(wrong)
	}
}

// What Flash Fill writes: the cells and their texts. `text(row, col)` gives a cell as it shows; `blank(row)`, where
// given, whether the column's cell in `row` holds nothing (no value, no formula), as only those are filled: a formula
// showing "" is neither an example nor filled. The examples are the column's filled cells; when they make no pattern
// and the range's first row is one of them, it is taken as a header and left out. Rows whose sources make nothing
// (a piece missing) are left empty, as Excel leaves them.
export function flashWrites(
	range: SheetRange,
	col: number,
	text: (row: number, col: number) => string,
	skip?: (row: number) => boolean,
	blank?: (row: number) => boolean
): { rows: number[]; texts: string[] } | null {
	const sources: number[] = []

	for (let source = range.startCol; source <= range.endCol; source++) if (source !== col) sources.push(source)

	if (sources.length === 0) return null

	const examples: { row: number; example: FlashExample }[] = []
	const targets: { row: number; inputs: string[] }[] = []

	for (let row = range.startRow; row <= range.endRow; row++) {
		if (skip?.(row) === true) continue

		const inputs = sources.map(source => text(row, source))
		const output = text(row, col)

		if (output !== "") examples.push({ row, example: { inputs, output } })
		else if (inputs.some(input => input !== "") && blank?.(row) !== false) targets.push({ row, inputs })
	}

	if (examples.length === 0 || targets.length === 0) return null

	const budget = flashBudget()
	let parts = agreedPattern(
		examples.map(entry => entry.example),
		budget
	)

	if (parts === null && examples[0]?.row === range.startRow && examples.length > 1)
		parts = agreedPattern(
			examples.slice(1).map(entry => entry.example),
			budget
		)

	if (parts === null) return null

	const cache = new Map<string, Token[]>()
	const rows: number[] = []
	const texts: string[] = []

	for (const target of targets) {
		cache.clear()

		const out = applyFlash(parts, target.inputs, cache)

		if (out === null || out === "") continue

		rows.push(target.row)
		texts.push(out)
	}

	return rows.length === 0 ? null : { rows, texts }
}
