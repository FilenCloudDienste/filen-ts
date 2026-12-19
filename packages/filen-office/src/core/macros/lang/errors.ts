import { convertTo, MacroScalarError } from "./coerce"
import {
	bindNativeArgs,
	EMPTY,
	type MacroArgNames,
	type MacroNativeContext,
	type MacroNativeObject,
	type MacroNativeResult,
	type MacroValue,
	numberValue,
	stringValue
} from "./variant"

// Run-time errors and terminations of the VM.
//
// Two kinds of failure end the normal flow of a run, and they never mix:
// - A VBA error (MacroScalarError, with Err.Number): `On Error` handlers see it, Resume continues after it.
// - A termination (MacroTermination): no handler, `Resume` target, Class_Terminate or any other VBA code runs after
//   it. The budgets, the heap ledger, host budgets, protocol violations, the user's Stop, the watchdog and the `Stop`
//   statement end a run this way, so a hostile macro cannot swallow its own termination with `On Error Resume Next`.

// VBA's messages for the error numbers the VM, the built-ins and the object model raise.
const MESSAGES: ReadonlyMap<number, string> = new Map<number, string>([
	[3, "Return without GoSub"],
	[5, "Invalid procedure call or argument"],
	[6, "Overflow"],
	[7, "Out of memory"],
	[9, "Subscript out of range"],
	[10, "This array is fixed or temporarily locked"],
	[11, "Division by zero"],
	[13, "Type mismatch"],
	[14, "Out of string space"],
	[16, "Expression too complex"],
	[17, "Can't perform requested operation"],
	[18, "User interrupt occurred"],
	[20, "Resume without error"],
	[28, "Out of stack space"],
	[35, "Sub or Function not defined"],
	[51, "Internal error"],
	[52, "Bad file name or number"],
	[53, "File not found"],
	[54, "Bad file mode"],
	[55, "File already open"],
	[57, "Device I/O error"],
	[58, "File already exists"],
	[61, "Disk full"],
	[62, "Input past end of file"],
	[67, "Too many files"],
	[68, "Device unavailable"],
	[70, "Permission denied"],
	[71, "Disk not ready"],
	[75, "Path/File access error"],
	[76, "Path not found"],
	[91, "Object variable or With block variable not set"],
	[92, "For loop not initialized"],
	[93, "Invalid pattern string"],
	[94, "Invalid use of Null"],
	[380, "Invalid property value"],
	[381, "Invalid property array index"],
	[382, "Set not supported at runtime"],
	[383, "Set not supported (read-only property)"],
	[385, "Need property array index"],
	[387, "Set not permitted"],
	[393, "Get not supported at runtime"],
	[394, "Get not supported (write-only property)"],
	[422, "Property not found"],
	[423, "Property or method not found"],
	[424, "Object required"],
	[429, "ActiveX component can't create object"],
	[430, "Class does not support Automation or does not support expected interface"],
	[438, "Object doesn't support this property or method"],
	[440, "Automation error"],
	[445, "Object doesn't support this action"],
	[446, "Object doesn't support named arguments"],
	[448, "Named argument not found"],
	[449, "Argument not optional"],
	[450, "Wrong number of arguments or invalid property assignment"],
	[451, "Property let procedure not defined and property get procedure did not return an object"],
	[457, "This key is already associated with an element of this collection"],
	[458, "Variable uses an Automation type not supported in Visual Basic"],
	[461, "Method or data member not found"],
	[1004, "Application-defined or object-defined error"],
	[5017, "Syntax error in regular expression"],
	[5018, "Unexpected quantifier"],
	[5019, "Expected ']' in regular expression"],
	[5020, "Expected ')' in regular expression"]
])

const DEFAULT_MESSAGE = "Application-defined or object-defined error"

// The message VBA shows for an error number ("Application-defined or object-defined error" for one it has none for).
export function errorMessage(number: number): string {
	return MESSAGES.get(number) ?? DEFAULT_MESSAGE
}

// Whether VBA has a message of its own for the number.
export function isKnownError(number: number): boolean {
	return MESSAGES.has(number)
}

// A VBA error raised with `Err.Raise`, which may name its own source.
export class MacroRaisedError extends MacroScalarError {
	readonly source: string | undefined

	constructor(number: number, message: string, source: string | undefined) {
		super(number, message)
		this.name = "MacroRaisedError"
		this.source = source
	}
}

// Raises VBA error number (trappable), with VBA's message unless one is given.
export function raise(number: number, message?: string): never {
	throw new MacroScalarError(number, message ?? errorMessage(number))
}

// Error 7: a single request over a per-value cap (string characters, array elements or dimensions), refused before
// anything is allocated or charged. Running out of the heap ledger is a termination instead.
export function outOfMemory(): never {
	return raise(7)
}

// "Not supported in Filen": a scope cut, raised as error 438.
export function notSupported(what: string): never {
	return raise(438, `Not supported in Filen: ${what}`)
}

// Why a run was terminated:
// - instructions: the instruction budget; busy: the busy wall-clock; hostTime: the host wall-clock; dialogs: the
//   dialog cap;
// - memory: the heap ledger ran out;
// - hostBudget: a bridge budget (calls, read area, find results, formula-preview cost, cells written);
// - protocol: a protocol violation (a second outstanding request, an invalid reply);
// - stop: the user's Stop; watchdog: the page's watchdog; stopStatement: the `Stop` statement;
// - compileError: a call into a module that did not compile (never run, so never trappable either);
// - internal: an unexpected failure of the VM itself.
export type MacroTerminationReason =
	| "instructions"
	| "busy"
	| "hostTime"
	| "dialogs"
	| "memory"
	| "hostBudget"
	| "protocol"
	| "stop"
	| "watchdog"
	| "stopStatement"
	| "compileError"
	| "internal"

