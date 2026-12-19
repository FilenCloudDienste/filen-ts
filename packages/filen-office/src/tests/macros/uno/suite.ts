import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

// The UNO conformance subset: uno.json, shared by the test that runs it in Filen (unoConformance.test.ts)
// and the tool that records it in LibreOffice (record.ts).

export const UNO_DIR = dirname(fileURLToPath(import.meta.url))
export const UNO_FILE = join(UNO_DIR, "uno.json")

export type UnoProgramHost = "calc" | "writer"

export interface UnoResult {
	readonly output: readonly string[]
	readonly error?: number
}

export interface UnoProgram extends UnoResult {
	readonly id: string
	readonly host: UnoProgramHost
	// The body of Sub Main.
	readonly source: readonly string[]
}

export interface UnoDeviation {
	readonly id: string
	readonly filen: UnoResult
	readonly reason: string
}

export interface UnoSuite {
	readonly description: string
	readonly programs: readonly UnoProgram[]
	readonly deviations: readonly UnoDeviation[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isStrings(value: unknown): value is readonly string[] {
	return Array.isArray(value) && value.every(item => typeof item === "string")
}

function hasOnly(value: Record<string, unknown>, keys: readonly string[]): boolean {
	return Object.keys(value).every(key => keys.includes(key))
}

function resultOf(value: Record<string, unknown>, what: string): UnoResult {
	const { output, error } = value

	if (!isStrings(output) || (error !== undefined && !Number.isInteger(error))) {
		throw new Error(`bad result of ${what}`)
	}

	return error === undefined ? { output } : { output, error: error as number }
}

function programOf(value: unknown): UnoProgram {
	if (!isRecord(value) || !hasOnly(value, ["id", "host", "source", "output", "error"])) {
		throw new Error(`bad program ${JSON.stringify(value)}`)
	}

	const { id, host, source } = value

	if (typeof id !== "string" || (host !== "calc" && host !== "writer") || !isStrings(source)) {
		throw new Error(`bad program ${JSON.stringify(value)}`)
	}

	return { id, host, source, ...resultOf(value, id) }
}

function deviationOf(value: unknown): UnoDeviation {
	if (!isRecord(value) || !hasOnly(value, ["id", "filen", "reason"])) {
		throw new Error(`bad deviation ${JSON.stringify(value)}`)
	}

	const { id, filen, reason } = value

	if (typeof id !== "string" || !isRecord(filen) || !hasOnly(filen, ["output", "error"]) || typeof reason !== "string" || reason === "") {
		throw new Error(`bad deviation ${JSON.stringify(value)}`)
	}

	return { id, filen: resultOf(filen, id), reason }
}

export function loadUnoSuite(): UnoSuite {
	const file: unknown = JSON.parse(readFileSync(UNO_FILE, "utf8"))

	if (!isRecord(file) || !hasOnly(file, ["description", "programs", "deviations"])) {
		throw new Error("bad uno.json")
	}

	const { description, programs, deviations } = file

	if (typeof description !== "string" || !Array.isArray(programs) || !Array.isArray(deviations)) {
		throw new Error("bad uno.json")
	}

	return { description, programs: programs.map(programOf), deviations: deviations.map(deviationOf) }
}

// Output lines as compared: the spaces Debug.Print and Print # put around numbers trimmed.
export function comparable(result: UnoResult): UnoResult {
	const output = result.output.map(line => line.trim())

	return result.error === undefined ? { output } : { output, error: result.error }
}
