import {
	SHEET_MAX_CELL_TEXT,
	SHEET_MAX_COLS,
	SHEET_MAX_ROWS,
	type SheetId,
	type SheetRange,
	TILE_COLS,
	TILE_ROWS,
	tileKey
} from "../../sheet/protocol"
import { sanitizeDisplay } from "../display"
import { type MacroTerminationReason, raise, terminate } from "../lang/errors"
import { type MacroLedger, stringCost } from "../lang/ledger"
import { EMPTY, type MacroNativeContext, type MacroNativeResult } from "../lang/variant"
import type { MacroRunResult } from "../lang/vm"
import { MACRO_BRIDGE_LIMITS, MACRO_LEDGER_COSTS, MACRO_RUN_LIMITS } from "../limits"
import {
	MACRO_CELL,
	type MacroBridgeStats,
	type MacroCall,
	type MacroCallOf,
	type MacroCallOp,
	type MacroCallResult,
	type MacroCellKind,
	type MacroCellStyle,
	type MacroFormatsReply,
	type MacroReadWhat,
	type MacroReply,
	type MacroReplyTermination,
	type MacroSandboxMessage,
	type MacroTypedCells,
	type MacroValuesReply,
	macroMessageBytes,
	macroMessageStringBytes,
	macroReplyBytes
} from "./protocol"

// The sandbox side of the bridge: what the object model (core/macros/model) calls to
// read and change the document, and what the worker's driver uses to talk to the page. It owns:
//
// - One outstanding request. A host call suspends the VM with a ticket; the driver sends the ticket's messages one at
//   a time (send, then receive for each reply) and resumes the VM when the last reply is in. A ticket can carry
//   several messages (pending writes flushed before a read), but never two at once, and no second ticket starts while
//   one is out.
// - Write coalescing. Cell writes collect in one columnar buffer per sheet (a later write of a cell replaces its
//   earlier one) and go to the page as `sheet.write`s at a flush: before a read that could see them, before every
//   other document call and every dialog, at the end of a statement that wrote a formula (so a refused formula is
//   error 1004 at that statement) or wrote to a sheet that refused a write earlier in the run, at the end of a
//   statement that brought the pending cells to 64k, and at the end of the run.
// - The read cache. A read inside one tile (64 x 32, TILE_ROWS by TILE_COLS) fetches the whole tile and keeps it, so a
//   loop over 10k cells costs about 160 round trips, not 10k. A flush drops every "values", "formulas" and "text"
//   tile, on every sheet: a write can change a formula's result anywhere, and a dynamic array's spill can grow into,
//   shrink out of or break over cells that hold no formula (the cells a spill covers hold none). It keeps only the
//   "formats" tiles its writes do not overlap. A call that changes the document some other way drops all of it, and so
//   do the start and end of every run (the user may have edited the document between runs). A tile dropped after
//   too few reads to be worth its fetch is not fetched whole again until enough reads of it came since the last
//   change, each fetching its own range: a loop that reads a few cells and then changes the document would otherwise
//   fetch the whole tile every iteration.
// - Ledger charges. Every reply is held on the ledger by its declared size as it arrives, before the next message of
//   its ticket is sent, so a multi-message read stops at the first reply that does not fit; decode turns those holds
//   into charges (the VM charges the last reply itself). A reply larger than its declared size is a protocol
//   violation. Pending writes and cached tiles are held on the ledger until they are sent or dropped.
// - Early budget checks. Calls, cells read, cells written, `find` limits and dialogs are counted before anything is
//   sent; the page counts and enforces the same budgets, this only stops a run sooner.
// - The status line. Application.StatusBar keeps only its latest text here and never suspends the VM: the text rides
//   at the front of the next document call or dialog, goes in front of a cell read or a write's flush, or alone when
//   the driver yields, once a heartbeat interval has passed since the last one sent these ways, and goes with the
//   run-end flush of a run that was not terminated. A loop that sets it every iteration then costs a few calls a
//   second, not a round trip and a call of the budget per iteration. Only the status calls sent count.
//
// Which reads flush pending writes: every "values", "formulas" and "text" read while any write is pending (the same
// reasons), and a "formats" read of an area a pending write touches.
//
// Refused writes (a deviation from VBA, a cost of coalescing). VBA raises 1004 at the statement that writes a
// protected cell. Here a non-formula write is refused when it is flushed, so the error is raised at the statement that
// caused the flush (a read, a dialog, another document call, or a later write statement). The page still writes the
// flush's other cells: those of earlier statements, which VBA keeps too, and those of statements after the refused
// one, which VBA would not have run (part of the deviation). The call that caused the flush is not made. From then on
// every write to that sheet is flushed at its own statement, so later refusals are raised where VBA raises them. A
// refusal in the run-end flush is reported with the run's result instead (there is no VBA code left to raise it in).

// ---------------------------------------------------------------------------------------------------------------
// Public types

// The cells of a read, by row and column relative to the range read. Valid during the decode it is passed to only.
export interface MacroCellView {
	readonly rows: number
	readonly cols: number
	kind(row: number, col: number): MacroCellKind
	// A number's value, a date's serial, 1 or 0 for a boolean, a CVErr code; 0 for other kinds.
	number(row: number, col: number): number
	// A string's text; "" for other kinds.
	text(row: number, col: number): string
	// A "formats" read's style; undefined for other reads.
	style(row: number, col: number): MacroCellStyle | undefined
}

// What the driver does next after a reply.
export type MacroBridgeNext =
	// Post this message; its reply goes to receive again.
	| { readonly kind: "send"; readonly message: MacroSandboxMessage }
	// The ticket is complete: vm.resume(bytes, reply).
	| { readonly kind: "resume"; readonly bytes: number; readonly reply: unknown }
	// The run-end flush is complete.
	| { readonly kind: "ended"; readonly end: MacroBridgeEnd }
	// A status line sent while the VM was not suspended (statusMessage) is answered: step the VM on, after stopping it
	// for the reason given (the page ended the run, or broke the protocol).
	| { readonly kind: "continue"; readonly terminated: MacroTerminationReason | undefined }
	// A reply when nothing is outstanding: a protocol violation the driver ends the run for.
	| { readonly kind: "protocol" }

// What endRun leaves the driver: the flush to post (its replies go to receive until "ended"), or the run's end.
export type MacroBridgeEndStep = Extract<MacroBridgeNext, { readonly kind: "send" } | { readonly kind: "ended" }>

// How the run-end flush went. The VM has finished, so a refusal or termination there is reported with the run.
export interface MacroBridgeEnd {
	readonly refused?: string
	readonly terminated?: { readonly reason: MacroTerminationReason; readonly message: string }
}

// ---------------------------------------------------------------------------------------------------------------
// Internals

// Ledger bytes of one pending cell in the write buffer: four numbers in JS arrays and a Map entry.
const PENDING_CELL_BYTES = MACRO_LEDGER_COSTS.objectEntry
// Bytes of one packed cell: row, column, kind and number.
const PACKED_CELL_BYTES = 4 + 2 + 1 + 8
// A sheet.write is sealed before its packed cells and strings pass this, leaving room for the envelope.
const WRITE_MESSAGE_BYTES = MACRO_BRIDGE_LIMITS.messageBytes / 2
// The read cache: at most this many held bytes and tiles; the oldest tile goes first.
const CACHE_BYTES = 8 * 1024 * 1024
const CACHE_TILES = 512
// Sheet ids tileKey keeps exact.
const MAX_SHEET_ID = 2 ** 30
// The least a read reply of n cells costs (a kind byte and a number per cell, or a style index), checked against the
// ledger before the read is sent so a huge read stops before its replies arrive.
const READ_CELL_BYTES = 9
const FORMATS_CELL_BYTES = 4

