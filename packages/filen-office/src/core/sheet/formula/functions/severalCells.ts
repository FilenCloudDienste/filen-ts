import { OFFSET_FUNCTION, RANGE_FUNCTION } from "../../functions/engineNames"
import { childrenOf, unwrap, type PluginAst, type PluginCall } from "./plugin"

interface Node extends Partial<PluginCall> {
	readonly type: string
	readonly value?: unknown
	readonly expressionName?: string
}

const node = (value: object): PluginAst => value as unknown as PluginAst
const read = (ast: PluginAst): Node => ast as unknown as Node

const TWO = node({ type: "NUMBER", value: 2 })
const RANGE = node({ type: "FUNCTION_CALL", procedureName: "INDIRECT", args: [node({ type: "STRING", value: "A1:A2" })] })

// A syntax node's fields holding its operands.
const OPERANDS = ["args", "expression", "left", "right", "value"] as const

// Whether a height or width is a number written out, or left empty.
function written(ast: PluginAst): boolean {
	const { type, value } = read(unwrap(ast))

	return type === "NUMBER" || type === "EMPTY" || (type.endsWith("_UNARY_OP") && written(value as PluginAst))
}

// Whether text put together as the formula calculates spells a range.
function spellsRange(ast: PluginAst): boolean {
	const { type, value } = read(ast)

	return (type === "STRING" && String(value).includes(":")) || childrenOf(ast).some(spellsRange)
}

// Whether a name's expression is a call making a reference, or another name.
function isReference(ast: PluginAst): boolean {
	const { procedureName, expressionName } = read(unwrap(ast))

	return expressionName !== undefined || [OFFSET_FUNCTION, RANGE_FUNCTION, "INDIRECT"].includes(procedureName ?? "")
}

// A formula's syntax with each reference whose size it calculates made one of several cells, whatever that size is now:
// OFFSET(A2,0,0,COUNTA(A2:A5)), INDIRECT("A2:A"&n), A2:INDEX(A:A,n). Null for one with none. `named`: the syntax of a
// defined name, undefined for no such name.
export function severalCells(root: PluginAst, named: (name: string) => PluginAst | undefined): PluginAst | null {
	// The names read, null for one with none, or being read.
	const names = new Map<string, PluginAst | null>()

	const visit = (ast: PluginAst): PluginAst => {
		const { procedureName, args = [], expressionName } = read(ast)

		if (expressionName !== undefined) {
			const name = expressionName.toUpperCase()

			if (!names.has(name)) {
				names.set(name, null)

				const own = named(expressionName)

				// Any other name's expression is calculated by itself, over arrays wherever the name stands.
				if (own !== undefined && isReference(own)) {
					const several = visit(own)

					if (several !== own) names.set(name, several)
				}
			}

			return names.get(name) ?? ast
		}

		if (procedureName === RANGE_FUNCTION) return RANGE
		if (procedureName === "INDIRECT" && args[0] !== undefined && read(unwrap(args[0])).type !== "STRING" && spellsRange(args[0]))
			return RANGE

		const next: Record<string, unknown> = {}
		const operand = (value: unknown, index = 0): unknown => {
			if (Array.isArray(value)) {
				const items = value.map(operand)

				return items.some((item, at) => item !== value[at]) ? items : value
			}

			if (typeof value !== "object" || value === null || !("type" in value)) return value

			const child = value as PluginAst

			return procedureName === OFFSET_FUNCTION && index > 2 && !written(child) ? TWO : visit(child)
		}

		for (const field of OPERANDS) {
			const value = (ast as unknown as Record<string, unknown>)[field]
			const changed = operand(value)

			if (changed !== value) next[field] = changed
		}

		return Object.keys(next).length === 0 ? ast : node({ ...ast, ...next })
	}
	const several = visit(root)

	return several === root ? null : several
}
