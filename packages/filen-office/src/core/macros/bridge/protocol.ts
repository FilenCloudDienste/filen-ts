import {
	SheetValueKind,
	type SheetAxis,
	type SheetBlockStyle,
	type SheetBlockWhat,
	type SheetFormatBlock,
	type SheetHorizontalAlign,
	type SheetId,
	type SheetKind,
	type SheetRange,
	type SheetRgb,
	type SheetState,
	type SheetTypedCells,
	type SheetUnderline,
	type SheetValueBlock,
	type SheetValueKindCode,
	type SheetVerticalAlign
} from "../../sheet/protocol"
import { MACRO_LEDGER_COSTS, MACRO_UTF16_UNIT_BYTES } from "../limits"
import type { MacroModuleInput } from "../lang/resolve"
import type { MacroRunResult } from "../lang/vm"
import type { MacroLanguage } from "../types"

// The bridge between the sandbox and the page: the messages of both sides, and the size
// rules both follow for messages and replies. The object model lives in the sandbox (core/macros/model); the page
// exposes only primitive operations on the one document it bound the frame to, so no message names a document, file,
// path or URL. Every field is a primitive, a plain array of them, or a typed array: no message carries a TextBody,
// ShapeNode, SheetCommand or anything else the page would run as is. The page validates each message with arktype
// (undeclared keys rejected at every level) and builds its own commands from fresh objects (filen-web
// src/features/office/macros/bridge.ts); this file holds no schema.

// ---------------------------------------------------------------------------------------------------------------
// Cells

// A cell's kind in a read reply and in a write, one byte per cell: the sheet session's (SheetValueKind). In both,
// `numbers` holds per cell: the value of a number, a date's OLE serial, 1 or 0 for a boolean, a CVErr code (xlErrDiv0
// 2007 …) for an error, and for a string or an entry the index of its text in `strings`. ENTRY (write only) is text read
// in the file's en-US syntax, without the user's locale (`Range.Value = "1/2"` and `Range.Formula`); a formula passes
// writtenFormulaProblem on the page.
export const MACRO_CELL = SheetValueKind

export type MacroCellKind = SheetValueKindCode

// Typed cell writes, columnar: cell i is at rows[i], cols[i]. No locale parsing on the page.
export type MacroTypedCells = SheetTypedCells

export type MacroReadWhat = SheetBlockWhat

// The cells of a range, row by row (cell i is row startRow + floor(i / cols), column startCol + i % cols). For
// "values", every kind but ENTRY; for "formulas" (en-US, "=" first, a constant as its entry text, a date's ISO) and
// "text" (as shown), STRING or EMPTY.
export type MacroValuesReply = SheetValueBlock

// What a cell's format says, for the Range and Font members that read it. Colours are RGB (0xRRGGBB); the model turns
// them into VBA's BGR.
export type MacroCellStyle = SheetBlockStyle

// For "formats": each cell's style as an index into `styles`.
export type MacroFormatsReply = SheetFormatBlock

export type MacroReadReply = MacroValuesReply | MacroFormatsReply

// ---------------------------------------------------------------------------------------------------------------
// Spreadsheet commands and queries (primitive mirrors of the allow-listed SheetCommand types and SheetQueryMap
// entries; the page builds the real ones)

// The cell format fields. null clears a property back to the default.
export interface MacroFormatPatch {
	readonly bold?: boolean
	readonly italic?: boolean
	readonly underline?: SheetUnderline | null
	readonly font?: string
	readonly size?: number
	readonly color?: SheetRgb | null
	readonly fill?: SheetRgb | null
	readonly align?: SheetHorizontalAlign | null
	readonly valign?: SheetVerticalAlign | null
	readonly wrap?: boolean
	// A number format code; "General" clears it.
	readonly numFmt?: string
}

export interface MacroAxisSpan {
	readonly at: number
	readonly count: number
}

