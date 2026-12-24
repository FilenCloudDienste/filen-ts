import { type } from "arktype"
import {
	addSlideOp,
	type DeckOp,
	type InsertDeck,
	insertTextBoxOp,
	type ListStyle,
	nextShapeIdOf,
	type Paragraph,
	type ParaProps,
	type Run,
	type RunProps,
	type ShapeRef,
	type SlideRef,
	type TextBody,
	type Xfrm,
	xmlSafeText
} from "@filen/office/core/presentation"
import {
	type RefArea,
	rewriteFormula,
	sameSheet,
	SHEET_MAX_COLS,
	SHEET_MAX_EDIT_CELLS,
	SHEET_MAX_FORMULA_TEXT,
	SHEET_MAX_ROWS,
	type SheetId,
	type SheetRange,
	writtenFormulaProblem,
	MAX_COL_WIDTH,
	MAX_RESIZE_TARGETS,
	MAX_ROW_HEIGHT
} from "@filen/office/core/sheet"
import {
	MACRO_CELL,
	type MacroCallResult,
	type MacroDeckBox,
	type MacroFormatPatch,
	type MacroParagraphPatch,
	type MacroReadReply,
	type MacroReadWhat,
	type MacroReply,
	type MacroReplyTermination,
	type MacroRunPatch,
	type MacroSheetCommand,
	type MacroSheetQuery,
	type MacroSheetQueryResults,
	type MacroSheetQueryType,
	type MacroTypedCells,
	macroMessageBytes
} from "@filen/office/core/macros/bridge/protocol"
import { sanitizeDisplay } from "@filen/office/core/macros/display"
import { MACRO_BRIDGE_LIMITS, MACRO_RUN_LIMITS } from "@filen/office/core/macros/limits"
import { i18n, type PreviewKey } from "@/lib/i18n"
import { log } from "@/lib/log"
import { MacroCallSchema, type ValidMacroCall, type ValidMacroDeckOp } from "@/features/office/macros/bridgeSchemas"

// The page side of the macro bridge: what answers the sandbox's
// calls during one run. One bridge per run (the run controller binds `serve` to the sandbox host's run), bound to the
// one document of the host it is given: no call names a document, so none can reach another.
//
// Every call goes through, in order:
// - One outstanding request. A call that arrives while one is being served is a protocol violation; so is any call
//   after the bridge ended the run.
// - A copy. The message is copied into plain objects and arrays and genuine typed arrays of the page's own. Anything
//   that is not plain data (a prototype other than Object's or Array's, an accessor, a symbol key, an own `__proto__`
//   key, a sparse array, a function) is a protocol violation, and nothing reads the message again, so a getter can
//   neither run twice nor answer differently the second time.
// - The schema (bridgeSchemas.ts): undeclared keys rejected at every level, every range and length checked. Then the
//   checks a schema cannot make (columnar lengths that agree, string indices, spans within their axis, a paste only
//   of this run's own copy). Any failure is a protocol violation: the run ends, it is not a VBA error.
// - The bridge budgets, counted before the host does any work: calls (reads included), cells read per call and per
//   run, cells written, `find` limits and results, formula-preview length and referenced cells, dialogs. Over one, the
//   run ends with an untrappable termination.
// - Formulas. Every formula a macro writes or evaluates passes writtenFormulaProblem (HYPERLINK, INDIRECT, functions
//   this app does not calculate, other workbooks); a refused one is error 1004 in the sandbox, never written.
// - A fresh object. The host is handed only objects this file builds field by field from the checked copy; the deck's
//   DeckOps are built here from primitive fields (buildMacroDeckOp), never taken from the sandbox.
//
// Host time is the sandbox host's to watch (sandboxHost.ts); the signal passed on aborts when the page no longer wants
// the answer.

// ---------------------------------------------------------------------------------------------------------------
// The hosts

// A host's refusal (protection, view-only, a sheet that does not exist): VBA error 1004 with this reason.
export class MacroBridgeRefusal {
	readonly reason: string

	constructor(reason: string) {
		this.reason = reason
	}
}

// A refusal in the app's words (preview namespace), in the language shown when it is made.
export function macroRefusal(key: PreviewKey): MacroBridgeRefusal {
	return new MacroBridgeRefusal(i18n.getFixedT(null, "preview")(key))
}

export type MacroBridgeAnswer<T> = T | MacroBridgeRefusal | Promise<T | MacroBridgeRefusal>

export interface MacroBridgeSheet {
	readonly id: SheetId
	readonly name: string
}

// A sheet's used extent: rows and columns from A1 that hold anything (0 when empty).
export interface MacroSheetExtent {
	readonly rows: number
	readonly cols: number
}

export interface MacroDefinedName {
	readonly name: string
	// En-US formula text, "=" first or not.
	readonly refersTo: string
}

export interface MacroSheetBridgeHost {
	// Resolves once what the synchronous reads below answer from is current for the run (awaited before each call).
	ready?(signal: AbortSignal): Promise<void>
	// Resolves once extent() and definedNames() are current (awaited before a formula preview is costed).
	previewReady?(signal: AbortSignal): Promise<void>
	// What the session holds now, in workbook order: the formula check's sheets and the preview cost's extents.
	sheets(): readonly MacroBridgeSheet[]
	extent(sheet: SheetId): MacroSheetExtent | undefined
	definedNames(): readonly MacroDefinedName[]
	list(signal: AbortSignal): MacroBridgeAnswer<MacroCallResult<"sheet.list">>
	read(
		request: { readonly sheet: SheetId; readonly range: SheetRange; readonly what: MacroReadWhat },
		signal: AbortSignal
	): MacroBridgeAnswer<MacroReadReply>
	write(request: { readonly sheet: SheetId; readonly cells: MacroTypedCells }, signal: AbortSignal): MacroBridgeAnswer<object>
	command(command: MacroSheetCommand, signal: AbortSignal): MacroBridgeAnswer<MacroCallResult<"sheet.command">>
	query(query: MacroSheetQuery, signal: AbortSignal): MacroBridgeAnswer<MacroSheetQueryResults[MacroSheetQueryType]>
	select(
		request: {
			readonly sheet: SheetId
			readonly ranges: readonly SheetRange[]
			readonly active?: { readonly row: number; readonly col: number }
		},
		signal: AbortSignal
	): MacroBridgeAnswer<object>
}

export interface MacroDocxBridgeHost {
	read(request: { readonly from: number; readonly to: number }, signal: AbortSignal): MacroBridgeAnswer<MacroCallResult<"docx.read">>
	replace(request: { readonly from: number; readonly to: number; readonly text: string }, signal: AbortSignal): MacroBridgeAnswer<object>
	format(
		request: { readonly from: number; readonly to: number; readonly run?: MacroRunPatch; readonly paragraph?: MacroParagraphPatch },
		signal: AbortSignal
	): MacroBridgeAnswer<object>
	find(
		request: {
			readonly from: number
			readonly to: number
			readonly text: string
			readonly matchCase: boolean
			readonly wholeWord: boolean
			readonly limit: number
		},
		signal: AbortSignal
	): MacroBridgeAnswer<MacroCallResult<"docx.find">>
}

