// @vitest-environment jsdom
import { StrictMode, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { MacroRunResult } from "@filen/office/core/macros/lang/vm"
import type { MacroInspection } from "@filen/office/dom/macros/inspect"
import type { MacroGroupEnd, MacroHostAdapter } from "@/features/office/macros/runController"
import { RESULT_TOAST_WITH_PROBLEMS_MS } from "@/lib/toastDurations"
import { preview } from "@/locales/en/preview"

// The macro document hook with the real consent store and run controller, across a save of its file: what a failed
// re-read of the saved project keeps, when another project takes over, and where a remembered consent goes when the
// document closes before the saved project is known.

const mocks = vi.hoisted(() => ({
	inspect: vi.fn(),
	run: vi.fn(),
	toast: vi.fn(),
	toastError: vi.fn(),
	kv: new Map<string, unknown>()
}))

vi.mock("sonner", () => ({ toast: Object.assign(mocks.toast, { error: mocks.toastError }) }))
vi.mock("@/lib/log", () => ({ log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock("@/lib/storage/adapter", () => ({
	kvGet: (key: string) => Promise.resolve(mocks.kv.has(key) ? JSON.stringify(mocks.kv.get(key)) : null),
	kvSetJson: (key: string, value: unknown) => {
		mocks.kv.set(key, value)

		return Promise.resolve()
	},
	kvDelete: (key: string) => {
		mocks.kv.delete(key)

		return Promise.resolve()
	},
	kvDeletePrefix: () => {
		mocks.kv.clear()

		return Promise.resolve()
	},
	kvKeys: () => Promise.resolve([...mocks.kv.keys()])
}))
vi.mock("@/features/office/macros/inspect", () => ({ inspectMacrosInWorker: mocks.inspect }))
vi.mock("@/features/office/macros/findings", () => ({
	findMacroRefusals: () => Promise.resolve([]),
	macroModuleInputs: () => []
}))
vi.mock("@/features/office/macros/sandboxHost", () => ({
	MacroSandboxHost: class {
		run = mocks.run
		stop = vi.fn()
		remove = vi.fn()
		dispose = vi.fn()

		procedures() {
			return Promise.resolve([{ index: 0, module: "Module1", name: "Fill", notRunnable: undefined }])
		}
	}
}))

const { useMacroDocument, MACRO_REREAD_FAILED_MESSAGE } = await import("@/features/office/macros/useMacroDocument")
const { clearAllMacroConsents, macroConsentKey } = await import("@/features/office/macros/consent")

const UUID_A = "0f1e2d3c-4b5a-4968-8776-655443322110"
const UUID_B = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"
const UUID_C = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e"
const DIGEST_1 = "a".repeat(64)
const DIGEST_2 = "b".repeat(64)
const NO_XLM = { kind: "none" } as const
const UNREADABLE: MacroInspection = { kind: "unreadable", container: undefined, reason: "took too long", xlm: NO_XLM }

function project(projectDigest: string): MacroInspection {
	return {
		kind: "project",
		project: {
			readable: true,
			language: "vba",
			name: "VBAProject",
			container: "ooxml",
			modules: [{ name: "Module1", kind: "standard", source: "", attributes: [], stomped: false }],
			events: [],
			scripts: [],
			dialogs: []
		},
		projectDigest,
		signature: { state: "unsigned", signatures: [] },
		stomped: false,
		xlm: NO_XLM
	} as unknown as MacroInspection
}

const DONE: MacroRunResult = {
	outcome: "done",
	error: undefined,
	termination: undefined,
	terminationMessage: undefined,
	removeFrame: false,
	output: "",
	outputTruncated: false,
	refusals: [],
	instructions: 1,
	busyMs: 1,
	ledgerPeak: 0
}

let autosavePaused = false
let end: MacroGroupEnd = "changed"

const adapter = {
	kind: "deck",
	deck: {},
	init: () => ({}),
	pauseAutosave: () => {
		autosavePaused = true
	},
	resumeAutosave: () => {
		autosavePaused = false
	},
	setChromeInert: () => undefined,
	focusDocument: () => {
		screen.getByTestId("document").focus()
	},
	beginGroup: () => undefined,
	endGroup: () => Promise.resolve(end),
	save: () => Promise.resolve(),
	undoRun: () => Promise.resolve()
} as unknown as MacroHostAdapter

const read = vi.fn(() => Promise.resolve<{ input: Uint8Array<ArrayBuffer> } | null>({ input: new Uint8Array(4) }))

function Harness({ fileUuid }: { fileUuid: string }) {
	const macros = useMacroDocument({ projectHost: "powerpoint", fileName: "Deck.pptm", fileUuid, read, adapter })

	return (
		<div>
			{macros.banner}
			{macros.dialogs}
			{macros.layer()}
			<div
				data-testid="document"
				tabIndex={-1}
			/>
			<input aria-label="Cell entry" />
		</div>
	)
}

function button(name: string): HTMLElement {
	return screen.getByRole("button", { name })
}

async function settle(): Promise<void> {
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, 20))
	})
}

