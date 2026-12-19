import { MACRO_LEDGER_COSTS, MACRO_REGEX_LIMITS } from "../../limits"
import { textOf } from "../coerce"
import { raise } from "../errors"
import { checkStringChars, objectCost } from "../ledger"
import { compileRegex, type MacroRegexProgram } from "../regex/compile"
import { MacroRegexMatcher } from "../regex/pikevm"
import {
	booleanValue,
	EMPTY,
	EMPTY_STRING,
	type MacroArgNames,
	type MacroEnumerator,
	type MacroNativeContext,
	type MacroNativeObject,
	type MacroNativeResult,
	type MacroScalar,
	type MacroValue,
	numberValue,
	sliceText,
	stringValue
} from "../variant"
import type { MacroClassFactory } from "../vm"
import { bindArgs, chargeBuilt, longArg, optionalBoolean, required, scalarOf, shortText, TextBuilder } from "./convert"

// VBScript.RegExp in the sandbox: `New RegExp` and CreateObject("VBScript.RegExp")
// over the linear-time engine of lang/regex (a Pike VM, never a JS RegExp).
//
// Members: Pattern, Global, IgnoreCase, MultiLine, Test, Execute (a MatchCollection of Match objects with Value,
// FirstIndex, Length and SubMatches) and Replace (with $1-$99, $&, $`, $' and $$, as JScript's GetSubstitution).
//
// Rules:
// - Member names arrive lower-case and are matched with a switch; a pattern is data for the engine only.
// - The compiled program is cached until Pattern, IgnoreCase or MultiLine change; compiling charges the pattern's
//   length to the instruction budget and the program's bytes to the heap ledger. A syntax error, a refused feature
//   (backreferences, lookahead) or a cap is a trappable 5017-5020 raised by Test, Execute or Replace, as VBScript
//   raises it, never by setting Pattern.
// - Matcher scratch is charged to the ledger before it is allocated (pikevm.ts), and every scanned position is
//   charged to the instruction budget before it is scanned.
// - Execute charges each match (one object entry, covering the Match and its SubMatches view) and its capture slots
//   before storing them, and refuses more than MACRO_REGEX_LIMITS.matchesPerExecute matches with error 7. Matches
//   keep positions into the source text, not copies; Value and SubMatches build (and charge) a detached copy on read.
// - Replace charges its output and working buffer as it grows, so a template such as "$`$`" that grows
//   quadratically stops at the string cap (error 7) or the ledger (a termination) before the text is built.
// - Documented deviations: a group that did not take part reads as Empty in SubMatches (VBScript's behaviour) and as
//   "" in a replacement; Replace takes no function reference (VBA has no GetRef).

const SOURCE_PARAMS: readonly string[] = ["sourcestring"]
const REPLACE_PARAMS: readonly string[] = ["sourcestring", "replacevar"]
const INDEX_PARAMS: readonly string[] = ["index"]

const REGEXP_MEMBERS: ReadonlySet<string> = new Set(["pattern", "global", "ignorecase", "multiline", "test", "execute", "replace"])
const MATCHES_MEMBERS: ReadonlySet<string> = new Set(["", "item", "count"])
const MATCH_MEMBERS: ReadonlySet<string> = new Set(["", "value", "firstindex", "length", "submatches"])

// Matches the capture-slot buffer has room for when Execute first grows it.
const INITIAL_MATCHES = 16

function noArgs(args: readonly MacroValue[]): void {
	if (args.length > 0) {
		raise(450)
	}
}

// A Let of a member that only reads or calls: 450 for a known member, 438 for an unknown one.
function readOnly(known: boolean): never {
	return raise(known ? 450 : 438)
}

// The text a member works on: Null is error 94; a non-string scalar becomes its text, charged.
function textScalar(ctx: MacroNativeContext, value: MacroValue): MacroScalar & { readonly type: "string" } {
	const scalar = scalarOf(value)

	if (scalar.type === "null") {
		return raise(94)
	}

	if (scalar.type === "string") {
		return scalar
	}

	const text = shortText(ctx, textOf(scalar, ctx.scalar))

	return text.type === "string" ? text : { type: "string", value: "" }
}

