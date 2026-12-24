import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { bytesSource } from "@filen/office/core/opc"
import { PageGraphic, buildDocxModel, openDocxPackage } from "@filen/office/core/docx"
import { DocxEditorSession, docxSchema, openDocxEditContext } from "@filen/office/core/docx/edit"
import { TextSelection } from "prosemirror-state"
import type { ResolvedRunProps } from "@filen/office/core/docx"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import type { DocxObjectPress } from "@filen/office/react/docx/editor"
import { MacroBridgeRefusal } from "@/features/office/macros/bridge"
import { macroTriggerHidden } from "@/features/office/macros/runController"
import { preview } from "@/locales/en/preview"
import {
	DocxMacroHost,
	DocxMacroSource,
	docxMacroButtonPress,
	macroButtonReference,
	type DocxMacroHostHooks
} from "@/features/preview/lib/docxMacroHost"

// The Word editor's side of macro runs: one transaction per run on the main story, committed as one undo step;
// autosave held and the chrome inert through the controller's hooks; [Keep changes] through the user's save; and the
// MACROBUTTON double click as the only trigger, refused on hidden or invisible fields.

vi.mock("@/lib/log", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

const PLAIN = new Uint8Array(readFileSync(join(process.cwd(), "../filen-office/src/tests/fixtures/01-plain.docx")))
const signal = new AbortController().signal

async function openSession(): Promise<DocxEditorSession> {
	const opened = await openDocxPackage(bytesSource(PLAIN))

	if (!opened.ok) {
		throw new Error(opened.reason)
	}

	return new DocxEditorSession(await openDocxEditContext(opened.package, await buildDocxModel(opened.package)))
}

function textOf(session: DocxEditorSession): string {
	const doc = session.state.doc

	return doc.textBetween(0, doc.content.size, "\n", "")
}

// The parts of a paged editor the host reads.
function fakeEditor(session: DocxEditorSession, activeStory = session.story.story.index): PagedEditor {
	return {
		body: { session },
		sessions: [session],
		activeStory,
		state: session.state
	} as unknown as PagedEditor
}

function hooks(
	overrides: Partial<DocxMacroHostHooks> = {}
): DocxMacroHostHooks & { paused: boolean[]; inert: boolean[]; focusDocument: ReturnType<typeof vi.fn<() => void>> } {
	const paused: boolean[] = []
	const inert: boolean[] = []
	const focusDocument = vi.fn<() => void>()

	return {
		paused,
		inert,
		fileName: () => "report.docm",
		setAutosavePaused: value => {
			paused.push(value)
		},
		setChromeInert: value => {
			inert.push(value)
		},
		save: () => Promise.resolve(true),
		...overrides,
		focusDocument
	}
}

async function settle<T>(value: T | Promise<T>): Promise<T> {
	return await value
}

describe("the Word macro host", () => {
	it("applies a run's writes as one undo step and takes it back on [Undo run]", async () => {
		const session = await openSession()
		const host = new DocxMacroHost()
		const before = textOf(session)

		host.connect(hooks())
		host.attach(fakeEditor(session))

		const { adapter } = host

		if (adapter.kind !== "docx") throw new Error("not the docx adapter")

		expect(adapter.init(undefined)).toEqual({ host: "docx", workbookName: "report.docm" })

		adapter.beginGroup(() => undefined)

		const replaced = await settle(adapter.docx.replace({ from: 0, to: 0, text: "Macro " }, signal))

		expect(replaced).not.toBeInstanceOf(MacroBridgeRefusal)
		// Nothing reaches the session before the run ends.
		expect(textOf(session)).toBe(before)

		const read = await settle(adapter.docx.read({ from: 0, to: 6 }, signal))

		expect(read).toMatchObject({ text: "Macro " })
		expect(await adapter.endGroup("commit")).toBe("changed")
		expect(textOf(session)).toBe(`Macro ${before}`)

		await adapter.undoRun()
		expect(textOf(session)).toBe(before)
		// Only once.
		await expect(adapter.undoRun()).rejects.toThrow()
	})

	it("gives the run the body's selection and the story's length while it is open", async () => {
		const session = await openSession()
		const host = new DocxMacroHost()

		host.connect(hooks())
		// The caret in another story: the body keeps its own selection.
		host.attach(fakeEditor(session, 99))

		const { adapter } = host

		if (adapter.kind !== "docx") throw new Error("not the docx adapter")

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 8, 4)))
		adapter.beginGroup(() => undefined)

		const { docx } = adapter.init(undefined)
		const read = await settle(adapter.docx.read({ from: 0, to: 0 }, signal))

		expect(docx).toEqual({ length: (read as { length: number }).length, selection: { from: 3, to: 7 } })
		// As the run began, whatever it wrote since.
		await settle(adapter.docx.replace({ from: 0, to: 0, text: "Macro " }, signal))
		expect(adapter.init(undefined).docx).toEqual(docx)
		expect(await adapter.endGroup("rollback")).toBe("unchanged")
		expect(adapter.init(undefined)).toEqual({ host: "docx", workbookName: "report.docm" })
	})

	it("answers [Undo run] after the editor's own undo, and once more after a refusal", async () => {
		const session = await openSession()
		const host = new DocxMacroHost()
		const before = textOf(session)

		host.attach(fakeEditor(session))

		const { adapter } = host

		if (adapter.kind !== "docx") throw new Error("not the docx adapter")

		adapter.beginGroup(() => undefined)
		await settle(adapter.docx.replace({ from: 0, to: 0, text: "Macro " }, signal))
		expect(await adapter.endGroup("commit")).toBe("changed")

		// Refused: the prompt stays, and the run can still be taken back.
		vi.spyOn(session, "execute").mockReturnValueOnce(false)
		await expect(adapter.undoRun()).rejects.toThrow()
		expect(textOf(session)).toBe(`Macro ${before}`)

		session.execute({ type: "history.undo" })

		const undone = session.state.doc

		await adapter.undoRun()
		expect(session.state.doc).toBe(undone)
		expect(textOf(session)).toBe(before)
		await expect(adapter.undoRun()).rejects.toThrow()
	})

	it("drops a rolled-back run and reports a run with no change as unchanged", async () => {
		const session = await openSession()
		const host = new DocxMacroHost()
		const before = textOf(session)

		host.attach(fakeEditor(session))

		const { adapter } = host

		if (adapter.kind !== "docx") throw new Error("not the docx adapter")

		adapter.beginGroup(() => undefined)
		await settle(adapter.docx.replace({ from: 0, to: 0, text: "x" }, signal))
		expect(await adapter.endGroup("rollback")).toBe("unchanged")
		expect(textOf(session)).toBe(before)

		adapter.beginGroup(() => undefined)
		expect(await adapter.endGroup("commit")).toBe("unchanged")
	})

	it("refuses calls outside a run and a range past the story", async () => {
		const session = await openSession()
		const host = new DocxMacroHost()

		host.attach(fakeEditor(session))

		const { adapter } = host

		if (adapter.kind !== "docx") throw new Error("not the docx adapter")

		expect(await settle(adapter.docx.read({ from: 0, to: 1 }, signal))).toBeInstanceOf(MacroBridgeRefusal)

		adapter.beginGroup(() => undefined)

		// The document's refusals reach the macro in the app's words, from the catalog.
		const outside = await settle(adapter.docx.read({ from: 0, to: 10_000_000 }, signal))

		expect(outside).toBeInstanceOf(MacroBridgeRefusal)
		expect((outside as MacroBridgeRefusal).reason).toBe(preview.previewOfficeMacroRefusedDocOutside)
		expect(await adapter.endGroup("commit")).toBe("unchanged")
	})

	it("applies nothing when the editor was reopened during the run", async () => {
		const session = await openSession()
		const other = await openSession()
		const host = new DocxMacroHost()
		const before = textOf(session)

		host.attach(fakeEditor(session))

		const { adapter } = host

		if (adapter.kind !== "docx") throw new Error("not the docx adapter")

		adapter.beginGroup(() => undefined)
		await settle(adapter.docx.replace({ from: 0, to: 0, text: "x" }, signal))
		host.attach(fakeEditor(other))
		expect(await settle(adapter.docx.replace({ from: 0, to: 0, text: "y" }, signal))).toBeInstanceOf(MacroBridgeRefusal)
		// The write is lost with the editor it was made on.
		expect(await adapter.endGroup("commit")).toBe("refused")
		expect(textOf(session)).toBe(before)
		expect(textOf(other)).toBe(before)

		// A rollback asked for loses nothing, nor does a run that wrote nothing.
		adapter.beginGroup(() => undefined)
		await settle(adapter.docx.replace({ from: 0, to: 0, text: "x" }, signal))
		host.attach(fakeEditor(session))
		expect(await adapter.endGroup("rollback")).toBe("unchanged")

		adapter.beginGroup(() => undefined)
		host.attach(fakeEditor(other))
		expect(await adapter.endGroup("commit")).toBe("unchanged")
	})

	it("reports a run the document refused as a whole, with nothing applied and nothing to undo", async () => {
		const session = await openSession()
		const host = new DocxMacroHost()
		const before = textOf(session)

		host.attach(fakeEditor(session))

		const { adapter } = host

		if (adapter.kind !== "docx") throw new Error("not the docx adapter")

		adapter.beginGroup(() => undefined)
		expect(await settle(adapter.docx.replace({ from: 0, to: 0, text: "x" }, signal))).not.toBeInstanceOf(MacroBridgeRefusal)

		const dispatch = vi.spyOn(session, "dispatch").mockReturnValueOnce(false)

		expect(await adapter.endGroup("commit")).toBe("refused")
		expect(dispatch).toHaveBeenCalledTimes(1)
		expect(textOf(session)).toBe(before)
		await expect(adapter.undoRun()).rejects.toThrow()
	})

	it("passes autosave, chrome, focus and [Keep changes] to the editor's hooks", async () => {
		const host = new DocxMacroHost()
		const connected = hooks({ save: () => Promise.resolve(false) })

		host.connect(connected)

		const { adapter } = host

		adapter.pauseAutosave()
		adapter.setChromeInert(true)
		adapter.setChromeInert(false)
		adapter.resumeAutosave()
		expect(connected.paused).toEqual([true, false])
		expect(connected.inert).toEqual([true, false])
		adapter.focusDocument?.()
		expect(connected.focusDocument).toHaveBeenCalledTimes(1)
		// Nothing unsaved: already stored.
		await expect(adapter.save()).resolves.toBeUndefined()
	})

	it("holds [Keep changes] until the document is stored", async () => {
		const session = await openSession()
		const host = new DocxMacroHost()
		const saves: ((stored: boolean) => void)[] = []

		host.connect(
			hooks({
				save: () => new Promise<boolean>(resolve => saves.push(resolve))
			})
		)
		host.attach(fakeEditor(session))

		const { adapter } = host

		if (adapter.kind !== "docx") throw new Error("not the docx adapter")

		adapter.beginGroup(() => undefined)
		await settle(adapter.docx.replace({ from: 0, to: 0, text: "Macro " }, signal))
		expect(await adapter.endGroup("commit")).toBe("changed")

		// A save that could not start, failed or was refused keeps the prompt.
		const failed = adapter.save()

		expect(saves).toHaveLength(1)
		saves.shift()?.(false)
		await expect(failed).rejects.toThrow()

		// Held until the save it asked for stored the file.
		let held = true
		const kept = adapter.save().then(() => {
			held = false
		})

		await Promise.resolve()
		expect(held).toBe(true)
		session.markSaved()
		saves.shift()?.(true)
		await kept
		expect(held).toBe(false)

		// Saved already, the prompt answered again: nothing is saved.
		await expect(adapter.save()).resolves.toBeUndefined()
		expect(saves).toHaveLength(0)
	})
})

