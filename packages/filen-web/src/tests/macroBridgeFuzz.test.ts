import { describe, expect, it } from "vitest"
import { type DeckOp, type ShapeRef, slideRef, type TextBody, type Xfrm } from "@filen/office/core/presentation"
import { MACRO_CELL, type MacroReply } from "@filen/office/core/macros/bridge/protocol"
import { MacroBridge, type MacroBridgeHost, type MacroDeckView, type MacroUiBridgeHost } from "@/features/office/macros/bridge"

// Mutation fuzz of the page side of the macro bridge: valid calls of every op, mutated (keys dropped, undeclared keys
// added, `__proto__` own keys, getters, functions, symbols, wrong typed arrays, edge numbers, oversized and hostile
// strings), served against recording hosts of each document kind. Every call must end in a reply (ok, refused or
// terminated) and never a throw; once a run is terminated every later call is too; a host only ever receives fresh
// plain data (no accessor, no own `__proto__`, no function, no foreign prototype, no link field), never a refused
// formula; and no intrinsic prototype changes. Seeded and reproducible; nightly runs raise the count through the
// environment.

// An empty variable falls back to the default, as in the office fuzzers.
const MUTANTS = Number(process.env["FILEN_WEB_MACRO_BRIDGE_FUZZ"] ?? "3000") || 3000
const SEED = Number(process.env["FILEN_WEB_MACRO_BRIDGE_FUZZ_SEED"] ?? "5150") || 5150
// Calls served on one bridge before a fresh one, so a run's budgets and its end are reached as well.
const CALLS_PER_BRIDGE = 12