// Bytes a compiled program holds: its instruction words and its classes.
function programBytes(program: MacroRegexProgram): number {
	let bytes = MACRO_LEDGER_COSTS.objectEntry + program.code.byteLength

	for (const cls of program.classes) {
		bytes += MACRO_LEDGER_COSTS.variantSlot + cls.ranges.byteLength
	}

	return bytes
}

interface Compiled {
	readonly program: MacroRegexProgram
	readonly bytes: number
	// Without capture groups (Test, and patterns or templates that need none) and with them.
	plain: MacroRegexMatcher | undefined
	grouped: MacroRegexMatcher | undefined
}

// ---------------------------------------------------------------------------------------------------------------
// RegExp

export class MacroRegExp implements MacroNativeObject {
	readonly type = "object"
	readonly kind = "native"
	readonly className = "IRegExp2"
	private pattern: MacroScalar & { readonly type: "string" } = { type: "string", value: "" }
	private global = false
	private ignoreCase = false
	private multiLine = false
	private compiled: Compiled | undefined

	isType(name: string): boolean {
		switch (name) {
			case "regexp":
			case "iregexp":
			case "iregexp2":
			case "vbscript.regexp":
			case "vbscript_regexp_55.regexp":
			case "vbscript_regexp_55.iregexp2":
				return true
			default:
				return false
		}
	}

	member(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		switch (name) {
			case "pattern":
				noArgs(args)

				return this.pattern
			case "global":
				noArgs(args)

				return booleanValue(this.global)
			case "ignorecase":
				noArgs(args)

				return booleanValue(this.ignoreCase)
			case "multiline":
				noArgs(args)

				return booleanValue(this.multiLine)
			case "test":
				return this.test(ctx, textScalar(ctx, required(bindArgs(args, names, SOURCE_PARAMS), 0)).value)
			case "execute":
				return this.execute(ctx, textScalar(ctx, required(bindArgs(args, names, SOURCE_PARAMS), 0)))
			case "replace": {
				const bound = bindArgs(args, names, REPLACE_PARAMS)
				const source = textScalar(ctx, required(bound, 0))
				const template = textScalar(ctx, required(bound, 1)).value

				return this.replace(ctx, source, template)
			}
			default:
				return raise(438)
		}
	}

	assign(
		ctx: MacroNativeContext,
		name: string,
		args: readonly MacroValue[],
		_names: MacroArgNames,
		value: MacroValue,
		set: boolean
	): MacroNativeResult {
		if (!REGEXP_MEMBERS.has(name) || name === "test" || name === "execute" || name === "replace") {
			return readOnly(REGEXP_MEMBERS.has(name))
		}

		noArgs(args)

		if (set) {
			return raise(450)
		}

		switch (name) {
			case "pattern": {
				const pattern = textScalar(ctx, value)

				if (pattern.value !== this.pattern.value) {
					this.compiled = undefined
				}

				this.pattern = pattern

				return EMPTY
			}
			case "global":
				this.global = optionalBoolean(ctx, value, false)

				return EMPTY
			case "ignorecase": {
				const flag = optionalBoolean(ctx, value, false)

				if (flag !== this.ignoreCase) {
					this.compiled = undefined
					this.ignoreCase = flag
				}

				return EMPTY
			}
			default: {
				const flag = optionalBoolean(ctx, value, false)

				if (flag !== this.multiLine) {
					this.compiled = undefined
					this.multiLine = flag
				}

				return EMPTY
			}
		}
	}

	bytes(): number {
		const compiled = this.compiled

		if (compiled === undefined) {
			return objectCost(4)
		}

		return objectCost(4) + compiled.bytes + (compiled.plain?.scratchBytes ?? 0) + (compiled.grouped?.scratchBytes ?? 0)
	}

	visit(fn: (value: MacroValue) => void): void {
		fn(this.pattern)
	}