// A layout node with its ST_SlideLayoutType and name, each undefined when the file has none.
export interface MacroDeckViewLayout {
	readonly ref: SlideRef
	readonly type: string | undefined
	readonly name: string | undefined
}

// What the deck builder reads of the deck as it is now.
export interface MacroDeckView {
	readonly deck: InsertDeck
	// Slides in the deck's order.
	slides(): readonly SlideRef[]
	// The layouts a slide.add's `layout` indexes, as deck.list lists them.
	layouts(): readonly MacroDeckViewLayout[]
	// The ids of a slide's shapes; undefined for a slide the deck does not have.
	shapeIds(slide: SlideRef): ReadonlySet<number> | undefined
	// The shape's box as drawn (a placeholder's inherited one too); undefined when it has none.
	xfrm(target: ShapeRef): Xfrm | undefined
	// The shape's text body as the session holds it; undefined when it has no text frame.
	textBody(target: ShapeRef): Promise<TextBody | undefined>
}

export interface MacroDeckBridgeHost {
	readonly view: MacroDeckView
	// The slides; the bridge adds the layouts from the view, so their order is the one slide.add indexes.
	list(signal: AbortSignal): MacroBridgeAnswer<Omit<MacroCallResult<"deck.list">, "layouts">>
	// One op, applied before the next is built (the next reads what it changed).
	apply(op: DeckOp, signal: AbortSignal): MacroBridgeAnswer<MacroCallResult<"deck.apply">>
}

export interface MacroUiBridgeHost {
	msgbox(
		request: { readonly prompt: string; readonly buttons: number; readonly title?: string },
		signal: AbortSignal
	): MacroBridgeAnswer<MacroCallResult<"dialog.msgbox">>
	inputbox(
		request: { readonly prompt: string; readonly title?: string; readonly default?: string; readonly type?: number },
		signal: AbortSignal
	): MacroBridgeAnswer<MacroCallResult<"dialog.inputbox">>
	status(text: string, signal: AbortSignal): MacroBridgeAnswer<object>
}

export type MacroBridgeHost =
	| { readonly kind: "sheet"; readonly ui: MacroUiBridgeHost; readonly sheet: MacroSheetBridgeHost }
	| { readonly kind: "docx"; readonly ui: MacroUiBridgeHost; readonly docx: MacroDocxBridgeHost }
	| { readonly kind: "deck"; readonly ui: MacroUiBridgeHost; readonly deck: MacroDeckBridgeHost }

// What a run asked of the document, for the run's log line.
export interface MacroBridgeUsage {
	readonly calls: number
	readonly cellsRead: number
	readonly cellsWritten: number
	readonly findResults: number
	readonly previewCells: number
	readonly dialogs: number
}

// ---------------------------------------------------------------------------------------------------------------
// Replies

const BUDGET_MESSAGE = "This macro was stopped: it asked the document for too much"
const DIALOGS_MESSAGE = "This macro was stopped: it showed too many dialogs"
const PROTOCOL_MESSAGE = "This macro was stopped: its sandbox broke the rules"

function terminated(reason: MacroReplyTermination, message: string): MacroReply {
	return Object.freeze({ outcome: "terminated", reason, message })
}

const PROTOCOL_REPLY = terminated("protocol", PROTOCOL_MESSAGE)
const BUDGET_REPLY = terminated("hostBudget", BUDGET_MESSAGE)
const DIALOGS_REPLY = terminated("hostBudget", DIALOGS_MESSAGE)

function refusedReply(reason: string): MacroReply {
	return Object.freeze({ outcome: "refused", reason })
}

// What a call answers once its run has ended or the page aborted it; never read (serve turns an ended run's reply into
// the termination, and the page drops an aborted call's).
const STOPPED_REPLY = refusedReply("stopped")

// A protocol violation or a budget, thrown inside a call's handling and turned into the run's termination.
class Ended extends Error {
	readonly reply: MacroReply
	readonly why: string

	constructor(reply: MacroReply, why: string) {
		super(why)
		this.reply = reply
		this.why = why
	}
}

function violation(why: string): never {
	throw new Ended(PROTOCOL_REPLY, why)
}

function overBudget(which: string): never {
	throw new Ended(BUDGET_REPLY, which)
}

// ---------------------------------------------------------------------------------------------------------------
// The copy

// The deepest a valid call nests (call → command → keys → key → field is 4) and the most values one holds (a
// sheet.write's strings, one per cell, plus its envelope).
const MAX_CALL_DEPTH = 8
const MAX_CALL_NODES = SHEET_MAX_EDIT_CELLS + 100_000

type TypedArrayName = "Uint8Array" | "Uint16Array" | "Uint32Array" | "Float32Array" | "Float64Array"

// %TypedArray%.prototype, whose @@toStringTag getter reads a typed array's own kind from its internal slot
// ([[TypedArrayName]]), so no prototype, own property or subclass can pass one kind off as another.
const TYPED_ARRAY_PROTOTYPE: object = Object.getPrototypeOf(Uint8Array.prototype) as object

function typedArrayKind(value: ArrayBufferView): unknown {
	return Reflect.get(TYPED_ARRAY_PROTOTYPE, Symbol.toStringTag, value)
}

// A copy of each kind, made from its internal slots only (InitializeTypedArrayFromTypedArray): no user code runs.
const TYPED_COPIES: ReadonlyMap<TypedArrayName, (source: ArrayBufferView) => ArrayBufferView> = new Map<
	TypedArrayName,
	(source: ArrayBufferView) => ArrayBufferView
>([
	["Uint8Array", source => new Uint8Array(source as Uint8Array)],
	["Uint16Array", source => new Uint16Array(source as Uint16Array)],
	["Uint32Array", source => new Uint32Array(source as Uint32Array)],
	["Float32Array", source => new Float32Array(source as Float32Array)],
	["Float64Array", source => new Float64Array(source as Float64Array)]
])

interface CopyState {
	nodes: number
}

function dataValue(holder: object, key: string | number): unknown {
	const descriptor = Object.getOwnPropertyDescriptor(holder, key)

	if (descriptor === undefined || !("value" in descriptor) || descriptor.enumerable !== true) {
		return violation("a value that is not plain data")
	}

	return descriptor.value
}

