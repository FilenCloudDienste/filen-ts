import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { compareRecording, type RecordedSnippet, recorderPlan, suiteFingerprint } from "./recorder"
import { CONFORMANCE_DIR, isRecord, loadAreas } from "./suite"

// Records the conformance suite in Office (the manual step outside CI).
//
// 1. `pnpm exec tsx src/tests/macros/conformance/record.ts write <dir>` writes one folder per batch, plus manual.txt
//    with the snippets to record by hand.
// 2. In Excel (Windows, en-US locale, 64-bit), per batch: a new workbook saved as .xlsm, every file of the batch
//    folder imported into its VBA project (File > Import File), then the RecordConformance macro run. It writes
//    conformance-<batch>.jsonl next to the workbook.
// 3. `pnpm exec tsx src/tests/macros/conformance/record.ts compare <jsonl...>` lists the snippets whose recorded
//    result differs from the area files, and the ones the recording lacks. Correct the area files from it; a snippet
//    that reads the clock or Rnd's start seed can differ because of the run itself (the suite pins both in Filen).

function write(dir: string): void {
	const areas = loadAreas()
	const plan = recorderPlan(areas)
	const recorder = readFileSync(join(CONFORMANCE_DIR, "ConformanceRecorder.bas"), "utf8").replace(/\r?\n/g, "\r\n")

	plan.batches.forEach((files, b) => {
		const folder = join(dir, `batch-${b + 1}`)

		mkdirSync(folder, { recursive: true })
		writeFileSync(join(folder, "ConformanceRecorder.bas"), recorder, "latin1")

		for (const file of files) {
			writeFileSync(join(folder, file.name), file.text, "latin1")
		}
	})

	writeFileSync(join(dir, "manual.txt"), plan.manual.map(m => `${m.area}: ${m.snippet}\n    ${m.why}`).join("\n") + "\n", "utf8")

	process.stdout.write(`suite ${plan.fingerprint}: ${plan.batches.length} batches, ${plan.manual.length} snippets to record by hand\n`)
}

function isRecorded(value: unknown): value is RecordedSnippet {
	if (!isRecord(value)) {
		return false
	}

	const { kind, area, index, printed, error } = value

	return (
		(kind === "e" || kind === "p") &&
		typeof area === "string" &&
		Number.isInteger(index) &&
		typeof printed === "string" &&
		Number.isInteger(error)
	)
}

function compare(paths: readonly string[]): void {
	const areas = loadAreas()
	const fingerprint = suiteFingerprint(areas)
	const recorded: RecordedSnippet[] = []

	for (const path of paths) {
		const [head, ...lines] = readFileSync(path, "latin1")
			.split(/\r?\n/)
			.filter(line => line.length > 0)
		const first: unknown = JSON.parse(head ?? "{}")

		if (!isRecord(first) || first["fingerprint"] !== fingerprint) {
			throw new Error(`${path} was recorded from another version of the suite (this one is ${fingerprint})`)
		}

		for (const line of lines) {
			const value: unknown = JSON.parse(line)

			if (!isRecorded(value)) {
				throw new Error(`${path}: bad line ${line}`)
			}

			recorded.push(value)
		}
	}

	const { differences, missing } = compareRecording(areas, recorded)

	process.stdout.write(
		[`${differences.length} differences`, ...differences, "", `${missing.length} not recorded`, ...missing, ""].join("\n")
	)
	process.exitCode = differences.length > 0 || missing.length > 0 ? 1 : 0
}

const [command, ...rest] = process.argv.slice(2)

if (command === "write" && rest.length === 1 && rest[0] !== undefined) {
	write(rest[0])
} else if (command === "compare" && rest.length > 0) {
	compare(rest)
} else {
	process.stderr.write("usage: record.ts write <dir> | record.ts compare <recording.jsonl...>\n")
	process.exitCode = 2
}