	// The compiled program for the current Pattern and flags (cached).
	private program(ctx: MacroNativeContext): Compiled {
		const cached = this.compiled

		if (cached !== undefined) {
			return cached
		}

		const pattern = this.pattern.value

		ctx.chargeSteps(pattern.length)

		const program = compileRegex(pattern, { ignoreCase: this.ignoreCase, multiLine: this.multiLine })
		const bytes = programBytes(program)

		ctx.chargeSteps(program.length)
		ctx.ledger.charge(bytes)

		const compiled: Compiled = { program, bytes, plain: undefined, grouped: undefined }

		this.compiled = compiled

		return compiled
	}

	// A matcher for the current program, tracking capture groups when groups is set and the pattern has any. Its
	// scratch is charged by the matcher before it is allocated.
	private matcher(ctx: MacroNativeContext, groups: boolean): MacroRegexMatcher {
		const compiled = this.program(ctx)
		const tracked = groups && compiled.program.groups > 0
		const existing = tracked ? compiled.grouped : compiled.plain

		if (existing !== undefined) {
			return existing
		}

		const matcher = new MacroRegexMatcher(compiled.program, tracked, bytes => {
			ctx.ledger.charge(bytes)
		})

		if (tracked) {
			compiled.grouped = matcher
		} else {
			compiled.plain = matcher
		}

		return matcher
	}

	// Test(sourceString): whether the pattern matches anywhere (Global does not matter).
	private test(ctx: MacroNativeContext, text: string): MacroScalar {
		const matcher = this.matcher(ctx, false)

		return booleanValue(
			matcher.test(text, 0, steps => {
				ctx.chargeSteps(steps)
			})
		)
	}

	// Execute(sourceString): the first match, or every match under Global (an empty match moves on one position).
	private execute(ctx: MacroNativeContext, source: MacroScalar & { readonly type: "string" }): MacroMatchCollection {
		const groups = this.program(ctx).program.groups
		const matcher = this.matcher(ctx, true)
		const width = matcher.slots
		const text = source.value
		const charge = (steps: number): void => {
			ctx.chargeSteps(steps)
		}
		let slots = new Int32Array(0)
		let count = 0
		let from = 0

		while (from <= text.length) {
			const found = matcher.exec(text, from, charge)

			if (found === undefined) {
				break
			}

			if (count >= MACRO_REGEX_LIMITS.matchesPerExecute) {
				return raise(7)
			}

			if ((count + 1) * width > slots.length) {
				// The new buffer is charged while the old one is still held.
				const capacity = Math.min(Math.max(INITIAL_MATCHES, count * 2), MACRO_REGEX_LIMITS.matchesPerExecute)
				const bytes = capacity * width * 4

				ctx.ledger.charge(bytes)
				ctx.chargeSteps(count * width)

				const grown = new Int32Array(capacity * width)

				grown.set(slots.subarray(0, count * width))
				slots = grown
			}

			ctx.ledger.charge(MACRO_LEDGER_COSTS.objectEntry)
			ctx.chargeSteps(width)
			slots.set(found.subarray(0, width), count * width)
			count++

			if (!this.global) {
				break
			}

			const start = found[0]!
			const end = found[1]!

			from = end === start ? end + 1 : end
		}

		ctx.ledger.charge(objectCost(0))
		ctx.chargeSteps(count)

		return new MacroMatchCollection(source, slots, width, groups, count)
	}