// Presses [Enable…] and confirms, with or without "remember".
async function enable(remember: boolean): Promise<void> {
	fireEvent.click(await screen.findByRole("button", { name: "Enable…" }))

	const confirm = await screen.findByRole("button", { name: "Enable" })

	if (remember) {
		fireEvent.click(screen.getByRole("switch"))
	}

	fireEvent.click(confirm)
	await screen.findByRole("button", { name: "Run macro…" })
	await settle()
}

async function opened(remember: boolean, strict = false) {
	const wrapper = strict ? { wrapper: StrictMode } : {}
	const view = render(<Harness fileUuid={UUID_A} />, wrapper)

	await enable(remember)

	return {
		save: (fileUuid: string) => {
			view.rerender(<Harness fileUuid={fileUuid} />)
		},
		close: view.unmount
	}
}

async function runMacro(): Promise<void> {
	fireEvent.click(button("Run macro…"))
	fireEvent.click(await screen.findByRole("option", { name: "Fill" }))
	fireEvent.click(button("Run"))
	await settle()
}

// Holds the next inspection back: its signal and how it ends.
function holdInspection() {
	const held: {
		signal: AbortSignal | undefined
		finish: (inspection: MacroInspection) => void
		fail: (error: Error) => void
	} = { signal: undefined, finish: () => undefined, fail: () => undefined }

	mocks.inspect.mockImplementationOnce(
		(_input: unknown, init: { readonly signal: AbortSignal }) =>
			new Promise<MacroInspection>((resolve, reject) => {
				held.signal = init.signal
				held.finish = resolve
				held.fail = reject
				init.signal.addEventListener("abort", () => {
					reject(new DOMException("aborted", "AbortError"))
				})
			})
	)

	return held
}

function rows(): string[] {
	return [...mocks.kv.keys()].sort()
}

beforeEach(() => {
	mocks.kv.clear()
	mocks.inspect.mockReset()
	mocks.inspect.mockImplementation(() => Promise.resolve(project(DIGEST_1)))
	mocks.run.mockReset()
	mocks.run.mockImplementation(() => Promise.resolve({ result: DONE, bridge: { calls: 0 }, hostMs: 0 }))
	mocks.toast.mockReset()
	mocks.toastError.mockReset()
	read.mockReset()
	read.mockImplementation(() => Promise.resolve({ input: new Uint8Array(4) }))
	autosavePaused = false
	end = "changed"
})

afterEach(cleanup)

describe("a save whose project could not be read again", () => {
	const failures: readonly (readonly [string, () => void])[] = [
		[
			"an unreadable inspection",
			() => {
				mocks.inspect.mockResolvedValueOnce(UNREADABLE)
			}
		],
		[
			"a file that cannot be read",
			() => {
				read.mockResolvedValueOnce(null)
			}
		],
		[
			"a read that throws",
			() => {
				read.mockRejectedValueOnce(new DOMException("the session was closed", "AbortError"))
			}
		],
		[
			"an inspection that throws",
			() => {
				mocks.inspect.mockRejectedValueOnce(new Error("no worker"))
			}
		]
	]

	it.each(failures)("keeps the project and the run prompt, and one Enable turns macros on again: %s", async (_name, fail) => {
		const document = await opened(true)

		await runMacro()
		expect(button("Keep changes")).toBeTruthy()
		expect(autosavePaused).toBe(true)

		fail()
		document.save(UUID_B)
		await settle()

		// Macros are off and nothing is remembered, but the project is still shown and the prompt still waits.
		expect(rows()).toEqual([])
		expect(screen.queryByRole("button", { name: "Run macro…" })).toBeNull()
		expect(button("Enable…")).toBeTruthy()
		expect(button("Keep changes")).toBeTruthy()
		expect(autosavePaused).toBe(true)

		await enable(false)
		expect(button("Keep changes")).toBeTruthy()

		fireEvent.click(button("Keep changes"))
		await settle()
		expect(screen.queryByRole("button", { name: "Keep changes" })).toBeNull()
		expect(autosavePaused).toBe(false)
	})

	it("says so when Enable cannot read it either, and reads it again at the next one", async () => {
		const document = await opened(false)

		mocks.inspect.mockResolvedValueOnce(UNREADABLE).mockResolvedValueOnce(UNREADABLE)
		document.save(UUID_B)
		await settle()

		fireEvent.click(button("Enable…"))
		await settle()
		expect(mocks.toastError).toHaveBeenCalledWith(preview[MACRO_REREAD_FAILED_MESSAGE])
		expect(screen.queryByRole("dialog")).toBeNull()

		await enable(false)
	})

	it.each([
		["ends unreadable", UNREADABLE],
		["holds another project", project(DIGEST_2)]
	])("keeps a consent given after a newer read when the save's own read %s", async (_name, late) => {
		const document = await opened(true)
		const held = holdInspection()

		document.save(UUID_B)
		await settle()
		fireEvent.click(button("Disable"))
		await settle()
		await enable(true)
		expect(rows()).toEqual([macroConsentKey(UUID_B)])

		held.finish(late)
		await settle()
		expect(button("Run macro…")).toBeTruthy()
		expect(rows()).toEqual([macroConsentKey(UUID_B)])

		// Turned off again, one Enable is enough.
		fireEvent.click(button("Disable"))
		await settle()
		await enable(false)
	})
})