// Sheets with pending writes at once; a write to one more seals the oldest buffer, which flushes at the statement end.
const MAX_BUFFERS = 16
const TILE_CELLS = TILE_ROWS * TILE_COLS
// The cells one call is worth: what a run may read for each call it may make. A read of its own range costs this and
// its cells, a whole tile about 50 reads of a cell.
const CALL_CELLS = MACRO_BRIDGE_LIMITS.cellsReadPerRun / MACRO_BRIDGE_LIMITS.callsPerRun
// Tiles of a kind remembered as not worth fetching whole; they are hints and start over when full.
const MAX_NO_TILE_HINTS = 4096

const CELL_VALUE_KINDS = MACRO_CELL.DATE
const WRITE_KINDS = MACRO_CELL.ENTRY

const MEMORY_MESSAGE = "This macro was stopped: it used too much memory"
const BUDGET_MESSAGE = "This macro was stopped: it asked the document for too much"
const BUDGET_END_MESSAGE = "This macro asked the document for too much: its last changes were not made"

const REPLY_TERMINATIONS: ReadonlySet<string> = new Set<MacroReplyTermination>(["hostBudget", "hostTime", "protocol", "stop"])

// Calls that change the document other than sheet.write (whose flush drops only the tiles it can change): the whole
// read cache is dropped after them.
const MUTATING: ReadonlySet<MacroCallOp> = new Set<MacroCallOp>(["sheet.command", "docx.replace", "docx.format", "deck.apply"])
// Calls sent without flushing pending writes first: they neither read cells nor change the document.
const NO_FLUSH: ReadonlySet<MacroCallOp> = new Set<MacroCallOp>(["status", "ui.select", "sheet.list"])

// Terminations after which pending writes are dropped instead of being sent at the run's end: the page ended the run
// (its host clock, a protocol violation) or the watchdog removed the frame. After any other termination the changes so
// far stay, and so after a host budget the client itself enforced; not after one the page enforced.
const NO_END_FLUSH: ReadonlySet<MacroTerminationReason> = new Set<MacroTerminationReason>(["hostTime", "protocol", "watchdog"])

interface Rect {
	readonly row0: number
	readonly col0: number
	readonly rows: number
	readonly cols: number
	readonly values: MacroValuesReply | undefined
	readonly formats: MacroFormatsReply | undefined
}

interface Tile {
	readonly what: MacroReadWhat
	readonly key: number
	readonly sheet: SheetId
	readonly rect: Rect
	readonly bytes: number
	// What the reads it served would have cost on their own.
	spared: number
}

// A tile dropped before it spared what it cost: what its reads cost since the last change of the document (the
// revision they were made at).
interface NoTileHint {
	revision: number
	spent: number
}

interface DirtyArea {
	readonly sheet: SheetId
	readonly minRow: number
	readonly maxRow: number
	readonly minCol: number
	readonly maxCol: number
}

interface Batch {
	readonly sheet: SheetId
	readonly cells: MacroTypedCells
	readonly count: number
	// Ledger bytes held for it until its reply.
	readonly held: number
	// The cells it writes, as a bounding box.
	readonly area: DirtyArea
}

// One read message of a ticket: the area it fetches and whether the reply is a tile to cache.
interface ReadPart {
	readonly step: number
	readonly row0: number
	readonly col0: number
	readonly rows: number
	readonly cols: number
	readonly tile: number | undefined
}

interface Step {
	readonly call: MacroCall
	// The batch a sheet.write sends.
	readonly batch: Batch | undefined
	// The cells a sheet.read fetches.
	readonly cells: number
}

interface Received {
	readonly bytes: number
	readonly reply: MacroReply
}

interface Failure {
	readonly reason: MacroTerminationReason
	readonly message: string
}

function isIndex(value: number, end: number): boolean {
	return Number.isInteger(value) && value >= 0 && value < end
}

function validRange(range: SheetRange): boolean {
	return (
		isIndex(range.startRow, SHEET_MAX_ROWS) &&
		isIndex(range.endRow, SHEET_MAX_ROWS) &&
		isIndex(range.startCol, SHEET_MAX_COLS) &&
		isIndex(range.endCol, SHEET_MAX_COLS) &&
		range.startRow <= range.endRow &&
		range.startCol <= range.endCol
	)
}

function checkSheet(sheet: SheetId): void {
	if (!isIndex(sheet, MAX_SHEET_ID)) {
		raise(1004, "Invalid sheet")
	}
}

// Whether bytes more fit on the ledger, after a recount when they do not at first.
function fits(ledger: MacroLedger, bytes: number): boolean {
	if (ledger.used + bytes > ledger.cap) {
		ledger.collect()
	}

	return ledger.used + bytes <= ledger.cap
}

// Charges nothing, but ends the run now when bytes more could not fit even after a recount.
function reserve(ledger: MacroLedger, bytes: number): void {
	if (!fits(ledger, bytes)) {
		terminate("memory", MEMORY_MESSAGE)
	}
}

// A declared reply size is in ledger units: any byte count, the ledger deciding whether the run can hold it.
function validReplySize(bytes: number): boolean {
	return Number.isSafeInteger(bytes) && bytes >= 0
}

function overlaps(area: DirtyArea, sheet: SheetId, row0: number, col0: number, row1: number, col1: number): boolean {
	return area.sheet === sheet && area.minRow <= row1 && area.maxRow >= row0 && area.minCol <= col1 && area.maxCol >= col0
}

function protocolError(message: string): never {
	return terminate("protocol", message)
}

function isReply(value: unknown): value is MacroReply {
	if (typeof value !== "object" || value === null) {
		return false
	}

	const reply = value as { outcome?: unknown; reason?: unknown; message?: unknown }

	switch (reply.outcome) {
		case "ok":
			return true
		case "refused":
			return typeof reply.reason === "string"
		case "terminated":
			return typeof reply.reason === "string" && REPLY_TERMINATIONS.has(reply.reason) && typeof reply.message === "string"
		default:
			return false
	}
}

function isStyle(value: unknown): value is MacroCellStyle {
	if (typeof value !== "object" || value === null) {
		return false
	}

	const style = value as Partial<Record<keyof MacroCellStyle, unknown>>

	return (
		typeof style.numFmt === "string" &&
		typeof style.bold === "boolean" &&
		typeof style.italic === "boolean" &&
		(style.underline === null || typeof style.underline === "string") &&
		typeof style.size === "number" &&
		typeof style.font === "string" &&
		typeof style.color === "number" &&
		(style.fill === null || typeof style.fill === "number") &&
		(style.align === null || typeof style.align === "string") &&
		(style.valign === null || typeof style.valign === "string") &&
		typeof style.wrap === "boolean"
	)
}

