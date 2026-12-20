// @vitest-environment jsdom

import "@/tests/support/officeKeys"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { writeXlsx } from "hucre/xlsx"
import { inThreadSheetHost } from "@filen/office/dom/sheet"
import { macroXlsm } from "@filen/office/testing/macroXlsm"
import type { MacroInspection } from "@filen/office/dom/macros/inspect"
import type { MacroSandboxRunRequest, MacroSandboxRunResult } from "@/features/office/macros/sandboxHost"
import type { SpreadsheetSnapshot } from "@/features/spreadsheet/save/sheetSave.logic"
import { file, sheetBytes, stubSheetCanvas } from "@/tests/support/sheetViewerHarness"
import { preview } from "@/locales/en/preview"
import { toast } from "sonner"

// A workbook's macros in the viewer, with the inspection and the sandbox standing in: the banner says the workbook has
// macros and runs nothing on open; enabling runs nothing; a run from the Run list writes through the grid with the
// chrome inert, holds autosave until the prompt is answered, and [Undo run] takes the whole run back as one step.

const { hosts, sandbox } = vi.hoisted(() => ({
	hosts: { current: null as ReturnType<typeof import("@filen/office/dom/sheet").inThreadSheetHost> | null },
	sandbox: {
		runs: 0,
		// Whether the view's chrome was inert while the run was served.
		inertDuringRun: false,
		// Holds a run before its first call while set.
		gate: null as Promise<void> | null,
		// Holds a save once the session wrote it, while set; `written` counts saves that reached it.
		saveHold: null as Promise<void> | null,
		written: 0
	}
}))

vi.mock("@/providers/themeProvider", async importOriginal =>
	(await import("@/tests/support/sheetViewerHarness")).themeProviderMock(await importOriginal<object>())
)

vi.mock("@/features/preview/hooks/usePreviewBytes", async () => (await import("@/tests/support/sheetViewerHarness")).previewBytesMock())

vi.mock("@/features/spreadsheet/lib/sheetHosts", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/spreadsheet/lib/sheetHosts")>()),
	openSheet: (...args: Parameters<ReturnType<typeof inThreadSheetHost>["open"]>) => {
		if (hosts.current === null) throw new Error("no sheet host")

		return hosts.current.open(...args).then(result => {
			if (result.kind === "opened") {
				const session = result.session
				const save = session.save.bind(session)

				session.save = async (...saveArgs: Parameters<typeof save>) => {
					const saved = await save(...saveArgs)

					sandbox.written++
					await sandbox.saveHold

					return saved
				}
			}

			return result
		})
	}
}))

const INSPECTION: MacroInspection = {
	kind: "project",
	project: {
		container: "ooxml",
		language: "vba",
		xlm: undefined,
		scripts: [],
		dialogs: [],
		readable: true,
		name: "VBAProject",
		codepage: 1252,
		lockedForViewing: false,
		modules: [
			{
				name: "Module1",
				kind: "standard",
				library: undefined,
				source: "Sub Fill()\r\nEnd Sub",
				attributes: [],
				hidden: false,
				readOnly: false,
				stomped: false
			}
		],
		refusedLibraries: [],
		projectReferences: [],
		events: []
	},
	projectDigest: "a".repeat(64),
	signature: { state: "unsigned", signatures: [] },
	stomped: false,
	xlm: { kind: "none" }
}

const inspected = vi.fn((): Promise<MacroInspection> => Promise.resolve(INSPECTION))

vi.mock("@/features/office/macros/inspect", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/office/macros/inspect")>()),
	inspectMacrosInWorker: () => inspected()
}))

vi.mock("@/features/office/macros/findings", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/office/macros/findings")>()),
	findMacroRefusals: () => Promise.resolve([])
}))

