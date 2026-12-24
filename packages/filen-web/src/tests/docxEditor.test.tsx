// @vitest-environment happy-dom

import { readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { bytesSource } from "@filen/office/core/opc"
import { buildDocxModel, openDocxPackage } from "@filen/office/core/docx"
import { DocxEditorSession, findInStory, openDocxEditContext, selectMatch, setDocumentProtection } from "@filen/office/core/docx/edit"
import { TextSelection } from "prosemirror-state"
import { docxBookmarkStart, type PagedEditor } from "@filen/office/core/docx/paged"
import type { FontExtents, TextMeasurer } from "@filen/office/core/text"
import type { DocxEditingHost } from "@filen/office/dom/docx/editing"
import { i18n } from "@/lib/i18n"
import { officeSettingsView } from "@/tests/support/officeSettingsView"
import { registerAllActions } from "@/lib/keymap/actions"
import { clearUserCombo, setUserCombo, unbindAction } from "@/lib/keymap/registry"
import { findSeed } from "@/features/preview/components/docxEditorFind.logic"
import { chordText } from "@/lib/keymap/keyText"
import { parseCombo } from "@filen/shared/keymap"
import { isMacPlatform } from "@/lib/keymap/kbd.logic"

// The DOCX editor's web side on a real document: the in-thread editing host with the writer's proof, the
// toolbar's commands, dirty reporting, find, the overlay's save source and idle autosave. Text is measured by
// a stand-in (no fonts or canvas here).

interface TestSettings {
	authorName: string | null
	autosave: boolean
	loaded: boolean
	spellCheck?: boolean
}

// A declaration, so vi.hoisted (moved above everything) can call it.
function initialSettings(): TestSettings {
	return { authorName: null, autosave: true, loaded: true }
}

const hooks = vi.hoisted(() => ({
	hosts: [] as DocxEditingHost[],
	settings: initialSettings(),
	online: true,
	// What storing the autosave setting does (stored at once when unset).
	saveAutosave: undefined as ((next: boolean) => Promise<void>) | undefined,
	// What the context menu's Paste reads.
	clipboard: null as { html?: string; text?: string } | null,
	// The one word spelling flags (none when unset).
	misspelled: undefined as string | undefined,
	// The editor promise the next host hands out in place of its own (an editor whose build fails).
	editor: undefined as Promise<PagedEditor> | undefined,
	// Replaces the writer when set.
	write: undefined as
		| ((
				host: DocxEditingHost,
				options?: import("@/features/preview/lib/docxEditing").WriteDocxOptions
		  ) => Promise<import("@/features/preview/lib/docxEditing").DocxSaveSnapshot>)
		| undefined
}))
const toasts = vi.hoisted(() => ({ warning: vi.fn(), info: vi.fn(), success: vi.fn(), error: vi.fn(), loading: vi.fn(), dismiss: vi.fn() }))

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
		writeDocx: (host: DocxEditingHost, options?: import("@/features/preview/lib/docxEditing").WriteDocxOptions) =>
			hooks.write?.(host, options) ?? actual.writeDocx(host, options),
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

			const editor = hooks.editor

			if (editor === undefined) {
				return host
			}

			// The host's own editor, which nothing reads now, is rejected when the view closes it.
			host.editor.catch(() => undefined)

			return new Proxy(host, {
				get: (target, key) => {
					if (key === "editor") {
						return editor
					}

					const value: unknown = Reflect.get(target, key)

					return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value
				}
			})
		}
	}
})
// Spelling checks nothing here (no dictionary for any language), unless a test names a misspelled word.
vi.mock("@/features/spellcheck/lib/spellcheck", () => ({
	defaultSpellingLanguage: () => "en-US",
	documentSpellingChecker: {
		dictionaryFor: () => (hooks.misspelled === undefined ? undefined : "en-US"),
		known: (_dictionary: string, word: string) => word !== hooks.misspelled,
		check: () => Promise.resolve(),
		suggest: () => Promise.resolve([]),
		addToDictionary: () => Promise.resolve(),
		subscribe: () => () => undefined
	}
}))
vi.mock("@/features/office/lib/officeSettings", () => ({
	loadOfficeSettings: () => Promise.resolve(),
	saveOfficeAutosave: (next: boolean) => hooks.saveAutosave?.(next) ?? Promise.resolve(),
	// The idle autosave waits 200 ms here.
	useOfficeSettings: () => officeSettingsView({ autosaveDelayMs: 200, ...hooks.settings })
}))
vi.mock("sonner", () => ({ toast: toasts }))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => hooks.online }))
// Followed links' domains are trusted here (no confirmation).
vi.mock("@/lib/trustedLinks/trustedDomainsQuery", () => ({ useTrustedDomainsQuery: () => ({ data: new Set(["example.com"]) }) }))
vi.mock("@/features/preview/lib/docxClipboard", async () => ({
	...(await vi.importActual<typeof import("@/features/preview/lib/docxClipboard")>("@/features/preview/lib/docxClipboard")),
	readEditorClipboard: () => Promise.resolve(hooks.clipboard)
}))
vi.mock("@/lib/log", () => ({ log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

const { DocxEditView } = await import("@/features/preview/components/docxEditor")
const { log } = await import("@/lib/log")
const { SaveRefusedError } = await import("@/features/drive/lib/previewSave.logic")
const { DocxSaveError } = await import("@filen/office/core/docx/write")

type DocxSaveSource = NonNullable<Parameters<typeof DocxEditView>[0]["saveRef"]["current"]>

registerAllActions()

// Tests run from the package's directory.
const BYTES = new Uint8Array(readFileSync(join(process.cwd(), "../filen-office/src/tests/fixtures/01-plain.docx")))
const HEADER_BYTES = new Uint8Array(readFileSync(join(process.cwd(), "../filen-office/src/tests/fixtures/03-header-footer-footnotes.docx")))

async function openEditor(props: { writable?: boolean; onAutosave?: () => boolean; bytes?: Uint8Array } = {}) {
	const onDirtyChange = vi.fn()
	const saveRef: { current: DocxSaveSource | null } = { current: null }

	render(
		<DocxEditView
			bytes={props.bytes ?? BYTES}
			alt="report.docx"
			writable={props.writable ?? true}
			renamed={false}
			onDirtyChange={onDirtyChange}
			saveRef={saveRef}
			onAutosave={props.onAutosave ?? (() => true)}
			viewer={() => <div>viewer</div>}
		/>
	)

	const host = hooks.hosts.at(-1)

	if (host === undefined) {
		throw new Error("no editing host")
	}

	const editor: PagedEditor = await act(() => host.editor)

	await waitFor(() => {
		expect(screen.getByRole("textbox", { name: "report.docx" })).toBeTruthy()
	})

	return { editor, onDirtyChange, saveRef }
}

function typeAtStart(editor: PagedEditor, text: string): void {
	act(() => {
		let pos = 1

		editor.state.doc.descendants((node, at) => {
			if (pos === 1 && node.isTextblock && node.textContent.length > 0) {
				pos = at + 1
			}

			return pos === 1
		})
		editor.dispatch(editor.state.tr.insertText(text, pos))
	})
}

// Selects the first occurrence of `word` in the story being edited.
function selectWord(editor: PagedEditor, word: string): void {
	act(() => {
		const match = findInStory(editor.state.doc, word)[0]
		const tr = match === undefined ? null : selectMatch(editor.state, match)

		if (tr === null) {
			throw new Error(`no "${word}" to select`)
		}

		editor.dispatch(tr)
	})
}

// The find bar: Word's Advanced Find (Find itself is the Navigation pane's search).
async function openFindField(): Promise<void> {
	fireEvent.click(screen.getByRole("button", { name: "Find in document" }))
	fireEvent.click(await screen.findByRole("menuitem", { name: "Advanced find…" }))
}

async function readBack(bytes: Uint8Array): Promise<string> {
	const opened = await openDocxPackage(bytesSource(bytes))

	if (!opened.ok) {
		throw new Error(opened.reason)
	}

	const session = new DocxEditorSession(await openDocxEditContext(opened.package, await buildDocxModel(opened.package)))

	return session.state.doc.textBetween(0, session.state.doc.content.size, "\n", "")
}

afterEach(() => {
	cleanup()
	hooks.hosts.length = 0
	hooks.settings = { authorName: null, autosave: true, loaded: true }
	hooks.write = undefined
	hooks.clipboard = null
	hooks.misspelled = undefined
	hooks.editor = undefined
	hooks.online = true
	hooks.saveAutosave = undefined
	vi.clearAllMocks()
})

describe("DocxEditView", () => {
	it("reports edits as unsaved, saves them through the writer and marks exactly that saved", async () => {
		const { editor, onDirtyChange, saveRef } = await openEditor()

		expect(onDirtyChange).toHaveBeenLastCalledWith(false)
		typeAtStart(editor, "Edited: ")
		await waitFor(() => {
			expect(onDirtyChange).toHaveBeenLastCalledWith(true)
		})

		const save = saveRef.current

		if (save === null) {
			throw new Error("no save source")
		}

		const snapshot = await act(() => save())

		expect(await readBack(snapshot.bytes)).toContain("Edited: ")
		// An edit while the file uploads stays unsaved after the commit.
		typeAtStart(editor, "Later ")
		act(() => {
			snapshot.commit()
		})
		await waitFor(() => {
			expect(onDirtyChange).toHaveBeenLastCalledWith(true)
		})
		expect(editor.sessions.some(session => session.snapshot().dirty)).toBe(true)
	})

	it("stays editable while a save writes: what is typed meanwhile is kept, unsaved, for the next save", async () => {
		hooks.settings = { authorName: "Ann", autosave: false, loaded: true }

		const { editor, onDirtyChange, saveRef } = await openEditor()
		const actual = await vi.importActual<typeof import("@/features/preview/lib/docxEditing")>("@/features/preview/lib/docxEditing")
		let release: () => void = () => undefined
		const held = new Promise<void>(resolve => {
			release = resolve
		})

		// The writer reads the document as it starts, then takes its time.
		hooks.write = async (host, options) => {
			const written = actual.writeDocx(host, options)

			await held

			return written
		}
		typeAtStart(editor, "First ")

		const save = saveRef.current

		if (save === null) {
			throw new Error("no save source")
		}

		const saving = save()

		await waitFor(() => {
			expect(hooks.hosts.length).toBeGreaterThan(0)
		})
		// Neither the editing area nor the toolbar goes read-only.
		expect(screen.getByRole("textbox", { name: "report.docx" }).getAttribute("aria-readonly")).toBeNull()
		expect(screen.getByRole("button", { name: "Bold" }).hasAttribute("disabled")).toBe(false)
		typeAtStart(editor, "During ")
		release()

		const snapshot = await act(() => saving)

		expect(await readBack(snapshot.bytes)).toContain("First ")
		expect(await readBack(snapshot.bytes)).not.toContain("During ")
		act(() => {
			snapshot.commit()
		})
		expect(editor.sessions.some(session => session.snapshot().dirty)).toBe(true)
		await waitFor(() => {
			expect(onDirtyChange).toHaveBeenLastCalledWith(true)
		})

		hooks.write = undefined

		const next = await act(() => save())

		expect(await readBack(next.bytes)).toContain("During First ")
	})

	it("keeps the track switch unsaved when it is turned after the save read the document", async () => {
		hooks.settings = { authorName: "Ann", autosave: false, loaded: true }

		const { editor, saveRef } = await openEditor()
		const save = saveRef.current

		if (save === null) {
			throw new Error("no save source")
		}

		typeAtStart(editor, "Edited ")

		const snapshot = await act(() => save())

		// Turned on while the file uploads: the file holds it off.
		await act(() => editor.execute({ type: "review.track", on: true }))
		act(() => {
			snapshot.commit()
		})
		expect(editor.snapshot().review.tracking).toBe(true)
		expect(editor.sessions.some(session => session.snapshot().dirty)).toBe(true)
	})

	it("formats through the toolbar and keeps the commands' state in step", async () => {
		const { editor } = await openEditor()

		const bold = await screen.findByRole("button", { name: "Bold" })

		act(() => {
			editor.selectParagraph(1)
		})
		fireEvent.click(bold)
		await waitFor(() => {
			expect(editor.session.snapshot().formats.bold).toBe("on")
		})
		expect(bold.getAttribute("aria-pressed")).toBe("true")

		fireEvent.click(screen.getByRole("button", { name: "Undo" }))
		await waitFor(() => {
			expect(editor.session.snapshot().formats.bold).not.toBe("on")
		})
	})

	it("offers no save while the file cannot be saved, and refuses commands", async () => {
		const { editor, saveRef } = await openEditor({ writable: false })

		expect(saveRef.current).toBeNull()
		expect(screen.getByRole("button", { name: "View only" })).toBeTruthy()
		expect(screen.getByRole("button", { name: "Bold" }).hasAttribute("disabled")).toBe(true)
		expect(editor.session.snapshot().dirty).toBe(false)
	})

	it("saves on its own after a pause in editing, once per pause", async () => {
		const onAutosave = vi.fn(() => true)
		const { editor } = await openEditor({ onAutosave })

		typeAtStart(editor, "A")
		typeAtStart(editor, "B")
		await waitFor(
			() => {
				expect(onAutosave).toHaveBeenCalledTimes(1)
			},
			{ timeout: 2000 }
		)
		await new Promise(resolve => setTimeout(resolve, 400))
		expect(onAutosave).toHaveBeenCalledTimes(1)
		// A save that did not happen (the overlay refused or failed it) is not retried until the next edit.
		typeAtStart(editor, "C")
		await waitFor(
			() => {
				expect(onAutosave).toHaveBeenCalledTimes(2)
			},
			{ timeout: 2000 }
		)
		await new Promise(resolve => setTimeout(resolve, 400))
		expect(onAutosave).toHaveBeenCalledTimes(2)
	})

	it("tries an autosave that could not start again after the next pause, without another edit", async () => {
		const onAutosave = vi.fn().mockReturnValueOnce(false).mockReturnValue(true)
		const { editor } = await openEditor({ onAutosave })

		typeAtStart(editor, "A")
		await waitFor(
			() => {
				expect(onAutosave).toHaveBeenCalledTimes(2)
			},
			{ timeout: 2000 }
		)
		await new Promise(resolve => setTimeout(resolve, 400))
		expect(onAutosave).toHaveBeenCalledTimes(2)
	})

	it("waits for the autosave setting to be read before saving on its own", async () => {
		hooks.settings = { authorName: null, autosave: true, loaded: false }

		const onAutosave = vi.fn(() => true)
		const { editor } = await openEditor({ onAutosave })

		typeAtStart(editor, "A")
		await new Promise(resolve => setTimeout(resolve, 500))
		expect(onAutosave).not.toHaveBeenCalled()
	})

	// A document with a header, whose first autosave (of an edit of the body) started, and was stored unless `failed`.
	async function autosavedOnce(failed = false) {
		// Autosave asks for it before it records tracked changes.
		hooks.settings = { authorName: "Ann", autosave: true, loaded: true }

		const onAutosave = vi.fn(() => true)
		const opened = await openEditor({ onAutosave, bytes: HEADER_BYTES })
		const markSaved = (): void => {
			act(() => {
				for (const session of opened.editor.sessions) session.markSaved()
			})
		}

		typeAtStart(opened.editor, "Body ")
		await waitFor(
			() => {
				expect(onAutosave).toHaveBeenCalledTimes(1)
			},
			{ timeout: 2000 }
		)

		if (!failed) markSaved()

		const header = opened.editor.edits.model.stories.find(story => story.kind === "header")?.index ?? -1

		return { editor: opened.editor, header, onAutosave, markSaved }
	}

	async function expectAutosaves(onAutosave: () => boolean, times: number): Promise<void> {
		await waitFor(
			() => {
				expect(onAutosave).toHaveBeenCalledTimes(times)
			},
			{ timeout: 2000 }
		)
		await act(() => new Promise(resolve => setTimeout(resolve, 400)))
		expect(onAutosave).toHaveBeenCalledTimes(times)
	}

	it("autosaves a header edited after the body was autosaved, though the header was left before the pause was over", async () => {
		const { editor, header, onAutosave } = await autosavedOnce()

		act(() => {
			expect(editor.enterStory(header, 0)).toBe(true)
			editor.dispatch(editor.state.tr.insertText("Title", 1))
			editor.exitStory()
		})
		await expectAutosaves(onAutosave, 2)
	})

	it("autosaves the track switch and the protection turned after an autosave", async () => {
		const { editor, onAutosave, markSaved } = await autosavedOnce()

		await act(async () => {
			await editor.execute({ type: "review.track", on: true })
		})
		await expectAutosaves(onAutosave, 2)
		markSaved()
		await act(async () => {
			setDocumentProtection(editor.body.session.context, editor.sessions, { edit: "comments", formatting: false })
			await Promise.resolve()
		})
		await expectAutosaves(onAutosave, 3)
	})

	it("does not try a failed autosave again for entering another story", async () => {
		const { editor, header, onAutosave } = await autosavedOnce(true)

		act(() => {
			expect(editor.enterStory(header, 0)).toBe(true)
		})
		await expectAutosaves(onAutosave, 1)
		act(() => {
			editor.exitStory()
		})
		await expectAutosaves(onAutosave, 1)
	})

	it(
		"offers the autosave setting only once it was read and online, and tells when it could not be stored",
		{ timeout: 20_000 },
		async () => {
			const autosaveItem = async (): Promise<HTMLElement> => {
				fireEvent.click(screen.getByRole("button", { name: "File" }))

				return screen.findByRole("menuitemcheckbox", { name: "Save automatically" })
			}

			hooks.settings = { authorName: null, autosave: true, loaded: false }
			await openEditor()
			expect((await autosaveItem()).getAttribute("aria-disabled")).toBe("true")
			cleanup()

			hooks.settings = { authorName: null, autosave: true, loaded: true }
			hooks.online = false
			await openEditor()
			expect((await autosaveItem()).getAttribute("aria-disabled")).toBe("true")
			cleanup()

			hooks.online = true

			const save = vi.fn(() => Promise.reject(new Error("offline")))

			hooks.saveAutosave = save
			await openEditor()

			const item = await autosaveItem()

			expect(item.getAttribute("aria-disabled")).not.toBe("true")
			fireEvent.click(item)
			await waitFor(() => {
				expect(toasts.error).toHaveBeenCalledExactlyOnceWith("The setting couldn't be saved. Try again.")
			})
			expect(save).toHaveBeenCalledExactlyOnceWith(false)
		}
	)

	it("tells which edits a save had to leave out once the file is stored, and offers their text", async () => {
		const { editor, saveRef } = await openEditor()

		typeAtStart(editor, "Edited: ")
		hooks.write = async host => {
			const written = await (
				await vi.importActual<typeof import("@/features/preview/lib/docxEditing")>("@/features/preview/lib/docxEditing")
			).writeDocx(host)

			return { ...written, locked: { count: 2, text: "my words", reverted: 0 } }
		}

		const save = saveRef.current

		if (save === null) {
			throw new Error("no save source")
		}

		const snapshot = await act(() => save())

		// Not before the upload succeeded (the overlay commits then).
		expect(toasts.warning).not.toHaveBeenCalled()
		act(() => {
			snapshot.commit()
		})
		expect(toasts.warning).toHaveBeenCalledTimes(1)
		expect(toasts.warning.mock.calls[0]?.[1]).toMatchObject({ action: { label: "Copy my changes" } })
		// None taken back here (edited while it was stored): no claim that they are back as saved.
		expect(String(toasts.warning.mock.calls[0]?.[0])).toContain("here, unsaved")
		expect(String(toasts.warning.mock.calls[0]?.[0])).not.toContain("back to that here")
	})

	it("holds autosave quietly when the writer refuses one, and says so until a save by the user", async () => {
		const onAutosave = vi.fn(() => true)
		const { editor, saveRef } = await openEditor({ onAutosave })

		typeAtStart(editor, "Edited: ")
		hooks.write = (_host, options) =>
			options?.auto === true ? Promise.reject(new DocxSaveError("content", "refused")) : Promise.reject(new Error("unused"))

		const save = saveRef.current

		if (save === null) {
			throw new Error("no save source")
		}

		const refusal: unknown = await act(() =>
			save({ auto: true }).then(
				() => null,
				(error: unknown) => error
			)
		)

		expect(refusal instanceof SaveRefusedError && refusal.silent).toBe(true)
		expect(screen.getByText(/aren't being saved automatically/)).toBeTruthy()

		// No autosave while held, however long the pause.
		onAutosave.mockClear()
		typeAtStart(editor, "More ")
		await new Promise(resolve => setTimeout(resolve, 500))
		expect(onAutosave).not.toHaveBeenCalled()

		// Undone back to the saved state: nothing to save, the hold ends; the next edit autosaves again.
		act(() => {
			while (editor.session.snapshot().dirty && editor.session.execute({ type: "history.undo" })) {
				// Undo until clean.
			}
		})
		await waitFor(() => {
			expect(screen.queryByText(/aren't being saved automatically/)).toBeNull()
		})
		typeAtStart(editor, "Again ")
		await waitFor(
			() => {
				expect(onAutosave).toHaveBeenCalledTimes(1)
			},
			{ timeout: 2000 }
		)
	})

	it("refuses a save the writer cannot make, keeping the edits and offering their text", async () => {
		const { editor, saveRef } = await openEditor()

		typeAtStart(editor, "Edited: ")
		hooks.write = () => Promise.reject(new DocxSaveError("content", "refused"))

		const save = saveRef.current

		if (save === null) {
			throw new Error("no save source")
		}

		const refusal: unknown = await act(() =>
			save().then(
				() => null,
				(error: unknown) => error
			)
		)

		expect(refusal).toBeInstanceOf(SaveRefusedError)
		expect(refusal instanceof SaveRefusedError ? refusal.action?.labelKey : undefined).toBe("previewDocxSaveRefusedCopy")
		expect(editor.sessions.some(session => session.snapshot().dirty)).toBe(true)
		// The editor is editable again.
		expect(screen.getByRole("button", { name: "Bold" }).hasAttribute("disabled")).toBe(false)
	})

	it("finds in the document from the toolbar and replaces every match in one step", async () => {
		const { editor } = await openEditor()

		typeAtStart(editor, "zebra zebra ")
		await openFindField()

		const field = await screen.findByRole("searchbox", { name: "Find" })

		fireEvent.change(field, { target: { value: "zebra" } })
		fireEvent.keyDown(field, { key: "Enter" })
		await waitFor(() => {
			expect(screen.getByRole("status").textContent).toContain("of 2")
		})

		fireEvent.click(screen.getByRole("button", { name: "Toggle replace" }))

		const replacement = screen.getByRole("textbox", { name: "Replace with" })

		fireEvent.change(replacement, { target: { value: "okapi" } })
		fireEvent.click(screen.getByRole("button", { name: "Replace all" }))
		await waitFor(() => {
			expect(editor.state.doc.textContent).toContain("okapi okapi")
		})
		expect(editor.state.doc.textContent).not.toContain("zebra")
	})

	it("pastes text the context menu's Paste read into the document (no picture in it)", async () => {
		const { editor } = await openEditor()

		hooks.clipboard = { text: "pasted words" }
		act(() => {
			editor.selectParagraph(1)
		})
		fireEvent.contextMenu(screen.getByRole("textbox", { name: "report.docx" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Paste" }))
		await waitFor(() => {
			expect(editor.state.doc.textContent).toContain("pasted words")
		})
	})

	it("offers find and replace in Home's Find menu, and Mobile view on the View tab", async () => {
		await openEditor()

		fireEvent.click(screen.getByRole("button", { name: "Find in document" }))

		await screen.findAllByRole("menuitem")

		expect(screen.getAllByRole("menuitem").map(item => item.getAttribute("aria-keyshortcuts"))).toEqual([null, null, "Control+H"])
		expect(screen.getByRole("menuitem", { name: "Find in document" })).toBeTruthy()
		expect(screen.getByRole("menuitem", { name: "Advanced find…" })).toBeTruthy()

		const replace = screen.getByRole("menuitem", { name: "Find and replace" })

		fireEvent.keyDown(replace, { key: "Escape" })
		fireEvent.click(screen.getByRole("tab", { name: "View" }))
		expect((await screen.findByRole("button", { name: "Mobile view" })).getAttribute("aria-pressed")).toBe("false")
		expect(screen.getByRole("textbox", { name: "report.docx" })).toBeTruthy()
	})

	it("takes Word's keys as the user bound them: the new key in the document, the default no longer", async () => {
		await openEditor()

		const area = screen.getByRole("textbox", { name: "report.docx" })
		const mod = isMacPlatform() ? { metaKey: true } : { ctrlKey: true }

		await act(() => setUserCombo("docx.replace", "f3"))

		try {
			// The default (Ctrl+H, Cmd+Shift+H on a Mac) is free again; F3 opens Find and Replace.
			fireEvent.keyDown(area, { key: "H", code: "KeyH", ...mod, shiftKey: isMacPlatform() })
			expect(screen.queryByRole("textbox", { name: "Replace with" })).toBeNull()
			fireEvent.keyDown(area, { key: "F3", code: "F3" })
			expect(await screen.findByRole("textbox", { name: "Replace with" })).toBeTruthy()
		} finally {
			await act(() => clearUserCombo("docx.replace"))
		}
	})

	it("zooms the pages with Mod+= and Mod+-, and back to 100% with Mod+0, keeping the browser's zoom out", async () => {
		await openEditor()

		const area = screen.getByRole("textbox", { name: "report.docx" })
		const mod = isMacPlatform() ? { metaKey: true } : { ctrlKey: true }
		const shown = (): string[] => screen.getAllByText(/^\d+%$/u).map(element => element.textContent)

		expect(fireEvent.keyDown(area, { key: "0", code: "Digit0", ...mod })).toBe(false)
		await waitFor(() => {
			expect(shown()).toContain("100%")
		})
		expect(fireEvent.keyDown(area, { key: "=", code: "Equal", ...mod })).toBe(false)
		await waitFor(() => {
			expect(shown()).toContain("110%")
		})
		fireEvent.keyDown(area, { key: "-", code: "Minus", ...mod })
		fireEvent.keyDown(area, { key: "-", code: "Minus", ...mod })
		await waitFor(() => {
			expect(shown()).toContain("90%")
		})
	})

	it("gives the document focus with Escape on a ribbon control, keeping the key from closing the preview", async () => {
		await openEditor()

		const tab = screen.getByRole("tab", { name: "View" })

		act(() => {
			tab.focus()
		})
		// Taken (prevented): the preview overlay closes only on an Escape nothing took.
		expect(fireEvent.keyDown(tab, { key: "Escape" })).toBe(false)
		await waitFor(() => {
			expect(screen.getByRole("textbox", { name: "report.docx" }).contains(document.activeElement)).toBe(true)
		})

		// A button (ahead of its tooltip, which would otherwise take the key) and a field (after it had the key).
		for (const control of [screen.getByRole("button", { name: /^Bold/u }), screen.getByRole("combobox", { name: /^Font size/u })]) {
			act(() => {
				control.focus()
			})
			expect(fireEvent.keyDown(control, { key: "Escape" })).toBe(false)
			await waitFor(() => {
				expect(screen.getByRole("textbox", { name: "report.docx" }).contains(document.activeElement)).toBe(true)
			})
		}
	})

	it("moves between the document and the ribbon with F6 and Shift+F6, landing on the File menu", async () => {
		await openEditor()

		const area = screen.getByRole("textbox", { name: "report.docx" })

		act(() => {
			area.focus()
		})
		fireEvent.keyDown(area, { key: "F6" })
		expect(document.activeElement?.textContent).toBe("File")
		fireEvent.keyDown(document.activeElement ?? area, { key: "F6", shiftKey: true })
		await waitFor(() => {
			expect(screen.getByRole("textbox", { name: "report.docx" }).contains(document.activeElement)).toBe(true)
		})
	})

	it("keeps F6 in a dialog over the editor, whose keys bubble to it through React", async () => {
		await openEditor()
		fireEvent.click(screen.getByRole("tab", { name: "Insert" }))
		fireEvent.click(await screen.findByRole("button", { name: /^Link/u }))

		const field = within(await screen.findByRole("dialog")).getAllByRole("textbox")[0]

		if (field === undefined) throw new Error("no field in the dialog")

		act(() => {
			field.focus()
		})
		expect(fireEvent.keyDown(field, { key: "F6" })).toBe(true)
		expect(document.activeElement).toBe(field)
	})

	it("shows the Table tab while the caret is in a table, and the context menu offers its rows and columns", async () => {
		const { editor } = await openEditor()

		expect(screen.queryByRole("tab", { name: "Table" })).toBeNull()
		// The insert settles later (its layout): the table must be there before the caret or a menu asks about it.
		await act(async () => {
			editor.selectParagraph(1)
			await editor.execute({ type: "table.insert", rows: 2, cols: 3 })
		})
		act(() => {
			let inside = -1

			editor.state.doc.descendants((node, pos) => {
				if (inside < 0 && node.type.name === "table_cell") {
					inside = pos + 2
				}

				return inside < 0
			})
			editor.select({ pos: inside, affinity: 1, page: 0, line: 0, atom: false })
		})

		fireEvent.click(await screen.findByRole("tab", { name: "Table" }))
		fireEvent.click(await screen.findByRole("button", { name: "Insert row below" }))
		await waitFor(() => {
			expect(editor.snapshot().context.table?.rows).toBe(3)
		})

		fireEvent.contextMenu(screen.getByRole("textbox", { name: "report.docx" }))
		expect(await screen.findByRole("menuitem", { name: "Insert column right" })).toBeTruthy()
		fireEvent.click(screen.getByRole("menuitem", { name: "Delete table" }))
		await waitFor(() => {
			expect(editor.snapshot().context.table).toBeNull()
		})
		expect(screen.queryByRole("tab", { name: "Table" })).toBeNull()
		// Its tab gone, the ribbon shows Home again.
		expect(screen.getByRole("tab", { name: "Home" }).getAttribute("aria-selected")).toBe("true")
	})

	it("edits a header with the chip's toggles, and Close goes back to the body", async () => {
		const { editor } = await openEditor()

		act(() => {
			void editor.execute({ type: "header.edit" })
		})

		// One section: the chip says only which header it is.
		const chip = await screen.findByRole("group", { name: "Header" })

		expect(editor.snapshot().context.story.kind).toBe("header")
		fireEvent.click(screen.getByRole("button", { name: "Header and footer options" }))
		fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Different first page" }))
		await waitFor(() => {
			expect(editor.snapshot().context.story.header?.differentFirst).toBe(true)
		})
		fireEvent.click(screen.getByRole("button", { name: "Close header" }))
		await waitFor(() => {
			expect(chip.isConnected).toBe(false)
		})
		expect(editor.snapshot().context.story.kind).toBe("body")
	})

	it("sets up the pages from the Layout tab's dialog, prefilled with the section's", async () => {
		const { editor } = await openEditor()
		const execute = vi.spyOn(editor, "execute")

		fireEvent.click(screen.getByRole("tab", { name: "Layout" }))
		fireEvent.click(await screen.findByRole("button", { name: "Page setup…" }))

		const top = await screen.findByRole("textbox", { name: "Top (in)" })

		expect((top as HTMLInputElement).value).toBe("1")
		fireEvent.change(top, { target: { value: "0.5" } })
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		await waitFor(() => {
			expect(execute).toHaveBeenCalledWith({
				type: "page.setup",
				margins: { top: 720, bottom: 1440, left: 1440, right: 1440 },
				scope: "section"
			})
		})
		expect(screen.queryByRole("dialog")).toBeNull()
	})

	it("runs commands that change nothing while the file cannot be saved", async () => {
		const { editor } = await openEditor({ writable: false })

		fireEvent.click(screen.getByRole("tab", { name: "View" }))
		fireEvent.click(await screen.findByRole("button", { name: "Show field codes" }))
		await waitFor(() => {
			expect(editor.fieldCodes).toBe(true)
		})
	})

	it("tells when a command that settles later fails", async () => {
		const { editor } = await openEditor()

		vi.spyOn(editor, "execute").mockReturnValueOnce(Promise.reject(new Error("no")))
		fireEvent.click(screen.getByRole("button", { name: "Bold" }))
		await waitFor(() => {
			expect(toasts.error).toHaveBeenCalledWith("That change couldn't be made.")
		})
	})

	it("paints the next selection made in the document with the format painter, once", async () => {
		const { editor } = await openEditor()
		const execute = vi.spyOn(editor, "execute")

		act(() => {
			editor.selectParagraph(1)
		})
		fireEvent.click(screen.getByRole("button", { name: "Format painter" }), { detail: 1 })
		await waitFor(() => {
			expect(editor.painter).toBeDefined()
		})
		expect(screen.getByRole("button", { name: "Format painter" }).getAttribute("aria-pressed")).toBe("true")
		// A right click's release opens the context menu: it paints nothing.
		fireEvent.pointerUp(screen.getByRole("textbox", { name: "report.docx" }), { isPrimary: true, button: 2 })
		await new Promise(resolve => setTimeout(resolve, 20))
		expect(execute).not.toHaveBeenCalledWith({ type: "format.paste" })
		fireEvent.pointerUp(screen.getByRole("textbox", { name: "report.docx" }), { isPrimary: true, button: 0 })
		await waitFor(() => {
			expect(execute).toHaveBeenCalledWith({ type: "format.paste" })
		})
		await waitFor(() => {
			expect(editor.painter).toBeUndefined()
		})
	})

	it("offers the markup modes once changes are tracked in a document that had none", async () => {
		hooks.settings = { authorName: "Ann", autosave: true, loaded: true }

		const { editor } = await openEditor()

		fireEvent.click(await screen.findByRole("tab", { name: "Review" }))
		expect(await screen.findByRole("button", { name: "Track changes" })).toBeTruthy()
		expect(screen.queryByRole("button", { name: "Markup" })).toBeNull()
		act(() => {
			void editor.execute({ type: "review.track", on: true })
		})
		await waitFor(() => {
			expect(editor.snapshot().review.tracking).toBe(true)
		})
		fireEvent.click(await screen.findByRole("button", { name: "Markup" }))
		expect(await screen.findByRole("menuitemradio", { name: "All markup" })).toBeTruthy()
	})

	it("opens a dropdown control's entries at the caret with Alt+Down and chooses one from the keyboard", async () => {
		const { editor } = await openEditor()

		act(() => {
			editor.selectParagraph(1)
			editor.select({ pos: editor.selection().to, affinity: 1, page: 0, line: 0, atom: false })
			void editor.execute({ type: "control.insert", kind: "dropDownList", items: [{ text: "Plum", value: "plum" }] })
		})
		await waitFor(() => {
			expect(editor.snapshot().context.control?.type).toBe("dropDownList")
		})
		fireEvent.keyDown(screen.getByRole("textbox", { name: "report.docx" }), { key: "ArrowDown", altKey: true })

		const list = await screen.findByRole("listbox", { name: "Items" })

		await waitFor(() => {
			expect(document.activeElement).toBe(list)
		})
		fireEvent.keyDown(list, { key: "End" })
		fireEvent.keyDown(list, { key: "Enter" })
		await waitFor(() => {
			expect(editor.snapshot().context.control?.value).toBe("plum")
		})
		expect(editor.state.doc.textContent).toContain("Plum")
	})

	it("keeps the split dialog open and says why when the table refuses the split", async () => {
		const { editor } = await openEditor()

		// The insert settles later (its layout): the table must be there before the caret or a menu asks about it.
		await act(async () => {
			editor.selectParagraph(1)
			await editor.execute({ type: "table.insert", rows: 1, cols: 1 })
		})
		// The view knows the caret is in a table once its Table tab shows: only then does the context menu offer cells.
		await screen.findByRole("tab", { name: "Table" })
		vi.spyOn(editor, "execute").mockReturnValue(false)
		fireEvent.contextMenu(screen.getByRole("textbox", { name: "report.docx" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Split cells…" }))
		fireEvent.click(await screen.findByRole("button", { name: "Split" }))
		expect((await screen.findByRole("alert")).textContent).toBe("This cell can't be split into that many rows and columns.")
		expect(screen.getByRole("dialog", { name: "Split cells" })).toBeTruthy()
	})

	it("adds up Ctrl+wheel zoom steps that arrive before the next render", async () => {
		await openEditor()

		const zoomOf = (): number =>
			Number(/(\d+)%/.exec(screen.getByRole("button", { name: /^Zoom level, \d+%$/ }).getAttribute("aria-label") ?? "")?.[1])
		const start = zoomOf()
		const surface = screen.getByRole("textbox", { name: "report.docx" }).closest("[data-preview-surface]")

		if (surface === null) {
			throw new Error("no surface")
		}

		act(() => {
			for (let k = 0; k < 2; k++) {
				const wheel = createEvent.wheel(surface, { deltaY: -100 })

				// happy-dom's WheelEvent leaves modifier keys out of its init.
				Object.defineProperty(wheel, "ctrlKey", { value: true })
				surface.dispatchEvent(wheel)
			}
		})
		// 0.15 per step.
		expect(Math.abs(zoomOf() - (start + 30))).toBeLessThanOrEqual(1)
	})

	it("leaves the pages' zoom alone for a Ctrl+wheel in Mobile view, which has none", async () => {
		await openEditor()
		fireEvent.click(screen.getByRole("tab", { name: "View" }))

		// The status bar's zoom, and the View tab's.
		const zoomOf = (): (string | null)[] =>
			screen.getAllByRole("button", { name: /^Zoom level, \d+%$/ }).map(button => button.getAttribute("aria-label"))
		const start = zoomOf()

		fireEvent.click(await screen.findByRole("button", { name: "Mobile view" }))
		await waitFor(() => {
			expect(screen.getByRole("button", { name: "Mobile view" }).getAttribute("aria-pressed")).toBe("true")
		})

		const surface = screen.getByRole("textbox", { name: "report.docx" }).closest("[data-preview-surface]")

		if (surface === null) {
			throw new Error("no surface")
		}

		const wheel = createEvent.wheel(surface, { deltaY: -200, cancelable: true })

		Object.defineProperty(wheel, "ctrlKey", { value: true })
		act(() => {
			surface.dispatchEvent(wheel)
		})
		// The browser does not zoom the app either.
		expect(wheel.defaultPrevented).toBe(true)
		fireEvent.click(screen.getByRole("button", { name: "Mobile view" }))
		await waitFor(() => {
			expect(screen.getByRole("button", { name: "Mobile view" }).getAttribute("aria-pressed")).toBe("false")
		})
		expect(zoomOf()).toEqual(start)
	})

	it("seeds Find with a short selection and keeps the last search once closed", async () => {
		const { editor } = await openEditor()

		typeAtStart(editor, "zebra zebra ")
		selectWord(editor, "zebra")
		await openFindField()
		expect((await screen.findByRole<HTMLInputElement>("searchbox", { name: "Find" })).value).toBe("zebra")
		await waitFor(() => {
			expect(screen.getByRole("status").textContent).toContain("of 2")
		})
		fireEvent.keyDown(screen.getByRole("searchbox", { name: "Find" }), { key: "Escape" })
		await waitFor(() => {
			expect(screen.queryByRole("searchbox", { name: "Find" })).toBeNull()
		})
		act(() => {
			const head = editor.state.selection.head

			editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, head)))
		})
		await openFindField()
		expect((await screen.findByRole<HTMLInputElement>("searchbox", { name: "Find" })).value).toBe("zebra")
	})

	it("finds and replaces in the body while the caret is in a header, going back to the body to show a match", async () => {
		const { editor } = await openEditor()

		typeAtStart(editor, "zebra zebra ")
		act(() => {
			void editor.execute({ type: "header.edit" })
		})
		await screen.findByRole("group", { name: "Header" })
		await openFindField()

		const field = await screen.findByRole("searchbox", { name: "Find" })

		fireEvent.change(field, { target: { value: "zebra" } })
		fireEvent.keyDown(field, { key: "Enter" })
		await waitFor(() => {
			expect(screen.getByRole("status").textContent).toContain("of 2")
		})
		await waitFor(() => {
			expect(editor.snapshot().context.story.kind).toBe("body")
		})
		expect(editor.state.doc.textBetween(editor.state.selection.from, editor.state.selection.to)).toBe("zebra")

		act(() => {
			void editor.execute({ type: "header.edit" })
		})
		expect(editor.snapshot().context.story.kind).toBe("header")
		fireEvent.click(screen.getByRole("button", { name: "Toggle replace" }))
		fireEvent.change(screen.getByRole("textbox", { name: "Replace with" }), { target: { value: "okapi" } })
		fireEvent.click(screen.getByRole("button", { name: "Replace all" }))
		await waitFor(() => {
			expect(editor.body.session.state.doc.textContent).toContain("okapi okapi")
		})
	})

	it("finds in headers too (Word's Search: All), entering the header to show its match, and replaces there", async () => {
		const { editor } = await openEditor()

		typeAtStart(editor, "zebra zebra ")
		act(() => {
			void editor.execute({ type: "header.edit" })
		})
		await screen.findByRole("group", { name: "Header" })
		act(() => {
			editor.dispatch(editor.state.tr.insertText("zebra", 1))
			editor.exitStory()
		})
		await openFindField()

		const field = await screen.findByRole("searchbox", { name: "Find" })

		fireEvent.change(field, { target: { value: "zebra" } })
		await waitFor(() => {
			expect(screen.getByRole("status").textContent).toContain("of 3")
		})

		for (let step = 0; step < 3 && editor.snapshot().context.story.kind !== "header"; step++) {
			fireEvent.keyDown(field, { key: "Enter" })
		}

		expect(editor.snapshot().context.story.kind).toBe("header")
		expect(editor.state.doc.textBetween(editor.state.selection.from, editor.state.selection.to)).toBe("zebra")

		fireEvent.click(screen.getByRole("button", { name: "Toggle replace" }))
		fireEvent.change(screen.getByRole("textbox", { name: "Replace with" }), { target: { value: "okapi" } })
		fireEvent.click(screen.getByRole("button", { name: "Replace all" }))
		await waitFor(() => {
			expect(editor.body.session.state.doc.textContent).toContain("okapi okapi")
		})
		expect(editor.state.doc.textContent).toBe("okapi")
	})

	it("checks spelling in a header and suggests from its context menu, as in the body", async () => {
		hooks.misspelled = "qzxv"

		const { editor } = await openEditor()

		act(() => {
			void editor.execute({ type: "header.edit" })
		})
		await screen.findByRole("group", { name: "Header" })
		act(() => {
			editor.dispatch(editor.state.tr.insertText("qzxv ", 1))
		})
		selectWord(editor, "qzxv")
		// Spelling checks once typing pauses (300 ms).
		await act(() => new Promise(resolve => setTimeout(resolve, 600)))
		fireEvent.contextMenu(screen.getByRole("textbox", { name: "report.docx" }))
		expect(await screen.findByRole("menuitem", { name: "Ignore all" })).toBeTruthy()
		expect(editor.snapshot().context.story.kind).toBe("header")
	})

	it("checks no spelling while the user turned it off", async () => {
		hooks.misspelled = "qzxv"
		hooks.settings = { authorName: null, autosave: true, loaded: true, spellCheck: false }

		const { editor } = await openEditor()

		act(() => {
			editor.dispatch(editor.state.tr.insertText("qzxv ", 1))
		})
		selectWord(editor, "qzxv")
		await act(() => new Promise(resolve => setTimeout(resolve, 600)))
		fireEvent.contextMenu(screen.getByRole("textbox", { name: "report.docx" }))
		expect(await screen.findByRole("menuitem", { name: "Paste" })).toBeTruthy()
		expect(screen.queryByRole("menuitem", { name: "Ignore all" })).toBeNull()
	})

	it("opens a hyperlink from the context menu: a web link in a new tab, a bookmark's at its place", async () => {
		const open = vi.spyOn(window, "open").mockReturnValue(null)
		const { editor } = await openEditor()

		act(() => {
			editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1)))
			void editor.execute({ type: "bookmark.add", name: "Results" })
		})
		act(() => {
			const end = editor.state.doc.content.size - 1

			editor.dispatch(editor.state.tr.setSelection(TextSelection.near(editor.state.doc.resolve(end), -1)))
			void editor.execute({ type: "link.set", target: "https://example.com/", text: "site" })
			void editor.execute({ type: "link.set", anchor: "Results", text: "jump" })
		})
		// The menu opens where the caret is (nothing is laid out on screen here).
		vi.spyOn(editor, "hitTest").mockReturnValue(undefined)

		const followAt = async (word: string): Promise<void> => {
			selectWord(editor, word)
			act(() => {
				const from = editor.state.selection.from + 1

				editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from)))
			})
			fireEvent.contextMenu(screen.getByRole("textbox", { name: "report.docx", hidden: true }))
			fireEvent.click(await screen.findByRole("menuitem", { name: /^Open link/ }))
		}

		await followAt("site")
		expect(open).toHaveBeenCalledWith("https://example.com/", "_blank", "noopener,noreferrer")

		const target = docxBookmarkStart(editor, "Results")

		expect(target).toBeDefined()
		await followAt("jump")
		expect(editor.state.selection.from).toBe(target)
		expect(editor.state.selection.empty).toBe(true)

		// Ctrl+Click on a link follows it and places no caret; a plain click does not follow it.
		const site = findInStory(editor.state.doc, "site")[0]?.from ?? -1

		vi.spyOn(editor, "hitTest").mockReturnValue({ pos: site + 1, affinity: 1, page: 0, line: 0, atom: false })
		open.mockClear()

		const pages = screen.getByRole("textbox", { name: "report.docx" })

		fireEvent.pointerDown(pages, { button: 0, ctrlKey: false, metaKey: false })
		expect(open).not.toHaveBeenCalled()
		fireEvent.pointerDown(pages, { button: 0, ctrlKey: !isMacPlatform(), metaKey: isMacPlatform() })
		expect(open).toHaveBeenCalledWith("https://example.com/", "_blank", "noopener,noreferrer")
		expect(editor.state.selection.from).toBe(target)
		open.mockRestore()
	})

	it("counts matches in the locale's numbers, past the most a find shows", () => {
		expect(i18n.t("preview:previewDocxFindCountCapped", { current: 1234, total: 10_000 })).toBe("1,234/10,000+")
		expect(i18n.t("preview:previewDocxFindStatus", { current: 3, total: 1500 })).toBe("Match 3 of 1,500")
	})
})

describe("DocxEditView, an editor that could not open", () => {
	function failingEditor(): { reject: (error: Error) => void } {
		let reject: (error: Error) => void = () => undefined

		hooks.editor = new Promise<PagedEditor>((_resolve, fail) => {
			reject = fail
		})
		// Not a test failure: the editor's own handler takes the rejection.
		hooks.editor.catch(() => undefined)

		return { reject }
	}

	function renderEditView() {
		return render(
			<DocxEditView
				bytes={BYTES}
				alt="report.docx"
				writable
				renamed={false}
				onDirtyChange={vi.fn()}
				saveRef={{ current: null }}
				onAutosave={() => true}
				viewer={() => <div>viewer</div>}
			/>
		)
	}

	it("falls back to the read-only viewer and logs why when the editor's build fails on a document the viewer laid out", async () => {
		const { reject } = failingEditor()

		renderEditView()
		await act(() => new Promise(resolve => setTimeout(resolve, 50)))
		expect(screen.queryByText("viewer")).toBeNull()

		await act(async () => {
			reject(new Error("edit context"))
			await new Promise(resolve => setTimeout(resolve, 0))
		})

		expect(await screen.findByText("viewer")).toBeTruthy()
		expect(screen.queryByRole("textbox", { name: "report.docx" })).toBeNull()
		expect(log.error).toHaveBeenCalledTimes(1)
		expect(log.error).toHaveBeenCalledWith("docx", "editor could not open", expect.any(Error))
	})

	it("says nothing of an editor rejected after the view closed", async () => {
		const { reject } = failingEditor()
		const view = renderEditView()

		view.unmount()
		await act(async () => {
			reject(new Error("closed"))
			await new Promise(resolve => setTimeout(resolve, 0))
		})

		expect(log.error).not.toHaveBeenCalled()
	})
})

describe("DocxEditView, the Navigation pane's search beside the document", () => {
	const pane = (): HTMLElement => screen.getByRole("complementary", { name: "Navigation" })
	const caret = (editor: PagedEditor): [number, number] => [editor.state.selection.from, editor.state.selection.to]

	async function searchInPane(query: string): Promise<HTMLElement> {
		fireEvent.keyDown(screen.getByRole("textbox", { name: "report.docx" }), { key: "f", code: "KeyF", ctrlKey: true, metaKey: true })

		const search = await within(pane()).findByRole("searchbox", { name: "Search document" })

		fireEvent.change(search, { target: { value: query } })

		return search
	}

	// The caret in the body, away from any match.
	function placeCaret(editor: PagedEditor, pos: number): void {
		act(() => {
			editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, pos)))
		})
	}

	// Typed at the caret (over the selection), one character at a time.
	async function typeAtCaret(editor: PagedEditor, text: string): Promise<void> {
		for (const char of text) {
			await act(async () => {
				editor.dispatch(editor.state.tr.insertText(char))
				await new Promise(resolve => setTimeout(resolve, 0))
			})
		}
	}

	it("does not select the word typed that a search did not find", async () => {
		const { editor } = await openEditor()

		await searchInPane("Quux")
		await waitFor(() => {
			expect(within(pane()).getByRole("status").textContent).toBe("No matches")
		})
		placeCaret(editor, 1)
		await typeAtCaret(editor, "Quux and")
		expect(editor.state.selection.empty).toBe(true)
		expect(editor.state.doc.textContent.startsWith("Quux and")).toBe(true)
		// Found and listed all the same.
		expect(within(pane()).getByRole("status").textContent).toContain("of 1")

		// The next search shows its first match.
		fireEvent.change(within(pane()).getByRole("searchbox", { name: "Search document" }), { target: { value: "dolor" } })
		await waitFor(() => {
			expect(editor.state.doc.textBetween(...caret(editor))).toBe("dolor")
		})
	})

	it("keeps the caret when the pane opens from the View tab with the last search", async () => {
		const { editor } = await openEditor()

		fireEvent.click(screen.getByRole("tab", { name: "View" }))
		await searchInPane("dolor")
		await waitFor(() => {
			expect(editor.state.doc.textBetween(...caret(editor))).toBe("dolor")
		})
		fireEvent.click(within(pane()).getByRole("button", { name: "Close navigation pane" }))
		placeCaret(editor, 1)
		fireEvent.click(await screen.findByRole("button", { name: "Navigation pane" }))
		await waitFor(() => {
			expect(within(pane()).getByRole("status").textContent).toMatch(/^Result 1 of/u)
		})
		await act(() => new Promise(resolve => setTimeout(resolve, 50)))
		expect(caret(editor)).toEqual([1, 1])
	})

	it("keeps the caret when the pane opens from the View tab after the find bar closed, which shows its match again", async () => {
		const { editor } = await openEditor()
		const findField = async (): Promise<HTMLElement> => {
			fireEvent.click(screen.getByRole("tab", { name: "Home" }))
			await openFindField()

			return screen.findByRole("searchbox", { name: "Find" })
		}
		const field = await findField()

		fireEvent.change(field, { target: { value: "dolor" } })
		await waitFor(() => {
			expect(editor.state.doc.textBetween(...caret(editor))).toBe("dolor")
		})
		fireEvent.keyDown(field, { key: "Escape" })
		await waitFor(() => {
			expect(screen.queryByRole("searchbox", { name: "Find" })).toBeNull()
		})
		placeCaret(editor, 1)
		await findField()
		await waitFor(() => {
			expect(editor.state.doc.textBetween(...caret(editor))).toBe("dolor")
		})
		fireEvent.keyDown(screen.getByRole("searchbox", { name: "Find" }), { key: "Escape" })
		await waitFor(() => {
			expect(screen.queryByRole("searchbox", { name: "Find" })).toBeNull()
		})
		placeCaret(editor, 1)
		fireEvent.click(screen.getByRole("tab", { name: "View" }))
		fireEvent.click(await screen.findByRole("button", { name: "Navigation pane" }))
		await waitFor(() => {
			expect(within(pane()).getByRole("status").textContent).toMatch(/^Result 1 of/u)
		})
		await act(() => new Promise(resolve => setTimeout(resolve, 50)))
		expect(caret(editor)).toEqual([1, 1])
	})

	it("keeps a selection the last search's syntax has no query for, and the last search", async () => {
		const { editor } = await openEditor()

		await openFindField()
		await act(async () => {
			fireEvent.click(await screen.findByRole("button", { name: "Search options" }))
			await Promise.resolve()
		})
		fireEvent.click(await screen.findByRole("menuitemradio", { name: "Regular expressions" }))
		fireEvent.change(await screen.findByRole("searchbox", { name: "Find" }), { target: { value: "dolor" } })
		await waitFor(() => {
			expect(editor.state.doc.textBetween(...caret(editor))).toBe("dolor")
		})

		// A footnote's mark in the middle of the selection.
		const at = editor.state.selection.to

		placeCaret(editor, at)
		await act(() => editor.execute({ type: "note.insertFootnote" }))
		act(() => {
			editor.exitStory()
			editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, at - 2, at + 3)))
		})
		expect(findSeed(editor)).toBeDefined()

		for (const key of ["f", "h"]) {
			fireEvent.keyDown(screen.getByRole("textbox", { name: "report.docx" }), {
				key,
				code: key === "f" ? "KeyF" : "KeyH",
				...(key === "h" && isMacPlatform() ? { shiftKey: true } : {}),
				...(isMacPlatform() ? { metaKey: true } : { ctrlKey: true })
			})
			await act(() => new Promise(resolve => setTimeout(resolve, 50)))
			expect(caret(editor)).toEqual([at - 2, at + 3])
		}

		expect(screen.getByRole<HTMLInputElement>("searchbox", { name: "Find" }).value).toBe("dolor")
	})

	it("steps to and replaces only a match shown, after the pane opened from the View tab with the last search", async () => {
		const { editor } = await openEditor()
		const matchFrom = editor.state.selection.from

		typeAtStart(editor, "zebra one zebra two zebra ")
		placeCaret(editor, matchFrom)

		const reopen = async (pos: number): Promise<void> => {
			fireEvent.click(within(pane()).getByRole("button", { name: "Close navigation pane" }))
			placeCaret(editor, pos)
			fireEvent.click(screen.getByRole("tab", { name: "View" }))
			fireEvent.click(await screen.findByRole("button", { name: "Navigation pane" }))
			await waitFor(() => {
				expect(within(pane()).getByRole("status").textContent).toContain("of 3")
			})
			expect(caret(editor)).toEqual([pos, pos])
		}
		const search = await searchInPane("zebra")

		await waitFor(() => {
			expect(editor.state.doc.textBetween(...caret(editor))).toBe("zebra")
		})

		const [first] = caret(editor)

		fireEvent.keyDown(search, { key: "Enter" })
		expect(caret(editor)).toEqual([first + 10, first + 15])

		// Listed from the caret, not from the match stepped to before.
		await reopen(first)
		expect(within(pane()).getByRole("status").textContent).toMatch(/^Result 1 of/u)
		fireEvent.keyDown(within(pane()).getByRole("searchbox", { name: "Search document" }), { key: "Enter" })
		expect(caret(editor)).toEqual([first, first + 5])
		fireEvent.keyDown(within(pane()).getByRole("searchbox", { name: "Search document" }), { key: "Enter" })
		expect(caret(editor)).toEqual([first + 10, first + 15])

		await reopen(first)
		fireEvent.keyDown(screen.getByRole("textbox", { name: "report.docx" }), { key: "h", code: "KeyH", ctrlKey: true })

		const replacement = await screen.findByRole("textbox", { name: "Replace with" })
		const replaceOne = (): void => {
			fireEvent.click(screen.getByRole("button", { name: "Replace" }))
		}

		fireEvent.change(replacement, { target: { value: "okapi" } })
		replaceOne()
		expect(caret(editor)).toEqual([first, first + 5])
		expect(editor.state.doc.textContent).not.toContain("okapi")
		replaceOne()
		expect(editor.state.doc.textContent).toContain("okapi one zebra two zebra")
		expect(caret(editor)).toEqual([first + 10, first + 15])
	})

	// The pane and the find bar both open, the bar searching for `query`.
	async function searchInBoth(query: string): Promise<HTMLElement> {
		await searchInPane("")
		await openFindField()

		const field = await screen.findByRole("searchbox", { name: "Find" })

		fireEvent.change(field, { target: { value: query } })

		return field
	}

	it.each(["pane", "find bar"])("keeps the caret when the %s closes while the other goes on searching", async closed => {
		const { editor } = await openEditor()
		const close = (field: HTMLElement): void => {
			if (closed === "pane") fireEvent.click(within(pane()).getByRole("button", { name: "Close navigation pane" }))
			else fireEvent.keyDown(field, { key: "Escape" })
		}
		const field = await searchInBoth("Quux")

		await waitFor(() => {
			expect(within(pane()).getByRole("status").textContent).toBe("No matches")
		})
		placeCaret(editor, 1)
		await typeAtCaret(editor, "Quux and")
		close(field)
		await waitFor(() => {
			expect(screen.getAllByRole("searchbox")).toHaveLength(1)
		})
		await act(() => new Promise(resolve => setTimeout(resolve, 50)))
		expect(caret(editor)).toEqual([9, 9])
	})

	it.each([
		{ edited: false, shown: "selects" },
		{ edited: true, shown: "does not select" }
	])("$shown a match on a page laid out after the search (document edited meanwhile: $edited)", async ({ edited }) => {
		const { editor } = await openEditor({ bytes: HEADER_BYTES })
		const all = editor.searchStories()
		const other = all.find((story, k) => k > 0 && story.doc.textContent.trim().length > 0)

		if (other === undefined) throw new Error("no story beside the body")

		// The body only, until its pages are laid out.
		let settled = false
		const listed = vi.spyOn(editor, "searchStories")
		const body = { list: all.slice(0, 1) }

		vi.spyOn(editor, "settled", "get").mockImplementation(() => settled)
		listed.mockImplementation(() => {
			const doc = editor.body.session.state.doc

			if (body.list[0]?.doc !== doc) body.list = [{ story: editor.body.session.story.story.index, doc }]

			return body.list
		})

		const text = other.doc.textContent.trim()

		await searchInPane(text)
		await waitFor(() => {
			expect(within(pane()).getByRole("status").textContent).toBe("No matches")
		})
		placeCaret(editor, 1)

		if (edited) await typeAtCaret(editor, "x")

		settled = true

		const whole = [body.list[0] ?? all[0], other].filter(story => story !== undefined)

		listed.mockImplementation(() => whole)
		placeCaret(editor, 2)
		await waitFor(() => {
			expect(within(pane()).getByRole("status").textContent).toContain("of 1")
		})
		await act(() => new Promise(resolve => setTimeout(resolve, 50)))

		if (edited) {
			expect(editor.activeStory).toBe(editor.body.session.story.story.index)
			expect(caret(editor)).toEqual([2, 2])
		} else {
			expect(editor.activeStory).toBe(other.story)
			expect(editor.state.doc.textBetween(...caret(editor))).toBe(text)
		}
	})
})

