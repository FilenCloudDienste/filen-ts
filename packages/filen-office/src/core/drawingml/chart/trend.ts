import type { TextParagraph, TextRun } from "../displayList"
import { plainParagraph, plainRun, type TextDefaults } from "../text"
import { formatNumber } from "./format"

// Trendline fits (§21.2.2.211) and their equation and R² label (c:dispEq, c:dispRSqr, c:trendlineLbl).

interface Polynomial {
	readonly centre: number
	readonly spread: number
	// Coefficients of u^(j + first), u = (x - centre) / spread.
	readonly coefficients: Float64Array
	readonly first: number
	readonly fixed: number | undefined
}

// Least-squares polynomial of `order` through the points, in x scaled (and centred unless the value at x = 0 is
// fixed) so high orders stay well conditioned; undefined with too few points or a singular system.
function solvePolynomial(xs: readonly number[], ys: readonly number[], order: number, fixed: number | undefined): Polynomial | undefined {
	const n = xs.length
	const terms = fixed === undefined ? order + 1 : order
	const first = fixed === undefined ? 0 : 1

	if (n < order + 1 || terms < 1) return undefined

	let centre = 0

	if (fixed === undefined) {
		for (const x of xs) centre += x

		centre /= n
	}

	let spread = 0

	for (const x of xs) spread = Math.max(spread, Math.abs(x - centre))

	spread = spread || 1

	// Normal equations: matrix (terms x terms) then the right-hand side, row by row.
	const width = terms + 1
	const system = new Float64Array(terms * width)
	const powers = new Float64Array(terms)

	for (let k = 0; k < n; k++) {
		const u = ((xs[k] ?? 0) - centre) / spread
		const target = (ys[k] ?? 0) - (fixed ?? 0)
		let power = first === 0 ? 1 : u

		for (let j = 0; j < terms; j++) {
			powers[j] = power
			power *= u
		}

		for (let r = 0; r < terms; r++) {
			const pr = powers[r] ?? 0

			for (let c = 0; c < terms; c++) system[r * width + c] = (system[r * width + c] ?? 0) + pr * (powers[c] ?? 0)

			system[r * width + terms] = (system[r * width + terms] ?? 0) + pr * target
		}
	}

	// Gaussian elimination with partial pivoting.
	for (let col = 0; col < terms; col++) {
		let pivot = col

		for (let r = col + 1; r < terms; r++)
			if (Math.abs(system[r * width + col] ?? 0) > Math.abs(system[pivot * width + col] ?? 0)) pivot = r

		const lead = system[pivot * width + col] ?? 0

		if (Math.abs(lead) < 1e-12 * n) return undefined

		if (pivot !== col) {
			for (let c = 0; c < width; c++) {
				const swap = system[col * width + c] ?? 0

				system[col * width + c] = system[pivot * width + c] ?? 0
				system[pivot * width + c] = swap
			}
		}

		for (let r = 0; r < terms; r++) {
			if (r === col) continue

			const factor = (system[r * width + col] ?? 0) / lead

			if (factor === 0) continue

			for (let c = col; c < width; c++) system[r * width + c] = (system[r * width + c] ?? 0) - factor * (system[col * width + c] ?? 0)
		}
	}

	const coefficients = new Float64Array(terms)

	for (let r = 0; r < terms; r++) coefficients[r] = (system[r * width + terms] ?? 0) / (system[r * width + r] ?? 1)

	return { centre, spread, coefficients, first, fixed }
}

function evaluate(polynomial: Polynomial): (x: number) => number {
	const { centre, spread, coefficients, first, fixed } = polynomial

	return (x: number): number => {
		const u = (x - centre) / spread
		let sum = 0

		for (let j = coefficients.length - 1; j >= 0; j--) sum = sum * u + (coefficients[j] ?? 0)

		return (fixed ?? 0) + (first === 0 ? sum : sum * u)
	}
}

export function fitPolynomial(
	xs: readonly number[],
	ys: readonly number[],
	order: number,
	fixed: number | undefined
): ((x: number) => number) | undefined {
	const polynomial = solvePolynomial(xs, ys, order, fixed)

	return polynomial === undefined ? undefined : evaluate(polynomial)
}