export type MacroSheetCommand =
	| {
			readonly type: "cells.clear"
			readonly sheet: SheetId
			readonly ranges: readonly SheetRange[]
			readonly what: "contents" | "formats" | "all"
	  }
	| { readonly type: "format.apply"; readonly sheet: SheetId; readonly ranges: readonly SheetRange[]; readonly patch: MacroFormatPatch }
	| { readonly type: "axis.insert"; readonly sheet: SheetId; readonly axis: SheetAxis; readonly spans: readonly MacroAxisSpan[] }
	| { readonly type: "axis.delete"; readonly sheet: SheetId; readonly axis: SheetAxis; readonly spans: readonly MacroAxisSpan[] }
	// Pixel sizes at 100 % (the model converts points and characters); NaN takes an index back to the default size.
	| {
			readonly type: "axis.resize"
			readonly sheet: SheetId
			readonly axis: SheetAxis
			readonly indices: Uint32Array
			readonly sizes: Float32Array
	  }
	| { readonly type: "sheet.add"; readonly name?: string; readonly index?: number }
	| { readonly type: "sheet.rename"; readonly sheet: SheetId; readonly name: string }
	| {
			readonly type: "sort.apply"
			readonly sheet: SheetId
			readonly range: SheetRange
			readonly orientation: "rows" | "cols"
			readonly header: boolean
			readonly caseSensitive: boolean
			readonly keys: readonly { readonly index: number; readonly descending: boolean }[]
	  }
	// Only the clip of a copy made in this run (the page keeps the copy's text; the message carries none).
	| {
			readonly type: "clipboard.paste"
			readonly sheet: SheetId
			readonly at: { readonly row: number; readonly col: number }
			readonly clip: number
			readonly values?: boolean
			readonly target?: SheetRange
	  }

export type MacroSheetCommandType = MacroSheetCommand["type"]

export type MacroSheetQuery =
	| {
			readonly type: "navigate"
			readonly sheet: SheetId
			readonly row: number
			readonly col: number
			readonly direction: "up" | "down" | "left" | "right"
	  }
	| { readonly type: "dataRegion"; readonly sheet: SheetId; readonly row: number; readonly col: number }
	| {
			readonly type: "find"
			readonly sheet: SheetId
			readonly within?: readonly SheetRange[]
			readonly text: string
			readonly matchCase: boolean
			readonly wholeCell: boolean
			readonly lookIn: "values" | "formulas"
			readonly from?: { readonly row: number; readonly col: number }
			readonly start?: "after" | "at" | "before"
			// At most MACRO_BRIDGE_LIMITS.findLimitPerCall.
			readonly limit: number
	  }
	// `formula` in the file's (en-US) syntax, "=" first.
	| { readonly type: "formulaPreview"; readonly sheet: SheetId; readonly formula: string }
	// Into the session's own clip, never the system clipboard.
	| { readonly type: "copy"; readonly sheet: SheetId; readonly range: SheetRange }
	// The size of the rows or columns of spans (RowHeight, ColumnWidth reads).
	| { readonly type: "axisSize"; readonly sheet: SheetId; readonly axis: SheetAxis; readonly spans: readonly MacroAxisSpan[] }
	// The sheet's drawing shapes, in z-order (Shapes: Count, Item, Name, OnAction).
	| { readonly type: "shapes"; readonly sheet: SheetId }
	// The workbook's defined names (Workbook.Names, read only).
	| { readonly type: "names" }

export type MacroSheetQueryType = MacroSheetQuery["type"]

export interface MacroSheetQueryResults {
	readonly navigate: { readonly row: number; readonly col: number }
	readonly dataRegion: SheetRange
	// Pairs: row, col.
	readonly find: { readonly cells: Uint32Array; readonly more: boolean }
	readonly formulaPreview:
		| { readonly value: number | string | boolean | null; readonly error: boolean; readonly rows: number; readonly cols: number }
		| { readonly refused: "formula" | "busy" | "unavailable" }
	// `rows`: how many rows the copy holds, when a filter's hidden ones were left out.
	readonly copy: { readonly clip: number; readonly rows?: number } | { readonly refused: "tooLarge" }
	// Pixels at 100 %; null when the rows or columns differ (VBA's Null).
	readonly axisSize: { readonly size: number | null }
	readonly shapes: { readonly shapes: readonly MacroShapeInfo[] }
	readonly names: { readonly names: readonly MacroNameInfo[] }
}

// A drawing shape of a sheet. Both strings are attacker text.
export interface MacroShapeInfo {
	readonly name: string
	// The macro the shape runs on a click (its `macro` attribute), "" for none.
	readonly onAction: string
}

// A defined name. name and refersTo (en-US formula text, "=" first) are attacker text.
export interface MacroNameInfo {
	readonly name: string
	readonly refersTo: string
	readonly visible: boolean
	// A name local to a sheet; absent for a workbook-level one.
	readonly sheet?: SheetId
}

export interface MacroSheetInfo {
	readonly id: SheetId
	readonly name: string
	readonly kind: SheetKind
	readonly state: SheetState
	// The sheet's `codeName` (sheetPr), the name of its document module; absent when the file has none.
	readonly codeName?: string
}

