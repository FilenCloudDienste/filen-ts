import { createHash } from "node:crypto"
import { type Area, expressionProgram, expressionResult, officeResult, type Program, type ProgramResult, programLines } from "./suite"

// Recording the conformance suite in Office: the VBA modules that run every snippet through
// the suite's harness in Excel, and the comparison of a recording with the area files. record.ts is the command line.
//
// A batch is one VBA project: the static ConformanceRecorder.bas, a module per program (`Conf<n>`), the extra modules
// programs declare, one `Expr_<area>` module per area with the expression procedures, and ConformanceRun with the
// `RecordConformance` macro, which writes `conformance-<batch>.jsonl` next to the saved workbook. Programs that would
// clash in one project (both declare a class `Node`, or one declares a public name the other uses) go to different
// batches. Snippets are named in a recording by area and index, never by their text. Debug.Print output cannot be read
// back in VBA, so the recorder prints with `Print #` to a scratch file, which formats exactly as Debug.Print does.

// What a recording line holds, besides the first line ({ fingerprint, batch }).
export interface RecordedSnippet {
	readonly kind: "e" | "p"
	readonly area: string
	readonly index: number
	readonly printed: string
	readonly error: number
}

export interface RecorderFile {
	readonly name: string
	readonly text: string
}

export interface ManualSnippet {
	readonly area: string
	readonly snippet: string
	readonly why: string
}

export interface RecorderPlan {
	readonly fingerprint: string
	readonly batches: readonly (readonly RecorderFile[])[]
	readonly manual: readonly ManualSnippet[]
}

// Snippets per generated procedure, well under VBA's procedure size limit.
const CHUNK = 100

// The refusals area exercises processes, files, the registry and COM: recording it would act on the machine.
const MANUAL_AREAS: ReadonlySet<string> = new Set(["refusals"])

// Members that act on the machine: saving, printing, mail, other programs, scheduled or remote macros, quitting.
const MACHINE_MEMBERS =
	"Save\\w*|ExportAsFixedFormat|PrintOut|PrintPreview|SendMail|SendForReview|SendFaxOverInternet|Quit|Run|OnTime|OnKey|ActivateMicrosoftApp|FollowHyperlink|ExecuteExcel4Macro"

// Statements that act on the machine or end the whole run (End resets the recorder's state): processes, files, the
// registry, DDE, the system clock, other documents and add-ins, MACHINE_MEMBERS, the VBA project itself, forms,
// GetObject and a CreateObject of anything but the two literal library classes. CallByName counts unless its object is
// a plain name other than the application, a workbook or a document collection and its member a string literal
// outside MACHINE_MEMBERS.
// Statement-only forms (`Name <old> As <new>`, `Date = `, `Time = `, a bare `Run`, `Load`, `Unload`) count where a
// statement starts: a line, after a colon, or after a single-line If's Then or Else (a Type member `Name As String` has
// nothing between Name and As). A snippet using one is recorded by hand.
const MANUAL_TOKENS = new RegExp(
	[
		String.raw`\b(?:Shell|SendKeys|Kill|SaveSetting|DeleteSetting|MkDir|RmDir|ChDir|ChDrive|FileCopy|SetAttr|AppActivate|Declare|Environ\$?|Open|Close|Reset|Stop|End)\b(?!\s+(?:Sub|Function|Property|If|With|Select|Type|Enum)\b)`,
		String.raw`\b(?:MacScript|AppleScriptTask|ExecuteExcel4Macro|FollowHyperlink|DDE\w+|VBProject|VBE|GetObject|AddIns2?|COMAddIns)\b`,
		String.raw`\bCreateObject\b(?!\s*\(\s*"(?:Scripting\.Dictionary|VBScript\.RegExp)"\s*\))`,
		String.raw`\bCallByName\b(?!\s*\(?\s*(?!(?:Application|ThisWorkbook|ActiveWorkbook|Workbooks|Documents|Presentations)\b)\w+\s*,\s*"(?!(?:${MACHINE_MEMBERS})")[^"]*"\s*,)`,
		String.raw`\.\s*(?:${MACHINE_MEMBERS})\b`,
		String.raw`\b(?:Workbooks|Documents|Presentations)\s*\.\s*(?:Open\w*|Add)\b`,
		String.raw`\bRun\s*\(`,
		String.raw`(?:^|:|\bThen\b|\bElse\b)\s*(?:Name\s+\S.*\s+As\b|(?:Date|Time)\$?\s*=|(?:Call\s+)?Run\b(?!\s*=)|(?:Load|Unload)\s+\w)`
	].join("|"),
	"im"
)

