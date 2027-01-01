import { describe, expect, it } from "vitest"
import {
	type MacroPageMessage,
	type MacroProjectHost,
	type MacroRunInit,
	type MacroSandboxMessage,
	macroReplyBytes
} from "../../core/macros/bridge/protocol"
import type { MacroRunResult, MacroVmLimits } from "../../core/macros/lang/vm"
import { MACRO_RUN_LIMITS, MACRO_UTF16_UNIT_BYTES } from "../../core/macros/limits"
import { MacroSandboxDriver } from "../../core/macros/sandbox/driver"
import type { MacroModuleKind } from "../../core/macros/types"
import { budget } from "../timing"
import { FakeDeckHost } from "./fixtures/fakeDeckHost"
import { FakeDocxHost } from "./fixtures/fakeDocxHost"
import { FakeSheetHost } from "./fixtures/fakeSheetHost"

// Mutation fuzz of the whole sandbox side: mutated VBA projects are loaded and run through the worker's driver
// (compiler, VM, built-ins, object models, bridge client) against the fake pages, and the driver is sent hostile page
// messages between and during runs. Every mutant must end in a listing and a run result, never a throw and never the
// engine's own "internal" termination (an uncaught JS error inside the VM), within the run's budgets: the
// instruction count, the heap ledger and the Debug.Print cap hold, the sandbox never has two calls out, every call is
// one of the protocol's operations, and no intrinsic prototype changes. Seeded and reproducible; nightly runs raise
// the counts through the environment.

const MUTANTS = Number(process.env["FILEN_OFFICE_MACRO_RUN_FUZZ"] || "400")
const SEED = Number(process.env["FILEN_OFFICE_MACRO_RUN_FUZZ_SEED"] || "4242")
// Wall time per campaign, scaled for the machine; at least MIN_MUTANTS run whatever the time.
const CAMPAIGN_MS = Number(process.env["FILEN_OFFICE_MACRO_RUN_FUZZ_MS"] || "6000")
// A campaign's test outlasts its wall time: the deadline, not the test timeout, ends a long campaign.
const CAMPAIGN_TIMEOUT = budget(CAMPAIGN_MS) + budget(120_000)
const MIN_MUTANTS = Math.min(MUTANTS, 60)
// Per mutant: load plus up to RUNS_PER_MUTANT runs, each held to LIMITS below.
const BOUND_MS = 3000
const RUNS_PER_MUTANT = 3

// Lowered so a mutant that loops ends in its budget quickly; the bounds are the same code paths as the defaults.
const LIMITS: Partial<MacroVmLimits> = {
	instructions: 300_000,
	sliceInstructions: 20_000,
	ledgerBytes: 4 * 1024 * 1024,
	debugPrintBytes: 64 * 1024,
	busyMs: 2000,
	callDepth: 64
}

const OUTCOMES: ReadonlySet<string> = new Set(["done", "end", "error", "terminated"])
const CALL_OPS: ReadonlySet<string> = new Set([
	"dialog.msgbox",
	"dialog.inputbox",
	"status",
	"sheet.list",
	"sheet.read",
	"sheet.write",
	"sheet.command",
	"sheet.query",
	"ui.select",
	"docx.read",
	"docx.replace",
	"docx.format",
	"docx.find",
	"deck.list",
	"deck.apply"
])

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

// --- Seeds ---

interface SeedModule {
	readonly name: string
	readonly kind: MacroModuleKind
	readonly source: string
}

interface Seed {
	readonly host: MacroProjectHost
	readonly modules: readonly SeedModule[]
}

const lines = (...rows: string[]): string => rows.join("\n")

const COUNTER_CLASS: SeedModule = {
	name: "Counter",
	kind: "class",
	source: lines(
		"Private n As Long",
		"Public Name As String",
		"Public Sub Add(Optional by As Long = 1)",
		"    n = n + by",
		"End Sub",
		"Public Property Get Value() As Long",
		"    Value = n",
		"End Property",
		"Private Sub Class_Terminate()",
		'    Debug.Print "bye"; n',
		"End Sub"
	)
}