export const MACRO_TERMINATION_REASONS: readonly MacroTerminationReason[] = Object.freeze([
	"instructions",
	"busy",
	"hostTime",
	"dialogs",
	"memory",
	"hostBudget",
	"protocol",
	"stop",
	"watchdog",
	"stopStatement",
	"compileError",
	"internal"
])

// Terminations after which the page removes the sandbox frame, so the project state is lost. The
// others end the run inside the VM and keep it.
const FRAME_LOST: ReadonlySet<MacroTerminationReason> = new Set<MacroTerminationReason>([
	"busy",
	"memory",
	"protocol",
	"stop",
	"watchdog",
	"internal"
])

export function terminationRemovesFrame(reason: MacroTerminationReason): boolean {
	return FRAME_LOST.has(reason)
}

// An untrappable end of the run. Never a MacroScalarError, so no `On Error` handler can catch it.
export class MacroTermination extends Error {
	readonly reason: MacroTerminationReason

	constructor(reason: MacroTerminationReason, message?: string) {
		super(message ?? `Macro terminated: ${reason}`)
		this.name = "MacroTermination"
		this.reason = reason
	}
}

export function terminate(reason: MacroTerminationReason, message?: string): never {
	throw new MacroTermination(reason, message)
}

// The state of VBA's `Err` object. The VM sets it when an error is raised, and clears it on Resume, on any
// `On Error` statement and when a procedure with error handling exits.
export class MacroErrState {
	number = 0
	description = ""
	source = ""
	helpFile = ""
	helpContext = 0

	set(number: number, description: string, source: string): void {
		this.number = number
		this.description = description
		this.source = source
		this.helpFile = ""
		this.helpContext = 0
	}

	clear(): void {
		this.number = 0
		this.description = ""
		this.source = ""
		this.helpFile = ""
		this.helpContext = 0
	}
}

// The project name VBA reports as Err.Source for errors it raises itself.
export const MACRO_ERROR_SOURCE = "VBAProject"

const RAISE_PARAMS: readonly string[] = ["number", "source", "description", "helpfile", "helpcontext"]

// A scalar argument of an Err member as a Long or a String (objects and arrays are a type mismatch).
function longArg(ctx: MacroNativeContext, value: MacroValue): number {
	if (value.type === "object" || value.type === "array" || value.type === "udt" || value.type === "missing" || value.type === "error") {
		return raise(13)
	}

	const converted = convertTo(value, "long", ctx.scalar)

	return converted.type === "number" ? converted.value : raise(13)
}

function textArg(ctx: MacroNativeContext, value: MacroValue): string {
	if (value.type === "object" || value.type === "array" || value.type === "udt" || value.type === "missing" || value.type === "error") {
		return raise(13)
	}

	const converted = convertTo(value, "string", ctx.scalar)

	return converted.type === "string" ? converted.value : raise(13)
}

// VBA's `Err` object over the VM's error state: Number (the default member), Description, Source, HelpFile,
// HelpContext, LastDllError, Raise and Clear.
export class MacroErrObject implements MacroNativeObject {
	readonly type = "object"
	readonly kind = "native"
	readonly className = "ErrObject"
	private readonly state: MacroErrState

	constructor(state: MacroErrState) {
		this.state = state
	}

	isType(name: string): boolean {
		return name === "errobject"
	}

	member(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		const state = this.state

		switch (name) {
			case "":
			case "number":
				return numberValue(state.number, "long")
			case "description":
				return stringValue(state.description)
			case "source":
				return stringValue(state.source)
			case "helpfile":
				return stringValue(state.helpFile)
			case "helpcontext":
				return numberValue(state.helpContext, "long")
			case "lastdllerror":
				return numberValue(0, "long")
			case "clear":
				state.clear()

				return EMPTY
			case "raise": {
				const [number, source, description] = bindNativeArgs(args, names, RAISE_PARAMS)

				if (number === undefined) {
					return raise(449)
				}

				const code = longArg(ctx, number)

				if (code === 0) {
					return raise(5)
				}

				throw new MacroRaisedError(
					code,
					description === undefined ? errorMessage(code) : textArg(ctx, description),
					source === undefined ? undefined : textArg(ctx, source)
				)
			}
			default:
				return raise(438)
		}
	}

	assign(
		ctx: MacroNativeContext,
		name: string,
		args: readonly MacroValue[],
		_names: MacroArgNames,
		value: MacroValue,
		set: boolean
	): MacroNativeResult {
		if (set || args.length > 0) {
			return raise(set ? 383 : 450)
		}

		const state = this.state

		switch (name) {
			case "":
			case "number":
				state.number = longArg(ctx, value)
				break
			case "description":
				state.description = textArg(ctx, value)
				break
			case "source":
				state.source = textArg(ctx, value)
				break
			case "helpfile":
				state.helpFile = textArg(ctx, value)
				break
			case "helpcontext":
				state.helpContext = longArg(ctx, value)
				break
			default:
				return raise(438)
		}

		return EMPTY
	}

	bytes(): number {
		return 0
	}
}