// ---------------------------------------------------------------------------------------------------------------
// Word and PowerPoint

// The text run fields. color is RGB.
export interface MacroRunPatch {
	readonly bold?: boolean
	readonly italic?: boolean
	readonly underline?: boolean
	readonly size?: number
	readonly font?: string
	readonly color?: SheetRgb
}

export interface MacroParagraphPatch {
	readonly alignment?: "left" | "center" | "right" | "justify"
	// A built-in style name (PARAGRAPH_STYLE_NAMES).
	readonly style?: string
}

// An edit of the deck from primitive fields only. Slides and shapes by id;
// positions and sizes in EMU; rotation in degrees; colour RGB. There is no field for a link, a picture, media, OLE or
// raw markup, and the page gives new text the first run's properties without hlinkClick and hlinkMouseOver.
export type MacroDeckOp =
	| { readonly op: "text.set"; readonly slide: number; readonly shape: number; readonly text: string }
	| {
			readonly op: "text.format"
			readonly slide: number
			readonly shape: number
			readonly bold?: boolean
			readonly size?: number
			readonly color?: SheetRgb
	  }
	| {
			readonly op: "shape.xfrm"
			readonly slide: number
			readonly shape: number
			readonly x?: number
			readonly y?: number
			readonly width?: number
			readonly height?: number
			readonly rotation?: number
	  }
	| { readonly op: "shape.visible"; readonly slide: number; readonly shape: number; readonly visible: boolean }
	| { readonly op: "shape.name"; readonly slide: number; readonly shape: number; readonly name: string }
	| { readonly op: "shape.delete"; readonly slide: number; readonly shape: number }
	| {
			readonly op: "shape.addTextbox"
			readonly slide: number
			readonly vertical: boolean
			readonly x: number
			readonly y: number
			readonly width: number
			readonly height: number
	  }
	// `index` in the slide order; `layout` a layout's index in the master's layouts.
	| { readonly op: "slide.add"; readonly index: number; readonly layout: number }
	| { readonly op: "slide.duplicate"; readonly slide: number }
	| { readonly op: "slide.delete"; readonly slide: number }

export interface MacroDeckShape {
	readonly id: number
	readonly name: string
	readonly kind: string
	readonly x: number
	readonly y: number
	readonly width: number
	readonly height: number
	readonly rotation: number
	readonly visible: boolean
	// undefined: no text frame.
	readonly text: string | undefined
	// Its file locks its aspect ratio.
	readonly lockAspect?: true
}

export interface MacroDeckSlide {
	// What an op names the slide by, for the session only.
	readonly id: number
	// The presentation's own id of it (p:sldId/@id, ECMA-376 §19.2.1.34); absent in a format without one.
	readonly slideId?: number
	// "" when the file does not name it.
	readonly name: string
	readonly shapes: readonly MacroDeckShape[]
}

// A shape's box as a deck.apply left it, in MacroDeckShape's units.
export interface MacroDeckBox {
	readonly slide: number
	readonly shape: number
	readonly x: number
	readonly y: number
	readonly width: number
	readonly height: number
	readonly rotation: number
}

// One of the layouts a slide.add's `layout` indexes, in that order. `type` is the layout's ST_SlideLayoutType
// (ECMA-376 §19.7.15), "cust" when the file names none.
export interface MacroDeckLayout {
	readonly type: string
	readonly name: string
}

// The most story characters one docx.read asks for; the page refuses a longer read.
export const MACRO_DOCX_READ_CHARS = 1_048_576

// ---------------------------------------------------------------------------------------------------------------
// Calls