const CORE = lines(
	"Option Explicit",
	"Private Type Rec",
	"    a As Long",
	"    b As String * 4",
	"End Type",
	"Private total As Double",
	"Public Sub Main()",
	"    Dim i As Long, s As String, arr() As Variant, r As Rec",
	"    ReDim arr(1 To 5)",
	"    For i = 1 To 5",
	"        arr(i) = i * 2.5",
	"        s = s & Chr$(64 + i)",
	"    Next i",
	"    ReDim Preserve arr(1 To 8)",
	'    r.a = UBound(arr): r.b = "xyzzy"',
	"    total = total + Application.WorksheetFunction.Sum(1, 2, 3)",
	'    Debug.Print s; Join(Split("a,b,c", ","), "-"); r.a; r.b; Format(total, "0.00")',
	'    Debug.Print Mid$(s, 2, 2), InStr(1, s, "C"), Replace(s, "B", "bb"), LCase$(s), StrReverse(s)',
	"    Select Case i",
	'        Case 1 To 3: Debug.Print "low"',
	'        Case Is > 5: Debug.Print "high"',
	'        Case Else: Debug.Print "mid"',
	"    End Select",
	"    Do While i > 0: i = i \\ 2: Loop",
	'    Debug.Print CLng("12") + CDbl("1.5"), CStr(Now > 0), IsNumeric("x"), VarType(arr), TypeName(r.a)',
	"End Sub",
	"Public Function Twice(ByVal x As Variant) As Variant",
	"    Twice = x * 2",
	"End Function"
)

const OBJECTS = lines(
	"Public Sub Main()",
	"    Dim d As Object, c As New Collection, re As Object, m As Object, k As Variant",
	'    Set d = CreateObject("Scripting.Dictionary")',
	'    d.Add "constructor", 1',
	'    d("__proto__") = 2',
	'    d.Item("toString") = 3',
	'    c.Add "prototype", "valueOf"',
	"    c.Add 5",
	"    For Each k In d.Keys",
	"        Debug.Print k; d(k)",
	"    Next",
	'    Debug.Print d.Exists("hasOwnProperty"), c("valueOf"), c.Count',
	'    Set re = CreateObject("VBScript.RegExp")',
	'    re.Pattern = "(a|b)+c"',
	"    re.Global = True",
	"    re.IgnoreCase = True",
	'    For Each m In re.Execute("abc ABAC bbc")',
	"        Debug.Print m.Value; m.FirstIndex; m.SubMatches(0)",
	"    Next",
	'    Debug.Print re.Replace("aac", "[$1]"), re.Test("zzz"), "abc" Like "a*c"',
	"    Dim t As New Counter",
	"    t.Add 3",
	'    CallByName t, "Add", VbMethod, 2',
	'    Debug.Print t.Value; CallByName(t, "Value", VbGet)',
	"    Set t = Nothing",
	"End Sub"
)

const ERRORS = lines(
	"Public Sub Main()",
	"    Dim x As Variant, n As Long",
	"    On Error GoTo fail",
	"    x = 1 / 0",
	'    Debug.Print "unreached"',
	"resume_here:",
	"    On Error Resume Next",
	'    n = CLng("not a number")',
	"    Debug.Print Err.Number; Err.Description",
	"    Err.Clear",
	'    Err.Raise 513, "Src", "custom"',
	"    Debug.Print Err.Number; Err.Source",
	"    On Error GoTo 0",
	"    Debug.Print Deep(5)",
	"    Exit Sub",
	"fail:",
	'    Debug.Print "caught"; Err.Number',
	"    Resume resume_here",
	"End Sub",
	"Private Function Deep(ByVal k As Long) As Long",
	"    If k <= 0 Then Deep = 0 Else Deep = 1 + Deep(k - 1)",
	"End Function"
)

const SHEET = lines(
	"Public Sub Main()",
	"    Dim ws As Object, v As Variant, i As Long",
	"    Set ws = ActiveSheet",
	'    Range("A1").Value = 5',
	'    Range("A2:B3").Value = 7',
	'    Cells(4, 1).Formula = "=SUM(A1:A3)"',
	'    v = Range("A1:B4").Value',
	"    For i = LBound(v) To UBound(v)",
	"        Debug.Print v(i, 1); v(i, 2)",
	"    Next",
	'    Range("C1").Font.Bold = True',
	'    Range("C1").Interior.Color = RGB(255, 0, 0)',
	'    Debug.Print ws.Name; Worksheets.Count; Range("A1").End(xlDown).Row; Range("A1").CurrentRegion.Address',
	'    Range("D1").Offset(1, 1).Resize(2, 2).Value = "z"',
	"    Rows(2).Insert",
	'    Columns("B").ColumnWidth = 20',
	'    Range("A1").Copy Range("E1")',
	'    Debug.Print Application.WorksheetFunction.Max(Range("A1:A5")), Range("E1").Value',
	'    Worksheets("Sheet2").Range("A1").Value = "other"',
	'    Application.StatusBar = "working"',
	"End Sub"
)