// Checks a read reply against the area asked for; a reply that does not match is a protocol violation.
function readRect(part: ReadPart, what: MacroReadWhat, result: unknown): Rect {
	if (typeof result !== "object" || result === null) {
		return protocolError("Invalid read reply")
	}

	const reply = result as { readonly [K in keyof MacroValuesReply | keyof MacroFormatsReply]?: unknown }

	if (reply.rows !== part.rows || reply.cols !== part.cols) {
		return protocolError("Read reply of the wrong size")
	}

	const cells = part.rows * part.cols

	if (what === "formats") {
		const styleIndex = reply.styleIndex
		const styles = reply.styles

		if (!(styleIndex instanceof Uint32Array) || styleIndex.length !== cells || !Array.isArray(styles)) {
			return protocolError("Invalid formats reply")
		}

		for (const style of styles as readonly unknown[]) {
			if (!isStyle(style)) {
				return protocolError("Invalid formats reply")
			}
		}

		for (let i = 0; i < cells; i++) {
			if ((styleIndex[i] ?? 0) >= styles.length) {
				return protocolError("Invalid formats reply")
			}
		}

		return {
			row0: part.row0,
			col0: part.col0,
			rows: part.rows,
			cols: part.cols,
			values: undefined,
			formats: result as MacroFormatsReply
		}
	}

	const kinds = reply.kinds
	const numbers = reply.numbers
	const strings = reply.strings

	if (
		!(kinds instanceof Uint8Array) ||
		!(numbers instanceof Float64Array) ||
		!Array.isArray(strings) ||
		kinds.length !== cells ||
		numbers.length !== cells
	) {
		return protocolError("Invalid read reply")
	}

	const textOnly = what !== "values"

	for (let i = 0; i < cells; i++) {
		const kind = kinds[i] ?? 0

		if (kind > CELL_VALUE_KINDS || (textOnly && kind !== MACRO_CELL.EMPTY && kind !== MACRO_CELL.STRING)) {
			return protocolError("Invalid read reply")
		}

		if (kind === MACRO_CELL.STRING) {
			const index = numbers[i] ?? -1

			if (!isIndex(index, strings.length) || typeof strings[index] !== "string") {
				return protocolError("Invalid read reply")
			}
		}
	}

	return {
		row0: part.row0,
		col0: part.col0,
		rows: part.rows,
		cols: part.cols,
		values: result as MacroValuesReply,
		formats: undefined
	}
}

// A view over rects laid out on a grid: rect (gr, gc) covers the rows from gridRow0 + gr * stepRows and the columns
// from gridCol0 + gc * stepCols.
class GridView implements MacroCellView {
	readonly rows: number
	readonly cols: number
	private readonly row0: number
	private readonly col0: number
	private readonly gridRow0: number
	private readonly gridCol0: number
	private readonly stepRows: number
	private readonly stepCols: number
	private readonly gridCols: number
	private readonly rects: readonly Rect[]
	// The index in its rect of the cell rect() last found.
	private at = 0

	constructor(
		range: SheetRange,
		grid: { readonly row0: number; readonly col0: number; readonly stepRows: number; readonly stepCols: number; readonly cols: number },
		rects: readonly Rect[]
	) {
		this.rows = range.endRow - range.startRow + 1
		this.cols = range.endCol - range.startCol + 1
		this.row0 = range.startRow
		this.col0 = range.startCol
		this.gridRow0 = grid.row0
		this.gridCol0 = grid.col0
		this.stepRows = grid.stepRows
		this.stepCols = grid.stepCols
		this.gridCols = grid.cols
		this.rects = rects
	}

	// The rect holding a cell; its index in the rect goes to `at`.
	private rect(row: number, col: number): Rect | undefined {
		if (!isIndex(row, this.rows) || !isIndex(col, this.cols)) {
			return undefined
		}

		const r = this.row0 + row
		const c = this.col0 + col
		const rect =
			this.rects[Math.floor((r - this.gridRow0) / this.stepRows) * this.gridCols + Math.floor((c - this.gridCol0) / this.stepCols)]

		if (rect !== undefined) {
			this.at = (r - rect.row0) * rect.cols + (c - rect.col0)
		}

		return rect
	}

	kind(row: number, col: number): MacroCellKind {
		const kinds = this.rect(row, col)?.values?.kinds

		return kinds === undefined ? MACRO_CELL.EMPTY : ((kinds[this.at] ?? MACRO_CELL.EMPTY) as MacroCellKind)
	}

	number(row: number, col: number): number {
		const values = this.rect(row, col)?.values

		if (values === undefined) {
			return 0
		}

		const kind = values.kinds[this.at] ?? MACRO_CELL.EMPTY

		return kind === MACRO_CELL.EMPTY || kind === MACRO_CELL.STRING ? 0 : (values.numbers[this.at] ?? 0)
	}

	text(row: number, col: number): string {
		const values = this.rect(row, col)?.values

		if (values === undefined || (values.kinds[this.at] ?? MACRO_CELL.EMPTY) !== MACRO_CELL.STRING) {
			return ""
		}

		return values.strings[values.numbers[this.at] ?? -1] ?? ""
	}

	style(row: number, col: number): MacroCellStyle | undefined {
		const formats = this.rect(row, col)?.formats

		return formats === undefined ? undefined : formats.styles[formats.styleIndex[this.at] ?? -1]
	}
}

// The write buffer: one sheet's pending cells, a later write of a cell replacing the earlier.
class WriteBuffer {
	readonly sheet: SheetId
	readonly rows: number[] = []
	readonly cols: number[] = []
	readonly kinds: number[] = []
	readonly numbers: number[] = []
	readonly texts: (string | undefined)[] = []
	readonly index = new Map<number, number>()
	// Packed message bytes and ledger bytes held.
	bytes = 0
	held = 0
	minRow = SHEET_MAX_ROWS
	maxRow = -1
	minCol = SHEET_MAX_COLS
	maxCol = -1

	constructor(sheet: SheetId) {
		this.sheet = sheet
	}

	get count(): number {
		return this.rows.length
	}
}

// A host call: its messages, sent one at a time, and the replies so far. "created" when the VM suspends with it,
// "sent" while a reply is awaited, "answered" once the VM may resume (until decode runs).
class Ticket {
	steps: readonly Step[]
	readonly received: Received[] = []
	// undefined for the run-end flush.
	readonly finish: ((results: readonly unknown[], bytes: readonly number[]) => MacroNativeResult) | undefined
	state: "created" | "sent" | "answered" = "created"
	// Set by receive: why decode ends the run (a reply to another call, a reply that is not one or is larger than its
	// declared size, a reply that does not fit the ledger).
	failure: Failure | undefined
	// A call of the ticket was refused: only its remaining writes are still sent.
	refused = false
	// Ledger bytes held for the replies that came before the last.
	replyHeld = 0
	released = false
	// Messages posted.
	next = 0
	seq = -1
	// Steps at the front that only carry the status line: their refusals and results are not the call's.
	leading = 0
	// A status line sent between VM slices (no VM waits on it).
	background = false

	constructor(
		steps: readonly Step[],
		finish: ((results: readonly unknown[], bytes: readonly number[]) => MacroNativeResult) | undefined
	) {
		this.steps = steps
		this.finish = finish
	}
}

// ---------------------------------------------------------------------------------------------------------------
// The client

export class MacroBridgeClient {
	private ledger: MacroLedger | undefined
	private seq = 0
	// The one call in flight, from the VM's suspension to its decode (or the run-end flush's last reply).
	private ticket: Ticket | undefined