function copyPlain(value: unknown, depth: number, state: CopyState): unknown {
	if (++state.nodes > MAX_CALL_NODES || depth > MAX_CALL_DEPTH) {
		return violation("a message too deep or too large")
	}

	if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
		return value
	}

	if (typeof value !== "object") {
		return violation("a value that is not plain data")
	}

	if (ArrayBuffer.isView(value)) {
		const kind = typedArrayKind(value)
		const copy = typeof kind === "string" ? TYPED_COPIES.get(kind as TypedArrayName) : undefined

		return copy === undefined ? violation("a typed array of a kind no call carries") : copy(value)
	}

	if (Object.getOwnPropertySymbols(value).length > 0) {
		return violation("a symbol key")
	}

	if (Array.isArray(value)) {
		if (Object.getPrototypeOf(value) !== Array.prototype) {
			return violation("an array that is not plain")
		}

		const length = value.length

		// The indices and "length", nothing else: no holes, no named properties.
		if (Object.getOwnPropertyNames(value).length !== length + 1) {
			return violation("an array that is not plain")
		}

		const out: unknown[] = new Array<unknown>(length)

		for (let index = 0; index < length; index++) {
			out[index] = copyPlain(dataValue(value, index), depth + 1, state)
		}

		return out
	}

	const prototype: unknown = Object.getPrototypeOf(value)

	if (prototype !== Object.prototype && prototype !== null) {
		return violation("an object that is not plain")
	}

	const out: Record<string, unknown> = {}

	for (const key of Object.getOwnPropertyNames(value)) {
		if (key === "__proto__") {
			return violation("a __proto__ key")
		}

		const field = dataValue(value, key)

		// An absent optional field, as a structured clone may carry it.
		if (field !== undefined) {
			out[key] = copyPlain(field, depth + 1, state)
		}
	}

	return out
}

// The checked copy of a raw call.
function validCall(raw: unknown): ValidMacroCall {
	const copy = copyPlain(raw, 0, { nodes: 0 })

	if (!(macroMessageBytes(copy) <= MACRO_BRIDGE_LIMITS.messageBytes)) {
		return violation("a message over the size limit")
	}

	const call = MacroCallSchema(copy)

	return call instanceof type.errors ? violation("a message that is no valid call") : call
}

// ---------------------------------------------------------------------------------------------------------------
// Fresh objects

type ValidOf<K extends ValidMacroCall["op"]> = Extract<ValidMacroCall, { op: K }>
type ValidCommand = ValidOf<"sheet.command">["command"]
type ValidQuery = ValidOf<"sheet.query">["query"]
type ValidRange = ValidOf<"sheet.read">["range"]
type ValidFormat = Extract<ValidCommand, { type: "format.apply" }>["patch"]

function range(source: ValidRange): SheetRange {
	return { startRow: source.startRow, startCol: source.startCol, endRow: source.endRow, endCol: source.endCol }
}

function ranges(source: readonly ValidRange[]): SheetRange[] {
	return source.map(range)
}

function cell(source: { readonly row: number; readonly col: number }): { readonly row: number; readonly col: number } {
	return { row: source.row, col: source.col }
}

function rangeCells(source: SheetRange): number {
	return (source.endRow - source.startRow + 1) * (source.endCol - source.startCol + 1)
}

function axisLimit(axis: "rows" | "cols"): number {
	return axis === "rows" ? SHEET_MAX_ROWS : SHEET_MAX_COLS
}

function spans(
	axis: "rows" | "cols",
	source: readonly { readonly at: number; readonly count: number }[]
): { readonly at: number; readonly count: number }[] {
	const limit = axisLimit(axis)

	return source.map(span => (span.at + span.count > limit ? violation("a span past its axis") : { at: span.at, count: span.count }))
}

function formatPatch(source: ValidFormat): MacroFormatPatch {
	const patch: { -readonly [K in keyof MacroFormatPatch]: MacroFormatPatch[K] } = {}

	if (source.bold !== undefined) patch.bold = source.bold
	if (source.italic !== undefined) patch.italic = source.italic
	if (source.underline !== undefined) patch.underline = source.underline
	if (source.font !== undefined) patch.font = source.font
	if (source.size !== undefined) patch.size = source.size
	if (source.color !== undefined) patch.color = source.color
	if (source.fill !== undefined) patch.fill = source.fill
	if (source.align !== undefined) patch.align = source.align
	if (source.valign !== undefined) patch.valign = source.valign
	if (source.wrap !== undefined) patch.wrap = source.wrap
	if (source.numFmt !== undefined) patch.numFmt = source.numFmt

	return patch
}

function runPatch(source: NonNullable<ValidOf<"docx.format">["run"]>): MacroRunPatch {
	const patch: { -readonly [K in keyof MacroRunPatch]: MacroRunPatch[K] } = {}

	if (source.bold !== undefined) patch.bold = source.bold
	if (source.italic !== undefined) patch.italic = source.italic
	if (source.underline !== undefined) patch.underline = source.underline
	if (source.size !== undefined) patch.size = source.size
	if (source.font !== undefined) patch.font = source.font
	if (source.color !== undefined) patch.color = source.color

	return patch
}

function paragraphPatch(source: NonNullable<ValidOf<"docx.format">["paragraph"]>): MacroParagraphPatch {
	const patch: { -readonly [K in keyof MacroParagraphPatch]: MacroParagraphPatch[K] } = {}

	if (source.alignment !== undefined) patch.alignment = source.alignment
	if (source.style !== undefined) patch.style = source.style

	return patch
}

// ---------------------------------------------------------------------------------------------------------------
// Formulas

// Why a written formula is refused: writtenFormulaProblem's verdict as VBA error 1004's text. Undefined: allowed.
// `sheet` is the sheet it goes on or is evaluated on. A formula referencing its own cell is Excel's circular warning,
// not a refusal, so no cell is given. The text is only made for a refusal, never for an allowed formula.
function formulaRefusal(formula: string, sheet: SheetId, sheets: readonly MacroBridgeSheet[]): MacroBridgeRefusal | undefined {
	if (formula.length > SHEET_MAX_FORMULA_TEXT) {
		return macroRefusal("previewOfficeMacroRefusedFormulaTooLong")
	}

	const own = sheets.find(entry => entry.id === sheet)

	if (own === undefined) {
		return macroRefusal("previewOfficeMacroRefusedNoSheet")
	}

	const problem = writtenFormulaProblem(formula, { sheets: sheets.map(entry => entry.name), sheet: own.name })

	if (problem === null || problem.kind === "circular") {
		return undefined
	}

	switch (problem.kind) {
		case "malformed":
			return macroRefusal("previewOfficeMacroRefusedFormulaInvalid")
		case "function": {
			const t = i18n.getFixedT(null, "preview")

			return new MacroBridgeRefusal(
				problem.refused
					? t("previewOfficeMacroRefusedFunctionBlocked", { name: problem.name })
					: t("previewOfficeMacroRefusedFunctionUnknown", { name: problem.name })
			)
		}
		case "reference":
			return macroRefusal("previewOfficeMacroRefusedFormulaReference")
	}
}

// Whether an entry is read as a formula (parseCellInput's own rule).
function isFormula(entry: string): boolean {
	return entry.length > 1 && entry.startsWith("=")
}

// Functions whose references are computed, so what they read is not known: charged the whole workbook. INDIRECT is
// refused before this is asked.
const DYNAMIC_FUNCTIONS: ReadonlySet<string> = new Set(["OFFSET"])
// How deep defined names are followed; past it a name is charged the whole workbook.
const NAME_DEPTH = 4

const QUOTE = 0x22
const APOSTROPHE = 0x27
const BRACKET_OPEN = 0x5b
const BRACKET_CLOSE = 0x5d
const PAREN_OPEN = 0x28