describe("a save that holds another project", () => {
	it("takes it over at once when nothing runs, and asks about it anew", async () => {
		const document = await opened(true)

		mocks.inspect.mockResolvedValueOnce(project(DIGEST_2))
		document.save(UUID_B)
		await settle()
		expect(rows()).toEqual([])

		// Read once by the save: Enable does not read it again.
		const inspections = mocks.inspect.mock.calls.length

		await enable(false)
		expect(mocks.inspect.mock.calls.length).toBe(inspections)
	})

	it("waits for the run prompt's answer, and enables nothing meanwhile", async () => {
		mocks.inspect.mockResolvedValueOnce(project(DIGEST_1)).mockImplementation(() => Promise.resolve(project(DIGEST_2)))

		const document = await opened(true)

		await runMacro()
		document.save(UUID_B)
		await settle()
		expect(rows()).toEqual([])
		expect(button("Undo run")).toBeTruthy()
		expect(autosavePaused).toBe(true)

		fireEvent.click(button("Enable…"))
		await settle()
		expect(mocks.toastError).toHaveBeenCalledWith(preview.previewOfficeMacroTriggerPrompt)
		expect(screen.queryByRole("dialog")).toBeNull()
		expect(button("Undo run")).toBeTruthy()

		fireEvent.click(button("Undo run"))
		await settle()
		expect(screen.queryByRole("button", { name: "Undo run" })).toBeNull()
		expect(autosavePaused).toBe(false)

		const inspections = mocks.inspect.mock.calls.length

		await enable(true)
		expect(mocks.inspect.mock.calls.length).toBe(inspections)
		expect(mocks.kv.get(macroConsentKey(UUID_B))).toMatchObject({ projectDigest: DIGEST_2 })
	})
})

describe("a document closed before its saved project is known", () => {
	it.each([false, true])("still moves a remembered consent to the saved file (strict mode: %s)", async strict => {
		const document = await opened(true, strict)
		const held = holdInspection()

		expect(rows()).toEqual([macroConsentKey(UUID_A)])
		document.save(UUID_B)
		await settle()
		document.close()
		expect(held.signal?.aborted).toBe(false)

		held.finish(project(DIGEST_1))
		await settle()
		expect(rows()).toEqual([macroConsentKey(UUID_B)])
		expect(mocks.kv.get(macroConsentKey(UUID_B))).toMatchObject({ projectDigest: DIGEST_1 })
	})

	it.each([
		["another project", project(DIGEST_2)],
		["an unreadable one", UNREADABLE]
	])("forgets the consent when the saved file holds %s", async (_name, saved) => {
		const document = await opened(true)
		const held = holdInspection()

		document.save(UUID_B)
		await settle()
		document.close()
		held.finish(saved)
		await settle()
		expect(rows()).toEqual([])
	})

	it("forgets the consent when the closed file cannot be read", async () => {
		const document = await opened(true)

		read.mockRejectedValueOnce(new DOMException("the session was closed", "AbortError"))
		document.save(UUID_B)
		document.close()
		await settle()
		expect(rows()).toEqual([])
	})

	it("lets Clear all win over the pending move", async () => {
		const document = await opened(true)
		const held = holdInspection()

		document.save(UUID_B)
		await settle()
		document.close()
		await clearAllMacroConsents()
		held.finish(project(DIGEST_1))
		await settle()
		expect(rows()).toEqual([])
	})

	it("touches no stored consent when the session signs out", async () => {
		const document = await opened(true)
		const held = holdInspection()

		document.save(UUID_B)
		await settle()
		document.close()
		held.fail(new DOMException("released at sign-out", "AbortError"))
		await settle()
		expect(rows()).toEqual([macroConsentKey(UUID_A)])
	})

	it("stops the inspection for a consent that was not remembered", async () => {
		const document = await opened(false)
		const held = holdInspection()

		document.save(UUID_B)
		await settle()
		document.close()
		expect(held.signal?.aborted).toBe(true)
		await settle()
		expect(rows()).toEqual([])
	})

	it("follows only the newest of two saves", async () => {
		const document = await opened(true)
		const first = holdInspection()

		document.save(UUID_B)
		await settle()

		const second = holdInspection()

		document.save(UUID_C)
		await settle()
		expect(first.signal?.aborted).toBe(true)
		document.close()
		second.finish(project(DIGEST_1))
		await settle()
		expect(rows()).toEqual([macroConsentKey(UUID_C)])
	})
})

