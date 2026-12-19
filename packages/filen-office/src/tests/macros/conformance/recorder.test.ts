import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { createMacroObjectBuiltins } from "../../../core/macros/lang/builtins/objects"
import { MACRO_LIBRARY_CLASSES } from "../../../core/macros/lang/classes"
import { compileProject } from "../../../core/macros/lang/compile"
import { MACRO_EXCEL_INTRINSICS } from "../../../core/macros/model/constants"
import { splitAttributes } from "../../../core/macros/ovba/modules"
import { allBuiltins } from "../builtinsHarness"
import {
	actsOnMachine,
	compareRecording,
	outsideLatin1,
	type RecordedSnippet,
	recorderPlan,
	redirectPrint,
	type RecorderFile
} from "./recorder"
import { CONFORMANCE_DIR, expressionResult, loadAreas, loadDeviations, programLines } from "./suite"

// The Office recorder of the conformance suite (recorder.ts): the modules it writes and how a recording is compared.

const AREAS = loadAreas()
const PLAN = recorderPlan(AREAS)

// The snippets Filen's compiler refuses where Office's does not (pinned deviations).
const FILEN_COMPILE_GAPS = new Set(
	loadDeviations()
		.filter(d => d.filen === "!compile" || (typeof d.filen !== "string" && d.filen.output.includes("!compile")))
		.map(d => `${d.area}\u0000${d.snippet}`)
)

const GLOBALS: ReadonlySet<string> = new Set([
	"err",
	"doevents",
	"thisworkbook",
	"msgbox",
	...allBuiltins().keys(),
	...createMacroObjectBuiltins(MACRO_LIBRARY_CLASSES).keys()
])

// A batch's modules as the VBA editor imports them: the class header dropped, attributes split off.
function compileBatch(files: readonly RecorderFile[]): readonly { readonly name: string; readonly error: string | undefined }[] {
	const recorder = readFileSync(join(CONFORMANCE_DIR, "ConformanceRecorder.bas"), "utf8")
	const modules = [{ name: "ConformanceRecorder.bas", text: recorder }, ...files].map(file => {
		const isClass = file.name.endsWith(".cls")
		const text = isClass ? file.text.slice(file.text.indexOf("\r\nEND\r\n") + "\r\nEND\r\n".length) : file.text

		return { name: file.name.slice(0, -4), kind: isClass ? ("class" as const) : ("standard" as const), ...splitAttributes(text) }
	})
	const program = compileProject(modules, { language: "vba", globals: GLOBALS, intrinsics: MACRO_EXCEL_INTRINSICS })

	return program.modules.map(m => ({ name: m.name, error: m.error?.message }))
}

