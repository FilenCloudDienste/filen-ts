import { afterEach, describe, expect, it, vi } from "vitest"
import { compileMacroDialectProject } from "@filen/office/core/macros/lang/dialects"
import { MACRO_INSPECTION_KILL_MS, MACRO_PROJECT_LIMITS } from "@filen/office/core/macros/limits"
import type { MacroModule } from "@filen/office/core/macros/types"
import { findMacroRefusals, macroModuleInputs, parseMacroFindingsReply } from "@/features/office/macros/findings"
import { runPreviewDisposers } from "@/lib/workers/previewDisposers"

vi.mock("@/workers/macroFindings.worker.ts?worker", () => ({ default: vi.fn() }))
vi.mock("@/lib/log", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

// The refused code a project names, found in a throwaway worker before macros are enabled: the reply validated,
// the worker terminated after it and by the kill timer, and a lookup that broke reported as unknown (null), never
// as "nothing blocked".

class FakeWorker extends EventTarget {
	readonly posted: unknown[] = []
	terminated = 0

	postMessage(data: unknown): void {
		this.posted.push(data)
	}

	terminate(): void {
		this.terminated++
	}

	reply(data: unknown): void {
		this.dispatchEvent(new MessageEvent("message", { data }))
	}
}

const MODULE: MacroModule = {
	name: "Module1",
	kind: "standard",
	library: undefined,
	source: [
		'Declare PtrSafe Function GetTickCount Lib "kernel32" () As Long',
		"Sub Hello()",
		'    Shell "calc.exe"',
		'    Set o = CreateObject("WScript.Shell")',
		'    Set d = CreateObject("Scripting.Dictionary")',
		"End Sub"
	].join("\n"),
	attributes: [{ name: "VB_Name", value: '"Module1"', member: undefined }],
	hidden: true,
	readOnly: false,
	stomped: false
}

const FINDING = { kind: "os", name: "Shell", module: "Module1", line: 3, col: 5, count: 1 }

function start(signal?: AbortSignal): { worker: FakeWorker; result: Promise<unknown> } {
	const worker = new FakeWorker()
	const result = findMacroRefusals(
		{ language: "vba", modules: macroModuleInputs([MODULE]) },
		{ ...(signal === undefined ? {} : { signal }), createWorker: () => worker as unknown as Worker }
	)

	return { worker, result }
}

afterEach(() => {
	vi.useRealTimers()
})

describe("finding a project's refused code", () => {
	it("hands the worker fresh modules with the declared fields only", () => {
		const inputs = macroModuleInputs([MODULE])

		expect(inputs).toEqual([
			{
				name: "Module1",
				kind: "standard",
				source: MODULE.source,
				attributes: [{ name: "VB_Name", value: '"Module1"', member: undefined }]
			}
		])
		expect(Object.keys(inputs[0] ?? {})).toEqual(["name", "kind", "source", "attributes"])
	})

	it("finds what the sandbox refuses as the worker compiles it, with no host globals", () => {
		const program = compileMacroDialectProject(macroModuleInputs([MODULE]), { language: "vba", globals: new Set() })
		const kinds = new Map(program.findings.map(finding => [finding.name.toLowerCase(), finding.kind]))

		expect(kinds.get("shell")).toBe("os")
		expect(kinds.get("wscript.shell")).toBe("com")
		expect([...kinds.values()]).toContain("declare")
		// An allow-listed class is no finding.
		expect(kinds.has("scripting.dictionary")).toBe(false)
	})

	it("locates each finding by the index of the module handed over", () => {
		const quiet: MacroModule = { ...MODULE, library: "Standard", source: "Sub Hello()\nEnd Sub" }
		const calls = (library: string): MacroModule => ({ ...MODULE, library, source: 'Sub Hello()\n    Shell "calc.exe"\nEnd Sub' })
		const modules = [quiet, calls("Tools"), { ...quiet, library: "More" }, calls("Last")]
		const { findings } = compileMacroDialectProject(macroModuleInputs(modules), { language: "basic", globals: new Set() })

		expect(findings.map(finding => finding.locations)).toEqual([
			[
				{ module: 1, line: 2 },
				{ module: 3, line: 2 }
			]
		])
		expect(parseMacroFindingsReply(structuredClone({ ok: true, findings }))).toEqual(findings)
	})

	it("finds what LibreOffice Basic refuses, in a module that also calls host functions", () => {
		const source = 'Sub Hello()\n    MsgBox "a"\n    x = CreateUnoService("com.sun.star.x")\n    y = StarDesktop\nEnd Sub'
		const { findings } = compileMacroDialectProject(macroModuleInputs([{ ...MODULE, library: "Standard", source }]), {
			language: "basic",
			globals: new Set()
		})

		expect(findings.map(finding => [finding.kind, finding.name, finding.line])).toEqual([
			["com", "CreateUnoService", 3],
			["documents", "StarDesktop", 4]
		])
	})

	it("resolves the validated findings and terminates the worker", async () => {
		const { worker, result } = start()

		expect(worker.posted).toHaveLength(1)
		worker.reply({ ok: true, findings: [FINDING] })
		expect(await result).toEqual([FINDING])
		expect(worker.terminated).toBe(1)
	})

	it("resolves null for a failed, malformed or late lookup", async () => {
		const failed = start()

		failed.worker.reply({ ok: false, error: "boom" })
		expect(await failed.result).toBeNull()

		const extra = start()

		extra.worker.reply({ ok: true, findings: [{ ...FINDING, extra: 1 }] })
		expect(await extra.result).toBeNull()

		const unknownKind = start()

		unknownKind.worker.reply({ ok: true, findings: [{ ...FINDING, kind: "network" }] })
		expect(await unknownKind.result).toBeNull()

		vi.useFakeTimers()

		const stuck = start()

		vi.advanceTimersByTime(MACRO_INSPECTION_KILL_MS)
		expect(await stuck.result).toBeNull()
		expect(stuck.worker.terminated).toBe(1)
	})

	it("rejects on abort and at sign-out", async () => {
		const controller = new AbortController()
		const aborted = start(controller.signal)

		controller.abort()
		await expect(aborted.result).rejects.toMatchObject({ name: "AbortError" })
		expect(aborted.worker.terminated).toBe(1)

		const signedOut = start()

		runPreviewDisposers()
		await expect(signedOut.result).rejects.toMatchObject({ name: "AbortError" })
		expect(signedOut.worker.terminated).toBe(1)
	})

	it("validates a reply on its own", () => {
		expect(parseMacroFindingsReply({ ok: true, findings: [] })).toEqual([])
		expect(parseMacroFindingsReply({ ok: true, findings: [{ ...FINDING, name: "x".repeat(256) }] })).toBeNull()
		expect(parseMacroFindingsReply(null)).toBeNull()

		for (const location of [
			{ module: -1, line: 1 },
			{ module: MACRO_PROJECT_LIMITS.modules, line: 1 },
			{ module: 0, line: 1, extra: 1 }
		]) {
			expect(parseMacroFindingsReply({ ok: true, findings: [{ ...FINDING, locations: [location] }] })).toBeNull()
		}
	})
})
