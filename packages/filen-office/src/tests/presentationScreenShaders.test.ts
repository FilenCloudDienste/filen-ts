import { describe, expect, it } from "vitest"
import { screenFragment, type ScreenEffect } from "../react/presentation/show/webgl/shaders"

// The full-stage particle shaders, run from their GLSL source in single precision (no WebGL2 here): every pixel of a
// honeycomb cell gets the same cell centre (the seed of the cell's delay), and glitter is the plain slide wherever its
// cells rest. The interpreter covers the part of GLSL those functions use.

type Value = number | boolean | string | readonly number[]
type Scope = Map<string, Value>
type Expression = (scope: Scope) => Value
// Runs a statement; a value is what the function returns.
type Statement = (scope: Scope) => Value | undefined

const TYPES = new Set(["float", "int", "bool", "vec2", "vec3", "vec4"])
const SWIZZLE = "xyzwrgba"
const PRECEDENCE: Readonly<Record<string, number>> = {
	"||": 1,
	"&&": 2,
	"==": 3,
	"<": 4,
	">": 4,
	"<=": 4,
	">=": 4,
	"+": 5,
	"-": 5,
	"*": 6,
	"/": 6
}

const f32 = Math.fround
const list = (value: Value): readonly number[] => (typeof value === "object" ? value : [Number(value)])

// Componentwise, a scalar applying to every component.
function each(values: readonly Value[], apply: (...parts: number[]) => number): Value {
	const parts = values.map(list)
	const size = Math.max(...parts.map(part => part.length))
	const out = Array.from({ length: size }, (_, k) => f32(apply(...parts.map(part => part[part.length === 1 ? 0 : k] ?? 0))))

	return values.some(value => typeof value === "object") ? out : (out[0] ?? 0)
}

const dot = (a: Value, b: Value): number => list(each([a, b], (x, y) => x * y)).reduce((sum, part) => f32(sum + part))

const BUILTINS: Readonly<Record<string, (...args: Value[]) => Value>> = {
	abs: (...args) => each(args, Math.abs),
	clamp: (...args) => each(args, (x, low, high) => Math.min(Math.max(x, low), high)),
	cos: (...args) => each(args, Math.cos),
	dot,
	floor: (...args) => each(args, Math.floor),
	fract: (...args) => each(args, x => x - Math.floor(x)),
	max: (...args) => each(args, Math.max),
	min: (...args) => each(args, Math.min),
	mod: (...args) => each(args, (x, y) => x - f32(y * Math.floor(f32(x / y)))),
	pow: (...args) => each(args, Math.pow),
	sin: (...args) => each(args, Math.sin)
}

function binary(op: string, a: Value, b: Value): Value {
	switch (op) {
		case "||":
			return a === true || b === true
		case "&&":
			return a === true && b === true
		case "==":
			return a === b
		case "<":
			return a < b
		case ">":
			return a > b
		case "<=":
			return a <= b
		case ">=":
			return a >= b
		case "+":
			return each([a, b], (x, y) => x + y)
		case "-":
			return each([a, b], (x, y) => x - y)
		case "*":
			return each([a, b], (x, y) => x * y)
		default:
			return each([a, b], (x, y) => x / y)
	}
}