function wordStart(code: number): boolean {
	return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f || code === 0x5c || code > 0x7f
}

function wordPart(code: number): boolean {
	return wordStart(code) || (code >= 0x30 && code <= 0x39) || code === 0x2e
}

// The words of a formula outside its strings, quoted sheet names and brackets, upper case, with whether each is a
// call (followed by "(").
function formulaWords(formula: string): { readonly word: string; readonly call: boolean }[] {
	const words: { readonly word: string; readonly call: boolean }[] = []
	let index = 0

	while (index < formula.length) {
		const code = formula.charCodeAt(index)

		if (code === QUOTE || code === APOSTROPHE) {
			index++

			while (index < formula.length) {
				if (formula.charCodeAt(index) === code) {
					if (formula.charCodeAt(index + 1) === code) {
						index += 2

						continue
					}

					break
				}

				index++
			}

			index++
		} else if (code === BRACKET_OPEN) {
			const close = formula.indexOf(String.fromCharCode(BRACKET_CLOSE), index)

			index = close < 0 ? formula.length : close + 1
		} else if (wordStart(code)) {
			const start = index

			while (index < formula.length && wordPart(formula.charCodeAt(index))) {
				index++
			}

			const word = formula.slice(start, index).toUpperCase()
			let next = index

			while (formula.charCodeAt(next) === 0x20) {
				next++
			}

			words.push({ word, call: formula.charCodeAt(next) === PAREN_OPEN })
		} else {
			index++
		}
	}

	return words
}

// The cells of `area` inside a sheet's used extent: what the engine reads of it.
function clippedCells(area: RefArea, extent: MacroSheetExtent | undefined): number {
	if (extent === undefined) {
		return 0
	}

	const startRow = area.kind === "cols" ? 0 : Math.min(area.startRow, area.endRow)
	const endRow = area.kind === "cols" ? extent.rows - 1 : Math.min(Math.max(area.startRow, area.endRow), extent.rows - 1)
	const startCol = area.kind === "rows" ? 0 : Math.min(area.startCol, area.endCol)
	const endCol = area.kind === "rows" ? extent.cols - 1 : Math.min(Math.max(area.startCol, area.endCol), extent.cols - 1)

	return Math.max(0, endRow - startRow + 1) * Math.max(0, endCol - startCol + 1)
}

interface PreviewContext {
	readonly sheets: readonly MacroBridgeSheet[]
	readonly extent: (sheet: SheetId) => MacroSheetExtent | undefined
	readonly names: ReadonlyMap<string, readonly string[]>
	readonly workbook: number
}

function extentCells(extent: MacroSheetExtent | undefined): number {
	return extent === undefined ? 0 : Math.max(0, extent.rows) * Math.max(0, extent.cols)
}

// What one preview's costing has learned: each defined name's cost, costed once, and the names being costed now (a
// name met again inside itself is a cycle).
interface PreviewCosting {
	readonly named: Map<string, number>
	readonly open: Set<string>
	// Past this the preview is refused whatever the rest costs, so costing stops there.
	readonly cap: number
}

// The cells a formula (without "=") references on `sheet`, clipped to each sheet's used extent, as the page measures
// a preview's cost: references, 3-D spans over every sheet between, defined names followed to what they
// reference (each costed once; a cycle or a chain deeper than NAME_DEPTH is charged the whole workbook), and the whole
// workbook for a function whose references are computed. Stops once the total passes the costing's cap.
function referencedCells(formula: string, sheet: SheetId, context: PreviewContext, costing: PreviewCosting, depth: number): number {
	const indexOf = (name: string): number => context.sheets.findIndex(entry => sameSheet(entry.name, name))
	let cells = 0

	rewriteFormula(formula, ref => {
		if (cells > costing.cap || ref.external || ref.area === null) {
			return undefined
		}

		const area = ref.area

		if (ref.sheet === null) {
			cells += clippedCells(area, context.extent(sheet))
		} else {
			const first = indexOf(ref.sheet)
			const last = ref.lastSheet === null ? first : indexOf(ref.lastSheet)

			if (first < 0 || last < 0) {
				return undefined
			}

			for (let at = Math.min(first, last); at <= Math.max(first, last); at++) {
				const target = context.sheets[at]

				cells += target === undefined ? 0 : clippedCells(area, context.extent(target.id))
			}
		}

		return undefined
	})

	for (const { word, call } of formulaWords(formula)) {
		if (cells > costing.cap) {
			return cells
		}

		if (call) {
			if (DYNAMIC_FUNCTIONS.has(word)) {
				cells += context.workbook
			}

			continue
		}

		const refersTo = context.names.get(word)

		if (refersTo !== undefined) {
			cells += nameCells(word, refersTo, sheet, context, costing, depth + 1)
		}
	}

	return cells
}

// A defined name's cost, costed once per preview.
function nameCells(
	name: string,
	refersTo: readonly string[],
	sheet: SheetId,
	context: PreviewContext,
	costing: PreviewCosting,
	depth: number
): number {
	const known = costing.named.get(name)

	if (known !== undefined) {
		return known
	}

	if (depth > NAME_DEPTH || costing.open.has(name)) {
		return context.workbook
	}

	costing.open.add(name)

	let cells = 0

	for (const entry of refersTo) {
		if (cells > costing.cap) {
			break
		}

		cells += referencedCells(entry.startsWith("=") ? entry.slice(1) : entry, sheet, context, costing, depth)
	}

	costing.open.delete(name)
	costing.named.set(name, cells)

	return cells
}

// ---------------------------------------------------------------------------------------------------------------
// Deck ops from primitives

const EMU_ROTATION = 60_000
const FULL_TURN = 360 * EMU_ROTATION

type MutableRunProps = { -readonly [K in keyof RunProps]: RunProps[K] }

// Run properties without the two that carry a link, so new or reformatted text never takes one on.
function linkFree(rPr: RunProps): RunProps {
	if (rPr.hlinkClick === undefined && rPr.hlinkMouseOver === undefined) {
		return rPr
	}

	const out: MutableRunProps = { ...rPr }

	delete out.hlinkClick
	delete out.hlinkMouseOver

	return out
}

function linkFreePara(pPr: ParaProps): ParaProps {
	return pPr.defRPr === undefined ? pPr : { ...pPr, defRPr: linkFree(pPr.defRPr) }
}

function linkFreeList(style: ListStyle): ListStyle {
	return {
		...(style.def === undefined ? {} : { def: linkFreePara(style.def) }),
		levels: style.levels.map(level => (level === undefined ? undefined : linkFreePara(level)))
	}
}

function firstRunProps(body: TextBody): RunProps {
	for (const paragraph of body.paragraphs) {
		for (const run of paragraph.runs) {
			if (run.kind !== "opaque") {
				return run.rPr
			}
		}
	}

	return body.paragraphs[0]?.endRPr ?? {}
}

