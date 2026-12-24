import { MacroBridgeClient, type MacroBridgeEnd } from "../bridge/client"
import {
	MACRO_LISTING_LIMITS,
	MACRO_LOAD_LIMITS,
	MACRO_PROJECT_HOSTS,
	MACRO_RUN_INIT_LIMITS,
	type MacroProcedureInfo,
	type MacroProjectHost,
	type MacroRunInit,
	type MacroSandboxMessage,
	macroHostLanguageFits,
	macroHostRunFits
} from "../bridge/protocol"
import { MACRO_ARRAY_BUILTINS } from "../lang/builtins/arrays"
import { MACRO_CONVERT_BUILTINS } from "../lang/builtins/convert"
import { createMacroDateBuiltins, type MacroClockOptions } from "../lang/builtins/dates"
import { createMacroMathBuiltins } from "../lang/builtins/math"
import { createMacroObjectBuiltins } from "../lang/builtins/objects"
import { MACRO_STRING_BUILTINS } from "../lang/builtins/strings"
import type { MacroConstValue, MacroModuleCode, MacroProcedure, MacroProgram } from "../lang/bytecode"
import { MACRO_LIBRARY_CLASSES } from "../lang/classes"
import { compileMacroDialectProject, type MacroDialectNatives, macroDialectSetup } from "../lang/dialects"
import { MACRO_ERROR_SOURCE, terminationRemovesFrame } from "../lang/errors"
import type { MacroModuleInput } from "../lang/resolve"
import type { MacroObjectValue } from "../lang/variant"
import { type MacroNative, type MacroRunResult, type MacroStep, MacroVm, type MacroVmLimits } from "../lang/vm"
import { MACRO_PROJECT_LIMITS, MACRO_RUN_LIMITS } from "../limits"
import { MAX_DIGIT_PX } from "../../sheet/sizes/sizes"
import { HOST_REFUSAL_ERROR } from "../model/common"
import { createMacroExcelModel } from "../model/excel"
import { createMacroPowerPointModel } from "../model/powerpoint"
import { createMacroUnoModel } from "../model/uno"
import { createMacroWordModel } from "../model/word"
import type { MacroLanguage, MacroModuleKind } from "../types"

// The sandbox worker's driver: it binds the compiler, the VM, the bridge client and the host's object model to the
// page's messages (bridge/protocol.ts), one project per frame.
//
// - load: compiles the project once, with the object model the page names (Excel, Word, PowerPoint, or the UNO
//   subset for LibreOffice Basic), and lists the procedures the Run list offers. A second load is ignored: the
//   project, and with it the module-level state, lives as long as the frame.
// - run: starts a procedure. The VM runs in slices; between slices the driver hands the event loop back (so a stop
//   is seen) and posts a heartbeat at least every heartbeat interval. A host call suspends the VM: the driver posts the
//   client's one message and nothing else until the page replies, so at most one call is ever outstanding. At the end
//   the client flushes pending writes, and the driver posts the result.
// - reply: goes to the client, which charges it to the ledger before the VM decodes it. A reply when no call is
//   outstanding is a protocol violation that ends the run untrappably.
// - stop: ends the run at the VM's next check, or through the page's answer to the outstanding call.
//
// Budgets, the ledger and terminations are the VM's and the client's; nothing here relaxes them. Module state stays
// in the VM between runs (End resets it) and goes with the frame.

// What the driver needs of the worker.
export interface MacroDriverEnvironment {
	// Posts a message to the page.
	post(message: MacroSandboxMessage): void
	// Runs fn as a new task, after the messages already queued for the worker.
	schedule(fn: () => void): void
	// Milliseconds.
	now(): number
}

export interface MacroDriverOptions {
	// Lowered VM limits (tests); never raised above the defaults.
	readonly limits?: Partial<MacroVmLimits>
	// The clock of the date and math built-ins (tests); the realm's at the clamped resolution by default.
	readonly clock?: MacroClockOptions
}

// ---------------------------------------------------------------------------------------------------------------
// Messages

const MODULE_KINDS: ReadonlySet<string> = new Set<MacroModuleKind>(["standard", "document", "class", "form"])
const RUN_HOSTS: ReadonlySet<string> = new Set<MacroRunInit["host"]>(["sheet", "docx", "deck"])
const PROJECT_HOSTS: ReadonlySet<string> = new Set<string>(MACRO_PROJECT_HOSTS)