// Whether a snippet's source acts on the machine or ends the run, so it is recorded by hand.
export function actsOnMachine(text: string): boolean {
	return MANUAL_TOKENS.test(text)
}

// A fingerprint of the snippets, so a recording is only compared with the suite it was made from.
export function suiteFingerprint(areas: ReadonlyMap<string, Area>): string {
	const hash = createHash("sha256")

	for (const [name, area] of areas) {
		hash.update(JSON.stringify([name, area.expressions, area.programs]))
	}

	return hash.digest("hex").slice(0, 16)
}

// `Debug.Print` statements of a source line printed to the recorder's scratch file instead (strings and comments kept).
export function redirectPrint(line: string): string {
	let out = ""
	let inString = false

	for (let i = 0; i < line.length; i++) {
		const char = line.charAt(i)

		if (inString) {
			inString = char !== '"'
			out += char
			continue
		}

		if (char === '"') {
			inString = true
			out += char
			continue
		}

		if (char === "'") {
			return out + line.slice(i)
		}

		const before = i === 0 ? "" : line.charAt(i - 1)

		if (!/[\w.]/.test(before) && line.slice(i, i + 11).toLowerCase() === "debug.print" && !/\w/.test(line.charAt(i + 11))) {
			out += "Print #ConformanceOut,"
			i += 10
			continue
		}

		out += char
	}

	return out
}

function vbaString(text: string): string {
	return `"${text.replaceAll('"', '""')}"`
}

// A module file as the VBA editor imports it: Windows line ends, its text in the Windows-1252 range.
function moduleFile(name: string, lines: readonly string[]): RecorderFile {
	return { name, text: `${lines.join("\r\n")}\r\n` }
}

const CLASS_HEADER: readonly (readonly [string, string])[] = [
	["VB_GlobalNameSpace", "False"],
	["VB_Creatable", "False"],
	["VB_PredeclaredId", "False"],
	["VB_Exposed", "False"]
]

function sourceModule(name: string, kind: "standard" | "class", source: readonly string[]): RecorderFile {
	const body = source.map(redirectPrint)

	if (kind === "standard") {
		return moduleFile(`${name}.bas`, [`Attribute VB_Name = ${vbaString(name)}`, ...body])
	}

	// Module-level attributes in the source replace the header's defaults.
	const attributes = new Map(CLASS_HEADER)
	const lines: string[] = []

	for (const line of body) {
		const match = /^\s*Attribute\s+(VB_\w+)\s*=\s*(.+?)\s*$/i.exec(line)

		if (match?.[1] !== undefined && match[2] !== undefined) {
			attributes.set(match[1], match[2])
		} else {
			lines.push(line)
		}
	}

	return moduleFile(`${name}.cls`, [
		"VERSION 1.0 CLASS",
		"BEGIN",
		"  MultiUse = -1  'True",
		"END",
		`Attribute VB_Name = ${vbaString(name)}`,
		...[...attributes].map(([key, value]) => `Attribute ${key} = ${value}`),
		...lines
	])
}

function programSource(program: Program): readonly string[] {
	return program.module ?? ["Sub Main()", ...(program.source ?? []), "End Sub"]
}

function programText(program: Program): string {
	return [...programSource(program), ...(program.modules ?? []).flatMap(m => m.source)].join("\n")
}

// Why a snippet cannot be recorded by the generated modules, or undefined.
function manualReason(area: string, text: string, compileError: boolean): string | undefined {
	if (MANUAL_AREAS.has(area)) {
		return "the area acts on the machine (security refusals)"
	}

	if (compileError) {
		return "Office refuses to compile it, which would stop the whole project"
	}

	if (actsOnMachine(text)) {
		return "it acts on the machine or ends the run"
	}

	// A character outside Windows-1252's Latin-1 range does not survive the module import.
	if (outsideLatin1(text)) {
		return "its source has characters outside Windows-1252"
	}

	return undefined
}