describe("a save that lands before the consent is on", () => {
	// Opens the consent dialog on UUID_A and switches "remember" on.
	async function asking() {
		const view = render(<Harness fileUuid={UUID_A} />)

		fireEvent.click(await screen.findByRole("button", { name: "Enable…" }))
		await screen.findByRole("button", { name: "Enable" })
		fireEvent.click(screen.getByRole("switch"))

		return {
			save: (fileUuid: string) => {
				view.rerender(<Harness fileUuid={fileUuid} />)
			},
			close: view.unmount
		}
	}

	it("remembers the consent for the saved file when the dialog was open", async () => {
		const document = await asking()

		document.save(UUID_B)
		await settle()

		const inspections = mocks.inspect.mock.calls.length

		fireEvent.click(button("Enable"))
		await settle()
		expect(button("Run macro…")).toBeTruthy()
		expect(rows()).toEqual([macroConsentKey(UUID_B)])
		expect(mocks.inspect.mock.calls.length).toBe(inspections + 1)

		document.close()
		await settle()
		expect(rows()).toEqual([macroConsentKey(UUID_B)])
	})

	it("remembers it when the document closes right after Enable", async () => {
		const document = await asking()

		document.save(UUID_B)
		await settle()

		const held = holdInspection()

		fireEvent.click(button("Enable"))
		document.close()
		expect(held.signal?.aborted).not.toBe(true)
		await settle()
		held.finish(project(DIGEST_1))
		await settle()
		expect(rows()).toEqual([macroConsentKey(UUID_B)])
	})

	it("turns macros off again when the saved file holds another project", async () => {
		const document = await asking()

		document.save(UUID_B)
		await settle()
		mocks.inspect.mockResolvedValueOnce(project(DIGEST_2))
		fireEvent.click(button("Enable"))
		await settle()
		expect(screen.queryByRole("button", { name: "Run macro…" })).toBeNull()
		expect(button("Enable…")).toBeTruthy()
		expect(rows()).toEqual([])
	})

	it("moves a remembered consent when the save lands during the first inspection", async () => {
		mocks.kv.set(macroConsentKey(UUID_A), { projectDigest: DIGEST_1, granted: 1 })

		const held = holdInspection()
		const view = render(<Harness fileUuid={UUID_A} />)

		await settle()
		view.rerender(<Harness fileUuid={UUID_B} />)
		held.finish(project(DIGEST_1))
		await settle()
		expect(button("Run macro…")).toBeTruthy()
		expect(rows()).toEqual([macroConsentKey(UUID_B)])
	})

	it("checks the newest file when a save lands during Enable's own read", async () => {
		const document = await opened(false)

		fireEvent.click(button("Disable"))
		await settle()
		document.save(UUID_B)
		await settle()

		const held = holdInspection()

		fireEvent.click(button("Enable…"))
		await settle()
		document.save(UUID_C)
		held.finish(project(DIGEST_1))
		await settle()
		mocks.inspect.mockResolvedValueOnce(project(DIGEST_2))
		fireEvent.click(await screen.findByRole("button", { name: "Enable" }))
		await settle()
		expect(screen.queryByRole("button", { name: "Run macro…" })).toBeNull()
		expect(button("Enable…")).toBeTruthy()
	})
})

