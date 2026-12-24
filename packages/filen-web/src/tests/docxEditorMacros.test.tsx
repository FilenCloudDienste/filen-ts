// @vitest-environment happy-dom
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import type { FontExtents, TextMeasurer } from "@filen/office/core/text"
import type { DocxEditingHost } from "@filen/office/dom/docx/editing"
import { officeSettingsView } from "@/tests/support/officeSettingsView"
import { registerAllActions } from "@/lib/keymap/actions"
import type { MacroDocument, MacroDocumentOptions } from "@/features/office/macros/useMacroDocument"

// The Word editor's macro wiring: the document's macros read only once its reader found a project, the banner in the
// chrome, autosave held from a run's start until its prompt is answered (an autosave refused quietly meanwhile, a
// save the user asks for going through), the ribbon inert for the run, and [Keep changes] saving through the
// user's save.

const hooks = vi.hoisted(() => ({
	hosts: [] as DocxEditingHost[],
	macros: [] as MacroDocumentOptions[]
}))

const measurer: TextMeasurer = {
	kerningControl: true,
	measure(font, _kerning, texts, count, widths) {
		const size = Number(/([\d.]+)px/.exec(font)?.[1] ?? "16")

		for (let i = 0; i < count; i++) widths[i] = (texts[i] ?? "").length * size * 0.5
	},
	fontExtents(font): FontExtents {
		const size = Number(/([\d.]+)px/.exec(font)?.[1] ?? "16")

		return { ascent: size * 0.8, descent: size * 0.2 }
	}
}

