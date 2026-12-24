import { MACRO_HEAP_LIMITS, MACRO_LEDGER_COSTS, MACRO_RUN_LIMITS, MACRO_UTF16_UNIT_BYTES } from "../limits"
import {
	CALL_DISCARD,
	callTargetError,
	indexesResult,
	MACRO_MAX_REFUSAL_NAME,
	MACRO_MAX_REFUSALS,
	type MacroModuleCode,
	type MacroProcedure,
	type MacroProgram,
	type MacroRefusalKind,
	type MacroScalarType,
	type MacroTypeDesc,
	ON_ERROR_DISABLE,
	ON_ERROR_GOTO,
	ON_ERROR_RESET,
	ON_ERROR_RESUME_NEXT,
	OP,
	OP_OPERANDS,
	PRINT_COMMA,
	REDIM_MEMBER,
	REDIM_PRESERVE,
	RESUME_LABEL,
	RESUME_NEXT,
	RESUME_SAME,
	STORE_ANY,
	STORE_LET,
	STORE_RAW,
	STORE_SET,
	statementAt
} from "./bytecode"
import {
	binaryOp,
	compileLike,
	convertTo,
	forCounterSum,
	forLoopType,
	likeMatch,
	likeSteps,
	MACRO_SCALAR_BINARY,
	MACRO_SCALAR_TEXT,
	MacroScalarError,
	type MacroScalarContext,
	numberText,
	numericOf,
	roundHalfEven,
	textOf,
	unaryOp
} from "./coerce"
import {
	MACRO_ERROR_SOURCE,
	MacroErrObject,
	MacroErrState,
	MacroRaisedError,
	MacroTermination,
	type MacroTerminationReason,
	notSupported,
	outOfMemory,
	raise,
	terminate,
	terminationRemovesFrame
} from "./errors"
import { arrayCost, checkArrayShape, MacroLedger, objectCost, slotsCost, stringCost } from "./ledger"
import { MACRO_CREATABLE_CLASSES, MACRO_REFUSED_GLOBALS } from "./resolve"
import {
	EMPTY,
	EMPTY_STRING,
	FALSE,
	isObjectOrNothing,
	type MacroArgNames,
	type MacroArray,
	type MacroEnumState,
	MacroInstance,
	type MacroInvoke,
	type MacroNativeContext,
	type MacroNativeObject,
	type MacroNativeResult,
	type MacroObjectValue,
	type MacroProcedureCall,
	type MacroRef,
	type MacroScalar,
	type MacroSlotValue,
	type MacroSuspension,
	type MacroUdtValue,
	type MacroValue,
	MISSING,
	NOTHING,
	NULL,
	booleanValue,
	detachText,
	elementCount,
	flatIndex,
	sliceText,
	stringValue,
	ZERO_DATE,
	zeroOf
} from "./variant"

// The VM: one loop over the compiled bytecode (bytecode.ts) with an explicit frame
// stack. A VBA call pushes a frame and never recurses in JS, so the JS stack stays bounded and every point can
// suspend: when the slice of instructions or time runs out (the VM yields so a Stop is seen), at a host call (it
// suspends and resumes with the reply), and at the end of the run. Nothing is ever turned into JS.
//
// Project state: the module-level variables and the predeclared instances live in the VM for as long as it lives (the
// sandbox frame's lifetime), so they persist between runs as in Office; `End` resets them. They are charged to
// the heap ledger like everything else, so the cap bounds the idle state too.
//
// Objects whose default member an operation needs (an operator, a Let store, a scalar argument) are turned into that
// value first: the instruction starts a call of the default member whose result replaces the object on the operand
// stack, and then runs again.
//
// Class_Terminate runs when a class instance's reference count drops to zero while the run is still running
// normally, at the next point where the frame's operand stack is empty and no calling frame's operand stack holds the
// instance. An instance without one lets go of what its fields hold at the same point. It never runs on a termination,
// on `End`, or when the frame is removed.

// ---------------------------------------------------------------------------------------------------------------
// Public types

// A built-in or host global function or object (`Len`, `MsgBox`, `Application`).
export interface MacroNative {
	readonly call: (ctx: MacroNativeContext, args: readonly MacroValue[], names: MacroArgNames) => MacroNativeResult
	// An assignment to the global (`Range("A1") = 1`, `Application.StatusBar` goes through the object instead).
	readonly assign?: (
		ctx: MacroNativeContext,
		args: readonly MacroValue[],
		names: MacroArgNames,
		value: MacroValue,
		set: boolean
	) => MacroNativeResult
	// Whether object arguments reach the function as objects (TypeName, IsObject). Otherwise the VM passes their
	// default values.
	readonly objects?: boolean
	// With objects: whether argument index (named by names, or positional) is read as a value all the same (a condition,
	// an index), so an object there arrives as its default value.
	readonly valueArgs?: (index: number, names: MacroArgNames) => boolean
}

// Creates a native object for `New` and CreateObject (by lower-case class name or ProgID).
export type MacroClassFactory = (ctx: MacroNativeContext) => MacroNativeObject

// Limits a host may lower (tests, a stricter host); never raised above MACRO_RUN_LIMITS / MACRO_HEAP_LIMITS.
export interface MacroVmLimits {
	readonly instructions: number
	readonly sliceInstructions: number
	readonly sliceMs: number
	readonly busyMs: number
	readonly callDepth: number
	readonly ledgerBytes: number
	readonly debugPrintBytes: number
}

export interface MacroVmOptions {
	readonly natives?: ReadonlyMap<string, MacroNative>
	readonly classes?: ReadonlyMap<string, MacroClassFactory>
	// Milliseconds; Date.now by default.
	readonly clock?: () => number
	readonly limits?: Partial<MacroVmLimits>
	// The host object a document module's instance stands for (a worksheet's module is that Worksheet): a member the
	// module does not declare (`Me.Range`, `Me.Name`) is that object's. undefined: none (error 438).
	readonly documentObject?: (module: MacroModuleCode) => MacroObjectValue | undefined
}

export type MacroRunOutcome = "done" | "end" | "error" | "terminated"

export interface MacroRunError {
	readonly number: number
	readonly description: string
	readonly source: string
	// Attacker text: sanitize for display (display.ts).
	readonly module: string
	readonly procedure: string
	readonly line: number
}

// A refused operation for the post-run notice. name is attacker text when it names a class.
export interface MacroRefusalCount {
	readonly kind: MacroRefusalKind
	readonly name: string
	readonly count: number
}

export interface MacroRunResult {
	readonly outcome: MacroRunOutcome
	readonly error: MacroRunError | undefined
	readonly termination: MacroTerminationReason | undefined
	readonly terminationMessage: string | undefined
	// The page removes the sandbox frame (and with it the project state) after this run.
	readonly removeFrame: boolean
	// Debug.Print output.
	readonly output: string
	readonly outputTruncated: boolean
	readonly refusals: readonly MacroRefusalCount[]
	readonly instructions: number
	readonly busyMs: number
	readonly ledgerPeak: number
}

export type MacroStep =
	| { readonly kind: "yield" }
	| { readonly kind: "host"; readonly request: unknown }
	| { readonly kind: "done"; readonly result: MacroRunResult }

// ---------------------------------------------------------------------------------------------------------------
// Internals

type StackValue = MacroValue | MacroRef

// What happens with a finished call's value.
const RET_PUSH = 0
const RET_DISCARD = 1
// Replaces the operand stack entry at the frame's retIndex, then the caller's instruction runs again.
const RET_PATCH = 2
// The run's entry procedure.
const RET_ENTRY = 3
// A Class_Terminate: errors it does not handle are dropped there.
const RET_TERMINATE = 4

// What happens with a finished call's value: one of the above, or its use as the target of the arguments (and the value
// to assign) that wait for it on top of the operand stack: `Items(1)` of a property without parameters, or an
// assignment to a host global that returns an object.
type Ret = number | IndexedResult

interface IndexedResult {
	// The operand stack entry the value replaces: the target's, below the arguments, or that of an argument whose default
	// value the target takes.
	readonly at: number
	readonly argc: number
	readonly names: MacroArgNames
	// The mode of the assignment, undefined for a read.
	readonly mode: number | undefined
	// Where the value read goes.
	readonly ret: Ret
	readonly index: number
}

const HANDLER_NONE = 0
const HANDLER_GOTO = 1
const HANDLER_RESUME_NEXT = 2

// Instructions between checks of the budget, the clock and Stop.
const CHECK_INTERVAL = 1024
// Instructions after a check at which an empty operand stack is waited for (forgetReturned): more than a statement has.
const RETURNED_TRIES = 16

// Nesting of arrays and Types inside each other a copy follows (each level is a copy, so real code stays far below).
const COPY_DEPTH = 64

// Print zones of Debug.Print's comma.
const PRINT_ZONE = 14

// Debug.Print output is kept as strings in an array: each one's header and slot is charged with its characters. The
// printed pieces are joined into one string every OUTPUT_TAIL_PIECES, so a loop of one-character prints keeps a
// string per run of pieces, not per character.
const OUTPUT_PIECE_BYTES = MACRO_LEDGER_COSTS.stringBase + MACRO_LEDGER_COSTS.arrayPerElement
const OUTPUT_TAIL_PIECES = 256

// Ledger bytes per pattern character of a compiled Like pattern (coerce.ts compileLike): a Uint8 and two Int32
// elements, and two JS numbers of range ends at most.
const LIKE_BYTES_PER_CHAR = 32

interface Frame {
	readonly proc: MacroProcedure
	readonly code: Int32Array
	readonly module: MacroModuleCode
	readonly slots: MacroSlotValue[]
	readonly descs: readonly MacroTypeDesc[]
	readonly me: MacroInstance | undefined
	readonly scalar: MacroScalarContext
	readonly base: number
	readonly ret: Ret
	readonly retIndex: number
	pc: number
	// The instruction waiting for a callee: where an error the callee does not handle is raised.
	callPc: number
	onError: number
	handler: number
	// An error handler is running (between the error and Resume): another error leaves the procedure.
	handling: boolean
	errorPc: number
	// Instances nothing counts that this frame's operand stack holds, settled once it runs again (startPending).
	held: MacroInstance[] | undefined
}

interface Pending {
	readonly decode: (reply: unknown) => MacroNativeResult
	readonly request: unknown
	readonly ret: Ret
	readonly index: number
}

// Member procedures of a module by key, private ones included (interface implementations `IFoo_Bar`).
interface ProcMember {
	method: number
	get: number
	let: number
	set: number
}

const DEFAULT_LIMITS: MacroVmLimits = Object.freeze({
	instructions: MACRO_RUN_LIMITS.instructions,
	sliceInstructions: MACRO_RUN_LIMITS.sliceInstructions,
	sliceMs: MACRO_RUN_LIMITS.sliceMs,
	busyMs: MACRO_RUN_LIMITS.busyMs,
	callDepth: MACRO_RUN_LIMITS.callDepth,
	ledgerBytes: MACRO_HEAP_LIMITS.ledgerBytes,
	debugPrintBytes: MACRO_RUN_LIMITS.debugPrintBytes
})

function lowered(limits: Partial<MacroVmLimits> | undefined): MacroVmLimits {
	const pick = (key: keyof MacroVmLimits): number => {
		const value = limits?.[key]

		return value !== undefined && value >= 1 ? Math.min(value, DEFAULT_LIMITS[key]) : DEFAULT_LIMITS[key]
	}

	return Object.freeze({
		instructions: pick("instructions"),
		sliceInstructions: pick("sliceInstructions"),
		sliceMs: pick("sliceMs"),
		busyMs: pick("busyMs"),
		callDepth: pick("callDepth"),
		ledgerBytes: pick("ledgerBytes"),
		debugPrintBytes: pick("debugPrintBytes")
	})
}

function internal(message: string): never {
	return terminate("internal", message)
}

// A slot's content as a value (a reference or an enumerator where a value is expected is a VM bug).
function asValue(slot: MacroSlotValue | undefined): MacroValue {
	if (slot === undefined || slot.type === "ref" || slot.type === "enumerator") {
		return internal("Invalid slot read")
	}

	return slot
}

// The step of a For loop without one.
const FOR_STEP_ONE: MacroScalar = Object.freeze({ type: "number", value: 1, numberType: "integer" })

// The type a For loop over a counter of declared type base converts its start, end and step to: the numeric types and
// Date; undefined for the others, which take them as they are.
function forCounterType(base: MacroTypeDesc["base"]): MacroScalarType | undefined {
	switch (base) {
		case "byte":
		case "integer":
		case "long":
		case "longlong":
		case "currency":
		case "single":
		case "double":
		case "date":
			return base
		default:
			return undefined
	}
}

// A ref to a `Dim x As New T` variable still holding Nothing.
function isPendingInstance(entry: StackValue | undefined): entry is MacroRef {
	return entry?.type === "ref" && entry.desc.autoNew && asValue(entry.store[entry.index]).type === "nothing"
}

function deref(value: StackValue): MacroValue {
	return value.type === "ref" ? asValue(value.store[value.index]) : value
}

// Whether a slot's value is or may hold class instances.
function holdsReferences(value: MacroSlotValue): boolean {
	return value.type === "object" || value.type === "array" || value.type === "udt"
}

function isScalarBase(desc: MacroTypeDesc): boolean {
	return desc.base !== "variant" && desc.base !== "object" && desc.base !== "class" && desc.base !== "udt"
}

function isScalarDesc(desc: MacroTypeDesc): boolean {
	return desc.array === "none" && isScalarBase(desc)
}

function sameDesc(a: MacroTypeDesc, b: MacroTypeDesc): boolean {
	return (
		a === b ||
		(a.base === b.base &&
			a.array === b.array &&
			a.udt === b.udt &&
			a.module === b.module &&
			a.stringLength === b.stringLength &&
			a.className === b.className)
	)
}

// Debug.Print's text of a value: numbers with a leading space for the sign and a trailing space.
function printText(value: MacroValue, scalar: MacroScalarContext): string {
	switch (value.type) {
		case "number": {
			const text = numberText(value.value, value.numberType)

			return value.value < 0 || Object.is(value.value, -0) ? `${text} ` : ` ${text} `
		}
		case "null":
			return "Null"
		case "error":
			return `Error ${value.code}`
		case "missing":
			return "Error 448"
		case "nothing":
			return raise(91)
		case "array":
		case "udt":
		case "object":
			return raise(13)
		default:
			return textOf(value, scalar)
	}
}

// ---------------------------------------------------------------------------------------------------------------
// The VM

export class MacroVm implements MacroNativeContext {
	readonly program: MacroProgram
	readonly ledger: MacroLedger
	private readonly limits: MacroVmLimits
	private readonly natives: ReadonlyMap<string, MacroNative>
	private readonly classes: ReadonlyMap<string, MacroClassFactory>
	private readonly clock: () => number
	private readonly errState = new MacroErrState()
	private readonly errObject: MacroErrObject
	private readonly procDescs = new Map<number, readonly MacroTypeDesc[]>()
	private readonly moduleDescs: (readonly MacroTypeDesc[])[]
	private readonly elementDescs = new Map<MacroTypeDesc, MacroTypeDesc>()
	private readonly procMembers = new Map<number, ReadonlyMap<string, ProcMember>>()
	private readonly variantDesc: MacroTypeDesc
	// Whether a Type may hold class instances (mayHold).
	private readonly holders = new Map<MacroUdtValue["udt"], boolean>()

