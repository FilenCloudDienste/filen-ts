import { MACRO_REGEX_LIMITS } from "../../limits"
import { type MacroRegexClass, type MacroRegexNode, parseRegex, REGEX_SYNTAX, regexError } from "./parse"

// The VBScript.RegExp compiler: the parsed pattern to a flat instruction program for the
// Pike VM (pikevm.ts). Counted repetitions are expanded here, so the program-size cap is checked against the
// expanded size, and it is checked before anything is emitted: `(a{1000}){1000}` is refused at compile time without
// ever building a million instructions.

// Opcodes. Each instruction is three Int32 words: op, a, b.
export const OP_CHAR = 0 // a: the code unit (canonicalized under IgnoreCase)
export const OP_ANY = 1 // any code unit but "\n"
export const OP_CLASS = 2 // a: index into classes
export const OP_SPLIT = 3 // try a first, then b
export const OP_JMP = 4 // a: target
export const OP_SAVE = 5 // a: capture slot
export const OP_ASSERT = 6 // a: ASSERT_*
export const OP_MATCH = 7

export const ASSERT_BOL = 0
export const ASSERT_EOL = 1
export const ASSERT_WORD = 2
export const ASSERT_NOT_WORD = 3

export interface MacroRegexOptions {
	readonly ignoreCase: boolean
	readonly multiLine: boolean
}

export interface MacroRegexProgram {
	// 3 words per instruction.
	readonly code: Int32Array
	// Instructions.
	readonly length: number
	readonly classes: readonly MacroRegexClass[]
	// Capture groups (SubMatches count); slots are 2 × (groups + 1).
	readonly groups: number
	// Instructions that consume a code unit, plus MATCH: what one VM thread list can hold at most.
	readonly consumers: number
	readonly ignoreCase: boolean
	readonly multiLine: boolean
}

const PROGRAM_CAP = MACRO_REGEX_LIMITS.programInstructions

// Capture-slot words one VM thread list may hold (consumers × 2 × (groups + 1)): the matcher's scratch is two such
// lists, so this bounds it at about 8 MB whatever the pattern. Within the program cap, a pattern with many groups and
// many consuming instructions could otherwise need hundreds of MB (`"()".repeat(1250) + "(?:a{1000}){7}"`).
export const REGEX_THREAD_SLOT_CAP = 1 << 20

function tooLarge(): never {
	return regexError(REGEX_SYNTAX, `patterns that compile to more than ${PROGRAM_CAP} instructions are not supported`)
}

// Instructions node compiles to, refused as soon as the running size passes the cap (the expansion of a counted
// repetition multiplies, so the check happens before any multiplication can grow unbounded). A repetition whose body
// compiles to nothing (`(?:){1000}`) only ever matches the empty string and holds no capture group, so it compiles to
// nothing and is added to `inert` for the emitter to skip: expanding it would cost min calls per level and nest
// multiplicatively (`(?:(?:(?:){1000}){1000}){1000}` is 10^9 calls) while every size check still saw 0.
function sizeOf(node: MacroRegexNode, inert: Set<MacroRegexNode>): number {
	let size: number

	switch (node.kind) {
		case "empty":
			return 0
		case "char":
		case "any":
		case "class":
		case "assert":
			return 1
		case "group":
			size = sizeOf(node.body, inert) + (node.index > 0 ? 2 : 0)
			break
		case "concat":
			size = 0

			for (const item of node.items) {
				size += sizeOf(item, inert)

				if (size > PROGRAM_CAP) {
					return tooLarge()
				}
			}

			break
		case "alt":
			size = 2 * (node.items.length - 1)

			for (const item of node.items) {
				size += sizeOf(item, inert)

				if (size > PROGRAM_CAP) {
					return tooLarge()
				}
			}

			break
		case "repeat": {
			const body = sizeOf(node.body, inert)

			if (body === 0) {
				inert.add(node)

				return 0
			}

			if (node.max < 0) {
				// min copies then a star (min 0: SPLIT body JMP) or the last copy as a plus (body SPLIT).
				size = node.min === 0 ? body + 2 : node.min * body + 1
			} else {
				// min copies, then max - min optional copies (SPLIT body each).
				size = node.min * body + (node.max - node.min) * (body + 1)
			}

			break
		}
	}

	if (size > PROGRAM_CAP) {
		return tooLarge()
	}

	return size
}

