// @vitest-environment jsdom
import { isValidElement, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import type { MacroFinding } from "@filen/office/core/macros/lang/bytecode"
import type { MacroRunResult } from "@filen/office/core/macros/lang/vm"
import type { MacroEventBinding } from "@filen/office/core/macros/types"
import type { MacroInspection } from "@filen/office/dom/macros/inspect"
import type { MacroBannerProps } from "@/features/office/macros/macroBanner"
import { MacroCodeViewer, type MacroCodeViewerProps } from "@/features/office/macros/macroCodeViewer"
import {
	MACRO_REREAD_FAILED_MESSAGE,
	listedTriggers,
	useMacroDocument,
	type MacroDocument,
	type MacroDocumentOptions,
	type MacroDocumentRead
} from "@/features/office/macros/useMacroDocument"
import type { MacroRunNotice } from "@/features/office/macros/runController"
import { RunMacroDialog, type RunMacroDialogProps } from "@/features/office/macros/runMacroDialog"
import { preview } from "@/locales/en/preview"

// The macro document hook as a host uses it: whether the document's macros are shown by the banner (else the host's own
// note says so), and the project read again before the next Enable once a save moved the file, a failed read left to
// be retried.

const mocks = vi.hoisted(() => ({
	inspect: vi.fn(),
	findRefusals: vi.fn(),
	toast: vi.fn(),
	toastError: vi.fn(),
	controllerOptions: vi.fn(),
	saved: vi.fn(),
	opened: vi.fn()
}))

const DIGEST = "a".repeat(64)

vi.mock("sonner", () => ({ toast: Object.assign(mocks.toast, { error: mocks.toastError }) }))
vi.mock("@/lib/log", () => ({ log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock("@/features/office/macros/inspect", () => ({ inspectMacrosInWorker: mocks.inspect }))
vi.mock("@/features/office/macros/findings", () => ({
	findMacroRefusals: mocks.findRefusals,
	macroModuleInputs: () => []
}))
const IDLE_RUN = Object.freeze({ phase: "idle" })

vi.mock("@/features/office/macros/sandboxHost", () => ({
	MacroSandboxHost: class {
		readonly dispose = vi.fn()
	}
}))
vi.mock("@/features/office/macros/runController", async () => ({
	...(await vi.importActual<typeof import("@/features/office/macros/runController")>("@/features/office/macros/runController")),
	MacroRunController: class {
		constructor(options: unknown) {
			mocks.controllerOptions(options)
		}
		readonly subscribe = () => () => undefined
		readonly getSnapshot = () => IDLE_RUN
		blockedReason(): undefined {
			return undefined
		}
		readonly setEnabled = vi.fn()
		readonly dispose = vi.fn()
	}
}))
vi.mock("@/features/office/macros/consent", () => ({
	openMacroConsent: (_fileUuid: string | null, projectDigest: string | null) => ({
		opened: mocks.opened(projectDigest) as unknown,
		enabled: false,
		remembered: false,
		canRemember: false,
		projectDigest,
		subscribe: () => () => undefined,
		load: () => Promise.resolve(),
		dispose: () => undefined,
		saved: mocks.saved,
		enable: () => Promise.resolve(true),
		disable: () => Promise.resolve()
	})
}))

const NO_XLM = { kind: "none" } as const
const NONE: MacroInspection = { kind: "none", xlm: NO_XLM }
const UNREADABLE: MacroInspection = { kind: "unreadable", container: undefined, reason: "encrypted", xlm: NO_XLM }
const PROJECT = {
	kind: "project",
	project: { readable: false, language: "vba", name: "VBAProject" },
	projectDigest: DIGEST,
	signature: { state: "none" },
	stomped: false,
	xlm: NO_XLM
} as unknown as MacroInspection

const BYTES: MacroDocumentRead = { input: new Uint8Array(4) }

function options(read: () => Promise<MacroDocumentRead | null>, fileUuid: string | null): MacroDocumentOptions {
	return { projectHost: "powerpoint", fileName: "Deck.pptm", fileUuid, read, adapter: undefined }
}

function bannerProps(banner: ReactNode): MacroBannerProps {
	if (!isValidElement<MacroBannerProps>(banner)) throw new Error("no banner")

	return banner.props
}

async function inspected(result: { readonly current: MacroDocument }): Promise<void> {
	await waitFor(() => {
		expect(result.current.banner).not.toBeNull()
	})
}

beforeEach(() => {
	mocks.inspect.mockReset()
	mocks.findRefusals.mockReset()
	mocks.findRefusals.mockResolvedValue([])
	mocks.saved.mockReset()
	mocks.saved.mockResolvedValue(undefined)
	mocks.opened.mockReset()
})

afterEach(cleanup)

describe("whether the banner shows the document's macros", () => {
	it("is not present when the inspection found no project (an encrypted file), so the host shows its note", async () => {
		mocks.inspect.mockResolvedValue(NONE)

		const { result } = renderHook(() => useMacroDocument(options(() => Promise.resolve(BYTES), null)))

		await inspected(result)
		expect(result.current.present).toBe(false)
	})

	it("is present for a project the banner names, readable or not", async () => {
		mocks.inspect.mockResolvedValue(UNREADABLE)

		const { result } = renderHook(() => useMacroDocument(options(() => Promise.resolve(BYTES), null)))

		await inspected(result)
		expect(result.current.present).toBe(true)
	})
})

describe("Enable after a save moved the file", () => {
	it("reads the project again, and again at the next Enable when that read failed", async () => {
		mocks.inspect.mockResolvedValue(PROJECT)

		const read = vi.fn((): Promise<MacroDocumentRead | null> => Promise.resolve(BYTES))
		const { result, rerender } = renderHook(({ uuid }: { readonly uuid: string }) => useMacroDocument(options(read, uuid)), {
			initialProps: { uuid: "first" }
		})

		await inspected(result)
		rerender({ uuid: "second" })

		// The re-read fails: an error, no consent asked, and the file still to be read again.
		read.mockResolvedValueOnce(null)
		await act(async () => {
			bannerProps(result.current.banner).onEnable()
			await Promise.resolve()
		})
		await waitFor(() => {
			expect(mocks.toastError).toHaveBeenCalledWith(preview[MACRO_REREAD_FAILED_MESSAGE])
		})
		expect(mocks.findRefusals).not.toHaveBeenCalled()
		expect(mocks.saved).not.toHaveBeenCalled()

		// The next Enable reads it again, binds the consent to the saved file, then asks.
		const reads = read.mock.calls.length

		await act(async () => {
			bannerProps(result.current.banner).onEnable()
			await Promise.resolve()
		})
		await waitFor(() => {
			expect(mocks.findRefusals).toHaveBeenCalledTimes(1)
		})
		expect(read.mock.calls.length).toBe(reads + 1)
		expect(mocks.saved).toHaveBeenCalledWith("second", DIGEST)
	})
})

describe("Enable while the saved file is read again", () => {
	it("is pending, so one click reads the file once and asks once", async () => {
		mocks.inspect.mockResolvedValue(PROJECT)

		const read = vi.fn((): Promise<MacroDocumentRead | null> => Promise.resolve(BYTES))
		const { result, rerender } = renderHook(({ uuid }: { readonly uuid: string }) => useMacroDocument(options(read, uuid)), {
			initialProps: { uuid: "first" }
		})

		await inspected(result)
		rerender({ uuid: "second" })

		const slow = Promise.withResolvers<MacroInspection>()

		mocks.inspect.mockImplementationOnce(() => slow.promise)
		read.mockClear()
		expect(bannerProps(result.current.banner).enablePending).toBe(false)
		await act(async () => {
			bannerProps(result.current.banner).onEnable()
			await Promise.resolve()
		})
		expect(bannerProps(result.current.banner).enablePending).toBe(true)

		await act(async () => {
			slow.resolve(PROJECT)
			await Promise.resolve()
		})
		await waitFor(() => {
			expect(mocks.findRefusals).toHaveBeenCalledTimes(1)
		})
		expect(bannerProps(result.current.banner).enablePending).toBe(false)
		expect(read).toHaveBeenCalledTimes(1)
	})
})

describe("Enable after a save, when the editor closes meanwhile", () => {
	it("stops the inspection and opens nothing for the closed editor", async () => {
		mocks.inspect.mockResolvedValue(PROJECT)

		const read = vi.fn((): Promise<MacroDocumentRead | null> => Promise.resolve(BYTES))
		const { result, rerender, unmount } = renderHook(({ uuid }: { readonly uuid: string }) => useMacroDocument(options(read, uuid)), {
			initialProps: { uuid: "first" }
		})

		await inspected(result)
		rerender({ uuid: "second" })
		expect(mocks.opened).toHaveBeenCalledTimes(1)

		// The saved file carries another project, and its inspection is still running when the editor closes.
		let finish = (_inspection: MacroInspection): void => undefined
		let signal: AbortSignal | undefined

		mocks.inspect.mockImplementationOnce(
			(_input: unknown, init: { readonly signal: AbortSignal }) =>
				new Promise<MacroInspection>(resolve => {
					signal = init.signal
					finish = resolve
				})
		)
		await act(async () => {
			bannerProps(result.current.banner).onEnable()
			await Promise.resolve()
		})
		await waitFor(() => {
			expect(signal).toBeDefined()
		})
		unmount()
		expect(signal?.aborted).toBe(true)

		await act(async () => {
			finish({ ...PROJECT, projectDigest: "b".repeat(64) } as MacroInspection)
			await Promise.resolve()
		})
		expect(mocks.opened).toHaveBeenCalledTimes(1)
		expect(mocks.findRefusals).not.toHaveBeenCalled()
	})
})

describe("the refused code shown once another project took over the document", () => {
	const OTHER = { ...PROJECT, projectDigest: "b".repeat(64) } as MacroInspection
	const OLD = [{ module: "Module1", line: 1 }] as unknown as readonly MacroFinding[]
	const NEW = [{ module: "Module1", line: 2 }] as unknown as readonly MacroFinding[]

	function viewCodeFindings(dialogs: ReactNode): readonly MacroFinding[] | undefined {
		if (!isValidElement<{ children: ReactNode }>(dialogs)) throw new Error("no dialogs")

		const viewer = ([] as ReactNode[])
			.concat(dialogs.props.children)
			.find(child => isValidElement(child) && child.type === MacroCodeViewer)

		if (!isValidElement<MacroCodeViewerProps>(viewer)) throw new Error("no View code")

		return viewer.props.findings
	}

	async function enable(result: { readonly current: MacroDocument }): Promise<void> {
		await act(async () => {
			bannerProps(result.current.banner).onEnable()
			await Promise.resolve()
		})
	}

	it("is the new project's own, never the old one's, nor a late result for it", async () => {
		mocks.inspect.mockResolvedValue(PROJECT)
		mocks.findRefusals.mockResolvedValueOnce(OLD)

		const { result, rerender } = renderHook(
			({ uuid }: { readonly uuid: string }) => useMacroDocument(options(() => Promise.resolve(BYTES), uuid)),
			{ initialProps: { uuid: "first" } }
		)

		await inspected(result)
		await enable(result)
		await waitFor(() => {
			expect(viewCodeFindings(result.current.dialogs)).toBe(OLD)
		})

		const late = Promise.withResolvers<readonly MacroFinding[]>()

		mocks.findRefusals.mockReturnValueOnce(late.promise)
		await enable(result)
		mocks.inspect.mockResolvedValue(OTHER)
		rerender({ uuid: "second" })
		await enable(result)
		await waitFor(() => {
			expect(mocks.opened).toHaveBeenLastCalledWith("b".repeat(64))
		})
		expect(viewCodeFindings(result.current.dialogs)).toBeUndefined()

		mocks.findRefusals.mockResolvedValueOnce(NEW)
		await enable(result)
		await waitFor(() => {
			expect(viewCodeFindings(result.current.dialogs)).toBe(NEW)
		})
		await act(async () => {
			late.resolve(OLD)
			await late.promise
		})
		expect(viewCodeFindings(result.current.dialogs)).toBe(NEW)
	})

	it("is hidden while only the old project's was found", async () => {
		mocks.inspect.mockResolvedValue(PROJECT)
		mocks.findRefusals.mockResolvedValueOnce(OLD)

		const { result, rerender } = renderHook(
			({ uuid }: { readonly uuid: string }) => useMacroDocument(options(() => Promise.resolve(BYTES), uuid)),
			{ initialProps: { uuid: "first" } }
		)

		await inspected(result)
		await enable(result)
		await waitFor(() => {
			expect(viewCodeFindings(result.current.dialogs)).toBe(OLD)
		})
		mocks.inspect.mockResolvedValue(OTHER)
		rerender({ uuid: "second" })
		await enable(result)
		await waitFor(() => {
			expect(mocks.opened).toHaveBeenLastCalledWith("b".repeat(64))
		})
		expect(viewCodeFindings(result.current.dialogs)).toBeUndefined()
	})
})

describe("the Run list of a readable project", () => {
	it("gets the project's document event bindings, so a bound Basic handler lists as an event procedure", async () => {
		const events: readonly MacroEventBinding[] = [
			{ event: "OnLoad", library: "Standard", module: "Module1", procedure: "OnDocLoad", location: "document", trigger: false }
		]

		mocks.inspect.mockResolvedValue({
			kind: "project",
			project: { readable: true, language: "basic", name: "Standard", modules: [], scripts: [], events },
			projectDigest: DIGEST,
			signature: { state: "none" },
			stomped: false,
			xlm: NO_XLM
		})

		const document: MacroDocumentOptions = {
			projectHost: "basic",
			fileName: "Text.odt",
			fileUuid: null,
			read: () => Promise.resolve(BYTES),
			adapter: {} as unknown as MacroDocumentOptions["adapter"]
		}
		const { result } = renderHook(() => useMacroDocument(document))

		await inspected(result)

		const dialogs = result.current.dialogs

		if (!isValidElement<{ children: ReactNode }>(dialogs)) throw new Error("no dialogs")

		const list = ([] as ReactNode[])
			.concat(dialogs.props.children)
			.find(child => isValidElement(child) && child.type === RunMacroDialog)

		if (!isValidElement<RunMacroDialogProps>(list)) throw new Error("no Run list")

		expect(list.props.events).toBe(events)
	})
})

describe("the notice of a run that left nothing to keep", () => {
	async function notify(): Promise<(notice: MacroRunNotice) => void> {
		mocks.inspect.mockResolvedValue({
			...PROJECT,
			project: { readable: true, language: "vba", name: "VBAProject", modules: [], scripts: [], events: [] }
		})
		mocks.controllerOptions.mockReset()

		const { result } = renderHook(() =>
			useMacroDocument({
				...options(() => Promise.resolve(BYTES), null),
				adapter: {} as unknown as MacroDocumentOptions["adapter"]
			})
		)

		await inspected(result)

		const created = mocks.controllerOptions.mock.lastCall?.[0] as { readonly onNotice: (notice: MacroRunNotice) => void } | undefined

		if (created === undefined) throw new Error("no controller")

		mocks.toast.mockReset()
		mocks.toastError.mockReset()

		return created.onNotice
	}

	const finished = (outcome: MacroRunResult["outcome"], refused: boolean): MacroRunNotice => ({
		kind: "finished",
		result: { outcome, refusals: [] } as unknown as MacroRunResult,
		tooLarge: false,
		refused
	})

	it.each(["done", "error", "terminated"] as const)(
		"is an error when the document refused the changes, though the run ended %s",
		async outcome => {
			const onNotice = await notify()

			onNotice(finished(outcome, true))
			expect(mocks.toastError.mock.calls).toEqual([[preview.previewOfficeMacroOutcomeRefused]])
			expect(mocks.toast).not.toHaveBeenCalled()
		}
	)

	it("is the run's outcome when it changed nothing", async () => {
		const onNotice = await notify()

		onNotice(finished("done", false))
		expect(mocks.toast).toHaveBeenCalledTimes(1)
		expect(mocks.toastError).not.toHaveBeenCalled()
	})
})

describe("which trigger references a project lets resolve", () => {
	const binding = (procedure: string, trigger: boolean) =>
		({
			event: trigger ? "dom:click" : "dom:mouseover",
			library: "Standard",
			module: "Module1",
			procedure,
			location: "document",
			trigger
		}) as const

	it("lets a LibreOffice Basic project resolve only the Lib.Module.Proc its inspection listed as a trigger", () => {
		const listed = listedTriggers("basic", [binding("Main", true), binding("Hover", false)])

		expect(listed({ library: "Standard", module: "Module1", procedure: "Main" })).toBe(true)
		expect(listed({ library: "STANDARD", module: "module1", procedure: "MAIN" })).toBe(true)
		expect(listed({ library: "Standard", module: "Module1", procedure: "Hover" })).toBe(false)
		expect(listed({ library: "Tools", module: "Module1", procedure: "Main" })).toBe(false)
		// A reference without its library or module (a VBA-style name) never runs Basic code.
		expect(listed({ module: "Module1", procedure: "Main" })).toBe(false)
		expect(listed({ procedure: "Main" })).toBe(false)
	})

	it("lets a VBA project resolve any reference without a library", () => {
		const listed = listedTriggers("vba", [])

		expect(listed({ procedure: "Fill" })).toBe(true)
		expect(listed({ module: "Module1", procedure: "Fill" })).toBe(true)
		expect(listed({ library: "Standard", module: "Module1", procedure: "Fill" })).toBe(false)
	})
})