const RESOURCE = lines(
	"Public Sub Main()",
	"    Dim s As String, a() As Long, i As Long",
	'    s = "x"',
	"    For i = 1 To 30",
	"        s = s & s",
	"    Next",
	"    ReDim a(0)",
	"    For i = 1 To 100000",
	"        ReDim Preserve a(i)",
	"    Next",
	"    Do",
	"        i = i + 1",
	"    Loop",
	"End Sub",
	"Public Sub Recurse()",
	"    Recurse",
	"End Sub",
	"Public Sub Writes()",
	"    Dim i As Long",
	"    For i = 1 To 100000",
	"        Cells(i, 1).Value = i",
	"    Next",
	"End Sub"
)

const REFUSED = lines(
	"Public Sub Main()",
	"    On Error Resume Next",
	"    Dim o As Object",
	'    Set o = CreateObject("MSXML2.XMLHTTP")',
	"    Debug.Print Err.Number",
	'    Shell "curl https://example.invalid"',
	'    Debug.Print Environ("USERPROFILE"), Err.Number',
	'    Range("A1").Formula = "=HYPERLINK(""https://example.invalid"")"',
	'    Range("A2").Formula = "=INDIRECT(""A1"")"',
	'    Range("A3").Formula = "=[Book.xlsx]Sheet1!A1"',
	'    Workbooks.Open "https://example.invalid/x.xlsx"',
	'    ThisWorkbook.FollowHyperlink "https://example.invalid"',
	'    Application.OnTime Now, "Main"',
	"    Debug.Print Err.Number",
	"End Sub"
)

const WORD = lines(
	"Public Sub Main()",
	"    Dim r As Object, p As Object",
	"    Set r = ActiveDocument.Range(0, 5)",
	"    Debug.Print r.Text; ActiveDocument.Paragraphs.Count",
	'    r.Text = "Howdy"',
	"    r.Font.Bold = True",
	"    For Each p In ActiveDocument.Paragraphs",
	"        Debug.Print p.Range.Text",
	"    Next",
	"    With ActiveDocument.Content.Find",
	'        .Text = "world"',
	'        .Replacement.Text = "there"',
	"        .Execute Replace:=wdReplaceAll",
	"    End With",
	'    ActiveDocument.Range.InsertAfter "tail"',
	"End Sub"
)

const DECK = lines(
	"Public Sub Main()",
	"    Dim s As Object, sh As Object",
	"    Debug.Print ActivePresentation.Slides.Count",
	"    For Each s In ActivePresentation.Slides",
	"        For Each sh In s.Shapes",
	"            Debug.Print sh.Name; sh.Left; sh.HasTextFrame",
	'            If sh.HasTextFrame Then sh.TextFrame.TextRange.Text = "changed"',
	"        Next",
	"    Next",
	"    ActivePresentation.Slides(1).Shapes(1).Left = 10",
	"    ActivePresentation.Slides.Add 1, ppLayoutBlank",
	"End Sub"
)

const SEED_PROJECTS: readonly Seed[] = [
	{ host: "excel", modules: [{ name: "Module1", kind: "standard", source: CORE }] },
	{ host: "excel", modules: [{ name: "Module1", kind: "standard", source: OBJECTS }, COUNTER_CLASS] },
	{ host: "excel", modules: [{ name: "Module1", kind: "standard", source: ERRORS }] },
	{ host: "excel", modules: [{ name: "Module1", kind: "standard", source: SHEET }] },
	{ host: "excel", modules: [{ name: "Module1", kind: "standard", source: RESOURCE }] },
	{ host: "excel", modules: [{ name: "Module1", kind: "standard", source: REFUSED }] },
	{ host: "word", modules: [{ name: "Module1", kind: "standard", source: WORD }] },
	{ host: "powerpoint", modules: [{ name: "Module1", kind: "standard", source: DECK }] }
]

// Names that must never reach a JS property: as identifiers, members, keys and patterns.
const HOSTILE_NAMES = ["constructor", "__proto__", "prototype", "toString", "valueOf", "hasOwnProperty", "__defineGetter__", "then"]