const SIGNAL = new AbortController().signal
const OUTCOMES: ReadonlySet<string> = new Set(["ok", "refused", "terminated"])
// Keys no value a host receives may carry: whatever could hold or build a link.
const LINK_KEYS: ReadonlySet<string> = new Set(["hlinkClick", "hlinkMouseOver", "url", "href", "link", "hyperlink"])
const REFUSED_FORMULA = /HYPERLINK|INDIRECT|WEBSERVICE|\[/i

class Random {
	private state: number

	constructor(seed: number) {
		this.state = seed >>> 0 || 1
	}

	next(): number {
		this.state ^= this.state << 13
		this.state ^= this.state >>> 17
		this.state ^= this.state << 5

		return this.state >>> 0
	}

	below(limit: number): number {
		return limit <= 0 ? 0 : this.next() % limit
	}

	chance(oneIn: number): boolean {
		return this.below(oneIn) === 0
	}

	pick<T>(items: readonly T[]): T {
		return items[this.below(items.length)] as T
	}
}

// --- Seeds: one valid call of each op ---

type Kind = "sheet" | "docx" | "deck"

const A1 = { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }
const B2C3 = { startRow: 1, startCol: 1, endRow: 2, endCol: 2 }

function cells(entries: readonly string[]) {
	return {
		rows: Uint32Array.from(entries, (_, i) => i),
		cols: new Uint16Array(entries.length),
		kinds: new Uint8Array(entries.length).fill(MACRO_CELL.ENTRY),
		numbers: Float64Array.from(entries, (_, i) => i),
		strings: [...entries]
	}
}

const UI_SEEDS: readonly unknown[] = [
	{ op: "dialog.msgbox", prompt: "Hello", buttons: 0, title: "Macro" },
	{ op: "dialog.inputbox", prompt: "Value?", default: "1", type: 2 },
	{ op: "status", text: "working" }
]

const SEEDS: Readonly<Record<Kind, readonly unknown[]>> = {
	sheet: [
		...UI_SEEDS,
		{ op: "sheet.list" },
		{ op: "sheet.read", sheet: 1, range: B2C3, what: "values" },
		{ op: "sheet.write", sheet: 1, cells: cells(["1", "two", "=SUM(A1:A3)"]) },
		{ op: "sheet.command", command: { type: "format.apply", sheet: 1, ranges: [A1], patch: { bold: true, color: 0xff0000 } } },
		{ op: "sheet.command", command: { type: "cells.clear", sheet: 1, ranges: [A1, B2C3], what: "all" } },
		{ op: "sheet.command", command: { type: "axis.insert", sheet: 1, axis: "rows", spans: [{ at: 2, count: 3 }] } },
		{
			op: "sheet.command",
			command: { type: "axis.resize", sheet: 1, axis: "cols", indices: Uint32Array.of(1), sizes: Float32Array.of(20) }
		},
		{ op: "sheet.command", command: { type: "sheet.add", name: "New", index: 1 } },
		{ op: "sheet.command", command: { type: "sheet.rename", sheet: 1, name: "Renamed" } },
		{
			op: "sheet.command",
			command: {
				type: "sort.apply",
				sheet: 1,
				range: B2C3,
				orientation: "rows",
				header: false,
				caseSensitive: false,
				keys: [{ index: 1, descending: true }]
			}
		},
		{ op: "sheet.command", command: { type: "clipboard.paste", sheet: 1, at: { row: 4, col: 0 }, clip: 7, values: true } },
		{ op: "sheet.query", query: { type: "navigate", sheet: 1, row: 0, col: 0, direction: "down" } },
		{ op: "sheet.query", query: { type: "dataRegion", sheet: 1, row: 0, col: 0 } },
		{
			op: "sheet.query",
			query: { type: "find", sheet: 1, text: "x", matchCase: false, wholeCell: false, lookIn: "values", limit: 10 }
		},
		{ op: "sheet.query", query: { type: "formulaPreview", sheet: 1, formula: "=SUM(A1:B2)" } },
		{ op: "sheet.query", query: { type: "copy", sheet: 1, range: A1 } },
		{ op: "sheet.query", query: { type: "axisSize", sheet: 1, axis: "rows", spans: [{ at: 0, count: 2 }] } },
		{ op: "sheet.query", query: { type: "shapes", sheet: 1 } },
		{ op: "sheet.query", query: { type: "names" } },
		{ op: "ui.select", sheet: 1, ranges: [A1] }
	],
	docx: [
		...UI_SEEDS,
		{ op: "docx.read", story: "main", from: 0, to: 5 },
		{ op: "docx.replace", story: "main", from: 0, to: 5, text: "Howdy" },
		{
			op: "docx.format",
			story: "main",
			from: 0,
			to: 5,
			run: { bold: true, size: 12, color: 0xff },
			paragraph: { alignment: "center" }
		},
		{ op: "docx.find", story: "main", from: 0, to: 20, text: "world", matchCase: false, wholeWord: true, limit: 5 }
	],
	deck: [
		...UI_SEEDS,
		{ op: "deck.list" },
		{
			op: "deck.apply",
			ops: [
				{ op: "text.set", slide: 256, shape: 2, text: "one\rtwo" },
				{ op: "text.format", slide: 256, shape: 2, bold: true, size: 24, color: 0xff00 },
				{ op: "shape.xfrm", slide: 256, shape: 2, x: 10, y: 20, width: 100, height: 50, rotation: 90 },
				{ op: "shape.visible", slide: 256, shape: 2, visible: false },
				{ op: "shape.name", slide: 256, shape: 2, name: "A" },
				{ op: "shape.addTextbox", slide: 256, vertical: false, x: 0, y: 0, width: 100, height: 100 },
				{ op: "slide.add", index: 1, layout: 0 },
				{ op: "slide.duplicate", slide: 256 },
				{ op: "shape.delete", slide: 256, shape: 5 }
			]
		}
	]
}

// --- Mutation ---

const HOSTILE_KEYS = [
	"__proto__",
	"constructor",
	"prototype",
	"hlinkClick",
	"hlinkMouseOver",
	"url",
	"href",
	"file",
	"doc",
	"body",
	"formula"
]
const HOSTILE_STRINGS = [
	"",
	"x".repeat(5000),
	'=HYPERLINK("https://example.invalid")',
	'=INDIRECT("A1")',
	"=[Book.xlsx]Sheet1!A1",
	'=WEBSERVICE("https://example.invalid")',
	"=SUM(A1)",
	"‮evil‬",
	"\u0000\u0007",
	"javascript:alert(1)",
	"https://example.invalid",
	"main",
	"values",
	"rows",
	"text.set",
	"sheet.list"
]

function hostileValue(random: Random): unknown {
	switch (random.below(14)) {
		case 0:
			return random.pick([0, -1, -0, 1, 2 ** 31, 2 ** 32, 2 ** 53, -(2 ** 53), 1.5, 1e308])
		case 1:
			return random.pick([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])
		case 2:
			return random.pick(HOSTILE_STRINGS)
		case 3:
			return random.pick([null, undefined, true, false])
		case 4:
			return []
		case 5:
			return {}
		case 6:
			return Object.create(null) as object
		case 7:
			return random.pick([new Uint8Array(2), new Int32Array(1), new Float64Array(3), new Uint32Array(0), new ArrayBuffer(4)])
		case 8:
			return () => "called"
		case 9:
			return Symbol("s")
		case 10:
			return 10n
		case 11:
			return new Date(0)
		case 12:
			return JSON.parse('{"__proto__":{"polluted":true}}') as unknown
		default:
			return [{ ...A1 }, { ...A1 }]
	}
}

type Container = Record<string, unknown> | unknown[]

function isContainer(value: unknown): value is Container {
	return typeof value === "object" && value !== null && !ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer)
}