	// Project state.
	private storage: MacroSlotValue[][] = []
	private predeclared: (MacroInstance | undefined)[] = []
	private initialized = false

	// Run state.
	private running = false
	private result: MacroRunResult | undefined
	private frames: Frame[] = []
	private frame: Frame | undefined = undefined
	private stack: StackValue[] = []
	private sp = 0
	// The instruction being executed.
	private at = 0
	private suspended: Pending | undefined
	private readonly documentObjects: ((module: MacroModuleCode) => MacroObjectValue | undefined) | undefined
	private stopReason: MacroTerminationReason | undefined
	private yieldRequested = false
	private instructions = 0
	private nextCheck = 0
	private sliceEnd = 0
	private stepStart = 0
	private busy = 0
	// Instances whose count dropped to zero, not settled yet (startPending).
	private pending: MacroInstance[] = []
	// Arrays and Types a function or a native returned, which do not count what they hold, with the instances in them
	// once startPending has looked (null before). Nothing changes them while they are on the operand stack.
	private returned = new WeakMap<MacroArray | MacroUdtValue, ReadonlySet<MacroInstance> | null>()
	// Whether returned holds anything, and how often forgetReturned found the operand stack in use since it last let go.
	private returnedUsed = false
	private returnedTries = 0
	// What the operand stack holds below index scanned, the calling frames' part, which stays as it is until one of them
	// runs again: the instances with the lowest index of each, and those in the arrays and Types a call returned.
	private scanned = 0
	private direct = new Map<MacroInstance, number>()
	private inside: { readonly at: number; readonly instances: ReadonlySet<MacroInstance> }[] = []
	// Debug.Print output: joined runs of pieces, then the pieces printed since.
	private output: string[] = []
	private outputTail: string[] = []
	private outputTailChars = 0
	private outputChars = 0
	private outputTruncated = false
	private column = 0
	private refusals = new Map<string, { kind: MacroRefusalKind; name: string; count: number }>()
	private errorOrigin: { module: string; procedure: string; line: number } | undefined
	private markGeneration = 0

	constructor(program: MacroProgram, options: MacroVmOptions = {}) {
		this.program = program
		this.limits = lowered(options.limits)
		this.ledger = new MacroLedger(this.limits.ledgerBytes)
		this.ledger.bind(() => this.measure())
		this.clock = options.clock ?? Date.now
		this.classes = options.classes ?? new Map()
		this.documentObjects = options.documentObject
		this.errObject = new MacroErrObject(this.errState)

		const errObject = this.errObject
		const natives = new Map<string, MacroNative>(options.natives ?? [])

		natives.set("err", { call: () => errObject, objects: true })
		natives.set("doevents", {
			call: () => {
				this.yieldRequested = true
				this.nextCheck = this.instructions

				return zeroOf("integer")
			}
		})
		this.natives = natives
		this.moduleDescs = program.modules.map(module => module.slots.map(slot => this.typeDesc(slot.type)))
		this.variantDesc = Object.freeze({
			base: "variant",
			className: undefined,
			module: -1,
			udt: -1,
			stringLength: 0,
			array: "none",
			bounds: [],
			autoNew: false,
			cells: 1
		})
	}

	// -----------------------------------------------------------------------------------------------------------
	// Runs

	// Why procedure index cannot be started from the Run list, or undefined when it can: a Sub or Function of a
	// module that compiled, whose parameters are all optional.
	runnable(index: number): string | undefined {
		const proc = this.program.procedures[index]

		if (proc === undefined) {
			return "No such procedure"
		}

		const error = callTargetError(this.program, index)

		if (error !== undefined) {
			return error.message
		}

		if (proc.kind !== "sub" && proc.kind !== "function") {
			return "Not a Sub or Function"
		}

		if (proc.params.some(p => !p.optional && !p.paramArray)) {
			return "Argument not optional"
		}

		return undefined
	}

	get isRunning(): boolean {
		return this.running
	}

	// Starts a run of procedure index and runs its first slice.
	start(index: number): MacroStep {
		if (this.running) {
			throw new Error("A macro is already running")
		}

		const proc = this.program.procedures[index]

		if (proc === undefined) {
			throw new Error("No such procedure")
		}

		this.resetRun()
		this.running = true

		return this.execute(() => {
			this.ensureStorage()
			this.ledger.collect()
			this.ledger.peak = this.ledger.used

			const reason = this.runnable(index)

			if (reason !== undefined) {
				const error = callTargetError(this.program, index)

				if (error !== undefined) {
					return terminate("compileError", error.message)
				}

				return raise(449)
			}

			// A procedure of a document or form module (or a predeclared class) runs on the module's predeclared
			// instance, which is its `Me`.
			const module = this.program.modules[proc.module]
			let me: MacroInstance | undefined
			let created = false

			if (module !== undefined && module.instance && module.predeclared) {
				me = this.predeclared[module.index]

				if (me === undefined) {
					me = this.createPredeclared(module.index)
					created = true
				}
			}

			this.callProcedure(index, me, [], undefined, RET_ENTRY, 0)

			if (created && me !== undefined) {
				this.initializePredeclared(me)
			}

			return undefined
		})
	}

	// Runs the next slice after a yield.
	step(): MacroStep {
		if (!this.running) {
			throw new Error("No macro is running")
		}

		if (this.suspended !== undefined && this.stopReason === undefined) {
			throw new Error("The macro is waiting for a host reply")
		}

		return this.execute(undefined)
	}

	// Answers the outstanding host call: bytes is the reply's declared size, charged before decode runs.
	resume(bytes: number, reply: unknown): MacroStep {
		const suspended = this.suspended

		if (!this.running || suspended === undefined) {
			throw new Error("No host call is outstanding")
		}

		return this.execute(() => {
			this.suspended = undefined
			// What the instruction charged before this host call is now stored somewhere reachable, held (a native's
			// continuation holds what it keeps across host calls), or garbage: a chain of host calls in one instruction
			// (Word's ReplaceAll, one call per match) must not keep every earlier reply live in the ledger.
			this.ledger.settle()
			this.ledger.chargeReply(bytes)
			this.complete(suspended.decode(reply), suspended.ret, suspended.index)

			return undefined
		})
	}

	// Ends the run at the next check (the user's Stop, or a page-side limit such as the host wall-clock).
	stop(reason: MacroTerminationReason = "stop"): void {
		if (this.running) {
			this.stopReason ??= reason
			this.nextCheck = 0
		}
	}

	// Drops the project state, as `End` does.
	resetProject(): void {
		this.storage = []
		this.predeclared = []
		this.initialized = false
		this.ledger.collect()
	}

	private resetRun(): void {
		this.result = undefined
		this.frames = []
		this.frame = undefined
		this.stack = []
		this.sp = 0
		this.at = 0
		this.suspended = undefined
		this.stopReason = undefined
		this.yieldRequested = false
		this.instructions = 0
		this.nextCheck = 0
		this.busy = 0
		this.pending = []
		this.returned = new WeakMap()
		this.returnedUsed = false
		this.returnedTries = 0
		this.scanned = 0
		this.direct.clear()
		this.inside = []
		this.output = []
		this.outputTail = []
		this.outputTailChars = 0
		this.outputChars = 0
		this.outputTruncated = false
		this.column = 0
		this.refusals = new Map()
		this.errorOrigin = undefined
		this.errState.clear()
	}

	private execute(action: (() => MacroStep | undefined) | undefined): MacroStep {
		const started = this.clock()

		this.stepStart = started
		this.sliceEnd = this.instructions + this.limits.sliceInstructions

		let step: MacroStep

		try {
			step = this.drive(action)
		} catch (error) {
			step = this.terminated(error)
		}

		this.busy += Math.max(0, this.clock() - started)

		if (step.kind === "done") {
			return { kind: "done", result: { ...step.result, busyMs: this.busy } }
		}

		return step
	}

	private drive(action: (() => MacroStep | undefined) | undefined): MacroStep {
		let first = action

		for (;;) {
			try {
				if (first !== undefined) {
					const run = first

					first = undefined

					const step = run()

					if (step !== undefined) {
						return step
					}
				}

				return this.loop()
			} catch (error) {
				if (!(error instanceof MacroScalarError)) {
					throw error
				}

				this.raiseVba(error)
			}
		}
	}

	private terminated(error: unknown): MacroStep {
		if (this.result !== undefined) {
			return { kind: "done", result: this.result }
		}

		const reason: MacroTerminationReason = error instanceof MacroTermination ? error.reason : "internal"
		const message = error instanceof MacroTermination ? error.message : "The macro engine failed"

		return { kind: "done", result: this.finish("terminated", undefined, reason, message) }
	}

	// Ends the run. Nothing of the run's frames runs any more: no handler, no Class_Terminate.
	private finish(
		outcome: MacroRunOutcome,
		error: MacroRunError | undefined,
		termination?: MacroTerminationReason,
		message?: string
	): MacroRunResult {
		const result: MacroRunResult = Object.freeze({
			outcome,
			error,
			termination,
			terminationMessage: message,
			removeFrame: termination !== undefined && terminationRemovesFrame(termination),
			output: this.output.join("") + this.outputTail.join(""),
			outputTruncated: this.outputTruncated,
			refusals: Object.freeze([...this.refusals.values()].map(r => Object.freeze({ ...r }))),
			instructions: this.instructions,
			busyMs: this.busy,
			ledgerPeak: this.ledger.peak
		})

		this.result = result
		this.running = false
		this.frames = []
		this.frame = undefined
		this.stack = []
		this.sp = 0
		this.pending = []
		this.scanned = 0
		this.direct.clear()
		this.inside = []
		this.suspended = undefined
		this.output = []
		this.outputTail = []
		this.outputTailChars = 0
		this.nextCheck = 0

		return result
	}

	// -----------------------------------------------------------------------------------------------------------
	// MacroNativeContext

	get scalar(): MacroScalarContext {
		return this.frame?.scalar ?? MACRO_SCALAR_BINARY
	}

	get optionBase(): 0 | 1 {
		return this.frame?.module.optionBase ?? 0
	}

	get module(): MacroModuleCode | undefined {
		return this.frame?.module
	}

	allocString(length: number): void {
		this.ledger.chargeString(length)
	}

	allocArray(elements: number): void {
		this.ledger.chargeArray(elements)
	}

	chargeSteps(count: number): void {
		if (!(count >= 0)) {
			return
		}

		this.instructions += count

		if (this.instructions > this.limits.instructions) {
			terminate("instructions", "This macro was stopped: it ran too long")
		}
	}

	refuse(kind: MacroRefusalKind, name: string, error?: number): never {
		// Detached: the name is kept for the run and must not hold the string it was cut from.
		const shown = detachText(name.length > MACRO_MAX_REFUSAL_NAME ? name.slice(0, MACRO_MAX_REFUSAL_NAME) : name)
		const key = `${kind}\u0000${shown}`
		const entry = this.refusals.get(key)

		if (entry !== undefined) {
			entry.count++
		} else if (this.refusals.size < MACRO_MAX_REFUSALS) {
			this.refusals.set(key, { kind, name: shown, count: 1 })
		}

		if (error !== undefined) {
			return raise(error)
		}

		switch (kind) {
			case "com":
			case "documents":
				return raise(429)
			case "forms":
				return notSupported(shown)
			default:
				return raise(70)
		}
	}

	newArray(dims: readonly (readonly [number, number])[]): MacroArray {
		const count = elementCount(dims)

		checkArrayShape(count, dims.length)
		this.ledger.charge(arrayCost(count, dims.length))

		return {
			type: "array",
			element: this.variantDesc,
			dims: dims.map(d => [d[0], d[1]] as const),
			data: new Array<MacroSlotValue>(count).fill(EMPTY),
			fixed: false,
			mark: 0
		}
	}

	retain(value: MacroSlotValue): void {
		if (value.type === "object") {
			if (value.kind === "instance") {
				value.refs++
			}

			return
		}

		if (value.type !== "array" && value.type !== "udt") {
			return
		}

		const work: MacroSlotValue[] = [value]

		for (let v = work.pop(); v !== undefined; v = work.pop()) {
			if (v.type === "object" && v.kind === "instance") {
				v.refs++
			} else if (v.type === "array") {
				this.chargeSteps(v.data.length)

				for (const e of v.data) {
					if (e.type === "object" || e.type === "array" || e.type === "udt") {
						work.push(e)
					}
				}
			} else if (v.type === "udt") {
				for (const e of v.fields) {
					if (e.type === "object" || e.type === "array" || e.type === "udt") {
						work.push(e)
					}
				}
			}
		}
	}

	release(value: MacroSlotValue): void {
		if (value.type !== "object" && value.type !== "array" && value.type !== "udt") {
			return
		}

		const work: MacroSlotValue[] = [value]

		for (let v = work.pop(); v !== undefined; v = work.pop()) {
			if (v.type === "object") {
				if (v.kind !== "instance") {
					continue
				}

				v.refs--

				if (v.refs !== 0) {
					continue
				}

				if (!v.terminated) {
					this.enqueue(v)
				} else if (v.module.terminate >= 0) {
					// Class_Terminate has returned.
					for (const e of v.fields) {
						if (holdsReferences(e)) {
							work.push(e)
						}
					}
				}
			} else if (v.type === "array") {
				this.chargeSteps(v.data.length)

				for (const e of v.data) {
					if (e.type === "object" || e.type === "array" || e.type === "udt") {
						work.push(e)
					}
				}
			} else if (v.type === "udt") {
				for (const e of v.fields) {
					if (e.type === "object" || e.type === "array" || e.type === "udt") {
						work.push(e)
					}
				}
			}
		}
	}

	// An instance nothing counts any more, for startPending. Its own fields still count what they hold: it may be on the
	// operand stack, about to be stored.
	private enqueue(instance: MacroInstance): void {
		if (instance.module.terminate >= 0 || instance.fields.some(holdsReferences)) {
			this.pending.push(instance)
		}
	}

	suspend(request: unknown, decode: (reply: unknown) => MacroNativeResult): MacroSuspension {
		return { type: "suspend", request, decode }
	}

	// -----------------------------------------------------------------------------------------------------------
	// Types and defaults

	private typeDesc(index: number): MacroTypeDesc {
		return this.program.types[index] ?? internal("Invalid type")
	}

	private slotDescs(proc: MacroProcedure): readonly MacroTypeDesc[] {
		let descs = this.procDescs.get(proc.index)

		if (descs === undefined) {
			descs = proc.slots.map(slot => this.typeDesc(slot.type))
			this.procDescs.set(proc.index, descs)
		}

		return descs
	}

	private elementDesc(desc: MacroTypeDesc): MacroTypeDesc {
		if (desc.array === "none") {
			return desc
		}

		let element = this.elementDescs.get(desc)

		if (element === undefined) {
			element = Object.freeze({ ...desc, array: "none", bounds: [], cells: 1 })
			this.elementDescs.set(desc, element)
		}

		return element
	}