// A new body for `text` (paragraphs split at "\r", line breaks at "\v", as TextRange.Text writes them): the first
// run's properties for every run, each paragraph the properties of the paragraph at its place (or the last), the body
// and list properties kept; no link anywhere. No source ref of the old body comes along.
function newTextBody(old: TextBody, text: string): TextBody {
	const rPr = linkFree(firstRunProps(old))
	const lines = text.split(/\r\n?|\n/u)
	const paragraphs: Paragraph[] = lines.map((line, index) => {
		const template = old.paragraphs[Math.min(index, old.paragraphs.length - 1)]
		const runs: Run[] = []

		line.split("\v").forEach((segment, at) => {
			if (at > 0) {
				runs.push({ kind: "br", rPr })
			}

			const safe = xmlSafeText(segment)

			if (safe.length > 0) {
				runs.push({ kind: "r", text: safe, rPr })
			}
		})

		return { pPr: template === undefined ? {} : linkFreePara(template.pPr), runs, endRPr: rPr }
	})

	return {
		bodyPr: { ...old.bodyPr },
		...(old.lstStyle === undefined ? {} : { lstStyle: linkFreeList(old.lstStyle) }),
		paragraphs
	}
}

function hexRgb(rgb: number): string {
	return rgb.toString(16).toUpperCase().padStart(6, "0")
}

// The body with bold, size and colour set on all of its text (fields and line breaks too). Nothing else changes: a
// link already on a run stays on that run (it is the document's), and no run gains one; content kept as source stays
// as it is.
function formattedTextBody(old: TextBody, patch: { readonly bold?: boolean; readonly size?: number; readonly color?: number }): TextBody {
	const apply = (rPr: RunProps): RunProps => {
		const out: MutableRunProps = { ...rPr }

		if (patch.bold !== undefined) out.b = patch.bold
		if (patch.size !== undefined) out.sz = Math.round(patch.size * 100)
		if (patch.color !== undefined) out.fill = { kind: "solid", color: { kind: "srgb", rgb: hexRgb(patch.color) } }

		return out
	}

	return {
		bodyPr: { ...old.bodyPr },
		...(old.lstStyle === undefined ? {} : { lstStyle: old.lstStyle }),
		paragraphs: old.paragraphs.map(paragraph => ({
			pPr: paragraph.pPr,
			runs: paragraph.runs.map((run): Run => (run.kind === "opaque" ? run : { ...run, rPr: apply(run.rPr) })),
			endRPr: apply(paragraph.endRPr ?? {}),
			...(paragraph.src === undefined ? {} : { src: paragraph.src })
		}))
	}
}

function slideOf(view: MacroDeckView, id: number): SlideRef | undefined {
	return view.slides().find(ref => ref === id)
}

// The shape an op names, when its slide and it exist.
function shapeOf(view: MacroDeckView, slideId: number, shapeId: number): ShapeRef | MacroBridgeRefusal {
	const slide = slideOf(view, slideId)

	if (slide === undefined) {
		return macroRefusal("previewOfficeMacroRefusedNoSlide")
	}

	return view.shapeIds(slide)?.has(shapeId) === true ? { slide, id: shapeId } : macroRefusal("previewOfficeMacroRefusedNoShape")
}

// The DeckOp of a primitive MacroDeckOp, built against the deck as it is now. The
// sandbox's op gives numbers, booleans and plain strings only; every TextBody, ShapeNode and Xfrm here is built by
// this function, so no link, picture, media or markup can come from the macro.
export async function buildMacroDeckOp(op: ValidMacroDeckOp, view: MacroDeckView): Promise<DeckOp | MacroBridgeRefusal> {
	switch (op.op) {
		case "text.set":
		case "text.format": {
			const target = shapeOf(view, op.slide, op.shape)

			if (target instanceof MacroBridgeRefusal) {
				return target
			}

			const body = await view.textBody(target)

			if (body === undefined) {
				return macroRefusal("previewOfficeMacroRefusedNoTextFrame")
			}

			const next =
				op.op === "text.set"
					? newTextBody(body, op.text)
					: formattedTextBody(body, {
							...(op.bold === undefined ? {} : { bold: op.bold }),
							...(op.size === undefined ? {} : { size: op.size }),
							...(op.color === undefined ? {} : { color: op.color })
						})

			return { family: "text", kind: "setText", target, body: next }
		}
		case "shape.xfrm": {
			const target = shapeOf(view, op.slide, op.shape)

			if (target instanceof MacroBridgeRefusal) {
				return target
			}

			const base = view.xfrm(target)

			if (base === undefined) {
				return macroRefusal("previewOfficeMacroRefusedNoPosition")
			}

			const xfrm: Xfrm = {
				x: op.x ?? base.x,
				y: op.y ?? base.y,
				cx: op.width ?? base.cx,
				cy: op.height ?? base.cy,
				rot: op.rotation === undefined ? base.rot : Math.round(op.rotation * EMU_ROTATION) % FULL_TURN,
				flipH: base.flipH,
				flipV: base.flipV,
				...(base.chX === undefined ? {} : { chX: base.chX }),
				...(base.chY === undefined ? {} : { chY: base.chY }),
				...(base.chCx === undefined ? {} : { chCx: base.chCx }),
				...(base.chCy === undefined ? {} : { chCy: base.chCy })
			}

			return { family: "shape", kind: "setXfrm", target, xfrm }
		}
		case "shape.visible":
		case "shape.delete": {
			const target = shapeOf(view, op.slide, op.shape)

			if (target instanceof MacroBridgeRefusal) {
				return target
			}

			return op.op === "shape.visible"
				? { family: "shape", kind: "setHidden", slide: target.slide, shapes: [target.id], hidden: !op.visible }
				: { family: "shape", kind: "delete", slide: target.slide, shapes: [target.id] }
		}
		case "shape.name": {
			const target = shapeOf(view, op.slide, op.shape)

			return target instanceof MacroBridgeRefusal ? target : { family: "shape", kind: "setName", target, name: xmlSafeText(op.name) }
		}
		case "shape.addTextbox": {
			const slide = slideOf(view, op.slide)
			const ids = slide === undefined ? undefined : view.shapeIds(slide)

			if (slide === undefined || ids === undefined) {
				return macroRefusal("previewOfficeMacroRefusedNoSlide")
			}

			const box: Xfrm = { x: op.x, y: op.y, cx: op.width, cy: op.height, rot: 0, flipH: false, flipV: false }
			const insert = insertTextBoxOp(view.deck, slide, nextShapeIdOf(ids), box)

			if (!op.vertical || insert.family !== "shape" || insert.kind !== "insert" || insert.shape.text === undefined) {
				return insert
			}

			const text = insert.shape.text

			return { ...insert, shape: { ...insert.shape, text: { ...text, bodyPr: { ...text.bodyPr, vertical: "vert" } } } }
		}
		case "slide.add": {
			const layout = view.layouts()[op.layout]

			if (layout === undefined) {
				return macroRefusal("previewOfficeMacroRefusedNoLayout")
			}

			return op.index > view.slides().length ? macroRefusal("previewOfficeMacroRefusedSlideIndex") : addSlideOp(op.index, layout.ref)
		}
		case "slide.duplicate":
		case "slide.delete": {
			const slides = view.slides()
			const at = slides.findIndex(ref => ref === op.slide)
			const slide = slides[at]

			if (slide === undefined) {
				return macroRefusal("previewOfficeMacroRefusedNoSlide")
			}

			return op.op === "slide.duplicate"
				? { family: "slide", kind: "duplicate", slide, at: at + 1 }
				: { family: "slide", kind: "delete", slides: [slide] }
		}
	}
}

