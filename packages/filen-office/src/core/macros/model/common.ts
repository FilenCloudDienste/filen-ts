import { colWidthToPx, DEFAULT_DIGIT_PX, pxToRowHeight, rowHeightToPx } from "../../sheet/sizes/sizes"
import type { MacroBridgeClient } from "../bridge/client"
import { bindArgs, longArg, required, scalarOf, textArg } from "../lang/builtins/convert"
import { convertTo } from "../lang/coerce"
import { raise, terminate } from "../lang/errors"
import { objectCost } from "../lang/ledger"
import { MACRO_REFUSED_COLLECTION_MEMBERS, MACRO_REFUSED_MEMBERS } from "../lang/resolve"
import {
	EMPTY_STRING,
	type MacroArgNames,
	type MacroNativeContext,
	type MacroNativeObject,
	type MacroNativeResult,
	type MacroValue,
	numberValue,
	stringValue
} from "../lang/variant"
import type { MacroNative } from "../lang/vm"
import { MACRO_HEAP_LIMITS } from "../limits"

// What every host's object model shares: the base of the host proxies, the
// refusals they enforce, VBA's BGR colours and the units, and MsgBox, InputBox, RGB and QBColor.
//
// Rules every host proxy follows:
// - A member name arrives lower-case and is matched with a switch; it is never used as a JS property key, so
//   `constructor` or `__proto__` is a member no object has (438).
// - The members refused on any object (resolve.ts MACRO_REFUSED_MEMBERS: Save, Close, VBProject, Hyperlinks, OnTime…)
//   and on the collection they are called on (`Workbooks.Open`) are refused before anything else, for reads and
//   writes alike, and counted for the post-run notice.
// - Identity is never exposed: user and organization names and every path are "", the operating system a
//   constant. A macro could otherwise write them into the document, which the user then saves and shares.
// - Every document read or change is a bridge call (bridge/client.ts); a proxy holds only ids and positions.

// Application.Version and OperatingSystem: constants, never the device's.
export const MACRO_APPLICATION_VERSION = "16.0"
export const MACRO_OPERATING_SYSTEM = "Windows (64-bit) NT 10.00"

// Application.Caller when the run was not started by a click on a shape: CVErr(xlErrRef), as Excel answers from the
// editor.
export const MACRO_NO_CALLER = 2023

// ---------------------------------------------------------------------------------------------------------------
// Errors

// A reply the page should never send: the run ends.
export function hostProtocolError(message: string): never {
	return terminate("protocol", message)
}

// Excel's "Application-defined or object-defined error" with a reason.
export function hostError(message?: string): never {
	return raise(1004, message)
}

// ---------------------------------------------------------------------------------------------------------------
// Colours

// VBA colours are BGR (&HBBGGRR, the low byte red); the protocol's are RGB (0xRRGGBB).
export function bgrToRgb(bgr: number): number {
	return ((bgr & 0xff) << 16) | (bgr & 0xff00) | ((bgr >>> 16) & 0xff)
}

export function rgbToBgr(rgb: number): number {
	return bgrToRgb(rgb)
}

// A colour argument as RGB: a Long from 0 to &HFFFFFF (a system colour or anything larger is refused).
export function colorArg(ctx: MacroNativeContext, value: MacroValue): number {
	const bgr = longArg(ctx, value)

	if (bgr < 0 || bgr > 0xffffff) {
		return hostError("Invalid colour")
	}

	return bgrToRgb(bgr)
}

// RGB(Red, Green, Blue): each part from 0, a part over 255 counting as 255 (VBA's rule).
const RGB_PARAMS: readonly string[] = ["red", "green", "blue"]

function rgbNative(ctx: MacroNativeContext, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
	const bound = bindArgs(args, names, RGB_PARAMS)
	const part = (index: number): number => {
		const value = longArg(ctx, required(bound, index))

		return value < 0 ? raise(5) : Math.min(value, 255)
	}

	return numberValue(part(0) + part(1) * 256 + part(2) * 65_536, "long")
}

// QBColor(Color): the 16 colours of QuickBasic, as BGR.
const QB_COLORS: readonly number[] = [
	0x000000, 0x800000, 0x008000, 0x808000, 0x000080, 0x800080, 0x008080, 0xc0c0c0, 0x808080, 0xff0000, 0x00ff00, 0xffff00, 0x0000ff,
	0xff00ff, 0x00ffff, 0xffffff
]

function qbColorNative(ctx: MacroNativeContext, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
	const index = longArg(ctx, required(bindArgs(args, names, ["color"]), 0))
	const color = QB_COLORS[index]

	return color === undefined ? raise(5) : numberValue(color, "long")
}

// ---------------------------------------------------------------------------------------------------------------
// Units

// PowerPoint positions and sizes: points to EMU and back.
export const EMU_PER_POINT = 12_700