	// A fresh value of a declared type: zero, "", Nothing, a Type with default members, an allocated fixed array or an
	// unallocated dynamic one. Charged before it is built.
	private defaultOf(desc: MacroTypeDesc): MacroValue {
		if (desc.array === "fixed") {
			return this.allocate(this.elementDesc(desc), desc.bounds, true)
		}

		if (desc.array === "dynamic") {
			return { type: "array", element: this.elementDesc(desc), dims: [], data: [], fixed: false, mark: 0 }
		}

		switch (desc.base) {
			case "variant":
				return EMPTY
			case "boolean":
				return FALSE
			case "date":
				return ZERO_DATE
			case "string":
				if (desc.stringLength > 0) {
					this.ledger.chargeString(desc.stringLength)

					return stringValue("\u0000".repeat(desc.stringLength))
				}

				return EMPTY_STRING
			case "object":
			case "class":
				return NOTHING
			case "udt":
				return this.newUdt(desc.udt)
			default:
				return zeroOf(desc.base)
		}
	}

	private newUdt(index: number): MacroUdtValue {
		const udt = this.program.udts[index] ?? internal("Invalid Type")

		this.ledger.charge(objectCost(udt.members.length))

		return { type: "udt", udt, fields: udt.members.map(member => this.defaultOf(this.typeDesc(member.type))), mark: 0 }
	}

	// An array of element with the given bounds, every element its type's default. Error 7 over the per-value caps
	// (checked before anything is charged), then charged before it is built.
	private allocate(element: MacroTypeDesc, bounds: readonly (readonly [number, number])[], fixed: boolean): MacroArray {
		let count = 1

		for (const [lower, upper] of bounds) {
			if (upper < lower) {
				raise(9)
			}

			count *= upper - lower + 1
		}

		checkArrayShape(count, bounds.length)
		this.ledger.charge(arrayCost(count, bounds.length))
		this.chargeSteps(count)

		const data = new Array<MacroSlotValue>(count)
		const shared = element.array === "none" && element.base !== "udt" && !(element.base === "string" && element.stringLength > 0)

		if (shared) {
			data.fill(this.defaultOf(element))
		} else {
			for (let i = 0; i < count; i++) {
				data[i] = this.defaultOf(element)
			}
		}

		return { type: "array", element, dims: bounds.map(b => [b[0], b[1]] as const), data, fixed, mark: 0 }
	}

	private newInstance(module: MacroModuleCode): MacroInstance {
		if (module.error !== undefined) {
			return terminate("compileError", module.error.message)
		}

		const descs = this.moduleDescs[module.index] ?? []

		this.ledger.charge(objectCost(descs.length))

		return new MacroInstance(
			module,
			descs.map(desc => this.defaultOf(desc))
		)
	}

	private ensureStorage(): void {
		if (this.initialized) {
			return
		}

		this.storage = this.program.modules.map(module => {
			if (module.instance) {
				return []
			}

			const descs = this.moduleDescs[module.index] ?? []

			this.ledger.charge(slotsCost(descs.length))

			return descs.map(desc => this.defaultOf(desc))
		})
		this.predeclared = []
		this.initialized = true
	}

	// -----------------------------------------------------------------------------------------------------------
	// The heap ledger's recount: every byte still reachable from the roots, counted once per container (a visit
	// mark) and once per string reference. Its work is charged to the instruction budget.

	private measure(): number {
		const mark = ++this.markGeneration
		const natives = new Set<MacroNativeObject>()
		const work: MacroSlotValue[] = []
		let total = 0
		let steps = 0
		const list = (values: readonly MacroSlotValue[]): void => {
			total += slotsCost(values.length)

			for (const v of values) {
				if (v.type === "string") {
					total += stringCost(v.value.length)
				} else if (v.type === "array" || v.type === "udt" || v.type === "object" || v.type === "ref" || v.type === "enumerator") {
					work.push(v)
				}
			}
		}

		for (const module of this.storage) {
			list(module)
		}

		for (const instance of this.predeclared) {
			if (instance !== undefined) {
				work.push(instance)
			}
		}

		for (const frame of this.frames) {
			total += MACRO_LEDGER_COSTS.objectEntry
			list(frame.slots)

			if (frame.me !== undefined) {
				work.push(frame.me)
			}

			for (const instance of frame.held ?? []) {
				work.push(instance)
			}
		}

		list(this.stack.slice(0, this.sp))

		for (const instance of this.pending) {
			work.push(instance)
		}

		total +=
			OUTPUT_PIECE_BYTES * (this.output.length + this.outputTail.length) +
			MACRO_LEDGER_COSTS.stringPerChar * this.outputChars +
			stringCost(this.errState.description.length + this.errState.source.length)

		for (let v = work.pop(); v !== undefined; v = work.pop()) {
			steps++

			switch (v.type) {
				case "string":
					total += stringCost(v.value.length)
					break
				case "array":
					if (v.mark !== mark) {
						v.mark = mark
						total += arrayCost(v.data.length, v.dims.length)
						list(v.data)
						total -= slotsCost(v.data.length)
						steps += v.data.length
					}

					break
				case "udt":
					if (v.mark !== mark) {
						v.mark = mark
						total += objectCost(v.fields.length)
						list(v.fields)
						total -= slotsCost(v.fields.length)
					}

					break
				case "object":
					if (v.kind === "instance") {
						if (v.mark !== mark) {
							v.mark = mark
							total += objectCost(v.fields.length)
							list(v.fields)
							total -= slotsCost(v.fields.length)
						}
					} else if (!natives.has(v)) {
						natives.add(v)
						total += v.bytes()
						v.visit?.(value => {
							work.push(value)
						})
					}

					break
				case "ref": {
					const target = v.owner ?? v.store[v.index]

					if (target !== undefined) {
						work.push(target)
					}

					break
				}
				case "enumerator":
					if (v.array !== undefined) {
						work.push(v.array)
					}

					if (v.kept !== undefined) {
						work.push(v.kept)
					}

					// The object a native loop runs over (perhaps held by nothing else) and its snapshot.
					v.native?.visit(value => {
						work.push(value)
					})

					break
				default:
					break
			}
		}

		this.chargeSteps(steps)

		return total
	}

	// -----------------------------------------------------------------------------------------------------------
	// The operand stack

	private push(value: StackValue): void {
		this.stack[this.sp++] = value
	}

	private pop(): StackValue {
		const value = this.stack[--this.sp] ?? internal("Stack underflow")

		this.stack[this.sp] = EMPTY

		return value
	}

	private popValue(): MacroValue {
		return deref(this.pop())
	}

	// Pops the top count entries, in order.
	private popArgs(count: number): StackValue[] {
		const base = this.sp - count

		if (base < 0) {
			return internal("Stack underflow")
		}

		const args = this.stack.slice(base, this.sp)

		this.truncate(base)

		return args
	}

	private truncate(height: number): void {
		const stack = this.stack

		while (this.sp > height) {
			stack[--this.sp] = EMPTY
		}
	}

	// The entry at index as a value that is not an object: an object starts a call of its default member, whose
	// result replaces it, and the current instruction runs again (true is returned and the instruction stops).
	private needValue(index: number): boolean {
		const entry = this.stack[index] ?? internal("Stack underflow")
		const value = deref(entry)

		if (value.type !== "object") {
			return false
		}

		const frame = this.frame ?? internal("No frame")

		frame.pc = this.at
		this.dispatchGet(value, "", [], undefined, RET_PATCH, index)

		return true
	}

	// The top count entries as values that are not objects (see needValue).
	private needValues(count: number): boolean {
		return this.needRange(this.sp - count, count)
	}

	private needRange(from: number, count: number): boolean {
		for (let i = from; i < from + count; i++) {
			if (this.needValue(i)) {
				return true
			}
		}

		return false
	}

	// A value an operator or a conversion takes: no Nothing, array, Type, object, Missing or error value.
	private scalarOf(value: MacroValue): MacroScalar {
		switch (value.type) {
			case "nothing":
				return raise(91)
			case "array":
			case "udt":
			case "object":
			case "missing":
			case "error":
				return raise(13)
			default:
				return value
		}
	}

	// -----------------------------------------------------------------------------------------------------------
	// Calls and results

	// popped: what the instruction took from the operand stack, the native's arguments last, when one of them is an object
	// (needPopped).
	private complete(result: MacroNativeResult, ret: Ret, index: number, popped?: readonly StackValue[]): void {
		if (popped !== undefined && (result.type === "invoke" || result.type === "call") && this.needPopped(result, popped)) {
			return
		}

		switch (result.type) {
			case "suspend":
				this.suspended = { decode: result.decode, request: result.request, ret, index }
				this.nextCheck = 0

				return
			case "invoke": {
				const args: StackValue[] = [...result.args]

				if (result.assign === undefined) {
					this.dispatchGet(result.target, result.name, args, result.names, ret, index, popped)
				} else {
					// The result goes below any frame the assignment pushes.
					this.deliver(EMPTY, ret, index)
					this.dispatchAssign(
						result.target,
						result.name,
						args,
						result.names,
						result.assign.value,
						result.assign.set ? STORE_SET : STORE_LET
					)
				}

				return
			}
			case "call": {
				const proc = this.program.procedures[result.procedure]

				if (proc === undefined || this.program.modules[proc.module]?.kind !== "standard") {
					internal("Invalid procedure call")
				}

				this.callProcedure(result.procedure, undefined, [...result.args], undefined, ret, index, true)

				return
			}
			default:
				this.uncounted(result)
				this.deliver(result, ret, index)
		}
	}

	// Notes an array or Type about to go on the operand stack that does not count the instances in it (heldAt).
	private uncounted(value: MacroValue): void {
		if (value.type === "udt" ? this.udtHolds(value.udt) : value.type === "array" && this.mayHold(value.element)) {
			this.returned.set(value as MacroArray | MacroUdtValue, null)
			this.returnedUsed = true
		}
	}

	// Between two instructions with nothing on the operand stack no entry of returned is needed any more: a store and an
	// argument copy the value. A weak map keeps the room for all it ever held between two collections, megabytes in a
	// loop over calls that return arrays, which the heap ledger does not count. When the stack is in use the next
	// instructions are tried too, as a loop may be at the same point at every check.
	private forgetReturned(): void {
		if (this.sp === 0) {
			this.returned = new WeakMap()
			this.returnedUsed = false
			this.returnedTries = 0
		} else if (this.returnedTries < RETURNED_TRIES) {
			this.returnedTries++
			this.nextCheck = this.instructions + 1
		} else {
			this.returnedTries = 0
		}
	}

	// value read out of container: what does not count its instances does not count those of an array or Type in it.
	private takenFrom(container: MacroArray | MacroUdtValue | MacroInstance, value: MacroValue): MacroValue {
		if (
			(value.type === "array" || value.type === "udt") &&
			(container.type === "object" ? container.refs <= 0 : this.returned.has(container))
		) {
			this.uncounted(value)
		}

		return value
	}

	// Whether a variable of type desc, or an element of it, may hold class instances.
	private mayHold(desc: MacroTypeDesc): boolean {
		return desc.base === "udt" ? this.udtHolds(this.program.udts[desc.udt] ?? internal("Invalid Type")) : !isScalarBase(desc)
	}

	private udtHolds(udt: MacroUdtValue["udt"]): boolean {
		let holds = this.holders.get(udt)

		if (holds === undefined) {
			// For a Type that contains itself.
			this.holders.set(udt, false)
			holds = udt.members.some(member => this.mayHold(this.typeDesc(member.type)))
			this.holders.set(udt, holds)
		}

		return holds
	}

	private deliver(value: MacroValue, ret: Ret, index: number): void {
		if (typeof ret === "object") {
			this.stack[ret.at] = value
			this.indexResult(ret)

			return
		}

		switch (ret) {
			case RET_PUSH:
				this.push(value)
				break
			case RET_PATCH:
				this.stack[index] = value
				break
			default:
				this.dropped(value)
		}
	}

	// The arguments waiting on the operand stack index the value below them, or select what the value above them is
	// assigned to. An object given for a number is replaced by its default value first, as INDEX_GET does.
	private indexResult(indexed: IndexedResult): void {
		const { argc, names, mode, ret, index } = indexed
		const first = this.sp - argc - (mode === undefined ? 0 : 1)
		const target = deref(this.stack[first - 1] ?? internal("Stack underflow"))
		const waiting = this.stack.slice(first, first + argc)
		const object =
			target.type === "array"
				? waiting.findIndex(arg => deref(arg).type === "object")
				: this.objectForScalar(this.memberProc(target, "", argc, mode), waiting, names)

		if (object >= 0) {
			this.dispatchGet(deref(waiting[object]!), "", [], undefined, { ...indexed, at: first + object }, 0)

			return
		}

		const assigned = mode === undefined ? undefined : this.popValue()
		const args = this.popArgs(argc)

		this.pop()

		if (mode === undefined || assigned === undefined) {
			this.indexValue(target, args, names, ret, index)

			return
		}

		if (argc === 0 && target.type !== "object") {
			raise(target.type === "nothing" ? 91 : 438)
		}

		// Counted for the assignment, which releases the element it replaces.
		this.retain(target)

		try {
			this.indexAssign(target, args, names, assigned, mode)
		} finally {
			this.release(target)
		}
	}

	// A value nothing holds any more: a fresh instance whose count never rose is settled like one whose count dropped.
	private dropped(value: MacroValue): void {
		if (value.type === "object" && value.kind === "instance" && value.refs <= 0 && !value.terminated) {
			this.enqueue(value)
		}
	}

	// Calls procedure index with args. late: args are positional then named by names (a late-bound call); otherwise
	// they are already in parameter order (OP.CALL).
	private callProcedure(
		index: number,
		me: MacroInstance | undefined,
		args: readonly StackValue[],
		names: MacroArgNames,
		ret: Ret,
		retIndex: number,
		late = false
	): void {
		const error = callTargetError(this.program, index)

		if (error !== undefined) {
			terminate("compileError", error.message)
		}

		const proc = this.program.procedures[index] ?? internal("Invalid procedure")

		if (this.frames.length >= this.limits.callDepth) {
			raise(28)
		}

		const module = this.program.modules[proc.module] ?? internal("Invalid module")

		this.ledger.charge(slotsCost(proc.slots.length) + MACRO_LEDGER_COSTS.objectEntry)

		const descs = this.slotDescs(proc)
		const slots = this.bindArguments(proc, descs, args, names, late)
		const caller = this.frame

		if (caller !== undefined) {
			caller.callPc = this.at
		}

		if (me !== undefined) {
			me.refs++
		}

		const frame: Frame = {
			proc,
			code: proc.code,
			module,
			slots,
			descs,
			me,
			scalar: module.compareText ? MACRO_SCALAR_TEXT : MACRO_SCALAR_BINARY,
			base: this.sp,
			ret,
			retIndex,
			pc: 0,
			callPc: 0,
			onError: HANDLER_NONE,
			handler: 0,
			handling: false,
			errorPc: 0,
			held: undefined
		}

		this.frames.push(frame)
		this.frame = frame
	}