// The functions of a shader by name, over `globals` (its uniforms and inputs) and `texture`.
function shader(effect: ScreenEffect, globals: Scope, texture: (name: string, uv: readonly number[]) => Value) {
	const tokens =
		screenFragment(effect)
			.replace(/^#.*$|\/\/.*$/gmu, "")
			.match(/\d+\.?\d*(?:e-?\d+)?|\w+|[<>=]=|\|\||&&|[^\s\w]/gu) ?? []
	const functions = new Map<string, (...args: Value[]) => Value>()
	let at = 0

	const take = (expected?: string): string => {
		const token = tokens[at++] ?? ""

		if (expected !== undefined && token !== expected) throw new Error(`expected ${expected}, got ${token}`)

		return token
	}
	const accept = (token: string): boolean => {
		if (tokens[at] !== token) return false

		at++

		return true
	}

	function call(name: string, args: readonly Value[]): Value {
		if (name === "float") return f32(Number(args[0]))
		if (name.startsWith("vec")) {
			const parts = args.flatMap(list)

			return parts.length === 1 ? Array.from({ length: Number(name[3]) }, () => parts[0] ?? 0) : parts
		}
		if (name === "texture") return texture(String(args[0]), list(args[1] ?? []))

		const run = functions.get(name) ?? BUILTINS[name]

		if (run === undefined) throw new Error(`no function ${name}`)

		return run(...args)
	}

	function operand(): Expression {
		if (accept("-")) {
			const value = operand()

			return scope => each([value(scope)], x => -x)
		}

		let out: Expression

		if (accept("(")) {
			out = expression()
			take(")")
		} else {
			const token = take()

			if (/^\d/u.test(token)) {
				const value = f32(Number(token))

				out = () => value
			} else if (accept("(")) {
				const args: Expression[] = []

				while (!accept(")")) {
					args.push(expression())
					accept(",")
				}

				out = scope =>
					call(
						token,
						args.map(arg => arg(scope))
					)
			} else {
				out = scope => {
					const value = scope.get(token) ?? globals.get(token)

					if (value === undefined) throw new Error(`no variable ${token}`)

					return value
				}
			}
		}

		while (accept(".")) {
			const of = out
			const picks = [...take()].map(letter => SWIZZLE.indexOf(letter) % 4)

			out = scope => {
				const from = list(of(scope))
				const picked = picks.map(pick => from[pick] ?? 0)

				return picked.length === 1 ? (picked[0] ?? 0) : picked
			}
		}

		return out
	}

	function expression(level = 0): Expression {
		let left = operand()

		for (;;) {
			const op = tokens[at] ?? ""
			const precedence = PRECEDENCE[op] ?? 0

			if (precedence <= level) break

			at++

			const [a, b] = [left, expression(precedence)]

			left = scope => binary(op, a(scope), b(scope))
		}

		if (level > 0 || !accept("?")) return left

		const yes = expression()

		take(":")

		const no = expression()

		return scope => (left(scope) === true ? yes(scope) : no(scope))
	}

	function statement(): Statement {
		if (accept("if")) {
			take("(")

			const condition = expression()

			take(")")

			const then = statement()

			return scope => (condition(scope) === true ? then(scope) : undefined)
		}

		if (accept("return")) {
			const value = expression()

			take(";")

			return value
		}

		accept("const")
		if (TYPES.has(tokens[at] ?? "")) at++

		const name = take()

		take("=")

		const value = expression()

		take(";")

		return scope => {
			scope.set(name, value(scope))

			return undefined
		}
	}

	while (at < tokens.length) {
		if (tokens[at] === "const") {
			statement()(globals)

			continue
		}

		const [, name = "", next] = tokens.slice(at, at + 3)

		// A declaration without a body (precision, in, out, uniform), and main, which only calls the effect.
		if (next !== "(" || name === "main") {
			while (take() !== (name === "main" ? "}" : ";")) continue

			continue
		}

		at += 3

		const names: string[] = []
		const body: Statement[] = []

		while (!accept(")")) {
			at++
			names.push(take())
			accept(",")
		}

		take("{")

		while (!accept("}")) body.push(statement())

		functions.set(name, (...args) => {
			const scope: Scope = new Map(names.map((parameter, k) => [parameter, args[k] ?? 0]))

			for (const run of body) {
				const value = run(scope)

				if (value !== undefined) return value
			}

			throw new Error(`${name} returned nothing`)
		})
	}

	return call
}

const FROM = [0.25, 0.5, 0.75, 1]
const TO = [0.75, 0.5, 0.25, 1]
const BLACK = [0, 0, 0, 1]

describe("full-stage particle shaders", () => {
	it("gives every pixel of a hexagon the very same centre", () => {
		const [w, h] = [1280, 720]
		const call = shader("honeycomb", new Map(), () => FROM)
		// The centres met, by the lattice point they stand for.
		const centres = new Map<string, Set<string>>()
		let furthest = 0

		for (let y = 0; y < h; y++) {
			for (let x = 0; x < w; x += 40) {
				const px = f32((x + 0.5) / h / 0.14)
				const py = f32((y + 0.5) / h / 0.14)
				const [gx = 0, gy = 0, cx = 0, cy = 0] = list(call("hexCell", [[px, py]]))
				const point = `${String(Math.round(cx * 2))} ${String(Math.round(cy / 0.8660254))}`

				centres.set(point, (centres.get(point) ?? new Set()).add(`${String(cx)} ${String(cy)}`))
				furthest = Math.max(furthest, Math.abs(cx + gx - px), Math.abs(cy + gy - py), Number(call("hexDist", [[gx, gy]])) - 0.5)
			}
		}

		expect(centres.size).toBeGreaterThan(80)
		expect([...centres].filter(([, met]) => met.size > 1)).toEqual([])
		// Each pixel lies in the hexagon of its centre.
		expect(furthest).toBeLessThan(1e-5)
	})

	it.each([0, 1])("glitter is the plain slide wherever its cells rest (pattern %i)", mode => {
		const [w, h] = [1920, 1080]
		const globals: Scope = new Map<string, Value>([
			["uFrom", "from"],
			["uTo", "to"],
			["uMode", mode],
			["uDir", [-1, 0]],
			["uAspect", f32(w / h)]
		])
		const call = shader("glitter", globals, name => (name === "from" ? FROM : TO))
		const at = (progress: number, x: number, y: number): string => {
			globals.set("uP", f32(progress))
			globals.set("vUv", [f32((x + 0.5) / w), f32((y + 0.5) / h)])

			return String(call("glitter", []))
		}
		// The slide's diagonal is an edge between diamonds.
		const diagonal = Array.from({ length: h }, (_, k) => k)

		expect(diagonal.filter(k => at(0, k, k) !== String(FROM))).toEqual([])
		expect(diagonal.filter(k => at(1, k, k) !== String(TO))).toEqual([])
		// Turning cells still open on black.
		expect(diagonal.some(k => at(0.5, w - 1 - k, k) === String(BLACK))).toBe(true)
	})
})
