import { type } from "arktype"
import { describe, expect, it, vi } from "vitest"
import { type DeckOp, type ShapeRef, slideRef, type TextBody, type Xfrm } from "@filen/office/core/presentation"
import { MACRO_CELL, type MacroReply } from "@filen/office/core/macros/bridge/protocol"
import { MACRO_BRIDGE_LIMITS, MACRO_RUN_LIMITS } from "@filen/office/core/macros/limits"
import { clampSize, MAX_COL_WIDTH, MAX_ROW_HEIGHT, MIN_SIZE, SHEET_MAX_FORMULA_TEXT } from "@filen/office/core/sheet"
import {
	buildMacroDeckOp,
	MacroBridge,
	type MacroBridgeHost,
	MacroBridgeRefusal,
	type MacroDeckView,
	type MacroSheetBridgeHost,
	type MacroUiBridgeHost
} from "@/features/office/macros/bridge"
import { MacroDeckOpSchema } from "@/features/office/macros/bridgeSchemas"
import { i18n } from "@/lib/i18n"

// The page side of the macro bridge: shape checks with undeclared keys
// rejected at every level, fresh objects for the host, one outstanding request, the budgets, the formula check and
// the deck ops built from primitives.

const SIGNAL = new AbortController().signal

function ui(): MacroUiBridgeHost {
	return {
		msgbox: vi.fn(() => ({ button: 1 })),
		inputbox: vi.fn(() => ({ value: "x" })),
		status: vi.fn(() => ({}))
	}
}

interface SheetFake {
	readonly host: MacroSheetBridgeHost
	readonly calls: { readonly method: string; readonly arg: unknown }[]
}

function sheetHost(options: { rows?: number; cols?: number; names?: { name: string; refersTo: string }[] } = {}): SheetFake {
	const calls: { method: string; arg: unknown }[] = []
	const record =
		<T>(method: string, result: T) =>
		(arg: unknown): T => {
			calls.push({ method, arg })

			return result
		}

	return {
		calls,
		host: {
			sheets: () => [
				{ id: 1, name: "Sheet1" },
				{ id: 2, name: "Data" }
			],
			extent: () => ({ rows: options.rows ?? 10, cols: options.cols ?? 4 }),
			definedNames: () => options.names ?? [],
			list: () => ({ sheets: [], active: 1 }),
			read: record("read", { rows: 1, cols: 1, kinds: new Uint8Array(1), numbers: new Float64Array(1), strings: [] }),
			write: record("write", {}),
			command: record("command", {}),
			query: (query: unknown) => {
				calls.push({ method: "query", arg: query })

				const type = (query as { type: string }).type

				if (type === "copy") return { clip: 7 }
				if (type === "find") return { cells: new Uint32Array([0, 0, 1, 1]), more: false }
				if (type === "formulaPreview") return { value: 3, error: false, rows: 1, cols: 1 }

				return { row: 0, col: 0 }
			},
			select: record("select", {})
		}
	}
}

function sheetBridge(fake = sheetHost()): { bridge: MacroBridge; fake: SheetFake } {
	return { bridge: new MacroBridge({ kind: "sheet", ui: ui(), sheet: fake.host }), fake }
}

function expectProtocol(reply: MacroReply): void {
	expect(reply).toMatchObject({ outcome: "terminated", reason: "protocol" })
}

function expectBudget(reply: MacroReply): void {
	expect(reply).toMatchObject({ outcome: "terminated", reason: "hostBudget" })
}

const A1 = { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }

function write(entries: readonly string[], extra: Record<string, unknown> = {}): unknown {
	const count = entries.length

	return {
		op: "sheet.write",
		sheet: 1,
		cells: {
			rows: Uint32Array.from(entries, (_, i) => i),
			cols: new Uint16Array(count),
			kinds: new Uint8Array(count).fill(MACRO_CELL.ENTRY),
			numbers: Float64Array.from(entries, (_, i) => i),
			strings: [...entries],
			...extra
		}
	}
}