// Every call with its request and its result. A result is plain data or typed arrays.
export interface MacroCallMap {
	// Names, ids, kinds and states, and the active sheet.
	"sheet.list": { request: object; result: { readonly sheets: readonly MacroSheetInfo[]; readonly active: SheetId } }
	"sheet.read": {
		request: { readonly sheet: SheetId; readonly range: SheetRange; readonly what: MacroReadWhat }
		result: MacroReadReply
	}
	// Sent only by the client, coalesced.
	"sheet.write": { request: { readonly sheet: SheetId; readonly cells: MacroTypedCells }; result: object }
	// The id of the sheet a sheet.add made.
	"sheet.command": { request: { readonly command: MacroSheetCommand }; result: { readonly sheet?: SheetId } }
	"sheet.query": {
		request: { readonly query: MacroSheetQuery }
		result: MacroSheetQueryResults[MacroSheetQueryType]
	}
	// Selection and active sheet only.
	// `active`: the active cell in them, the first range's first cell when absent. Without ranges the sheet is shown as the
	// grid last had it, and the reply is its selection.
	"ui.select": {
		request: {
			readonly sheet: SheetId
			readonly ranges: readonly SheetRange[]
			readonly active?: { readonly row: number; readonly col: number }
		}
		result: { readonly ranges?: readonly SheetRange[]; readonly active?: { readonly row: number; readonly col: number } }
	}
	// Text and paragraph starts of the main story between from and to (story positions).
	"docx.read": {
		request: { readonly story: "main"; readonly from: number; readonly to: number }
		result: { readonly text: string; readonly paragraphs: Uint32Array; readonly length: number }
	}
	"docx.replace": {
		request: { readonly story: "main"; readonly from: number; readonly to: number; readonly text: string }
		result: object
	}
	"docx.format": {
		request: {
			readonly story: "main"
			readonly from: number
			readonly to: number
			readonly run?: MacroRunPatch
			readonly paragraph?: MacroParagraphPatch
		}
		result: object
	}
	// Pairs: start, end.
	"docx.find": {
		request: {
			readonly story: "main"
			readonly from: number
			readonly to: number
			readonly text: string
			readonly matchCase: boolean
			readonly wholeWord: boolean
			readonly limit: number
		}
		result: { readonly matches: Uint32Array; readonly more: boolean }
	}
	"deck.list": {
		request: object
		result: { readonly slides: readonly MacroDeckSlide[]; readonly layouts: readonly MacroDeckLayout[] }
	}
	// `boxes`: those of the listed shapes the ops moved or resized, named by them or not (a text box that grows with its
	// text, a connector that follows a shape); absent when none did.
	"deck.apply": { request: { readonly ops: readonly MacroDeckOp[] }; result: { readonly boxes?: readonly MacroDeckBox[] } }
	// VBA's return value (vbOK 1 … vbNo 7).
	"dialog.msgbox": {
		request: { readonly prompt: string; readonly buttons: number; readonly title?: string }
		result: { readonly button: number }
	}
	// undefined: Cancel.
	"dialog.inputbox": {
		request: { readonly prompt: string; readonly title?: string; readonly default?: string; readonly type?: number }
		result: { readonly value: string | undefined }
	}
	// Application.StatusBar; "" clears it.
	status: { request: { readonly text: string }; result: object }
}

export type MacroCallOp = keyof MacroCallMap & string

export type MacroCallOf<K extends MacroCallOp> = { readonly op: K } & MacroCallMap[K]["request"]

export type MacroCall = { [K in MacroCallOp]: MacroCallOf<K> }[MacroCallOp]

export type MacroCallResult<K extends MacroCallOp> = MacroCallMap[K]["result"]

// ---------------------------------------------------------------------------------------------------------------
// Replies

// Budgets and limits after which the page ends the run instead of answering.
export type MacroReplyTermination = "hostBudget" | "hostTime" | "protocol" | "stop"

export type MacroReply =
	| { readonly outcome: "ok"; readonly result: unknown }
	// A host refusal (protection, view-only, a refused formula): VBA error 1004 with the page's reason.
	| { readonly outcome: "refused"; readonly reason: string }
	// Untrappable.
	| { readonly outcome: "terminated"; readonly reason: MacroReplyTermination; readonly message: string }

// ---------------------------------------------------------------------------------------------------------------
// Messages

// What a run starts with: the host and its state at run start (the grid's or the document's selection;
// Application.Caller).
export interface MacroRunInit {
	readonly host: "sheet" | "docx" | "deck"
	// The clicked shape's name (attacker text) for a trigger.
	readonly caller?: string
	// The file's name (Workbook.Name, no path: a path is identity) and the workbook's `codeName` (workbookPr), the name of its
	// document module; absent when not known.
	readonly workbookName?: string
	readonly workbookCodeName?: string
	readonly sheet?: {
		readonly active: SheetId
		readonly selection: readonly SheetRange[]
		readonly activeCell: { readonly row: number; readonly col: number }
		// The pixels of the workbook's widest digit, which column widths count in; absent for the default font's 7.
		readonly digitPx?: number
	}
	// The main story's length and the editor's selection in it, in story positions (docx.read).
	readonly docx?: {
		readonly length: number
		readonly selection?: { readonly from: number; readonly to: number }
	}
}