	// Writes: one open buffer per sheet (in the order they were opened), sealed batches waiting to be sent, and the
	// cells of both.
	private readonly buffers = new Map<SheetId, WriteBuffer>()
	private sealed: Batch[] = []
	private pending = 0
	// The current statement's writes flush at its end: it wrote a formula, or to a sheet that refused a write.
	private flushAtStatement = false
	// Sheets that refused a write this run.
	private readonly refusing = new Set<SheetId>()
	// The page ended the run on a host budget, so it takes no run-end flush.
	private pageBudget = false

	// The read cache, one map of tiles per kind of read, and the tiles of all kinds in the order they came in.
	private readonly cache = new Map<MacroReadWhat, Map<number, Tile>>([
		["values", new Map()],
		["formulas", new Map()],
		["text", new Map()],
		["formats", new Map()]
	])
	private readonly tiles = new Set<Tile>()
	private cacheBytes = 0
	// Tiles whose reads fetch only their own range, by kind of read, and the document's revision: it moves with every
	// change, which starts every hint's count over.
	private readonly noTile = new Map<MacroReadWhat, Map<number, NoTileHint>>([
		["values", new Map()],
		["formulas", new Map()],
		["text", new Map()],
		["formats", new Map()]
	])
	private revision = 0

	// Per run.
	private calls = 0
	private cellsWritten = 0
	private cellsRead = 0
	private dialogs = 0
	// The status line: the latest text not yet sent, the last one sent, and when one last went by the driver's clock.
	private statusText: string | undefined
	private statusShown: string | undefined
	private statusSentAt = -Infinity

	// Moves with every sheet.add and sheet.rename sent: a sheet list read before is out of date. Never reset.
	private sheetListRevision = 0

	// -----------------------------------------------------------------------------------------------------------
	// Runs

	// Before each run: resets the run's counters and drops anything a previous run left.
	beginRun(ledger: MacroLedger): void {
		this.discard()
		this.ledger = ledger
		this.calls = 0
		this.cellsWritten = 0
		this.cellsRead = 0
		this.dialogs = 0
		this.statusText = undefined
		this.statusShown = undefined
		this.statusSentAt = -Infinity
		this.refusing.clear()
		this.pageBudget = false

		for (const hints of this.noTile.values()) {
			hints.clear()
		}
	}

	// After the VM is done: the flush of pending writes, when the run kept its changes and there are any (its reply
	// goes to receive, which answers "ended"); otherwise the run's end at once. The read cache is dropped either way,
	// so the idle frame holds none of it.
	endRun(result: MacroRunResult): MacroBridgeEndStep {
		this.dropCache()

		const termination = result.termination
		const current = this.ticket
		const keep =
			(result.outcome !== "terminated" ||
				(termination !== undefined && !NO_END_FLUSH.has(termination) && !(termination === "hostBudget" && this.pageBudget))) &&
			!(current !== undefined && pageEnded(current))

		// A call still out leaves nothing else to send.
		if (!keep || current?.state === "sent") {
			this.discard()

			return { kind: "ended", end: {} }
		}

		// One the VM never sent, or never decoded, gives its unsent writes back.
		if (current !== undefined) {
			this.ticket = undefined
			this.settle(current)
		}

		const calls = this.flushCalls()

		// The page would refuse calls past the budget: the writes are dropped, and the run says so.
		if (this.calls + calls > MACRO_BRIDGE_LIMITS.callsPerRun) {
			this.discard()

			return { kind: "ended", end: { terminated: { reason: "hostBudget", message: BUDGET_END_MESSAGE } } }
		}

		this.calls += calls

		// A terminated run shows no status line, and one in front would hold up the writes: the page answers any other call
		// of a stopped run with the stop.
		const status = result.outcome === "terminated" ? undefined : this.takeStatus()

		if (calls === 0 && status === undefined) {
			return { kind: "ended", end: {} }
		}

		const steps = this.flushSteps()
		const ticket = new Ticket(status === undefined ? steps : [status, ...steps], undefined)

		ticket.leading = status === undefined ? 0 : 1
		this.ticket = ticket
		ticket.state = "sent"

		return { kind: "send", message: this.post(ticket) }
	}

	// Drops pending writes, the cache and any call in flight (the frame or run is going away).
	discard(): void {
		this.dropCache()

		if (this.ticket !== undefined) {
			this.release(this.ticket)
			this.ticket = undefined
		}

		let held = 0

		for (const buffer of this.buffers.values()) {
			held += buffer.held
		}

		for (const batch of this.sealed) {
			held += batch.held
		}

		this.ledger?.drop(held)
		this.buffers.clear()
		this.sealed = []
		this.pending = 0
		this.flushAtStatement = false
	}

	get stats(): MacroBridgeStats {
		return { calls: this.calls, cellsWritten: this.cellsWritten, cellsRead: this.cellsRead, dialogs: this.dialogs }
	}

	get sheetRevision(): number {
		return this.sheetListRevision
	}

	// Cells waiting to be sent.
	get pendingWrites(): number {
		return this.pending
	}

	get cachedTiles(): number {
		return this.tiles.size
	}

	// -----------------------------------------------------------------------------------------------------------
	// Driver

	// The first message of the ticket the VM suspended with (step.kind "host"): with now, the driver's clock, the
	// status line in front when it is due and the ticket does not carry one.
	send(request: unknown, now?: number): MacroSandboxMessage {
		const ticket = this.ticket

		if (!(request instanceof Ticket) || request !== ticket || ticket.state !== "created") {
			throw new Error("Not the bridge call the VM is waiting for")
		}

		const status = now === undefined || ticket.leading !== 0 ? undefined : this.dueStatus(now)

		if (status !== undefined) {
			ticket.steps = [status, ...ticket.steps]
			ticket.leading = 1
		}

		ticket.state = "sent"

		return this.post(ticket)
	}

	// A reply from the page. A reply that leaves more of its ticket to send is held on the ledger first, so a ticket
	// stops as soon as its replies do not fit.
	receive(message: { readonly seq: number; readonly bytes: number; readonly reply: unknown }): MacroBridgeNext {
		const ticket = this.ticket

		if (ticket === undefined || ticket.state !== "sent") {
			return { kind: "protocol" }
		}

		const reply = message.reply

		if (message.seq !== ticket.seq) {
			ticket.failure = { reason: "protocol", message: "Reply to a call that is not outstanding" }
		} else if (!isReply(reply)) {
			ticket.failure = { reason: "protocol", message: "Invalid reply" }
		} else if (!validReplySize(message.bytes)) {
			ticket.failure = { reason: "protocol", message: "Invalid reply size" }
		} else if (!(macroReplyBytes(reply) <= message.bytes)) {
			ticket.failure = { reason: "protocol", message: "Reply larger than its declared size" }
		} else {
			ticket.received.push({ bytes: message.bytes, reply })

			if (reply.outcome === "refused" && ticket.next > ticket.leading) {
				const call = ticket.steps[ticket.next - 1]?.call

				ticket.refused = true

				if (call?.op === "sheet.write") {
					this.refusing.add(call.sheet)
				}
			}

			const following = ticket.steps[ticket.next]

			if (
				(reply.outcome !== "terminated" || stoppedAtStatus(ticket, reply)) &&
				following !== undefined &&
				(!ticket.refused || following.batch !== undefined) &&
				this.holdReply(ticket, message.bytes)
			) {
				return { kind: "send", message: this.post(ticket) }
			}
		}

		ticket.state = "answered"

		if (ticket.background) {
			return this.continued(ticket)
		}

		if (ticket.finish === undefined) {
			return { kind: "ended", end: this.ended(ticket) }
		}

		return { kind: "resume", bytes: ticket.failure === undefined ? message.bytes : 0, reply: ticket }
	}