// Whether text has a character the Windows-1252 module import cannot carry (beyond Latin-1).
export function outsideLatin1(text: string): boolean {
	for (const char of text) {
		if ((char.codePointAt(0) ?? 0) > 0xff) {
			return true
		}
	}

	return false
}

function chunks<T>(items: readonly T[]): readonly (readonly T[])[] {
	const out: T[][] = []

	for (let i = 0; i < items.length; i += CHUNK) {
		out.push(items.slice(i, i + CHUNK))
	}

	return out
}

// The code of a source line, string literals blanked and the comment dropped.
function codeOf(line: string): string {
	let out = ""
	let inString = false

	for (const char of line) {
		if (char === '"') {
			inString = !inString
			out += " "
		} else if (inString) {
			out += " "
		} else if (char === "'") {
			break
		} else {
			out += char
		}
	}

	return out
}

const PROCEDURE = /^\s*((?:(?:Public|Private|Friend|Global|Static)\s+)*)(?:Sub|Function|Property\s+(?:Get|Let|Set))\s+(\w+)/i
const PROCEDURE_END = /\bEnd\s+(?:Sub|Function|Property)\b/i
const BLOCK = /^\s*((?:(?:Public|Private)\s+)?)(Enum|Type)\s+(\w+)/i
const VARIABLES = /^\s*(?:Public|Global)\s+(?:Const\s+|WithEvents\s+)?(.+)$/i

// The names a standard module makes visible to the whole project (procedures, public variables and constants, public
// enums with their members, and types), lower-cased.
function publicNames(source: readonly string[]): readonly string[] {
	const names: string[] = []
	let inProcedure = false
	let block: { readonly kind: string; readonly public: boolean } | undefined

	for (const raw of source) {
		const line = codeOf(raw)

		if (inProcedure) {
			inProcedure = !PROCEDURE_END.test(line)
			continue
		}

		if (block !== undefined) {
			if (new RegExp(`^\\s*End\\s+${block.kind}\\b`, "i").test(line)) {
				block = undefined
			} else if (block.kind.toLowerCase() === "enum" && block.public) {
				const member = /^\s*(\w+)/.exec(line)?.[1]

				if (member !== undefined) {
					names.push(member.toLowerCase())
				}
			}

			continue
		}

		const procedure = PROCEDURE.exec(line)

		if (procedure !== undefined && procedure !== null) {
			if (!/\bPrivate\b/i.test(procedure[1] ?? "") && procedure[2] !== undefined) {
				names.push(procedure[2].toLowerCase())
			}

			inProcedure = !PROCEDURE_END.test(line.slice(procedure[0].length))
			continue
		}

		const opened = BLOCK.exec(line)

		if (opened?.[2] !== undefined && opened[3] !== undefined) {
			const isPublic = !/\bPrivate\b/i.test(opened[1] ?? "")

			block = { kind: opened[2], public: isPublic }

			if (isPublic) {
				names.push(opened[3].toLowerCase())
			}

			continue
		}

		const variables = VARIABLES.exec(line)?.[1]

		if (variables !== undefined) {
			for (const declaration of variables.split(",")) {
				const name = /^\s*(\w+)/.exec(declaration)?.[1]

				if (name !== undefined) {
					names.push(name.toLowerCase())
				}
			}
		}
	}

	return names
}

// Every identifier a source uses, lower-cased.
function usedNames(source: readonly string[]): readonly string[] {
	return source.flatMap(line => codeOf(line).match(/[A-Za-z_]\w*/g) ?? []).map(name => name.toLowerCase())
}

// What a batch member declares for the whole project and uses. Two members share a batch only when neither declares a
// name the other declares or uses: a project-wide name would be ambiguous, or would shadow what the other one means
// (a public `Error` hides the Error statement). Every program declares its own Main, which the recorder calls by module.
interface Footprint {
	readonly declared: ReadonlySet<string>
	readonly used: ReadonlySet<string>
}

