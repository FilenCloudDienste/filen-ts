// @vitest-environment happy-dom

import { useRef } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { MacroReply } from "@filen/office/core/macros/bridge/protocol"
import type { MacroRunResult } from "@filen/office/core/macros/lang/vm"
import type { MacroInspection } from "@filen/office/dom/macros/inspect"
import { slideRef } from "@filen/office/core/presentation"
import { IDLE_PRESENTATION, type PresentationDocument, type PresentationStore } from "@filen/office/react/presentation"
import type { MacroHostAdapter, MacroTriggerShape } from "@/features/office/macros/runController"
import type { MacroSandboxRunRequest } from "@/features/office/macros/sandboxHost"
import "@/lib/i18n"

// Escape over a macro's message in the full-screen show. The browser takes the key to leave full screen: it answers the
// message or the first run's confirm, and the show goes on; only an Escape no macro has a use for ends it.

const mocks = vi.hoisted(() => ({
	run: vi.fn<(request: MacroSandboxRunRequest) => Promise<unknown>>()
}))

vi.mock("@/lib/storage/adapter", () => ({
	kvGet: () => Promise.resolve(null),
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve(),
	kvDeletePrefix: () => Promise.resolve(),
	kvKeys: () => Promise.resolve([])
}))
vi.mock("@/lib/trustedLinks/trustedDomainsQuery", () => ({
	useTrustedDomainsQuery: () => ({ data: new Set<string>(), refetch: () => Promise.resolve() })
}))
vi.mock("@/lib/media/fullscreen", () => ({ fullscreenSupported: () => true }))
vi.mock("@/features/presentation/components/slideshow/deckSlideShow", () => ({
	DeckSlideShow: () => (
		<div
			data-fo-show-stage=""
			data-testid="stage"
			tabIndex={-1}
		/>
	)
}))
vi.mock("@/features/presentation/components/slideshow/setUpHost", () => ({ SetUpShowHost: () => null }))
vi.mock("@/features/presentation/components/slideshow/customShowsHost", () => ({ CustomShowsHost: () => null }))
vi.mock("@/features/office/macros/inspect", () => ({
	inspectMacrosInWorker: () =>
		Promise.resolve({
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
			projectDigest: "a".repeat(64),
			signature: { state: "unsigned", signatures: [] },
			stomped: false,
			xlm: { kind: "none" }
		} as unknown as MacroInspection)
}))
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
			return Promise.resolve([{ index: 0, module: "Module1", name: "Quiz", notRunnable: undefined }])
		}
	}
}))

const { useMacroDocument } = await import("@/features/office/macros/useMacroDocument")
const { useDeckPresentation } = await import("@/features/presentation/hooks/useDeckPresentation")

const deck: PresentationDocument = { ...IDLE_PRESENTATION, status: "ready", slides: [{ ref: slideRef(1), hidden: false }] }
const SHAPE: MacroTriggerShape = {
	hidden: false,
	x: 0,
	y: 0,
	width: 10,
	height: 10,
	area: { x: 0, y: 0, width: 100, height: 100 },
	fillAlpha: 1,
	lineAlpha: undefined,
	visibleText: false,
	picture: false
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
const adapter = {
	kind: "deck",
	deck: {},
	init: () => ({}),
	pauseAutosave: () => undefined,
	resumeAutosave: () => undefined,
	setChromeInert: () => undefined,
	focusDocument: () => {
		document.querySelector<HTMLElement>("[data-fo-show-stage]")?.focus()
	},
	beginGroup: () => undefined,
	endGroup: () => Promise.resolve("unchanged"),
	save: () => Promise.resolve(),
	undoRun: () => Promise.resolve()
} as unknown as MacroHostAdapter
const read = () => Promise.resolve({ input: new Uint8Array(4) })

interface Controls {
	readonly start: () => void
	readonly click: () => void
}

// As the editor puts them together.
function Page({ onRender }: { onRender: (controls: Controls) => void }) {
	const focusSlide = useRef<HTMLElement | null>(null)
	const macros = useMacroDocument({ projectHost: "powerpoint", fileName: "Deck.pptm", fileUuid: null, read, adapter })
	const show = useDeckPresentation({
		store: {} as PresentationStore,
		deck,
		index: 0,
		go: () => undefined,
		focusSlide,
		macroEscape: macros.escape,
		macroLayer: macros.layer({ keepFocus: true })
	})

	onRender({
		start: show.startShow,
		click: () => {
			void macros.trigger({ procedure: "Quiz" }, SHAPE)
		}
	})

	return (
		<div>
			{macros.banner}
			{show.layer}
			{show.showing ? null : macros.layer()}
			{macros.dialogs}
		</div>
	)
}

let fullscreen: Element | null = null

Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => fullscreen })
document.documentElement.requestFullscreen = () => {
	fullscreen = document.documentElement

	return Promise.resolve()
}
document.exitFullscreen = () => {
	fullscreen = null

	return Promise.resolve()
}

async function settle(): Promise<void> {
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, 20))
	})
}

async function leaveFullscreen(): Promise<void> {
	act(() => {
		fullscreen = null
		document.dispatchEvent(new Event("fullscreenchange"))
	})
	await settle()
}

// The macro's calls, in order, and what each was answered; the run ends after them.
let calls: unknown[] = []
let replies: MacroReply[] = []
let printed = ""

