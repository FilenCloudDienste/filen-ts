// Every limit of the macro pipeline, in one place so the tests can
// pin them. Sizes written in KB/MB are binary (1 MB = 2^20 bytes); counts written with k/M are decimal. Each group
// is frozen: no code (and no compromised interpreter) can raise a limit at run time.

import { SHEET_MAX_BLOCK_CELLS } from "../sheet/protocol"

const KB = 1024
const MB = 1024 * KB

// Containers, decompression and the OVBA project.
export const MACRO_PROJECT_LIMITS = Object.freeze({
	// Raw project bytes (the vbaProject part, the Macros or _VBA_PROJECT_CUR storage, the .ppt embedded CFB).
	projectBytes: 32 * MB,
	// Decompressed output of one compressed container (one stream).
	decompressedPerStream: 8 * MB,
	// Decompressed output of every stream of one project together.
	decompressedPerProject: 64 * MB,
	// Inflate output of a .ppt ExOleObjStg; the declared size is only an upper bound, never an allocation size.
	pptInflateOutput: 32 * MB,
	// Decompressed bytes of one OVBA chunk ([MS-OVBA] §2.4.1); more is corrupt.
	chunkBytes: 4096,
	// Records in the dir stream.
	dirRecords: 100_000,
	// Modules in one project (VBA) or one document (Basic, every library together).
	modules: 1000,
	// Source of one module, in decompressed bytes (VBA) or characters (Basic).
	sourcePerModule: 4 * MB,
	// One ODF part carrying event bindings (content.xml, styles.xml), by its declared and its inflated size; a larger
	// one makes the Basic project unreadable.
	odfEventPartBytes: 32 * MB
})

// Lexer and parser.
export const MACRO_PARSE_LIMITS = Object.freeze({
	tokensPerModule: 2_000_000,
	// Tokens of every module of one project together: all their syntax trees are alive at once, outside the heap ledger.
	tokensPerProject: 4_000_000,
	identifierChars: 255,
	// Line continuations ("_" at a line's end) in one logical line, as VBA allows.
	continuationsPerLine: 24,
	logicalLineChars: 64 * KB,
	// Nesting of blocks and expressions together; bounds the parser's JS stack.
	nesting: 200
})

// Signature blobs and their verification.
export const MACRO_SIGNATURE_LIMITS = Object.freeze({
	blobBytes: 1 * MB,
	certificatesPerBlob: 16,
	rsaMinBits: 2048,
	rsaMaxBits: 8192,
	derNesting: 64
})

// The same-origin inspection worker: terminated after this, whatever it is doing. The time it waits for a part of a
// document read through a range port is not counted.
export const MACRO_INSPECTION_KILL_MS = 10_000

// An inspection through a range port as a whole, its reads included. A read that stalls fails earlier, at the range
// reader's own limit.
export const MACRO_INSPECTION_TOTAL_MS = 300_000

// One run in the sandbox.
export const MACRO_RUN_LIMITS = Object.freeze({
	instructions: 200_000_000,
	// The VM yields after this many instructions or sliceMs, whichever comes first.
	sliceInstructions: 1_000_000,
	sliceMs: 5,
	// Busy time (dialogs and host replies not counted).
	busyMs: 30_000,
	// Time the page spends answering bridge calls.
	hostMs: 10_000,
	heartbeatIntervalMs: 250,
	heartbeatTimeoutMs: 3000,
	callDepth: 512,
	dialogs: 200,
	// Debug.Print output, as UTF-16 code units of MACRO_UTF16_UNIT_BYTES each (512k).
	debugPrintBytes: 1 * MB,
	statusBarChars: 200,
	// Resolution of Timer and Now (side channels).
	timerResolutionMs: 10
})

// The heap ledger: the primary hard memory bound of a run and of the idle project state.
export const MACRO_HEAP_LIMITS = Object.freeze({
	ledgerBytes: 64 * MB,
	arrayElements: 4_000_000,
	arrayDims: 8,
	stringChars: 16_000_000
})