	private bindArguments(
		proc: MacroProcedure,
		descs: readonly MacroTypeDesc[],
		args: readonly StackValue[],
		names: MacroArgNames,
		late: boolean
	): MacroSlotValue[] {
		const params = proc.params
		const last = params[params.length - 1]
		const paramArray = last?.paramArray === true
		const fixed = paramArray ? params.length - 1 : params.length
		const bound: (StackValue | undefined)[] = Array.from({ length: fixed }, (): StackValue | undefined => undefined)
		const extras: StackValue[] = []

		if (late) {
			for (let i = 0; i < args.length; i++) {
				const name = names?.[i]
				const arg = args[i]!

				if (name === undefined) {
					if (i < fixed) {
						bound[i] = arg
					} else if (paramArray) {
						extras.push(arg)
					} else {
						raise(450)
					}

					continue
				}

				const at = params.findIndex(p => p.key === name && !p.paramArray)

				if (at < 0 || bound[at] !== undefined) {
					raise(448)
				}

				bound[at] = arg
			}
		} else {
			for (let i = 0; i < args.length; i++) {
				if (i < fixed) {
					bound[i] = args[i]
				} else if (paramArray) {
					extras.push(args[i]!)
				} else {
					raise(450)
				}
			}
		}

		const slots = new Array<MacroSlotValue>(proc.slots.length)

		for (let i = 0; i < fixed; i++) {
			const param = params[i]!
			const desc = descs[i] ?? this.variantDesc
			const byRef = proc.slots[i]?.byRef === true
			const arg = bound[i]

			if (arg === undefined || arg.type === "missing") {
				if (!param.optional) {
					raise(449)
				}

				const fallback = param.defaultValue >= 0 ? this.program.constants[param.defaultValue] : undefined
				const value =
					fallback !== undefined
						? this.coerce(desc, STORE_ANY, fallback)
						: desc.base === "variant" && desc.array === "none"
							? MISSING
							: this.defaultOf(desc)

				this.retain(value)
				slots[i] = byRef ? this.cell(value, desc) : value

				continue
			}

			if (byRef) {
				if (arg.type === "ref" && ((desc.base === "variant" && desc.array === "none") || sameDesc(arg.desc, desc))) {
					// The cell of an expression belongs to the frame it was made for.
					slots[i] = arg.cell === true ? { type: "ref", store: arg.store, index: arg.index, desc: arg.desc } : arg

					continue
				}

				const value = this.coerce(desc, STORE_ANY, deref(arg))

				this.retain(value)
				slots[i] = this.cell(value, desc)

				continue
			}

			const value = this.coerce(desc, STORE_ANY, deref(arg))

			this.retain(value)
			slots[i] = value
		}

		if (paramArray) {
			const array = this.newArray([[0, extras.length - 1]])

			for (let i = 0; i < extras.length; i++) {
				const value = this.coerce(this.variantDesc, STORE_ANY, deref(extras[i]!))

				array.data[i] = value
			}

			this.retain(array)
			slots[fixed] = array
		}

		for (let i = params.length; i < slots.length; i++) {
			const slot = proc.slots[i]!

			slots[i] = slot.kind === "temp" ? EMPTY : this.defaultOf(descs[i] ?? this.variantDesc)
		}

		return slots
	}

	// A temporary ByRef cell (an expression passed to a ByRef parameter).
	private cell(value: MacroValue, desc: MacroTypeDesc): MacroRef {
		return { type: "ref", store: [value], index: 0, desc, cell: true }
	}

	// Releases a frame's variables and Me and pops it.
	private popFrame(frame: Frame): void {
		for (const slot of frame.slots) {
			if (slot.type === "ref") {
				// A temporary cell's value lives as long as the frame.
				if (slot.cell === true) {
					const value = slot.store[0]

					if (value !== undefined && value.type !== "ref" && value.type !== "enumerator") {
						this.release(value)
					}
				}
			} else {
				this.discard(slot)
			}
		}

		if (frame.me !== undefined) {
			this.release(frame.me)
		}

		this.truncate(frame.base)
		this.frames.pop()

		const next = this.frames[this.frames.length - 1]

		this.frame = next
		this.unscan(next?.base ?? 0)

		// It may take from its operand stack what kept these.
		if (next?.held !== undefined) {
			for (const instance of next.held) {
				this.pending.push(instance)
			}

			next.held = undefined
		}
	}

	private returnFrom(frame: Frame): void {
		const value = frame.proc.returnSlot >= 0 ? asValue(frame.slots[frame.proc.returnSlot]) : EMPTY

		if (frame.onError !== HANDLER_NONE || frame.handling) {
			this.errState.clear()
		}

		// The returned value outlives the frame: keep its count up while the frame's variables are released. An instance
		// nothing else counts is then settled once the operand stack no longer holds it.
		this.retain(value)
		this.popFrame(frame)

		this.release(value)
		this.uncounted(value)

		if (typeof frame.ret === "object") {
			// An error in what follows belongs to the caller's statement.
			this.at = this.frame?.callPc ?? 0
			this.deliver(value, frame.ret, 0)

			return
		}

		switch (frame.ret) {
			case RET_PUSH:
				this.push(value)
				break
			case RET_PATCH:
				this.stack[frame.retIndex] = value
				break
			default:
				break
		}

		if (this.frames.length === 0) {
			this.afterLastFrame()
		}
	}

	// The entry procedure has returned: pending Class_Terminate calls run, then the run is done.
	private afterLastFrame(): void {
		if (!this.startPending()) {
			this.finish("done", undefined)
		}
	}

	// Settles the pending instances whose count is still zero, last one first: the fields of one without Class_Terminate
	// are released, the first one with it has it started (true). One that a calling frame's operand stack holds is kept
	// until that frame runs again.
	private startPending(): boolean {
		for (let instance = this.pending.pop(); instance !== undefined; instance = this.pending.pop()) {
			if (instance.refs > 0 || instance.terminated) {
				continue
			}

			const at = this.heldAt(instance)

			if (at >= 0) {
				const owner = this.frameAt(at)

				owner.held ??= []
				owner.held.push(instance)

				continue
			}

			instance.terminated = true

			if (instance.module.terminate >= 0) {
				this.callProcedure(instance.module.terminate, instance, [], undefined, RET_TERMINATE, 0)

				return true
			}

			for (const field of instance.fields) {
				if (holdsReferences(field)) {
					this.discard(field)
				}
			}
		}

		return false
	}

	// The index at which the operand stack, all of it the calling frames', holds instance, directly or inside an array or
	// Type a call returned, or -1. A variable's own array counts its elements, so one with a count of zero is not in it.
	// Every entry is looked at once for as long as it stays: a loop deep in a recursion does not go over the whole stack
	// each time.
	private heldAt(instance: MacroInstance): number {
		this.chargeSteps(this.sp - this.scanned)

		for (; this.scanned < this.sp; this.scanned++) {
			const value = this.stack[this.scanned]!

			if (value.type === "object") {
				if (value.kind === "instance" && !this.direct.has(value)) {
					this.direct.set(value, this.scanned)
				}
			} else if (value.type === "array" || value.type === "udt") {
				const instances = this.returned.get(value)

				if (instances !== undefined) {
					this.inside.push({ at: this.scanned, instances: instances ?? this.instancesIn(value) })
				}
			}
		}

		const at = this.direct.get(instance)

		if (at !== undefined) {
			return at
		}

		this.chargeSteps(this.inside.length)

		return this.inside.find(entry => entry.instances.has(instance))?.at ?? -1
	}

	// The calling frame whose operand stack has the entry at index: the last one that starts at or below it.
	private frameAt(index: number): Frame {
		let low = 0
		let high = this.frames.length - 1

		while (low < high) {
			const middle = (low + high + 1) >> 1

			if (this.frames[middle]!.base <= index) {
				low = middle
			} else {
				high = middle - 1
			}
		}

		return this.frames[low] ?? internal("No frame")
	}

	// The frame whose operand stack starts at height runs again: what was seen of it is forgotten.
	private unscan(height: number): void {
		while (this.scanned > height) {
			const value = this.stack[--this.scanned]!

			if (value.type === "object" && value.kind === "instance" && this.direct.get(value) === this.scanned) {
				this.direct.delete(value)
			}
		}

		while ((this.inside[this.inside.length - 1]?.at ?? -1) >= height) {
			this.inside.pop()
		}
	}

	private instancesIn(container: MacroArray | MacroUdtValue): ReadonlySet<MacroInstance> {
		const found = new Set<MacroInstance>()
		const work: MacroSlotValue[] = [container]

		for (let v = work.pop(); v !== undefined; v = work.pop()) {
			if (v.type === "object") {
				if (v.kind === "instance") {
					found.add(v)
				}
			} else if (v.type === "array" || v.type === "udt") {
				const values = v.type === "array" ? v.data : v.fields

				this.chargeSteps(values.length)

				for (const e of values) {
					if (holdsReferences(e)) {
						work.push(e)
					}
				}
			}
		}

		this.returned.set(container, found)

		return found
	}

	// -----------------------------------------------------------------------------------------------------------
	// Errors

	private raiseVba(error: MacroScalarError): void {
		const source = error instanceof MacroRaisedError && error.source !== undefined ? error.source : MACRO_ERROR_SOURCE

		this.errState.set(error.number, error.message, source)

		let frame = this.frame
		let at = this.at

		this.errorOrigin = frame === undefined ? undefined : this.location(frame, at)

		while (frame !== undefined) {
			if (!frame.handling && frame.onError === HANDLER_RESUME_NEXT) {
				this.truncate(frame.base)
				frame.pc = this.statementEnd(frame, at)

				return
			}

			if (!frame.handling && frame.onError === HANDLER_GOTO) {
				this.truncate(frame.base)
				frame.handling = true
				frame.errorPc = at
				frame.pc = frame.handler

				return
			}

			const swallowed = frame.ret === RET_TERMINATE

			this.popFrame(frame)

			if (swallowed) {
				// An error a Class_Terminate does not handle stays there.
				this.errState.clear()

				if (this.frames.length === 0) {
					this.afterLastFrame()
				}

				return
			}

			frame = this.frame
			at = frame?.callPc ?? 0
		}

		const origin = this.errorOrigin

		this.finish("error", {
			number: error.number,
			description: error.message,
			source,
			module: origin?.module ?? "",
			procedure: origin?.procedure ?? "",
			line: origin?.line ?? 0
		})
	}

	private location(frame: Frame, pc: number): { module: string; procedure: string; line: number } {
		const statements = frame.proc.statements
		const region = statementAt(statements, pc)

		return {
			module: frame.module.name,
			procedure: frame.proc.name,
			line: region >= 0 ? (statements[region * 3 + 2] ?? frame.proc.line) : frame.proc.line
		}
	}

	private statementStart(frame: Frame, pc: number): number {
		const region = statementAt(frame.proc.statements, pc)

		return region >= 0 ? (frame.proc.statements[region * 3] ?? pc) : pc
	}

	private statementEnd(frame: Frame, pc: number): number {
		const region = statementAt(frame.proc.statements, pc)

		if (region >= 0) {
			return frame.proc.statements[region * 3 + 1] ?? pc
		}

		return pc + 1 + (OP_OPERANDS[frame.code[pc] ?? 0] ?? 0)
	}

	// -----------------------------------------------------------------------------------------------------------
	// Stores

	// value stored into store[index] of declared type desc with mode, Let values already free of objects.
	private storeChecked(store: MacroSlotValue[], index: number, desc: MacroTypeDesc, value: MacroValue, mode: number): void {
		// The common case without conversion: a scalar into a Variant, or a number into a variable of its own type.
		if (mode === STORE_LET && desc.array === "none") {
			const type = value.type

			if (
				(desc.base === "variant" &&
					(type === "number" || type === "string" || type === "boolean" || type === "date" || type === "empty")) ||
				(type === "number" && value.numberType === desc.base)
			) {
				const old = store[index]

				store[index] = value

				if (
					old !== undefined &&
					(old.type === "object" || old.type === "array" || old.type === "udt" || old.type === "enumerator")
				) {
					this.discard(old)
				}

				return
			}
		}

		let m = mode

		if (m === STORE_ANY) {
			m = isObjectOrNothing(value) ? STORE_SET : STORE_LET
		}

		if (m === STORE_RAW) {
			this.assignSlot(store, index, value)

			return
		}

		if (m === STORE_LET && desc.array === "none" && (desc.base === "object" || desc.base === "class")) {
			// `r = 5` with r As Range: the default member of the object r holds.
			const current = asValue(store[index])

			if (value.type === "nothing" || current.type !== "object") {
				raise(91)
			}

			this.dispatchAssign(current, "", [], undefined, value, STORE_LET)

			return
		}

		const converted = this.coerce(desc, m, value)
		const current = store[index]

		if (converted.type === "udt" && current?.type === "udt" && current.udt === converted.udt) {
			this.retain(converted)
			this.exchange(current.fields, converted.fields)
			this.release(converted)

			return
		}

		this.assignSlot(store, index, converted)
	}

	// Swaps the values of two Type values of one Type, or of two fixed-size arrays of one declaration, down to those in
	// them: a With block over the first and references into it go on with the values of the second, a fresh copy.
	private exchange(into: MacroSlotValue[], from: MacroSlotValue[]): void {
		for (let i = 0; i < from.length; i++) {
			const held = into[i]!
			const value = from[i]!

			if (held.type === "udt" && value.type === "udt" && held.udt === value.udt) {
				this.exchange(held.fields, value.fields)
			} else if (held.type === "array" && value.type === "array" && held.fixed && value.fixed) {
				this.exchange(held.data, value.data)
			} else {
				into[i] = value
				from[i] = held
			}
		}
	}

	private assignSlot(store: MacroSlotValue[], index: number, value: MacroValue): void {
		const old = store[index]

		// An array ReDim Preserve grew in place: its elements are counted already.
		if (old === value) {
			return
		}

		store[index] = value
		this.retain(value)

		if (value.type === "array" || value.type === "udt") {
			this.returned.delete(value)
		}

		if (old !== undefined) {
			this.discard(old)
		}
	}

	// A variable's Type value put into a temporary slot (With): only the variable counts what it holds, as an assignment
	// to a field counts the new value once.
	private borrow(slots: MacroSlotValue[], index: number, value: MacroUdtValue): void {
		const old = slots[index]

		slots[index] = { type: "ref", store: [value], index: 0, desc: this.variantDesc, owner: value }

		if (old !== undefined) {
			this.discard(old)
		}
	}

	// A slot value that left its slot: a value is released, a For Each enumerator closed (it releases its snapshot);
	// a reference owns nothing.
	private discard(old: MacroSlotValue): void {
		if (old.type === "enumerator") {
			old.native?.close?.()

			if (old.kept !== undefined) {
				this.release(old.kept)
			}
		} else if (old.type !== "ref") {
			this.release(old)
		}
	}

