import { fileURLToPath } from "node:url"
import { build, type Rolldown } from "vite"
import { test, expect } from "./fixtures"
import { CALIBRATION_GLOBAL, type CalibrationReport } from "../src/macroFrame/calibrate/report"

// The macro heap ledger's calibration in Chromium. The calibration page
// (src/macroFrame/calibrate) is development only: it is built here from source and served on the app's origin by
// routes, never by the app's build. Its document is cross-origin isolated (COOP same-origin, COEP require-corp), the
// one kind of page where performance.measureUserAgentSpecificMemory exists; the sandbox frame is deliberately not
// isolated, so it cannot measure itself. The page runs every scenario of the real VM in a worker of its own and
// measures that worker's heap before and after the values are kept.
//
// It fails when a MACRO_LEDGER_COSTS entry is below 1.5x the largest per-value growth measured, or when a scenario
// keeps more than the ledger counts. The measurements are attached to the report. Chromium's V8 compresses pointers,
// as Electron's (the desktop shell's sandbox) does, so this one measurement covers both. It does not cover the 8-byte
// fields of Firefox and WebKit, which cannot measure a worker's heap: src/tests/macroCalibrate.test.ts gates the
// costs on Node's uncompressed V8 as their stand-in, and the Resource samples run in e2e on every engine.
// It needs no account (the read lane) and runs in Chromium alone: the other browsers skip the file before their
// browser starts.
//
// ForceEagerMeasureMemory: Chromium otherwise defers a measurement to its next garbage collection (seconds).

const SOURCE_ROOT = fileURLToPath(new URL("../src", import.meta.url))
const PAGE_ENTRY = fileURLToPath(new URL("../src/macroFrame/calibrate/page.ts", import.meta.url))
const WORKER_ENTRY = fileURLToPath(new URL("../src/macroFrame/calibrate/worker.ts", import.meta.url))
const PAGE_PATH = "/__macro-calibrate"
const SCRIPT_PATH = "/__macro-calibrate.js"
const COI = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" }

async function buildScript(entry: string, name: string, define: Record<string, string> = {}): Promise<string> {
	const result = await build({
		configFile: false,
		logLevel: "warn",
		resolve: { alias: [{ find: "@", replacement: SOURCE_ROOT }] },
		define: { "process.env.NODE_ENV": JSON.stringify("production"), ...define },
		build: {
			write: false,
			minify: false,
			copyPublicDir: false,
			reportCompressedSize: false,
			lib: { entry, name, formats: ["iife"], fileName: () => `${name}.js` },
			rolldownOptions: { output: { codeSplitting: false } }
		}
	})
	const outputs = (Array.isArray(result) ? result : [result]) as Rolldown.RolldownOutput[]
	const chunks = outputs.flatMap(output => output.output).filter(item => item.type === "chunk")

	if (chunks.length !== 1 || chunks[0] === undefined) {
		throw new Error(`macro-calibrate: expected one script for ${name}, got ${String(chunks.length)}`)
	}

	return chunks[0].code
}

// A JSON string literal in printable ASCII, so no decoding of the page's script can change the worker's source.
function asciiLiteral(text: string): string {
	return JSON.stringify(text).replace(/[^\x20-\x7e]/g, unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
}

// The page's script, with the worker's embedded as a string.
async function calibrationScript(): Promise<string> {
	const worker = await buildScript(WORKER_ENTRY, "filenMacroCalibrateWorker")

	return buildScript(PAGE_ENTRY, "filenMacroCalibrate", { __MACRO_CALIBRATE_WORKER__: asciiLiteral(worker) })
}

// Before test.use: Firefox and WebKit refuse the "chromium" channel at launch.
test.skip(({ browserName }) => browserName !== "chromium", "measureUserAgentSpecificMemory is Chromium's alone")

// Top level: launch options start a worker of their own. The full Chromium build: the headless shell has no memory
// measurement.
test.use({
	channel: "chromium",
	injectSession: false,
	serviceWorkers: "block",
	launchOptions: { args: ["--mute-audio", "--enable-blink-features=ForceEagerMeasureMemory"] }
})

test.describe("macro heap ledger calibration", () => {
	test("every ledger cost is at least 1.5x the measured heap growth per value", async ({ page }, testInfo) => {
		test.setTimeout(300_000)

		const script = await calibrationScript()

		await page.route(`**${PAGE_PATH}`, route =>
			route.fulfill({
				status: 200,
				contentType: "text/html; charset=utf-8",
				headers: COI,
				body: `<!doctype html><html><head><script src="${SCRIPT_PATH}"></script></head><body></body></html>`
			})
		)
		await page.route(`**${SCRIPT_PATH}`, route =>
			route.fulfill({
				status: 200,
				contentType: "text/javascript; charset=utf-8",
				headers: { ...COI, "Cross-Origin-Resource-Policy": "same-origin" },
				body: script
			})
		)
		await page.goto(PAGE_PATH)

		const report = await page.evaluate(name => Reflect.get(globalThis, name) as Promise<CalibrationReport>, CALIBRATION_GLOBAL)

		await testInfo.attach("macro-ledger-calibration.json", {
			body: JSON.stringify(report, null, "\t"),
			contentType: "application/json"
		})

		for (const sample of report.samples) {
			expect(sample.ledgerPerValue, JSON.stringify(sample)).toBeGreaterThanOrEqual(sample.bytesPerValue)
		}

		for (const requirement of report.requirements) {
			expect(requirement.current, JSON.stringify(requirement)).toBeGreaterThanOrEqual(requirement.required)
		}
	})
})