// Simple case folding (IgnoreCase), as ECMAScript's Canonicalize: the one-unit upper case of a code unit, unless that
// would map a non-ASCII unit into ASCII. Built on first use (128 KB plus the folding units, once per worker), so
// matching folds in constant time without allocating. The table is idempotent (the canonical form of a canonical
// unit is itself), which class folding relies on.
interface CaseTables {
	readonly upper: Uint16Array
	// The code units whose canonical form is another unit, ascending (about 1200).
	readonly folds: Uint16Array
}

let caseTables: CaseTables | undefined

function buildTables(): CaseTables {
	const upper = new Uint16Array(0x10000)
	const folds: number[] = []

	for (let code = 0; code < 0x10000; code++) {
		let canonical = code

		if (code < 0x80) {
			canonical = code >= 0x61 && code <= 0x7a ? code - 0x20 : code
		} else if (code < 0xd800 || code > 0xdfff) {
			// Lone surrogates have no case; the string round trip is skipped for them.
			const up = String.fromCharCode(code).toUpperCase()

			if (up.length === 1 && up.charCodeAt(0) >= 0x80) {
				canonical = up.charCodeAt(0)
			}
		}

		upper[code] = canonical

		if (canonical !== code) {
			folds.push(code)
		}
	}

	return { upper, folds: Uint16Array.from(folds) }
}

// A class closed under case folding: its ranges plus the canonical form of every member, so the canonical form of a
// unit is in the result exactly when some member has that canonical form (the table is idempotent). O(ranges + folds)
// per class, whatever the class spans.
function foldClass(cls: MacroRegexClass, tables: CaseTables): MacroRegexClass {
	const { upper, folds } = tables
	const ranges = cls.ranges
	const extra: number[] = []
	let f = 0

	for (let r = 0; r < ranges.length; r += 2) {
		const low = ranges[r]!
		const high = ranges[r + 1]!

		while (f < folds.length && folds[f]! < low) {
			f++
		}

		while (f < folds.length && folds[f]! <= high) {
			extra.push(upper[folds[f]!]!)
			f++
		}
	}

	if (extra.length === 0) {
		return cls
	}

	const pairs: number[] = Array.from(ranges)

	for (const code of extra) {
		pairs.push(code, code)
	}

	const order: number[] = []

	for (let i = 0; i < pairs.length; i += 2) {
		order.push(i)
	}

	order.sort((x, y) => pairs[x]! - pairs[y]!)

	const merged: number[] = []

	for (const i of order) {
		const low = pairs[i]!
		const high = pairs[i + 1]!
		const last = merged.length - 1

		if (last > 0 && low <= merged[last]! + 1) {
			if (high > merged[last]!) {
				merged[last] = high
			}
		} else {
			merged.push(low, high)
		}
	}

	return { ranges: Int32Array.from(merged), negate: cls.negate }
}

// The canonical form of every code unit and the units that fold, built on first use.
export function regexCaseTables(): CaseTables {
	caseTables ??= buildTables()

	return caseTables
}

class Emitter {
	readonly code: Int32Array
	length = 0
	consumers = 0
	readonly classes: MacroRegexClass[] = []
	private readonly tables: CaseTables | undefined
	private readonly inert: ReadonlySet<MacroRegexNode>
	// Each parsed class's index in classes: the copies of an expanded repetition share one entry (and under
	// IgnoreCase one folding), so `[...]{1000}` holds a single class, not a thousand.
	private readonly classIndex = new Map<MacroRegexClass, number>()

	constructor(size: number, ignoreCase: boolean, inert: ReadonlySet<MacroRegexNode>) {
		this.code = new Int32Array(size * 3)
		this.tables = ignoreCase ? regexCaseTables() : undefined
		this.inert = inert
	}

	emit(op: number, a = 0, b = 0): number {
		const at = this.length
		const base = at * 3

		this.code[base] = op
		this.code[base + 1] = a
		this.code[base + 2] = b
		this.length++

		if (op === OP_CHAR || op === OP_ANY || op === OP_CLASS || op === OP_MATCH) {
			this.consumers++
		}

		return at
	}

	patch(at: number, a: number, b: number): void {
		this.code[at * 3 + 1] = a
		this.code[at * 3 + 2] = b
	}