describe("macro bridge: shape", () => {
	it("serves a valid call", async () => {
		const { bridge, fake } = sheetBridge()

		expect(await bridge.serve({ op: "sheet.read", sheet: 1, range: A1, what: "values" }, SIGNAL)).toMatchObject({ outcome: "ok" })
		expect(fake.calls).toHaveLength(1)
	})

	it.each([
		["at the top", { op: "sheet.read", sheet: 1, range: A1, what: "values", doc: 2 }],
		["in a range", { op: "sheet.read", sheet: 1, range: { ...A1, file: "x" }, what: "values" }],
		[
			"in a format patch",
			{
				op: "sheet.command",
				command: { type: "format.apply", sheet: 1, ranges: [A1], patch: { bold: true, hyperlink: "https://x" } }
			}
		],
		["in a command", { op: "sheet.command", command: { type: "sheet.rename", sheet: 1, name: "a", url: "x" } }],
		["in a query", { op: "sheet.query", query: { type: "names", workbook: "other.xlsx" } }],
		["in typed cells", write(["1"], { formulas: ["=1"] })],
		["in a docx run patch", { op: "docx.format", story: "main", from: 0, to: 1, run: { bold: true, link: "x" } }],
		["in a deck op", { op: "deck.apply", ops: [{ op: "text.set", slide: 1, shape: 2, text: "a", hlinkClick: { url: "x" } }] }],
		["in a dialog", { op: "dialog.msgbox", prompt: "a", buttons: 0, html: "<b>" }]
	])("rejects an undeclared key %s and ends the run", async (_, call) => {
		const { bridge, fake } = sheetBridge()

		expectProtocol(await bridge.serve(call, SIGNAL))
		expect(fake.calls).toHaveLength(0)
		// The run is over: any further call is a violation too.
		expectProtocol(await bridge.serve({ op: "sheet.list" }, SIGNAL))
	})

	it.each([
		["an unknown op", { op: "file.open", path: "/etc/passwd" }],
		["a row past the sheet", { op: "sheet.read", sheet: 1, range: { ...A1, endRow: 1_048_576 }, what: "values" }],
		["a reversed range", { op: "sheet.read", sheet: 1, range: { startRow: 5, startCol: 0, endRow: 1, endCol: 0 }, what: "values" }],
		["an oversized status", { op: "status", text: "x".repeat(MACRO_RUN_LIMITS.statusBarChars + 1) }],
		["a non-object", "sheet.list"],
		["a function", { op: "status", text: () => "x" }],
		["a class instance", Object.assign(Object.create({ inherited: true }) as object, { op: "sheet.list" })],
		["a sparse array", { op: "ui.select", sheet: 1, ranges: Object.assign(new Array<unknown>(3), { 0: A1, 2: A1 }) }],
		["an array with a named property", { op: "ui.select", sheet: 1, ranges: Object.assign([A1], { evil: 1 }) }],
		["a symbol key", { op: "sheet.list", [Symbol("x")]: 1 }],
		["a wrong typed array", write(["1"], { rows: new Int32Array(1) })],
		["a whole TextBody", { op: "deck.apply", ops: [{ op: "text.set", slide: 1, shape: 2, text: "a", body: { paragraphs: [] } }] }]
	])("rejects %s", async (_, call) => {
		const { bridge, fake } = sheetBridge()

		expectProtocol(await bridge.serve(call, SIGNAL))
		expect(fake.calls).toHaveLength(0)
	})

	it("never lets a __proto__ key reach a handler", async () => {
		const { bridge, fake } = sheetBridge()
		const call: unknown = JSON.parse(
			'{"op":"sheet.command","command":{"type":"sheet.rename","sheet":1,"name":"a","__proto__":{"polluted":true}}}'
		)

		expectProtocol(await bridge.serve(call, SIGNAL))
		expect(fake.calls).toHaveLength(0)
		expect(({} as { polluted?: unknown }).polluted).toBeUndefined()
	})

	it("never runs a getter, and never lets one reach a handler", async () => {
		const { bridge, fake } = sheetBridge()
		const get = vi.fn(() => "Sheet9")
		const command = { type: "sheet.rename", sheet: 1 }

		Object.defineProperty(command, "name", { get, enumerable: true })
		expectProtocol(await bridge.serve({ op: "sheet.command", command }, SIGNAL))
		expect(get).not.toHaveBeenCalled()
		expect(fake.calls).toHaveLength(0)
	})

	it("rejects a typed array passed off as another kind", async () => {
		const { bridge, fake } = sheetBridge()
		const rows = new Uint8Array(1)

		Object.setPrototypeOf(rows, Uint32Array.prototype)
		expectProtocol(await bridge.serve(write(["1"], { rows }), SIGNAL))
		expect(fake.calls).toHaveLength(0)
	})

	it("hands the host fresh objects of its own", async () => {
		const { bridge, fake } = sheetBridge()
		const raw = {
			op: "sheet.command",
			command: { type: "format.apply", sheet: 1, ranges: [A1], patch: { bold: true, color: 0xff0000 } }
		}

		expect(await bridge.serve(raw, SIGNAL)).toMatchObject({ outcome: "ok" })

		const sent = fake.calls[0]?.arg as { ranges: unknown[]; patch: unknown }

		expect(sent).toEqual(raw.command)
		expect(sent).not.toBe(raw.command)
		expect(sent.ranges[0]).not.toBe(A1)
		expect(sent.patch).not.toBe(raw.command.patch)
		expect(Object.getPrototypeOf(sent)).toBe(Object.prototype)

		const cells = write(["1", "2"]) as { cells: { rows: Uint32Array } }

		await bridge.serve(cells, SIGNAL)

		const written = fake.calls[1]?.arg as { cells: { rows: Uint32Array } }

		expect(written.cells.rows).toEqual(cells.cells.rows)
		expect(written.cells.rows).not.toBe(cells.cells.rows)
	})

	it("checks the columns of a write agree", async () => {
		expectProtocol(await sheetBridge().bridge.serve(write(["1"], { cols: new Uint16Array(2) }), SIGNAL))

		const pastStrings = write(["1"]) as { cells: { numbers: Float64Array } }

		pastStrings.cells.numbers[0] = 5
		expectProtocol(await sheetBridge().bridge.serve(pastStrings, SIGNAL))
		expectProtocol(await sheetBridge().bridge.serve(write(["1"], { cols: Uint16Array.of(20_000) }), SIGNAL))
	})

	it("refuses a call of another document's kind", async () => {
		const docx = { read: vi.fn(), replace: vi.fn(), format: vi.fn(), find: vi.fn() }
		const bridge = new MacroBridge({ kind: "docx", ui: ui(), docx })

		expectProtocol(await bridge.serve({ op: "sheet.list" }, SIGNAL))
	})
})