	// value converted for a variable of type desc (Let: a copy of arrays and Types; Set: an object of a compatible
	// class).
	private coerce(desc: MacroTypeDesc, mode: number, value: MacroValue): MacroValue {
		let m = mode

		if (m === STORE_RAW) {
			return value
		}

		if (m === STORE_ANY) {
			m = isObjectOrNothing(value) ? STORE_SET : STORE_LET
		}

		if (desc.array !== "none") {
			if (m === STORE_SET || value.type !== "array" || desc.array === "fixed") {
				return raise(13)
			}

			return this.copyArray(value, this.elementDesc(desc), 0)
		}

		if (m === STORE_SET) {
			if (value.type !== "object" && value.type !== "nothing") {
				return raise(424)
			}

			if (value.type === "object" && !this.compatible(desc, value)) {
				return raise(13)
			}

			return value
		}

		switch (desc.base) {
			case "variant":
				switch (value.type) {
					case "nothing":
						return raise(91)
					case "object":
						return raise(13)
					case "array":
						return this.copyArray(value, value.element, 0)
					case "udt":
						return this.copyUdt(value, 0)
					default:
						return value
				}
			case "udt":
				if (value.type !== "udt" || this.program.udts[desc.udt] !== value.udt) {
					return raise(13)
				}

				return this.copyUdt(value, 0)
			case "object":
			case "class":
				return raise(value.type === "nothing" ? 91 : 13)
			default:
				return this.scalarTo(desc, value)
		}
	}

	// Whether an object may be Set into a variable of type desc.
	private compatible(desc: MacroTypeDesc, value: MacroObjectValue): boolean {
		switch (desc.base) {
			case "variant":
				return true
			case "object":
				if (desc.className === undefined || desc.className === "object") {
					return true
				}

				return value.kind === "native" ? value.isType(desc.className) : value.module.key === desc.className
			case "class":
				return value.kind === "instance" && (value.module.index === desc.module || value.module.implements.includes(desc.module))
			default:
				return false
		}
	}

	// A scalar Let-coerced to a scalar type (with a fixed-length string's padding).
	private scalarTo(desc: MacroTypeDesc, value: MacroValue): MacroValue {
		const scalar = this.scalarOf(value)

		if (desc.base === "variant" || desc.base === "object" || desc.base === "class" || desc.base === "udt") {
			return scalar
		}

		if (desc.base !== "string") {
			this.chargeText(scalar)
		}

		const converted = convertTo(scalar, desc.base, this.scalar)

		if (desc.base !== "string" || converted.type !== "string") {
			return converted
		}

		const length = desc.stringLength

		if (length > 0 && converted.value.length !== length) {
			const text = converted.value

			this.ledger.chargeString(length)
			// Cutting or padding reads the whole value (flattening a concatenation) and copies length characters.
			this.chargeSteps(text.length + length)

			return stringValue(text.length > length ? sliceText(text, 0, length) : detachText(text + " ".repeat(length - text.length)))
		}

		if (scalar.type !== "string") {
			this.ledger.chargeString(converted.value.length)
		}

		return converted
	}

	private copyArray(source: MacroArray, element: MacroTypeDesc, depth: number, fixed = false): MacroArray {
		if (depth > COPY_DEPTH) {
			outOfMemory()
		}

		const count = source.data.length

		checkArrayShape(count, source.dims.length)
		this.ledger.charge(arrayCost(count, source.dims.length))
		this.chargeSteps(count)

		const convert = isScalarDesc(element) && !sameDesc(element, source.element)
		const data = new Array<MacroSlotValue>(count)

		for (let i = 0; i < count; i++) {
			const e = asValue(source.data[i])

			if (convert) {
				data[i] = this.scalarTo(element, e)
			} else if (e.type === "array") {
				data[i] = this.copyArray(e, e.element, depth + 1)
			} else if (e.type === "udt") {
				data[i] = this.copyUdt(e, depth + 1)
			} else {
				data[i] = e
			}
		}

		return { type: "array", element: convert ? element : source.element, dims: source.dims.slice(), data, fixed, mark: 0 }
	}

	private copyUdt(source: MacroUdtValue, depth: number): MacroUdtValue {
		if (depth > COPY_DEPTH) {
			outOfMemory()
		}

		this.ledger.charge(objectCost(source.fields.length))

		const fields = source.fields.map(field => {
			const e = asValue(field)

			return e.type === "array" ? this.copyArray(e, e.element, depth + 1, e.fixed) : e.type === "udt" ? this.copyUdt(e, depth + 1) : e
		})

		return { type: "udt", udt: source.udt, fields, mark: 0 }
	}

	// -----------------------------------------------------------------------------------------------------------
	// Member access

	private procMembersOf(module: MacroModuleCode): ReadonlyMap<string, ProcMember> {
		let members = this.procMembers.get(module.index)

		if (members === undefined) {
			const map = new Map<string, ProcMember>()

			for (const index of module.procedures) {
				const proc = this.program.procedures[index]

				if (proc === undefined) {
					continue
				}

				let entry = map.get(proc.key)

				if (entry === undefined) {
					entry = { method: -1, get: -1, let: -1, set: -1 }
					map.set(proc.key, entry)
				}

				switch (proc.kind) {
					case "propertyGet":
						entry.get = index
						break
					case "propertyLet":
						entry.let = index
						break
					case "propertySet":
						entry.set = index
						break
					default:
						entry.method = index
				}
			}

			members = map
			this.procMembers.set(module.index, members)
		}

		return members
	}

	// The member of an instance by key: a public member, or an implementation of an interface it Implements
	// (`IFoo_Bar` for `Bar` of IFoo).
	private memberOf(
		module: MacroModuleCode,
		key: string
	): { field: number; method: number; get: number; let: number; set: number } | undefined {
		const member = module.members.get(key)

		if (member !== undefined) {
			return member
		}

		for (const iface of module.implements) {
			const ifaceModule = this.program.modules[iface]

			if (ifaceModule === undefined) {
				continue
			}

			const found = this.procMembersOf(module).get(`${ifaceModule.key}_${key}`)

			if (found !== undefined) {
				return { field: -1, ...found }
			}
		}

		return undefined
	}

	// A member read or call on a value (name "" the default member), its value delivered by ret. popped: see complete.
	private dispatchGet(
		target: MacroValue,
		name: string,
		args: readonly StackValue[],
		names: MacroArgNames,
		ret: Ret,
		index: number,
		popped?: readonly StackValue[]
	): void {
		switch (target.type) {
			case "object":
				if (target.kind === "instance") {
					this.instanceGet(target, name, args, names, ret, index)
				} else {
					this.complete(target.member(this, name, args.map(deref), names), ret, index, popped)
				}

				return
			case "udt": {
				const at = target.udt.index.get(name)

				if (at === undefined) {
					raise(438)
				}

				this.indexValue(this.takenFrom(target, asValue(target.fields[at])), args, names, ret, index)

				return
			}
			case "nothing":
				return raise(91)
			default:
				return raise(424)
		}
	}

	private instanceGet(
		instance: MacroInstance,
		name: string,
		args: readonly StackValue[],
		names: MacroArgNames,
		ret: Ret,
		index: number
	): void {
		const key = name === "" ? instance.module.defaultMember : name

		if (key === undefined) {
			raise(438)
		}

		const member = this.memberOf(instance.module, key)

		if (member === undefined) {
			const host = name === "" ? undefined : this.documentObject(instance)

			if (host === undefined) {
				raise(438)
			}

			this.dispatchGet(host, name, args, names, ret, index)

			return
		}

		if (member.field >= 0) {
			this.indexValue(this.takenFrom(instance, asValue(instance.fields[member.field])), args, names, ret, index)

			return
		}

		const proc = member.method >= 0 ? member.method : member.get

		if (proc < 0) {
			raise(451)
		}

		// A discarded call has no result to index: the arguments are too many.
		if (ret !== RET_DISCARD && this.indexesMember(member, args.length, undefined)) {
			this.callIndexed(proc, instance, args, names, undefined, undefined, ret, index)

			return
		}

		this.callProcedure(proc, instance, args, names, ret, index, true)
	}

	// Whether argc arguments of a member of an instance go to what its Function or Property Get without parameters
	// returns, for a read or (setter given, -1 for none) an assignment that no setter with parameters takes.
	private indexesMember(member: Omit<ProcMember, "let" | "set">, argc: number, setter: number | undefined): boolean {
		if (argc === 0 || (setter !== undefined && setter >= 0 && this.program.procedures[setter]?.params.length !== 1)) {
			return false
		}

		const proc = this.program.procedures[member.method >= 0 ? member.method : member.get]

		return proc !== undefined && indexesResult(proc.kind, proc.params, this.program.types[proc.returnType])
	}

	// Calls procedure index of instance without arguments; its result then takes args, and value when mode is that of an
	// assignment. They wait on the operand stack, which counts them and drops them with an error.
	private callIndexed(
		index: number,
		instance: MacroInstance,
		args: readonly StackValue[],
		names: MacroArgNames,
		mode: number | undefined,
		value: MacroValue | undefined,
		ret: Ret,
		retIndex: number
	): void {
		const at = this.sp

		this.push(EMPTY)

		for (const arg of args) {
			this.push(arg)
		}

		if (value !== undefined) {
			this.push(value)
		}

		this.callProcedure(index, instance, [], undefined, { at, argc: args.length, names, mode, ret, index: retIndex }, 0)
	}

	// The host object a document module's instance stands for (MacroVmOptions.documentObject), or undefined.
	private documentObject(instance: MacroInstance): MacroObjectValue | undefined {
		return instance.module.kind === "document" ? this.documentObjects?.(instance.module) : undefined
	}

	// value(args): the value itself without arguments, an array element, or the default member of an object.
	private indexValue(value: MacroValue, args: readonly StackValue[], names: MacroArgNames, ret: Ret, index: number): void {
		if (args.length === 0) {
			this.deliver(value, ret, index)

			return
		}

		if (value.type === "array") {
			if (names !== undefined && names.some(n => n !== undefined)) {
				raise(446)
			}

			const position = flatIndex(
				value,
				args.map(a => this.indexNumber(deref(a)))
			)

			if (position < 0) {
				raise(9)
			}

			this.deliver(this.takenFrom(value, asValue(value.data[position])), ret, index)

			return
		}

		if (value.type === "object") {
			this.dispatchGet(value, "", args, names, ret, index)

			return
		}

		raise(value.type === "nothing" ? 91 : 13)
	}

	// An array index: a number rounded half to even, within Long.
	private indexNumber(value: MacroValue): number {
		const scalar = this.scalarOf(value)

		if (scalar.type === "null") {
			return raise(94)
		}

		this.chargeText(scalar)

		const number = roundHalfEven(numericOf(scalar).value)

		if (number < -2_147_483_648 || number > 2_147_483_647) {
			return raise(6)
		}

		return number
	}

	// A member Let, Set or raw store on a value (name "" the default member). A property procedure runs with
	// RET_DISCARD.
	private dispatchAssign(
		target: MacroValue,
		name: string,
		args: readonly StackValue[],
		names: MacroArgNames,
		value: MacroValue,
		mode: number
	): void {
		const set = mode === STORE_SET || (mode === STORE_ANY && isObjectOrNothing(value))

		switch (target.type) {
			case "object":
				if (target.kind === "instance") {
					this.instanceAssign(target, name, args, names, value, mode, set)
				} else {
					this.complete(target.assign(this, name, args.map(deref), names, value, set), RET_DISCARD, 0)
				}

				return
			case "udt": {
				const at = target.udt.index.get(name)
				const member = at === undefined ? undefined : target.udt.members[at]

				if (at === undefined || member === undefined) {
					raise(438)
				}

				if (args.length === 0) {
					this.storeChecked(target.fields, at, this.typeDesc(member.type), value, mode)
				} else {
					this.indexAssign(asValue(target.fields[at]), args, names, value, mode)
				}

				return
			}
			case "nothing":
				return raise(91)
			default:
				return raise(424)
		}
	}

	private instanceAssign(
		instance: MacroInstance,
		name: string,
		args: readonly StackValue[],
		names: MacroArgNames,
		value: MacroValue,
		mode: number,
		set: boolean
	): void {
		const key = name === "" ? instance.module.defaultMember : name

		if (key === undefined) {
			raise(438)
		}

		const member = this.memberOf(instance.module, key)

		if (member === undefined) {
			const host = name === "" ? undefined : this.documentObject(instance)

			if (host === undefined) {
				raise(438)
			}

			this.dispatchAssign(host, name, args, names, value, mode)

			return
		}

		if (member.field >= 0) {
			if (args.length === 0) {
				const desc = this.moduleDescs[instance.module.index]?.[member.field] ?? this.variantDesc

				this.storeChecked(instance.fields, member.field, desc, value, mode)
			} else {
				this.indexAssign(asValue(instance.fields[member.field]), args, names, value, mode)
			}

			return
		}

		// STORE_ANY (StarBasic's store without Set) gives an object to Property Let when there is no Property Set, as
		// LibreOffice does.
		const proc = set ? (member.set < 0 && mode === STORE_ANY ? member.let : member.set) : member.let

		if (this.indexesMember(member, args.length, proc)) {
			this.callIndexed(member.method >= 0 ? member.method : member.get, instance, args, names, mode, value, RET_DISCARD, 0)

			return
		}

		if (proc < 0) {
			raise(member.get >= 0 ? 451 : 438)
		}

		// The assigned value is the procedure's last parameter, whatever named arguments come before it.
		const target = this.program.procedures[proc]
		const valueKey = target?.params[target.params.length - 1]?.key
		const allNames = names === undefined && valueKey === undefined ? undefined : [...(names ?? args.map(() => undefined)), valueKey]

		this.callProcedure(proc, instance, [...args, value], allNames, RET_DISCARD, 0, true)
	}

	// target(args) = value: an array element, or the default member of an object.
	private indexAssign(target: MacroValue, args: readonly StackValue[], names: MacroArgNames, value: MacroValue, mode: number): void {
		if (target.type === "array") {
			const position = flatIndex(
				target,
				args.map(a => this.indexNumber(deref(a)))
			)

			if (position < 0) {
				raise(9)
			}

			this.storeChecked(target.data, position, target.element, value, mode)

			return
		}

		if (target.type === "object") {
			this.dispatchAssign(target, "", args, names, value, mode)

			return
		}

		raise(target.type === "nothing" ? 91 : 13)
	}

	// -----------------------------------------------------------------------------------------------------------
	// Objects

	private createInstance(module: MacroModuleCode, ret: number): MacroInstance {
		const instance = this.newInstance(module)

		this.deliver(instance, ret, 0)

		if (module.initialize >= 0) {
			this.callProcedure(module.initialize, instance, [], undefined, RET_DISCARD, 0)
		}

		return instance
	}

	private newObject(name: string): MacroNativeObject {
		const factory = this.classes.get(name)

		if (factory !== undefined) {
			const object = factory(this)

			this.ledger.charge(MACRO_LEDGER_COSTS.objectEntry)

			return object
		}

		if (MACRO_CREATABLE_CLASSES.has(name)) {
			return raise(429)
		}

		return this.refuse("com", name)
	}

	// A `Dim x As New T` variable read while it holds Nothing: a new T is stored into it and pushed.
	private autoNew(store: MacroSlotValue[], index: number, desc: MacroTypeDesc): boolean {
		const value = this.createAutoNew(store, index, desc)

		if (value === undefined) {
			return false
		}

		this.push(value)

		if (value instanceof MacroInstance && value.module.initialize >= 0) {
			this.callProcedure(value.module.initialize, value, [], undefined, RET_DISCARD, 0)
		}

		return true
	}

