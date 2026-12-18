import { HyperFormula, SimpleRangeValue } from "hyperformula"
import { numberText } from "./plugin"

// The engine's complex-number functions (COMPLEX, IMSUM, IMPOWER, IMSQRT and the others giving "a+bi" text) write
// each part with every digit of a double: IMPOWER("2+3i",3) was -46.00000000000001+9.000000000000009i. Excel writes
// each part at its 15 significant digits ("Excel specifications and limits"): -46+9.00000000000001i. The engine's text
// is read back and written again so, as Excel writes a number as text (numberText: exponential from 1E+15 and below
// 1E-9, a capital exponent of two digits or more: 1.45239589016693E+43+2.26197257860301E+43i); the engine's complex
// parser, which reads only a lowercase exponent, is taught to read a capital one too.

type Method = (this: unknown, ...args: unknown[]) => unknown
type Coerce = (this: unknown, text: string) => unknown

let installed = false
let readsCapitalExponent = false

// The engine's complex parser (ArithmeticHelper's coerceStringToComplex) with a capital exponent read as a lowercase
// one, as Excel reads "1E+43+2i". Its helper is reached through a function plugin's, once.
function readCapitalExponent(plugin: unknown): void {
	readsCapitalExponent = true

	const helper = (plugin as { readonly arithmeticHelper?: unknown }).arithmeticHelper

	if (typeof helper !== "object" || helper === null) return

	const prototype = Object.getPrototypeOf(helper) as Record<string, unknown>
	const coerce = prototype["coerceStringToComplex"]

	if (typeof coerce !== "function") return

	prototype["coerceStringToComplex"] = function (this: unknown, text: string): unknown {
		return (coerce as Coerce).call(this, text.includes("E") ? text.replaceAll("E", "e") : text)
	}
}

function precise(value: number): number {
	return Number(value.toPrecision(15))
}

// A part's text as the engine writes it (JavaScript's text of a number).
function part(text: string): number | undefined {
	const value = text === "" || text === "+" ? 1 : text === "-" ? -1 : Number(text)

	return Number.isFinite(value) ? value : undefined
}

// The engine's text of a complex number, each part at 15 significant digits; undefined for text it did not write so.
export function complexText(text: string): string | undefined {
	const last = text.at(-1)

	if (last !== "i" && last !== "j") {
		const re = text === "" ? undefined : part(text)

		return re === undefined ? undefined : numberText(precise(re))
	}

	const body = text.slice(0, -1)
	let split = -1

	// The sign between the parts: past the first character and not an exponent's.
	for (let i = body.length - 1; i > 0; i--) {
		const char = body[i]

		if ((char === "+" || char === "-") && body[i - 1] !== "e" && body[i - 1] !== "E") {
			split = i

			break
		}
	}

	const re = split === -1 ? 0 : part(body.slice(0, split))
	const im = part(split === -1 ? body : body.slice(split))

	if (re === undefined || im === undefined) return undefined

	return complexOf(precise(re), precise(im), last)
}

// As the engine writes one (ArithmeticHelper's coerceComplexToString): a unit imaginary part without its 1.
function complexOf(re: number, im: number, symbol: string): string {
	if (im === 0) return numberText(re)

	const imaginary = `${im === 1 || im === -1 ? "" : numberText(Math.abs(im))}${symbol}`

	if (re === 0) return `${im < 0 ? "-" : ""}${imaginary}`

	return `${numberText(re)}${im < 0 ? "-" : "+"}${imaginary}`
}

function rounded(value: unknown): unknown {
	return typeof value === "string" ? (complexText(value) ?? value) : value
}

// Wraps the engine's complex-number functions (once) so their text is at Excel's precision.
export function installComplexPrecision(): void {
	if (installed) return

	installed = true

	const plugin = HyperFormula.getFunctionPlugin("IMSUM")

	if (plugin === undefined) throw new Error("No IMSUM")

	const prototype = plugin.prototype as unknown as Record<string, unknown>
	const methods = new Set(Object.values(plugin.implementedFunctions).map(definition => definition.method))

	for (const name of methods) {
		const method = prototype[name]

		if (typeof method !== "function") continue

		const run = method as Method

		prototype[name] = function (this: unknown, ...args: unknown[]): unknown {
			if (!readsCapitalExponent) readCapitalExponent(this)

			const result = run.apply(this, args)

			if (result instanceof SimpleRangeValue) {
				return result.isAdHoc() ? SimpleRangeValue.onlyValues(result.data.map(row => row.map(rounded) as typeof row)) : result
			}

			return rounded(result)
		}
	}
}