	private post(ticket: Ticket): MacroSandboxMessage {
		const step = ticket.steps[ticket.next] ?? protocolError("No call left")

		ticket.next++
		ticket.seq = this.seq++

		return { type: "call", seq: ticket.seq, call: step.call }
	}

	// Holds a reply that is not its ticket's last until decode, or records that it does not fit.
	private holdReply(ticket: Ticket, bytes: number): boolean {
		const ledger = this.ledger

		if (ledger === undefined || !fits(ledger, bytes)) {
			ticket.failure = { reason: "memory", message: MEMORY_MESSAGE }

			return false
		}

		ledger.hold(bytes)
		ticket.replyHeld += bytes

		return true
	}

	// The run-end flush: no VM to raise in, so its refusal or termination is reported.
	private ended(ticket: Ticket): MacroBridgeEnd {
		this.discard()

		if (ticket.failure !== undefined) {
			return { terminated: ticket.failure }
		}

		let refused: string | undefined

		for (let i = 0; i < ticket.received.length; i++) {
			const reply = ticket.received[i]?.reply

			if (reply?.outcome === "terminated") {
				return { terminated: { reason: reply.reason, message: reply.message } }
			}

			if (reply?.outcome === "refused" && i >= ticket.leading) {
				refused ??= reply.reason
			}
		}

		return refused === undefined ? {} : { refused }
	}

	// A status line sent between VM slices is answered: the VM steps on, stopped first when the page ended the run.
	private continued(ticket: Ticket): MacroBridgeNext {
		this.ticket = undefined
		this.release(ticket)

		if (ticket.failure !== undefined) {
			return { kind: "continue", terminated: ticket.failure.reason }
		}

		const reply = ticket.received[0]?.reply

		if (reply?.outcome === "terminated") {
			this.pageBudget ||= reply.reason === "hostBudget"

			return { kind: "continue", terminated: reply.reason }
		}

		return { kind: "continue", terminated: undefined }
	}

	// Lets go of everything a ticket holds: its batches, sent or not, and its held replies.
	private release(ticket: Ticket): void {
		if (ticket.released) {
			return
		}

		ticket.released = true
		this.ledger?.drop(ticket.replyHeld)

		for (const step of ticket.steps) {
			if (step.batch !== undefined) {
				this.ledger?.drop(step.batch.held)
			}
		}
	}

	// Lets go of what a ticket sent (its batches and held replies), puts the writes it never sent back in front of the
	// pending ones, and uncounts the calls and cells it never asked for.
	private settle(ticket: Ticket): void {
		if (ticket.released) {
			return
		}

		ticket.released = true

		const ledger = this.ledger
		const unsent: Batch[] = []

		ledger?.drop(ticket.replyHeld)

		for (let i = 0; i < ticket.steps.length; i++) {
			const step = ticket.steps[i]

			if (step === undefined) {
				continue
			}

			if (i < ticket.next) {
				if (step.batch !== undefined) {
					ledger?.drop(step.batch.held)
				}

				continue
			}

			this.calls--
			this.cellsRead -= step.cells

			// A status line never sent is still the one to show, unless the macro set a newer one since.
			if (i < ticket.leading && step.call.op === "status") {
				this.statusText ??= step.call.text
				this.statusShown = undefined
			}

			if (step.batch !== undefined) {
				unsent.push(step.batch)
				this.cellsWritten -= step.batch.count
				this.pending += step.batch.count
			}
		}

		if (unsent.length !== 0) {
			this.sealed = [...unsent, ...this.sealed]
		}
	}

	// -----------------------------------------------------------------------------------------------------------
	// Tickets

	// Ends the run when a call is already in flight (never two at once) or calls more would pass the call budget.
	private admit(calls: number): void {
		if (this.ticket !== undefined) {
			protocolError("A bridge call is already outstanding")
		}

		if (this.calls + calls > MACRO_BRIDGE_LIMITS.callsPerRun) {
			terminate("hostBudget", BUDGET_MESSAGE)
		}

		this.calls += calls
	}

	private suspend(
		ctx: MacroNativeContext,
		steps: readonly Step[],
		finish: (results: readonly unknown[], bytes: readonly number[]) => MacroNativeResult,
		leading = 0
	): MacroNativeResult {
		const ticket = new Ticket(steps, finish)

		ticket.leading = leading
		this.ticket = ticket

		return ctx.suspend(ticket, reply => this.decode(ticket, reply))
	}

	// Runs inside the VM after the last reply (the VM charged its size): charges the others, applies each reply in
	// order, then turns the results into the call's value. A refusal is error 1004 once every reply is applied.
	private decode(ticket: Ticket, reply: unknown): MacroNativeResult {
		if (reply !== ticket || this.ticket !== ticket || ticket.state !== "answered") {
			return protocolError("Invalid resume")
		}

		this.ticket = undefined
		this.settle(ticket)

		if (ticket.failure !== undefined) {
			return terminate(ticket.failure.reason, ticket.failure.message)
		}

		const ledger = this.requireLedger()
		const last = ticket.received.length - 1
		const results: unknown[] = []
		const sizes: number[] = []
		let refused: string | undefined

		for (let i = 0; i <= last; i++) {
			const received = ticket.received[i] ?? protocolError("Missing reply")
			const step = ticket.steps[i] ?? protocolError("Missing call")

			if (i < last) {
				ledger.chargeReply(received.bytes)
			}

			// The status line in front: only the page ending the run there is the call's.
			if (i < ticket.leading) {
				if (received.reply.outcome === "terminated") {
					this.pageBudget ||= received.reply.reason === "hostBudget"

					return terminate(received.reply.reason, received.reply.message)
				}

				continue
			}

			if (step.batch !== undefined) {
				this.invalidate(step.batch.area)
			} else if (MUTATING.has(step.call.op)) {
				this.invalidate(undefined)
			}

			const answer = received.reply

			if (answer.outcome === "terminated") {
				this.pageBudget ||= answer.reason === "hostBudget"

				return terminate(answer.reason, answer.message)
			}

			if (answer.outcome === "refused") {
				refused ??= answer.reason
				continue
			}

			results.push(answer.result)
			sizes.push(received.bytes)
		}

		if (refused !== undefined) {
			return raise(1004, refused)
		}

		if (results.length !== ticket.steps.length - ticket.leading) {
			return protocolError("Missing reply")
		}

		return (ticket.finish ?? protocolError("No decoder"))(results, sizes)
	}

	private requireLedger(): MacroLedger {
		return this.ledger ?? protocolError("The bridge has no run")
	}

	// -----------------------------------------------------------------------------------------------------------
	// Writes