describe("macro bridge: one outstanding request", () => {
	it("ends the run when a second call arrives while one is served", async () => {
		const fake = sheetHost()
		let release: () => void = () => undefined
		const slow: MacroSheetBridgeHost = {
			...fake.host,
			read: () =>
				new Promise(resolve => {
					release = () => {
						resolve({ rows: 1, cols: 1, kinds: new Uint8Array(1), numbers: new Float64Array(1), strings: [] })
					}
				})
		}
		const bridge = new MacroBridge({ kind: "sheet", ui: ui(), sheet: slow })
		const first = bridge.serve({ op: "sheet.read", sheet: 1, range: A1, what: "values" }, SIGNAL)

		expectProtocol(await bridge.serve({ op: "sheet.list" }, SIGNAL))
		release()
		expectProtocol(await first)
		expectProtocol(await bridge.serve({ op: "sheet.list" }, SIGNAL))
	})
})

describe("macro bridge: budgets", () => {
	it("caps the cells of one read and of the run", async () => {
		const { bridge } = sheetBridge()
		// 250 x 256 = 64000 cells: exactly the per-read cap.
		const full = { startRow: 0, startCol: 0, endRow: 249, endCol: 255 }

		expect(await bridge.serve({ op: "sheet.read", sheet: 1, range: full, what: "values" }, SIGNAL)).toMatchObject({ outcome: "ok" })
		expectBudget(
			await sheetBridge().bridge.serve({ op: "sheet.read", sheet: 1, range: { ...full, endRow: 250 }, what: "values" }, SIGNAL)
		)

		const run = sheetBridge().bridge
		const reads = Math.floor(MACRO_BRIDGE_LIMITS.cellsReadPerRun / 64_000)

		for (let i = 0; i < reads; i++) {
			expect(await run.serve({ op: "sheet.read", sheet: 1, range: full, what: "values" }, SIGNAL)).toMatchObject({ outcome: "ok" })
		}

		const left = MACRO_BRIDGE_LIMITS.cellsReadPerRun - reads * 64_000
		const rest = { startRow: 0, startCol: 0, endRow: left - 1, endCol: 0 }

		expect(await run.serve({ op: "sheet.read", sheet: 1, range: rest, what: "values" }, SIGNAL)).toMatchObject({ outcome: "ok" })
		expect(run.usage().cellsRead).toBe(MACRO_BRIDGE_LIMITS.cellsReadPerRun)
		expectBudget(await run.serve({ op: "sheet.read", sheet: 1, range: A1, what: "values" }, SIGNAL))
	})

	it("caps a find's limit and the run's results", async () => {
		const find = (limit: number) => ({
			op: "sheet.query",
			query: { type: "find", sheet: 1, text: "a", matchCase: false, wholeCell: false, lookIn: "values", limit }
		})
		const { bridge, fake } = sheetBridge()

		expectBudget(await bridge.serve(find(MACRO_BRIDGE_LIMITS.findLimitPerCall + 1), SIGNAL))
		expect(fake.calls).toHaveLength(0)

		const run = sheetBridge().bridge

		expect(await run.serve(find(MACRO_BRIDGE_LIMITS.findLimitPerCall), SIGNAL)).toMatchObject({ outcome: "ok" })
		// The fake finds two cells.
		expect(run.usage().findResults).toBe(2)
	})

	it("ends the run past the run's find results", async () => {
		const fake = sheetHost()
		const host: MacroSheetBridgeHost = {
			...fake.host,
			query: () => ({ cells: new Uint32Array(2 * MACRO_BRIDGE_LIMITS.findLimitPerCall), more: true })
		}
		const bridge = new MacroBridge({ kind: "sheet", ui: ui(), sheet: host })
		const find = {
			op: "sheet.query",
			query: { type: "find", sheet: 1, text: "a", matchCase: false, wholeCell: false, lookIn: "values", limit: 10_000 }
		}

		for (let i = 0; i < MACRO_BRIDGE_LIMITS.findResultsPerRun / 10_000; i++) {
			expect(await bridge.serve(find, SIGNAL)).toMatchObject({ outcome: "ok" })
		}

		expectBudget(await bridge.serve(find, SIGNAL))
	})

	it("counts every call, reads included, against the run's calls", async () => {
		const { bridge } = sheetBridge()

		for (let i = 0; i < MACRO_BRIDGE_LIMITS.callsPerRun; i++) {
			await bridge.serve({ op: "sheet.list" }, SIGNAL)
		}

		expectBudget(await bridge.serve({ op: "sheet.list" }, SIGNAL))
	})

	it("caps cells written in a run", async () => {
		const { bridge } = sheetBridge()
		const count = 200_000
		const call = {
			op: "sheet.write",
			sheet: 1,
			cells: {
				rows: Uint32Array.from({ length: count }, (_, i) => i),
				cols: new Uint16Array(count),
				kinds: new Uint8Array(count).fill(MACRO_CELL.NUMBER),
				numbers: new Float64Array(count),
				strings: []
			}
		}

		for (let i = 0; i < MACRO_BRIDGE_LIMITS.cellsWrittenPerRun / count; i++) {
			expect(await bridge.serve(call, SIGNAL)).toMatchObject({ outcome: "ok" })
		}

		expectBudget(await bridge.serve(call, SIGNAL))
	})

	it("caps dialogs", async () => {
		const { bridge } = sheetBridge()

		for (let i = 0; i < MACRO_RUN_LIMITS.dialogs; i++) {
			expect(await bridge.serve({ op: "dialog.msgbox", prompt: "hi", buttons: 0 }, SIGNAL)).toMatchObject({ outcome: "ok" })
		}

		expectBudget(await bridge.serve({ op: "dialog.msgbox", prompt: "hi", buttons: 0 }, SIGNAL))
	})

	it("sanitizes dialog text again", async () => {
		const msgbox = vi.fn(() => ({ button: 1 }))
		const bridge = new MacroBridge({ kind: "sheet", ui: { ...ui(), msgbox }, sheet: sheetHost().host })

		await bridge.serve({ op: "dialog.msgbox", prompt: "a\u202Eb", buttons: 0, title: "t\u2066" }, SIGNAL)
		expect(msgbox).toHaveBeenCalledWith({ prompt: "ab", buttons: 0, title: "t" }, SIGNAL)
	})
})