export function pointsToEmu(points: number): number {
	return Math.round(points * EMU_PER_POINT)
}

export function emuToPoints(emu: number): number {
	return emu / EMU_PER_POINT
}

// Excel's largest row height (points) and column width (characters).
export const MAX_ROW_HEIGHT_POINTS = 409
export const MAX_COLUMN_WIDTH_CHARS = 255

// Padding a column width's characters leave out (ECMA-376 Part 1 §18.3.1.13).
const COLUMN_PADDING_PX = 5

// A RowHeight in points as the pixels of `axis.resize` (at 100 %).
export function rowHeightPixels(points: number): number {
	return rowHeightToPx(points)
}

// A ColumnWidth in characters of the default font's widest digit (padding not counted) as pixels: the width the file
// stores, Truncate((chars × digit + 5) / digit × 256) / 256, then its pixels (ECMA-376 Part 1 §18.3.1.13). `digit` is the
// session's, which the page sends in the run's init: the sandbox has no font metrics of its own.
export function columnWidthPixels(chars: number, digit = DEFAULT_DIGIT_PX): number {
	const stored = Math.trunc(((chars * digit + COLUMN_PADDING_PX) / digit) * 256) / 256

	return colWidthToPx(stored, digit)
}

// The pixels of a row (at 100 %) as RowHeight's points, to 1/100 of a point.
export function rowHeightPoints(px: number): number {
	return Math.round(pxToRowHeight(px) * 100) / 100
}

// The pixels of a column (at 100 %) as ColumnWidth's characters of the widest digit, padding left out, to 1/100 of a
// character (64 px is the 8.43 Excel shows); columnWidthPixels' inverse.
export function columnWidthChars(px: number, digit = DEFAULT_DIGIT_PX): number {
	return Math.max(0, Math.round(((px - COLUMN_PADDING_PX) / digit) * 100) / 100)
}

// ---------------------------------------------------------------------------------------------------------------
// Arguments

export function noArgs(args: readonly MacroValue[]): void {
	if (args.length > 0) {
		raise(450)
	}
}

// A Boolean argument (Let-coerced: a number, "True", "False").
export function booleanArg(ctx: MacroNativeContext, value: MacroValue): boolean {
	const scalar = scalarOf(value)

	if (scalar.type === "string") {
		ctx.chargeSteps(scalar.value.length)
	}

	const converted = convertTo(scalar, "boolean", ctx.scalar)

	return converted.type === "boolean" && converted.value
}

// ---------------------------------------------------------------------------------------------------------------
// Host proxies

// A refused host call's error: Workbooks.Open, Quit and Application.Run of another document alike.
export const HOST_REFUSAL_ERROR = 1004

// Refuses name (lower-case) on an object of class owner when it is refused there: counted for the post-run notice,
// then error 1004 (a refused host call).
export function refuseMember(ctx: MacroNativeContext, owner: string, name: string): void {
	const kind = MACRO_REFUSED_MEMBERS.get(name) ?? MACRO_REFUSED_COLLECTION_MEMBERS.get(owner.toLowerCase())?.get(name)

	if (kind !== undefined) {
		ctx.refuse(kind, `${owner}.${name}`, HOST_REFUSAL_ERROR)
	}
}

// A Let of a member that returned result: value goes to the default member of that object, as in Excel and Word
// (`ws.Cells(1, 1) = 5` writes the cell's Value). A getter that waits for the page goes on once its reply is there.
function letDefault(result: MacroNativeResult, value: MacroValue): MacroNativeResult {
	switch (result.type) {
		case "object":
			return { type: "invoke", target: result, name: "", args: [], names: undefined, assign: { value, set: false } }
		case "suspend":
			return { type: "suspend", request: result.request, decode: reply => letDefault(result.decode(reply), value) }
		case "nothing":
			return raise(91)
		default:
			return raise(438)
	}
}

// The base of every host proxy: refusals first, then the class's own member switch.
export abstract class MacroHostObject implements MacroNativeObject {
	readonly type = "object"
	readonly kind = "native"
	abstract readonly className: string
	// The type library the class belongs to ("excel"): `Dim r As Excel.Range` names it.
	protected abstract readonly library: string

	isType(name: string): boolean {
		const own = this.className.toLowerCase()

		return name === own || name === `${this.library}.${own}`
	}

	member(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		refuseMember(ctx, this.className, name)

		return this.get(ctx, name, args, names)
	}

	assign(
		ctx: MacroNativeContext,
		name: string,
		args: readonly MacroValue[],
		names: MacroArgNames,
		value: MacroValue,
		set: boolean
	): MacroNativeResult {
		refuseMember(ctx, this.className, name)

		if (set) {
			return raise(438)
		}

		return this.returnsRange(name) ? letDefault(this.get(ctx, name, args, names), value) : this.put(ctx, name, args, names, value)
	}