	// Queues a cell write: kind is a MACRO_CELL write kind, number its value (as MacroTypedCells), text a STRING's or
	// ENTRY's text. A statement's writes end with endWrite.
	put(sheet: SheetId, row: number, col: number, kind: MacroCellKind, number: number, text?: string): void {
		const ledger = this.requireLedger()

		checkSheet(sheet)

		if (!isIndex(row, SHEET_MAX_ROWS) || !isIndex(col, SHEET_MAX_COLS) || !isIndex(kind, WRITE_KINDS + 1)) {
			raise(1004, "Invalid cell")
		}

		const textual = kind === MACRO_CELL.STRING || kind === MACRO_CELL.ENTRY
		const value = textual ? (text ?? "") : undefined

		if (value !== undefined && value.length > SHEET_MAX_CELL_TEXT) {
			raise(1004, "Text too long for a cell")
		}

		if (!textual && kind !== MACRO_CELL.EMPTY && !Number.isFinite(number)) {
			raise(1004, "Invalid cell value")
		}

		const messageBytes = packedBytes(value)
		let buffer = this.buffers.get(sheet)

		if (buffer !== undefined && buffer.bytes + messageBytes > WRITE_MESSAGE_BYTES) {
			this.seal(buffer)
			buffer = undefined
		}

		const key = row * SHEET_MAX_COLS + col
		const existing = buffer?.index.get(key)
		const heldBytes = pendingBytes(value)

		if (existing === undefined && this.cellsWritten + this.pending + 1 > MACRO_BRIDGE_LIMITS.cellsWrittenPerRun) {
			terminate("hostBudget", BUDGET_MESSAGE)
		}

		ledger.hold(heldBytes)

		if (buffer === undefined) {
			if (this.buffers.size >= MAX_BUFFERS) {
				const oldest = this.buffers.values().next().value

				if (oldest !== undefined) {
					this.seal(oldest)
				}
			}

			buffer = new WriteBuffer(sheet)
			this.buffers.set(sheet, buffer)
		}

		if (existing === undefined) {
			buffer.index.set(key, buffer.count)
			buffer.rows.push(row)
			buffer.cols.push(col)
			buffer.kinds.push(kind)
			buffer.numbers.push(textual ? 0 : number)
			buffer.texts.push(value)
			buffer.bytes += messageBytes
			buffer.held += heldBytes
			buffer.minRow = Math.min(buffer.minRow, row)
			buffer.maxRow = Math.max(buffer.maxRow, row)
			buffer.minCol = Math.min(buffer.minCol, col)
			buffer.maxCol = Math.max(buffer.maxCol, col)
			this.pending++
		} else {
			const old = buffer.texts[existing]
			const oldHeld = pendingBytes(old)

			ledger.drop(oldHeld)
			buffer.held += heldBytes - oldHeld
			buffer.bytes += messageBytes - packedBytes(old)
			buffer.kinds[existing] = kind
			buffer.numbers[existing] = textual ? 0 : number
			buffer.texts[existing] = value
		}

		if ((kind === MACRO_CELL.ENTRY && value !== undefined && value.startsWith("=")) || this.refusing.has(sheet)) {
			this.flushAtStatement = true
		}

		// A full batch goes at the end of this statement.
		if (buffer.count >= MACRO_BRIDGE_LIMITS.flushPendingCells) {
			this.seal(buffer)
		}
	}

	// Ends a statement's writes: flushes when the statement wrote a formula or to a sheet that refused a write, or
	// when 64k cells (or a full batch) are pending; else the writes stay pending and this is Empty.
	endWrite(ctx: MacroNativeContext): MacroNativeResult {
		if (!this.flushAtStatement && this.sealed.length === 0 && this.pending < MACRO_BRIDGE_LIMITS.flushPendingCells) {
			return EMPTY
		}

		this.admit(this.flushCalls())

		return this.suspend(ctx, this.flushSteps(), () => EMPTY)
	}

	// Packs a sheet's buffer into a batch.
	private seal(buffer: WriteBuffer): void {
		this.buffers.delete(buffer.sheet)

		const count = buffer.count

		if (count === 0) {
			return
		}

		const rows = new Uint32Array(count)
		const cols = new Uint16Array(count)
		const kinds = new Uint8Array(count)
		const numbers = new Float64Array(count)
		const strings: string[] = []
		let stringChars = 0

		for (let i = 0; i < count; i++) {
			rows[i] = buffer.rows[i] ?? 0
			cols[i] = buffer.cols[i] ?? 0
			kinds[i] = buffer.kinds[i] ?? 0

			const text = buffer.texts[i]

			if (text === undefined) {
				numbers[i] = buffer.numbers[i] ?? 0
			} else {
				numbers[i] = strings.length
				strings.push(text)
				stringChars += text.length
			}
		}

		// The packed form replaces the buffer on the ledger: its cells, and the strings array with each string's slot
		// and characters (the strings are the buffer's own). A cell's share is below its pending entry by more than the
		// array's base, so the hold after the drop cannot fail and lose the batch.
		const held =
			PACKED_CELL_BYTES * count +
			MACRO_LEDGER_COSTS.arrayBase +
			MACRO_LEDGER_COSTS.variantSlot * strings.length +
			MACRO_LEDGER_COSTS.stringPerChar * stringChars
		const ledger = this.requireLedger()
		const sheet = buffer.sheet

		ledger.drop(buffer.held)
		ledger.hold(held)
		this.sealed.push({
			sheet,
			cells: { rows, cols, kinds, numbers, strings },
			count,
			held,
			area: { sheet, minRow: buffer.minRow, maxRow: buffer.maxRow, minCol: buffer.minCol, maxCol: buffer.maxCol }
		})
	}

	// The sheet.write messages a flush sends now (an open buffer is never empty).
	private flushCalls(): number {
		return this.sealed.length + this.buffers.size
	}

	// Every pending write as sheet.write steps, in order; the client then has none.
	private flushSteps(): Step[] {
		for (const buffer of this.buffers.values()) {
			this.seal(buffer)
		}

		const steps: Step[] = this.sealed.map(batch => ({
			call: { op: "sheet.write", sheet: batch.sheet, cells: batch.cells },
			batch,
			cells: 0
		}))

		for (const batch of this.sealed) {
			this.cellsWritten += batch.count
		}

		this.sealed = []
		this.pending = 0
		this.flushAtStatement = false

		return steps
	}

	private touchesPending(sheet: SheetId, range: SheetRange): boolean {
		for (const buffer of this.buffers.values()) {
			if (overlaps(buffer, sheet, range.startRow, range.startCol, range.endRow, range.endCol)) {
				return true
			}
		}

		return this.sealed.some(batch => overlaps(batch.area, sheet, range.startRow, range.startCol, range.endRow, range.endCol))
	}

	// After a change of the document: drops the tiles it can have changed, and remembers those that did not spare what
	// they cost as not worth fetching whole. A sheet.write (area) can change every "values", "formulas" and "text"
	// tile, since a formula's result or a spill can change anywhere, and the "formats" tiles it overlaps; any other
	// change every tile.
	private invalidate(area: DirtyArea | undefined): void {
		this.revision++

		for (const tile of this.tiles) {
			const { what, key, sheet, rect } = tile

			if (
				area !== undefined &&
				what === "formats" &&
				!overlaps(area, sheet, rect.row0, rect.col0, rect.row0 + rect.rows - 1, rect.col0 + rect.cols - 1)
			) {
				continue
			}

			this.dropTile(tile)

			const hints = this.noTile.get(what)

			if (tile.spared >= TILE_CELLS) {
				hints?.delete(key)
				continue
			}

			if (hints !== undefined && hints.size >= MAX_NO_TILE_HINTS) {
				hints.clear()
			}

			hints?.set(key, { revision: this.revision, spent: 0 })
		}
	}

