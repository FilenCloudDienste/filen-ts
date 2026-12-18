import { DenseSparseChooseBasedOnThreshold, HyperFormula, type RawCellContent } from "hyperformula"
import { FormulaEngine, type EngineSheet } from "../core/sheet/formula/index"
import { buildSteps } from "../core/sheet/formula/slicedBuild"
import { drain } from "../core/slicing"

// The formula engine's memory on a large sheet: rows of nine value columns and a SUM of them, every result stored.
// Measured three ways in one process, retained heap after a full collection, the build's CPU time and the process's
// peak RSS: HyperFormula's own build with every cell a vertex (what the engine held before value cells were held apart),
// the build in steps with them held apart, and the formula engine (its sheets given as the spreadsheet gives them: the
// formulas by row, the values apart). Each way runs in a fresh process so peak RSS is its own.
//   node --expose-gc --import tsx src/bench/engineMemoryBench.ts <rows> <vertices|held|engine>

const gc = (globalThis as { gc?: () => void }).gc

if (gc === undefined) throw new Error("run with --expose-gc")

const MB = 1024 * 1024
const ROWS = Number(process.argv[2] ?? "100000")
const WAY = process.argv[3] ?? "held"
const COLS = 9

function retained(): number {
	gc?.()
	gc?.()

	const usage = process.memoryUsage()

	return (usage.heapUsed + usage.external) / MB
}

const CONFIG = {
	licenseKey: "gpl-v3",
	useArrayArithmetic: false,
	chooseAddressMappingPolicy: new DenseSparseChooseBasedOnThreshold(0.8),
	evaluateNullToZero: true,
	undoLimit: 0,
	maxRows: 1_048_576,
	maxColumns: 16_384
}

// The patches the engine installs, installed.
new FormulaEngine([{ name: "S", rows: [[1]], formulas: [] }], []).destroy()

function number(row: number, col: number): number {
	return row * COLS + col + 0.25
}

function sum(row: number): string {
	return `=SUM(A${String(row + 1)}:I${String(row + 1)})`
}

function contents(): RawCellContent[][] {
	const rows: RawCellContent[][] = []

	for (let row = 0; row < ROWS; row++) {
		const line: RawCellContent[] = []

		for (let col = 0; col < COLS; col++) line.push(number(row, col))

		line.push(sum(row))
		rows.push(line)
	}

	return rows
}

function* values(cell: (row: number, col: number, content: RawCellContent) => void): Generator<void, void> {
	for (let row = 0; row < ROWS; row++) {
		for (let col = 0; col < COLS; col++) cell(row, col, number(row, col))

		if (row % 4096 === 0) yield
	}
}

const before = retained()
const cpu = process.cpuUsage()
let keep: unknown

if (WAY === "vertices") keep = HyperFormula.buildFromSheets({ S: contents() }, CONFIG)
else if (WAY === "held") keep = drain(buildSteps([{ name: "S", rows: contents() }], CONFIG, []))
else {
	const rows: EngineSheet["rows"] = []

	for (let row = 0; row < ROWS; row++) {
		const line: EngineSheet["rows"][number] = []

		line[COLS] = sum(row)
		rows.push(line)
	}

	keep = new FormulaEngine([{ name: "S", rows, formulas: [], values, extent: { height: ROWS, width: COLS + 1 } }], [])
}

const used = process.cpuUsage(cpu)
const after = retained()

console.log(
	JSON.stringify({
		way: WAY,
		rows: ROWS,
		cells: ROWS * (COLS + 1),
		buildCpuMs: Math.round((used.user + used.system) / 1000),
		retainedMb: Math.round((after - before) * 10) / 10,
		bytesPerCell: Math.round(((after - before) * MB) / (ROWS * (COLS + 1))),
		peakRssMb: Math.round(process.resourceUsage().maxRSS / 1024),
		held: keep !== undefined
	})
)