	// The new T of a `Dim x As New T` slot holding Nothing, stored into the slot, or undefined when desc is not As New.
	// A class instance's Class_Initialize is the caller's to start.
	private createAutoNew(store: MacroSlotValue[], index: number, desc: MacroTypeDesc): MacroObjectValue | undefined {
		if (!desc.autoNew || desc.array !== "none") {
			return undefined
		}

		if (desc.base === "class") {
			const instance = this.newInstance(this.program.modules[desc.module] ?? internal("Invalid module"))

			this.assignSlot(store, index, instance)

			return instance
		}

		if (desc.base === "object" && desc.className !== undefined) {
			const object = this.newObject(desc.className)

			this.assignSlot(store, index, object)

			return object
		}

		return undefined
	}

	// `Dim x As New T` variables among the count arguments from stack index from that the callee gets as values (a
	// native, a library or host object, or a ByVal, ParamArray or differently typed ByRef parameter of procedure proc,
	// -1 for none): each still holding Nothing is created in place first, as referencing it does in VBA, so the callee
	// never gets Nothing. A ByRef parameter of its type gets the variable itself and creates it on first use. True when
	// a Class_Initialize was started: the instruction runs again once it returns.
	private needInstances(from: number, count: number, proc: number, names: MacroArgNames): boolean {
		for (let i = 0; i < count; i++) {
			const entry = this.stack[from + i]

			if (!isPendingInstance(entry) || (proc >= 0 && !this.bindsValue(proc, i, names, entry))) {
				continue
			}

			const value = this.createAutoNew(entry.store, entry.index, entry.desc)

			if (value instanceof MacroInstance && value.module.initialize >= 0) {
				const frame = this.frame ?? internal("No frame")

				frame.pc = this.at
				this.callProcedure(value.module.initialize, value, [], undefined, RET_DISCARD, 0)

				return true
			}
		}

		return false
	}

	// The position of the parameter argument i (named by names, or positional) is bound to, -1 for an unknown name.
	private paramAt(proc: MacroProcedure, i: number, names: MacroArgNames): number {
		const name = names?.[i]

		return name === undefined ? i : proc.params.findIndex(p => p.key === name && !p.paramArray)
	}

	// Whether argument i (named by names, or positional) of a call of procedure index reaches it as a value: bound to a
	// ByVal or ParamArray parameter, or to a ByRef parameter of another type (which gets a converted copy).
	private bindsValue(index: number, i: number, names: MacroArgNames, arg: MacroRef): boolean {
		const proc = this.program.procedures[index]

		if (proc === undefined || callTargetError(this.program, index) !== undefined) {
			return false
		}

		const at = this.paramAt(proc, i, names)
		const param = proc.params[at]

		if (param === undefined || param.paramArray) {
			return at >= 0
		}

		if (proc.slots[at]?.byRef !== true) {
			return true
		}

		const desc = this.slotDescs(proc)[at] ?? this.variantDesc

		return !((desc.base === "variant" && desc.array === "none") || sameDesc(arg.desc, desc))
	}

	// The first of args that is an object bound to a parameter of a scalar type of procedure index (-1 for none), which
	// takes its default value; -1 when there is none. A ByRef parameter gets a converted copy.
	private objectForScalar(index: number, args: readonly StackValue[], names: MacroArgNames): number {
		const proc = this.program.procedures[index]

		if (proc === undefined || callTargetError(this.program, index) !== undefined) {
			return -1
		}

		const descs = this.slotDescs(proc)

		return args.findIndex((arg, i) => {
			const at = this.paramAt(proc, i, names)
			const desc = at >= 0 && at < proc.params.length ? descs[at] : undefined

			return desc !== undefined && isScalarDesc(desc) && deref(arg).type === "object"
		})
	}

	// What the count arguments above the target of a member call or store (mode undefined for a call) at stack index at
	// need before they are popped, named by namesIndex (an index into the program's names) or by names: needInstances,
	// and the default value of an object given to a scalar parameter. Only an object target takes them: an array's
	// indices are numbers. True when a call was started: the instruction runs again.
	private needMemberArgs(at: number, count: number, name: string, names: number | MacroArgNames, mode: number | undefined): boolean {
		const target = deref(this.stack[at] ?? internal("Stack underflow"))

		if (target.type !== "object") {
			return false
		}

		let pending = false
		let objects = false

		for (let i = at + 1; i <= at + count; i++) {
			const entry = this.stack[i]

			pending ||= isPendingInstance(entry)
			objects ||= entry !== undefined && deref(entry).type === "object"
		}

		if (!pending && (!objects || target.kind !== "instance")) {
			return false
		}

		const argNames = typeof names === "number" ? this.argNames(names) : names
		const proc = this.memberProc(target, name, count, mode)

		if (pending && this.needInstances(at + 1, count, proc, argNames)) {
			return true
		}

		const object = proc < 0 ? -1 : this.objectForScalar(proc, this.stack.slice(at + 1, at + 1 + count), argNames)

		return object >= 0 && this.needValue(at + 1 + object)
	}

	// The same for the call a native returned (CallByName, Application.Run), whose arguments are off the operand stack:
	// popped goes back on it, and the instruction runs again with the object's default value in its place.
	private needPopped(result: MacroInvoke | MacroProcedureCall, popped: readonly StackValue[]): boolean {
		const invoke = result.type === "invoke" ? result : undefined
		const assign = invoke?.assign
		const values = assign === undefined ? result.args : [...result.args, assign.value]
		const mode = assign === undefined ? undefined : assign.set ? STORE_SET : STORE_LET
		const proc = result.type === "call" ? result.procedure : this.memberProc(result.target, result.name, result.args.length, mode)
		let object = this.objectForScalar(proc, result.args, invoke?.names)

		if (object < 0 && mode === STORE_LET && invoke !== undefined && assign?.value.type === "object") {
			object = this.letsValue(invoke.target, invoke.name, result.args.length) ? result.args.length : -1
		}

		const value = values[object]

		if (value === undefined) {
			return false
		}

		// The native's arguments end with the call's: the same object among them, counted from the end.
		let later = values.filter((v, i) => i > object && v === value).length
		let at = popped.length - 1

		while (at >= 0 && (deref(popped[at]!) !== value || later-- > 0)) {
			at--
		}

		if (at < 0) {
			return false
		}

		const base = this.sp

		for (const entry of popped) {
			this.push(entry)
		}

		return this.needValue(base + at)
	}

	// The procedure a member call or store with argc arguments on target runs with them (see needInstances): a class
	// instance's method or property procedure, or -1 when the arguments go to a native, library or host object (or to a
	// field's or a parameterless member's value).
	private memberProc(target: MacroValue, name: string, argc: number, mode: number | undefined): number {
		if (!(target instanceof MacroInstance)) {
			return -1
		}

		const key = name === "" ? target.module.defaultMember : name
		const member = key === undefined ? undefined : this.memberOf(target.module, key)

		if (member === undefined || member.field >= 0) {
			return -1
		}

		if (mode === undefined) {
			return this.indexesMember(member, argc, undefined) ? -1 : member.method >= 0 ? member.method : member.get
		}

		const setter = mode === STORE_SET ? (member.set >= 0 ? member.set : member.let) : member.let >= 0 ? member.let : member.set

		return this.indexesMember(member, argc, setter) ? -1 : setter
	}

	// Whether an object assigned with Let to a member of target with argc arguments is replaced by its default value: for a
	// field, the result of a parameterless member and a Property Let whose value is of a scalar type. Any other Property
	// Let gets the object, and a host object converts it itself.
	private letsValue(target: MacroValue, name: string, argc: number): boolean {
		const key = target instanceof MacroInstance && name === "" ? target.module.defaultMember : name
		const member = target instanceof MacroInstance && key !== undefined ? this.memberOf(target.module, key) : undefined

		if (member === undefined) {
			return false
		}

		if (member.field >= 0 || this.indexesMember(member, argc, member.let)) {
			return true
		}

		const proc = this.program.procedures[member.let]
		const desc =
			proc === undefined || callTargetError(this.program, member.let) !== undefined
				? undefined
				: this.slotDescs(proc)[proc.params.length - 1]

		return desc !== undefined && isScalarDesc(desc)
	}

	private predeclaredInstance(index: number): void {
		const existing = this.predeclared[index]

		if (existing !== undefined) {
			this.push(existing)

			return
		}

		const instance = this.createPredeclared(index)

		this.push(instance)
		this.initializePredeclared(instance)
	}

	// A module's predeclared instance, made on first use: the project holds it until End.
	private createPredeclared(index: number): MacroInstance {
		const module = this.program.modules[index] ?? internal("Invalid module")
		const instance = this.newInstance(module)

		instance.refs++
		this.predeclared[index] = instance

		return instance
	}

	// Class_Initialize of a predeclared instance just made: runs before the frame below it continues.
	private initializePredeclared(instance: MacroInstance): void {
		if (instance.module.initialize >= 0) {
			this.callProcedure(instance.module.initialize, instance, [], undefined, RET_DISCARD, 0)
		}
	}

	// -----------------------------------------------------------------------------------------------------------
	// Debug.Print

	private print(text: string): void {
		if (this.outputTruncated || text.length === 0) {
			return
		}

		const room = Math.floor(this.limits.debugPrintBytes / MACRO_UTF16_UNIT_BYTES) - this.outputChars

		// Cutting or keeping the text flattens it (the kept part is flattened again when the output is joined).
		this.chargeSteps(text.length)

		const kept = text.length > room ? sliceText(text, 0, Math.max(0, room)) : text

		if (kept.length < text.length) {
			this.outputTruncated = true
		}

		if (kept.length === 0) {
			return
		}

		this.ledger.charge(OUTPUT_PIECE_BYTES + MACRO_LEDGER_COSTS.stringPerChar * kept.length)
		this.outputTail.push(kept)
		this.outputChars += kept.length

		this.outputTailChars += kept.length

		if (this.outputTail.length >= OUTPUT_TAIL_PIECES) {
			// The joined run is a new string beside its pieces until the next recount: charged before it is made.
			this.chargeSteps(this.outputTailChars)
			this.ledger.charge(OUTPUT_PIECE_BYTES + MACRO_LEDGER_COSTS.stringPerChar * this.outputTailChars)
			this.output.push(this.outputTail.join(""))
			this.outputTail = []
			this.outputTailChars = 0
		}

		const newline = kept.lastIndexOf("\n")

		this.column = newline < 0 ? this.column + kept.length : kept.length - newline - 1
	}

	// -----------------------------------------------------------------------------------------------------------
	// The loop

	private periodic(): MacroStep | undefined {
		if (this.result !== undefined) {
			return { kind: "done", result: this.result }
		}

		this.nextCheck = this.instructions + CHECK_INTERVAL

		if (this.stopReason !== undefined) {
			return terminate(this.stopReason, "This macro was stopped")
		}

		if (this.suspended !== undefined) {
			return { kind: "host", request: this.suspended.request }
		}

		if (this.returnedUsed) {
			this.forgetReturned()
		}

		if (this.instructions > this.limits.instructions) {
			return terminate("instructions", "This macro was stopped: it ran too long")
		}

		const now = this.clock()

		if (this.busy + (now - this.stepStart) > this.limits.busyMs) {
			return terminate("busy", "This macro was stopped: it ran too long")
		}

		if (this.yieldRequested || now - this.stepStart >= this.limits.sliceMs || this.instructions >= this.sliceEnd) {
			this.yieldRequested = false

			return { kind: "yield" }
		}

		return undefined
	}

