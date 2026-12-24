import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { MACRO_INSPECTION_KILL_MS, MACRO_PROJECT_LIMITS } from "../../core/macros/limits"
import { signatureBanner } from "../../core/macros/ovba/signature"
import type { MacroSignatureState } from "../../core/macros/types"
import { CORPUS_DIR } from "../corpusDir"
import { budget } from "../timing"
import { inspectMacros, type MacroInspection } from "../../dom/macros/inspect"
import { macroCryptoDeps } from "./fixtures/signature"

// The corpus sweep: every corpus file the catalogue lists with macros goes through the
// shipped inspection entry (inspectMacros: locate, read, stomping, XLM, event bindings, signatures) without a throw, within the inspection worker's
// kill timer, and ends with a readable project. The catalogue is committed, so the file list is pinned; the files
// themselves are fetched (`pnpm run corpus:fetch`) and the sweep covers those present.

const NOW = Date.UTC(2026, 11, 17)
const OPTIONS = { now: NOW, deps: macroCryptoDeps }
// The one signed file (legacy MD5 signer, which WebCrypto cannot check).
const SIGNED = "xlsm/govuk__Self_cert_-_FT4_AHSC_and_training_of_governors_1617.xlsm"
const STATES: ReadonlySet<MacroSignatureState> = new Set([
	"unsigned",
	"valid",
	"weak",
	"certificateProblem",
	"invalid",
	"unverifiable",
	"notVerified"
])

// Projects PowerPoint 2016 and later stored as a zlib stream ended by a sync flush. The catalogue does not list them
// with macros.
const SYNC_FLUSHED = ["ppt/poi__59302.ppt", "ppt/tika__testPPT_macros.ppt"]

const catalogue = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "..", "corpus", "catalogue.json"), "utf8")) as {
	files: { path: string }[]
}
// The counts sit under a family-specific key ("features", "streams"...): any occurrence counts.
const listed = (key: string): string[] => catalogue.files.filter(file => JSON.stringify(file).includes(`"${key}":1`)).map(file => file.path)
const MACRO_FILES = listed("macros")
const MACRO_SHEET_FILES = listed("macroSheets")
const present = (paths: readonly string[]): string[] => paths.filter(path => existsSync(join(CORPUS_DIR, path)))

describe("the macro corpus catalogue", () => {
	it("lists 103 files with macros and one with macro sheets", () => {
		expect(MACRO_FILES).toHaveLength(103)
		expect(MACRO_SHEET_FILES).toEqual(["xls/poi__60405.xls"])
	})
})

describe.skipIf(present(MACRO_FILES).length === 0)("corpus files with macros", () => {
	it("all inspect without throwing, each within the kill timer, to a readable project", { timeout: 600_000 }, async () => {
		const problems: string[] = []
		let modules = 0
		let slowest = 0

		for (const path of present(MACRO_FILES)) {
			const bytes = new Uint8Array(readFileSync(join(CORPUS_DIR, path)))
			const started = performance.now()
			let inspection: MacroInspection

			try {
				inspection = await inspectMacros(bytes, OPTIONS)
			} catch (error) {
				problems.push(`${path}: threw ${error instanceof Error ? error.message : String(error)}`)

				continue
			}

			slowest = Math.max(slowest, performance.now() - started)

			// A file with macros is never "none": a damaged container must not hide them.
			if (inspection.kind !== "project") {
				problems.push(`${path}: ${inspection.kind === "unreadable" ? inspection.reason : inspection.kind}`)

				continue
			}

			const { project, projectDigest, signature } = inspection

			expect(projectDigest, path).toMatch(/^[0-9a-f]{64}$/)

			if (!project.readable) {
				problems.push(`${path}: unreadable: ${project.reason}`)

				continue
			}

			expect(project.modules.length, path).toBeLessThanOrEqual(MACRO_PROJECT_LIMITS.modules)

			for (const module of project.modules) {
				modules++

				// Clean files: no module is flagged as stomped.
				if (module.stomped) {
					problems.push(`${path}: ${module.name} flagged as stomped`)
				}

				expect(module.source === undefined || module.source.length <= MACRO_PROJECT_LIMITS.sourcePerModule, path).toBe(true)
			}

			expect(STATES.has(signature.state), path).toBe(true)
			// The banner model carries a state and a flag, never a certificate name.
			expect(Object.keys(signatureBanner(signature)).sort()).toEqual(["signed", "state"])

			if (path === SIGNED) {
				expect(signature.state, path).toBe("unverifiable")
			} else if (project.container !== "odf") {
				expect(signature.state, path).toBe("unsigned")
			}
		}

		expect(problems).toEqual([])
		expect(modules).toBeGreaterThan(0)
		expect(slowest).toBeLessThan(budget(MACRO_INSPECTION_KILL_MS))
	})
})

describe.skipIf(present(SYNC_FLUSHED).length === 0)("corpus presentations with a sync-flushed macro project", () => {
	it("read to a project with its modules", async () => {
		for (const path of present(SYNC_FLUSHED)) {
			const inspection = await inspectMacros(new Uint8Array(readFileSync(join(CORPUS_DIR, path))), OPTIONS)

			expect(inspection.kind, path).toBe("project")

			if (inspection.kind === "project") {
				expect(inspection.project.readable && inspection.project.modules.map(module => module.name), path).toContain("Module1")
			}
		}
	})
})

describe.skipIf(present(MACRO_SHEET_FILES).length === 0)("corpus files with macro sheets", () => {
	it("list their Excel 4.0 sheets and auto-run names", async () => {
		for (const path of present(MACRO_SHEET_FILES)) {
			const { xlm } = await inspectMacros(new Uint8Array(readFileSync(join(CORPUS_DIR, path))), OPTIONS)

			expect(xlm.kind, path).toBe("found")

			if (xlm.kind === "found") {
				expect(xlm.xlm.sheets.length, path).toBeGreaterThan(0)
				expect(xlm.xlm.autoNames, path).toContain("Auto_Open")
			}
		}
	})
})