describe("MACROBUTTON triggers", () => {
	const PAGE = { width: 816, height: 1056 }

	// The field's effective run properties (what the session resolves from its styles and direct formatting).
	interface Drawn {
		readonly run?: Partial<ResolvedRunProps>
		readonly page?: string
		// A shading the page paints behind the field (a paragraph's or a table cell's), six hex digits.
		readonly behind?: string
	}

	function fieldEditor(instruction: string, result = "", drawn: Drawn = {}) {
		const field = docxSchema.nodes.field.create({ instruction, result })
		const doc = docxSchema.nodes.doc.create(null, docxSchema.nodes.paragraph.create(null, [field]))
		const run = { vanish: false, specVanish: false, color: undefined, highlight: undefined, shading: undefined, ...drawn.run }
		const formats = { paragraph: () => ({ props: {} }), resolvedRun: () => run }

		// The page as laid out: nothing painted on it but the shading `behind` over all of it.
		const shaded = drawn.behind !== undefined
		const page = {
			graphicCount: shaded ? 1 : 0,
			graphicFloats: Float32Array.from(shaded ? [0, 0, PAGE.width, PAGE.height] : []),
			graphicInts: Int32Array.from(shaded ? [PageGraphic.SHADING, 1, 0] : []),
			objectCount: 0,
			objectFloats: new Float32Array(0),
			objectInts: new Int32Array(0)
		}

		return {
			activeStory: 0,
			state: { doc },
			session: { formats },
			page: () => page,
			edits: { model: { stories: [{ kind: "body" }] } },
			layout: {
				pageColor: () => drawn.page ?? "",
				objects: {},
				decorations: shaded ? [{ kind: "color", color: drawn.behind }] : []
			}
		} as unknown as PagedEditor
	}

	function press(clicks: number, box = { x: 100, y: 100, width: 80, height: 16 }, part?: string): DocxObjectPress {
		return {
			hit: { kind: "field", story: 0, pos: 1, box, ...(part === undefined ? {} : { part }) },
			page: 0,
			x: 0,
			y: 0,
			clientX: 0,
			clientY: 0,
			pointerType: "mouse",
			pointerId: 1,
			clicks,
			shiftKey: false
		}
	}

	it("start only on a double click of a MACROBUTTON field", () => {
		const editor = fieldEditor(' MACROBUTTON Module1.Hello "Click me" ')

		expect(docxMacroButtonPress(editor, press(1), PAGE)).toBeUndefined()
		expect(docxMacroButtonPress(fieldEditor(" PAGE "), press(2), PAGE)).toBeUndefined()
		expect(docxMacroButtonPress(editor, press(2, undefined, "toc"), PAGE)).toBeUndefined()

		const button = docxMacroButtonPress(editor, press(2), PAGE)

		expect(button?.name).toBe("Module1.Hello")
		expect(button !== undefined && macroTriggerHidden(button.shape)).toBe(false)
	})

	it("refuse a field that is hidden, shows nothing, has no size or lies off the page", () => {
		const button = ' MACROBUTTON Hello "Click me" '
		const cases = [
			// Hidden however it is (direct formatting or a style), and special-hidden.
			docxMacroButtonPress(fieldEditor(button, "", { run: { vanish: true } }), press(2), PAGE),
			docxMacroButtonPress(fieldEditor(button, "", { run: { specVanish: true } }), press(2), PAGE),
			// Drawn in the colour behind it: the page, its highlight; or a transparent fill.
			docxMacroButtonPress(fieldEditor(button, "", { run: { color: "FFFFFF" } }), press(2), PAGE),
			docxMacroButtonPress(fieldEditor(button, "", { run: { color: "112233" }, page: "112233" }), press(2), PAGE),
			docxMacroButtonPress(fieldEditor(button, "", { run: { color: "FFFF00", highlight: "FFFF00" } }), press(2), PAGE),
			// A paragraph or table cell shaded in its colour, as the page paints it.
			docxMacroButtonPress(fieldEditor(button, "", { run: { color: "000000" }, behind: "000000" }), press(2), PAGE),
			docxMacroButtonPress(fieldEditor(button, "", { run: { textEffects: { fill: { kind: "none" } } } }), press(2), PAGE),
			docxMacroButtonPress(
				fieldEditor(button, "", { run: { textEffects: { fill: { kind: "solid", color: 0x00000010 } } } }),
				press(2),
				PAGE
			),
			docxMacroButtonPress(fieldEditor(' MACROBUTTON Hello "   " '), press(2), PAGE),
			docxMacroButtonPress(fieldEditor(' MACROBUTTON Hello "Click" '), press(2, { x: 10, y: 10, width: 0, height: 16 }), PAGE),
			docxMacroButtonPress(fieldEditor(' MACROBUTTON Hello "Click" '), press(2, { x: 5000, y: 10, width: 40, height: 16 }), PAGE),
			docxMacroButtonPress(fieldEditor(' MACROBUTTON Hello "Click" '), press(2), undefined)
		]

		for (const button of cases) {
			expect(button).toBeDefined()
			expect(button !== undefined && macroTriggerHidden(button.shape)).toBe(true)
		}
	})

	it("allow a field drawn to stand out", () => {
		const button = ' MACROBUTTON Hello "Click me" '
		const cases = [
			fieldEditor(button, "", { run: { color: "000000" } }),
			fieldEditor(button, "", { run: { color: "FFFFFF" }, page: "000000" }),
			fieldEditor(button, "", { run: { color: "FFFFFF" }, behind: "000000" }),
			fieldEditor(button, "", { run: { color: "FFFFFF", highlight: "0000FF" } }),
			fieldEditor(button, "", { run: { textEffects: { fill: { kind: "solid", color: 0xff0000ff } } } })
		]

		for (const editor of cases) {
			const pressed = docxMacroButtonPress(editor, press(2), PAGE)

			expect(pressed !== undefined && macroTriggerHidden(pressed.shape)).toBe(false)
		}
	})

	it("resolve the macro name to this project's procedure", () => {
		expect(macroButtonReference("Hello", "Project")).toEqual({ procedure: "Hello" })
		expect(macroButtonReference("Module1.Hello", "Project")).toEqual({ module: "Module1", procedure: "Hello" })
		expect(macroButtonReference("project.Module1.Hello", "Project")).toEqual({ module: "Module1", procedure: "Hello" })
		// A global template's macro is not in this file.
		expect(macroButtonReference("Normal.NewMacros.Hello", "Project")).toBeUndefined()
		expect(macroButtonReference("Project.Module1.Hello", undefined)).toBeUndefined()
		expect(macroButtonReference("a..b", "Project")).toBeUndefined()
		expect(macroButtonReference("a.b.c.d", "Project")).toBeUndefined()
	})
})