	private loop(): MacroStep {
		const program = this.program
		const constants = program.constants
		const ledger = this.ledger

		for (;;) {
			if (this.instructions >= this.nextCheck) {
				const step = this.periodic()

				if (step !== undefined) {
					return step
				}
			}

			const frame = this.frame ?? internal("No frame")

			if (this.pending.length !== 0 && this.sp === frame.base && frame.ret !== RET_TERMINATE && this.startPending()) {
				continue
			}

			const code = frame.code
			const pc = frame.pc
			const op = code[pc] ?? internal("Invalid program counter")
			const a = code[pc + 1] ?? 0
			const b = code[pc + 2] ?? 0
			const c = code[pc + 3] ?? 0
			const d = code[pc + 4] ?? 0

			this.at = pc
			frame.pc = pc + 1 + (OP_OPERANDS[op] ?? 0)
			this.instructions++
			ledger.inFlight = 0

			switch (op) {
				case OP.CONST:
					this.push(constants[a] ?? internal("Invalid constant"))
					break
				case OP.MISSING:
					this.push(MISSING)
					break
				case OP.POP:
					this.dropped(this.popValue())
					break
				case OP.LOAD_LOCAL: {
					const slot = frame.slots[a]
					const value = slot?.type === "ref" ? deref(slot) : asValue(slot)

					if (value.type === "nothing" && this.autoNew(frame.slots, a, frame.descs[a] ?? this.variantDesc)) {
						break
					}

					this.push(value)
					break
				}
				case OP.STORE_LOCAL: {
					if (b === STORE_LET && this.needValue(this.sp - 1)) {
						break
					}

					const value = this.popValue()

					if (b === STORE_RAW && value.type === "udt" && !this.returned.has(value)) {
						this.borrow(frame.slots, a, value)
					} else {
						this.storeChecked(frame.slots, a, frame.descs[a] ?? this.variantDesc, value, b)
					}

					break
				}
				case OP.REF_LOCAL: {
					const slot = frame.slots[a]

					this.push(
						slot?.type === "ref"
							? slot
							: { type: "ref", store: frame.slots, index: a, desc: frame.descs[a] ?? this.variantDesc }
					)
					break
				}
				case OP.LOAD_BYREF: {
					const ref = frame.slots[a]

					if (ref?.type !== "ref") {
						internal("Invalid ByRef slot")
					}

					const value = asValue(ref.store[ref.index])

					if (value.type === "nothing" && this.autoNew(ref.store, ref.index, ref.desc)) {
						break
					}

					this.push(value)
					break
				}
				case OP.STORE_BYREF: {
					const ref = frame.slots[a]

					if (ref?.type !== "ref") {
						internal("Invalid ByRef slot")
					}

					if (b === STORE_LET && this.needValue(this.sp - 1)) {
						break
					}

					this.storeChecked(ref.store, ref.index, ref.desc, this.popValue(), b)
					break
				}
				case OP.CLEAR_LOCAL: {
					const old = frame.slots[a]

					frame.slots[a] = EMPTY

					if (old !== undefined) {
						this.discard(old)
					}

					break
				}
				case OP.LOAD_MODULE: {
					const store = this.storage[a] ?? internal("Invalid module")
					const value = asValue(store[b])

					if (value.type === "nothing" && this.autoNew(store, b, this.moduleDescs[a]?.[b] ?? this.variantDesc)) {
						break
					}

					this.push(value)
					break
				}
				case OP.STORE_MODULE:
					if (c === STORE_LET && this.needValue(this.sp - 1)) {
						break
					}

					this.storeChecked(
						this.storage[a] ?? internal("Invalid module"),
						b,
						this.moduleDescs[a]?.[b] ?? this.variantDesc,
						this.popValue(),
						c
					)
					break
				case OP.REF_MODULE:
					this.push({
						type: "ref",
						store: this.storage[a] ?? internal("Invalid module"),
						index: b,
						desc: this.moduleDescs[a]?.[b] ?? this.variantDesc
					})
					break
				case OP.LOAD_FIELD: {
					const me = frame.me ?? internal("No Me")
					const value = asValue(me.fields[a])

					if (
						value.type === "nothing" &&
						this.autoNew(me.fields, a, this.moduleDescs[me.module.index]?.[a] ?? this.variantDesc)
					) {
						break
					}

					this.push(value)
					break
				}
				case OP.STORE_FIELD: {
					const me = frame.me ?? internal("No Me")

					if (b === STORE_LET && this.needValue(this.sp - 1)) {
						break
					}

					this.storeChecked(me.fields, a, this.moduleDescs[me.module.index]?.[a] ?? this.variantDesc, this.popValue(), b)
					break
				}
				case OP.REF_FIELD: {
					const me = frame.me ?? internal("No Me")

					this.push({ type: "ref", store: me.fields, index: a, desc: this.moduleDescs[me.module.index]?.[a] ?? this.variantDesc })
					break
				}
				case OP.LOAD_ME:
					this.push(frame.me ?? internal("No Me"))
					break
				case OP.LOAD_INSTANCE:
					this.predeclaredInstance(a)
					break
				case OP.REF_INDEX: {
					const base = this.sp - a
					const target = deref(this.stack[base - 1] ?? internal("Stack underflow"))

					if (target.type !== "array") {
						this.indexGet(a, undefined, RET_PUSH)
						break
					}

					if (this.needValues(a)) {
						break
					}

					this.pushElementRef(target, a)
					break
				}
				case OP.REF_MEMBER:
					this.refMember(program.names[a] ?? internal("Invalid name"), b, c)
					break
				case OP.CALL: {
					const proc = program.procedures[a] ?? internal("Invalid procedure")
					const descs = callTargetError(program, a) === undefined ? this.slotDescs(proc) : []
					const base = this.sp - b
					let restarted = this.needInstances(base, b, a, undefined)

					for (let i = 0; !restarted && i < b && i < descs.length && i < proc.params.length; i++) {
						const desc = descs[i]

						if (desc !== undefined && isScalarDesc(desc) && this.needValue(base + i)) {
							restarted = true
							break
						}
					}

					if (restarted) {
						break
					}

					const args = this.popArgs(b)
					const target = program.modules[proc.module]
					const me = target?.instance === true && frame.me?.module.index === proc.module ? frame.me : undefined

					this.callProcedure(a, me, args, undefined, (c & CALL_DISCARD) !== 0 ? RET_DISCARD : RET_PUSH, 0)
					break
				}
				case OP.CALL_GLOBAL:
					this.callGlobal(program.names[a] ?? internal("Invalid name"), b, c, d)
					break
				case OP.MEMBER_GET:
					this.memberGet(program.names[a] ?? internal("Invalid name"), b, c, (d & CALL_DISCARD) !== 0 ? RET_DISCARD : RET_PUSH)
					break
				case OP.INDEX_GET:
					this.indexGet(a, this.argNames(b), (c & CALL_DISCARD) !== 0 ? RET_DISCARD : RET_PUSH)
					break
				case OP.STORE_GLOBAL:
					this.storeGlobal(program.names[a] ?? internal("Invalid name"), b, c, d)
					break
				case OP.MEMBER_STORE: {
					if (d === STORE_LET && this.needValue(this.sp - 1)) {
						break
					}

					if (b > 0 && this.needMemberArgs(this.sp - b - 2, b, program.names[a] ?? "", c, d)) {
						break
					}

					const value = this.popValue()
					const args = this.popArgs(b)
					const target = this.popValue()

					this.dispatchAssign(target, program.names[a] ?? internal("Invalid name"), args, this.argNames(c), value, d)
					break
				}
				case OP.INDEX_STORE: {
					if (c === STORE_LET && this.needValue(this.sp - 1)) {
						break
					}

					const target = deref(this.stack[this.sp - a - 2] ?? internal("Stack underflow"))

					if (target.type === "array" && this.needRange(this.sp - a - 1, a)) {
						break
					}

					if (a > 0 && this.needMemberArgs(this.sp - a - 2, a, "", b, c)) {
						break
					}

					const value = this.popValue()
					const args = this.popArgs(a)

					this.pop()

					if (target.type === "array" || target.type === "object") {
						this.indexAssign(target, args, this.argNames(b), value, c)
					} else {
						raise(target.type === "nothing" ? 91 : 13)
					}

					break
				}
				case OP.EVALUATE: {
					const text = constants[a]
					const evaluate = this.natives.get("evaluate")

					if (evaluate === undefined || text?.type !== "string") {
						notSupported("Evaluate")
					}

					this.complete(evaluate.call(this, [text], undefined), RET_PUSH, 0)
					break
				}
				case OP.NEW_CLASS:
					this.createInstance(program.modules[a] ?? internal("Invalid module"), RET_PUSH)
					break
				case OP.NEW_OBJECT:
					this.push(this.newObject(program.names[a] ?? internal("Invalid name")))
					break
				case OP.TYPEOF_CLASS: {
					const value = this.popValue()

					if (value.type === "nothing") {
						this.push(FALSE)
					} else if (value.type !== "object") {
						raise(424)
					} else {
						this.push(
							booleanValue(value.kind === "instance" && (value.module.index === a || value.module.implements.includes(a)))
						)
					}

					break
				}
				case OP.TYPEOF_NAME: {
					const value = this.popValue()
					const name = program.names[a] ?? ""

					if (value.type === "nothing") {
						this.push(FALSE)
					} else if (value.type !== "object") {
						raise(424)
					} else if (name === "object") {
						this.push(booleanValue(true))
					} else {
						this.push(booleanValue(value.kind === "native" ? value.isType(name) : value.module.key === name))
					}

					break
				}
				case OP.NEG:
				case OP.NEG_VARIANT:
				case OP.NOT: {
					if (this.needValue(this.sp - 1)) {
						break
					}

					const operand = this.scalarOf(this.popValue())

					this.chargeText(operand)
					this.push(unaryOp(op === OP.NOT ? "not" : "-", operand, op === OP.NEG_VARIANT))
					break
				}
				case OP.CONCAT:
					this.concat(frame.scalar)
					break
				case OP.ADD:
				case OP.SUB:
				case OP.MUL:
				case OP.DIV:
				case OP.IDIV:
				case OP.MOD:
				case OP.POW:
				case OP.EQ:
				case OP.NE:
				case OP.LT:
				case OP.GT:
				case OP.LE:
				case OP.GE:
				case OP.AND:
				case OP.OR:
				case OP.XOR:
				case OP.EQV:
				case OP.IMP:
					this.binary(op, frame.scalar, false)
					break
				case OP.ADD_VARIANT:
				case OP.SUB_VARIANT:
				case OP.MUL_VARIANT:
					this.binary(op - OP.ADD_VARIANT + OP.ADD, frame.scalar, true)
					break
				case OP.LIKE:
					this.like(frame.scalar)
					break
				case OP.IS: {
					const right = this.popValue()
					const left = this.popValue()

					if (!isObjectOrNothing(left) || !isObjectOrNothing(right)) {
						raise(424)
					}

					this.push(booleanValue(left === right || (left.type === "nothing" && right.type === "nothing")))
					break
				}
				case OP.JUMP:
					frame.pc = a
					break
				case OP.JUMP_IF_FALSE:
				case OP.JUMP_IF_TRUE: {
					if (this.needValue(this.sp - 1)) {
						break
					}

					const truth = this.truthy(this.popValue())

					if (truth === (op === OP.JUMP_IF_TRUE)) {
						frame.pc = a
					}

					break
				}
				case OP.FOR_CHECK: {
					// The header never ran (the loop was entered by GoTo): the loop ends instead of stepping by nothing.
					if (frame.slots[a]?.type !== "boolean") {
						this.truncate(this.sp - 3)
						frame.pc = b

						break
					}

					const step = this.numberOf(this.popValue())
					const limit = this.numberOf(this.popValue())
					const counter = this.numberOf(this.popValue())

					if (step >= 0 ? counter > limit : counter < limit) {
						frame.pc = b
					}

					break
				}
				case OP.FOR_INIT:
					this.forInit(this.typeDesc(a), b === 1, frame.scalar)
					break
				case OP.FOR_STEP:
					this.forStep(frame.scalar)
					break
				case OP.FOREACH_INIT:
					this.forEachInit(frame, a)
					break
				case OP.FOREACH_NEXT: {
					const state = frame.slots[a]

					// No enumerator: the header's error was resumed past (On Error Resume Next) or the loop was entered
					// by GoTo. The loop ends here; raising instead would resume into the body and loop on the header.
					if (state?.type !== "enumerator") {
						frame.slots[a] = EMPTY
						frame.pc = b

						break
					}

					const next = this.enumerate(state)

					if (next === undefined) {
						frame.slots[a] = EMPTY
						this.discard(state)
						frame.pc = b
					} else {
						this.push(next)
					}

					break
				}
				case OP.RETURN:
					this.returnFrom(frame)
					break
				case OP.ON_ERROR:
					this.errState.clear()

					switch (a) {
						case ON_ERROR_GOTO:
							frame.onError = HANDLER_GOTO
							frame.handler = b
							break
						case ON_ERROR_RESUME_NEXT:
							frame.onError = HANDLER_RESUME_NEXT
							break
						case ON_ERROR_DISABLE:
							frame.onError = HANDLER_NONE
							break
						case ON_ERROR_RESET:
							frame.handling = false
							break
						default:
							internal("Invalid On Error")
					}

					break
				case OP.RESUME:
					if (!frame.handling) {
						raise(20)
					}

					frame.handling = false
					this.errState.clear()
					this.truncate(frame.base)
					frame.pc =
						a === RESUME_SAME
							? this.statementStart(frame, frame.errorPc)
							: a === RESUME_NEXT
								? this.statementEnd(frame, frame.errorPc)
								: a === RESUME_LABEL
									? b
									: internal("Invalid Resume")
					break
				case OP.STOP:
					return terminate("stopStatement", "This macro was stopped by a Stop statement")
				case OP.END:
					this.resetProject()
					this.finish("end", undefined)
					break
				case OP.REFUSED: {
					const text = constants[a]

					return this.refuse("files", text?.type === "string" ? text.value : "")
				}
				case OP.UNSUPPORTED: {
					const text = constants[a]

					return notSupported(text?.type === "string" ? text.value : "")
				}
				case OP.PRINT_VALUE:
					if (this.needValue(this.sp - 1)) {
						break
					}

					this.print(printText(this.popValue(), frame.scalar))
					break
				case OP.PRINT_SEP:
					if (a === PRINT_COMMA) {
						this.print(" ".repeat(PRINT_ZONE - (this.column % PRINT_ZONE)))
					}

					break
				case OP.PRINT_END:
					if (a === 1) {
						this.print("\n")
					}

					break
				case OP.REDIM:
					this.reDim(a, b, c)
					break
				case OP.ERASE:
					this.erase()
					break
				case OP.MID_ASSIGN:
					this.midAssign(a === 1)
					break
				case OP.LSET:
				case OP.RSET:
					this.pad(op === OP.LSET)
					break
				default:
					internal(`Invalid opcode ${op}`)
			}
		}
	}

	private argNames(index: number): MacroArgNames {
		return index < 0 ? undefined : (this.program.argNames[index] ?? internal("Invalid argument names"))
	}

	// MEMBER_GET: name of the object below the arguments.
	private memberGet(name: string, argc: number, namesIndex: number, ret: number): void {
		if (argc > 0 && this.needMemberArgs(this.sp - argc - 1, argc, name, namesIndex, undefined)) {
			return
		}

		const args = this.popArgs(argc)
		const target = this.popValue()
		const popped =
			argc > 0 && target.type === "object" && target.kind === "native" && args.some(arg => deref(arg).type === "object")
				? [target, ...args]
				: undefined

		this.dispatchGet(target, name, args, this.argNames(namesIndex), ret, 0, popped)
	}

	// REF_MEMBER: a reference to a field of a Type value or to an element of its array, else MEMBER_GET. Also MEMBER_GET
	// for what a call just returned: nothing would count the objects a reference leads to.
	private refMember(name: string, argc: number, namesIndex: number): void {
		const target = deref(this.stack[this.sp - argc - 1] ?? internal("Stack underflow"))
		const at = target.type === "udt" && namesIndex < 0 ? target.udt.index.get(name) : undefined

		if (target.type !== "udt" || at === undefined || this.returned.has(target)) {
			this.memberGet(name, argc, namesIndex, RET_PUSH)

			return
		}

		if (argc === 0) {
			this.pop()
			this.push({ type: "ref", store: target.fields, index: at, desc: this.fieldDesc(target, name), owner: target })

			return
		}

		const field = asValue(target.fields[at])

		if (field.type !== "array") {
			this.memberGet(name, argc, namesIndex, RET_PUSH)
		} else if (!this.needValues(argc)) {
			this.pushElementRef(field, argc)
		}
	}

	// Pops argc indexes and what they index, and pushes a reference to that element of array.
	private pushElementRef(array: MacroArray, argc: number): void {
		const position = flatIndex(
			array,
			this.popArgs(argc).map(arg => this.indexNumber(deref(arg)))
		)

		this.pop()

		if (position < 0) {
			raise(9)
		}

		this.push({ type: "ref", store: array.data, index: position, desc: array.element, owner: array })
	}

	// The declared type of a field of a Type value or of a public field of an instance; Variant for any other member.
	private fieldDesc(target: MacroValue, name: string): MacroTypeDesc {
		if (target.type === "udt") {
			const member = target.udt.members[target.udt.index.get(name) ?? -1]

			return member === undefined ? this.variantDesc : this.typeDesc(member.type)
		}

		const field = target instanceof MacroInstance ? (this.memberOf(target.module, name)?.field ?? -1) : -1

		return (target instanceof MacroInstance ? this.moduleDescs[target.module.index]?.[field] : undefined) ?? this.variantDesc
	}

	// INDEX_GET: target(args) with the target below the arguments.
	private indexGet(argc: number, names: MacroArgNames, ret: number): void {
		const target = deref(this.stack[this.sp - argc - 1] ?? internal("Stack underflow"))

		if (target.type === "array" && argc > 0 && this.needValues(argc)) {
			return
		}

		if (argc > 0 && this.needMemberArgs(this.sp - argc - 1, argc, "", names, undefined)) {
			return
		}

		const args = this.popArgs(argc)

		this.pop()

		if (target.type === "array" || target.type === "object") {
			this.indexValue(target, args, names, ret, 0)

			return
		}

		if (target.type === "nothing") {
			raise(91)
		}

		if (argc > 0) {
			raise(13)
		}

		this.deliver(target, ret, 0)
	}

