import { type } from "arktype"
import { PARAGRAPH_STYLE_NAMES } from "@filen/office/core/docx/edit"
import { SHEET_MAX_CELL_TEXT, SHEET_MAX_COLS, SHEET_MAX_EDIT_CELLS, SHEET_MAX_ROWS } from "@filen/office/core/sheet"
import {
	MACRO_LISTING_LIMITS,
	MACRO_LOAD_LIMITS,
	MACRO_PROJECT_HOSTS,
	macroHostLanguageFits
} from "@filen/office/core/macros/bridge/protocol"
import { MACRO_DISPLAY_CAPS, MACRO_HEAP_LIMITS, MACRO_PROJECT_LIMITS } from "@filen/office/core/macros/limits"

// The shape of every call the sandbox may make, one schema per op of
// core/macros/bridge/protocol.ts. Undeclared keys are rejected at every level ("+": "reject" on each object), every
// number has its range, every string its length cap and every list its length cap. A call that fails any of it is a
// protocol violation that ends the run (bridge.ts); budgets are not shape and are checked there.
//
// The schemas run on bridge.ts's own copy of the message (plain objects and arrays, genuine typed arrays), never on the
// message itself.

// Caps the protocol leaves implicit: those the object model (core/macros/model) keeps to, as Excel, Word and PowerPoint
// do, so a call past one is no call the sandbox makes.
export const MACRO_CALL_CAPS = Object.freeze({
	// Areas of one Range (a Union), ranges of one selection, find or clear.
	ranges: 2048,
	// Spans of one axis insert, delete or size read.
	spans: 2048,
	sortKeys: 64,
	sheetName: 31,
	// Sheets of one workbook (Excel's own limit is memory; the model's is this).
	sheets: 65_536,
	findText: 255,
	fontName: 255,
	numberFormat: 255,
	excelFontSize: 409,
	wordFontSize: 1638,
	deckFontSize: 4000,
	shapeName: 255,
	// Ops of one deck.apply.
	deckOps: 4096,
	// A copy's clip id and a Word story position.
	clip: 2 ** 31 - 1,
	storyPosition: 2 ** 31 - 1,
	// Sheet ids the client keeps exact in its tile keys.
	sheetId: 2 ** 30 - 1,
	// DrawingML ids (slides and shapes) are unsigned 32-bit.
	deckId: 4_294_967_295,
	// EMU positions and sizes within a signed 32-bit integer.
	emuMin: -2_147_483_648,
	emuMax: 2_147_483_647,
	// A slide index or a layout index.
	deckIndex: 65_535
})

const C = MACRO_CALL_CAPS

function int(min: number, max: number) {
	return type("number.integer").atLeast(min).atMost(max)
}

function text(max: number) {
	return type.string.atMostLength(max)
}

const ROW = int(0, SHEET_MAX_ROWS - 1)
const COL = int(0, SHEET_MAX_COLS - 1)
const SHEET = int(0, C.sheetId)
const RGB = int(0, 0xff_ff_ff)
const COUNT = int(1, Math.max(SHEET_MAX_ROWS, SHEET_MAX_COLS))
const POSITION = int(0, C.storyPosition)
const DECK_ID = int(0, C.deckId)
const EMU = int(C.emuMin, C.emuMax)
const EMU_SIZE = int(0, C.emuMax)

const Range = type({ "+": "reject", startRow: ROW, startCol: COL, endRow: ROW, endCol: COL }).narrow(
	range => range.startRow <= range.endRow && range.startCol <= range.endCol
)
const Ranges = Range.array().atLeastLength(1).atMostLength(C.ranges)
const Cell = type({ "+": "reject", row: ROW, col: COL })
const Axis = type("'rows' | 'cols'")
const Span = type({ "+": "reject", at: int(0, SHEET_MAX_ROWS - 1), count: COUNT })
const Spans = Span.array().atLeastLength(1).atMostLength(C.spans)

const Underline = type("'single' | 'double' | 'singleAccounting' | 'doubleAccounting'")
const Align = type("'left' | 'center' | 'right' | 'fill' | 'justify' | 'centerContinuous' | 'distributed'")
const VAlign = type("'top' | 'center' | 'bottom' | 'justify' | 'distributed'")

const FormatPatch = type({
	"+": "reject",
	"bold?": "boolean",
	"italic?": "boolean",
	"underline?": Underline.or("null"),
	"font?": text(C.fontName),
	"size?": type.number.atLeast(1).atMost(C.excelFontSize),
	"color?": RGB.or("null"),
	"fill?": RGB.or("null"),
	"align?": Align.or("null"),
	"valign?": VAlign.or("null"),
	"wrap?": "boolean",
	"numFmt?": text(C.numberFormat)
})