// The object model a project is loaded with: Excel's, Word's or PowerPoint's for a VBA project, the UNO subset (with
// Excel's for `Option VBASupport 1` modules) for a LibreOffice Basic project.
export const MACRO_PROJECT_HOSTS = Object.freeze(["excel", "word", "powerpoint", "basic"] as const)

export type MacroProjectHost = (typeof MACRO_PROJECT_HOSTS)[number]

// The run hosts each project host serves. A Basic project runs in every ODF host; in a presentation the UNO subset has
// no document members (ThisComponent's members are error 438), so its code reaches only the common built-ins.
const PROJECT_RUN_HOSTS: Readonly<Record<MacroProjectHost, readonly MacroRunInit["host"][]>> = Object.freeze({
	excel: ["sheet"],
	word: ["docx"],
	powerpoint: ["deck"],
	basic: ["sheet", "docx", "deck"]
})

// Whether a project in language can be loaded with host's model.
export function macroHostLanguageFits(host: MacroProjectHost, language: MacroLanguage): boolean {
	return (host === "basic") === (language === "basic")
}

// Whether a run on runHost's document belongs to a project loaded with host's model.
export function macroHostRunFits(host: MacroProjectHost, runHost: MacroRunInit["host"]): boolean {
	return PROJECT_RUN_HOSTS[host].includes(runHost)
}

// Page to sandbox, over the transferred MessagePort only.
export type MacroPageMessage =
	| {
			readonly type: "load"
			readonly host: MacroProjectHost
			readonly language: MacroLanguage
			readonly modules: readonly MacroModuleInput[]
			readonly projectConstants?: string
	  }
	| { readonly type: "run"; readonly run: number; readonly procedure: number; readonly init: MacroRunInit }
	// `bytes`: macroReplyBytes of the whole `reply` (whatever its outcome), sent ahead so the VM charges it before
	// decoding. The reply itself is within MACRO_BRIDGE_LIMITS.messageBytes by macroMessageBytes.
	| { readonly type: "reply"; readonly seq: number; readonly bytes: number; readonly reply: MacroReply }
	| { readonly type: "stop" }

// What a `loaded` listing may hold: procedures, and characters of a module or procedure name (in a listing and in a
// run's error).
export const MACRO_LISTING_LIMITS = Object.freeze({
	procedures: 100_000,
	nameChars: 4096
})

// What a load's module may hold beyond its source: Attribute lines (a handful per procedure).
export const MACRO_LOAD_LIMITS = Object.freeze({
	attributesPerModule: 1_000_000
})

// What a run's init may hold: ranges of the selection, and characters of `caller`, `workbookName` and
// `workbookCodeName`. The sandbox refuses an init past these as a protocol violation.
export const MACRO_RUN_INIT_LIMITS = Object.freeze({
	selectionRanges: 2048,
	nameChars: MACRO_LISTING_LIMITS.nameChars
})

function fitName(name: string | undefined): string | undefined {
	return name === undefined || name.length <= MACRO_RUN_INIT_LIMITS.nameChars ? name : name.slice(0, MACRO_RUN_INIT_LIMITS.nameChars)
}

// init within MACRO_RUN_INIT_LIMITS: the selection's first ranges and the names' leading characters (the hosts' own
// names are far shorter). The same object when it already fits.
export function macroFitRunInit(init: MacroRunInit): MacroRunInit {
	const sheet = init.sheet
	const selectionFits = sheet === undefined || sheet.selection.length <= MACRO_RUN_INIT_LIMITS.selectionRanges
	const caller = fitName(init.caller)
	const workbookName = fitName(init.workbookName)
	const workbookCodeName = fitName(init.workbookCodeName)

	if (selectionFits && caller === init.caller && workbookName === init.workbookName && workbookCodeName === init.workbookCodeName) {
		return init
	}

	return {
		host: init.host,
		...(caller === undefined ? {} : { caller }),
		...(workbookName === undefined ? {} : { workbookName }),
		...(workbookCodeName === undefined ? {} : { workbookCodeName }),
		...(sheet === undefined
			? {}
			: {
					sheet: selectionFits ? sheet : { ...sheet, selection: sheet.selection.slice(0, MACRO_RUN_INIT_LIMITS.selectionRanges) }
				}),
		...(init.docx === undefined ? {} : { docx: init.docx })
	}
}