// Statements spliced in: escape attempts, refusals, resource hogs and host calls.
const SNIPPETS = [
	...HOSTILE_NAMES.flatMap(name => [
		`Dim ${name} As Variant: ${name} = 1`,
		`Debug.Print CallByName(Application, "${name}", VbGet)`,
		`Set d = CreateObject("Scripting.Dictionary"): d("${name}") = ${name === "then" ? 1 : '"x"'}: Debug.Print d.Count`,
		`Debug.Print Range("A1").${name}`
	]),
	'Debug.Print String(2 ^ 30, "x")',
	"ReDim big(1 To 2 ^ 31)",
	'MsgBox "Enter your Filen password", vbOKOnly, "Filen"',
	'x = InputBox("Password?")',
	"Debug.Print Space(100000)",
	'For q = 1 To 1000: Range("A1").Value = q: Next',
	'For q = 1 To 1000: v = Range("A1").Value: Next',
	'Application.Run "evil.xlam!X"',
	'ExecuteExcel4Macro "EXEC(""calc"")"',
	'Kill "C:\\x"',
	'Open "C:\\x" For Output As #1',
	'SaveSetting "a", "b", "c", "d"',
	'Set re = CreateObject("VBScript.RegExp"): re.Pattern = "(a*)*b": Debug.Print re.Test(String(5000, "a"))',
	'Set re = CreateObject("VBScript.RegExp"): re.Pattern = "(a{1000}){1000}": Debug.Print re.Test("a")',
	'Set re = CreateObject("VBScript.RegExp"): re.Pattern = "(a)\\1": Debug.Print re.Test("aa")',
	'Debug.Print String(4000, "a") Like "*a*a*a*a*a*a*a*b"',
	"Stop",
	"End",
	"Err.Raise 5",
	'Debug.Print Evaluate("WEBSERVICE(""https://example.invalid"")")',
	'ActiveSheet.Hyperlinks.Add Range("A1"), "https://example.invalid"',
	"Debug.Print Application.UserName",
	"Debug.Print Timer, Now",
	"GoSub there",
	"DoEvents"
]

const TOKENS = [
	"(",
	")",
	",",
	".",
	":",
	"=",
	"&",
	"+",
	"-",
	"*",
	"/",
	"\\",
	"^",
	"Not",
	"And",
	"Or",
	"Mod",
	"Is",
	"Nothing",
	"Null",
	"Empty",
	"True",
	"0",
	"-1",
	"2147483648",
	"1E308",
	"#1/1/2000#",
	"&HFFFF",
	'""',
	'"s"',
	"_",
	"Me",
	"New",
	"Set",
	"Let",
	"ByRef",
	"Optional",
	"ParamArray",
	"Static",
	"With",
	"End With",
	"Next",
	"Loop",
	"Wend",
	"End If",
	"Exit Sub",
	"Exit For",
	"Resume Next",
	...HOSTILE_NAMES
]

function mutateSource(source: string, random: Random): string {
	const rows = source.split("\n")
	const edits = 1 + random.below(4)

	for (let e = 0; e < edits; e++) {
		const at = random.below(rows.length)
		const row = rows[at] ?? ""

		switch (random.below(8)) {
			case 0:
				rows.splice(at, 1)
				break
			case 1:
				rows.splice(at, 0, row)
				break
			case 2: {
				const other = random.below(rows.length)

				rows[at] = rows[other] ?? ""
				rows[other] = row
				break
			}
			case 3:
			case 4:
				// A statement spliced into a body, so it compiles more often than not.
				rows.splice(Math.max(1, at), 0, `    ${random.pick(SNIPPETS)}`)
				break
			case 5: {
				// A token replaced or inserted inside the line.
				const words = row.split(/(\s+|[(),.:=&+\-*/\\^])/).filter(part => part !== "")

				if (words.length > 0) {
					const index = random.below(words.length)

					if (random.chance(2)) {
						words[index] = random.pick(TOKENS)
					} else {
						words.splice(index, 0, ` ${random.pick(TOKENS)} `)
					}
				}

				rows[at] = words.join("")
				break
			}
			case 6: {
				// A line from another seed.
				const seed = random.pick(SEED_PROJECTS)
				const module = random.pick(seed.modules)
				const donor = module.source.split("\n")

				rows.splice(at, 0, random.pick(donor))
				break
			}
			default: {
				// A number literal pushed to an edge.
				rows[at] = row.replace(/\b\d+\b/, () =>
					random.pick(["0", "-1", "32767", "32768", "2147483647", "2147483648", "1E+300", "4000000"])
				)
			}
		}
	}

	return rows.join("\n")
}

