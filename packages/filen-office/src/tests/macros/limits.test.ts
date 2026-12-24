import { describe, expect, it } from "vitest"
import {
	MACRO_BRIDGE_LIMITS,
	MACRO_DISPLAY_CAPS,
	MACRO_HEAP_LIMITS,
	MACRO_INSPECTION_KILL_MS,
	MACRO_INSPECTION_TOTAL_MS,
	MACRO_LEDGER_COSTS,
	MACRO_PARSE_LIMITS,
	MACRO_PROJECT_LIMITS,
	MACRO_REGEX_LIMITS,
	MACRO_RUN_LIMITS,
	MACRO_SIGNATURE_LIMITS,
	MACRO_UTF16_UNIT_BYTES
} from "../../core/macros/limits"

// Pins every value of the macro limits (the container, parser, heap, bridge and display caps). A change here is a
// security decision.

const MB = 1024 * 1024

describe("macro limits", () => {
	it("pins the project and decompression caps", () => {
		expect(MACRO_PROJECT_LIMITS).toEqual({
			projectBytes: 32 * MB,
			decompressedPerStream: 8 * MB,
			decompressedPerProject: 64 * MB,
			pptInflateOutput: 32 * MB,
			chunkBytes: 4096,
			dirRecords: 100_000,
			modules: 1000,
			sourcePerModule: 4 * MB,
			odfEventPartBytes: 32 * MB
		})
	})

	it("pins the parser caps", () => {
		expect(MACRO_PARSE_LIMITS).toEqual({
			tokensPerModule: 2_000_000,
			tokensPerProject: 4_000_000,
			identifierChars: 255,
			continuationsPerLine: 24,
			logicalLineChars: 65_536,
			nesting: 200
		})
	})

	it("pins the signature caps", () => {
		expect(MACRO_SIGNATURE_LIMITS).toEqual({
			blobBytes: MB,
			certificatesPerBlob: 16,
			rsaMinBits: 2048,
			rsaMaxBits: 8192,
			derNesting: 64
		})
	})

	it("pins the inspection worker kill timers", () => {
		expect(MACRO_INSPECTION_KILL_MS).toBe(10_000)
		expect(MACRO_INSPECTION_TOTAL_MS).toBe(300_000)
	})

	it("pins the run budgets", () => {
		expect(MACRO_RUN_LIMITS).toEqual({
			instructions: 200_000_000,
			sliceInstructions: 1_000_000,
			sliceMs: 5,
			busyMs: 30_000,
			hostMs: 10_000,
			heartbeatIntervalMs: 250,
			heartbeatTimeoutMs: 3000,
			callDepth: 512,
			dialogs: 200,
			debugPrintBytes: MB,
			statusBarChars: 200,
			timerResolutionMs: 10
		})
	})

	it("pins the heap ledger caps", () => {
		expect(MACRO_HEAP_LIMITS).toEqual({
			ledgerBytes: 64 * MB,
			arrayElements: 4_000_000,
			arrayDims: 8,
			stringChars: 16_000_000
		})
	})

	it("pins the calibrated ledger costs (at least 1.5x the heap growth per value measured on 4- and 8-byte fields)", () => {
		expect(MACRO_LEDGER_COSTS).toEqual({
			variantSlot: 120,
			stringBase: 96,
			stringPerChar: 3,
			ropeNode: 120,
			arrayBase: 384,
			arrayPerDim: 128,
			arrayPerElement: 120,
			objectEntry: 384
		})
	})

	it("sizes messages and Debug.Print output in UTF-16 units, never in ledger costs", () => {
		expect(MACRO_UTF16_UNIT_BYTES).toBe(2)
		// 1 MB of output is 512k code units.
		expect(MACRO_RUN_LIMITS.debugPrintBytes / MACRO_UTF16_UNIT_BYTES).toBe(512 * 1024)
	})

	it("never lowers a ledger cost below its minimum per-value size", () => {
		const floors = {
			variantSlot: 32,
			stringBase: 48,
			stringPerChar: 2,
			ropeNode: 48,
			arrayBase: 64,
			arrayPerDim: 32,
			arrayPerElement: 32,
			objectEntry: 128
		}

		for (const [key, floor] of Object.entries(floors)) {
			expect(MACRO_LEDGER_COSTS[key as keyof typeof MACRO_LEDGER_COSTS], key).toBeGreaterThanOrEqual(floor)
		}
	})

	it("pins the RegExp caps", () => {
		expect(MACRO_REGEX_LIMITS).toEqual({
			patternChars: 4096,
			programInstructions: 10_000,
			repetitionCount: 1000,
			matchesPerExecute: 100_000
		})
	})

	it("pins the bridge budgets", () => {
		expect(MACRO_BRIDGE_LIMITS).toEqual({
			callsPerRun: 100_000,
			outstandingRequests: 1,
			cellsWrittenPerRun: 1_000_000,
			messageBytes: 16 * MB,
			cellsPerRead: 64_000,
			cellsReadPerRun: 4_000_000,
			findLimitPerCall: 10_000,
			findResultsPerRun: 1_000_000,
			previewFormulaChars: 8192,
			previewCellsPerCall: 1_000_000,
			previewCellsPerRun: 20_000_000,
			flushPendingCells: 64_000
		})
	})

	it("pins the display caps", () => {
		expect(MACRO_DISPLAY_CAPS).toEqual({
			name: 64,
			certificateName: 128,
			fileName: 120,
			dialogTitle: 120,
			dialogBody: 2000,
			status: 200
		})
	})

	it("keeps the limits consistent with each other", () => {
		// A whole-project inflate can never be larger than the project cap, nor one read than the per-run cap.
		expect(MACRO_PROJECT_LIMITS.pptInflateOutput).toBe(MACRO_PROJECT_LIMITS.projectBytes)
		expect(MACRO_PROJECT_LIMITS.decompressedPerStream).toBeLessThanOrEqual(MACRO_PROJECT_LIMITS.decompressedPerProject)
		expect(MACRO_PARSE_LIMITS.tokensPerModule).toBeLessThanOrEqual(MACRO_PARSE_LIMITS.tokensPerProject)
		expect(MACRO_BRIDGE_LIMITS.cellsPerRead).toBeLessThanOrEqual(MACRO_BRIDGE_LIMITS.cellsReadPerRun)
		expect(MACRO_BRIDGE_LIMITS.findLimitPerCall).toBeLessThanOrEqual(MACRO_BRIDGE_LIMITS.findResultsPerRun)
		expect(MACRO_BRIDGE_LIMITS.previewCellsPerCall).toBeLessThanOrEqual(MACRO_BRIDGE_LIMITS.previewCellsPerRun)
		expect(MACRO_BRIDGE_LIMITS.flushPendingCells).toBeLessThanOrEqual(MACRO_BRIDGE_LIMITS.cellsWrittenPerRun)
		expect(MACRO_RUN_LIMITS.sliceInstructions).toBeLessThan(MACRO_RUN_LIMITS.instructions)
		expect(MACRO_RUN_LIMITS.heartbeatIntervalMs).toBeLessThan(MACRO_RUN_LIMITS.heartbeatTimeoutMs)
		expect(MACRO_DISPLAY_CAPS.status).toBe(MACRO_RUN_LIMITS.statusBarChars)
	})

	it("cannot be raised at run time", () => {
		const groups = [
			MACRO_PROJECT_LIMITS,
			MACRO_PARSE_LIMITS,
			MACRO_SIGNATURE_LIMITS,
			MACRO_RUN_LIMITS,
			MACRO_HEAP_LIMITS,
			MACRO_LEDGER_COSTS,
			MACRO_REGEX_LIMITS,
			MACRO_BRIDGE_LIMITS,
			MACRO_DISPLAY_CAPS
		]

		for (const group of groups) {
			expect(Object.isFrozen(group)).toBe(true)
			expect(Reflect.set(group, "x", 1)).toBe(false)
		}

		expect(Reflect.set(MACRO_HEAP_LIMITS, "ledgerBytes", 2 ** 40)).toBe(false)
		expect(MACRO_HEAP_LIMITS.ledgerBytes).toBe(64 * MB)
	})
})
