import { readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { macroXlsm } from "./fixtures/xlsm"

// The workbook the desktop e2e's macro sandbox chain opens (filen-desktop/scripts/ci/e2e/chains/macroFrame.ts). The
// harness runs under plain Node with only the desktop's dependencies, so it cannot build the workbook itself: the file
// is kept beside it, and this keeps it what the generator makes. Its one procedure, Module1.Probe, reads a cell and
// changes nothing, so a run ends without the post-run prompt. To write the file anew, run this test with
// FILEN_OFFICE_WRITE_DESKTOP_FIXTURE=1.
const FIXTURE = fileURLToPath(new URL("../../../../filen-desktop/scripts/ci/e2e/assets/macroFrame.xlsm", import.meta.url))
const MODULE = ['Attribute VB_Name = "Module1"', "Sub Probe()", "    Dim v", '    v = Range("A1").Value', "End Sub", ""].join("\r\n")

function build(): Promise<Uint8Array> {
	return macroXlsm({ modules: [{ name: "Module1", kind: "standard", source: MODULE }], cells: { A1: "Macro sandbox probe" } })
}

describe("desktop e2e macro workbook", () => {
	it("is the generator's workbook, entry by entry", async () => {
		const built = await build()

		if (process.env["FILEN_OFFICE_WRITE_DESKTOP_FIXTURE"] === "1") {
			writeFileSync(FIXTURE, built)
		}

		// Entry by entry: the zip's entry times are written in local time, so whole files differ between time zones.
		const kept = unzipSync(readFileSync(FIXTURE))
		const fresh = unzipSync(built)

		expect(Object.keys(kept).sort()).toEqual(Object.keys(fresh).sort())

		for (const [name, bytes] of Object.entries(fresh)) {
			expect(Buffer.from(kept[name] ?? new Uint8Array(0)).equals(Buffer.from(bytes)), name).toBe(true)
		}
	})
})