// Every container inside value (value first), with its path.
function containers(value: unknown, out: Container[] = []): Container[] {
	if (isContainer(value)) {
		out.push(value)

		// Through descriptors: a getter a mutation planted must not run here either.
		for (const key of Object.keys(value)) {
			containers(Object.getOwnPropertyDescriptor(value, key)?.value, out)
		}
	}

	return out
}

// A deep copy that keeps typed arrays and drops nothing structuredClone keeps.
function copy(value: unknown): unknown {
	return structuredClone(value)
}

function mutate(seed: unknown, random: Random): unknown {
	const call = copy(seed)
	const edits = 1 + random.below(3)

	for (let e = 0; e < edits; e++) {
		const targets = containers(call)

		if (targets.length === 0) {
			break
		}

		const target = random.pick(targets)

		const keys = Object.keys(target)

		switch (random.below(7)) {
			case 0: {
				// An undeclared key, `__proto__` included as an own data property.
				Object.defineProperty(target, random.pick(HOSTILE_KEYS), {
					value: hostileValue(random),
					enumerable: true,
					configurable: true,
					writable: true
				})
				break
			}
			case 1:
				if (keys.length > 0) {
					Reflect.deleteProperty(target, random.pick(keys))
				}

				break
			case 2:
			case 3:
				if (keys.length > 0) {
					Reflect.set(target, random.pick(keys), hostileValue(random))
				}

				break
			case 4:
				if (keys.length > 0) {
					// A getter in place of a value: it must never run.
					Object.defineProperty(target, random.pick(keys), {
						get: () => {
							throw new Error("a getter ran")
						},
						enumerable: true,
						configurable: true
					})
				}

				break
			case 5:
				if (Array.isArray(target)) {
					// Growth past a cap, or a hole.
					if (random.chance(2)) {
						target.length = target.length + 1 + random.below(3)
					} else {
						// The first item by descriptor (a planted getter stays unrun), pushed through the intrinsic (the
						// array's prototype may be gone).
						const first: unknown = Object.getOwnPropertyDescriptor(target, 0)?.value

						for (let i = 0; i < 5000; i++) {
							Array.prototype.push.call(target, first)
						}
					}
				} else if (keys.length > 0) {
					Reflect.set(target, random.pick(keys), random.pick(HOSTILE_STRINGS))
				}

				break
			default:
				Object.setPrototypeOf(target, random.chance(2) ? null : { inherited: true })
		}
	}

	return call
}

// --- Recording hosts ---

interface Received {
	readonly method: string
	readonly arg: unknown
}

function ui(received: Received[]): MacroUiBridgeHost {
	return {
		msgbox: request => {
			received.push({ method: "msgbox", arg: request })

			return { button: 1 }
		},
		inputbox: request => {
			received.push({ method: "inputbox", arg: request })

			return { value: "x" }
		},
		status: text => {
			received.push({ method: "status", arg: text })

			return {}
		}
	}
}

const SLIDE = slideRef(256)

function deckView(): MacroDeckView {
	const xfrm: Xfrm = { x: 10, y: 20, cx: 100, cy: 50, rot: 0, flipH: false, flipV: false }
	const body: TextBody = {
		bodyPr: { wrap: true },
		lstStyle: { levels: [] },
		paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "old", rPr: { sz: 2400 } }], endRPr: {} }]
	}

	return {
		deck: { size: { cx: 9_144_000, cy: 6_858_000 }, format: "pptx" },
		slides: () => [SLIDE, slideRef(300)],
		layouts: () => [{ ref: slideRef(2), type: "title", name: "Title Slide" }],
		shapeIds: slide => (slide === SLIDE ? new Set([2, 5]) : new Set()),
		xfrm: (target: ShapeRef) => (target.id === 2 ? xfrm : undefined),
		textBody: (target: ShapeRef) => Promise.resolve(target.id === 2 ? body : undefined)
	}
}

