// @vitest-environment jsdom
import { isValidElement, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import type { MacroInspection } from "@filen/office/dom/macros/inspect"
import type { MacroBannerProps } from "@/features/office/macros/macroBanner"
import {
	MACRO_REREAD_FAILED_MESSAGE,
	listedTriggers,
	useMacroDocument,
	type MacroDocument,
	type MacroDocumentOptions,
	type MacroDocumentRead
} from "@/features/office/macros/useMacroDocument"

// The macro document hook as a host uses it: whether the document's macros are shown by the banner (else the host's own
// note says so), and the project read again before the next Enable once a save moved the file, a failed read left to
// be retried.

const mocks = vi.hoisted(() => ({
	inspect: vi.fn(),
	findRefusals: vi.fn(),
	toastError: vi.fn(),
	saved: vi.fn()
}))

const DIGEST = "a".repeat(64)

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: mocks.toastError }) }))
vi.mock("@/lib/log", () => ({ log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock("@/features/office/macros/inspect", () => ({ inspectMacrosInWorker: mocks.inspect }))
vi.mock("@/features/office/macros/findings", () => ({
	findMacroRefusals: mocks.findRefusals,
	macroModuleInputs: () => []
}))
vi.mock("@/features/office/macros/consent", () => ({
	openMacroConsent: (_fileUuid: string | null, projectDigest: string | null) => ({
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
			expect(mocks.toastError).toHaveBeenCalledWith(MACRO_REREAD_FAILED_MESSAGE)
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