type Fields = Readonly<Record<string, unknown>>

function isFields(value: unknown): value is Fields {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return false
	}

	const prototype: unknown = Object.getPrototypeOf(value)

	return prototype === Object.prototype || prototype === null
}

function field(fields: Fields, name: string): unknown {
	return Object.prototype.hasOwnProperty.call(fields, name) ? fields[name] : undefined
}

function isCount(value: unknown, max: number): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max
}

function isText(value: unknown, max: number): value is string {
	return typeof value === "string" && value.length <= max
}

function optionalText(value: unknown, max: number): string | undefined | null {
	return value === undefined ? undefined : isText(value, max) ? value : null
}

interface LoadRequest {
	readonly host: MacroProjectHost
	readonly language: MacroLanguage
	readonly modules: readonly MacroModuleInput[]
	readonly projectConstants: string | undefined
}

// A fresh copy of a load message's fields, or undefined when any is not what the protocol says.
function readLoad(message: Fields): LoadRequest | undefined {
	const host = field(message, "host")
	const language = field(message, "language")
	const modules = field(message, "modules")
	const projectConstants = optionalText(field(message, "projectConstants"), MACRO_PROJECT_LIMITS.sourcePerModule)

	if (
		typeof host !== "string" ||
		!PROJECT_HOSTS.has(host) ||
		(language !== "vba" && language !== "basic") ||
		!macroHostLanguageFits(host as MacroProjectHost, language) ||
		!Array.isArray(modules) ||
		modules.length > MACRO_PROJECT_LIMITS.modules ||
		projectConstants === null
	) {
		return undefined
	}

	const inputs: MacroModuleInput[] = []

	for (const item of modules as readonly unknown[]) {
		const module = readModule(item)

		if (module === undefined) {
			return undefined
		}

		inputs.push(module)
	}

	return { host: host as MacroProjectHost, language, modules: inputs, projectConstants }
}

function readModule(value: unknown): MacroModuleInput | undefined {
	if (!isFields(value)) {
		return undefined
	}

	const name = field(value, "name")
	const kind = field(value, "kind")
	const source = optionalText(field(value, "source"), MACRO_PROJECT_LIMITS.sourcePerModule)
	const attributes = field(value, "attributes")
	const library = optionalText(field(value, "library"), MACRO_LISTING_LIMITS.nameChars)

	if (
		library === null ||
		!isText(name, MACRO_LISTING_LIMITS.nameChars) ||
		typeof kind !== "string" ||
		!MODULE_KINDS.has(kind) ||
		source === null ||
		!Array.isArray(attributes) ||
		attributes.length > MACRO_LOAD_LIMITS.attributesPerModule
	) {
		return undefined
	}

	const copied: { name: string; value: string; member: string | undefined }[] = []

	for (const item of attributes as readonly unknown[]) {
		if (!isFields(item)) {
			return undefined
		}

		const attribute = field(item, "name")
		const text = field(item, "value")
		const member = optionalText(field(item, "member"), MACRO_LISTING_LIMITS.nameChars)

		if (!isText(attribute, MACRO_LISTING_LIMITS.nameChars) || !isText(text, MACRO_PROJECT_LIMITS.sourcePerModule) || member === null) {
			return undefined
		}

		copied.push({ name: attribute, value: text, member })
	}

	return { name, kind: kind as MacroModuleKind, source, attributes: copied, ...(library === undefined ? {} : { library }) }
}

function readCell(value: unknown): { readonly row: number; readonly col: number } | undefined {
	if (!isFields(value)) {
		return undefined
	}

	const row = field(value, "row")
	const col = field(value, "col")

	return isCount(row, Number.MAX_SAFE_INTEGER) && isCount(col, Number.MAX_SAFE_INTEGER) ? { row, col } : undefined
}