// Ledger costs in bytes, calibrated (filen-web src/macroFrame/calibrate) on the VM's real values. The
// sandbox runs on V8 with compressed pointers (4-byte tagged fields: Chromium, and Electron's V8 in the desktop shell)
// and on engines whose fields are 8 bytes (SpiderMonkey in Firefox and JavaScriptCore in WebKit, NaN-boxed values).
// Each cost is at least 1.5x the larger of two measurements: Chromium's measureUserAgentSpecificMemory
// (e2e/macro-calibrate.spec.ts) for compressed V8, and Node's V8, which does not compress pointers, as the stand-in for
// 8-byte fields (src/tests/macroCalibrate.test.ts). Firefox and WebKit cannot measure a worker's heap, so their own
// check is the Resource samples run in e2e on every engine. A value's tagged wrapper is part of its cost: a
// computed Double held by an array element or a slot is charged nothing else. A bridge reply and a read-cache tile
// cost their byte size. These costs size the ledger only: message sizes and the Debug.Print cap are in UTF-16 units
// (MACRO_UTF16_UNIT_BYTES), never in ledger costs. The limits test pins these numbers.
export const MACRO_LEDGER_COSTS = Object.freeze({
	// One Variant slot (a Type or class field, a local, module storage) holding a computed scalar: measured 40 / 72
	// (compressed / 8-byte fields).
	variantSlot: 120,
	// A string's wrapper and header: measured 35 / 58.
	stringBase: 96,
	// Per UTF-16 code unit: measured 2 / 2 (two-byte storage).
	stringPerChar: 3,
	// Plus the flattened length, charged as a string: a concatenation's wrapper and cons node, measured 41 / 72.
	ropeNode: 120,
	// An array value with its storage and one dimension's bounds: measured 118 / 224.
	arrayBase: 384,
	// Each further dimension's bounds: measured 37 / 75.
	arrayPerDim: 128,
	// One element holding a computed scalar: measured 40 / 73.
	arrayPerElement: 120,
	// One object, or one Collection or Dictionary entry with its scalar key and item: measured 137 / 231.
	objectEntry: 384
})

// Bytes of one UTF-16 code unit, as a structured clone carries a two-byte string: the unit of message sizes and of
// the Debug.Print cap.
export const MACRO_UTF16_UNIT_BYTES = 2

// VBScript.RegExp on the linear-time engine.
export const MACRO_REGEX_LIMITS = Object.freeze({
	patternChars: 4096,
	// After counted repetitions are expanded.
	programInstructions: 10_000,
	repetitionCount: 1000,
	matchesPerExecute: 100_000
})

// The bridge between the sandbox and the page.
export const MACRO_BRIDGE_LIMITS = Object.freeze({
	// Every call, reads included.
	callsPerRun: 100_000,
	outstandingRequests: 1,
	cellsWrittenPerRun: 1_000_000,
	messageBytes: 16 * MB,
	cellsPerRead: SHEET_MAX_BLOCK_CELLS,
	cellsReadPerRun: 4_000_000,
	findLimitPerCall: 10_000,
	findResultsPerRun: 1_000_000,
	previewFormulaChars: 8192,
	previewCellsPerCall: 1_000_000,
	previewCellsPerRun: 20_000_000,
	// The sandbox flushes coalesced writes at this many pending cells.
	flushPendingCells: 64_000
})

// Length caps of attacker strings shown in the UI, in UTF-16 code units after sanitizing.
export const MACRO_DISPLAY_CAPS = Object.freeze({
	// Module, procedure, library and project names.
	name: 64,
	certificateName: 128,
	fileName: 120,
	dialogTitle: 120,
	dialogBody: 2000,
	status: MACRO_RUN_LIMITS.statusBarChars
})

export type MacroDisplayField = keyof typeof MACRO_DISPLAY_CAPS