// Standard modules declare their public names, class modules only their module name; both use names.
function footprintOf(
	standard: readonly (readonly string[])[],
	classes: readonly (readonly string[])[],
	moduleNames: readonly string[]
): Footprint {
	const declared = new Set([...standard.flatMap(publicNames), ...moduleNames.map(name => name.toLowerCase())])

	declared.delete("main")

	return { declared, used: new Set([...standard, ...classes].flatMap(usedNames)) }
}

function clashes(a: Footprint, b: Footprint): boolean {
	for (const name of a.declared) {
		if (b.declared.has(name) || b.used.has(name)) {
			return true
		}
	}

	for (const name of b.declared) {
		if (a.used.has(name)) {
			return true
		}
	}

	return false
}

interface PlannedProgram {
	readonly area: string
	readonly index: number
	readonly module: string
	readonly program: Program
}

// `exclude` leaves snippets out of the modules (and off the manual list): the tests use it for the snippets Filen's
// compiler refuses and Office compiles.
export function recorderPlan(
	areas: ReadonlyMap<string, Area>,
	exclude: (area: string, snippet: string) => boolean = () => false
): RecorderPlan {
	const fingerprint = suiteFingerprint(areas)
	const manual: ManualSnippet[] = []
	const expressionModules: RecorderFile[] = []
	const expressionRuns: string[] = []
	const expressionSources: string[][] = []
	const expressionNames: string[] = []

	for (const [area, { expressions }] of areas) {
		if (!/^[A-Za-z]\w*$/.test(area)) {
			throw new Error(`area name ${area} is not a VBA identifier`)
		}

		const recordable: { index: number; expression: string }[] = []

		expressions.forEach(([expression, expected], index) => {
			if (exclude(area, expression)) {
				return
			}

			const why = manualReason(area, expression, expected === "!compile")

			if (why === undefined) {
				recordable.push({ index, expression })
			} else {
				manual.push({ area, snippet: expression, why })
			}
		})

		if (recordable.length > 0) {
			const name = `Expr_${area}`
			// No Option Explicit: the Filen harness runs expressions without it.
			const lines = [`Attribute VB_Name = ${vbaString(name)}`]

			chunks(recordable).forEach((chunk, n) => {
				lines.push("", `Public Sub Run${n + 1}()`)

				for (const { index } of chunk) {
					lines.push("ConformanceBegin", `E${index}`, `ConformanceEnd "e", ${vbaString(area)}, ${index}, 0`)
				}

				lines.push("End Sub")
				expressionRuns.push(`${name}.Run${n + 1}`)
			})

			for (const { index, expression } of recordable) {
				lines.push("", ...expressionProgram(expression, `E${index}`, "Print #ConformanceOut,").split("\n"))
			}

			expressionModules.push(moduleFile(`${name}.bas`, lines))
			expressionSources.push(lines)
			expressionNames.push(name)
		}
	}

	// The expression modules go to the first batch.
	const batches: { programs: PlannedProgram[]; members: Footprint[] }[] = [
		{ programs: [], members: [footprintOf(expressionSources, [], expressionNames)] }
	]
	let programNumber = 0

	for (const [area, { programs }] of areas) {
		programs.forEach((program, index) => {
			if (exclude(area, program.id)) {
				return
			}

			const why = manualReason(area, programText(program), program.output.includes("!compile"))

			if (why !== undefined) {
				manual.push({ area, snippet: program.id, why })
				return
			}

			const extra = program.modules ?? []
			const member = footprintOf(
				[programSource(program), ...extra.filter(m => m.kind === "standard").map(m => m.source)],
				extra.filter(m => m.kind !== "standard").map(m => m.source),
				extra.map(m => m.name)
			)
			let batch = batches.find(b => b.members.every(other => !clashes(member, other)))

			if (batch === undefined) {
				batch = { programs: [], members: [] }
				batches.push(batch)
			}

			batch.members.push(member)
			programNumber++
			batch.programs.push({ area, index, module: `Conf${programNumber}`, program })
		})
	}

	const files = batches.map(({ programs }, b) => {
		const batch = b + 1
		const out: RecorderFile[] = batch === 1 ? [...expressionModules] : []
		const run = [
			'Attribute VB_Name = "ConformanceRun"',
			"Option Explicit",
			"",
			"' Save the workbook first: the recording is written next to it.",
			"Public Sub RecordConformance()",
			`ConformanceStart ThisWorkbook.Path & "\\conformance-${batch}.jsonl", ${vbaString(fingerprint)}, ${batch}`,
			...(batch === 1 ? expressionRuns : [])
		]
		const programRuns: string[] = []

		chunks(programs).forEach((chunk, n) => {
			run.push(`Programs${n + 1}`)
			programRuns.push("", `Private Sub Programs${n + 1}()`)

			for (const { area, index, module, program } of chunk) {
				const end = (error: string): string => `ConformanceEnd "p", ${vbaString(area)}, ${index}, ${error}`

				// An error Main does not handle reaches this handler; Resume clears it before the next program.
				programRuns.push(
					`On Error GoTo Failed${module}`,
					"ConformanceBegin",
					`${module}.Main`,
					end("0"),
					`GoTo Next${module}`,
					`Failed${module}:`,
					end("Err.Number"),
					`Resume Next${module}`,
					`Next${module}:`
				)

				out.push(sourceModule(module, "standard", programSource(program)))

				for (const extra of program.modules ?? []) {
					if (extra.kind !== "standard" && extra.kind !== "class") {
						throw new Error(`${program.id}: a ${extra.kind} module cannot be imported`)
					}

					out.push(sourceModule(extra.name, extra.kind, extra.source))
				}
			}

			programRuns.push("End Sub")
		})

		run.push("ConformanceFinish", `MsgBox "Recorded batch ${batch} of ${batches.length}"`, "End Sub", ...programRuns)
		out.push(moduleFile("ConformanceRun.bas", run))

		return out
	})

	return { fingerprint, batches: files, manual }
}