vi.mock("@/features/preview/lib/docxEngine", () => ({ DOCX_FONT_URLS: {} }))
vi.mock("@/features/preview/lib/docxEditing", async () => {
	const actual = await vi.importActual<typeof import("@/features/preview/lib/docxEditing")>("@/features/preview/lib/docxEditing")
	const { inThreadEditingHost } = await vi.importActual<typeof import("@filen/office/dom/docx/editing")>("@filen/office/dom/docx/editing")
	const { prepareDocxSave, writerProof } =
		await vi.importActual<typeof import("@filen/office/core/docx/write")>("@filen/office/core/docx/write")

	return {
		...actual,
		docxEditingHost: () => {
			const host = inThreadEditingHost(
				() => ({
					fontHost: { addBytes: () => Promise.resolve(true), addLocal: () => Promise.resolve(false), remove: () => undefined },
					replayFonts: false,
					fontAssets: { read: () => Promise.resolve(new Uint8Array(4)) },
					measurer,
					yield: () => new Promise<void>(resolve => setTimeout(resolve, 0)),
					sliceMs: 8
				}),
				{ proof: writerProof, writer: { prepare: prepareDocxSave } }
			)

			hooks.hosts.push(host)

			return host
		}
	}
})
vi.mock("@/features/spellcheck/lib/spellcheck", () => ({
	defaultSpellingLanguage: () => "en-US",
	documentSpellingChecker: {
		dictionaryFor: () => undefined,
		known: () => true,
		check: () => Promise.resolve(),
		suggest: () => Promise.resolve([]),
		addToDictionary: () => Promise.resolve(),
		subscribe: () => () => undefined
	}
}))
vi.mock("@/features/office/lib/officeSettings", () => ({
	loadOfficeSettings: () => Promise.resolve(),
	saveOfficeAutosave: () => Promise.resolve(),
	useOfficeSettings: () => officeSettingsView({ autosaveDelayMs: 200, authorName: null, autosave: true, loaded: true })
}))
vi.mock("sonner", () => ({
	toast: Object.assign(vi.fn(), { warning: vi.fn(), info: vi.fn(), success: vi.fn(), error: vi.fn(), loading: vi.fn(), dismiss: vi.fn() })
}))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => true }))
vi.mock("@/lib/log", () => ({ log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
// The document's macros as the editor hands them over; the hook itself is tested on its own.
vi.mock("@/features/office/macros/useMacroDocument", () => ({
	useMacroDocument: (options: MacroDocumentOptions): MacroDocument => {
		hooks.macros.push(options)

		return {
			present: true,
			projectName: "Project",
			enabled: false,
			state: { phase: "idle" },
			trigger: () => Promise.resolve("disabled"),
			notInFile: () => undefined,
			escape: () => false,
			banner: <div data-testid="macro-banner" />,
			dialogs: null,
			layer: () => null
		}
	}
}))

const { DocxEditView } = await import("@/features/preview/components/docxEditor")
const { SaveRefusedError } = await import("@/features/drive/lib/previewSave.logic")

type DocxSaveSource = NonNullable<Parameters<typeof DocxEditView>[0]["saveRef"]["current"]>

registerAllActions()

const BYTES = new Uint8Array(readFileSync(join(process.cwd(), "../filen-office/src/tests/fixtures/01-plain.docx")))
const UUID = "0b8f6f4e-7c1a-4b6e-9d3e-2a6f1c9e8d70"

async function openEditor(
	onAutosave: () => boolean,
	requestSave: () => Promise<boolean>,
	macroProject?: Parameters<typeof DocxEditView>[0]["macroProject"]
) {
	const saveRef: { current: DocxSaveSource | null } = { current: null }

	render(
		<DocxEditView
			bytes={BYTES}
			alt="report.docm"
			writable
			renamed={false}
			onDirtyChange={() => undefined}
			saveRef={saveRef}
			onAutosave={onAutosave}
			requestSave={requestSave}
			fileUuid={UUID}
			viewer={() => <div>viewer</div>}
			macroProject={macroProject}
		/>
	)

	const host = hooks.hosts.at(-1)

	if (host === undefined) {
		throw new Error("no editing host")
	}

	const editor: PagedEditor = await act(() => host.editor)

	await waitFor(() => {
		expect(screen.getByRole("textbox", { name: "report.docm" })).toBeTruthy()
	})

	return { editor, saveRef }
}

function typeAtStart(editor: PagedEditor, text: string): void {
	act(() => {
		editor.dispatch(editor.state.tr.insertText(text, 1))
	})
}

function lastOptions(): MacroDocumentOptions {
	const options = hooks.macros.at(-1)

	if (options === undefined) {
		throw new Error("the editor did not read its macros")
	}

	return options
}

afterEach(() => {
	cleanup()
	hooks.hosts.length = 0
	hooks.macros.length = 0
})

describe("DocxEditView, macros", () => {
	it("hands its document to the macros with Word's object model and shows the banner", async () => {
		await openEditor(
			() => true,
			() => Promise.resolve(true)
		)

		const options = lastOptions()

		expect(options.projectHost).toBe("word")
		expect(options.fileUuid).toBe(UUID)
		expect(options.fileName).toBe("report.docm")
		expect(options.adapter?.kind).toBe("docx")
		expect(screen.getByTestId("macro-banner")).toBeTruthy()
		// A file whose reader found no project is never handed to an inspection.
		expect(await options.read()).toBeNull()
	})

	it("reads an OpenDocument file's Basic project from the file itself, with the Basic model", async () => {
		const odt = new Uint8Array([1, 2, 3, 4])

		await openEditor(
			() => true,
			() => Promise.resolve(true),
			{ host: "basic", present: true, bytes: odt }
		)

		const options = lastOptions()

		expect(options.projectHost).toBe("basic")
		expect(options.adapter?.kind).toBe("docx")

		const read = await options.read()

		expect(read?.input).toBeInstanceOf(Uint8Array)
		expect(Array.from(read?.input instanceof Uint8Array ? read.input : [])).toEqual([1, 2, 3, 4])
	})

	it("holds autosave from a run's start until it is resumed, and lets the user's own save through", async () => {
		const onAutosave = vi.fn(() => true)
		const { editor, saveRef } = await openEditor(onAutosave, () => Promise.resolve(true))
		const adapter = lastOptions().adapter

		if (adapter === undefined) throw new Error("no adapter")

		act(() => {
			adapter.pauseAutosave()
		})
		typeAtStart(editor, "A")
		await new Promise(resolve => setTimeout(resolve, 500))
		expect(onAutosave).not.toHaveBeenCalled()

		const save = saveRef.current

		if (save === null) throw new Error("no save source")

		// The overlay's save-again is an autosave too: refused quietly.
		await expect(save({ auto: true })).rejects.toBeInstanceOf(SaveRefusedError)
		await expect(save({ auto: true })).rejects.toMatchObject({ silent: true })

		act(() => {
			adapter.resumeAutosave()
		})
		await waitFor(
			() => {
				expect(onAutosave).toHaveBeenCalledTimes(1)
			},
			{ timeout: 2000 }
		)
	})

	it("focuses the document's text for a run that ended", async () => {
		await openEditor(
			() => true,
			() => Promise.resolve(true)
		)

		const text = screen.getByRole("textbox", { name: "report.docm" })

		text.blur()
		expect(document.activeElement).not.toBe(text)
		act(() => {
			lastOptions().adapter?.focusDocument?.()
		})
		expect(document.activeElement).toBe(text)
	})

	it("leaves the text alone where focusing it would open the on-screen keyboard", async () => {
		await openEditor(
			() => true,
			() => Promise.resolve(true)
		)

		const text = screen.getByRole("textbox", { name: "report.docm" })
		const media = vi.spyOn(window, "matchMedia")

		try {
			media.mockImplementation(query => ({ matches: query === "(pointer: coarse)" }) as MediaQueryList)
			text.blur()
			act(() => {
				lastOptions().adapter?.focusDocument?.()
			})
			expect(document.activeElement).not.toBe(text)
		} finally {
			media.mockRestore()
		}
	})

	// An edit scrolls to the caret in the next frame while the text has focus, wherever the user was reading.
	it("keeps the pages where they are as focus comes back after a run and after its undo", async () => {
		await openEditor(
			() => true,
			() => Promise.resolve(true)
		)

		const frame = (): Promise<void> => act(() => new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 0))))
		const text = screen.getByRole("textbox", { name: "report.docm" })
		const pages = document.querySelector<HTMLElement>(".fo-docx-pages")
		const adapter = lastOptions().adapter

		if (adapter?.kind !== "docx" || pages === null) throw new Error("no document")

		await frame()
		text.blur()
		pages.scrollTop = 700
		await frame()

		await act(async () => {
			adapter.beginGroup(() => undefined)
			await adapter.docx.replace({ from: 0, to: 0, text: "X" }, new AbortController().signal)
			expect(await adapter.endGroup("commit")).toBe("changed")
			adapter.focusDocument?.()
		})
		expect(document.activeElement).toBe(text)
		await frame()
		expect(pages.scrollTop).toBe(700)

		text.blur()
		await act(async () => {
			const undone = adapter.undoRun()

			adapter.focusDocument?.()
			await undone
		})
		expect(document.activeElement).toBe(text)
		await frame()
		expect(pages.scrollTop).toBe(700)
	})

	it("makes the ribbon inert for a run and saves through the user's save on [Keep changes]", async () => {
		// The overlay's save: resolved with whether it stored the file once it ended.
		let finish: ((stored: boolean) => void) | undefined
		const onSave = vi.fn(
			() =>
				new Promise<boolean>(resolve => {
					finish = resolve
				})
		)
		const { editor, saveRef } = await openEditor(() => true, onSave)

		const adapter = lastOptions().adapter

		if (adapter === undefined) throw new Error("no adapter")

		const ribbon = document.querySelector("[data-office-ribbon]")

		expect(ribbon).not.toBeNull()
		adapter.setChromeInert(true)
		expect(ribbon?.hasAttribute("inert")).toBe(true)
		adapter.setChromeInert(false)
		expect(ribbon?.hasAttribute("inert")).toBe(false)

		// Nothing unsaved: already stored.
		await adapter.save()
		expect(onSave).not.toHaveBeenCalled()

		// Edited: [Keep changes] holds until the save it started stored the file.
		typeAtStart(editor, "A")

		let kept = false
		const keeping = adapter.save().then(() => {
			kept = true
		})

		expect(onSave).toHaveBeenCalledTimes(1)

		const save = saveRef.current

		if (save === null) throw new Error("no save source")

		const written = await save()

		await new Promise(resolve => setTimeout(resolve, 0))
		expect(kept).toBe(false)
		act(() => {
			written.commit()
		})
		finish?.(true)
		await keeping
		expect(kept).toBe(true)
	})
})