// The coefficients of x^0..x^order (the equation a label shows), from the scaled and centred form.
function expand(polynomial: Polynomial, order: number): number[] {
	const { centre, spread, coefficients, first, fixed } = polynomial
	const out = new Array<number>(order + 1).fill(0)

	out[0] = fixed ?? 0

	for (let j = 0; j < coefficients.length; j++) {
		const power = j + first
		const scaled = (coefficients[j] ?? 0) / spread ** power
		// (x - centre)^power by the binomial theorem.
		let binomial = 1

		for (let i = 0; i <= power; i++) {
			out[i] = (out[i] ?? 0) + scaled * binomial * (-centre) ** (power - i)
			binomial = (binomial * (power - i)) / (i + 1)
		}
	}

	return out
}

export type TrendType = "linear" | "poly" | "exp" | "log" | "power"

export interface TrendFit {
	readonly type: TrendType
	readonly curve: (x: number) => number
	// Linear and poly: the coefficients of x^0, x^1... Exp: [a, b] of y = a·e^(bx). Log: [a, b] of y = a·ln(x) + b.
	// Power: [a, b] of y = a·x^b.
	readonly coefficients: readonly number[]
	// Of the least-squares fit, on the logarithms it is fitted to (exp, log, power).
	readonly rSquared: number
}

// 1 - SSE / SST; with the intercept set, SST is taken about it (Office's uncentred R² for an intercept of 0).
function determination(us: readonly number[], vs: readonly number[], fit: (u: number) => number, fixed: number | undefined): number {
	const n = vs.length
	let mean = 0

	for (const v of vs) mean += v

	mean = fixed ?? mean / n

	let residual = 0
	let total = 0

	for (let k = 0; k < n; k++) {
		const v = vs[k] ?? 0
		const error = v - fit(us[k] ?? 0)

		residual += error * error
		total += (v - mean) * (v - mean)
	}

	return total > 0 ? 1 - residual / total : 1
}

// The fitted curve of a c:trendline over the points, as Office fits it: exponential, logarithmic and power fits
// are least squares on the logarithms and fail when a point has no logarithm. `intercept` (c:intercept) is NaN
// when not set; Office ignores it on logarithmic and power fits.
export function trendFit(
	type: string,
	xs: readonly number[],
	ys: readonly number[],
	order: number,
	intercept: number
): TrendFit | undefined {
	const fixed = Number.isFinite(intercept) ? intercept : undefined

	switch (type) {
		case "poly": {
			const degree = Number.isFinite(order) ? Math.max(2, Math.min(6, Math.round(order))) : 2
			const polynomial = solvePolynomial(xs, ys, degree, fixed)

			if (polynomial === undefined) return undefined

			const curve = evaluate(polynomial)

			return { type, curve, coefficients: expand(polynomial, degree), rSquared: determination(xs, ys, curve, fixed) }
		}
		case "exp": {
			if (ys.some(y => y <= 0)) return undefined

			const logs = ys.map(y => Math.log(y))
			const start = fixed !== undefined && fixed > 0 ? Math.log(fixed) : undefined
			const polynomial = solvePolynomial(xs, logs, 1, start)

			if (polynomial === undefined) return undefined

			const line = evaluate(polynomial)
			const [c0 = 0, c1 = 0] = expand(polynomial, 1)

			return { type, curve: x => Math.exp(line(x)), coefficients: [Math.exp(c0), c1], rSquared: determination(xs, logs, line, start) }
		}
		case "log": {
			if (xs.some(x => x <= 0)) return undefined

			const logs = xs.map(x => Math.log(x))
			const polynomial = solvePolynomial(logs, ys, 1, undefined)

			if (polynomial === undefined) return undefined

			const line = evaluate(polynomial)
			const [c0 = 0, c1 = 0] = expand(polynomial, 1)

			return {
				type,
				curve: x => (x > 0 ? line(Math.log(x)) : Number.NaN),
				coefficients: [c1, c0],
				rSquared: determination(logs, ys, line, undefined)
			}
		}
		case "power": {
			if (xs.some(x => x <= 0) || ys.some(y => y <= 0)) return undefined

			const us = xs.map(x => Math.log(x))
			const vs = ys.map(y => Math.log(y))
			const polynomial = solvePolynomial(us, vs, 1, undefined)

			if (polynomial === undefined) return undefined

			const line = evaluate(polynomial)
			const [c0 = 0, c1 = 0] = expand(polynomial, 1)

			return {
				type,
				curve: x => (x > 0 ? Math.exp(line(Math.log(x))) : Number.NaN),
				coefficients: [Math.exp(c0), c1],
				rSquared: determination(us, vs, line, undefined)
			}
		}
		default: {
			const polynomial = solvePolynomial(xs, ys, 1, fixed)

			if (polynomial === undefined) return undefined

			const curve = evaluate(polynomial)

			return { type: "linear", curve, coefficients: expand(polynomial, 1), rSquared: determination(xs, ys, curve, fixed) }
		}
	}
}