// ---------------------------------------------------------------------------------------------------------------
// The bridge

const AXIS_MAX_PX = Object.freeze({ rows: MAX_ROW_HEIGHT, cols: MAX_COL_WIDTH })

export class MacroBridge {
	private readonly host: MacroBridgeHost
	private pending = false
	private ended = false
	private calls = 0
	private cellsRead = 0
	private cellsWritten = 0
	private findResults = 0
	private previewCells = 0
	private dialogs = 0
	// The clips of this run's own copies: the only ones a paste may name.
	private readonly clips = new Set<number>()

	constructor(host: MacroBridgeHost) {
		this.host = host
	}

	usage(): MacroBridgeUsage {
		return {
			calls: this.calls,
			cellsRead: this.cellsRead,
			cellsWritten: this.cellsWritten,
			findResults: this.findResults,
			previewCells: this.previewCells,
			dialogs: this.dialogs
		}
	}

	// The sandbox host's MacroCallServer.
	readonly serve = async (raw: unknown, signal: AbortSignal): Promise<MacroReply> => {
		if (this.ended) {
			return this.end(PROTOCOL_REPLY, "a call after the run was ended")
		}

		if (this.pending) {
			return this.end(PROTOCOL_REPLY, "a second outstanding call")
		}

		this.pending = true

		try {
			const reply = await this.handle(raw, signal)

			// A second call arrived while this one was served: the run is over.
			return this.hasEnded() ? PROTOCOL_REPLY : reply
		} catch (e) {
			if (e instanceof Ended) {
				return this.end(e.reply, e.why)
			}

			throw e
		} finally {
			this.pending = false
		}
	}

	// Read through a call: the flag may have changed while a call was awaited.
	private hasEnded(): boolean {
		return this.ended
	}

	// Whether the run has ended or the page no longer wants this call's answer (host time, Stop), read through a call
	// for the same reason.
	private stopped(signal: AbortSignal): boolean {
		return this.ended || signal.aborted
	}

	private end(reply: MacroReply, why: string): MacroReply {
		this.ended = true

		if (reply === PROTOCOL_REPLY) {
			log.warn("macroBridge", `protocol violation: ${why}`)
		}

		return reply
	}

	private async handle(raw: unknown, signal: AbortSignal): Promise<MacroReply> {
		if (++this.calls > MACRO_BRIDGE_LIMITS.callsPerRun) {
			return overBudget("calls")
		}

		const call = validCall(raw)
		const host = this.host

		switch (call.op) {
			case "dialog.msgbox":
			case "dialog.inputbox":
			case "status":
				return this.ui(call, host.ui, signal)
			case "sheet.list":
			case "sheet.read":
			case "sheet.write":
			case "sheet.command":
			case "sheet.query":
			case "ui.select":
				return host.kind === "sheet" ? this.sheet(call, host.sheet, signal) : violation("a spreadsheet call in another document")
			case "docx.read":
			case "docx.replace":
			case "docx.format":
			case "docx.find":
				return host.kind === "docx" ? this.docx(call, host.docx, signal) : violation("a document call in another document")
			case "deck.list":
			case "deck.apply":
				return host.kind === "deck" ? this.deck(call, host.deck, signal) : violation("a presentation call in another document")
		}
	}

	private async ui(
		call: ValidOf<"dialog.msgbox" | "dialog.inputbox" | "status">,
		ui: MacroUiBridgeHost,
		signal: AbortSignal
	): Promise<MacroReply> {
		if (call.op === "status") {
			return answer(ui.status(sanitizeDisplay(call.text, "status"), signal))
		}

		if (++this.dialogs > MACRO_RUN_LIMITS.dialogs) {
			throw new Ended(DIALOGS_REPLY, "dialogs")
		}

		// Attacker text, sanitized again here (the sandbox did, and the dialog renders it inside <bdi>).
		const prompt = sanitizeDisplay(call.prompt, "dialogBody")
		const title = call.title === undefined ? undefined : sanitizeDisplay(call.title, "dialogTitle")

		if (call.op === "dialog.msgbox") {
			return answer(
				ui.msgbox(title === undefined ? { prompt, buttons: call.buttons } : { prompt, buttons: call.buttons, title }, signal)
			)
		}

		return answer(
			ui.inputbox(
				{
					prompt,
					...(title === undefined ? {} : { title }),
					...(call.default === undefined ? {} : { default: sanitizeDisplay(call.default, "dialogBody") }),
					...(call.type === undefined ? {} : { type: call.type })
				},
				signal
			)
		)
	}

	// -----------------------------------------------------------------------------------------------------------
	// Spreadsheet

	private async sheet(
		call: ValidOf<"sheet.list" | "sheet.read" | "sheet.write" | "sheet.command" | "sheet.query" | "ui.select">,
		sheet: MacroSheetBridgeHost,
		signal: AbortSignal
	): Promise<MacroReply> {
		await sheet.ready?.(signal)

		if (this.stopped(signal)) {
			return STOPPED_REPLY
		}

		switch (call.op) {
			case "sheet.list":
				return answer(sheet.list(signal))
			case "sheet.read": {
				const area = range(call.range)
				const cells = rangeCells(area)

				if (cells > MACRO_BRIDGE_LIMITS.cellsPerRead || this.cellsRead + cells > MACRO_BRIDGE_LIMITS.cellsReadPerRun) {
					return overBudget("cells read")
				}

				this.cellsRead += cells

				return answer(sheet.read({ sheet: call.sheet, range: area, what: call.what }, signal))
			}
			case "sheet.write":
				return this.write(call, sheet, signal)
			case "sheet.command":
				return this.command(call.command, sheet, signal)
			case "sheet.query":
				return this.query(call.query, sheet, signal)
			case "ui.select":
				return answer(
					sheet.select(
						{
							sheet: call.sheet,
							ranges: ranges(call.ranges),
							...(call.active === undefined ? {} : { active: cell(call.active) })
						},
						signal
					)
				)
		}
	}