describe("the Word document's macro source", () => {
	it("reads nothing until the reader's fact, and nothing for a file without a project", async () => {
		const none = new DocxMacroSource(PLAIN)
		const pending = none.read()

		none.facts(false)
		expect(await pending).toBeNull()

		const docm = new DocxMacroSource(PLAIN)
		const read = docm.read()

		docm.facts(true)
		expect((await read)?.input.byteLength).toBe(PLAIN.byteLength)

		// After a save, the stored file is what is read: a copy taken before the upload transfers the written buffer.
		const saved = new Uint8Array([1, 2, 3])
		const commit = docm.saving(saved)

		structuredClone(saved.buffer, { transfer: [saved.buffer] })
		expect(saved.byteLength).toBe(0)
		// Not kept before the save went through.
		expect((await docm.read())?.input.byteLength).toBe(PLAIN.byteLength)
		commit()
		expect((await docm.read())?.input).toEqual(new Uint8Array([1, 2, 3]))
		// A file without a project keeps no saved copy.
		none.saving(saved)()
		expect(await none.read()).toBeNull()
		// The first fact counts.
		docm.facts(false)
		expect(await docm.read()).not.toBeNull()
	})

	it("takes a held package only once a project is known, and reads nothing when it cannot", async () => {
		const take = vi.fn(() => Promise.resolve(PLAIN))
		const held = new DocxMacroSource(take)

		held.facts(false)
		expect(await held.read()).toBeNull()
		expect(take).not.toHaveBeenCalled()

		const project = new DocxMacroSource(take)

		project.facts(true)

		const taken = await project.read()

		expect(taken?.input.byteLength).toBe(PLAIN.byteLength)
		// The taken copy is the read's own: handed to the inspection, never cloned again.
		expect(taken?.transfer).toBe(true)

		// The bytes opened and the bytes stored are kept: copied for each read.
		const kept = new DocxMacroSource(PLAIN)

		kept.facts(true)
		expect((await kept.read())?.transfer).toBeUndefined()
		kept.saving(new Uint8Array([1]))()
		expect((await kept.read())?.transfer).toBeUndefined()

		const dropped = new DocxMacroSource(() => Promise.reject(new Error("dropped")))

		dropped.facts(true)
		expect(await dropped.read()).toBeNull()
	})
})