function readRange(value: unknown): MacroRunInitRange | undefined {
	if (!isFields(value)) {
		return undefined
	}

	const startRow = field(value, "startRow")
	const startCol = field(value, "startCol")
	const endRow = field(value, "endRow")
	const endCol = field(value, "endCol")

	return isCount(startRow, Number.MAX_SAFE_INTEGER) &&
		isCount(startCol, Number.MAX_SAFE_INTEGER) &&
		isCount(endRow, Number.MAX_SAFE_INTEGER) &&
		isCount(endCol, Number.MAX_SAFE_INTEGER)
		? { startRow, startCol, endRow, endCol }
		: undefined
}

type MacroRunInitSheet = NonNullable<MacroRunInit["sheet"]>
type MacroRunInitRange = MacroRunInitSheet["selection"][number]

function readSheet(value: unknown): MacroRunInitSheet | undefined | null {
	if (value === undefined) {
		return undefined
	}

	if (!isFields(value)) {
		return null
	}

	const active = field(value, "active")
	const selection = field(value, "selection")
	const activeCell = readCell(field(value, "activeCell"))
	const digitPx = field(value, "digitPx")

	if (
		!isCount(active, Number.MAX_SAFE_INTEGER) ||
		!Array.isArray(selection) ||
		selection.length > MACRO_RUN_INIT_LIMITS.selectionRanges ||
		activeCell === undefined ||
		(digitPx !== undefined && !(isCount(digitPx, MAX_DIGIT_PX) && digitPx > 0))
	) {
		return null
	}

	const ranges: MacroRunInitRange[] = []

	for (const item of selection as readonly unknown[]) {
		const range = readRange(item)

		if (range === undefined) {
			return null
		}

		ranges.push(range)
	}

	return { active, selection: ranges, activeCell, ...(digitPx === undefined ? {} : { digitPx }) }
}

type MacroRunInitDocx = NonNullable<MacroRunInit["docx"]>

function readDocx(value: unknown): MacroRunInitDocx | undefined | null {
	if (value === undefined) {
		return undefined
	}

	if (!isFields(value)) {
		return null
	}

	const length = field(value, "length")
	const selection = field(value, "selection")

	if (!isCount(length, Number.MAX_SAFE_INTEGER)) {
		return null
	}

	if (selection === undefined) {
		return { length }
	}

	if (!isFields(selection)) {
		return null
	}

	const from = field(selection, "from")
	const to = field(selection, "to")

	return isCount(to, length) && isCount(from, to) ? { length, selection: { from, to } } : null
}