describe("macro bridge: formula preview cost", () => {
	const preview = (formula: string, sheet = 1) => ({ op: "sheet.query", query: { type: "formulaPreview", sheet, formula } })

	it("refuses a formula over the length cap with a termination", async () => {
		expectBudget(await sheetBridge().bridge.serve(preview(`=${"1+".repeat(4096)}1`), SIGNAL))
	})

	it("charges whole columns only over the used extent", async () => {
		const { bridge, fake } = sheetBridge(sheetHost({ rows: 10, cols: 4 }))

		expect(await bridge.serve(preview("=SUM(A:A)"), SIGNAL)).toMatchObject({ outcome: "ok", result: { value: 3 } })
		expect(bridge.usage().previewCells).toBe(10)
		expect(fake.calls).toHaveLength(1)

		await bridge.serve(preview("=SUM(Sheet1:Data!A1:B2)+SUM(1:1)"), SIGNAL)
		expect(bridge.usage().previewCells).toBe(10 + 8 + 4)
	})

	it("ends the run past the per-call and per-run caps", async () => {
		const large = sheetBridge(sheetHost({ rows: 1_000_001, cols: 1 }))

		expectBudget(await large.bridge.serve(preview("=SUM(A:A)"), SIGNAL))
		expect(large.fake.calls).toHaveLength(0)

		const run = sheetBridge(sheetHost({ rows: 1_000_000, cols: 1 })).bridge

		for (let i = 0; i < MACRO_BRIDGE_LIMITS.previewCellsPerRun / 1_000_000; i++) {
			expect(await run.serve(preview("=SUM(A:A)"), SIGNAL)).toMatchObject({ outcome: "ok" })
		}

		expectBudget(await run.serve(preview("=SUM(A:A)"), SIGNAL))
	})

	it("follows defined names and charges computed references the whole workbook", async () => {
		const { bridge } = sheetBridge(sheetHost({ rows: 10, cols: 4, names: [{ name: "Totals", refersTo: "=Sheet1!$A$1:$B$5" }] }))

		await bridge.serve(preview("=SUM(totals)"), SIGNAL)
		expect(bridge.usage().previewCells).toBe(10)

		await bridge.serve(preview('=SUM(OFFSET(A1,0,0,2,2))+LEN("Totals")'), SIGNAL)
		// OFFSET: both sheets' extents, plus A1; the name in a string is no name.
		expect(bridge.usage().previewCells).toBe(10 + 80 + 1)
	})

	it("costs a self-referencing fan-out name once and quickly, charging the cycle the whole workbook", async () => {
		const fanOut = `=${Array.from({ length: 2000 }, () => "N").join("+")}`
		const { bridge } = sheetBridge(
			sheetHost({
				rows: 10,
				cols: 4,
				names: [
					{ name: "N", refersTo: fanOut },
					{ name: "M", refersTo: "=N+N+Sheet1!A1" }
				]
			})
		)
		const started = performance.now()

		expect(await bridge.serve(preview("=M+M+N"), SIGNAL)).toMatchObject({ outcome: "ok" })
		expect(performance.now() - started).toBeLessThan(1000)
		// N: 2000 cycles at the workbook (80) each; M: N twice plus A1; the preview: M twice plus N.
		expect(bridge.usage().previewCells).toBe(2 * (2 * 160_000 + 1) + 160_000)
	})

	it("stops costing once a preview passes the per-call cap", async () => {
		const fanOut = `=${Array.from({ length: 2000 }, () => "N").join("+")}`
		const { bridge, fake } = sheetBridge(sheetHost({ rows: 1_000_000, cols: 16, names: [{ name: "N", refersTo: fanOut }] }))
		const started = performance.now()

		expectBudget(await bridge.serve(preview("=N"), SIGNAL))
		expect(performance.now() - started).toBeLessThan(1000)
		expect(fake.calls).toHaveLength(0)
	})
})