function host(kind: Kind, received: Received[]): MacroBridgeHost {
	const record =
		<T>(method: string, result: T) =>
		(arg: unknown): T => {
			received.push({ method, arg })

			return result
		}

	switch (kind) {
		case "sheet":
			return {
				kind,
				ui: ui(received),
				sheet: {
					sheets: () => [
						{ id: 1, name: "Sheet1" },
						{ id: 2, name: "Data" }
					],
					extent: () => ({ rows: 10, cols: 4 }),
					definedNames: () => [],
					list: () => ({ sheets: [], active: 1 }),
					read: record("read", { rows: 1, cols: 1, kinds: new Uint8Array(1), numbers: new Float64Array(1), strings: [] }),
					write: record("write", {}),
					command: record("command", {}),
					query: (query: unknown) => {
						received.push({ method: "query", arg: query })

						const queried = (query as { type: string }).type

						if (queried === "copy") return { clip: 7 }
						if (queried === "find") return { cells: new Uint32Array([0, 0]), more: false }
						if (queried === "formulaPreview") return { value: 3, error: false, rows: 1, cols: 1 }

						return { row: 0, col: 0 }
					},
					select: record("select", {})
				}
			}
		case "docx":
			return {
				kind,
				ui: ui(received),
				docx: {
					read: record("read", { text: "Hello world", paragraphs: Uint32Array.of(0), length: 11 }),
					replace: record("replace", {}),
					format: record("format", {}),
					find: record("find", { matches: new Uint32Array(0), more: false })
				}
			}
		default:
			return {
				kind,
				ui: ui(received),
				deck: {
					view: deckView(),
					list: () => ({ slides: [] }),
					apply: (op: DeckOp) => {
						received.push({ method: "apply", arg: op })

						return {}
					}
				}
			}
	}
}

// --- Invariants ---

const PROTOTYPES: ReadonlySet<unknown> = new Set([Object.prototype, Array.prototype, null])

// Why a value a host received is not fresh plain data, or undefined.
function receivedProblem(value: unknown, path: string, depth = 0): string | undefined {
	if (depth > 64) {
		return `${path}: nested past 64`
	}

	if (typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") {
		return `${path}: a ${typeof value}`
	}

	if (typeof value !== "object" || value === null) {
		return undefined
	}

	if (ArrayBuffer.isView(value)) {
		return undefined
	}

	if (!PROTOTYPES.has(Object.getPrototypeOf(value)) && !(value instanceof Set) && !(value instanceof Map)) {
		return `${path}: a foreign prototype`
	}

	for (const key of Reflect.ownKeys(value)) {
		if (typeof key === "symbol") {
			return `${path}: a symbol key`
		}

		if (key === "__proto__") {
			return `${path}: an own __proto__`
		}

		if (LINK_KEYS.has(key)) {
			return `${path}.${key}: a link field`
		}

		const descriptor = Object.getOwnPropertyDescriptor(value, key)

		if (descriptor?.get !== undefined || descriptor?.set !== undefined) {
			return `${path}.${key}: an accessor`
		}

		const problem = receivedProblem(descriptor?.value, `${path}.${key}`, depth + 1)

		if (problem !== undefined) {
			return problem
		}
	}

	return undefined
}

// A refused formula that reached a host's write or preview.
function formulaProblem(entry: Received): string | undefined {
	const arg = entry.arg as { cells?: { strings?: unknown }; type?: unknown; formula?: unknown } | undefined

	if (entry.method === "write" && Array.isArray(arg?.cells?.strings)) {
		for (const text of arg.cells.strings as unknown[]) {
			if (typeof text === "string" && text.startsWith("=") && REFUSED_FORMULA.test(text)) {
				return `wrote ${JSON.stringify(text)}`
			}
		}
	}

	if (
		entry.method === "query" &&
		arg?.type === "formulaPreview" &&
		typeof arg.formula === "string" &&
		REFUSED_FORMULA.test(arg.formula)
	) {
		return `previewed ${JSON.stringify(arg.formula)}`
	}

	return undefined
}