// A fresh copy of a run's init, or undefined when it is not what the protocol says. The models check every value
// against the document themselves.
function readInit(value: unknown): MacroRunInit | undefined {
	if (!isFields(value)) {
		return undefined
	}

	const host = field(value, "host")
	const caller = optionalText(field(value, "caller"), MACRO_RUN_INIT_LIMITS.nameChars)
	const workbookName = optionalText(field(value, "workbookName"), MACRO_RUN_INIT_LIMITS.nameChars)
	const workbookCodeName = optionalText(field(value, "workbookCodeName"), MACRO_RUN_INIT_LIMITS.nameChars)
	const sheet = readSheet(field(value, "sheet"))
	const docx = readDocx(field(value, "docx"))

	if (
		typeof host !== "string" ||
		!RUN_HOSTS.has(host) ||
		caller === null ||
		workbookName === null ||
		workbookCodeName === null ||
		sheet === null ||
		docx === null
	) {
		return undefined
	}

	return {
		host: host as MacroRunInit["host"],
		...(caller === undefined ? {} : { caller }),
		...(workbookName === undefined ? {} : { workbookName }),
		...(workbookCodeName === undefined ? {} : { workbookCodeName }),
		...(sheet === undefined ? {} : { sheet }),
		...(docx === undefined ? {} : { docx })
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Projects

interface Project {
	readonly host: MacroProjectHost
	readonly vm: MacroVm
	readonly client: MacroBridgeClient
	readonly procedures: readonly MacroProcedureInfo[]
	readonly listed: ReadonlySet<number>
	// The model's run start and end, around the client's.
	readonly begin: (init: MacroRunInit) => void
	readonly end: () => void
}

interface HostModel {
	readonly natives: MacroDialectNatives
	readonly intrinsics: ReadonlyMap<string, MacroConstValue> | undefined
	readonly documentObject: ((module: MacroModuleCode) => MacroObjectValue | undefined) | undefined
	readonly begin: (init: MacroRunInit) => void
	readonly end: () => void
}

function commonNatives(clock: MacroClockOptions | undefined): ReadonlyMap<string, MacroNative> {
	return new Map<string, MacroNative>([
		...MACRO_CONVERT_BUILTINS,
		...MACRO_STRING_BUILTINS,
		...MACRO_ARRAY_BUILTINS,
		...createMacroDateBuiltins(clock),
		...createMacroMathBuiltins(clock),
		...createMacroObjectBuiltins(MACRO_LIBRARY_CLASSES)
	])
}

function hostModel(host: MacroProjectHost, client: MacroBridgeClient, common: ReadonlyMap<string, MacroNative>): HostModel {
	switch (host) {
		case "excel": {
			const model = createMacroExcelModel(client)

			return {
				natives: { common, office: model.natives },
				intrinsics: model.intrinsics,
				documentObject: model.documentObject,
				begin: init => {
					model.beginRun(init)
				},
				end: () => undefined
			}
		}
		case "word": {
			const model = createMacroWordModel(client)

			return {
				natives: { common, office: model.natives },
				intrinsics: model.intrinsics,
				documentObject: model.documentObject,
				begin: init => {
					model.beginRun(init, init.docx?.selection, init.docx?.length)
				},
				end: () => {
					model.endRun()
				}
			}
		}
		case "powerpoint": {
			const model = createMacroPowerPointModel(client)

			return {
				natives: { common, office: model.natives },
				intrinsics: model.intrinsics,
				documentObject: model.documentObject,
				begin: init => {
					model.beginRun(init)
				},
				end: () => {
					model.endRun()
				}
			}
		}
		case "basic": {
			// The UNO subset for every module; Excel's model for modules with Option VBASupport 1, as in LibreOffice.
			const uno = createMacroUnoModel(client)
			const office = createMacroExcelModel(client)

			return {
				natives: { common, uno: uno.natives, office: office.natives },
				intrinsics: undefined,
				documentObject: undefined,
				begin: init => {
					office.beginRun(init)
					uno.beginRun(init)
				},
				end: () => undefined
			}
		}
	}
}

// The procedures the Run list offers, as Office lists them: the Subs of standard modules that are public and not
// behind Option Private Module, and every Sub of a document module (its event procedures are private). A Sub that
// needs arguments is not offered; a Sub of a module that did not compile is, with the reason.
function listProcedures(program: MacroProgram, vm: MacroVm, inputs: readonly MacroModuleInput[]): MacroProcedureInfo[] {
	const list: MacroProcedureInfo[] = []

	for (const procedure of program.procedures) {
		if (list.length >= MACRO_LISTING_LIMITS.procedures) {
			break
		}

		const module = program.modules[procedure.module]

		if (
			module === undefined ||
			procedure.kind !== "sub" ||
			!((module.kind === "standard" && procedure.visibility !== "private" && !module.privateModule) || module.kind === "document")
		) {
			continue
		}

		const notRunnable = vm.runnable(procedure.index)

		if (notRunnable !== undefined && module.error === undefined) {
			continue
		}

		// Modules compile in input order: a module's index is its input's.
		const library = inputs[procedure.module]?.library

		list.push(
			Object.freeze({
				index: procedure.index,
				module: module.name,
				name: procedure.name,
				notRunnable,
				...(library === undefined ? {} : { library })
			})
		)
	}

	return list
}

function compile(request: LoadRequest, options: MacroDriverOptions): Project | undefined {
	const client = new MacroBridgeClient()
	const model = hostModel(request.host, client, commonNatives(options.clock))
	const setup = macroDialectSetup({
		language: request.language,
		natives: model.natives,
		...(model.intrinsics === undefined ? {} : { intrinsics: model.intrinsics }),
		...(request.projectConstants === undefined ? {} : { projectConstants: request.projectConstants })
	})
	let program: MacroProgram

	try {
		program = compileMacroDialectProject(request.modules, setup.compile)
	} catch {
		return undefined
	}

	const vm = new MacroVm(program, {
		natives: setup.natives,
		classes: MACRO_LIBRARY_CLASSES,
		...(model.documentObject === undefined ? {} : { documentObject: model.documentObject }),
		...(options.limits === undefined ? {} : { limits: options.limits })
	})
	const procedures = listProcedures(program, vm, request.modules)

	return {
		host: request.host,
		vm,
		client,
		procedures: Object.freeze(procedures),
		listed: new Set(procedures.map(procedure => procedure.index)),
		begin: model.begin,
		end: model.end
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Runs

const PROTOCOL_MESSAGE = "This macro was stopped: its document broke the rules"

interface Run {
	readonly id: number
	readonly project: Project
	readonly entry: MacroProcedure
	// running: the VM has the ball (a slice is scheduled or executing); waiting: a call is out; ending: the run-end
	// flush is out.
	phase: "running" | "waiting" | "ending"
	lastBeat: number
	result: MacroRunResult | undefined
	// The page broke the protocol during the run: it ends as a protocol violation, whatever the VM reports.
	fault: boolean
}

// A run the driver ends without running anything.
function protocolResult(): MacroRunResult {
	return Object.freeze({
		outcome: "terminated",
		error: undefined,
		termination: "protocol",
		terminationMessage: PROTOCOL_MESSAGE,
		removeFrame: true,
		output: "",
		outputTruncated: false,
		refusals: Object.freeze([]),
		instructions: 0,
		busyMs: 0,
		ledgerPeak: 0
	})
}

// The run's result with how its run-end flush went: a termination there ends it so, a refusal there is error 1004 of
// the entry procedure (no VBA code is left to raise it).
function withEnd(run: Run, result: MacroRunResult, end: MacroBridgeEnd): MacroRunResult {
	if (run.fault && !(result.outcome === "terminated" && result.termination === "protocol")) {
		return Object.freeze({
			...result,
			outcome: "terminated",
			error: undefined,
			termination: "protocol",
			terminationMessage: PROTOCOL_MESSAGE,
			removeFrame: true
		})
	}

	if (end.terminated !== undefined && result.outcome !== "terminated") {
		return Object.freeze({
			...result,
			outcome: "terminated",
			error: undefined,
			termination: end.terminated.reason,
			terminationMessage: end.terminated.message,
			removeFrame: terminationRemovesFrame(end.terminated.reason)
		})
	}

	if (end.refused !== undefined && (result.outcome === "done" || result.outcome === "end")) {
		return Object.freeze({
			...result,
			outcome: "error",
			error: Object.freeze({
				number: HOST_REFUSAL_ERROR,
				description: end.refused,
				source: MACRO_ERROR_SOURCE,
				module: run.project.vm.program.modules[run.entry.module]?.name ?? "",
				procedure: run.entry.name,
				line: run.entry.endLine
			})
		})
	}

	return result
}

// ---------------------------------------------------------------------------------------------------------------
// The driver

export class MacroSandboxDriver {
	private readonly env: MacroDriverEnvironment
	private readonly options: MacroDriverOptions
	private project: Project | undefined
	private loaded = false
	private active: Run | undefined
	private lastRun = 0

	constructor(env: MacroDriverEnvironment, options: MacroDriverOptions = {}) {
		this.env = env
		this.options = options
	}

	// The VM of the loaded project (tests).
	get vm(): MacroVm | undefined {
		return this.project?.vm
	}

	// A message from the page.
	receive(data: unknown): void {
		if (!isFields(data)) {
			this.fault()

			return
		}

		switch (field(data, "type")) {
			case "load":
				this.load(data)

				return
			case "run":
				this.run(data)

				return
			case "reply":
				this.reply(data)

				return
			case "stop":
				this.active?.project.vm.stop("stop")

				return
			default:
				this.fault()
		}
	}

	// -----------------------------------------------------------------------------------------------------------
	// Load

	private load(message: Fields): void {
		// One project per frame: its module state must not be swapped under a later run.
		if (this.loaded) {
			this.fault()

			return
		}

		this.loaded = true

		const request = readLoad(message)
		const project = request === undefined ? undefined : compile(request, this.options)

		this.project = project
		this.env.post({ type: "loaded", procedures: project?.procedures ?? [] })
	}

	// -----------------------------------------------------------------------------------------------------------
	// Runs

	private run(message: Fields): void {
		const id = field(message, "run")

		if (!isCount(id, Number.MAX_SAFE_INTEGER - 1) || id <= this.lastRun) {
			this.fault()

			return
		}

		if (this.active !== undefined) {
			this.fault()

			return
		}

		this.lastRun = id

		const project = this.project
		const procedure = field(message, "procedure")
		const init = readInit(field(message, "init"))
		const entry =
			project !== undefined && isCount(procedure, Number.MAX_SAFE_INTEGER) && project.listed.has(procedure)
				? project.vm.program.procedures[procedure]
				: undefined

		if (
			project === undefined ||
			entry === undefined ||
			init === undefined ||
			!macroHostRunFits(project.host, init.host) ||
			project.vm.runnable(entry.index) !== undefined
		) {
			this.env.post({
				type: "done",
				run: id,
				result: protocolResult(),
				bridge: { calls: 0, cellsWritten: 0, cellsRead: 0, dialogs: 0 }
			})

			return
		}

		const run: Run = { id, project, entry, phase: "running", lastBeat: this.env.now(), result: undefined, fault: false }

		this.active = run
		project.client.beginRun(project.vm.ledger)
		project.begin(init)
		this.advance(run, () => project.vm.start(entry.index))
	}

	// Runs the VM's next slice and acts on where it stops.
	private advance(run: Run, next: () => MacroStep): void {
		const step = next()

		switch (step.kind) {
			case "yield": {
				// The status line the macro set since, when it is due: the VM steps on once the page has it.
				const status = run.project.client.statusMessage(this.env.now())

				if (status !== undefined) {
					run.phase = "waiting"
					this.env.post(status)

					return
				}

				this.beat(run)
				this.env.schedule(() => {
					if (this.active === run && run.phase === "running") {
						this.advance(run, () => run.project.vm.step())
					}
				})

				return
			}
			case "host":
				run.phase = "waiting"
				this.env.post(run.project.client.send(step.request, this.env.now()))

				return
			case "done":
				this.end(run, step.result)
		}
	}

	// A heartbeat when the last is a heartbeat interval old.
	private beat(run: Run): void {
		const now = this.env.now()

		if (now - run.lastBeat >= MACRO_RUN_LIMITS.heartbeatIntervalMs) {
			run.lastBeat = now
			this.env.post({ type: "heartbeat", run: run.id })
		}
	}

	private reply(message: Fields): void {
		const run = this.active

		if (run === undefined || run.phase === "running") {
			this.fault()

			return
		}

		// A malformed seq or size reaches the client as one no call has, which it turns into a protocol violation the
		// VM ends the run with.
		const seq = field(message, "seq")
		const bytes = field(message, "bytes")
		const next = run.project.client.receive({
			seq: typeof seq === "number" ? seq : -1,
			bytes: typeof bytes === "number" ? bytes : -1,
			reply: field(message, "reply")
		})

		// The page answered: it watches the sandbox's time from here.
		run.lastBeat = this.env.now()

		switch (next.kind) {
			case "send":
				this.env.post(next.message)

				return
			case "resume":
				run.phase = "running"
				this.advance(run, () => run.project.vm.resume(next.bytes, next.reply))

				return
			case "ended":
				this.finish(run, next.end)

				return
			case "continue":
				run.phase = "running"

				if (next.terminated === "protocol") {
					this.fault()
				} else if (next.terminated !== undefined) {
					run.project.vm.stop(next.terminated)
				}

				this.advance(run, () => run.project.vm.step())

				return
			case "protocol":
				this.fault()
		}
	}

	// The VM is done: the run-end flush, then the result.
	private end(run: Run, result: MacroRunResult): void {
		run.result = result

		const next = run.project.client.endRun(result)

		if (next.kind === "send") {
			run.phase = "ending"
			this.env.post(next.message)

			return
		}

		this.finish(run, next.end)
	}

	private finish(run: Run, end: MacroBridgeEnd): void {
		const project = run.project
		const reported = run.result

		this.active = undefined
		project.end()

		if (reported === undefined) {
			return
		}

		this.env.post({ type: "done", run: run.id, result: withEnd(run, reported, end), bridge: project.client.stats })
	}

	// The page broke the protocol: a run in progress ends untrappably (its result says so); outside a run it changes
	// nothing.
	private fault(): void {
		const run = this.active

		if (run !== undefined) {
			run.fault = true
			run.project.vm.stop("protocol")
		}
	}
}