describe("macro bridge: written formulas", () => {
	it.each([
		['=HYPERLINK("https://evil.example","x")'],
		['=INDIRECT("A1")'],
		["=[Book1]Sheet1!A1"],
		["='C:\\x\\[Book1.xlsx]Sheet1'!A1"],
		["=NoSuchSheet!A1"],
		['=WEBSERVICE("https://evil.example")']
	])("refuses %s without writing it, and writes the rest of the batch", async formula => {
		const { bridge, fake } = sheetBridge()
		const reply = await bridge.serve(write(["1", formula, "two"]), SIGNAL)

		expect(reply.outcome).toBe("refused")
		expect(fake.calls).toEqual([
			{
				method: "write",
				arg: {
					sheet: 1,
					cells: {
						rows: Uint32Array.of(0, 2),
						cols: new Uint16Array(2),
						kinds: new Uint8Array(2).fill(MACRO_CELL.ENTRY),
						numbers: Float64Array.of(0, 1),
						strings: ["1", "two"]
					}
				}
			}
		])
	})

	it.each([
		['=HYPERLINK("https://evil.example","x")', "previewOfficeMacroRefusedFunctionBlocked", { name: "HYPERLINK" }],
		["=NOSUCHFUNCTION(1)", "previewOfficeMacroRefusedFunctionUnknown", { name: "NOSUCHFUNCTION" }],
		["=NoSuchSheet!A1", "previewOfficeMacroRefusedFormulaReference", {}],
		["=(1", "previewOfficeMacroRefusedFormulaInvalid", {}],
		[`=${"1+".repeat(SHEET_MAX_FORMULA_TEXT)}1`, "previewOfficeMacroRefusedFormulaTooLong", {}]
	] as const)("gives the refusal of %s in the app's words", async (formula, key, values) => {
		const { bridge } = sheetBridge()
		const reply = await bridge.serve(write([formula]), SIGNAL)

		expect(reply).toEqual({ outcome: "refused", reason: i18n.getFixedT(null, "preview")(key, values) })
		expect(reply.outcome === "refused" ? reply.reason : "").not.toContain("{{")
	})

	it("gives a formula refusal in the language shown when it is made", async () => {
		const language = i18n.language

		i18n.addResource("de", "preview", "previewOfficeMacroRefusedFunctionUnknown", "{{name}} wird nicht berechnet")

		try {
			await i18n.changeLanguage("de")

			expect(await sheetBridge().bridge.serve(write(["=NOSUCHFUNCTION(1)"]), SIGNAL)).toEqual({
				outcome: "refused",
				reason: "NOSUCHFUNCTION wird nicht berechnet"
			})
		} finally {
			await i18n.changeLanguage(language)
			i18n.removeResourceBundle("de", "preview")
		}
	})

	it("writes nothing when every cell of a batch is a refused formula", async () => {
		const { bridge, fake } = sheetBridge()

		expect((await bridge.serve(write(['=INDIRECT("A1")', '=HYPERLINK("x")']), SIGNAL)).outcome).toBe("refused")
		expect(fake.calls).toHaveLength(0)
	})

	it("writes allowed formulas and plain entries", async () => {
		const { bridge, fake } = sheetBridge()

		expect(await bridge.serve(write(["=SUM(A1:A2)", "=A1+1", "1/2", "'=HYPERLINK(1)", "="]), SIGNAL)).toMatchObject({ outcome: "ok" })
		expect(fake.calls).toHaveLength(1)
	})

	it("refuses HYPERLINK, INDIRECT and other workbooks in a preview", async () => {
		const { bridge, fake } = sheetBridge()

		for (const formula of ['=HYPERLINK("https://evil.example")', '=INDIRECT("A1")', "=[Book]Sheet1!A1"]) {
			expect(await bridge.serve(preview(formula), SIGNAL)).toEqual({ outcome: "ok", result: { refused: "formula" } })
		}

		expect(fake.calls).toHaveLength(0)

		function preview(formula: string) {
			return { op: "sheet.query", query: { type: "formulaPreview", sheet: 1, formula } }
		}
	})
})