	// -----------------------------------------------------------------------------------------------------------
	// Reads

	// Reads a range: from the cache when every tile it covers is there and no pending write could change it, else from
	// the page (after a flush when one is needed). A read inside one tile fetches and caches the tile (only the range
	// while the tile is not worth it); a larger one fetches the range in bands of whole rows within the per-read cap.
	// decode gets the cells.
	read(
		ctx: MacroNativeContext,
		sheet: SheetId,
		range: SheetRange,
		what: MacroReadWhat,
		decode: (view: MacroCellView) => MacroNativeResult
	): MacroNativeResult {
		const ledger = this.requireLedger()

		checkSheet(sheet)

		if (!validRange(range)) {
			return raise(1004, "Invalid range")
		}

		const pending = this.pending !== 0
		// Any pending write can change a formula's result or a spill anywhere, so only a "formats" read of cells no
		// pending write touches skips the flush.
		const flush = pending && (what !== "formats" || this.touchesPending(sheet, range))
		const tileRow0 = Math.floor(range.startRow / TILE_ROWS)
		const tileCol0 = Math.floor(range.startCol / TILE_COLS)
		const tileRows = Math.floor(range.endRow / TILE_ROWS) - tileRow0 + 1
		const tileCols = Math.floor(range.endCol / TILE_COLS) - tileCol0 + 1
		const tileGrid = {
			row0: tileRow0 * TILE_ROWS,
			col0: tileCol0 * TILE_COLS,
			stepRows: TILE_ROWS,
			stepCols: TILE_COLS,
			cols: tileCols
		}
		const rows = range.endRow - range.startRow + 1
		const cols = range.endCol - range.startCol + 1
		// What the read costs when it fetches only its range.
		const cost = rows * cols + CALL_CELLS

		if (!flush) {
			const cached = this.cachedRects(sheet, what, tileRow0, tileCol0, tileRows, tileCols, cost)

			if (cached !== undefined) {
				return decode(new GridView(range, tileGrid, cached))
			}
		}

		const first = flush ? this.flushCalls() : 0
		const key = tileRows === 1 && tileCols === 1 ? tileKey(sheet, tileRow0, tileCol0) : undefined
		const single = key !== undefined && this.worthTile(what, key, flush, cost)
		const bandRows = single ? TILE_ROWS : Math.max(1, Math.floor(MACRO_BRIDGE_LIMITS.cellsPerRead / cols))
		const fetched = single ? TILE_CELLS : rows * cols

		if (this.cellsRead + fetched > MACRO_BRIDGE_LIMITS.cellsReadPerRun) {
			terminate("hostBudget", BUDGET_MESSAGE)
		}

		reserve(ledger, fetched * (what === "formats" ? FORMATS_CELL_BYTES : READ_CELL_BYTES))
		this.admit(first + (single ? 1 : Math.ceil(rows / bandRows)))
		this.cellsRead += fetched

		const parts: ReadPart[] = []

		if (single) {
			parts.push({ step: first, row0: tileGrid.row0, col0: tileGrid.col0, rows: TILE_ROWS, cols: TILE_COLS, tile: key })
		} else {
			for (let row = range.startRow; row <= range.endRow; row += bandRows) {
				parts.push({
					step: first + parts.length,
					row0: row,
					col0: range.startCol,
					rows: Math.min(bandRows, range.endRow - row + 1),
					cols,
					tile: undefined
				})
			}
		}

		const steps: Step[] = flush ? this.flushSteps() : []

		for (const part of parts) {
			steps.push({
				call: {
					op: "sheet.read",
					sheet,
					range: {
						startRow: part.row0,
						startCol: part.col0,
						endRow: part.row0 + part.rows - 1,
						endCol: part.col0 + part.cols - 1
					},
					what
				},
				batch: undefined,
				cells: part.rows * part.cols
			})
		}

		return this.suspend(ctx, steps, (results, sizes) => {
			const rects = parts.map(part => readRect(part, what, results[part.step]))
			const tile = parts[0]?.tile
			const spent = key === undefined ? cost : this.spend(what, key, cost)

			if (tile !== undefined) {
				this.cacheTile(sheet, what, tile, rects[0] ?? protocolError("Missing read"), sizes[first] ?? 0, spent)

				return decode(new GridView(range, tileGrid, rects))
			}

			return decode(
				new GridView(range, { row0: range.startRow, col0: range.startCol, stepRows: bandRows, stepCols: cols, cols: 1 }, rects)
			)
		})
	}

	// Whether a read inside a tile that is not served from the cache fetches the whole tile: unless the tile was dropped
	// before it spared what it cost, or this read's flush drops it so, and its reads since the last change (this one
	// included) do not cost as much yet.
	private worthTile(what: MacroReadWhat, key: number, flush: boolean, cost: number): boolean {
		// Cached still: this read flushes, and the flush drops it.
		const tile = this.cache.get(what)?.get(key)
		const hint = this.noTile.get(what)?.get(key)

		if (tile === undefined ? hint === undefined : tile.spared >= TILE_CELLS) {
			return true
		}

		return (flush || hint?.revision !== this.revision ? 0 : hint.spent) + cost >= TILE_CELLS
	}

	// Counts a read that went to the page against its tile's hint, if it has one; what the tile's reads cost since the
	// last change.
	private spend(what: MacroReadWhat, key: number, cost: number): number {
		const hint = this.noTile.get(what)?.get(key)

		if (hint === undefined) {
			return cost
		}

		hint.spent = hint.revision === this.revision ? hint.spent + cost : cost
		hint.revision = this.revision

		return hint.spent
	}

	// The rects of the tiles covering a range when all are cached: cost, what the read would cost on its own, is spared.
	private cachedRects(
		sheet: SheetId,
		what: MacroReadWhat,
		tileRow0: number,
		tileCol0: number,
		tileRows: number,
		tileCols: number,
		cost: number
	): Rect[] | undefined {
		const tiles = this.cache.get(what)
		const count = tileRows * tileCols

		if (tiles === undefined || tiles.size === 0 || count > tiles.size) {
			return undefined
		}

		const rects: Rect[] = []

		for (let r = 0; r < tileRows; r++) {
			for (let c = 0; c < tileCols; c++) {
				const tile = tiles.get(tileKey(sheet, tileRow0 + r, tileCol0 + c))

				if (tile === undefined) {
					return undefined
				}

				tile.spared += cost / count
				rects.push(tile.rect)
			}
		}

		return rects
	}

	private cacheTile(sheet: SheetId, what: MacroReadWhat, key: number, rect: Rect, bytes: number, spared: number): void {
		const tiles = this.cache.get(what)

		if (tiles === undefined || bytes > CACHE_BYTES) {
			return
		}

		const previous = tiles.get(key)

		if (previous !== undefined) {
			this.dropTile(previous)
		}

		for (const oldest of this.tiles) {
			if (this.tiles.size < CACHE_TILES && this.cacheBytes + bytes <= CACHE_BYTES) {
				break
			}

			this.dropTile(oldest)
		}

		this.requireLedger().hold(bytes)

		const tile: Tile = { what, key, sheet, rect, bytes, spared }

		tiles.set(key, tile)
		this.tiles.add(tile)
		this.cacheBytes += bytes
	}

