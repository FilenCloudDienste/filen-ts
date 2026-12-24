import { asErrorDTO, errorLogText, isSdkError, redactLogText } from "@/lib/sdk/errors"

export type LogLevel = "debug" | "info" | "warn" | "error"

export interface LogEntry {
	t: number
	level: LogLevel
	scope: string
	msg: string
}

// Read by the Advanced settings page so its copy always states the real cap.
export const LOG_RING_MAX = 500
const ring: LogEntry[] = []

// Fields a typed refusal carries its cause in; its message is often only the name of the call.
const REFUSAL_FIELDS = ["reason", "code", "failure"] as const

function refusalOf(error: Error): string | undefined {
	const fields = error as Partial<Record<(typeof REFUSAL_FIELDS)[number], unknown>>

	for (const field of REFUSAL_FIELDS) {
		const value = fields[field]

		if (typeof value === "string" && value !== "") {
			return redactLogText(value)
		}

		// An own number only: DOMException inherits a legacy one that says less than its name.
		if (typeof value === "number" && Object.hasOwn(error, field)) {
			return `${field} ${value.toString()}`
		}
	}

	return undefined
}

// JSON.stringify drops an Error's name and message and keeps only the wasm pointer of a live SDK error, so both go in
// as the redacted line of errorLogText, with an Error's refusal unless the line names it. Undefined for any other value.
function errorText(v: unknown): string | undefined {
	try {
		if (!(v instanceof Error) && !isSdkError(v)) {
			return undefined
		}

		const text = errorLogText(asErrorDTO(v))
		const refusal = v instanceof Error ? refusalOf(v) : undefined

		return refusal === undefined || text.includes(refusal) ? text : `${text} [${refusal}]`
	} catch {
		return "unreadable error"
	}
}

// lib.es5's JSON.stringify signature always claims `string`, but it genuinely returns
// `undefined` at runtime for top-level undefined/functions/symbols — a named helper with
// an explicit wider return type makes that honest at the call site, unlike a local `const`
// annotation (which strict-type-checked lint still narrows back to the literal call type).
function stringifyBigintSafe(v: unknown): string | undefined {
	return JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? `${x.toString()}n` : (errorText(x) ?? x)))
}

function safeInspect(v: unknown): string {
	try {
		return errorText(v) ?? stringifyBigintSafe(v) ?? String(v)
	} catch {
		return String(v)
	}
}

// A value for the console only (an error, with its stack in devtools), kept out of the ring a user exports.
class ConsoleOnly {
	readonly value: unknown

	constructor(value: unknown) {
		this.value = value
	}
}

export function consoleOnly(value: unknown): unknown {
	return new ConsoleOnly(value)
}

function push(level: LogLevel, scope: string, args: unknown[]): void {
	const parts: string[] = []
	let consoleArgs = args

	for (const [index, a] of args.entries()) {
		if (a instanceof ConsoleOnly) {
			if (consoleArgs === args) {
				consoleArgs = args.slice()
			}

			consoleArgs[index] = a.value
		} else {
			parts.push(typeof a === "string" ? a : safeInspect(a))
		}
	}

	ring.push({ t: Date.now(), level, scope, msg: parts.join(" ") })

	if (ring.length > LOG_RING_MAX) {
		ring.shift()
	}

	console[level](`[${scope}]`, ...consoleArgs)
}

export const log = {
	debug: (s: string, ...a: unknown[]) => {
		push("debug", s, a)
	},
	info: (s: string, ...a: unknown[]) => {
		push("info", s, a)
	},
	warn: (s: string, ...a: unknown[]) => {
		push("warn", s, a)
	},
	error: (s: string, ...a: unknown[]) => {
		push("error", s, a)
	},
	dump: (): LogEntry[] => [...ring]
}