// The recorded line ends are Windows'; the harness compares "\n".
function unixLines(printed: string): string {
	return printed.replaceAll("\r\n", "\n")
}

export interface Comparison {
	// Snippets whose recorded result differs from the area file: what to correct there.
	readonly differences: readonly string[]
	// Recordable snippets the recording lacks (the batch was not run, or the recorder failed on them).
	readonly missing: readonly string[]
}

// Compares recorded snippets (every batch's lines, without the first) with the area files.
export function compareRecording(areas: ReadonlyMap<string, Area>, recorded: readonly RecordedSnippet[]): Comparison {
	const differences: string[] = []
	const seen = new Set<string>()

	for (const { kind, area: areaName, index, printed, error } of recorded) {
		const area = areas.get(areaName)
		const key = `${kind}\u0000${areaName}\u0000${index}`

		seen.add(key)

		if (kind === "e") {
			const pair = area?.expressions[index]

			if (pair === undefined) {
				throw new Error(`recording names expression ${index} of ${areaName}, which does not exist`)
			}

			const office = expressionResult(unixLines(printed))

			if (office !== pair[1]) {
				differences.push(`${areaName}: ${pair[0]}  =>  Office ${JSON.stringify(office)}, file ${JSON.stringify(pair[1])}`)
			}

			continue
		}

		const program = area?.programs[index]

		if (program === undefined) {
			throw new Error(`recording names program ${index} of ${areaName}, which does not exist`)
		}

		const lines = programLines(unixLines(printed))
		const office: ProgramResult = error === 0 ? { output: lines } : { output: lines, error }
		const file = officeResult(program)

		if (JSON.stringify(office) !== JSON.stringify(file)) {
			differences.push(`${areaName}: ${program.id}  =>  Office ${JSON.stringify(office)}, file ${JSON.stringify(file)}`)
		}
	}

	const plan = recorderPlan(areas)
	const manual = new Set(plan.manual.map(m => `${m.area}\u0000${m.snippet}`))
	const missing: string[] = []

	for (const [areaName, area] of areas) {
		area.expressions.forEach(([expression], index) => {
			if (!manual.has(`${areaName}\u0000${expression}`) && !seen.has(`e\u0000${areaName}\u0000${index}`)) {
				missing.push(`${areaName}: ${expression}`)
			}
		})

		area.programs.forEach((program, index) => {
			if (!manual.has(`${areaName}\u0000${program.id}`) && !seen.has(`p\u0000${areaName}\u0000${index}`)) {
				missing.push(`${areaName}: ${program.id}`)
			}
		})
	}

	return { differences, missing }
}
