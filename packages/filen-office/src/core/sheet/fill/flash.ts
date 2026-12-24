import type { SheetRange } from "../protocol"

// Flash Fill (Excel's Data > Flash Fill, Ctrl+E): a column's typed examples read as a pattern over the texts beside
// them, and the column's empty cells filled by it. A pattern is a run of parts, each a fixed text or a piece of one
// source column's text: whole, a run of its words, numbers, alphanumeric or non-space tokens (counted from either
// end), one token's first character, or a stretch of so many characters inside one, as typed or in lower, upper or
// proper case. The pattern taken is the cheapest one every example agrees with: pieces before fixed text, letters and
// digits typed as fixed text costing the most, so "John Smith" → "J. Smith" reads as an initial, ". " and the last
// word. A stretch is read only where two examples show it to differ ("20240115" → "2024-01-15"), and a pattern that
// would make up part of a word or number is refused rather than filled (certain).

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
// the last), one token's first character (2), or a token's characters `offset` to `end` (3; negative counts from its
// end, an `end` of 0 being it).
interface FlashPiece {
	readonly col: number
	readonly kind: 0 | 1 | 2 | 3
	readonly cls: TokenClass
	readonly from: number
	readonly to: number
	readonly offset?: number
	readonly end?: number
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

// The token's characters (code points) `offset` to `end`, or null where it is too short for them.
function stretchOf(token: string, offset: number, end: number): string | null {
	const chars = /[\ud800-\udfff]/.test(token) ? Array.from(token) : token
	const from = offset < 0 ? chars.length + offset : offset
	const to = offset < 0 ? chars.length + end : end

	if (from < 0 || to > chars.length) return null

	const cut = chars.slice(from, to)

	return typeof cut === "string" ? cut : cut.join("")
}

// The piece's text out of `inputs`, or null where it has none (too few tokens, one too short).
function pieceText(piece: FlashPiece, inputs: readonly string[], cache: Map<string, Token[]> = new Map()): string | null {
	const text = inputs[piece.col] ?? ""

	if (piece.kind === 0) return text === "" ? null : cased(text, piece.casing)

	const tokens = tokensOf(text, piece.cls, cache)

	if (tokens.length > MAX_TOKENS) return null

	const first = at(tokens, piece.from)

	if (first === undefined) return null
	if (piece.kind === 2) return cased(charAt(text, first.start), piece.casing)

	if (piece.kind === 3) {
		const stretch = stretchOf(text.slice(first.start, first.end), piece.offset ?? 0, piece.end ?? 0)

		return stretch === null ? null : cased(stretch, piece.casing)
	}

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

// The pairs of pieces reading the same characters of a token of the row, neither the whole of it.
function sharedCuts(parts: readonly FlashPart[], inputs: readonly string[], cache: Map<string, Token[]>): string[] {
	const cuts: { readonly col: number; readonly start: number; readonly end: number }[] = []
	const pairs: string[] = []

	for (const part of parts) {
		if ("text" in part || part.piece.kind < 2) continue

		const { col, kind, cls, from, offset = 0, end = 0 } = part.piece
		const text = inputs[col] ?? ""
		const token = at(tokensOf(text, cls, cache), from)

		if (token === undefined) continue

		const chars = Array.from(text.slice(token.start, token.end))
		const base = offset < 0 ? chars.length : 0
		const start = token.start + chars.slice(0, base + offset).join("").length
		const cut = { col, start, end: start + chars.slice(base + offset, kind === 2 ? 1 : base + end).join("").length }

		cuts.forEach((other, k) => {
			if (other.col === col && other.start < cut.end && cut.start < other.end) pairs.push(`${String(k)},${String(cuts.length)}`)
		})
		cuts.push(cut)
	}

	return pairs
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
// Stretches are read up to limits of their own, past which the search goes on without the rest: pieces in all, pieces
// of one token, and placements on the lead's output.
const MAX_STRETCHES = 10_000
const MAX_TOKEN_STRETCHES = 2_000
const MAX_STRETCH_EDGES = 50_000

// What is left of the limits above and MAX_STATES. One budget is spent by every search one fill makes (each round
// over a growing set of examples, and the retry without a header), so the fill as a whole stays within them.
interface FlashBudget {
	candidates: number
	edges: number
	states: number
	steps: number
	stretches: number
	stretchEdges: number
}

function flashBudget(): FlashBudget {
	return {
		candidates: MAX_CANDIDATES,
		edges: MAX_EDGES,
		states: MAX_STATES,
		steps: MAX_STEPS,
		stretches: MAX_STRETCHES,
		stretchEdges: MAX_STRETCH_EDGES
	}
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
	if (piece.kind === 3) return stretchOf(text.slice(first.start, first.end), piece.offset ?? 0, piece.end ?? 0)

	const last = at(tokens, piece.to)

	return last === undefined || last.end < first.start ? null : text.slice(first.start, last.end)
}

// `stretches`: whether stretches are read too.
function flashContext(lead: FlashExample, budget: FlashBudget, stretches: boolean): FlashContext | null {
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
	// The stretches of a token, short of the whole and of its first character: one reaching either end of it before the
	// same text inside, counted from the end it reaches.
	const addStretches = (shape: Pick<PieceShape, "col" | "cls">, froms: readonly number[], token: string): void => {
		const { length } = Array.from(token)
		let left = MAX_TOKEN_STRETCHES

		for (let offset = 0; offset < length; offset++)
			for (let end = offset === 0 ? 2 : offset + 1; end <= length; end++) {
				const raw = stretchOf(token, offset, end)

				if (end - offset === length || raw === null || !held(raw)) break

				const inner = offset > 0 && end < length ? 0.05 : 0

				for (const from of froms)
					for (const base of [0, length]) {
						if (--left < 0 || --budget.stretches < 0) return

						pieces.push({ ...shape, kind: 3, from, to: from, offset: offset - base, end: end - base })
						costs.push(
							1.5 +
								2 * indexCost(from) +
								shape.cls * 0.01 +
								inner +
								((base === 0) === (offset > 0 && end === length) ? 0.1 : 0)
						)
					}
			}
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

				if (stretches && cls !== 3) addStretches({ col, cls }, [i, i - count], text.slice(first.start, first.end))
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
	const context = lead === undefined ? null : flashContext(lead, budget, examples.length > 1)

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
		let differs = false

		for (const raws of exampleRaws) {
			const raw = raws[piece]

			if (raw === null || raw === undefined) {
				usable = false

				break
			}

			differs ||= raw.toLowerCase() !== exampleRaws[0]?.[piece]?.toLowerCase()

			let id = ids.get(raw)

			if (id === undefined) {
				id = ids.size
				ids.set(raw, id)
			}

			signature += `${String(id)},`
		}

		if (!usable || (!differs && context.pieces[piece]?.kind === 3)) continue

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

				if (context.pieces[chosen[index] as number]?.kind === 3) {
					if (--budget.stretchEdges < 0) continue
				} else if (--budget.edges < 0) return null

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

// 0 for none, 1 a digit, 2 a letter, 3 a capital.
function charClass(char: string): number {
	return /\p{N}/u.test(char) ? 1 : /\p{Lu}/u.test(char) ? 3 : /\p{L}/u.test(char) ? 2 : 0
}

// Whether the character at `place` runs on from the one before: a digit from a digit, a letter from a letter (a capital
// after a small letter starts a word: "userJS").
function runsOn(text: string, place: number): boolean {
	const before = place === 0 ? 0 : charClass(text.charAt(place - 1))
	const found = charClass(text.charAt(place))

	return before !== 0 && found !== 0 && (before === 1) === (found === 1) && !(before === 2 && found === 3)
}

// Whether `run`, letters or digits of a fixed text, may be a further part of what `parts` read of the example's source
// `col`. Digits may where a number there holds them, short ones only where the number is not read whole ("1000" →
// "1000 x 100") and something else of the source is ("15.01.2024" → "15.01.24"). A letter, or three and more, may where
// they start a word not read ("John Smith" → "J.S.", "15 January" → "15-Jan"), others where the source goes on with them
// from an initial or stretch in `beside` ("ab" → "a-b"): held elsewhere they are a coincidence ("Kate Schmidt" →
// "kschmidt@t-online.de").
function mayBeRead(run: string, parts: readonly FlashPart[], beside: readonly FlashPart[], example: FlashExample, col: number): boolean {
	const text = example.inputs[col] ?? ""
	const lower = run.toLowerCase()
	const cache = new Map<string, Token[]>()
	const pieces = parts.flatMap(part => {
		if (!("piece" in part) || part.piece.col !== col) return []

		const { piece } = part
		const tokens = piece.kind === 0 ? [{ start: 0, end: text.length }] : tokensOf(text, piece.cls, cache)
		const first = at(tokens, piece.from)
		const last = at(tokens, piece.to)

		return first === undefined || last === undefined ? [] : [{ part, piece, start: first.start, end: last.end }]
	})
	const over = (start: number, end: number): typeof pieces => pieces.filter(read => read.start < end && read.end > start)

	if (charClass(run) === 1)
		return Array.from(text.matchAll(/\p{N}+/gu)).some(({ 0: number, index }) => {
			if (!number.includes(run)) return false

			const read = over(index, index + number.length)

			if (read.length === 0)
				return number.replace(/^0+(?=.)/u, "") === run || number === run || run.length >= (pieces.length > 0 ? 2 : 3)

			return run.length > 3 || read.some(({ piece }) => piece.kind > 1)
		})

	const initial = charAt(run, 0) === run

	if (
		(initial || run.length > 2) &&
		Array.from(text.matchAll(/\p{L}+/gu)).some(
			({ 0: word, index }) =>
				(initial ? charAt(word, 0).toLowerCase() === lower : word.toLowerCase().startsWith(lower)) &&
				over(index, index + word.length).length === 0
		)
	)
		return true

	return pieces.some(({ part, piece, start, end }) => {
		if (piece.kind < 2 || !beside.includes(part)) return false

		const chars = Array.from(text.slice(start, end).toLowerCase())
		const offset = piece.offset ?? 0
		const base = offset < 0 ? chars.length : 0
		const before = chars.slice(0, base + offset).join("")
		const after = chars.slice(base + (piece.end ?? 1)).join("")

		return before.endsWith(lower) || after.startsWith(lower)
	})
}

// Whether the examples tell what `parts` reads from what is typed. A first character the same in all of them does not
// where fixed letters or digits run on from it ("Berlin" → "Ber", "100" → "119"), nor where it ends a word of fixed
// letters ("Spain" → "ES"), nor the same digit read over and over ("4111…4444" → "4444"). Neither does one character
// inside a token nothing else is read of, or a fixed text that may be read too in every example (mayBeRead). All are
// let through where each row of `inputs` holds the same text there ("20240115" → "2024-01-15", every row of 2024). A
// pattern of fixed text alone reads nothing.
function certain(parts: readonly FlashPart[], examples: readonly FlashExample[], inputs: readonly (readonly string[])[]): boolean {
	const lead = examples[0]
	const pieces = parts.flatMap(part => ("piece" in part ? [part.piece] : []))
	let end = 0

	if (lead === undefined || pieces.length === 0) return false

	const kept = (run: string, col: number): boolean => {
		const place = lead.inputs[col]?.indexOf(run) ?? -1

		return place >= 0 && inputs.every(texts => texts[col]?.startsWith(run, place) === true)
	}

	return parts.every((part, i) => {
		const start = end

		if ("text" in part) {
			end += part.text.length

			// A digit of a word ("v2") is typed.
			const runs = (part.text.match(/[\p{L}\p{N}]+/gu) ?? []).flatMap(word =>
				(word.match(/\p{L}+|\p{N}+/gu) ?? []).filter(run => run === word || charClass(run) !== 1 || run.length > 1)
			)

			return runs.every((run, k) => {
				const beside = [k === 0 ? parts[i - 1] : undefined, k === runs.length - 1 ? parts[i + 1] : undefined].filter(
					other => other !== undefined
				)

				return lead.inputs.every(
					(_, col) => examples.some(example => !mayBeRead(run, parts, beside, example, col)) || kept(run, col)
				)
			})
		}

		const { piece } = part
		const text = pieceText(piece, lead.inputs) ?? ""

		end += text.length

		if (piece.kind < 2) return true
		if (piece.kind === 3)
			return (
				(piece.end ?? 0) - (piece.offset ?? 0) > 1 ||
				pieces.some(other => other !== piece && other.kind > 1 && other.col === piece.col)
			)

		if (examples.some(example => pieceText(piece, example.inputs) !== text)) return true

		const before = parts[i - 1]
		const next = parts[i + 1]
		const digit = charClass(text) === 1
		const cut = next !== undefined && "text" in next && runsOn(lead.output, end)
		const ends =
			before !== undefined &&
			runsOn(lead.output, start) &&
			("text" in before
				? digit || next === undefined || "text" in next
				: digit && before.piece.kind === 2 && before.piece.col === piece.col && before.piece.from === piece.from)

		if (!cut && !ends) return true

		let from = start
		let to = end

		while (runsOn(lead.output, from)) from--
		while (runsOn(lead.output, to)) to++

		return kept(lead.output.slice(from, to), piece.col)
	})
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
	const context = lead === undefined ? null : flashContext(lead, budget, examples.length > 1)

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

// Whether `rest`, the pattern of the examples below the first, is to be taken over `parts`, that of all: a header short
// for its source's ("Customer" as "Cust") makes `parts` read stretches of what the rows read whole. Such a pattern
// types no letters or digits, and does more than copy the source: a word may be as short as the stretch ("London" →
// "Lon", "Rom" → "Rom"). Where `parts` puts single characters together it may read initials too, each of another token.
function belowHeader(parts: readonly FlashPart[], rest: readonly FlashPart[]): boolean {
	const single = parts.some(part => "piece" in part && part.piece.kind === 3 && (part.piece.end ?? 0) - (part.piece.offset ?? 0) === 1)
	const initials = new Set<string>()
	const [first] = rest

	return (
		rest.every(part => {
			if ("text" in part) return !isWordChar(part.text)

			const { kind, col, cls, from } = part.piece
			const key = `${String(col)},${String(cls)},${String(from)}`

			if (kind !== 2) return kind < 2
			if (!single || initials.has(key)) return false

			initials.add(key)

			return true
		}) && !(rest.length === 1 && first !== undefined && "piece" in first && first.piece.kind === 0 && first.piece.casing === 0)
	)
}

// What Flash Fill writes: the cells and their texts. `text(row, col)` gives a cell as it shows; `blank(row)`, where
// given, whether the column's cell in `row` holds nothing (no value, no formula), as only those are filled: a formula
// showing "" is neither an example nor filled. The examples are the column's filled cells; when they make no pattern
// and the range's first row is one of them, or that row makes them read stretches (belowHeader), it is taken as a
// header and left out. Rows whose sources make nothing
// (a piece missing) are left empty, as Excel leaves them, and so are those too short for two pieces of one token the
// examples hold apart ("5551234567" → "(555) 123-4567" beside a number of nine digits).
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
	let shown = examples.map(entry => entry.example)
	let parts = agreedPattern(shown, budget)

	if (
		shown.length > 1 &&
		examples[0]?.row === range.startRow &&
		(parts === null || parts.some(part => "piece" in part && part.piece.kind === 3))
	) {
		const below = shown.slice(1)
		const rest = agreedPattern(below, budget)

		if (parts === null || (rest !== null && belowHeader(parts, rest))) {
			shown = below
			parts = rest
		}
	}

	if (parts === null) return null

	const known = [...shown, ...targets].map(row => row.inputs)

	if (!certain(parts, shown, known)) return null

	const cache = new Map<string, Token[]>()
	const rows: number[] = []
	const texts: string[] = []
	const cuts = parts.filter(part => "piece" in part && part.piece.kind > 1)
	const shared = new Set<string>()

	if (cuts.length > 1)
		for (const { inputs } of shown) {
			cache.clear()

			for (const pair of sharedCuts(cuts, inputs, cache)) shared.add(pair)
		}

	for (const target of targets) {
		cache.clear()

		const out = applyFlash(parts, target.inputs, cache)

		if (out === null || out === "") continue
		if (cuts.length > 1 && sharedCuts(cuts, target.inputs, cache).some(pair => !shared.has(pair))) continue

		rows.push(target.row)
		texts.push(out)
	}

	return rows.length === 0 ? null : { rows, texts }
}