	node(node: MacroRegexNode): void {
		switch (node.kind) {
			case "empty":
				return
			case "char":
				this.emit(OP_CHAR, this.tables === undefined ? node.code : (this.tables.upper[node.code] ?? node.code))

				return
			case "any":
				this.emit(OP_ANY)

				return
			case "class": {
				let index = this.classIndex.get(node.cls)

				if (index === undefined) {
					index = this.classes.length
					this.classes.push(this.tables === undefined ? node.cls : foldClass(node.cls, this.tables))
					this.classIndex.set(node.cls, index)
				}

				this.emit(OP_CLASS, index)

				return
			}
			case "assert":
				this.emit(
					OP_ASSERT,
					node.assertion === "bol"
						? ASSERT_BOL
						: node.assertion === "eol"
							? ASSERT_EOL
							: node.assertion === "wordBoundary"
								? ASSERT_WORD
								: ASSERT_NOT_WORD
				)

				return
			case "group":
				if (node.index > 0) {
					this.emit(OP_SAVE, node.index * 2)
					this.node(node.body)
					this.emit(OP_SAVE, node.index * 2 + 1)
				} else {
					this.node(node.body)
				}

				return
			case "concat":
				for (const item of node.items) {
					this.node(item)
				}

				return
			case "alt":
				this.alternation(node.items)

				return
			case "repeat":
				if (this.inert.has(node)) {
					return
				}

				this.repeat(node.body, node.min, node.max, node.greedy)

				return
		}
	}

	// a|b|c: SPLIT L1, next; L1: a; JMP end; next: SPLIT L2, L3; ... The earlier alternative has priority.
	private alternation(items: readonly MacroRegexNode[]): void {
		const jumps: number[] = []

		for (let i = 0; i < items.length; i++) {
			if (i < items.length - 1) {
				const split = this.emit(OP_SPLIT)

				this.node(items[i]!)
				jumps.push(this.emit(OP_JMP))
				this.patch(split, split + 1, this.length)
			} else {
				this.node(items[i]!)
			}
		}

		for (const jump of jumps) {
			this.patch(jump, this.length, 0)
		}
	}

	// A split whose preferred branch is "take" when greedy and "skip" when lazy.
	private split(at: number, take: number, skip: number, greedy: boolean): void {
		if (greedy) {
			this.patch(at, take, skip)
		} else {
			this.patch(at, skip, take)
		}
	}

	private repeat(body: MacroRegexNode, min: number, max: number, greedy: boolean): void {
		for (let i = 0; i < (max < 0 && min > 0 ? min - 1 : min); i++) {
			this.node(body)
		}

		if (max < 0) {
			if (min > 0) {
				// The last required copy as a plus: L: body; SPLIT L, next.
				const start = this.length

				this.node(body)

				const split = this.emit(OP_SPLIT)

				this.split(split, start, this.length, greedy)
			} else {
				// A star: L: SPLIT body, end; body; JMP L.
				const split = this.emit(OP_SPLIT)

				this.node(body)
				this.emit(OP_JMP, split)
				this.split(split, split + 1, this.length, greedy)
			}

			return
		}

		// Optional copies, each skipping to the end: SPLIT body, end; body; SPLIT body, end; body; ...
		const splits: number[] = []

		for (let i = min; i < max; i++) {
			splits.push(this.emit(OP_SPLIT))
			this.node(body)
		}

		for (const split of splits) {
			this.split(split, split + 1, this.length, greedy)
		}
	}
}

// Compiles a VBScript.RegExp pattern with its IgnoreCase and MultiLine flags. Throws a trappable MacroScalarError
// (5017-5020) for a syntax error, a refused feature or a cap (pattern length, repetition count, program size). The
// program is immutable and may be reused for any number of matches.
export function compileRegex(pattern: string, options: MacroRegexOptions): MacroRegexProgram {
	const ast = parseRegex(pattern)
	// SAVE 0, the body, SAVE 1, MATCH.
	const inert = new Set<MacroRegexNode>()
	const size = sizeOf(ast.root, inert) + 3

	if (size > PROGRAM_CAP) {
		tooLarge()
	}

	const emitter = new Emitter(size, options.ignoreCase, inert)

	emitter.emit(OP_SAVE, 0)
	emitter.node(ast.root)
	emitter.emit(OP_SAVE, 1)
	emitter.emit(OP_MATCH)

	// sizeOf and the emitter must agree, or the fixed-size code array would silently drop instructions.
	if (emitter.length !== size) {
		throw new Error(`RegExp program size mismatch: ${emitter.length} emitted, ${size} sized`)
	}

	// Checked with every group tracked (the larger matcher), before any matcher can be built.
	if (emitter.consumers * 2 * (ast.groups + 1) > REGEX_THREAD_SLOT_CAP) {
		regexError(REGEX_SYNTAX, "patterns with this many capture groups for their size are not supported")
	}

	return {
		code: emitter.code,
		length: emitter.length,
		classes: emitter.classes,
		groups: ast.groups,
		consumers: emitter.consumers,
		ignoreCase: options.ignoreCase,
		multiLine: options.multiLine
	}
}