describe("macro conformance recorder", () => {
	it("writes batches whose modules all compile", () => {
		expect(PLAN.batches.length).toBeGreaterThan(1)

		for (const files of recorderPlan(AREAS, (area, snippet) => FILEN_COMPILE_GAPS.has(`${area}\u0000${snippet}`)).batches) {
			const errors = compileBatch(files).filter(m => m.error !== undefined)

			expect(errors).toEqual([])
		}
	})

	it("keeps module names unique within a batch", () => {
		for (const files of PLAN.batches) {
			const names = files.map(f => f.name.slice(0, -4).toLowerCase())

			expect(new Set(names).size).toBe(names.length)
		}
	})

	it("writes module text the VBA editor imports (Windows line ends, Latin-1)", () => {
		for (const file of PLAN.batches.flat()) {
			expect(file.text.replaceAll("\r\n", ""), file.name).not.toMatch(/[\r\n]/)
			expect(outsideLatin1(file.text), file.name).toBe(false)
		}
	})

	it("leaves the refusals, compile errors and End to be recorded by hand", () => {
		const manual = new Set(PLAN.manual.map(m => `${m.area}: ${m.snippet}`))

		for (const [expression] of AREAS.get("refusals")?.expressions ?? []) {
			expect(manual.has(`refusals: ${expression}`)).toBe(true)
		}

		expect(manual.has("statements: End stops the run")).toBe(true)
		expect(manual.has("statements: Option Explicit refuses an undeclared variable")).toBe(true)
		expect(manual.has("statements: Declare of a Win32 function")).toBe(true)
		expect(
			PLAN.batches.flat().some(f => /\bKill\b|\bShell\b|SaveSetting/i.test(f.name === "ConformanceRecorder.bas" ? "" : f.text))
		).toBe(false)
	})

	it("sends GetObject, a non-literal CreateObject and the Name file rename to hand recording", () => {
		expect(actsOnMachine('Set x = GetObject("C:\\a.xlsx")')).toBe(true)
		expect(actsOnMachine("Set x = CreateObject(cls)")).toBe(true)
		expect(actsOnMachine('Set x = CreateObject("Scripting.Dictionary" & s)')).toBe(true)
		expect(actsOnMachine('Set x = CreateObject("WScript.Shell")')).toBe(true)
		expect(actsOnMachine('Set x = CreateObject("Scripting.Dictionary")')).toBe(false)
		expect(actsOnMachine('Set x = CreateObject( "VBScript.RegExp" )')).toBe(false)
		expect(actsOnMachine('Name "a.txt" As "b.txt"')).toBe(true)
		expect(actsOnMachine("x = 1: Name src As dst")).toBe(true)
		expect(actsOnMachine("Type T\n    Name As String\nEnd Type")).toBe(false)
		expect(actsOnMachine('Dim Name As String\nName = "a"')).toBe(false)
		expect(actsOnMachine('If x Then Name "a" As "b"')).toBe(true)
		expect(actsOnMachine('If x Then y = 1 Else Name "a" As "b"')).toBe(true)
		expect(actsOnMachine('x = MacScript("beep")')).toBe(true)
		expect(actsOnMachine('x = AppleScriptTask("a", "b", "c")')).toBe(true)
		expect(actsOnMachine('Application.ExecuteExcel4Macro "EXEC(""calc"")"')).toBe(true)
		expect(actsOnMachine("Application.Quit")).toBe(true)
		expect(actsOnMachine('Application.OnTime Now, "M"')).toBe(true)
		expect(actsOnMachine('Application.OnKey "^a", "M"')).toBe(true)
		expect(actsOnMachine("ThisWorkbook.Save")).toBe(true)
		expect(actsOnMachine('ThisWorkbook.SaveAs "C:\\x"')).toBe(true)
		expect(actsOnMachine('ThisWorkbook.SaveCopyAs "C:\\x"')).toBe(true)
		expect(actsOnMachine('ActiveSheet.ExportAsFixedFormat 0, "C:\\x.pdf"')).toBe(true)
		expect(actsOnMachine("ActiveSheet.PrintOut")).toBe(true)
		expect(actsOnMachine('ThisWorkbook.FollowHyperlink "https://example.com"')).toBe(true)
		expect(actsOnMachine('ch = DDEInitiate("Excel", "System")')).toBe(true)
		expect(actsOnMachine('DDEExecute ch, "[New]"')).toBe(true)
		expect(actsOnMachine("n = ThisWorkbook.VBProject.VBComponents.Count")).toBe(true)
		expect(actsOnMachine("Workbooks.Add")).toBe(true)
		expect(actsOnMachine('Set d = Documents.Open("C:\\a.docx")')).toBe(true)
		expect(actsOnMachine("Presentations.Add")).toBe(true)
		expect(actsOnMachine('Application.Run "foo"')).toBe(true)
		expect(actsOnMachine('Run "foo"')).toBe(true)
		expect(actsOnMachine('x = Run("foo")')).toBe(true)
		expect(actsOnMachine("If x Then Unload Me")).toBe(true)
		expect(actsOnMachine("Load UserForm1")).toBe(true)
		expect(actsOnMachine("Run = 1: Debug.Print Run")).toBe(false)
		expect(actsOnMachine('Debug.Print re.Test("quit qat")')).toBe(false)
	})

	it("sends the system clock, CallByName on the application and application-level programs to hand recording", () => {
		expect(actsOnMachine("Date = #1/1/2000#")).toBe(true)
		expect(actsOnMachine('Time = "10:00"')).toBe(true)
		expect(actsOnMachine('Date$ = "01-01-2000"')).toBe(true)
		expect(actsOnMachine('Time$ = "10:00:00"')).toBe(true)
		expect(actsOnMachine("If x Then Date = d")).toBe(true)
		expect(actsOnMachine("y = 1: Time = t")).toBe(true)
		expect(actsOnMachine("Debug.Print Date = #1/1/2000#")).toBe(false)
		expect(actsOnMachine("If Date = d Then Debug.Print 1")).toBe(false)
		expect(actsOnMachine('x = CallByName(Application, "Quit", VbMethod)')).toBe(true)
		expect(actsOnMachine('CallByName ThisWorkbook, "Name", VbGet')).toBe(true)
		expect(actsOnMachine('x = CallByName(ActiveWorkbook, "Path", VbGet)')).toBe(true)
		expect(actsOnMachine("x = CallByName(o, m, VbMethod)")).toBe(true)
		expect(actsOnMachine('CallByName o, "SaveAs", VbMethod, "C:\\x"')).toBe(true)
		expect(actsOnMachine('CallByName c, "Add", VbMethod, "x"')).toBe(false)
		expect(actsOnMachine('Debug.Print CallByName(c, "Count", VbGet)')).toBe(false)
		expect(actsOnMachine('CallByName Workbooks, "Add", VbMethod')).toBe(true)
		expect(actsOnMachine('x = CallByName(Documents, "Add", VbMethod)')).toBe(true)
		expect(actsOnMachine('CallByName Presentations, "Add", VbMethod')).toBe(true)
		expect(actsOnMachine("Application.ActivateMicrosoftApp 1")).toBe(true)
		expect(actsOnMachine('AddIns.Add "C:\\a.xlam"')).toBe(true)
		expect(actsOnMachine('AddIns("A").Installed = True')).toBe(true)
		expect(actsOnMachine('Application.COMAddIns("x").Connect = True')).toBe(true)
		expect(actsOnMachine('ActiveWorkbook.SendForReview "a@example.com"')).toBe(true)
	})

	it("prints Debug.Print statements to the scratch file, leaving strings and comments", () => {
		expect(redirectPrint("Debug.Print a; b")).toBe("Print #ConformanceOut, a; b")
		expect(redirectPrint("If x Then debug.print 1 Else Debug.Print 2")).toBe(
			"If x Then Print #ConformanceOut, 1 Else Print #ConformanceOut, 2"
		)
		expect(redirectPrint('Debug.Print "Debug.Print"')).toBe('Print #ConformanceOut, "Debug.Print"')
		expect(redirectPrint('s = "a""Debug.Print" \' Debug.Print')).toBe('s = "a""Debug.Print" \' Debug.Print')
		expect(redirectPrint("x.Debug.Print 1: MyDebug.Printer = 1")).toBe("x.Debug.Print 1: MyDebug.Printer = 1")
		expect(redirectPrint("Debug.Print")).toBe("Print #ConformanceOut,")
	})

	it("compares a recording with the area files", () => {
		const math = AREAS.get("math")
		const errors = AREAS.get("errors")
		const expression = math?.expressions[0]
		const program = errors?.programs.findIndex(p => p.error === undefined && p.output.length > 0) ?? -1
		const programSpec = errors?.programs[program]

		if (expression === undefined || programSpec === undefined) {
			throw new Error("suite data")
		}

		// The Office printout of an expression: its TypeName and value lines, Windows line ends.
		const [type, value] = expression[1].split("|")
		const printed = type?.startsWith("#") ? `${type}\r\n` : `${type}\r\n${value}\r\n`
		const programPrinted = programSpec.output.map(line => `${line}\r\n`).join("")
		const same: RecordedSnippet[] = [
			{ kind: "e", area: "math", index: 0, printed, error: 0 },
			{ kind: "p", area: "errors", index: program, printed: programPrinted, error: 0 }
		]

		expect(compareRecording(AREAS, same).differences).toEqual([])

		const differing: RecordedSnippet[] = [
			{ kind: "e", area: "math", index: 0, printed: "String\r\n x \r\n", error: 0 },
			{ kind: "p", area: "errors", index: program, printed: programPrinted, error: 5 }
		]
		const { differences, missing } = compareRecording(AREAS, differing)

		expect(differences).toHaveLength(2)
		expect(missing.length).toBeGreaterThan(1000)
		expect(missing).not.toContain(`math: ${expression[0]}`)
	})

	it("reads a printout as the harness does: strings exactly, numbers trimmed, every line kept", () => {
		expect(expressionResult("String\n  a b \n")).toBe("String|  a b ")
		expect(expressionResult("String\na\nb\n")).toBe("String|a\nb")
		expect(expressionResult("Integer\n 5 \n")).toBe("Integer|5")
		expect(expressionResult("#13\n")).toBe("#13")
		expect(programLines("a\nb")).toEqual(["a", "b"])
		expect(programLines("a\n\n")).toEqual(["a", ""])
		expect(programLines("")).toEqual([])
	})
})