const SheetCommand = type({
	"+": "reject",
	type: "'cells.clear'",
	sheet: SHEET,
	ranges: Ranges,
	what: "'contents' | 'formats' | 'all'"
})
	.or({ "+": "reject", type: "'format.apply'", sheet: SHEET, ranges: Ranges, patch: FormatPatch })
	.or({ "+": "reject", type: "'axis.insert' | 'axis.delete'", sheet: SHEET, axis: Axis, spans: Spans })
	.or({
		"+": "reject",
		type: "'axis.resize'",
		sheet: SHEET,
		axis: Axis,
		indices: type.instanceOf(Uint32Array),
		sizes: type.instanceOf(Float32Array)
	})
	.or({ "+": "reject", type: "'sheet.add'", "name?": text(C.sheetName), "index?": int(0, C.sheets) })
	.or({ "+": "reject", type: "'sheet.rename'", sheet: SHEET, name: type.string.atLeastLength(1).atMostLength(C.sheetName) })
	.or({
		"+": "reject",
		type: "'sort.apply'",
		sheet: SHEET,
		range: Range,
		orientation: "'rows' | 'cols'",
		header: "boolean",
		caseSensitive: "boolean",
		// A column of the sheet, or a row when columns are sorted.
		keys: type({ "+": "reject", index: int(0, SHEET_MAX_ROWS - 1), descending: "boolean" })
			.array()
			.atLeastLength(1)
			.atMostLength(C.sortKeys)
	})
	.or({
		"+": "reject",
		type: "'clipboard.paste'",
		sheet: SHEET,
		at: Cell,
		clip: int(0, C.clip),
		"values?": "boolean",
		"target?": Range
	})

const SheetQuery = type({
	"+": "reject",
	type: "'navigate'",
	sheet: SHEET,
	row: ROW,
	col: COL,
	direction: "'up' | 'down' | 'left' | 'right'"
})
	.or({ "+": "reject", type: "'dataRegion'", sheet: SHEET, row: ROW, col: COL })
	.or({
		"+": "reject",
		type: "'find'",
		sheet: SHEET,
		"within?": Ranges,
		text: text(C.findText),
		matchCase: "boolean",
		wholeCell: "boolean",
		lookIn: "'values' | 'formulas'",
		"from?": Cell,
		"start?": "'after' | 'at' | 'before'",
		// The per-call cap is a budget (bridge.ts), not shape.
		limit: int(1, 2 ** 31 - 1)
	})
	// The length cap is a budget (bridge.ts); this only bounds the copy.
	.or({ "+": "reject", type: "'formulaPreview'", sheet: SHEET, formula: type.string.atLeastLength(1).atMostLength(SHEET_MAX_CELL_TEXT) })
	.or({ "+": "reject", type: "'copy'", sheet: SHEET, range: Range })
	.or({ "+": "reject", type: "'axisSize'", sheet: SHEET, axis: Axis, spans: Spans })
	.or({ "+": "reject", type: "'shapes'", sheet: SHEET })
	.or({ "+": "reject", type: "'names'" })

const TypedCells = type({
	"+": "reject",
	rows: type.instanceOf(Uint32Array),
	cols: type.instanceOf(Uint16Array),
	kinds: type.instanceOf(Uint8Array),
	numbers: type.instanceOf(Float64Array),
	strings: text(SHEET_MAX_CELL_TEXT).array().atMostLength(SHEET_MAX_EDIT_CELLS)
})

const RunPatch = type({
	"+": "reject",
	"bold?": "boolean",
	"italic?": "boolean",
	"underline?": "boolean",
	"size?": type.number.atLeast(1).atMost(C.wordFontSize),
	"font?": text(C.fontName),
	"color?": RGB
})

const ParagraphPatch = type({
	"+": "reject",
	"alignment?": "'left' | 'center' | 'right' | 'justify'",
	"style?": type.enumerated(...Object.values(PARAGRAPH_STYLE_NAMES))
})

const SLIDE_SHAPE = { slide: DECK_ID, shape: DECK_ID } as const

export const MacroDeckOpSchema = type({ "+": "reject", op: "'text.set'", ...SLIDE_SHAPE, text: text(MACRO_HEAP_LIMITS.stringChars) })
	.or({
		"+": "reject",
		op: "'text.format'",
		...SLIDE_SHAPE,
		"bold?": "boolean",
		"size?": type.number.atLeast(1).atMost(C.deckFontSize),
		"color?": RGB
	})
	.or({
		"+": "reject",
		op: "'shape.xfrm'",
		...SLIDE_SHAPE,
		"x?": EMU,
		"y?": EMU,
		"width?": EMU_SIZE,
		"height?": EMU_SIZE,
		"rotation?": type.number.atLeast(0).lessThan(360)
	})
	.or({ "+": "reject", op: "'shape.visible'", ...SLIDE_SHAPE, visible: "boolean" })
	.or({ "+": "reject", op: "'shape.name'", ...SLIDE_SHAPE, name: text(C.shapeName) })
	.or({ "+": "reject", op: "'shape.delete'", ...SLIDE_SHAPE })
	.or({
		"+": "reject",
		op: "'shape.addTextbox'",
		slide: DECK_ID,
		vertical: "boolean",
		x: EMU,
		y: EMU,
		width: EMU_SIZE,
		height: EMU_SIZE
	})
	.or({ "+": "reject", op: "'slide.add'", index: int(0, C.deckIndex), layout: int(0, C.deckIndex) })
	.or({ "+": "reject", op: "'slide.duplicate' | 'slide.delete'", slide: DECK_ID })