export interface MacroProcedureInfo {
	readonly index: number
	// Attacker text: sanitize for display.
	readonly module: string
	readonly name: string
	// A LibreOffice Basic procedure's library (attacker text too); absent for VBA.
	readonly library?: string
	// Why it cannot be started from the Run list, or undefined.
	readonly notRunnable: string | undefined
}

export interface MacroBridgeStats {
	readonly calls: number
	readonly cellsWritten: number
	readonly cellsRead: number
	readonly dialogs: number
}

// Sandbox to page. At most one `call` is unanswered at any time.
export type MacroSandboxMessage =
	| { readonly type: "loaded"; readonly procedures: readonly MacroProcedureInfo[] }
	| { readonly type: "call"; readonly seq: number; readonly call: MacroCall }
	| { readonly type: "heartbeat"; readonly run: number }
	| { readonly type: "done"; readonly run: number; readonly result: MacroRunResult; readonly bridge: MacroBridgeStats }

// ---------------------------------------------------------------------------------------------------------------
// Message and reply sizes

// Two sizes over the same structured-clone data, walked alike: a string a header plus its characters, a typed array
// or DataView the whole buffer it views (the clone copies all of it) plus a header, a plain array or object a header
// plus a slot per entry (and an object's keys as strings). Any other object (an ArrayBuffer, Map, Set, Date, Blob,
// RegExp, class instance), data nested deeper than MACRO_REPLY_DEPTH, or more than MACRO_REPLY_NODES values is
// neither: Infinity.
// - macroMessageBytes: what the message carries, in fixed units of the clone (8-byte slots, UTF-16 characters). Both
//   sides hold every call and reply to MACRO_BRIDGE_LIMITS.messageBytes by it.
// - macroReplyBytes: what a reply is charged to the sandbox's ledger, at the ledger's calibrated costs. The page
//   declares it ahead of the reply, the client checks the reply is no larger.
export const MACRO_REPLY_DEPTH = 16
export const MACRO_REPLY_NODES = 8_000_000

const HEADER_BYTES = 64
// A message slot holds at most a double.
const MESSAGE_SLOT_BYTES = 8
const MESSAGE_STRING_HEADER_BYTES = 16

interface SizeUnits {
	readonly slot: number
	readonly stringBase: number
	readonly stringPerChar: number
}

const MESSAGE_UNITS: SizeUnits = {
	slot: MESSAGE_SLOT_BYTES,
	stringBase: MESSAGE_STRING_HEADER_BYTES,
	stringPerChar: MACRO_UTF16_UNIT_BYTES
}

const LEDGER_UNITS: SizeUnits = {
	slot: MACRO_LEDGER_COSTS.variantSlot,
	stringBase: MACRO_LEDGER_COSTS.stringBase,
	stringPerChar: MACRO_LEDGER_COSTS.stringPerChar
}

// The message bytes of one string held in an array of a message (its slot included).
export function macroMessageStringBytes(chars: number): number {
	return MESSAGE_SLOT_BYTES + MESSAGE_STRING_HEADER_BYTES + MACRO_UTF16_UNIT_BYTES * chars
}

export function macroMessageBytes(value: unknown): number {
	return sizeOf(value, MESSAGE_UNITS)
}

export function macroReplyBytes(value: unknown): number {
	return sizeOf(value, LEDGER_UNITS)
}

function sizeOf(value: unknown, units: SizeUnits): number {
	const work: unknown[] = [value]
	const depths: number[] = [0]
	let total = 0
	let nodes = 0

	while (work.length > 0) {
		const item = work.pop()
		const depth = depths.pop() ?? 0

		if (++nodes > MACRO_REPLY_NODES || depth > MACRO_REPLY_DEPTH) {
			return Infinity
		}

		total += units.slot

		if (typeof item === "string") {
			total += units.stringBase + units.stringPerChar * item.length
		} else if (ArrayBuffer.isView(item)) {
			total += HEADER_BYTES + item.buffer.byteLength
		} else if (Array.isArray(item)) {
			total += HEADER_BYTES

			for (const element of item as readonly unknown[]) {
				work.push(element)
				depths.push(depth + 1)
			}
		} else if (typeof item === "object" && item !== null) {
			const prototype: unknown = Object.getPrototypeOf(item)

			if (prototype !== Object.prototype && prototype !== null) {
				return Infinity
			}

			total += HEADER_BYTES

			for (const [key, field] of Object.entries(item)) {
				total += units.stringBase + units.stringPerChar * key.length
				work.push(field)
				depths.push(depth + 1)
			}
		}
	}

	return total
}
