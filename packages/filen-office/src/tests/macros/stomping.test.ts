import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { locateMacroProject } from "../../core/macros/locate"
import { ovbaMacroProject, readOvbaProject, type OvbaProject } from "../../core/macros/ovba/modules"
import { OVBA_FIRST_RUNNABLE_CACHE_VERSION, OVBA_NO_CACHE_VERSION, isModuleStomped, stompedModules } from "../../core/macros/ovba/stomping"
import type { MacroProjectReadable } from "../../core/macros/types"
import { bytesSource } from "../../core/opc"
import { CORPUS_DIR } from "../corpusDir"
import { concat, memorySource, projectStreams, u16, u32, type FixtureModule, type FixtureProject } from "./fixtures/project"

// Office 2016+ (VBA 7): a version whose cache Office runs.
const VBA7 = 0xb2
const POINTER = 0x200

// A VBA 6/7 PerformanceCache whose line table has one entry per element: the p-code of that line, or its length
// in zero bytes (0 for a blank line). Big-endian when `little` is false.
function pcodeCache(lines: readonly (number | Uint8Array)[], little = true): Uint8Array {
	const word = (value: number): Uint8Array => (little ? u16(value) : u16(value).reverse())
	const dword = (value: number): Uint8Array => (little ? u32(value) : u32(value).reverse())
	const head = new Uint8Array(POINTER + 0x3c)

	head.set(dword(POINTER), 0x19)

	let offset = 0
	const pcode: Uint8Array[] = []
	const entries = lines.map(line => {
		const bytes = typeof line === "number" ? new Uint8Array(line) : line
		const entry = concat(new Uint8Array(4), word(bytes.length), new Uint8Array(2), dword(bytes.length === 0 ? 0xffffffff : offset))

		pcode.push(bytes, new Uint8Array(bytes.length % 2))
		offset += bytes.length + (bytes.length % 2)

		return entry
	})

	return concat(head, word(0xcafe), word(1), word(lines.length), ...entries, new Uint8Array(10), ...pcode)
}

// A [u16 length][text] record as p-code keeps a literal or comment (one byte per character, as in a single-byte
// codepage), padded to even when `pad`.
function text(value: string, pad = false): Uint8Array {
	const bytes = Uint8Array.from(value, character => character.charCodeAt(0))

	return concat(u16(bytes.length), bytes, new Uint8Array(pad ? bytes.length % 2 : 0))
}

// The p-code of a line holding only a `'` comment indented by `column` spaces, or only a `Rem` comment.
function comment(value: string, column = 0): Uint8Array {
	return concat(u16(0xe0), u16(column), text(value, true))
}

function rem(value: string): Uint8Array {
	return concat(u16(0xe7), text(value, true))
}

// A code line's p-code of `size` bytes holding the given records.
function code(size: number, ...records: readonly Uint8Array[]): Uint8Array {
	const bytes = new Uint8Array(size)
	let at = 0

	for (const record of records) {
		bytes.set(record, at)
		at += record.length + 2
	}

	return bytes
}

function vbaProjectStream(version: number): Uint8Array {
	return concat(u16(0x61cc), u16(version), Uint8Array.of(0, 0, 0))
}

async function project(modules: readonly FixtureModule[], version = VBA7): Promise<OvbaProject> {
	const fixture: FixtureProject = { modules }
	const streams = projectStreams(fixture)

	streams.set("VBA/_VBA_PROJECT", vbaProjectStream(version))

	const result = await readOvbaProject(memorySource(streams))

	if (!result.ok) {
		throw new Error(result.reason)
	}

	return result.project
}

const MODULE_SOURCE = 'Attribute VB_Name = "Module1"\r\nSub Hello()\r\n    MsgBox "Hi"\r\n\r\nEnd Sub\r\n'
// Sub Hello(), MsgBox, blank, End Sub.
const MODULE_PCODE = [8, code(14, text("Hi")), 0, 4]