	// Replace(sourceString, replaceVar): the text with the first match, or every match under Global, replaced by the
	// template. The text itself when nothing matches.
	private replace(ctx: MacroNativeContext, source: MacroScalar & { readonly type: "string" }, template: string): MacroScalar {
		const groups = this.program(ctx).program.groups
		const parts = parseTemplate(ctx, template, groups)
		const matcher = this.matcher(ctx, parts.groups)
		const text = source.value
		const charge = (steps: number): void => {
			ctx.chargeSteps(steps)
		}
		let found: Int32Array | undefined = matcher.exec(text, 0, charge)

		if (found === undefined) {
			return source
		}

		const out = new Output(ctx)
		const codes = parts.codes
		let position = 0

		while (found !== undefined) {
			const start: number = found[0]!
			const end: number = found[1]!

			// The template walk is paid per part before it is done: Output.append charges only what it copies,
			// so a part that expands to nothing (`$&` on an empty match, a group that took no part) would be free.
			ctx.chargeSteps(codes.length / 3)
			out.append(text, position, start)

			for (let i = 0; i < codes.length; i += 3) {
				const kind = codes[i]!
				const a = codes[i + 1]!

				switch (kind) {
					case PART_LITERAL:
						out.append(template, a, codes[i + 2]!)
						break
					case PART_MATCH:
						out.append(text, start, end)
						break
					case PART_BEFORE:
						out.append(text, 0, start)
						break
					case PART_AFTER:
						out.append(text, end, text.length)
						break
					default: {
						const groupStart = found[2 * a]!
						const groupEnd = found[2 * a + 1]!

						if (groupStart >= 0 && groupEnd >= 0) {
							out.append(text, groupStart, groupEnd)
						}
					}
				}
			}

			position = end

			if (!this.global) {
				break
			}

			const from: number = end === start ? end + 1 : end

			found = from <= text.length ? matcher.exec(text, from, charge) : undefined
		}

		out.append(text, position, text.length)

		return stringValue(out.finish())
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Replace's template and output

const PART_LITERAL = 0 // a, b: a range of the template
const PART_MATCH = 1 // $&
const PART_BEFORE = 2 // $`
const PART_AFTER = 3 // $'
const PART_GROUP = 4 // a: the group number

const DOLLAR = 0x24

interface Template {
	// Three numbers per part: kind, a, b.
	readonly codes: readonly number[]
	// Whether any part reads a capture group.
	readonly groups: boolean
}

function digitAt(text: string, at: number): number {
	const code = at < text.length ? text.charCodeAt(at) : -1

	return code >= 0x30 && code <= 0x39 ? code - 0x30 : -1
}

// The template's parts, as JScript's GetSubstitution reads them: $$, $&, $`, $', then $nn (two digits naming an
// existing group) before $n (one digit naming an existing group); any other $ is literal. One pass, charged first.
function parseTemplate(ctx: MacroNativeContext, template: string, groups: number): Template {
	const length = template.length

	ctx.chargeSteps(length)

	const codes: number[] = []
	let usesGroups = false
	let literal = 0
	const flush = (end: number): void => {
		if (end > literal) {
			ctx.ledger.charge(3 * MACRO_LEDGER_COSTS.variantSlot)
			codes.push(PART_LITERAL, literal, end)
		}
	}
	const part = (kind: number, a: number, at: number, consumed: number): number => {
		flush(at)
		ctx.ledger.charge(3 * MACRO_LEDGER_COSTS.variantSlot)
		codes.push(kind, a, 0)
		literal = at + consumed

		return at + consumed
	}
	let at = 0

	while (at < length) {
		if (template.charCodeAt(at) !== DOLLAR || at + 1 >= length) {
			at++
			continue
		}

		const next = template.charCodeAt(at + 1)

		if (next === DOLLAR) {
			// "$$" is one "$": the first is kept as literal text, the second skipped.
			flush(at + 1)
			literal = at + 2
			at += 2
			continue
		}

		if (next === 0x26) {
			at = part(PART_MATCH, 0, at, 2)
			continue
		}

		if (next === 0x60) {
			at = part(PART_BEFORE, 0, at, 2)
			continue
		}

		if (next === 0x27) {
			at = part(PART_AFTER, 0, at, 2)
			continue
		}

		const first = digitAt(template, at + 1)

		if (first >= 0) {
			const second = digitAt(template, at + 2)
			const two = second >= 0 ? first * 10 + second : -1

			if (two >= 1 && two <= groups) {
				usesGroups = true
				at = part(PART_GROUP, two, at, 3)
				continue
			}

			if (first >= 1 && first <= groups) {
				usesGroups = true
				at = part(PART_GROUP, first, at, 2)
				continue
			}
		}

		at++
	}

	flush(length)

	return { codes, groups: usesGroups }
}

// Replace's output, charged as it grows: each piece pays its characters twice (the result and the buffer it is
// assembled in, as chargeBuilt does) and the work of copying them, and the running length is held to the per-value
// string cap (error 7) before anything is copied.
class Output {
	private readonly ctx: MacroNativeContext
	private readonly builder = new TextBuilder()
	private length = 0

	constructor(ctx: MacroNativeContext) {
		this.ctx = ctx
		ctx.ledger.charge(2 * MACRO_LEDGER_COSTS.stringBase)
	}

	append(text: string, start: number, end: number): void {
		const count = end - start

		if (count <= 0) {
			return
		}

		this.length += count
		checkStringChars(this.length)
		this.ctx.ledger.charge(2 * MACRO_LEDGER_COSTS.stringPerChar * count)
		this.ctx.chargeSteps(count)
		this.builder.range(text, start, end)
	}

	finish(): string {
		return this.builder.finish()
	}
}

// ---------------------------------------------------------------------------------------------------------------
// MatchCollection, Match and SubMatches

// The matches of one Execute: the source text (held, not copied) and each match's capture slots, width words per
// match ([start, end] of the match, then of each group; -1 for a group that did not take part).
export class MacroMatchCollection implements MacroNativeObject {
	readonly type = "object"
	readonly kind = "native"
	readonly className = "IMatchCollection2"
	readonly source: MacroScalar & { readonly type: "string" }
	readonly groups: number
	private readonly slots: Int32Array
	private readonly width: number
	private readonly matches: MacroMatch[]

	constructor(source: MacroScalar & { readonly type: "string" }, slots: Int32Array, width: number, groups: number, count: number) {
		this.source = source
		this.slots = slots
		this.width = width
		this.groups = groups
		this.matches = Array.from({ length: count }, (_, index) => new MacroMatch(this, index))
	}

	isType(name: string): boolean {
		switch (name) {
			case "matchcollection":
			case "imatchcollection":
			case "imatchcollection2":
			case "vbscript_regexp_55.matchcollection":
			case "vbscript_regexp_55.imatchcollection2":
				return true
			default:
				return false
		}
	}

	member(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		switch (name) {
			case "":
			case "item": {
				const index = longArg(ctx, required(bindArgs(args, names, INDEX_PARAMS), 0))

				return this.matches[index] ?? raise(5)
			}
			case "count":
				noArgs(args)

				return numberValue(this.matches.length, "long")
			default:
				return raise(438)
		}
	}

	assign(_ctx: MacroNativeContext, name: string): MacroNativeResult {
		return readOnly(MATCHES_MEMBERS.has(name))
	}

	enumerate(): MacroEnumerator {
		const matches = this.matches
		let position = 0

		return {
			next: () => matches[position++],
			visit: fn => {
				fn(this)
			}
		}
	}

	// The collection, its slots and its matches (one object entry each, as Execute charged them); the source text
	// is reported through visit.
	bytes(): number {
		return objectCost(0) + this.slots.byteLength + MACRO_LEDGER_COSTS.objectEntry * this.matches.length
	}

	visit(fn: (value: MacroValue) => void): void {
		fn(this.source)
	}

	// The start of match index's group (0: the whole match), or -1.
	start(index: number, group: number): number {
		return this.slots[index * this.width + 2 * group] ?? -1
	}

	end(index: number, group: number): number {
		return this.slots[index * this.width + 2 * group + 1] ?? -1
	}

	// The text of match index's group (0: the whole match): Empty for a group that did not take part, otherwise a
	// detached copy, charged before it is built (the source itself when the match covers all of it).
	text(ctx: MacroNativeContext, index: number, group: number): MacroScalar {
		const start = this.start(index, group)
		const end = this.end(index, group)

		if (start < 0 || end < 0) {
			return EMPTY
		}

		const source = this.source

		if (start === 0 && end === source.value.length) {
			return source
		}

		if (end <= start) {
			return EMPTY_STRING
		}

		chargeBuilt(ctx, end - start)

		return stringValue(sliceText(source.value, start, end))
	}
}

export class MacroMatch implements MacroNativeObject {
	readonly type = "object"
	readonly kind = "native"
	readonly className = "IMatch2"
	readonly owner: MacroMatchCollection
	readonly index: number
	// Made on first use; covered by the object entry Execute charged for the match.
	private subMatches: MacroSubMatches | undefined

	constructor(owner: MacroMatchCollection, index: number) {
		this.owner = owner
		this.index = index
	}

	isType(name: string): boolean {
		switch (name) {
			case "match":
			case "imatch":
			case "imatch2":
			case "vbscript_regexp_55.match":
			case "vbscript_regexp_55.imatch2":
				return true
			default:
				return false
		}
	}

	member(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		switch (name) {
			case "":
			case "value":
				noArgs(args)

				return this.owner.text(ctx, this.index, 0)
			case "firstindex":
				noArgs(args)

				return numberValue(this.owner.start(this.index, 0), "long")
			case "length":
				noArgs(args)

				return numberValue(this.owner.end(this.index, 0) - this.owner.start(this.index, 0), "long")
			case "submatches": {
				const subMatches = this.subMatches ?? new MacroSubMatches(this)

				this.subMatches = subMatches

				// `m.SubMatches(0)`: the arguments go to its default member, as late binding passes them.
				return args.length > 0 ? subMatches.member(ctx, "", args, names) : subMatches
			}
			default:
				return raise(438)
		}
	}

	assign(_ctx: MacroNativeContext, name: string): MacroNativeResult {
		return readOnly(MATCH_MEMBERS.has(name))
	}

	// Counted with its collection (bytes), reached through visit.
	bytes(): number {
		return 0
	}

	visit(fn: (value: MacroValue) => void): void {
		fn(this.owner)
	}
}

export class MacroSubMatches implements MacroNativeObject {
	readonly type = "object"
	readonly kind = "native"
	readonly className = "ISubMatches"
	private readonly match: MacroMatch

	constructor(match: MacroMatch) {
		this.match = match
	}

	isType(name: string): boolean {
		switch (name) {
			case "submatches":
			case "isubmatches":
			case "vbscript_regexp_55.submatches":
			case "vbscript_regexp_55.isubmatches":
				return true
			default:
				return false
		}
	}

	member(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		const owner = this.match.owner

		switch (name) {
			case "":
			case "item": {
				const index = longArg(ctx, required(bindArgs(args, names, INDEX_PARAMS), 0))

				if (index < 0 || index >= owner.groups) {
					return raise(5)
				}

				return owner.text(ctx, this.match.index, index + 1)
			}
			case "count":
				noArgs(args)

				return numberValue(owner.groups, "long")
			default:
				return raise(438)
		}
	}

	assign(_ctx: MacroNativeContext, name: string): MacroNativeResult {
		return readOnly(MATCHES_MEMBERS.has(name))
	}

	enumerate(ctx: MacroNativeContext): MacroEnumerator {
		const owner = this.match.owner
		const index = this.match.index
		let group = 0

		return {
			next: () => (group < owner.groups ? owner.text(ctx, index, ++group) : undefined),
			visit: fn => {
				fn(this)
			}
		}
	}

	// Counted with its collection (bytes), reached through visit.
	bytes(): number {
		return 0
	}

	visit(fn: (value: MacroValue) => void): void {
		fn(this.match)
	}
}

// ---------------------------------------------------------------------------------------------------------------
// The class table

const newRegExp: MacroClassFactory = () => new MacroRegExp()

// VBScript.RegExp by every name `New` and CreateObject accept (lower-case), merged into classes.ts
// MACRO_LIBRARY_CLASSES. The allow-list is resolve.ts MACRO_CREATABLE_CLASSES.
export const MACRO_REGEXP_CLASSES: ReadonlyMap<string, MacroClassFactory> = new Map<string, MacroClassFactory>([
	["regexp", newRegExp],
	["vbscript.regexp", newRegExp],
	["vbscript_regexp_55.regexp", newRegExp]
])