	// Whether name is a property returning a Range, whose default member a Let of name sets. Named one by one: get()
	// also runs the class's methods.
	protected returnsRange(_name: string): boolean {
		return false
	}

	protected abstract get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult

	// A Let of a member; none by default.
	protected put(
		_ctx: MacroNativeContext,
		_name: string,
		_args: readonly MacroValue[],
		_names: MacroArgNames,
		_value: MacroValue
	): MacroNativeResult {
		return raise(438)
	}

	bytes(): number {
		return objectCost(0)
	}
}

// ---------------------------------------------------------------------------------------------------------------
// MsgBox and InputBox

// MsgBox's button sets: vbOKOnly to vbRetryCancel.
const MSGBOX_BUTTON_SETS = 5
// The icon bits (vbCritical 16 … vbInformation 64) and the default button (vbDefaultButton1-4).
const MSGBOX_ICON_MASK = 0x70
const MSGBOX_DEFAULT_MASK = 0x300
// Every bit MsgBox defines: buttons, icon, default button, modality, help button, foreground, right, RTL.
const MSGBOX_KNOWN_BITS = 0x7 | MSGBOX_ICON_MASK | MSGBOX_DEFAULT_MASK | 0x1000 | 0x4000 | 0x10000 | 0x80000 | 0x100000

// vbOK 1 … vbNo 7.
const MSGBOX_RESULTS = 7

const MSGBOX_PARAMS: readonly string[] = ["prompt", "buttons", "title", "helpfile", "context"]
const INPUTBOX_PARAMS: readonly string[] = ["prompt", "title", "default", "xpos", "ypos", "helpfile", "context"]

function checkButtons(buttons: number): void {
	if ((buttons & ~MSGBOX_KNOWN_BITS) !== 0 || (buttons & 0x7) > MSGBOX_BUTTON_SETS || (buttons & MSGBOX_ICON_MASK) > 0x40) {
		raise(5)
	}
}

function optionalText(ctx: MacroNativeContext, value: MacroValue | undefined): string | undefined {
	return value === undefined ? undefined : textArg(ctx, value)
}

// A text from the page (InputBox's answer) within the per-value cap; the reply was charged before it was decoded.
export function replyText(value: unknown): MacroValue {
	if (typeof value !== "string" || value.length > MACRO_HEAP_LIMITS.stringChars) {
		return hostProtocolError("Invalid dialog reply")
	}

	return value.length === 0 ? EMPTY_STRING : stringValue(value)
}

// The answer of an InputBox dialog: its text, or undefined on Cancel.
export function inputBoxAnswer(result: { readonly value: string | undefined }): string | undefined {
	const value = (result as { readonly value?: unknown } | null)?.value

	if (value === undefined) {
		return undefined
	}

	if (typeof value !== "string" || value.length > MACRO_HEAP_LIMITS.stringChars) {
		return hostProtocolError("Invalid dialog reply")
	}

	return value
}

function msgBox(client: MacroBridgeClient): MacroNative {
	return {
		call: (ctx, args, names) => {
			const bound = bindArgs(args, names, MSGBOX_PARAMS)
			const prompt = textArg(ctx, required(bound, 0))
			const buttons = bound[1] === undefined ? 0 : longArg(ctx, bound[1])
			const title = optionalText(ctx, bound[2])

			checkButtons(buttons)

			return client.call(
				ctx,
				title === undefined ? { op: "dialog.msgbox", prompt, buttons } : { op: "dialog.msgbox", prompt, buttons, title },
				result => {
					const button = (result as { readonly button?: unknown } | null)?.button

					if (typeof button !== "number" || !Number.isInteger(button) || button < 1 || button > MSGBOX_RESULTS) {
						return hostProtocolError("Invalid dialog reply")
					}

					return numberValue(button, "integer")
				}
			)
		}
	}
}

// VBA's InputBox: the text typed, "" on Cancel. There is no password mode.
function inputBox(client: MacroBridgeClient): MacroNative {
	return {
		call: (ctx, args, names) => {
			const bound = bindArgs(args, names, INPUTBOX_PARAMS)
			const prompt = textArg(ctx, required(bound, 0))
			const title = optionalText(ctx, bound[1])
			const fallback = optionalText(ctx, bound[2])

			return client.call(
				ctx,
				{
					op: "dialog.inputbox",
					prompt,
					...(title === undefined ? {} : { title }),
					...(fallback === undefined ? {} : { default: fallback })
				},
				result => replyText(inputBoxAnswer(result) ?? "")
			)
		}
	}
}

// The functions every host has: MsgBox, InputBox, RGB and QBColor.
export function createMacroCommonNatives(client: MacroBridgeClient): Map<string, MacroNative> {
	return new Map<string, MacroNative>([
		["msgbox", msgBox(client)],
		["inputbox", inputBox(client)],
		["rgb", { call: rgbNative }],
		["qbcolor", { call: qbColorNative }]
	])
}