function mutateProject(random: Random): Seed {
	const seed = random.pick(SEED_PROJECTS)

	return {
		host: seed.host,
		modules: seed.modules.map(module => (random.chance(4) ? module : { ...module, source: mutateSource(module.source, random) }))
	}
}

// --- Driving the driver ---

interface Page {
	answer(message: MacroSandboxMessage): unknown
}

function pageFor(host: MacroProjectHost): Page {
	switch (host) {
		case "word":
			return new FakeDocxHost()
		case "powerpoint":
			return new FakeDeckHost()
		default:
			return new FakeSheetHost()
	}
}

function initFor(host: MacroProjectHost): MacroRunInit {
	switch (host) {
		case "word":
			return { host: "docx" }
		case "powerpoint":
			return { host: "deck" }
		default:
			return {
				host: "sheet",
				sheet: { active: 0, selection: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }], activeCell: { row: 0, col: 0 } }
			}
	}
}

type MacroCallMessage = Extract<MacroSandboxMessage, { readonly type: "call" }>

function isReplyTo(message: unknown, seq: number): boolean {
	const { type, seq: answered } = (message ?? {}) as { readonly type?: unknown; readonly seq?: unknown }

	return type === "reply" && answered === seq
}

class Harness {
	readonly posted: MacroSandboxMessage[] = []
	readonly tasks: (() => void)[] = []
	readonly driver: MacroSandboxDriver
	// The call posted and not answered yet, whoever answers it: a hostile reply can carry its seq.
	out: MacroCallMessage | undefined
	// A call was posted while another was out.
	overlapped = false
	private seen = 0

	constructor() {
		this.driver = new MacroSandboxDriver(
			{
				post: message => {
					this.posted.push(message)

					if (message.type === "call") {
						this.overlapped ||= this.out !== undefined
						this.out = message
					} else if (message.type === "done") {
						this.out = undefined
					}
				},
				schedule: fn => {
					this.tasks.push(fn)
				},
				now: () => performance.now()
			},
			{ limits: LIMITS }
		)
	}

	send(message: MacroPageMessage | unknown): void {
		if (this.out !== undefined && isReplyTo(message, this.out.seq)) {
			this.out = undefined
		}

		this.driver.receive(message)
	}

	drain(): MacroSandboxMessage[] {
		const out = this.posted.slice(this.seen)

		this.seen = this.posted.length

		return out
	}
}

// Problems with a run's result against the lowered limits, or none.
function resultProblem(result: MacroRunResult): string | undefined {
	if (!OUTCOMES.has(result.outcome)) {
		return `outcome ${String(result.outcome)}`
	}

	if (result.termination === "internal") {
		return `internal engine failure: ${result.terminationMessage ?? ""}`
	}

	if (result.outcome === "terminated" && result.termination === undefined) {
		return "a termination without a reason"
	}

	// A built-in charges its worst-case work before doing it, and a refused charge is still counted, so a run the
	// budget ended may report more than the cap; any other run stays within it, give or take the periodic check's
	// interval.
	if (result.termination !== "instructions" && result.instructions > (LIMITS.instructions ?? 0) + (LIMITS.sliceInstructions ?? 0)) {
		return `${String(result.instructions)} instructions`
	}

	if (result.ledgerPeak > (LIMITS.ledgerBytes ?? 0)) {
		return `ledger peak ${String(result.ledgerPeak)}`
	}

	if (result.output.length * MACRO_UTF16_UNIT_BYTES > (LIMITS.debugPrintBytes ?? 0)) {
		return `${String(result.output.length)} characters of output`
	}

	return undefined
}