describe("a run that changed nothing", () => {
	function shown(): { readonly text: string; readonly description: unknown; readonly duration: unknown } {
		expect(mocks.toast).toHaveBeenCalledTimes(1)

		const [title, options] = mocks.toast.mock.calls[0] as [ReactNode, { description?: ReactNode; duration?: number } | undefined]
		const view = render(<>{title}</>)

		return { text: view.container.textContent, description: options?.description, duration: options?.duration }
	}

	it("says what went wrong and where, and what was blocked", async () => {
		const result: MacroRunResult = {
			...DONE,
			outcome: "error",
			error: {
				number: 91,
				description: "Object variable not set",
				source: "VBAProject",
				module: "Module1",
				procedure: "Fill",
				line: 12
			},
			refusals: [{ kind: "os", name: "shell", count: 1 }]
		}

		end = "unchanged"
		mocks.run.mockResolvedValue({ result, bridge: { calls: 0 }, hostMs: 0 })
		await opened(false)
		await runMacro()

		const toast = shown()

		expect(toast.text).toContain("91")
		expect(toast.text).toContain("Object variable not set")
		expect(toast.text).toContain("Module1.Fill")
		expect(toast.text).toContain("12")
		expect(typeof toast.description).toBe("string")
		expect(toast.duration).toBe(RESULT_TOAST_WITH_PROBLEMS_MS)
	})

	it("names no problem for a clean run", async () => {
		end = "unchanged"
		await opened(false)
		await runMacro()
		expect(shown()).toEqual({ text: preview.previewOfficeMacroOutcomeFinished, description: undefined, duration: undefined })
	})
})

describe("what a run printed", () => {
	const PRINTED: MacroRunResult = { ...DONE, output: "A1: 42\n" }

	beforeEach(() => {
		mocks.run.mockResolvedValue({ result: PRINTED, bridge: { calls: 0 }, hostMs: 0 })
	})

	const panel = () => screen.queryByRole("region", { name: preview.previewOfficeMacroOutputLabel })

	it("is offered after a run that changed nothing until it is closed, with nothing held up", async () => {
		end = "unchanged"
		await opened(false)
		await runMacro()

		expect(mocks.toast).toHaveBeenCalledTimes(1)
		expect(autosavePaused).toBe(false)
		expect(panel()).toBeTruthy()
		expect(screen.queryByText("A1: 42")).toBeNull()
		fireEvent.click(button(preview.previewOfficeMacroShowOutput))
		expect(screen.getByText("A1: 42")).toBeTruthy()

		// The next run starts, and leaves its own.
		await runMacro()
		expect(mocks.run).toHaveBeenCalledTimes(2)
		expect(screen.queryByText("A1: 42")).toBeNull()
		fireEvent.click(button("Close"))
		expect(panel()).toBeNull()
	})

	it("leaves focus where it is when a press closes it, and gives the document the focus it held", async () => {
		end = "unchanged"
		await opened(false)
		await runMacro()

		const entry = screen.getByRole("textbox", { name: "Cell entry" })

		// The user types on while the panel stays up.
		entry.focus()
		fireEvent.click(button(preview.previewOfficeMacroShowOutput))
		fireEvent.click(button("Close"))
		expect(panel()).toBeNull()
		expect(document.activeElement).toBe(entry)

		await runMacro()
		button("Close").focus()
		fireEvent.click(button("Close"))
		expect(panel()).toBeNull()
		expect(document.activeElement).toBe(screen.getByTestId("document"))

		// A press on the panel's text left focus on the page itself.
		await runMacro()
		act(() => {
			;(document.activeElement as HTMLElement).blur()
		})
		fireEvent.click(button("Close"))
		expect(document.activeElement).toBe(screen.getByTestId("document"))
	})

	it("goes when macros are disabled", async () => {
		end = "unchanged"
		await opened(false)
		await runMacro()
		expect(panel()).toBeTruthy()
		fireEvent.click(button(preview.previewOfficeMacroDisable))
		await settle()
		expect(panel()).toBeNull()
	})

	it("is offered in the prompt of a run that changed the document", async () => {
		await opened(false)
		await runMacro()

		const prompt = screen.getByRole("region", { name: preview.previewOfficeMacroFinishedLabel })

		expect(panel()).toBeNull()
		fireEvent.click(button(preview.previewOfficeMacroShowOutput))
		expect(prompt.contains(screen.getByText("A1: 42"))).toBe(true)
	})

	it("leaves no panel when nothing was printed", async () => {
		mocks.run.mockResolvedValue({ result: DONE, bridge: { calls: 0 }, hostMs: 0 })
		end = "unchanged"
		await opened(false)
		await runMacro()
		expect(mocks.toast).toHaveBeenCalledTimes(1)
		expect(panel()).toBeNull()
	})
})
