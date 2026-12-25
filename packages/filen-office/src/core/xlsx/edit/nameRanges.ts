import { takesOneValue } from "../../sheet/functions/valueArguments"
import {
	ARRAY_RESULTS,
	holdsArrayConstant,
	legacyIntersections,
	manyCells,
	positionedNames,
	sameSheet,
	singleReference
} from "../../sheet/refs/formulaRefs"
import type { XlsxDefinedName, XlsxWorkbookModel } from "../model/types"

// The defined names of a workbook a typed formula reads as arrays: the text that decides whether it is a dynamic array
// (typedSpills) sees a range only where one is written, so a name of one is read as its reference. An older formula is
// shown with an @ before the same names (legacyIntersections), so typed or pasted again it stays what it is.

// "cells": more than one cell (a range, a table's column). "array": what may give more than one value, as its text tells
// (OFFSET, A1:INDEX(...), an operation over a range, an array constant). "one": one value, or a LAMBDA.
type NameKind = "cells" | "array" | "one"

const LAMBDA = /^\s*(?:_xlfn\.)?LAMBDA\s*\(/i
const CONSTANT = /^\s*(?:"(?:[^"]|"")*"|TRUE|FALSE|[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?%?)\s*$/i
const STRUCTURED = /^\s*[\p{L}_\\][\p{L}\p{N}_.\\]*\[[^"()]*\]\s*$/u
const NAME = /^\s*(?:(?:'((?:[^']|'')+)'|([\p{L}\p{N}_.]+))!)?([\p{L}_\\][\p{L}\p{N}_.\\]*)\s*$/u
// The functions giving what one of their arguments is, a range too.
const PASSES = new Set(["CHOOSE", "IF", "IFERROR", "IFNA", "IFS", "LET", "SWITCH"])
const PREFIXES = /^(?:_xlfn\.|_xlws\.)+/i
// What a name that may give more than one value is read as: any range decides alike.
const SOME_RANGE = { formula: "$A$1:$B$2", scope: null } as const
// Names read through one another at most; past it, one reads itself.
const DEPTH = 32

interface Definition {
	readonly defined: XlsxDefinedName
	kind: NameKind | null
}

const known = new WeakMap<XlsxWorkbookModel, NamedRanges>()

// The workbook's names as they are now, read again only once they changed: the same object means the same names.
export function namedRanges(workbook: XlsxWorkbookModel): NamedRanges {
	const held = known.get(workbook)

	if (held?.version === workbook.changes.namesVersion) return held

	const read = new NamedRanges(workbook)

	known.set(workbook, read)

	return read
}

export class NamedRanges {
	readonly version: number
	// Whether a sheet has names of its own, so that a name may mean something else on each.
	readonly scoped: boolean
	private readonly workbook: XlsxWorkbookModel
	private readonly definitions = new Map<string, Definition[]>()
	private upper: ReadonlySet<string> | null = null

	constructor(workbook: XlsxWorkbookModel) {
		this.workbook = workbook
		this.version = workbook.changes.namesVersion
		this.scoped = workbook.definedNames.some(defined => defined.sheet !== null && !defined.name.startsWith("_xlnm."))

		for (const defined of workbook.definedNames) {
			const upper = defined.name.toUpperCase()
			const found = this.definitions.get(upper)

			if (found === undefined) this.definitions.set(upper, [{ defined, kind: null }])
			else found.push({ defined, kind: null })
		}
	}

	// The names of every sheet and the workbook, upper case.
	get names(): ReadonlySet<string> {
		return (this.upper ??= new Set(this.definitions.keys()))
	}

	// Whether the workbook has a name `name`, on any sheet.
	has(name: string): boolean {
		return this.definitions.has(name.toUpperCase())
	}

	// Whether `name`, as a formula on `sheet` reads it, may be more than one value: the names `resolved` looks for.
	many(name: string, sheet: string): boolean {
		return this.kindOf(this.find(name.toUpperCase(), sheet)) !== "one"
	}

	// A formula at the cell `row`, `col` of `sheet` as typedSpills judges it: its names of more than one cell as their
	// references, those that may give more than one value as a range (`cells` false); null when it reads neither.
	resolved(formula: string, sheet: string, row: number, col: number): { readonly text: string; readonly cells: boolean } | null {
		if (this.definitions.size === 0) return null

		let reads = false
		let cells = true
		const text = positionedNames(formula, sheet, row, col, (upper, from) => {
			const found = this.find(upper, from)
			const kind = this.kindOf(found)

			if (kind !== "one") reads = true
			if (kind === "array") cells = false

			return kind === "one" || found === undefined
				? undefined
				: kind === "array"
					? SOME_RANGE
					: { formula: found.defined.formula, scope: this.scopeOf(found.defined) }
		})

		return reads ? { text: text ?? formula, cells } : null
	}

	// A sheet's own name before the workbook's.
	private find(upper: string, sheet: string): Definition | undefined {
		const found = this.definitions.get(upper)

		return (
			found?.find(({ defined }) => defined.sheet !== null && sameSheet(this.scopeOf(defined) ?? "", sheet)) ??
			found?.find(({ defined }) => defined.sheet === null)
		)
	}

	// The name of the sheet a name is defined on, null for a workbook name.
	private scopeOf(defined: XlsxDefinedName): string | null {
		return defined.sheet === null ? null : (this.workbook.sheet(defined.sheet)?.name ?? null)
	}

	private kindOf(definition: Definition | undefined, depth = 0): NameKind {
		if (definition === undefined || depth > DEPTH) return "one"

		if (definition.kind !== null) return definition.kind

		// Until it is known, for a name reading itself.
		definition.kind = "one"
		definition.kind = this.read(definition, depth)

		return definition.kind
	}

	private read({ defined }: Definition, depth: number): NameKind {
		const { formula } = defined
		const single = singleReference(formula.trim())

		if (single !== null && single.area !== null) return !single.external && manyCells(single) ? "cells" : "one"
		if (STRUCTURED.test(formula)) return "cells"
		if (LAMBDA.test(formula) || CONSTANT.test(formula)) return "one"

		// Another name, on the sheet it says or its own.
		const [, quoted, sheet, name] = NAME.exec(formula) ?? []
		const target =
			name === undefined
				? undefined
				: this.find(name.toUpperCase(), quoted?.replaceAll("''", "'") ?? sheet ?? this.scopeOf(defined) ?? "")

		if (target !== undefined) return this.kindOf(target, depth + 1)

		return this.givesMany(formula, this.scopeOf(defined) ?? "", depth) ? "array" : "one"
	}

	// Whether a definition may give more than one value: Excel would show an @ in it, were it an older formula's.
	private givesMany(formula: string, scope: string, depth: number): boolean {
		return (
			holdsArrayConstant(formula) ||
			legacyIntersections(
				formula,
				(name, index) => PASSES.has(name) || takesOneValue(name, index),
				name => !ARRAY_RESULTS.has(name.replace(PREFIXES, "").toUpperCase()),
				(name, sheet) => this.kindOf(this.find(name.toUpperCase(), sheet ?? scope), depth + 1) !== "one"
			) !== formula
		)
	}
}