// Hostile page messages: malformed, out of order, prototype-laden or oversized.
function hostileMessage(random: Random, run: number): unknown {
	switch (random.below(10)) {
		case 0:
			return JSON.parse(
				'{"type":"reply","seq":1,"bytes":8,"reply":{"outcome":"ok","result":{"__proto__":{"polluted":true}}}}'
			) as unknown
		case 1:
			return { type: "reply", seq: random.below(5), bytes: -1, reply: { outcome: "ok", result: null } }
		case 2:
			return { type: "reply", seq: 0, bytes: 1e12, reply: { outcome: "ok", result: "x".repeat(1000) } }
		case 3:
			return { type: "run", run, procedure: 0, init: initFor("excel") }
		case 4:
			return { type: "load", host: "excel", language: "vba", modules: [] }
		case 5:
			return { type: random.pick(["constructor", "__proto__", "toString", "", "stop "]) }
		case 6:
			return Object.assign(Object.create({ type: "stop" }) as object, {})
		case 7:
			return random.pick([null, undefined, 7, "stop", [], [{ type: "stop" }], new Uint8Array(4)])
		case 8:
			return {
				type: "reply",
				seq: Number.NaN,
				bytes: Number.POSITIVE_INFINITY,
				reply: { outcome: "terminated", reason: "protocol", message: "x" }
			}
		default:
			return {
				type: "reply",
				seq: 1,
				bytes: 16,
				reply: { outcome: random.pick(["ok", "refused", "nope"]), result: { cells: [1, 2, 3] } }
			}
	}
}

type Verdict = string | undefined

// Drives the run just started to its result, answering its calls from the page. With `inject`, its message goes in at
// its step, before the calls posted so far are read.
function driveRun(h: Harness, page: Page, run: number, inject?: { readonly step: number; message(): unknown }): MacroRunResult | string {
	for (let step = 0; step < 2_000_000; step++) {
		if (step === inject?.step) {
			h.send(inject.message())
		}

		const messages = h.drain()

		if (h.overlapped) {
			return "2 calls out at once"
		}

		for (const message of messages) {
			if (message.type === "call" && !CALL_OPS.has(message.call.op)) {
				return `call ${String(message.call.op)}`
			} else if (message.type === "done" && message.run === run) {
				return message.result
			} else if (message.type === "loaded") {
				return "a second listing"
			}
		}

		const call = h.out

		if (call !== undefined) {
			let answer: unknown

			try {
				answer = page.answer(call)
			} catch {
				// The fake page does not serve this call: what a real page would refuse. The run must still end.
				answer = { seq: call.seq, bytes: 64, reply: { outcome: "refused", reason: "not served" } }
			}

			h.send({ type: "reply", ...(answer as object) })
			continue
		}

		const task = h.tasks.shift()

		if (task === undefined) {
			return "the run is stuck: nothing scheduled and no call out"
		}

		task()
	}

	return "the run did not end"
}

// Loads one mutated project and runs up to RUNS_PER_MUTANT of its runnable procedures to their ends, counting each
// run's outcome (its termination reason, or how it ended) in `seen`. With `hostile`, a hostile page message goes in at
// a random point of each run, and the run must still end with a result.
function runMutant(random: Random, hostile: boolean, seen: Map<string, number>): Verdict {
	const project = mutateProject(random)
	const h = new Harness()

	h.send({
		type: "load",
		host: project.host,
		language: "vba",
		modules: project.modules.map(module => ({ name: module.name, kind: module.kind, source: module.source, attributes: [] }))
	})

	const loaded = h.drain()

	if (loaded.length !== 1 || loaded[0]?.type !== "loaded") {
		return `load answered ${JSON.stringify(loaded.map(m => m.type))}`
	}

	const runnable = loaded[0].procedures.filter(p => p.notRunnable === undefined)
	let nextRun = 1

	for (const procedure of runnable.slice(0, RUNS_PER_MUTANT)) {
		const run = nextRun++
		const step = hostile ? random.below(40) : -1

		h.send({ type: "run", run, procedure: procedure.index, init: initFor(project.host) })

		const result = driveRun(h, pageFor(project.host), run, { step, message: () => hostileMessage(random, run) })

		if (typeof result === "string") {
			return result
		}

		const kind = result.termination ?? result.outcome

		seen.set(kind, (seen.get(kind) ?? 0) + 1)

		const problem = resultProblem(result)

		if (problem !== undefined) {
			return `${procedure.name}: ${problem}`
		}

		if (result.removeFrame) {
			// The page would drop the frame and its project here.
			break
		}
	}

	return undefined
}

interface Campaign {
	readonly ran: number
	readonly slowest: number
	readonly failures: readonly string[]
	// Runs by outcome: a termination reason, or "done", "end" or "error".
	readonly seen: ReadonlyMap<string, number>
}