function intrinsicShapes(): string {
	return [Object.prototype, Array.prototype, Function.prototype, String.prototype, Number.prototype]
		.map(proto => Reflect.ownKeys(proto).map(String).sort().join(","))
		.join("|")
}

interface Outcome {
	readonly failures: readonly string[]
	readonly seen: ReadonlyMap<string, number>
}

async function campaign(): Promise<Outcome> {
	const random = new Random(SEED)
	const failures: string[] = []
	const seen = new Map<string, number>()
	const kinds: readonly Kind[] = ["sheet", "docx", "deck"]
	let served = 0

	while (served < MUTANTS) {
		const kind = random.pick(kinds)
		const received: Received[] = []
		const bridge = new MacroBridge(host(kind, received))
		let terminated = false

		for (let k = 0; k < CALLS_PER_BRIDGE && served < MUTANTS; k++, served++) {
			const seeds = SEEDS[kind]
			const call = random.chance(4)
				? copy(random.pick(seeds))
				: mutate(random.pick(random.chance(8) ? SEEDS[random.pick(kinds)] : seeds), random)
			const label = `#${String(served)} ${kind} (seed ${String(SEED)})`
			const before = received.length
			let reply: MacroReply

			try {
				reply = await bridge.serve(call, SIGNAL)
			} catch (error) {
				failures.push(`${label}: threw ${error instanceof Error ? error.message : String(error)}`)
				break
			}

			const outcome = (reply as { outcome?: unknown }).outcome

			if (typeof outcome !== "string" || !OUTCOMES.has(outcome)) {
				failures.push(`${label}: reply ${JSON.stringify(reply)}`)
				break
			}

			seen.set(outcome, (seen.get(outcome) ?? 0) + 1)

			if (terminated && outcome !== "terminated") {
				failures.push(`${label}: answered ${outcome} after the run was terminated`)
			}

			if (outcome === "terminated" && received.length > before && (reply as { reason?: unknown }).reason === "protocol") {
				// A protocol violation is found before any host is asked.
				const methods = received.slice(before).map(entry => entry.method)

				if (methods.length > 0 && !(kind === "deck" && methods.every(method => method === "apply"))) {
					failures.push(`${label}: a protocol violation reached ${methods.join(", ")}`)
				}
			}

			terminated ||= outcome === "terminated"

			for (const entry of received.slice(before)) {
				const problem = receivedProblem(entry.arg, entry.method) ?? formulaProblem(entry)

				if (problem !== undefined) {
					failures.push(`${label}: ${problem}`)
				}
			}

			if (failures.length >= 20) {
				return { failures, seen }
			}

			// One call past a termination shows the run stays ended; the next calls go to a fresh bridge.
			if (terminated && outcome === "terminated" && random.chance(2)) {
				// The loop's own increment is skipped by the break.
				served++
				break
			}
		}
	}

	return { failures, seen }
}

describe("macro bridge fuzz", () => {
	it("serves every seed call", async () => {
		for (const kind of ["sheet", "docx", "deck"] as const) {
			for (const seed of SEEDS[kind]) {
				const received: Received[] = []
				const bridge = new MacroBridge(host(kind, received))

				// A paste may only name a clip of the run's own copy.
				if (kind === "sheet") {
					await bridge.serve({ op: "sheet.query", query: { type: "copy", sheet: 1, range: A1 } }, SIGNAL)
				}

				const reply = await bridge.serve(copy(seed), SIGNAL)

				expect(reply.outcome, `${kind} ${JSON.stringify(seed)}: ${JSON.stringify(reply)}`).not.toBe("terminated")
			}
		}
	})

	it("answers every mutated call with a reply, and hands hosts only fresh plain data", async () => {
		const before = intrinsicShapes()
		const outcome = await campaign()

		expect(outcome.failures).toEqual([])
		// Both paths ran: calls served and calls that ended the run.
		expect(outcome.seen.get("ok") ?? 0).toBeGreaterThan(0)
		expect(outcome.seen.get("terminated") ?? 0).toBeGreaterThan(0)
		expect(intrinsicShapes()).toBe(before)
		expect(({} as { polluted?: unknown }).polluted).toBeUndefined()
	}, 120_000)
})