	private callGlobal(name: string, argc: number, namesIndex: number, flags: number): void {
		const refused = MACRO_REFUSED_GLOBALS.get(name)

		if (refused !== undefined) {
			this.refuse(refused, name)
		}

		const native = this.natives.get(name)

		if (native === undefined) {
			notSupported(name)
		}

		if (this.needInstances(this.sp - argc, argc, -1, undefined) || (native.objects !== true && this.needValues(argc))) {
			return
		}

		const names = this.argNames(namesIndex)

		if (native.valueArgs !== undefined) {
			for (let i = 0; i < argc; i++) {
				if (native.valueArgs(i, names) && this.needValue(this.sp - argc + i)) {
					return
				}
			}
		}

		const args = this.popArgs(argc).map(deref)
		const popped = args.some(arg => arg.type === "object") ? args : undefined

		this.complete(native.call(this, args, names), (flags & CALL_DISCARD) !== 0 ? RET_DISCARD : RET_PUSH, 0, popped)
	}

	private storeGlobal(name: string, argc: number, namesIndex: number, mode: number): void {
		if (mode === STORE_LET && this.needValue(this.sp - 1)) {
			return
		}

		if (this.needInstances(this.sp - 1 - argc, argc, -1, undefined)) {
			return
		}

		const value = this.popValue()
		const args = this.popArgs(argc).map(deref)
		const refused = MACRO_REFUSED_GLOBALS.get(name)

		if (refused !== undefined) {
			this.refuse(refused, name)
		}

		const native = this.natives.get(name)

		if (native === undefined) {
			notSupported(name)
		}

		const names = this.argNames(namesIndex)

		if (native.assign !== undefined) {
			this.complete(native.assign(this, args, names, value, mode === STORE_SET), RET_DISCARD, 0)

			return
		}

		// The object the global stands for may take host calls to get: the value waits on the operand stack.
		const at = this.sp

		this.push(EMPTY)
		this.push(value)
		this.complete(native.call(this, args, names), { at, argc: 0, names: undefined, mode, ret: RET_DISCARD, index: 0 }, 0)
	}

	// A value as a number (Let-coercion), without an intermediate object for a number.
	private numberOf(value: MacroValue): number {
		if (value.type === "number") {
			return value.value
		}

		const scalar = this.scalarOf(value)

		this.chargeText(scalar)

		return numericOf(scalar).value
	}

	// Charges the work of reading a string operand to the instruction budget: a comparison, a parse as a number or a
	// Boolean, and the flattening of a concatenation are linear in its length. One instruction then never
	// does more unbudgeted work than a few characters, and a large charge brings the next check of the clock and Stop
	// forward (loop: instructions >= nextCheck). Concatenation itself is not charged: it only links the two parts.
	private chargeText(value: MacroScalar): void {
		if (value.type === "string") {
			this.chargeSteps(value.value.length)
		}
	}

	private truthy(value: MacroValue): boolean {
		if (value.type === "null") {
			return false
		}

		if (value.type === "boolean") {
			return value.value
		}

		const scalar = this.scalarOf(value)

		this.chargeText(scalar)

		const converted = convertTo(scalar, "boolean", this.scalar)

		return converted.type === "boolean" && converted.value
	}

	// widen: an operand is a Variant (ADD_VARIANT, SUB_VARIANT, MUL_VARIANT), so a result past its type's range widens.
	private binary(op: number, scalar: MacroScalarContext, widen: boolean): void {
		if (this.needValues(2)) {
			return
		}

		const right = this.scalarOf(this.popValue())
		const left = this.scalarOf(this.popValue())

		if (op === OP.ADD && left.type === "string" && right.type === "string") {
			this.ledger.chargeRope(left.value.length + right.value.length)
			this.push(stringValue(left.value + right.value))

			return
		}

		// A comparison or a parse of a string operand reads every character (and flattens a concatenation first).
		this.chargeText(left)
		this.chargeText(right)

		const result = binaryOp(BINARY_NAMES[op - OP.ADD] ?? internal("Invalid operator"), left, right, scalar, widen)

		this.push(result ?? internal("Invalid operator"))
	}

	// A For loop's start, end and step (the Integer 1 when absent), converted to the type of a numeric or Date
	// counter, or for a Variant counter to the widest of their types; other counters take them as they are.
	private forInit(desc: MacroTypeDesc, hasStep: boolean, scalar: MacroScalarContext): void {
		if (this.needValues(hasStep ? 3 : 2)) {
			return
		}

		const step = hasStep ? this.scalarOf(this.popValue()) : FOR_STEP_ONE
		const end = this.scalarOf(this.popValue())
		const start = this.scalarOf(this.popValue())

		this.chargeText(start)
		this.chargeText(end)
		this.chargeText(step)

		const type = desc.array !== "none" ? undefined : desc.base === "variant" ? forLoopType(start, end, step) : forCounterType(desc.base)

		if (type === undefined) {
			this.push(start)
			this.push(end)
			this.push(step)

			return
		}

		this.push(convertTo(start, type, scalar))
		this.push(convertTo(end, type, scalar))
		this.push(convertTo(step, type, scalar))
	}

	// A Variant For counter plus its step: a numeric sum widens past the range of its type instead of overflowing.
	private forStep(scalar: MacroScalarContext): void {
		if (this.needValues(2)) {
			return
		}

		const step = deref(this.stack[this.sp - 1] ?? internal("Stack underflow"))
		const counter = deref(this.stack[this.sp - 2] ?? internal("Stack underflow"))

		if (counter.type !== "number" || step.type !== "number") {
			this.binary(OP.ADD, scalar, true)

			return
		}

		this.truncate(this.sp - 2)
		this.push(forCounterSum(counter.value, counter.numberType, step.value, step.numberType))
	}

	private concat(scalar: MacroScalarContext): void {
		if (this.needValues(2)) {
			return
		}

		const right = this.scalarOf(this.popValue())
		const left = this.scalarOf(this.popValue())

		if (left.type === "null" && right.type === "null") {
			this.push(NULL)

			return
		}

		const a = textOf(left, scalar)
		const b = textOf(right, scalar)

		this.ledger.chargeRope(a.length + b.length)
		this.push(stringValue(a + b))
	}

	private like(scalar: MacroScalarContext): void {
		if (this.needValues(2)) {
			return
		}

		const right = this.scalarOf(this.popValue())
		const left = this.scalarOf(this.popValue())

		if (left.type === "null" || right.type === "null") {
			this.push(NULL)

			return
		}

		const text = textOf(left, scalar)
		const patternText = textOf(right, scalar)

		// The compiled pattern, before it is built: three typed arrays and up to two range ends per character.
		this.ledger.charge(patternText.length * LIKE_BYTES_PER_CHAR)
		this.chargeSteps(patternText.length)

		const pattern = compileLike(patternText, scalar.compareText)

		this.chargeSteps(likeSteps(text.length, pattern))
		this.push(booleanValue(likeMatch(text, pattern)))
	}

	private forEachInit(frame: Frame, slot: number): void {
		const collection = this.popValue()
		let state: MacroEnumState

		switch (collection.type) {
			case "array":
				if (collection.dims.length === 0) {
					raise(9)
				}

				state = {
					type: "enumerator",
					array: collection,
					native: undefined,
					kept: this.keepElements(collection),
					index: 0,
					end: collection.data.length
				}
				break
			case "object": {
				if (collection.kind !== "native" || collection.enumerate === undefined) {
					raise(438)
				}

				state = { type: "enumerator", array: undefined, native: collection.enumerate(this), kept: undefined, index: 0, end: 0 }
				break
			}
			case "nothing":
				return raise(91)
			default:
				return raise(424)
		}

		const old = frame.slots[slot]

		frame.slots[slot] = state

		if (old !== undefined) {
			this.discard(old)
		}
	}

	// The elements of an array a loop runs over, retained while the loop holds them, when nothing may count them: a call
	// just returned the array, or its object waits for its end.
	private keepElements(array: MacroArray): MacroArray | undefined {
		if ((this.pending.length === 0 && !this.returned.has(array)) || !this.mayHold(array.element)) {
			return undefined
		}

		this.chargeSteps(array.data.length)

		if (!array.data.some(holdsReferences)) {
			return undefined
		}

		this.ledger.charge(arrayCost(array.data.length, array.dims.length))

		const kept: MacroArray = { ...array, data: array.data.slice() }

		this.retain(kept)

		return kept
	}

	private enumerate(state: MacroEnumState): MacroValue | undefined {
		if (state.array !== undefined) {
			if (state.index >= state.end || state.index >= state.array.data.length) {
				return undefined
			}

			return asValue(state.array.data[state.index++])
		}

		return state.native?.next()
	}

	// REDIM: [old array] then lower and upper per dimension. type: the element type, or the member's name (REDIM_MEMBER).
	private reDim(dims: number, flags: number, type: number): void {
		const preserve = (flags & REDIM_PRESERVE) !== 0

		if (dims < 1 || dims > MACRO_HEAP_LIMITS.arrayDims) {
			outOfMemory()
		}

		if (this.needValues(dims * 2)) {
			return
		}

		const element =
			(flags & REDIM_MEMBER) !== 0 ? this.memberElement(this.sp - dims * 2 - (preserve ? 2 : 1), type) : this.typeDesc(type)
		const numbers = this.popArgs(dims * 2).map(v => this.indexNumber(deref(v)))
		const bounds: (readonly [number, number])[] = []
		let count = 1

		for (let i = 0; i < dims; i++) {
			const lower = numbers[i * 2]!
			const upper = numbers[i * 2 + 1]!

			if (upper < lower) {
				raise(9)
			}

			bounds.push([lower, upper])
			count *= upper - lower + 1
		}

		// A single request over the per-value cap is error 7, before anything is charged.
		checkArrayShape(count, dims)

		const old = preserve ? this.popValue() : undefined

		if (old === undefined || old.type !== "array" || old.dims.length === 0) {
			this.push(this.allocate(element, bounds, false))

			return
		}

		if (old.fixed) {
			raise(10)
		}

		if (old.dims.length !== dims) {
			raise(9)
		}

		for (let i = 0; i < dims; i++) {
			const [lower, upper] = old.dims[i]!
			const [newLower, newUpper] = bounds[i]!

			if (lower !== newLower || (i < dims - 1 && upper !== newUpper)) {
				raise(9)
			}
		}

		const added = count - old.data.length

		if (added >= 0) {
			// Grown in place: references to elements and a For Each over the array stay valid.
			this.ledger.charge(MACRO_LEDGER_COSTS.arrayPerElement * added)
			this.chargeSteps(added)

			for (let i = 0; i < added; i++) {
				old.data.push(this.defaultOf(old.element))
			}

			old.dims = bounds
			this.push(old)

			return
		}

		// Shrunk into a new array, as references to the elements cut off may be live: it is charged while the old one is
		// still held.
		this.ledger.charge(arrayCost(count, dims))
		this.chargeSteps(count)
		this.push({ type: "array", element: old.element, dims: bounds, data: old.data.slice(0, count), fixed: false, mark: 0 })
	}

	// The element type of the member called names[name] of the object at stack index at, as its field declares it: Variant
	// unless the field is a dynamic array.
	private memberElement(at: number, name: number): MacroTypeDesc {
		const target = deref(this.stack[at] ?? internal("Stack underflow"))
		const desc = this.fieldDesc(target, this.program.names[name] ?? internal("Invalid name"))

		return desc.array === "dynamic" ? this.elementDesc(desc) : this.variantDesc
	}

	private erase(): void {
		const value = this.popValue()

		if (value.type !== "array") {
			raise(13)
		}

		if (!value.fixed) {
			this.push({ type: "array", element: value.element, dims: [], data: [], fixed: false, mark: 0 })

			return
		}

		this.chargeSteps(value.data.length)

		for (let i = 0; i < value.data.length; i++) {
			const old = value.data[i]

			value.data[i] = this.defaultOf(value.element)

			if (old !== undefined && old.type !== "ref" && old.type !== "enumerator") {
				this.release(old)
			}
		}

		this.push(value)
	}

	// MID_ASSIGN: current, start, length (or Missing) and value; pushes the new string (same length as current).
	private midAssign(bytes: boolean): void {
		if (this.needValues(4)) {
			return
		}

		const replacement = this.scalarOf(this.popValue())
		const lengthArg = this.popValue()
		const startArg = this.scalarOf(this.popValue())
		const current = this.scalarOf(this.popValue())

		if (current.type === "null" || replacement.type === "null" || startArg.type === "null") {
			raise(94)
		}

		const text = textOf(current, this.scalar)
		const value = textOf(replacement, this.scalar)
		this.chargeText(startArg)

		let start = roundHalfEven(numericOf(startArg).value)
		let length = lengthArg.type === "missing" ? value.length : roundHalfEven(this.numberOf(lengthArg))

		if (bytes) {
			start = Math.floor((start - 1) / 2) + 1
			length = Math.ceil(length / 2)
		}

		if (start < 1 || start > text.length || length < 0) {
			raise(5)
		}

		const count = Math.min(value.length, length, text.length - start + 1)

		this.ledger.chargeString(text.length)
		// Cutting value and text flattens each of them, and the result is one copy of text's length.
		this.chargeSteps(text.length * 2 + value.length)
		// One flat copy: the pieces would otherwise keep text and value alive behind the result.
		this.push(stringValue(detachText(text.slice(0, start - 1) + value.slice(0, count) + text.slice(start - 1 + count))))
	}

	// LSET / RSET: current and value; pushes value padded or cut to current's length.
	private pad(left: boolean): void {
		if (this.needValues(2)) {
			return
		}

		const value = this.popValue()
		const current = this.popValue()

		if (value.type === "udt" || current.type === "udt") {
			notSupported("LSet of a user-defined type")
		}

		const width = textOf(this.scalarOf(current), this.scalar).length
		const text = textOf(this.scalarOf(value), this.scalar)

		this.ledger.chargeString(width)
		this.chargeSteps(width + text.length)

		if (text.length >= width) {
			this.push(stringValue(sliceText(text, 0, width)))
		} else {
			const spaces = " ".repeat(width - text.length)

			this.push(stringValue(detachText(left ? text + spaces : spaces + text)))
		}
	}
}

// coerce.ts operator names of OP.ADD … OP.IMP, in opcode order (CONCAT and LIKE are handled apart).
const BINARY_NAMES: readonly (string | undefined)[] = (() => {
	const names: (string | undefined)[] = []
	const set = (op: number, name: string): void => {
		names[op - OP.ADD] = name
	}

	set(OP.ADD, "+")
	set(OP.SUB, "-")
	set(OP.MUL, "*")
	set(OP.DIV, "/")
	set(OP.IDIV, "\\")
	set(OP.MOD, "mod")
	set(OP.POW, "^")
	set(OP.EQ, "=")
	set(OP.NE, "<>")
	set(OP.LT, "<")
	set(OP.GT, ">")
	set(OP.LE, "<=")
	set(OP.GE, ">=")
	set(OP.AND, "and")
	set(OP.OR, "or")
	set(OP.XOR, "xor")
	set(OP.EQV, "eqv")
	set(OP.IMP, "imp")

	return names
})()