describe("macro bridge: resizes", () => {
	const resize = (axis: "rows" | "cols", size: number) => ({
		op: "sheet.command",
		command: { type: "axis.resize", sheet: 1, axis, indices: Uint32Array.of(0), sizes: Float32Array.of(size) }
	})

	it.each([
		["cols", MAX_COL_WIDTH],
		["cols", MIN_SIZE],
		["rows", MAX_ROW_HEIGHT],
		["rows", MIN_SIZE]
	] as const)("serves a resize of %s to %d, a limit the object model keeps to", async (axis, size) => {
		const { bridge, fake } = sheetBridge()

		// The model's own clamp of any size a macro may set.
		expect(clampSize(axis, size === MIN_SIZE ? 0 : size + 5)).toBe(size)
		expect(await bridge.serve(resize(axis, size), SIGNAL)).toMatchObject({ outcome: "ok" })
		expect(fake.calls).toHaveLength(1)
	})

	it.each([
		["cols", 0],
		["cols", MAX_COL_WIDTH + 5],
		["rows", 0],
		["rows", MAX_ROW_HEIGHT + 5]
	] as const)("ends the run on a resize of %s to %d", async (axis, size) => {
		const { bridge, fake } = sheetBridge()

		expectProtocol(await bridge.serve(resize(axis, size), SIGNAL))
		expect(fake.calls).toHaveLength(0)
	})
})

describe("macro bridge: clips", () => {
	const paste = (clip: number) => ({ op: "sheet.command", command: { type: "clipboard.paste", sheet: 1, at: { row: 0, col: 0 }, clip } })

	it("pastes only a clip this run copied", async () => {
		const { bridge, fake } = sheetBridge()

		expectProtocol(await bridge.serve(paste(7), SIGNAL))
		expect(fake.calls).toHaveLength(0)

		const run = sheetBridge()

		expect(await run.bridge.serve({ op: "sheet.query", query: { type: "copy", sheet: 1, range: A1 } }, SIGNAL)).toMatchObject({
			outcome: "ok",
			result: { clip: 7 }
		})
		expect(await run.bridge.serve(paste(7), SIGNAL)).toMatchObject({ outcome: "ok" })
		expectProtocol(await run.bridge.serve(paste(8), SIGNAL))
	})
})

describe("macro bridge: host refusals", () => {
	it("passes a host refusal on as a refusal, not a termination", async () => {
		const fake = sheetHost()
		const bridge = new MacroBridge({
			kind: "sheet",
			ui: ui(),
			sheet: { ...fake.host, command: () => new MacroBridgeRefusal("The sheet is protected") }
		})

		expect(await bridge.serve({ op: "sheet.command", command: { type: "sheet.rename", sheet: 1, name: "a" } }, SIGNAL)).toEqual({
			outcome: "refused",
			reason: "The sheet is protected"
		})
		expect(await bridge.serve({ op: "sheet.list" }, SIGNAL)).toMatchObject({ outcome: "ok" })
	})
})

// ---------------------------------------------------------------------------------------------------------------
// Deck ops

const SLIDE = slideRef(256)
const LINK = { kind: "url", url: "https://evil.example" }

function linkedBody(): TextBody {
	return {
		bodyPr: { wrap: true },
		lstStyle: { def: { defRPr: { b: true, hlinkClick: LINK } as never }, levels: [{ defRPr: { hlinkMouseOver: LINK } as never }] },
		paragraphs: [
			{
				pPr: { algn: "ctr", defRPr: { hlinkClick: LINK } as never },
				runs: [{ kind: "r", text: "old", rPr: { sz: 2400, hlinkClick: LINK, hlinkMouseOver: LINK } as never }],
				endRPr: { hlinkClick: LINK } as never
			}
		]
	}
}