	private async write(call: ValidOf<"sheet.write">, sheet: MacroSheetBridgeHost, signal: AbortSignal): Promise<MacroReply> {
		const { rows, cols, kinds, numbers, strings } = call.cells
		const count = rows.length

		if (count === 0 || count > SHEET_MAX_EDIT_CELLS || cols.length !== count || kinds.length !== count || numbers.length !== count) {
			return violation("columns of a write that do not agree")
		}

		if (strings.length > count) {
			return violation("more strings than cells in a write")
		}

		if (this.cellsWritten + count > MACRO_BRIDGE_LIMITS.cellsWrittenPerRun) {
			return overBudget("cells written")
		}

		this.cellsWritten += count

		let refusal: MacroBridgeRefusal | undefined
		let sheets: readonly MacroBridgeSheet[] | undefined
		// The cells whose formula is refused: never written. The rest of the write is (the client coalesces writes of
		// earlier statements into the one that ends with the formula).
		let refused: Set<number> | undefined

		for (let i = 0; i < count; i++) {
			const row = rows[i] ?? SHEET_MAX_ROWS
			const col = cols[i] ?? SHEET_MAX_COLS
			const number = numbers[i] ?? Number.NaN

			if (row >= SHEET_MAX_ROWS || col >= SHEET_MAX_COLS) {
				return violation("a cell past the sheet")
			}

			switch (kinds[i]) {
				case MACRO_CELL.EMPTY:
					break
				case MACRO_CELL.NUMBER:
				case MACRO_CELL.DATE:
					if (!Number.isFinite(number)) {
						return violation("a number that is not finite")
					}

					break
				case MACRO_CELL.BOOLEAN:
					if (number !== 0 && number !== 1) {
						return violation("a boolean that is neither 0 nor 1")
					}

					break
				case MACRO_CELL.ERROR:
					if (!Number.isInteger(number) || Math.abs(number) > 2 ** 31) {
						return violation("an error code that is not an integer")
					}

					break
				case MACRO_CELL.STRING:
				case MACRO_CELL.ENTRY: {
					const text = Number.isInteger(number) ? strings[number] : undefined

					if (text === undefined) {
						return violation("a string index past the strings")
					}

					if (kinds[i] === MACRO_CELL.ENTRY && isFormula(text)) {
						sheets ??= sheet.sheets()

						const problem = formulaRefusal(text, call.sheet, sheets)

						if (problem !== undefined) {
							refusal ??= problem
							refused ??= new Set()
							refused.add(i)
						}
					}

					break
				}
				default:
					return violation("an unknown cell kind")
			}
		}

		if (refusal === undefined || refused === undefined) {
			return answer(sheet.write({ sheet: call.sheet, cells: { rows, cols, kinds, numbers, strings } }, signal))
		}

		const rest = withoutCells(call.cells, refused)

		if (rest !== null) {
			const written = await answer(sheet.write({ sheet: call.sheet, cells: rest }, signal))

			if (written.outcome !== "ok") {
				return written
			}
		}

		return refusedReply(refusal.reason)
	}

	private async command(command: ValidCommand, sheet: MacroSheetBridgeHost, signal: AbortSignal): Promise<MacroReply> {
		let fresh: MacroSheetCommand

		switch (command.type) {
			case "cells.clear":
				fresh = { type: "cells.clear", sheet: command.sheet, ranges: ranges(command.ranges), what: command.what }
				break
			case "format.apply":
				fresh = { type: "format.apply", sheet: command.sheet, ranges: ranges(command.ranges), patch: formatPatch(command.patch) }
				break
			case "axis.insert":
			case "axis.delete":
				fresh = { type: command.type, sheet: command.sheet, axis: command.axis, spans: spans(command.axis, command.spans) }
				break
			case "axis.resize": {
				const { indices, sizes, axis } = command
				const limit = axisLimit(axis)
				// The model clamps every size to the sheet's own limits.
				const largest = AXIS_MAX_PX[axis]

				if (indices.length === 0 || indices.length > MAX_RESIZE_TARGETS || sizes.length !== indices.length) {
					return violation("a resize whose sizes do not agree")
				}

				for (let i = 0; i < indices.length; i++) {
					const size = sizes[i] ?? 0

					if ((indices[i] ?? limit) >= limit || !(Number.isNaN(size) || (size > 0 && size <= largest))) {
						return violation("a resize past its axis or size")
					}
				}

				fresh = { type: "axis.resize", sheet: command.sheet, axis, indices, sizes }
				break
			}
			case "sheet.add":
				fresh = {
					type: "sheet.add",
					...(command.name === undefined ? {} : { name: command.name }),
					...(command.index === undefined ? {} : { index: command.index })
				}
				break
			case "sheet.rename":
				fresh = { type: "sheet.rename", sheet: command.sheet, name: command.name }
				break
			case "sort.apply":
				fresh = {
					type: "sort.apply",
					sheet: command.sheet,
					range: range(command.range),
					orientation: command.orientation,
					header: command.header,
					caseSensitive: command.caseSensitive,
					keys: command.keys.map(key => ({ index: key.index, descending: key.descending }))
				}
				break
			case "clipboard.paste":
				if (!this.clips.has(command.clip)) {
					return violation("a paste of a clip this run did not copy")
				}

				fresh = {
					type: "clipboard.paste",
					sheet: command.sheet,
					at: cell(command.at),
					clip: command.clip,
					...(command.values === undefined ? {} : { values: command.values }),
					...(command.target === undefined ? {} : { target: range(command.target) })
				}
				break
		}

		return answer(sheet.command(fresh, signal))
	}

	private async query(query: ValidQuery, sheet: MacroSheetBridgeHost, signal: AbortSignal): Promise<MacroReply> {
		switch (query.type) {
			case "navigate":
				return answer(
					sheet.query(
						{ type: "navigate", sheet: query.sheet, row: query.row, col: query.col, direction: query.direction },
						signal
					)
				)
			case "dataRegion":
				return answer(sheet.query({ type: "dataRegion", sheet: query.sheet, row: query.row, col: query.col }, signal))
			case "find": {
				this.admitFind(query.limit)

				const reply = await answer(
					sheet.query(
						{
							type: "find",
							sheet: query.sheet,
							...(query.within === undefined ? {} : { within: ranges(query.within) }),
							text: query.text,
							matchCase: query.matchCase,
							wholeCell: query.wholeCell,
							lookIn: query.lookIn,
							...(query.from === undefined ? {} : { from: cell(query.from) }),
							...(query.start === undefined ? {} : { start: query.start }),
							limit: query.limit
						},
						signal
					)
				)

				this.countFound(reply, result => (result as Partial<MacroSheetQueryResults["find"]>).cells, query.limit)

				return reply
			}
			case "formulaPreview":
				return this.preview(query.sheet, query.formula, sheet, signal)
			case "copy": {
				const reply = await answer(sheet.query({ type: "copy", sheet: query.sheet, range: range(query.range) }, signal))
				const clip = reply.outcome === "ok" ? (reply.result as Partial<{ readonly clip: unknown }> | null)?.clip : undefined

				if (typeof clip === "number") {
					this.clips.add(clip)
				}

				return reply
			}
			case "axisSize":
				return answer(
					sheet.query({ type: "axisSize", sheet: query.sheet, axis: query.axis, spans: spans(query.axis, query.spans) }, signal)
				)
			case "shapes":
				return answer(sheet.query({ type: "shapes", sheet: query.sheet }, signal))
			case "names":
				return answer(sheet.query({ type: "names" }, signal))
		}
	}