describe("stomping", () => {
	it("does not flag a module whose source matches its p-code, nor one without p-code", async () => {
		const clean = await project([
			{ name: "Module1", kind: "standard", source: MODULE_SOURCE, performanceCache: pcodeCache(MODULE_PCODE) },
			{ name: "ThisWorkbook", kind: "document", source: 'Attribute VB_Name = "ThisWorkbook"\r\n', performanceCache: pcodeCache([]) },
			{ name: "Module2", kind: "standard", source: "Sub X()\r\nEnd Sub\r\n" }
		])

		expect(stompedModules(clean).size).toBe(0)
	})

	it("flags a blanked source whose p-code was kept", async () => {
		const blank = await project([
			{ name: "Module1", kind: "standard", source: 'Attribute VB_Name = "Module1"\r\n', performanceCache: pcodeCache(MODULE_PCODE) },
			{ name: "Module2", kind: "standard", source: "", performanceCache: pcodeCache([6, 20, 4]) },
			{ name: "Clean", kind: "standard", source: MODULE_SOURCE, performanceCache: pcodeCache(MODULE_PCODE) }
		])

		expect([...stompedModules(blank)]).toEqual(["Module1", "Module2"])
	})

	it("flags a source replaced by other code", async () => {
		const longer = await project([
			{
				name: "Module1",
				kind: "standard",
				source: 'Sub Hello()\r\n    MsgBox "Hi"\r\n    MsgBox "again"\r\nEnd Sub\r\n',
				performanceCache: pcodeCache([8, code(30, text("Hi")), 4])
			}
		])
		// Same line count, but code where the p-code has a blank line and the reverse.
		const shifted = await project([
			{
				name: "Module1",
				kind: "standard",
				source: 'Sub Hello()\r\n\r\n    MsgBox "Hi"\r\nEnd Sub\r\n',
				performanceCache: pcodeCache([8, code(30, text("Hi")), 0, 4])
			}
		])
		const comment = await project([
			{ name: "Module1", kind: "standard", source: "' nothing to see\r\n", performanceCache: pcodeCache([]) }
		])

		expect([...stompedModules(longer)]).toEqual(["Module1"])
		expect([...stompedModules(shifted)]).toEqual(["Module1"])
		expect([...stompedModules(comment)]).toEqual(["Module1"])
	})

	it("sets the stomped flag of the shared project model", async () => {
		const streams = projectStreams({
			modules: [
				{ name: "Module1", kind: "standard", source: "", performanceCache: pcodeCache([8, 4]) },
				{ name: "Module2", kind: "standard", source: "Sub X()\r\nEnd Sub", performanceCache: pcodeCache([8, 4]) }
			]
		})

		streams.set("VBA/_VBA_PROJECT", vbaProjectStream(VBA7))

		const result = await readOvbaProject(memorySource(streams))

		expect(result.ok).toBe(true)

		if (result.ok) {
			const model = ovbaMacroProject("ooxml", result, { stomped: stompedModules(result.project) }) as MacroProjectReadable

			expect(model.modules.map(module => [module.name, module.stomped])).toEqual([
				["Module1", true],
				["Module2", false]
			])
		}
	})

	it("reads logical lines as VBA compiles them", () => {
		// Continuations join physical lines; CR and LF alone break lines; hidden Attribute lines (kept by the splitter
		// when of another form) are not lines; a trailing break opens no line.
		const source =
			'Sub Macro1()\rAttribute Macro1.VB_ProcData.VB_Invoke_Func = "x"\n  MsgBox _\r\n    "a", _\r\n    vbOK\r\n\t \r\nEnd Sub\r\n'

		const msgBox = code(20, text("a"))

		expect(isModuleStomped(pcodeCache([8, msgBox, 0, 4]), source, VBA7)).toBe(false)
		expect(isModuleStomped(pcodeCache([8, msgBox, msgBox, msgBox, 0, 4]), source, VBA7)).toBe(true)
		expect(isModuleStomped(pcodeCache([8, msgBox, 0, 4, 0]), source, VBA7)).toBe(true)
		expect(isModuleStomped(pcodeCache([8, msgBox, 0, 4]), `${source}\r\n`, VBA7)).toBe(true)
		expect(isModuleStomped(pcodeCache([8, msgBox, 0, 4, 0]), `${source}\r\n`, VBA7)).toBe(false)
		expect(isModuleStomped(pcodeCache([]), "", VBA7)).toBe(false)
		// A lone "_" continuation, and "_" ending an identifier (no continuation).
		expect(isModuleStomped(pcodeCache([6, 4]), "x = a_\r\nEnd Sub", VBA7)).toBe(false)
		expect(isModuleStomped(pcodeCache([6]), "x = _\r\n_\r\n1", VBA7)).toBe(false)
	})

	it("reads a big-endian line table", () => {
		expect(isModuleStomped(pcodeCache([8, 4], false), "Sub X()\r\nEnd Sub\r\n", VBA7)).toBe(false)
		expect(isModuleStomped(pcodeCache([8, 0, 4], false), "Sub X()\r\nEnd Sub\r\n", VBA7)).toBe(true)
	})

	it("ignores caches no current Office runs", () => {
		const cache = pcodeCache([8, 20, 4])

		expect(isModuleStomped(cache, "", OVBA_NO_CACHE_VERSION)).toBe(false)
		expect(isModuleStomped(cache, "", 0x5e)).toBe(false)
		expect(isModuleStomped(cache, "", OVBA_FIRST_RUNNABLE_CACHE_VERSION - 1)).toBe(false)
		expect(isModuleStomped(cache, "", OVBA_FIRST_RUNNABLE_CACHE_VERSION)).toBe(true)
		expect(isModuleStomped(new Uint8Array(0), "", VBA7)).toBe(false)
	})

	it("flags a cache that is no readable line table, without throwing", () => {
		const good = pcodeCache([8, 4])
		const source = "Sub X()\r\nEnd Sub\r\n"
		const withByte = (at: number, value: number): Uint8Array => {
			const copy = good.slice()

			copy[at] = value

			return copy
		}
		const table = POINTER + 0x3c

		expect(isModuleStomped(good, source, VBA7)).toBe(false)
		// Too short for the pointer; the pointer past the end; a wrong magic.
		expect(isModuleStomped(new Uint8Array(20), source, VBA7)).toBe(true)
		expect(isModuleStomped(withByte(0x1c, 0xff), source, VBA7)).toBe(true)
		expect(isModuleStomped(withByte(table, 0), source, VBA7)).toBe(true)
		// A line count whose entries run past the end.
		expect(isModuleStomped(withByte(table + 5, 0xff), source, VBA7)).toBe(true)
		// A line's p-code past the end (its offset's high byte).
		expect(isModuleStomped(withByte(table + 6 + 8 + 3, 0x7f), source, VBA7)).toBe(true)
		// The table cut off.
		expect(isModuleStomped(good.subarray(0, good.length - 5), source, VBA7)).toBe(true)
	})

	it("never throws on arbitrary bytes", () => {
		let seed = 0x2545f491
		const next = (): number => {
			seed ^= seed << 13
			seed ^= seed >>> 17
			seed ^= seed << 5

			return seed >>> 0
		}
		const base = pcodeCache([8, 20, 0, 4])

		for (let round = 0; round < 2000; round++) {
			const bytes = round % 2 === 0 ? base.slice() : new Uint8Array(next() % 1200)

			for (let k = 0; k < 1 + (next() % 8); k++) {
				if (bytes.length > 0) {
					bytes[next() % bytes.length] = next() & 0xff
				}
			}

			expect(typeof isModuleStomped(bytes, "Sub X()\r\n  y _\r\n\r\nEnd Sub", VBA7)).toBe("boolean")
		}
	})

	it("flags a source blanked to comments, and passes the comment records VBA writes", () => {
		const stub = pcodeCache([8, 40, 4])

		// One comment (or a bare `'`) per line in place of the code, the shape kept.
		expect(isModuleStomped(stub, "'\r\n'\r\n'\r\n", VBA7)).toBe(true)
		expect(isModuleStomped(stub, "' Sub A()\r\n' x = 1\r\n' End Sub\r\n", VBA7)).toBe(true)
		expect(isModuleStomped(stub, "Rem\r\nRem\r\nRem\r\n", VBA7)).toBe(true)

		const source = "' Macro1\r\n    'x\r\n   Rem old\r\nREM\r\n"
		const macro1 = comment(" Macro1")
		const clean = [macro1, comment("x", 4), rem(" old"), rem("")]

		expect(isModuleStomped(pcodeCache(clean), source, VBA7)).toBe(false)
		// Another text, another indent, a record that does not fill the line, and code under a comment.
		expect(isModuleStomped(pcodeCache([comment(" Macro2"), ...clean.slice(1)]), source, VBA7)).toBe(true)
		expect(isModuleStomped(pcodeCache([macro1, comment("x", 2), ...clean.slice(2)]), source, VBA7)).toBe(true)
		expect(isModuleStomped(pcodeCache([concat(macro1, new Uint8Array(4)), ...clean.slice(1)]), source, VBA7)).toBe(true)
		expect(isModuleStomped(pcodeCache([code(12, text(" Macro1")), ...clean.slice(1)]), source, VBA7)).toBe(true)
		// An indent with a tab is not compared.
		expect(isModuleStomped(pcodeCache([comment("x", 9)]), "\t'x", VBA7)).toBe(false)
	})

	it("reads a continued comment line after its continuation record", () => {
		const source = "' a _\r\n  ' b\r\n"
		const continuation = concat(u16(0xa6), u16(4), new Uint8Array(4))

		// VBA drops the " _" and the line break: the text is " a" then "  ' b".
		expect(isModuleStomped(pcodeCache([concat(continuation, comment(" a  ' b"))]), source, VBA7)).toBe(false)
		expect(isModuleStomped(pcodeCache([concat(continuation, comment(" z  ' b"))]), source, VBA7)).toBe(true)
		expect(isModuleStomped(pcodeCache([comment(" a  ' b")]), source, VBA7)).toBe(true)
	})

	it("compares a non-ASCII comment by its length", () => {
		const source = "' \u0421\u043e\u0441\u0442\u0430\u0432"
		const record = (length: number): Uint8Array =>
			concat(u16(0xe0), u16(0), u16(length), Uint8Array.of(0x20), new Uint8Array(length - 1).fill(0xd1), new Uint8Array(length % 2))

		expect(isModuleStomped(pcodeCache([record(7)]), source, VBA7)).toBe(false)
		expect(isModuleStomped(pcodeCache([record(12)]), source, VBA7)).toBe(false)
		expect(isModuleStomped(pcodeCache([record(4)]), source, VBA7)).toBe(true)
		expect(isModuleStomped(pcodeCache([record(30)]), source, VBA7)).toBe(true)
	})

	it("flags a code line whose literals or comment are not in its p-code", () => {
		const source = (line: string): string => `Sub A()\r\n${line}\r\nEnd Sub\r\n`
		const check = (line: string, pcode: Uint8Array): boolean => isModuleStomped(pcodeCache([8, pcode, 4]), source(line), VBA7)

		expect(check('MsgBox "hi"', code(14, text("hi")))).toBe(false)
		expect(check('MsgBox "hi"', code(14, text("calc")))).toBe(true)
		expect(check('MsgBox "hi"', code(14))).toBe(true)
		// Literals in any order, a doubled quote kept once, a literal left open.
		expect(check('Range("A1").Copy Destination:=Range("B1")', code(30, text("B1"), text("A1")))).toBe(false)
		expect(check('MsgBox "a""b"', code(14, text('a"b')))).toBe(false)
		expect(check('MsgBox "a""b"', code(14, text("a"), text("b")))).toBe(true)
		expect(check('MsgBox "open', code(14, text("open")))).toBe(false)
		expect(check('MsgBox "open', code(14))).toBe(true)
		// A trailing comment, after `'` or `: Rem`, and a quote inside it, which is no literal.
		expect(check("x = 1 ' a \"note", code(16, text(' a "note')))).toBe(false)
		expect(check("x = 1 ' a \"note", code(16, text(" other")))).toBe(true)
		expect(check("x = 1: Rem note", code(16, text(" note")))).toBe(false)
		expect(check("x = 1: Rem note", code(16))).toBe(true)
	})

	it("reads a bracketed name as an identifier, not as a comment or literals", () => {
		const check = (line: string, pcode: Uint8Array): boolean =>
			isModuleStomped(pcodeCache([8, pcode, 4]), `Sub A()\r\n${line}\r\nEnd Sub\r\n`, VBA7)

		expect(check("['My Sheet'!A1].Value = 1", code(16))).toBe(false)
		expect(check('x = [SUM(IF(A1:A3="a",1))]', code(16))).toBe(false)
		expect(check("[Then: Rem x] = 1", code(16))).toBe(false)
		// A literal or comment outside the brackets is still required.
		expect(check("['My Sheet'!A1].Value = 1 ' note", code(16, text(" note")))).toBe(false)
		expect(check("['My Sheet'!A1].Value = 1 ' note", code(16))).toBe(true)
		expect(check("[A1].Value = 1 ' [note]", code(16))).toBe(true)
		expect(check("['My Sheet'!A1] = \"b\"", code(16, text("b")))).toBe(false)
		expect(check("['My Sheet'!A1] = \"b\"", code(16))).toBe(true)
		expect(check('["a"].x = "b"', code(16, text("a")))).toBe(true)
		// A bracket inside a literal opens no name.
		expect(check('x = "[" \' ]c', code(16, text("["), text(" ]c")))).toBe(false)
		expect(check('x = "[" \' ]c', code(16, text("[")))).toBe(true)
		// A bracket not closed on its line, or before the next one, is no name.
		expect(check("x = [a ' note", code(16))).toBe(true)
		expect(check("x = [a ' b _\r\n]", code(24))).toBe(true)
		expect(check("x = ['a[b]", code(16))).toBe(true)
		// The length bound counts the brackets' text like any identifier's.
		expect(check("['a b'] = 1", code(60))).toBe(false)
		expect(check("['a b'] = 1", code(61))).toBe(true)
	})

	it("flags a code line with more p-code than its text can compile to", () => {
		const source = "Sub A()\r\nx = 1\r\nEnd Sub\r\n"

		// "x = 1" is 5 characters: at most 4 * 5 + 16 bytes.
		expect(isModuleStomped(pcodeCache([8, 36, 4]), source, VBA7)).toBe(false)
		expect(isModuleStomped(pcodeCache([8, 40, 4]), source, VBA7)).toBe(true)
		// Blank runs count as one character, a continuation's blanks too.
		expect(isModuleStomped(pcodeCache([36]), "x    =   1", VBA7)).toBe(false)
		expect(isModuleStomped(pcodeCache([36]), "x = _\r\n    1", VBA7)).toBe(false)
		// Blanks inside a literal or comment, which p-code keeps byte for byte, count each.
		const blanks = " ".repeat(60)

		expect(isModuleStomped(pcodeCache([code(74, new Uint8Array(4), text(blanks))]), `s = "${blanks}"`, VBA7)).toBe(false)
		expect(isModuleStomped(pcodeCache([code(74, new Uint8Array(4), text(`${blanks}note`))]), `x = 1 '${blanks}note`, VBA7)).toBe(false)
		expect(isModuleStomped(pcodeCache([code(80, new Uint8Array(4), text(` "${blanks}"`))]), `x = 1 ' "${blanks}"`, VBA7)).toBe(false)
		// Collapsed blanks between tokens still do not.
		expect(isModuleStomped(pcodeCache([74]), `x =${blanks}1`, VBA7)).toBe(true)
		// A blank run inside a literal or comment counts its blanks once: 's = "a a a a a a a a a a"' is 25 characters
		// (at most 116 bytes), "x = 1 ' a a a a a" 17 (at most 84).
		const spaced = "a a a a a a a a a a"

		expect(isModuleStomped(pcodeCache([code(116, text(spaced))]), `s = "${spaced}"`, VBA7)).toBe(false)
		expect(isModuleStomped(pcodeCache([code(117, text(spaced))]), `s = "${spaced}"`, VBA7)).toBe(true)
		expect(isModuleStomped(pcodeCache([code(84, new Uint8Array(4), text(" a a a a a"))]), "x = 1 ' a a a a a", VBA7)).toBe(false)
		expect(isModuleStomped(pcodeCache([code(85, new Uint8Array(4), text(" a a a a a"))]), "x = 1 ' a a a a a", VBA7)).toBe(true)
	})

	it("checks a Rem comment after a line number, label, Then or Else", () => {
		const source = (line: string): string => `Sub A()\r\n${line}\r\nEnd Sub\r\n`
		const check = (line: string, pcode: Uint8Array): boolean => isModuleStomped(pcodeCache([8, pcode, 4]), source(line), VBA7)

		expect(check("10 Rem secret", code(16, new Uint8Array(4), text(" secret")))).toBe(false)
		expect(check("10 Rem secret", code(16))).toBe(true)
		expect(check("Label1: Rem secret", code(16, new Uint8Array(4), text(" secret")))).toBe(false)
		expect(check("Label1: Rem secret", code(16))).toBe(true)
		// A line number before code is no comment.
		expect(check("10 x = 1", code(16))).toBe(false)
		// A single-line If: `Rem` after `Then` or `Else` is a comment, in any case.
		expect(check("If x Then Rem secret", code(20, new Uint8Array(4), text(" secret")))).toBe(false)
		expect(check("If x Then Rem secret", code(20))).toBe(true)
		expect(check("If x THEN rem secret", code(20))).toBe(true)
		expect(check("If x Then y = 1 Else Rem secret", code(24, new Uint8Array(4), text(" secret")))).toBe(false)
		expect(check("If x Then y = 1 Else Rem secret", code(24))).toBe(true)
		// `Then` and `Else` start no statement inside a longer word or a literal.
		expect(check("If x Then y = 1 Else z = 1", code(24))).toBe(false)
		expect(check('MsgBox "Then Rem x"', code(20, text("Then Rem x")))).toBe(false)
	})

	it("flags an empty table with a large cache after it", () => {
		expect(isModuleStomped(concat(pcodeCache([]), new Uint8Array(400)), "", VBA7)).toBe(false)
		expect(isModuleStomped(concat(pcodeCache([]), new Uint8Array(5000)), "", VBA7)).toBe(true)
		expect(isModuleStomped(concat(pcodeCache([]), new Uint8Array(5000)), 'Attribute VB_Name = "A"\r\n', VBA7)).toBe(true)
	})

	it("flags a module whose text searches exceed the work budget, and stays quick", () => {
		// 5000 literals, each found only at the end of a 60000-byte line: 3e8 reads without the budget.
		const line = `x = ${Array.from({ length: 5000 }, () => '"a"').join(" & ")}`
		const pcode = concat(new Uint8Array(60_000), text("a"))
		const started = performance.now()

		expect(isModuleStomped(pcodeCache([pcode]), line, VBA7)).toBe(true)
		expect(performance.now() - started).toBeLessThan(1000)
		// The same line with the literal found at once passes.
		expect(isModuleStomped(pcodeCache([concat(text("a"), new Uint8Array(60_000))]), line, VBA7)).toBe(false)
	})
})

// --- Corpus: no clean file is flagged ---

const catalogue = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "..", "corpus", "catalogue.json"), "utf8")) as {
	files: { path: string }[]
}
const macroFiles = catalogue.files
	.filter(file => JSON.stringify(file).includes('"macros":1'))
	.map(file => file.path)
	.filter(path => existsSync(join(CORPUS_DIR, path)))

describe.skipIf(macroFiles.length === 0)("corpus files with macros", () => {
	it("have no stomped module", { timeout: 120_000 }, async () => {
		const flagged: string[] = []
		let modules = 0

		for (const path of macroFiles) {
			const location = await locateMacroProject(bytesSource(new Uint8Array(readFileSync(join(CORPUS_DIR, path)))))

			if (location.kind !== "located" || location.source.container === "odf") {
				continue
			}

			const result = await readOvbaProject(location.source)

			if (!result.ok) {
				continue
			}

			modules += result.project.modules.length

			for (const name of stompedModules(result.project)) {
				flagged.push(`${path}: ${name}`)
			}
		}

		expect(modules).toBeGreaterThan(0)
		expect(flagged).toEqual([])
	})
})