describe("DocxEditView, keys pressed outside the document", () => {
	it("seeds Find with the selection when its key is pressed on a ribbon control", async () => {
		const { editor } = await openEditor()

		typeAtStart(editor, "zebra zebra ")
		selectWord(editor, "zebra")

		const bold = screen.getByRole("button", { name: "Bold" })

		bold.focus()
		fireEvent.keyDown(bold, { key: "f", code: "KeyF", ...(isMacPlatform() ? { metaKey: true } : { ctrlKey: true }) })

		const navigation = await screen.findByRole("complementary", { name: "Navigation" })

		expect((await within(navigation).findByRole<HTMLInputElement>("searchbox", { name: "Search document" })).value).toBe("zebra")
	})
})

describe("DocxEditView, autosave held for a save by the user", () => {
	async function holdAutosave(): Promise<void> {
		const { editor, saveRef } = await openEditor()

		typeAtStart(editor, "Edited: ")
		hooks.write = () => Promise.reject(new DocxSaveError("content", "refused"))

		const save = saveRef.current

		if (save === null) {
			throw new Error("no save source")
		}

		await act(() => save().catch(() => undefined))
	}

	it("names the Save key as the user bound it", async () => {
		await act(() => setUserCombo("preview.save", "mod+shift+s"))

		try {
			await holdAutosave()

			const chord = parseCombo("mod+shift+s")[0]

			if (chord === undefined) {
				throw new Error("no chord")
			}

			expect(
				await screen.findByText(
					`Changes aren't being saved automatically: this document needs a save by you. Press ${chordText(chord)} to save.`
				)
			).toBeTruthy()
		} finally {
			await act(() => clearUserCombo("preview.save"))
		}
	})

	it("points to the Save button when Save has no key", async () => {
		await act(() => unbindAction("preview.save"))

		try {
			await holdAutosave()

			expect(
				await screen.findByText(
					"Changes aren't being saved automatically: this document needs a save by you. Use the Save button to save."
				)
			).toBeTruthy()
		} finally {
			await act(() => clearUserCombo("preview.save"))
		}
	})
})