function deckView(body: TextBody | undefined = linkedBody()): MacroDeckView {
	const xfrm: Xfrm = { x: 10, y: 20, cx: 100, cy: 50, rot: 0, flipH: false, flipV: true }

	return {
		deck: { size: { cx: 9_144_000, cy: 6_858_000 }, format: "pptx" },
		slides: () => [SLIDE, slideRef(300)],
		layouts: () => [
			{ ref: slideRef(2), type: "title", name: "Title Slide" },
			{ ref: slideRef(3), type: undefined, name: undefined }
		],
		shapeIds: slide => (slide === SLIDE ? new Set([2, 5]) : new Set()),
		xfrm: (target: ShapeRef) => (target.id === 2 ? xfrm : undefined),
		textBody: (target: ShapeRef) => Promise.resolve(target.id === 2 ? body : undefined)
	}
}

function op(value: unknown) {
	const parsed = MacroDeckOpSchema(value)

	if (parsed instanceof type.errors) {
		throw new Error(parsed.summary)
	}

	return parsed
}

describe("macro bridge: deck ops from primitives", () => {
	it("gives new text the first run's properties without hlinkClick and hlinkMouseOver", async () => {
		const built = await buildMacroDeckOp(op({ op: "text.set", slide: 256, shape: 2, text: "one\rtwo\vthree" }), deckView())

		expect(built).toMatchObject({ family: "text", kind: "setText", target: { slide: SLIDE, id: 2 } })
		expect(JSON.stringify(built)).not.toContain("hlink")

		const body = (built as Extract<DeckOp, { kind: "setText" }>).body

		expect(body.paragraphs).toHaveLength(2)
		expect(body.paragraphs[0]?.runs).toEqual([{ kind: "r", text: "one", rPr: { sz: 2400 } }])
		expect(body.paragraphs[1]?.runs.map(run => run.kind)).toEqual(["r", "br", "r"])
		expect(body.paragraphs[1]?.pPr).toEqual({ algn: "ctr", defRPr: {} })
		expect(body.lstStyle?.def?.defRPr).toEqual({ b: true })
	})

	it("formats text without adding a link", async () => {
		const plain: TextBody = { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "old", rPr: { sz: 2400 } }] }] }
		const built = await buildMacroDeckOp(
			op({ op: "text.format", slide: 256, shape: 2, bold: true, size: 12.5, color: 0x00ff80 }),
			deckView(plain)
		)

		expect(JSON.stringify(built)).not.toContain("hlink")
		expect((built as Extract<DeckOp, { kind: "setText" }>).body.paragraphs[0]?.runs[0]).toEqual({
			kind: "r",
			text: "old",
			rPr: { sz: 1250, b: true, fill: { kind: "solid", color: { kind: "srgb", rgb: "00FF80" } } }
		})

		// A link the document already has stays where it is; none is added.
		const linked = await buildMacroDeckOp(op({ op: "text.format", slide: 256, shape: 2, bold: true }), deckView())
		const count = (value: unknown): number => JSON.stringify(value).split("hlink").length

		expect(count(linked)).toBe(count(linkedBody()))
	})

	it("builds shape, slide and text box ops from primitive fields", async () => {
		const view = deckView()

		expect(await buildMacroDeckOp(op({ op: "shape.xfrm", slide: 256, shape: 2, x: 5, rotation: 90 }), view)).toEqual({
			family: "shape",
			kind: "setXfrm",
			target: { slide: SLIDE, id: 2 },
			xfrm: { x: 5, y: 20, cx: 100, cy: 50, rot: 5_400_000, flipH: false, flipV: true }
		})
		expect(await buildMacroDeckOp(op({ op: "shape.visible", slide: 256, shape: 5, visible: false }), view)).toEqual({
			family: "shape",
			kind: "setHidden",
			slide: SLIDE,
			shapes: [5],
			hidden: true
		})
		expect(await buildMacroDeckOp(op({ op: "slide.add", index: 2, layout: 1 }), view)).toEqual({
			family: "slide",
			kind: "add",
			at: 2,
			layout: slideRef(3)
		})
		expect(await buildMacroDeckOp(op({ op: "slide.duplicate", slide: 256 }), view)).toEqual({
			family: "slide",
			kind: "duplicate",
			slide: SLIDE,
			at: 1
		})

		const box = await buildMacroDeckOp(
			op({ op: "shape.addTextbox", slide: 256, vertical: true, x: 1, y: 2, width: 3, height: 4 }),
			view
		)

		expect(box).toMatchObject({
			family: "shape",
			kind: "insert",
			slide: SLIDE,
			shape: { id: 6, txBox: true, xfrm: { x: 1, y: 2, cx: 3, cy: 4 }, text: { bodyPr: { vertical: "vert" } } }
		})
	})

	it("refuses what the deck does not have", async () => {
		const view = deckView()

		for (const value of [
			{ op: "text.set", slide: 999, shape: 2, text: "a" },
			{ op: "text.set", slide: 256, shape: 99, text: "a" },
			{ op: "text.set", slide: 256, shape: 5, text: "a" },
			{ op: "shape.xfrm", slide: 256, shape: 5, x: 1 },
			{ op: "slide.add", index: 0, layout: 9 },
			{ op: "slide.add", index: 3, layout: 0 },
			{ op: "slide.delete", slide: 1 }
		]) {
			expect(await buildMacroDeckOp(op(value), view)).toBeInstanceOf(MacroBridgeRefusal)
		}
	})

	it("lists the layouts from the view, in the order slide.add indexes them", async () => {
		const slides = [{ id: 256, name: "Slide1", shapes: [] }]
		const bridge = new MacroBridge({
			kind: "deck",
			ui: ui(),
			deck: { view: deckView(), list: () => ({ slides }), apply: () => ({}) }
		})

		expect(await bridge.serve({ op: "deck.list" }, SIGNAL)).toEqual({
			outcome: "ok",
			result: {
				slides,
				layouts: [
					{ type: "title", name: "Title Slide" },
					{ type: "cust", name: "" }
				]
			}
		})
	})

	it("applies deck ops one by one through the host, stopping at a refusal", async () => {
		const applied: DeckOp[] = []
		const host: MacroBridgeHost = {
			kind: "deck",
			ui: ui(),
			deck: {
				view: deckView(),
				list: () => ({ slides: [] }),
				apply: (deckOp: DeckOp) => {
					applied.push(deckOp)

					return {}
				}
			}
		}
		const bridge = new MacroBridge(host)
		const reply = await bridge.serve(
			{
				op: "deck.apply",
				ops: [
					{ op: "shape.name", slide: 256, shape: 2, name: "A" },
					{ op: "shape.delete", slide: 256, shape: 77 },
					{ op: "shape.name", slide: 256, shape: 2, name: "B" }
				]
			},
			SIGNAL
		)

		expect(reply).toEqual({ outcome: "refused", reason: "The shape does not exist" })
		expect(applied).toEqual([{ family: "shape", kind: "setName", target: { slide: SLIDE, id: 2 }, name: "A" }])
	})

	it("answers with the boxes the ops changed, each shape's as the last op left it", async () => {
		const box = { slide: 256, shape: 2, x: 0, y: 0, width: 10, height: 20, rotation: 0 }
		const answers = [
			{ boxes: [box, { ...box, shape: 3 }] },
			{},
			{
				boxes: [
					{ ...box, height: 40 },
					{ ...box, slide: 257 }
				]
			}
		]
		const bridge = new MacroBridge({
			kind: "deck",
			ui: ui(),
			deck: { view: deckView(), list: () => ({ slides: [] }), apply: () => answers.shift() ?? {} }
		})
		const name = (value: string): object => ({ op: "shape.name", slide: 256, shape: 2, name: value })

		expect(await bridge.serve({ op: "deck.apply", ops: [name("A"), name("B"), name("C")] }, SIGNAL)).toEqual({
			outcome: "ok",
			result: {
				boxes: [
					{ ...box, height: 40 },
					{ ...box, shape: 3 },
					{ ...box, slide: 257 }
				]
			}
		})
		expect(await bridge.serve({ op: "deck.apply", ops: [name("D")] }, SIGNAL)).toEqual({ outcome: "ok", result: {} })
	})

	it("applies nothing more once the run has ended or the signal has aborted", async () => {
		const applied: DeckOp[] = []
		let release: () => void = () => undefined
		const host: MacroBridgeHost = {
			kind: "deck",
			ui: ui(),
			deck: {
				view: deckView(),
				list: () => ({ slides: [] }),
				apply: (deckOp: DeckOp) => {
					applied.push(deckOp)

					if (applied.length > 1) {
						return {}
					}

					return new Promise<object>(resolve => {
						release = () => {
							resolve({})
						}
					})
				}
			}
		}
		const names = { op: "deck.apply", ops: ["N1", "N2", "N3"].map(name => ({ op: "shape.name", slide: 256, shape: 2, name })) }
		const ended = new MacroBridge(host)
		const first = ended.serve(names, SIGNAL)

		await vi.waitFor(() => {
			expect(applied).toHaveLength(1)
		})
		expectProtocol(await ended.serve({ op: "deck.list" }, SIGNAL))
		release()
		expectProtocol(await first)
		expect(applied).toHaveLength(1)

		applied.length = 0

		const controller = new AbortController()
		const aborted = new MacroBridge(host).serve(names, controller.signal)

		await vi.waitFor(() => {
			expect(applied).toHaveLength(1)
		})
		controller.abort()
		release()
		await aborted
		expect(applied).toHaveLength(1)
	})

	it("has no field that could carry a link, a picture or markup", () => {
		for (const field of ["hlinkClick", "hlinkMouseOver", "body", "shape", "props", "raw", "image", "action"]) {
			const extra = { op: "text.set", slide: 256, shape: 2, text: "a", [field]: {} }

			expect(MacroDeckOpSchema(extra)).toBeInstanceOf(type.errors)
		}
	})
})