// A coefficient as Office's General shows it on a trendline label: about five significant digits.
function trendGeneral(value: number): string {
	const magnitude = Math.abs(value)

	if (magnitude === 0) return "0"
	if (magnitude < 1e-4 || magnitude >= 1e10)
		return value
			.toExponential(3)
			.replace(/\.?0+e/, "E")
			.replace(/E([+-])(\d)$/, "E$10$2")

	const decimals = magnitude >= 1 ? Math.max(0, 4 - Math.floor(Math.log10(magnitude))) : 4

	return String(Number(value.toFixed(decimals)))
}

const SUPERSCRIPT = 0.3

// The text of a trendline's label: its equation and R², each on its own line. `format` is the label's c:numFmt
// code (undefined for General). Exponents are superscript runs.
export function trendLabel(
	fit: TrendFit,
	equation: boolean,
	rSquared: boolean,
	format: string | undefined,
	props: TextDefaults,
	date1904: boolean
): TextParagraph[] {
	const number = (value: number): string =>
		format === undefined || format === "" ? trendGeneral(value) : formatNumber(value, format, date1904)
	const paragraphs: TextParagraph[] = []

	if (equation) {
		const runs: TextRun[] = []
		let text = "y = "
		const flush = (): void => {
			if (text !== "") runs.push(plainRun(text, props, false))

			text = ""
		}
		const raised = (exponent: string): void => {
			flush()
			runs.push({ ...plainRun(exponent, props, false), baseline: SUPERSCRIPT })
		}
		// A term after the first: its sign as the operator.
		const signed = (value: number, first: boolean): string =>
			first ? number(value) : value < 0 ? ` - ${number(-value)}` : ` + ${number(value)}`
		const [a = 0, b = 0] = fit.coefficients

		switch (fit.type) {
			case "exp":
				text += `${number(a)}e`
				raised(`${number(b)}x`)
				break
			case "power":
				text += `${number(a)}x`
				raised(number(b))
				break
			case "log":
				text += `${number(a)}ln(x)`

				if (/[1-9]/.test(number(b))) text += signed(b, false)
				break
			default: {
				let first = true

				for (let power = fit.coefficients.length - 1; power >= 0; power--) {
					const coefficient = fit.coefficients[power] ?? 0

					// A zero term is left out (an intercept set to 0, a vanishing coefficient), except a lone one.
					if (!/[1-9]/.test(number(coefficient)) && !(first && power === 0)) continue

					const term = signed(coefficient, first)

					// A unit coefficient of x is written as x alone.
					text += power >= 1 && /^( - | \+ |-)?1$/.test(term) ? term.slice(0, -1) : term
					first = false

					if (power >= 1) text += "x"
					if (power >= 2) raised(String(power))
				}
			}
		}

		flush()
		paragraphs.push({ ...plainParagraph("", props, "l"), runs })
	}

	if (rSquared) paragraphs.push(plainParagraph(`R² = ${number(fit.rSquared)}`, props, "l"))

	return paragraphs
}