	// Evaluate and WorksheetFunction: the formula checked, then its referenced cells counted against the per-call and
	// per-run caps before the engine sees it.
	private async preview(sheetId: SheetId, formula: string, sheet: MacroSheetBridgeHost, signal: AbortSignal): Promise<MacroReply> {
		if (formula.length > MACRO_BRIDGE_LIMITS.previewFormulaChars) {
			return overBudget("formula preview length")
		}

		const sheets = sheet.sheets()

		if (!isFormula(formula) || formulaRefusal(formula, sheetId, sheets) !== undefined) {
			const refused: MacroSheetQueryResults["formulaPreview"] = { refused: "formula" }

			return { outcome: "ok", result: refused }
		}

		await sheet.previewReady?.(signal)

		if (this.stopped(signal)) {
			return STOPPED_REPLY
		}

		const names = new Map<string, string[]>()

		for (const entry of sheet.definedNames()) {
			const key = entry.name.toUpperCase()
			const list = names.get(key)

			if (list === undefined) {
				names.set(key, [entry.refersTo])
			} else {
				list.push(entry.refersTo)
			}
		}

		const extent = (id: SheetId): MacroSheetExtent | undefined => sheet.extent(id)
		let workbook = 0

		for (const entry of sheets) {
			workbook += extentCells(extent(entry.id))
		}

		const cells = referencedCells(
			formula.slice(1),
			sheetId,
			{ sheets, extent, names, workbook },
			{ named: new Map(), open: new Set(), cap: MACRO_BRIDGE_LIMITS.previewCellsPerCall },
			0
		)

		if (cells > MACRO_BRIDGE_LIMITS.previewCellsPerCall || this.previewCells + cells > MACRO_BRIDGE_LIMITS.previewCellsPerRun) {
			return overBudget("formula preview cells")
		}

		this.previewCells += cells

		return answer(sheet.query({ type: "formulaPreview", sheet: sheetId, formula }, signal))
	}

	private admitFind(limit: number): void {
		if (limit > MACRO_BRIDGE_LIMITS.findLimitPerCall || this.findResults + limit > MACRO_BRIDGE_LIMITS.findResultsPerRun) {
			overBudget("find")
		}
	}

	// A find's results (pairs in a Uint32Array), counted toward the run's; never more than its limit.
	private countFound(reply: MacroReply, pairs: (result: unknown) => unknown, limit: number): void {
		if (reply.outcome !== "ok" || reply.result === null || typeof reply.result !== "object") {
			return
		}

		const found = pairs(reply.result)

		this.findResults += found instanceof Uint32Array ? Math.min(limit, Math.floor(found.length / 2)) : 0
	}

	// -----------------------------------------------------------------------------------------------------------
	// Word

	private async docx(
		call: ValidOf<"docx.read" | "docx.replace" | "docx.format" | "docx.find">,
		docx: MacroDocxBridgeHost,
		signal: AbortSignal
	): Promise<MacroReply> {
		if (call.from > call.to) {
			return violation("a story range that ends before it starts")
		}

		switch (call.op) {
			case "docx.read":
				return answer(docx.read({ from: call.from, to: call.to }, signal))
			case "docx.replace":
				return answer(docx.replace({ from: call.from, to: call.to, text: call.text }, signal))
			case "docx.format":
				return answer(
					docx.format(
						{
							from: call.from,
							to: call.to,
							...(call.run === undefined ? {} : { run: runPatch(call.run) }),
							...(call.paragraph === undefined ? {} : { paragraph: paragraphPatch(call.paragraph) })
						},
						signal
					)
				)
			case "docx.find": {
				this.admitFind(call.limit)

				const reply = await answer(
					docx.find(
						{
							from: call.from,
							to: call.to,
							text: call.text,
							matchCase: call.matchCase,
							wholeWord: call.wholeWord,
							limit: call.limit
						},
						signal
					)
				)

				this.countFound(reply, result => (result as Partial<MacroCallResult<"docx.find">>).matches, call.limit)

				return reply
			}
		}
	}

	// -----------------------------------------------------------------------------------------------------------
	// PowerPoint

	private async deck(call: ValidOf<"deck.list" | "deck.apply">, deck: MacroDeckBridgeHost, signal: AbortSignal): Promise<MacroReply> {
		if (call.op === "deck.list") {
			const listed = await deck.list(signal)

			if (listed instanceof MacroBridgeRefusal) {
				return refusedReply(listed.reason)
			}

			const layouts = deck.view.layouts().map(layout => ({ type: layout.type ?? "cust", name: layout.name ?? "" }))

			return { outcome: "ok", result: { slides: listed.slides, layouts } }
		}

		// Each op built against the deck as the ones before it left it; a refusal stops there (those before stay, as a
		// VBA statement's earlier effects do).
		// A run that has ended (another call, the host-time limit or Stop) changes nothing more.
		const boxes = new Map<string, MacroDeckBox>()

		for (const op of call.ops) {
			if (this.stopped(signal)) {
				return STOPPED_REPLY
			}

			const built = await buildMacroDeckOp(op, deck.view)

			if (built instanceof MacroBridgeRefusal) {
				return refusedReply(built.reason)
			}

			if (this.stopped(signal)) {
				return STOPPED_REPLY
			}

			const applied = await deck.apply(built, signal)

			if (applied instanceof MacroBridgeRefusal) {
				return refusedReply(applied.reason)
			}

			for (const box of applied.boxes ?? []) {
				boxes.set(`${String(box.slide)}:${String(box.shape)}`, box)
			}
		}

		return { outcome: "ok", result: boxes.size === 0 ? {} : { boxes: [...boxes.values()] } }
	}
}

// A checked write's cells without those at `dropped`, strings renumbered; null when none is left.
export function withoutCells(cells: MacroTypedCells, dropped: ReadonlySet<number>): MacroTypedCells | null {
	const count = cells.rows.length - dropped.size

	if (count <= 0) {
		return null
	}

	const rows = new Uint32Array(count)
	const cols = new Uint16Array(count)
	const kinds = new Uint8Array(count)
	const numbers = new Float64Array(count)
	const strings: string[] = []
	let at = 0

	for (let i = 0; i < cells.rows.length; i++) {
		if (dropped.has(i)) {
			continue
		}

		const kind = cells.kinds[i] ?? MACRO_CELL.EMPTY

		rows[at] = cells.rows[i] ?? 0
		cols[at] = cells.cols[i] ?? 0
		kinds[at] = kind

		if (kind === MACRO_CELL.STRING || kind === MACRO_CELL.ENTRY) {
			numbers[at] = strings.length
			strings.push(cells.strings[cells.numbers[i] ?? 0] ?? "")
		} else {
			numbers[at] = cells.numbers[i] ?? 0
		}

		at++
	}

	return { rows, cols, kinds, numbers, strings }
}

async function answer<T>(pending: MacroBridgeAnswer<T>): Promise<MacroReply> {
	const result = await pending

	return result instanceof MacroBridgeRefusal ? refusedReply(result.reason) : { outcome: "ok", result }
}