// The show in full screen, and a click on the shape that names the macro.
async function clickInShow(): Promise<void> {
	let page: Controls | undefined

	render(
		<Page
			onRender={controls => {
				page = controls
			}}
		/>
	)
	fireEvent.click(await screen.findByRole("button", { name: "Enable…" }))
	fireEvent.click(await screen.findByRole("button", { name: "Enable" }))
	await screen.findByRole("button", { name: "Run macro…" })
	await settle()
	act(() => {
		page?.start()
	})
	stage()?.focus()
	act(() => {
		page?.click()
	})
	await screen.findByRole("alertdialog")
}

async function runInShow(...macroCalls: unknown[]): Promise<void> {
	calls = macroCalls
	await clickInShow()
	fireEvent.click(screen.getByRole("button", { name: "Run" }))
	await waitFor(() => {
		expect(message()).toBeTruthy()
	})
	await settle()
}

async function printInShow(): Promise<HTMLElement> {
	printed = "Score: 3\n"
	await runInShow(msgbox("Done"))
	fireEvent.click(screen.getByRole("button", { name: "OK" }))
	await settle()

	return screen.getByRole("region", { name: "Macro output" })
}

const stage = (): HTMLElement | null => screen.queryByTestId("stage")
const message = (): HTMLElement | null => document.querySelector("[data-slot='macro-dialog']")
const msgbox = (prompt: string, buttons = 0) => ({ op: "dialog.msgbox", prompt, buttons })

beforeEach(() => {
	replies = []
	printed = ""
	mocks.run.mockImplementation(async request => {
		const signal = new AbortController().signal

		for (const call of calls) {
			replies.push(await request.serve(call, signal))
		}

		return { result: { ...DONE, output: printed }, bridge: { calls: calls.length }, hostMs: 0 }
	})
})

afterEach(() => {
	cleanup()
	fullscreen = null
})

describe("leaving full screen over a macro in the show", () => {
	it("cancels the first run's confirm, and the show goes on with its keys", async () => {
		await clickInShow()
		await leaveFullscreen()
		await waitFor(() => {
			expect(screen.queryByRole("alertdialog")).toBeNull()
		})
		expect(stage()).toBeTruthy()
		expect(mocks.run).not.toHaveBeenCalled()
		await waitFor(() => {
			expect(document.activeElement).toBe(stage())
		})
	})

	it("cancels an InputBox, and the show goes on with its keys once the run ends", async () => {
		await runInShow({ op: "dialog.inputbox", prompt: "Your name?" })
		fireEvent.change(screen.getByRole("textbox", { name: "Answer" }), { target: { value: "Ada" } })
		await leaveFullscreen()
		expect(replies).toEqual([{ outcome: "ok", result: { value: undefined } }])
		expect(message()).toBeNull()
		expect(document.activeElement).toBe(stage())
	})

	it("answers a message the key can answer", async () => {
		await runInShow(msgbox("Done"))
		await leaveFullscreen()
		expect(replies).toEqual([{ outcome: "ok", result: { button: 1 } }])
		expect(stage()).toBeTruthy()
	})

	it("keeps a Yes/No message and the show", async () => {
		await runInShow(msgbox("Go on?", 4))
		await leaveFullscreen()
		expect(replies).toEqual([])
		expect(stage()?.parentElement?.contains(message())).toBe(true)
	})

	it("is the same key where the page got it first: the next message stays and so does the show", async () => {
		await runInShow(msgbox("One"), msgbox("Two"))
		fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
		await settle()
		expect(message()?.textContent).toContain("Two")
		await leaveFullscreen()
		expect(replies).toHaveLength(1)
		expect(message()?.textContent).toContain("Two")
		expect(stage()).toBeTruthy()
	})

	it("is the same key where it already closed the confirm", async () => {
		await clickInShow()
		fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" })
		await waitFor(() => {
			expect(screen.queryByRole("alertdialog")).toBeNull()
		})
		await leaveFullscreen()
		expect(stage()).toBeTruthy()
		expect(document.activeElement).toBe(stage())
	})

	it("ends the show once no macro runs", async () => {
		await runInShow(msgbox("Done"))
		fireEvent.click(screen.getByRole("button", { name: "OK" }))
		await settle()
		await leaveFullscreen()
		expect(stage()).toBeNull()
	})
})

describe("what a macro printed, over the show", () => {
	it("is opened and read with the pointer while the stage keeps the show's keys", async () => {
		const panel = await printInShow()
		const show = screen.getByRole("button", { name: "Show output" })

		expect(document.activeElement).toBe(stage())
		// Unprevented, a press moves focus off the stage.
		expect(fireEvent.mouseDown(show)).toBe(false)
		fireEvent.click(show)
		expect(fireEvent.mouseDown(within(panel).getByText("Score: 3"))).toBe(false)
		expect(fireEvent.mouseDown(screen.getByRole("button", { name: "Close" }))).toBe(false)
	})

	it("closes on Escape pressed in it, and the show goes on with its keys", async () => {
		const panel = await printInShow()

		screen.getByRole("button", { name: "Show output" }).focus()
		expect(panel.contains(document.activeElement)).toBe(true)
		fireEvent.keyDown(screen.getByRole("button", { name: "Show output" }), { key: "Escape" })
		expect(screen.queryByRole("region", { name: "Macro output" })).toBeNull()
		expect(document.activeElement).toBe(stage())
		// The browser leaves full screen for the same key.
		await leaveFullscreen()
		expect(stage()).toBeTruthy()
	})
})