// The sandbox: lists Module1.Fill and, run, writes 7 into A2 of the active sheet through the page's bridge.
vi.mock("@/features/office/macros/sandboxHost", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/office/macros/sandboxHost")>()),
	MacroSandboxHost: class {
		procedures() {
			return Promise.resolve([{ index: 0, module: "Module1", name: "Fill", notRunnable: undefined }])
		}

		async run(request: MacroSandboxRunRequest): Promise<MacroSandboxRunResult> {
			sandbox.runs++
			sandbox.inertDuringRun = document.querySelector('[data-sheet-pane="toolbar"]')?.hasAttribute("inert") === true
			await sandbox.gate

			const reply = await request.serve(
				{
					op: "sheet.write",
					sheet: request.init.sheet?.active ?? 0,
					cells: {
						rows: Uint32Array.of(1),
						cols: Uint16Array.of(0),
						kinds: Uint8Array.of(1),
						numbers: Float64Array.of(7),
						strings: []
					}
				},
				new AbortController().signal
			)

			if (reply.outcome !== "ok") throw new Error(`the write was not served: ${JSON.stringify(reply)}`)

			return {
				result: {
					outcome: "done",
					error: undefined,
					termination: undefined,
					terminationMessage: undefined,
					removeFrame: false,
					output: "",
					outputTruncated: false,
					refusals: [],
					instructions: 10,
					busyMs: 1,
					ledgerPeak: 0
				},
				bridge: { calls: 1, cellsWritten: 1, cellsRead: 0, dialogs: 0 },
				hostMs: 1,
				removed: undefined
			}
		}

		stop() {
			return undefined
		}

		remove() {
			return undefined
		}

		dispose() {
			return undefined
		}
	}
}))

const { SheetViewer } = await import("@/features/spreadsheet/sheetViewer")

beforeEach(() => {
	hosts.current = inThreadSheetHost()
	stubSheetCanvas()
	sandbox.runs = 0
	sandbox.inertDuringRun = false
	sandbox.gate = null
	sandbox.saveHold = null
	sandbox.written = 0
	inspected.mockClear()
})

afterEach(() => {
	hosts.current?.dispose()
	hosts.current = null
	vi.restoreAllMocks()
})

const MODULE = 'Attribute VB_Name = "Module1"\r\nSub Fill()\r\nEnd Sub\r\n'

// Enables the open workbook's macros through the banner and its consent dialog.
async function enableMacros(): Promise<HTMLElement> {
	const banner = await screen.findByRole("region", { name: "Macros" }, { timeout: 20_000 })

	fireEvent.click(within(banner).getByRole("button", { name: "Enable…" }))

	const consent = await screen.findByRole("dialog")

	await within(consent).findByText(/doesn.t try anything the sandbox blocks/)
	fireEvent.click(within(consent).getByRole("button", { name: "Enable" }))
	await within(banner).findByRole("button", { name: "Run macro…" })

	return banner
}

// A click in place on an object over the grid.
function click(element: Element): void {
	for (const type of ["pointerdown", "pointerup"]) {
		act(() => {
			element.dispatchEvent(
				new PointerEvent(type, { bubbles: true, pointerId: 1, pointerType: "mouse", button: 0, clientX: 50, clientY: 40 })
			)
		})
	}
}

type SaveSource = (options?: { readonly auto: boolean }) => Promise<SpreadsheetSnapshot>

// A2 of the first sheet of `saved`, as a fresh session reads it.
async function a2(saved: Uint8Array): Promise<string> {
	const host = inThreadSheetHost()
	const opened = await host.open(saved.slice(), { kind: "xlsx" }, () => undefined)

	if (opened.kind !== "opened") throw new Error(opened.kind)

	const { tiles } = await opened.session.tiles(opened.info.activeSheet, Uint32Array.of(0, 0))
	const tile = tiles[0]
	const position = tile?.positions.indexOf(32) ?? -1
	const text = position < 0 || tile === undefined ? "" : (tile.strings[tile.texts[position] ?? -1] ?? "")

	host.dispose()

	return text
}