export type ValidMacroDeckOp = typeof MacroDeckOpSchema.infer

// Every call, by op.
export const MacroCallSchema = type({ "+": "reject", op: "'sheet.list'" })
	.or({ "+": "reject", op: "'deck.list'" })
	.or({
		"+": "reject",
		op: "'sheet.read'",
		sheet: SHEET,
		range: Range,
		what: "'values' | 'formulas' | 'text' | 'formats'"
	})
	.or({ "+": "reject", op: "'sheet.write'", sheet: SHEET, cells: TypedCells })
	.or({ "+": "reject", op: "'sheet.command'", command: SheetCommand })
	.or({ "+": "reject", op: "'sheet.query'", query: SheetQuery })
	// No ranges: the sheet as the grid shows it.
	.or({ "+": "reject", op: "'ui.select'", sheet: SHEET, ranges: Range.array().atMostLength(C.ranges), "active?": Cell })
	.or({ "+": "reject", op: "'docx.read'", story: "'main'", from: POSITION, to: POSITION })
	.or({
		"+": "reject",
		op: "'docx.replace'",
		story: "'main'",
		from: POSITION,
		to: POSITION,
		text: text(MACRO_HEAP_LIMITS.stringChars)
	})
	.or({
		"+": "reject",
		op: "'docx.format'",
		story: "'main'",
		from: POSITION,
		to: POSITION,
		"run?": RunPatch,
		"paragraph?": ParagraphPatch
	})
	.or({
		"+": "reject",
		op: "'docx.find'",
		story: "'main'",
		from: POSITION,
		to: POSITION,
		text: text(C.findText),
		matchCase: "boolean",
		wholeWord: "boolean",
		limit: int(1, 2 ** 31 - 1)
	})
	.or({ "+": "reject", op: "'deck.apply'", ops: MacroDeckOpSchema.array().atLeastLength(1).atMostLength(C.deckOps) })
	.or({
		"+": "reject",
		op: "'dialog.msgbox'",
		prompt: text(MACRO_DISPLAY_CAPS.dialogBody),
		buttons: int(-(2 ** 31), 2 ** 31 - 1),
		"title?": text(MACRO_DISPLAY_CAPS.dialogTitle)
	})
	.or({
		"+": "reject",
		op: "'dialog.inputbox'",
		prompt: text(MACRO_DISPLAY_CAPS.dialogBody),
		"title?": text(MACRO_DISPLAY_CAPS.dialogTitle),
		"default?": text(MACRO_DISPLAY_CAPS.dialogBody),
		"type?": int(0, 255)
	})
	.or({ "+": "reject", op: "'status'", text: text(MACRO_DISPLAY_CAPS.status) })

export type ValidMacroCall = typeof MacroCallSchema.infer

// The project a sandbox host loads (sandboxHost.ts), checked once when the host is made: the sandbox refuses a load
// whose object model does not fit its language, or whose modules pass these caps, and would list nothing.
const ModuleAttribute = type({
	"+": "reject",
	name: text(MACRO_LISTING_LIMITS.nameChars),
	value: text(MACRO_PROJECT_LIMITS.sourcePerModule),
	member: text(MACRO_LISTING_LIMITS.nameChars).or("undefined")
})

const ModuleInput = type({
	"+": "reject",
	name: text(MACRO_LISTING_LIMITS.nameChars),
	kind: "'standard' | 'document' | 'class' | 'form'",
	source: text(MACRO_PROJECT_LIMITS.sourcePerModule).or("undefined"),
	attributes: ModuleAttribute.array().atMostLength(MACRO_LOAD_LIMITS.attributesPerModule),
	"library?": text(MACRO_LISTING_LIMITS.nameChars)
})

export const MacroSandboxProjectSchema = type({
	"+": "reject",
	host: type.enumerated(...MACRO_PROJECT_HOSTS),
	language: "'vba' | 'basic'",
	modules: ModuleInput.array().atMostLength(MACRO_PROJECT_LIMITS.modules),
	"projectConstants?": text(MACRO_PROJECT_LIMITS.sourcePerModule)
}).narrow(project => macroHostLanguageFits(project.host, project.language))