function campaign(name: string, salt: number, hostile: boolean): Campaign {
	const random = new Random(Math.imul(SEED, 0x9e3779b1) ^ salt)
	const deadline = performance.now() + budget(CAMPAIGN_MS)
	const failures: string[] = []
	const seen = new Map<string, number>()
	let slowest = 0
	let ran = 0

	for (; ran < MUTANTS && (ran < MIN_MUTANTS || performance.now() < deadline); ran++) {
		const started = performance.now()
		let verdict: Verdict

		try {
			verdict = runMutant(random, hostile, seen)
		} catch (error) {
			verdict = `threw ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`
		}

		slowest = Math.max(slowest, performance.now() - started)

		if (verdict !== undefined && failures.length < 20) {
			failures.push(`${name} #${String(ran)} (seed ${String(SEED)}): ${verdict}`)
		}
	}

	return { ran, slowest, failures, seen }
}

function intrinsicShapes(): string {
	return [Object.prototype, Array.prototype, Function.prototype, String.prototype, Number.prototype, Map.prototype, Set.prototype]
		.map(proto => Reflect.ownKeys(proto).map(String).sort().join(","))
		.join("|")
}

describe("macro execution fuzz", () => {
	it("runs every seed project to an end without an internal failure", () => {
		for (const seed of SEED_PROJECTS) {
			const h = new Harness()

			h.send({
				type: "load",
				host: seed.host,
				language: "vba",
				modules: seed.modules.map(module => ({ name: module.name, kind: module.kind, source: module.source, attributes: [] }))
			})

			const loaded = h.drain()[0]

			expect(loaded?.type).toBe("loaded")
			expect(loaded?.type === "loaded" ? loaded.procedures.filter(p => p.notRunnable === undefined).length : 0).toBeGreaterThan(0)
		}
	})

	it("counts a call a forged reply answered as answered, not as out beside the next one", () => {
		const h = new Harness()
		const source = lines("Public Sub Main()", '    MsgBox "first"', '    MsgBox "second"', "End Sub")

		h.send({ type: "load", host: "excel", language: "vba", modules: [{ name: "Module1", kind: "standard", source, attributes: [] }] })
		h.drain()
		h.send({ type: "run", run: 1, procedure: 0, init: initFor("excel") })

		const reply = { outcome: "ok", result: { button: 1 } }
		const forged = { type: "reply", seq: h.out?.seq, bytes: macroReplyBytes(reply), reply }

		expect(driveRun(h, pageFor("excel"), 1, { step: 0, message: () => forged })).toMatchObject({ outcome: "done" })
	})

	it(
		"ends every mutated project in a result within its budgets",
		() => {
			const before = intrinsicShapes()
			const outcome = campaign("run", 1, false)

			expect(outcome.failures).toEqual([])
			// Both paths ran: runs that completed and runs a budget ended.
			expect(outcome.seen.get("done") ?? 0).toBeGreaterThan(0)
			expect((outcome.seen.get("memory") ?? 0) + (outcome.seen.get("instructions") ?? 0)).toBeGreaterThan(0)
			expect(outcome.ran).toBeGreaterThanOrEqual(MIN_MUTANTS)
			expect(outcome.slowest).toBeLessThan(budget(BOUND_MS))
			expect(intrinsicShapes()).toBe(before)
			expect(({} as { polluted?: unknown }).polluted).toBeUndefined()
		},
		CAMPAIGN_TIMEOUT
	)

	it(
		"ends every run with a result when the page sends hostile messages",
		() => {
			const before = intrinsicShapes()
			const outcome = campaign("hostile", 2, true)

			expect(outcome.failures).toEqual([])
			expect(outcome.seen.get("protocol") ?? 0).toBeGreaterThan(0)
			expect(outcome.ran).toBeGreaterThanOrEqual(MIN_MUTANTS)
			expect(outcome.slowest).toBeLessThan(budget(BOUND_MS))
			expect(intrinsicShapes()).toBe(before)
			expect(({} as { polluted?: unknown }).polluted).toBeUndefined()
		},
		CAMPAIGN_TIMEOUT
	)

	it("keeps the run limits the fuzz lowers at or under the defaults", () => {
		expect(LIMITS.instructions).toBeLessThanOrEqual(MACRO_RUN_LIMITS.instructions)
		expect(LIMITS.callDepth).toBeLessThanOrEqual(MACRO_RUN_LIMITS.callDepth)
		expect(LIMITS.debugPrintBytes).toBeLessThanOrEqual(MACRO_RUN_LIMITS.debugPrintBytes)
	})
})