describe("a workbook's macros in the viewer", () => {
	it("shows no banner and inspects nothing for a workbook without macros", async () => {
		sheetBytes.current = await writeXlsx({ sheets: [{ name: "Plain", rows: [["x"]] }] })

		render(
			<SheetViewer
				item={file("plain.xlsx")}
				documentKey="plain"
				alt="plain.xlsx"
				editable
			/>
		)

		await screen.findByRole("textbox", { name: preview.previewSpreadsheetCellContents }, { timeout: 20_000 })
		expect(screen.queryByRole("region", { name: "Macros" })).toBeNull()
		expect(inspected).not.toHaveBeenCalled()
	}, 30_000)

	it("shows a read-only workbook's macros and never offers to run them", async () => {
		sheetBytes.current = await macroXlsm({
			modules: [{ name: "Module1", kind: "standard", source: 'Attribute VB_Name = "Module1"\r\nSub Fill()\r\nEnd Sub\r\n' }],
			cells: { A1: "Macro workbook" }
		})

		// A file shared read-only: the user may not edit it, so no macro may either.
		render(
			<SheetViewer
				item={file("shared.xlsm")}
				documentKey="shared"
				alt="shared.xlsm"
				editable={false}
				requestSave={() => Promise.resolve(true)}
			/>
		)

		const banner = await screen.findByRole("region", { name: "Macros" }, { timeout: 20_000 })

		await within(banner).findByText(/VBA, unsigned/)
		expect(within(banner).queryByRole("button", { name: "Enable…" })).toBeNull()
		expect(within(banner).queryByRole("button", { name: "Run macro…" })).toBeNull()
		expect(sandbox.runs).toBe(0)
	}, 30_000)

	it("runs a macro only when chosen, as one undo step, with the chrome inert and autosave held until the prompt is answered", async () => {
		sheetBytes.current = await macroXlsm({
			modules: [{ name: "Module1", kind: "standard", source: 'Attribute VB_Name = "Module1"\r\nSub Fill()\r\nEnd Sub\r\n' }],
			cells: { A1: "Macro workbook" }
		})

		const saveRef = { current: null as SaveSource | null }

		render(
			<SheetViewer
				item={file("macros.xlsm")}
				documentKey="macros"
				alt="macros.xlsm"
				editable
				saveRef={saveRef}
				requestSave={() => Promise.resolve(true)}
			/>
		)

		const banner = await screen.findByRole("region", { name: "Macros" }, { timeout: 20_000 })

		expect(banner.textContent).toContain("VBA, unsigned")
		expect(banner.textContent).toContain("Disabled")
		expect(sandbox.runs).toBe(0)

		// Enabling runs nothing.
		fireEvent.click(within(banner).getByRole("button", { name: "Enable…" }))

		const consent = await screen.findByRole("dialog")

		await within(consent).findByText(/doesn.t try anything the sandbox blocks/)
		fireEvent.click(within(consent).getByRole("button", { name: "Enable" }))
		await within(banner).findByRole("button", { name: "Run macro…" })
		expect(sandbox.runs).toBe(0)

		// The Run list runs it.
		fireEvent.click(within(banner).getByRole("button", { name: "Run macro…" }))

		const list = await screen.findByRole("dialog")

		fireEvent.click(await within(list).findByRole("option", { name: /Fill/ }))
		fireEvent.click(within(list).getByRole("button", { name: "Run" }))

		const prompt = await screen.findByRole("region", { name: "Macro finished" }, { timeout: 10_000 })

		expect(sandbox.runs).toBe(1)
		expect(sandbox.inertDuringRun).toBe(true)
		expect(document.querySelector('[data-sheet-pane="toolbar"]')?.hasAttribute("inert")).toBe(false)

		// Until the prompt is answered, nothing saves on its own; a save the user asks for has the run's change.
		await waitFor(() => {
			expect(saveRef.current).not.toBeNull()
		})
		await expect(act(() => saveRef.current?.({ auto: true }) ?? Promise.resolve(null))).rejects.toMatchObject({
			name: "SaveRefusedError",
			silent: true
		})

		const kept = await act(() => saveRef.current?.() ?? Promise.reject(new Error("no save")))

		expect(await a2(kept.bytes)).toBe("7")

		// [Undo run]: the whole run back in one step; autosave may save again.
		fireEvent.click(within(prompt).getByRole("button", { name: "Undo run" }))
		await waitFor(() => {
			expect(screen.queryByRole("region", { name: "Macro finished" })).toBeNull()
		})

		const undone = await act(() => saveRef.current?.({ auto: true }) ?? Promise.reject(new Error("no save")))

		expect(await a2(undone.bytes)).toBe("")
	}, 60_000)

	it("says the workbook has macros while its project is read, and when the inspection finds none", async () => {
		sheetBytes.current = await macroXlsm({ modules: [{ name: "Module1", kind: "standard", source: MODULE }], cells: { A1: "x" } })

		let answer = (_inspection: MacroInspection): void => undefined

		inspected.mockImplementationOnce(
			() =>
				new Promise<MacroInspection>(resolve => {
					answer = resolve
				})
		)

		render(
			<SheetViewer
				item={file("macros.xlsm")}
				documentKey="macros"
				alt="macros.xlsm"
				editable
			/>
		)

		const note = await screen.findByRole("note", { name: preview.previewOfficeMacroBannerLabel }, { timeout: 20_000 })

		expect(note.textContent).toBe(preview.previewOfficeMacroNote)
		expect(screen.queryByRole("region", { name: "Macros" })).toBeNull()

		act(() => {
			answer({ kind: "none", xlm: { kind: "none" } })
		})
		await waitFor(() => {
			expect(inspected).toHaveBeenCalledTimes(1)
		})
		expect(screen.getByRole("note", { name: preview.previewOfficeMacroBannerLabel }).textContent).toBe(preview.previewOfficeMacroNote)
		expect(screen.queryByRole("button", { name: "Enable…" })).toBeNull()
	}, 60_000)

	it("refuses a save the user asks for while a run is under way, also one a run started during", async () => {
		sheetBytes.current = await macroXlsm({ modules: [{ name: "Module1", kind: "standard", source: MODULE }], cells: { A1: "x" } })

		const saveRef = { current: null as SaveSource | null }

		render(
			<SheetViewer
				item={file("macros.xlsm")}
				documentKey="macros"
				alt="macros.xlsm"
				editable
				saveRef={saveRef}
				requestSave={() => Promise.resolve(true)}
			/>
		)

		const banner = await enableMacros()
		let releaseRun = (): void => undefined
		let releaseSave = (): void => undefined

		sandbox.gate = new Promise(resolve => {
			releaseRun = resolve
		})
		sandbox.saveHold = new Promise(resolve => {
			releaseSave = resolve
		})

		// A save the user asked for is being written when the run starts.
		const pending = saveRef.current?.() ?? Promise.reject(new Error("no save"))
		const settled = pending.then(
			() => null,
			(e: unknown) => e
		)

		await waitFor(() => {
			expect(sandbox.written).toBe(1)
		})

		fireEvent.click(within(banner).getByRole("button", { name: "Run macro…" }))

		const list = await screen.findByRole("dialog")

		fireEvent.click(await within(list).findByRole("option", { name: /Fill/ }))
		fireEvent.click(within(list).getByRole("button", { name: "Run" }))
		await waitFor(() => {
			expect(sandbox.runs).toBe(1)
		})

		// Asked for during the run: refused, and said so.
		await expect(saveRef.current?.() ?? Promise.resolve(null)).rejects.toMatchObject({ name: "SaveRefusedError", silent: false })

		// The one written meanwhile is refused once the session's save returns.
		releaseSave()
		expect(await settled).toMatchObject({ name: "SaveRefusedError", silent: false })

		releaseRun()
		await screen.findByRole("region", { name: "Macro finished" }, { timeout: 10_000 })
	}, 60_000)

	it("runs a shape's macro on a click once enabled, after one confirm, and refuses a shape that shows nothing", async () => {
		sheetBytes.current = await macroXlsm({
			modules: [{ name: "Module1", kind: "standard", source: MODULE }],
			cells: { A1: "x" },
			shapes: [
				{ name: "Fill button", macro: "[0]!Fill", from: [1, 1], to: [3, 3], fill: "4472C4", text: "Fill" },
				{ name: "Ghost", macro: "[0]!Fill", from: [5, 1], to: [7, 3], fill: null }
			]
		})
		// jsdom lays nothing out: every box is drawn inside the cells' area.
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
			DOMRect.fromRect({ x: 20, y: 20, width: 200, height: 100 })
		)

		const refused = vi.spyOn(toast, "error")

		render(
			<SheetViewer
				item={file("macros.xlsm")}
				documentKey="macros"
				alt="macros.xlsm"
				editable
				requestSave={() => Promise.resolve(true)}
			/>
		)

		await enableMacros()

		const shape = async (name: string): Promise<Element> =>
			await waitFor(() => {
				const found = document.querySelector(`.fo-sheet-object[aria-label="${name}"]`)

				if (found === null) throw new Error(`no ${name}`)

				return found
			})

		// Drawn with no fill, line or text: refused, nothing asked.
		click(await shape("Ghost"))
		await waitFor(() => {
			expect(refused).toHaveBeenCalledWith("This button is hidden, so its macro will not run")
		})
		expect(screen.queryByRole("alertdialog")).toBeNull()

		// Shown: the first click asks, then runs.
		click(await shape("Fill button"))

		const confirm = await screen.findByRole("alertdialog")

		expect(confirm.textContent).toContain("Module1.Fill")
		expect(sandbox.runs).toBe(0)
		fireEvent.click(within(confirm).getByRole("button", { name: "Run" }))
		await screen.findByRole("region", { name: "Macro finished" }, { timeout: 10_000 })
		expect(sandbox.runs).toBe(1)
	}, 60_000)
})