	private dropTile(tile: Tile): void {
		this.cache.get(tile.what)?.delete(tile.key)
		this.tiles.delete(tile)
		this.cacheBytes -= tile.bytes
		this.ledger?.drop(tile.bytes)
	}

	private dropCache(): void {
		for (const tiles of this.cache.values()) {
			tiles.clear()
		}

		this.tiles.clear()
		this.ledger?.drop(this.cacheBytes)
		this.cacheBytes = 0
	}

	// -----------------------------------------------------------------------------------------------------------
	// Other calls

	// Any call but sheet.read and sheet.write (read and put): flushes pending writes first unless the call neither
	// reads cells nor changes the document, and drops the read cache after a call that changes the document. decode
	// gets the call's result.
	// Application.StatusBar: keeps the text (sanitized) to send with the next call, yield or run end. Never suspends.
	setStatus(text: string): void {
		const sanitized = sanitizeDisplay(text, "status")

		this.statusText = sanitized === this.statusShown ? undefined : sanitized
	}

	// Between VM slices: the status line as a call of its own, when one is waiting, nothing is outstanding, a
	// heartbeat interval has passed since the last one sent by the clock (now, the driver's) and the budget allows.
	// Its reply goes to receive, which answers "continue".
	statusMessage(now: number): MacroSandboxMessage | undefined {
		if (this.ticket !== undefined) {
			return undefined
		}

		const status = this.dueStatus(now)

		if (status === undefined) {
			return undefined
		}

		const ticket = new Ticket([status], undefined)

		ticket.leading = 1
		ticket.background = true
		ticket.state = "sent"
		this.ticket = ticket

		return this.post(ticket)
	}

	// The waiting status line as a step (takeStatus) once a heartbeat interval has passed since the last one.
	private dueStatus(now: number): Step | undefined {
		if (now - this.statusSentAt < MACRO_RUN_LIMITS.heartbeatIntervalMs) {
			return undefined
		}

		const status = this.takeStatus()

		if (status !== undefined) {
			this.statusSentAt = now
		}

		return status
	}

	// The waiting status line as a step, counted, when the budget has room for it; it is then no longer waiting.
	private takeStatus(): Step | undefined {
		const text = this.statusText

		if (text === undefined || this.calls + 1 > MACRO_BRIDGE_LIMITS.callsPerRun) {
			return undefined
		}

		this.calls++
		this.statusText = undefined
		this.statusShown = text

		return { call: { op: "status", text }, batch: undefined, cells: 0 }
	}

	call<K extends MacroCallOp>(
		ctx: MacroNativeContext,
		call: MacroCallOf<K>,
		decode: (result: MacroCallResult<K>) => MacroNativeResult
	): MacroNativeResult {
		this.requireLedger()

		let sent = call as MacroCall

		switch (sent.op) {
			case "sheet.read":
			case "sheet.write":
				return protocolError("Reads and writes go through read and put")
			case "dialog.msgbox":
			case "dialog.inputbox":
				if (this.dialogs + 1 > MACRO_RUN_LIMITS.dialogs) {
					terminate("dialogs", "This macro was stopped: it showed too many dialogs")
				}

				sent = dialogCall(sent)
				break
			case "status":
				sent = { op: "status", text: sanitizeDisplay(sent.text, "status") }
				break
			case "sheet.query":
				if (sent.query.type === "find") {
					checkLimit(sent.query.limit)
				}

				break
			case "docx.find":
				checkLimit(sent.limit)
				break
			default:
				break
		}

		if (!(macroMessageBytes(sent) <= MACRO_BRIDGE_LIMITS.messageBytes)) {
			terminate("hostBudget", BUDGET_MESSAGE)
		}

		const flushCalls = NO_FLUSH.has(sent.op) ? 0 : this.flushCalls()

		this.admit(flushCalls + 1)

		if (sent.op === "dialog.msgbox" || sent.op === "dialog.inputbox") {
			this.dialogs++
		} else if (sent.op === "sheet.command" && (sent.command.type === "sheet.add" || sent.command.type === "sheet.rename")) {
			this.sheetListRevision++
		}

		// A status call of its own replaces the waiting line; any other call takes the waiting line along in front.
		let status: Step | undefined

		if (sent.op === "status") {
			this.statusText = undefined
			this.statusShown = sent.text
		} else {
			status = this.takeStatus()
		}

		const steps: Step[] = status === undefined ? [] : [status]

		if (flushCalls !== 0) {
			steps.push(...this.flushSteps())
		}

		steps.push({ call: sent, batch: undefined, cells: 0 })

		return this.suspend(ctx, steps, results => decode(results[flushCalls] as MacroCallResult<K>), steps.length - flushCalls - 1)
	}
}

// Whether the page ended the run, or broke the protocol, in a reply the VM never decoded (it ended the run first, on
// its own charge of that reply): the run then takes no run-end flush, as if the reply had been decoded.
function pageEnded(ticket: Ticket): boolean {
	if (ticket.state !== "answered") {
		return false
	}

	if (ticket.failure?.reason === "protocol") {
		return true
	}

	return ticket.received.some(({ reply }) => reply.outcome === "terminated" && reply.reason !== "stop")
}

// Whether the user's Stop answered the status line in front of the run-end flush: the writes behind it are still sent.
function stoppedAtStatus(ticket: Ticket, reply: Extract<MacroReply, { readonly outcome: "terminated" }>): boolean {
	return reply.reason === "stop" && ticket.finish === undefined && ticket.next <= ticket.leading
}

// The message bytes of one packed cell (macroMessageBytes of its share of a sheet.write).
function packedBytes(text: string | undefined): number {
	return PACKED_CELL_BYTES + (text === undefined ? 0 : macroMessageStringBytes(text.length))
}

function pendingBytes(text: string | undefined): number {
	return PENDING_CELL_BYTES + (text === undefined ? 0 : stringCost(text.length))
}

function checkLimit(limit: number): void {
	if (!Number.isInteger(limit) || limit < 1) {
		raise(1004, "Invalid limit")
	}

	if (limit > MACRO_BRIDGE_LIMITS.findLimitPerCall) {
		terminate("hostBudget", BUDGET_MESSAGE)
	}
}

// A dialog's attacker strings, sanitized and capped before they are sent (the page sanitizes them again).
function dialogCall(call: MacroCallOf<"dialog.msgbox"> | MacroCallOf<"dialog.inputbox">): MacroCall {
	const title = call.title === undefined ? undefined : sanitizeDisplay(call.title, "dialogTitle")
	const prompt = sanitizeDisplay(call.prompt, "dialogBody")

	if (call.op === "dialog.msgbox") {
		return title === undefined ? { op: call.op, prompt, buttons: call.buttons } : { op: call.op, prompt, buttons: call.buttons, title }
	}

	return {
		op: call.op,
		prompt,
		...(title === undefined ? {} : { title }),
		...(call.default === undefined ? {} : { default: sanitizeDisplay(call.default, "dialogBody") }),
		...(call.type === undefined ? {} : { type: call.type })
	}
}
