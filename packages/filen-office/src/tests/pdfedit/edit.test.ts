import { afterEach, describe, expect, it, vi } from "vitest"
import * as mupdf from "mupdf"
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs"
import { PDF_DESKTOP_MEMORY } from "../../core/pdfedit"
import type { PdfEngineClient } from "../../dom/pdfedit/client"
import type { PdfSaveCheck, PdfSaveExpectation } from "../../dom/pdfedit/protocol"
import { makeFormPdf } from "./fixtures"
import { startEngine, stopEngines, upload, verifier } from "./harness"
import { localEdit } from "./localEdit"
import { signedFixture } from "../pdfSignFixtures"
import { pdfSignatureFields } from "../../dom/pdf/signatureFields"
import { budget } from "../timing"

afterEach(stopEngines)

const TIMEOUT = budget(30_000)

async function widgetsByField(client: PdfEngineClient) {
	const pages = await client.call("widgets", { pages: [0, 1] })

	return new Map(pages.flatMap(page => page.widgets).map(widget => [widget.field + (widget.onState ?? ""), widget]))
}

// The first text field.
async function textField(client: PdfEngineClient) {
	const pages = await client.call("widgets", { pages: [0] })
	const found = pages.flatMap(page => page.widgets).find(entry => entry.type === "text")

	if (found === undefined) throw new Error("no text field")

	return found
}

async function widget(client: PdfEngineClient, key: string) {
	const found = (await widgetsByField(client)).get(key)

	if (found === undefined) throw new Error(`no widget ${key}`)

	return found
}

// The written file checked by a second engine reading it from the first one's heap.
async function checkInVerifier(client: PdfEngineClient, size: number, expected: PdfSaveExpectation): Promise<PdfSaveCheck> {
	const engine = await verifier(client, size)
	const check = await engine.call("checkSaved", expected)

	engine.terminate()

	return check
}

async function pdfjsFieldValues(bytes: Uint8Array): Promise<Record<string, unknown>> {
	const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 })
	const document = await task.promise
	const annotations = (await (await document.getPage(1)).getAnnotations()) as { fieldName?: string; fieldValue?: unknown }[]
	const values: Record<string, unknown> = {}

	for (const annotation of annotations) if (annotation.fieldName !== undefined) values[annotation.fieldName] = annotation.fieldValue

	await task.destroy()

	return values
}

describe("editing a form in the engine", () => {
	it(
		"reports the form's widgets, text and links",
		async () => {
			const engine = startEngine(makeFormPdf())

			await engine.open()

			const state = await engine.client.call("state", {})

			expect(state).toMatchObject({ pageCount: 2, dirty: false, canUndo: false, canRedo: false, tagged: false })
			expect(state.form).toEqual({ fields: 5, scripts: false, xfa: "none" })
			expect(state.tools.formFill).toBeNull()

			const name = await widget(engine.client, "name")

			expect(name).toMatchObject({ type: "text", page: 0, maxLength: 20, readOnly: false, value: "" })
			// Bottom-left user space, as the file's /Rect.
			expect(name.rect).toEqual([72, 680, 300, 700])
			expect(await widget(engine.client, "fixed")).toMatchObject({ readOnly: true, value: "Locked" })
			expect(await widget(engine.client, "colour")).toMatchObject({
				type: "combobox",
				options: ["Red", "Green", "Blue"].map(value => ({ value, label: value })),
				value: "Red"
			})
			expect(await widget(engine.client, "choiceB")).toMatchObject({ type: "radio", page: 1 })

			const text = await engine.client.call("text", { page: 0 })

			expect(text.lines.map(line => line.str)).toContain("Form page 1")

			const title = text.lines.find(line => line.str === "Form page 1")

			expect(title).toMatchObject({ x: 72, y: 760, size: 18, dx: 1, dy: 0 })
			expect(title?.width).toBeGreaterThan(100)
			expect(text.links).toEqual([
				{ rect: [72, 450, 200, 470], url: "https://filen.io/" },
				{ rect: [72, 420, 200, 440], page: 1, left: 0, top: 800 }
			])
		},
		TIMEOUT
	)

	it(
		"runs each change as one undoable step and refuses what the form does not allow",
		async () => {
			const engine = startEngine(makeFormPdf())

			await engine.open()

			const name = await widget(engine.client, "name")
			const typed = await engine.client.call("dispatch", {
				command: "forms.setField",
				args: { page: 0, widget: name.id, value: { kind: "text", text: "Ada Lovelace, Countess of Lovelace" } }
			})

			expect(typed.pages).toEqual([0])
			expect(typed.state).toMatchObject({ dirty: true, canUndo: true, undoLabel: "forms.setField", changes: ["formFill"] })
			// The field's /MaxLen.
			expect(typed.widgets[0]?.widgets.find(entry => entry.id === name.id)?.value).toBe("Ada Lovelace, Counte")

			const radio = await widget(engine.client, "choiceA")
			const toggled = await engine.client.call("dispatch", {
				command: "forms.setField",
				args: { page: 0, widget: radio.id, value: { kind: "radio" } }
			})

			// The group's other button is on page 2.
			expect(toggled.pages).toEqual([0, 1])

			const colour = await widget(engine.client, "colour")

			await engine.client.call("dispatch", {
				command: "forms.setField",
				args: { page: 0, widget: colour.id, value: { kind: "choice", values: ["Blue"] } }
			})
			await expect(
				engine.client.call("dispatch", {
					command: "forms.setField",
					args: { page: 0, widget: colour.id, value: { kind: "choice", values: ["Purple"] } }
				})
			).rejects.toMatchObject({ failure: "badRequest" })

			const fixed = await widget(engine.client, "fixed")

			await expect(
				engine.client.call("dispatch", {
					command: "forms.setField",
					args: { page: 0, widget: fixed.id, value: { kind: "text", text: "x" } }
				})
			).rejects.toMatchObject({ failure: "notAllowed" })
			await expect(engine.client.call("dispatch", { command: "forms.setField", args: { page: 0 } })).rejects.toMatchObject({
				failure: "badRequest"
			})
			await expect(engine.client.call("dispatch", { command: "nope", args: {} })).rejects.toMatchObject({ failure: "badRequest" })

			// A refused command left no step behind.
			expect((await engine.client.call("state", {})).undoLabel).toBe("forms.setField")

			const undone = await engine.client.call("undo", {})

			expect(undone.state).toMatchObject({ canRedo: true, redoLabel: "forms.setField" })
			// Every page redraws; no page's widgets are read for the answer unless the page names it as shown.
			expect(undone).toMatchObject({ pages: [0, 1], widgets: [] })
			expect((await widget(engine.client, "colour")).value).toBe("Red")

			const redone = await engine.client.call("redo", { pages: [1] })

			expect(redone.pages).toEqual([0, 1])
			expect(redone.widgets.map(entry => entry.page)).toEqual([1])

			// The shown page's widgets as the step left them; repeats and pages past the end are not read.
			const back = await engine.client.call("undo", { pages: [0, 0, 7, -1, 0.5] })

			expect(back.pages).toEqual([0, 1])
			expect(back.widgets.map(entry => entry.page)).toEqual([0])
			expect(back.widgets[0]?.widgets.find(entry => entry.field === "colour")?.value).toBe("Red")
			await expect(engine.client.call("redo", { pages: Array.from({ length: 33 }, () => 0) })).rejects.toMatchObject({
				failure: "badRequest"
			})
			await engine.client.call("redo", {})
			await engine.client.call("undo", {})

			await engine.client.call("undo", {})
			await engine.client.call("undo", {})

			const clean = await engine.client.call("state", {})

			expect(clean).toMatchObject({ dirty: false, canUndo: false, canRedo: true })
			expect((await widget(engine.client, "name")).value).toBe("")

			await engine.client.call("redo", {})
			expect((await widget(engine.client, "name")).value).toBe("Ada Lovelace, Counte")
		},
		TIMEOUT
	)

	it(
		"coalesces a gesture's steps into one operation",
		async () => {
			const engine = startEngine(makeFormPdf())

			await engine.open()

			const name = await widget(engine.client, "name")

			for (const [index, value] of ["A", "Ab", "Abc"].entries()) {
				await engine.client.call("dispatch", {
					command: "forms.setField",
					args: { page: 0, widget: name.id, value: { kind: "text", text: value } },
					op: { id: "typing", final: index === 2 }
				})
			}

			await engine.client.call("undo", {})

			const state = await engine.client.call("state", {})

			expect(state).toMatchObject({ canUndo: false, dirty: false })
			expect((await widget(engine.client, "name")).value).toBe("")
		},
		TIMEOUT
	)

	it(
		"takes back a gesture whose later step is refused: the pages its steps drew are drawn as before it",
		async () => {
			const source = makeFormPdf()
			const engine = startEngine(source)

			await engine.open()

			const draw = async (page: number): Promise<unknown> => {
				const { bitmap } = await engine.client.call("render", {
					page,
					scale: 0.5,
					rotation: 0,
					tile: [0, 0, 298, 421],
					priority: "visible"
				})

				return (bitmap as unknown as { rgba: Uint8ClampedArray }).rgba
			}
			const before = [await draw(0), await draw(1)]
			const step = async (key: string, value: unknown, final: boolean) =>
				engine.client.call("dispatch", {
					command: "forms.setField",
					args: { page: 0, widget: (await widget(engine.client, key)).id, value },
					op: { id: "fill", final }
				})

			await step("name", { kind: "text", text: "Ada" }, false)
			// The page of the group's other button is drawn anew too.
			expect((await step("choiceA", { kind: "radio" }, false)).pages).toEqual([0, 1])
			expect(await draw(0)).not.toEqual(before[0])
			await draw(1)

			await expect(step("fixed", { kind: "text", text: "x" }, true)).rejects.toMatchObject({ failure: "notAllowed" })

			expect(await engine.client.call("state", {})).toMatchObject({ dirty: false, canUndo: false })
			expect(await draw(0)).toEqual(before[0])
			expect(await draw(1)).toEqual(before[1])
		},
		TIMEOUT
	)

	it(
		"reads the form again when a gesture that changed its fields is taken back",
		async () => {
			const engine = startEngine(makeFormPdf())

			await engine.open()

			const remove = async (key: string, final: boolean) =>
				engine.client.call("dispatch", {
					command: "forms.deleteField",
					args: { page: 0, widget: key === "" ? 9999 : (await widget(engine.client, key)).id },
					op: { id: "remove", final }
				})

			expect((await remove("name", false)).state.form.fields).toBe(4)
			await expect(remove("", true)).rejects.toMatchObject({ failure: "badRequest" })
			expect((await engine.client.call("state", {})).form.fields).toBe(5)
		},
		TIMEOUT
	)
})

describe("saving an edited document", () => {
	it(
		"writes, checks in a second engine, uploads, and keeps the undo history",
		async () => {
			const source = makeFormPdf()
			const engine = startEngine(source)

			await engine.open()

			const name = await widget(engine.client, "name")
			const agree = await widget(engine.client, "agreeYes")

			await engine.client.call("dispatch", {
				command: "forms.setField",
				args: { page: 0, widget: name.id, value: { kind: "text", text: "Hello" } }
			})
			await engine.client.call("dispatch", {
				command: "forms.setField",
				args: { page: 0, widget: agree.id, value: { kind: "checkbox", checked: true } }
			})

			const begun = await engine.client.call("saveBegin", {
				inputBytes: source.length,
				memory: PDF_DESKTOP_MEMORY,
				invalidateConfirmed: false
			})

			if (begun.status !== "written") throw new Error("refused")

			expect(begun.plan.mode).toBe("full")
			// No edits while a save is held.
			await expect(
				engine.client.call("dispatch", {
					command: "forms.setField",
					args: { page: 0, widget: name.id, value: { kind: "text", text: "x" } }
				})
			).rejects.toMatchObject({ failure: "badRequest" })

			const check = await checkInVerifier(engine.client, begun.size, {
				pageCount: 2,
				versions: begun.versions,
				encryption: "None"
			})

			expect(check).toEqual({ ok: true })
			expect(await checkInVerifier(engine.client, begun.size, { pageCount: 3, versions: 1, encryption: "None" })).toMatchObject({
				ok: false
			})

			const { uploaded, bytes } = await upload(engine.client)

			expect(uploaded).toBe(true)
			expect(bytes.length).toBe(begun.size)
			expect(await pdfjsFieldValues(bytes)).toMatchObject({ name: "Hello", agree: "Yes" })

			const reopened = mupdf.Document.openDocument(bytes, "application/pdf").asPDF()

			const reopenedPage = reopened?.loadPage(0)

			expect(reopened?.countVersions()).toBe(1)
			expect(reopenedPage instanceof mupdf.PDFPage ? reopenedPage.getWidgets().map(entry => entry.getValue()) : []).toContain("Hello")

			const ended = await engine.client.call("saveEnd", { outcome: "saved", next: "continue" })

			expect(ended.history).toBe("kept")
			expect(ended.state).toMatchObject({ dirty: false, canUndo: true, undoLabel: "forms.setField" })

			const undone = await engine.client.call("undo", {})

			expect(undone.state).toMatchObject({ dirty: true, undoLabel: "forms.setField" })
			expect((await widget(engine.client, "agreeYes")).value).toBe("Off")

			// Past the save: the document as opened, its earlier steps run again.
			const first = await engine.client.call("undo", {})

			expect(first.state).toMatchObject({ dirty: true, canUndo: false, canRedo: true })
			expect((await widget(engine.client, "name")).value).toBe("")

			await engine.client.call("redo", {})
			expect((await widget(engine.client, "name")).value).toBe("Hello")
			await engine.client.call("redo", {})
			expect((await engine.client.call("state", {})).dirty).toBe(false)
			expect((await widget(engine.client, "agreeYes")).value).toBe("Yes")

			// The rebuilt document undoes through its journal again.
			await engine.client.call("undo", {})
			expect((await widget(engine.client, "agreeYes")).value).toBe("Off")
		},
		TIMEOUT
	)

	it(
		"leaves the document dirty when the upload fails, and after a copy",
		async () => {
			const source = makeFormPdf()
			const engine = startEngine(source)

			await engine.open()

			const name = await widget(engine.client, "name")

			await engine.client.call("dispatch", {
				command: "forms.setField",
				args: { page: 0, widget: name.id, value: { kind: "text", text: "Hello" } }
			})

			const save = () =>
				engine.client.call("saveBegin", { inputBytes: source.length, memory: PDF_DESKTOP_MEMORY, invalidateConfirmed: false })

			await save()
			expect((await upload(engine.client, true)).uploaded).toBe(false)
			expect((await engine.client.call("saveEnd", { outcome: "failed", next: "continue" })).state.dirty).toBe(true)

			await save()
			expect((await upload(engine.client)).uploaded).toBe(true)
			expect((await engine.client.call("saveEnd", { outcome: "copied", next: "continue" })).state.dirty).toBe(true)
		},
		TIMEOUT
	)

	it(
		"saves a form drawn after an undo, a gesture taken back in between or not",
		async () => {
			for (const refused of [false, true]) {
				const source = makeFormPdf()
				const engine = startEngine(source)

				await engine.open()

				const name = await widget(engine.client, "name")
				const fixed = await widget(engine.client, "fixed")
				const set = async (id: number, text: string, final: boolean) => {
					await engine.client.call("dispatch", {
						command: "forms.setField",
						args: { page: 0, widget: id, value: { kind: "text", text } },
						op: { id: "fill", final }
					})
					// The page has fields without an appearance (the combo box, the read-only one): drawn, they get one.
					await engine.client.call("render", { page: 0, scale: 0.5, rotation: 0, tile: [0, 0, 298, 421], priority: "visible" })
				}

				await set(name.id, "Typo", true)
				await engine.client.call("undo", {})

				if (refused) {
					await set(name.id, "Gone", false)
					await expect(set(fixed.id, "x", true)).rejects.toMatchObject({ failure: "notAllowed" })
				}

				for (const value of ["Hello", "Again"]) {
					await set(name.id, value, true)

					const begun = await engine.client.call("saveBegin", {
						inputBytes: source.length,
						memory: PDF_DESKTOP_MEMORY,
						invalidateConfirmed: false
					})

					if (begun.status !== "written") throw new Error("refused")

					expect(
						await checkInVerifier(engine.client, begun.size, { pageCount: 2, versions: begun.versions, encryption: "None" })
					).toEqual({ ok: true })
					expect(await pdfjsFieldValues((await upload(engine.client)).bytes)).toMatchObject({ name: value })
					await engine.client.call("saveEnd", { outcome: "saved", next: "continue" })
					expect((await widget(engine.client, "name")).id).toBe(name.id)
				}
			}
		},
		TIMEOUT
	)

	it("writes a document it cannot pack into object streams with its objects on their own", async () => {
		const source = makeFormPdf()
		const { call, open } = localEdit(source)
		const field = (await call("widgets", { pages: [0] }))[0]?.widgets.find(entry => entry.field === "name")

		await call("dispatch", {
			command: "forms.setField",
			args: { page: 0, widget: field?.id, value: { kind: "text", text: "Hello" } }
		})

		const writes = vi.spyOn(mupdf.PDFDocument.prototype, "saveToBuffer").mockImplementationOnce(() => {
			throw new Error("cannot find object in xref (28 0 R)")
		})
		const begun = await call("saveBegin", { inputBytes: source.length, memory: PDF_DESKTOP_MEMORY, invalidateConfirmed: false })
		const packed = writes.mock.calls[0]?.[0]

		// The same write, but for the object streams.
		expect(packed).toMatchObject({ objstms: "yes", garbage: "yes", encrypt: "keep" })
		expect(writes.mock.calls.slice(1)).toEqual([[{ ...(packed as Record<string, unknown>), objstms: "no" }]])
		expect(begun).toMatchObject({ status: "written", versions: 1 })

		const written = open()?.edit?.output?.buffer.asUint8Array().slice() ?? new Uint8Array()

		expect(await pdfjsFieldValues(written)).toMatchObject({ name: "Hello" })
		expect((await call("saveEnd", { outcome: "saved", next: "continue" })).state).toMatchObject({ dirty: false, canUndo: true })
		await call("close", {})
	})

	it.each([
		["a full write that left the heap untrustworthy", false, "malloc (1024 bytes) failed"],
		["an incremental write", true, "cannot find object in xref (28 0 R)"]
	])("passes on the failure of %s, written once", async (_name, signed, message) => {
		const source = signed ? signedFixture("approval-rsa.pdf") : makeFormPdf()
		const { call, open } = localEdit(source)
		const field = (await call("widgets", { pages: [0] }))[0]?.widgets.find(entry => entry.type === "text")

		await call("dispatch", {
			command: "forms.setField",
			args: { page: 0, widget: field?.id, value: { kind: "text", text: "Hello" } }
		})

		const writes = vi.spyOn(mupdf.PDFDocument.prototype, "saveToBuffer").mockImplementation(() => {
			throw new Error(message)
		})

		await expect(
			call("saveBegin", { inputBytes: source.length, memory: PDF_DESKTOP_MEMORY, invalidateConfirmed: false })
		).rejects.toThrow(message)
		expect(writes).toHaveBeenCalledTimes(1)
		expect(open()?.edit?.output).toBeNull()
		await call("close", {})
	})

	it(
		"goes on on the written file opened in place, with a new history",
		async () => {
			const source = makeFormPdf()
			const engine = startEngine(source)

			await engine.open()

			const name = await widget(engine.client, "name")

			await engine.client.call("dispatch", {
				command: "forms.setField",
				args: { page: 0, widget: name.id, value: { kind: "text", text: "Kept" } }
			})
			await engine.client.call("saveBegin", { inputBytes: source.length, memory: PDF_DESKTOP_MEMORY, invalidateConfirmed: false })
			await upload(engine.client)

			const ended = await engine.client.call("saveEnd", { outcome: "saved", next: "adopt" })

			expect(ended.history).toBe("reset")
			expect(ended.state).toMatchObject({ dirty: false, canUndo: false, versions: 1 })

			const adopted = await widget(engine.client, "name")

			expect(adopted.value).toBe("Kept")

			// Edits and renders go on on the adopted document.
			await engine.client.call("dispatch", {
				command: "forms.setField",
				args: { page: 0, widget: adopted.id, value: { kind: "text", text: "Again" } }
			})
			await engine.client.call("render", { page: 0, scale: 0.25, rotation: 0, tile: [0, 0, 100, 100], priority: "visible" })
			expect((await engine.client.call("state", {})).dirty).toBe(true)
		},
		TIMEOUT
	)

	it(
		"saves a signed document incrementally, adding one revision",
		async () => {
			const source = signedFixture("approval-rsa.pdf")
			const engine = startEngine(source)
			const opened = await engine.open()
			const versions = opened.status === "open" ? opened.document.versions : 0

			expect(versions).toBe(2)

			const state = await engine.client.call("state", {})

			expect(state.signatures.fields.length).toBe(1)
			expect(state.tools).toMatchObject({ formFill: null, pages: "signed" })

			const begun = await engine.client.call("saveBegin", {
				inputBytes: source.length,
				memory: PDF_DESKTOP_MEMORY,
				invalidateConfirmed: false
			})

			if (begun.status !== "written") throw new Error("refused")

			expect(begun.plan.mode).toBe("incremental")
			// Nothing changed: nothing appended.
			expect(begun.versions).toBe(versions)

			const { bytes } = await upload(engine.client)

			// The signed bytes are kept as they are.
			expect(bytes.subarray(0, source.length)).toEqual(source)
			expect(
				await checkInVerifier(engine.client, begun.size, { pageCount: 1, versions: begun.versions, encryption: "None" })
			).toEqual({
				ok: true
			})
		},
		TIMEOUT
	)

	it(
		"names a signed, unnamed annotation it edits and saves the edit as an allowed annotation change, widgets unnamed",
		async () => {
			// The signed revision alone of a file whose signed page has a note without /NM (ByteRange's end).
			const edited = signedFixture("approval-annotation-edited.pdf")
			const range = /\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/u.exec(new TextDecoder("latin1").decode(edited))

			if (range === null) throw new Error("no ByteRange")

			const source = edited.slice(0, Number(range[3]) + Number(range[4]))
			const engine = startEngine(source)

			await engine.open()

			const read = await engine.client.call("annotations", { pages: [0] })
			const note = read[0]?.annotations.find(annotation => annotation.type === "Text")

			if (note === undefined) throw new Error("no note")

			await engine.client.call("dispatch", { command: "annotations.text", args: { page: 0, id: note.id, text: "Edited" } })

			const begun = await engine.client.call("saveBegin", {
				inputBytes: source.length,
				memory: PDF_DESKTOP_MEMORY,
				invalidateConfirmed: false
			})

			if (begun.status !== "written") throw new Error("refused")

			expect(begun.plan.mode).toBe("incremental")

			const { bytes } = await upload(engine.client)

			expect(bytes.subarray(0, source.length)).toEqual(source)

			// The note is named in the new revision; the widgets are not.
			const written = mupdf.Document.openDocument(bytes, "application/pdf").asPDF()
			const annots = written?.findPage(0).get("Annots")
			const named: Record<string, boolean> = {}

			for (let at = 0; annots?.isArray() === true && at < annots.length; at++) {
				const annot = annots.get(at)

				named[annot.get("Subtype").asName()] = annot.get("NM").isString()
			}

			written?.destroy()
			expect(named).toEqual({ Widget: false, Text: true })

			const check = startEngine(bytes)

			await check.open()

			const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 })
			const fields = pdfSignatureFields(await (await task.promise).getSignatures())

			await task.destroy()

			const report = await check.client.call("verifySignatures", { fields })

			expect(report.signatures.map(signature => [signature.state, signature.changes?.allowed])).toEqual([["changed", true]])
		},
		TIMEOUT
	)

	it(
		"reads the certification its tools obey from the revision the certifying signature signed, not a later catalog",
		async () => {
			// Certified at level 1; a later revision's new catalog drops /Perms.
			const engine = startEngine(signedFixture("certified-p1-new-root.pdf"))

			await engine.open()

			const state = await engine.client.call("state", {})

			expect(state.signatures.certification).toBe(1)
			expect(state.tools.formFill).not.toBeNull()
			expect(state.tools.annotate).not.toBeNull()
		},
		TIMEOUT
	)

	it(
		"appends each incremental save of a signed document to the one before, keeping the signature and the history",
		async () => {
			const source = signedFixture("approval-rsa.pdf")
			const engine = startEngine(source)

			await engine.open()

			const save = async (value: string): Promise<Uint8Array> => {
				const field = await textField(engine.client)

				await engine.client.call("dispatch", {
					command: "forms.setField",
					args: { page: 0, widget: field.id, value: { kind: "text", text: value } }
				})

				const begun = await engine.client.call("saveBegin", {
					inputBytes: source.length,
					memory: PDF_DESKTOP_MEMORY,
					invalidateConfirmed: false
				})

				if (begun.status !== "written") throw new Error("refused")

				expect(begun.plan.mode).toBe("incremental")
				expect(
					await checkInVerifier(engine.client, begun.size, { pageCount: 1, versions: begun.versions, encryption: "None" })
				).toEqual({
					ok: true
				})

				const { bytes } = await upload(engine.client)
				const ended = await engine.client.call("saveEnd", { outcome: "saved", next: "continue" })

				expect(ended.history).toBe("kept")

				return bytes
			}

			const first = await save("one")
			const second = await save("two")

			// The second revision follows the first save's bytes, which follow the signed file's.
			expect(first.subarray(0, source.length)).toEqual(source)
			expect(second.subarray(0, first.length)).toEqual(first)
			expect(await pdfjsFieldValues(second)).toMatchObject({ [(await textField(engine.client)).field]: "two" })

			const check = startEngine(second)

			await check.open()

			const task = pdfjs.getDocument({ data: second.slice(), verbosity: 0 })
			const fields = pdfSignatureFields(await (await task.promise).getSignatures())

			await task.destroy()

			const report = await check.client.call("verifySignatures", { fields })

			expect(report.signatures.map(signature => [signature.state, signature.changes?.allowed])).toEqual([["changed", true]])

			// Undo past both saves: the signed file with the steps before run again.
			await engine.client.call("undo", {})
			expect((await textField(engine.client)).value).toBe("one")
			await engine.client.call("undo", {})
			expect((await textField(engine.client)).value).toBe("")
		},
		TIMEOUT
	)

	// Signed files no revision can be appended to: MuPDF repairs the first two, and appends to the third with offsets
	// that lead nowhere.
	it.each([
		[
			"a wrong startxref",
			true,
			(text: string) => text.replace(/(startxref\s+)(\d+)(\s+%%EOF\s*)$/u, (_, a, at, b) => `${a}${Number(at) + 7}${b}`)
		],
		["bytes after its end", true, (text: string) => text + "\0".repeat(3000)],
		["bytes before its header", false, (text: string) => `Content-Type: application/pdf\r\n\r\n${text}`]
	] as const)(
		"saves a signed file with %s as a rewrite once its signatures are given up",
		async (_, repaired, damage) => {
			for (const outcome of ["copied", "saved"] as const) {
				const text = damage(Buffer.from(signedFixture("approval-rsa.pdf")).toString("latin1"))
				const source = new Uint8Array(Buffer.from(text, "latin1"))
				const engine = startEngine(source)
				const opened = await engine.open()

				expect(opened).toMatchObject({ status: "open", document: { repaired } })

				const field = await textField(engine.client)

				await engine.client.call("dispatch", {
					command: "forms.setField",
					args: { page: 0, widget: field.id, value: { kind: "text", text: "kept" } }
				})

				const save = (invalidateConfirmed: boolean) =>
					engine.client.call("saveBegin", { inputBytes: source.length, memory: PDF_DESKTOP_MEMORY, invalidateConfirmed })

				expect(await save(false)).toMatchObject({
					status: "refused",
					reason: "invalidatesSignatures",
					plan: { mode: "full", invalidates: ["Signature1"] }
				})

				const begun = await save(true)

				if (begun.status !== "written") throw new Error("refused")

				expect(
					await checkInVerifier(engine.client, begun.size, { pageCount: 1, versions: begun.versions, encryption: "None" })
				).toEqual({ ok: true })

				const { bytes } = await upload(engine.client)
				const ended = await engine.client.call("saveEnd", { outcome, next: "continue" })

				// The next save appends to the rewrite when it became the file.
				expect(ended).toMatchObject(
					outcome === "saved" ? { history: "reset", state: { dirty: false } } : { history: "kept", state: { dirty: true } }
				)
				expect((await save(false)).plan.mode).toBe(outcome === "saved" ? "incremental" : "full")

				const reopened = startEngine(bytes)

				expect(await reopened.open()).toMatchObject({ document: { repaired: false, versions: 1 } })
				expect((await textField(reopened.client)).value).toBe("kept")
			}
		},
		TIMEOUT
	)

	it(
		"copies a signed file with bytes before its header as it is when every edit was undone",
		async () => {
			const source = new Uint8Array(Buffer.concat([Buffer.from("\n"), signedFixture("approval-rsa.pdf")]))
			const engine = startEngine(source)

			expect(await engine.open()).toMatchObject({ document: { repaired: false, versions: 2 } })

			const field = await textField(engine.client)

			await engine.client.call("dispatch", {
				command: "forms.setField",
				args: { page: 0, widget: field.id, value: { kind: "text", text: "dropped" } }
			})
			await engine.client.call("undo", {})

			const begun = await engine.client.call("saveBegin", {
				inputBytes: source.length,
				memory: PDF_DESKTOP_MEMORY,
				invalidateConfirmed: false
			})

			expect(begun).toMatchObject({ status: "written", versions: 2, plan: { mode: "incremental", invalidates: [] } })
			if (begun.status !== "written") throw new Error("refused")
			expect(await checkInVerifier(engine.client, begun.size, { pageCount: 1, versions: 2, encryption: "None" })).toEqual({
				ok: true
			})
			expect(Buffer.from((await upload(engine.client)).bytes).equals(Buffer.from(source))).toBe(true)
		},
		TIMEOUT
	)

	it.each([
		["failed", false],
		["failed", true],
		["copied", false],
		["copied", true]
	] as const)(
		"saves a signed document's changes after a save that did not become its file (%s, a change in between: %s)",
		async (outcome, more) => {
			const source = signedFixture("approval-rsa.pdf")
			const engine = startEngine(source)

			await engine.open()

			const field = await textField(engine.client)
			const set = async (text: string) =>
				engine.client.call("dispatch", {
					command: "forms.setField",
					args: { page: 0, widget: field.id, value: { kind: "text", text } }
				})
			const save = async (): Promise<Uint8Array> => {
				const begun = await engine.client.call("saveBegin", {
					inputBytes: source.length,
					memory: PDF_DESKTOP_MEMORY,
					invalidateConfirmed: false
				})

				if (begun.status !== "written") throw new Error("refused")

				expect(begun.plan.mode).toBe("incremental")
				expect(
					await checkInVerifier(engine.client, begun.size, { pageCount: 1, versions: begun.versions, encryption: "None" })
				).toEqual({ ok: true })

				return (await upload(engine.client)).bytes
			}

			await set("one")

			// Twice: each dropped save is appended to the one before.
			for (let round = 0; round < 2; round++) {
				await save()

				if (more) await expect(set("busy")).rejects.toMatchObject({ failure: "badRequest" })

				const ended = await engine.client.call("saveEnd", { outcome, next: "continue" })

				expect(ended).toMatchObject({ history: "kept", state: { dirty: true, canUndo: true, ownFile: false, fileBehind: false } })
				// The page's ids still name the same fields.
				expect(await textField(engine.client)).toMatchObject({ id: field.id, value: round === 0 || !more ? "one" : "more 0" })

				if (more) await set(`more ${String(round)}`)
			}

			// The drive's file is still the one opened.
			const drive = await engine.client.call("signatureHints", {})
			const unsaved = await engine.client.call("verifySignatures", { fields: drive })

			expect(unsaved.signatures.map(signature => signature.changes)).toEqual([null])

			const value = more ? "more 1" : "one"
			const bytes = await save()

			expect(bytes.subarray(0, source.length)).toEqual(source)
			expect(await pdfjsFieldValues(bytes)).toMatchObject({ [field.field]: value })

			const check = startEngine(bytes)

			await check.open()

			const report = await check.client.call("verifySignatures", { fields: await check.client.call("signatureHints", {}) })

			expect(report.signatures.map(signature => [signature.state, signature.changes?.allowed])).toEqual([["changed", true]])
			expect((await engine.client.call("saveEnd", { outcome: "saved", next: "continue" })).state).toMatchObject({
				dirty: false,
				ownFile: true
			})

			// Back past every save, to the file as opened, and forward again.
			for (let step = 0; step < (more ? 3 : 1); step++) await engine.client.call("undo", {})

			expect(await textField(engine.client)).toMatchObject({ value: "" })
			expect(await engine.client.call("state", {})).toMatchObject({ canUndo: false, dirty: true })
			await engine.client.call("redo", {})
			expect((await textField(engine.client)).value).toBe("one")
			await save()
		},
		TIMEOUT
	)

	it("holds one dropped save at a time in the heap, until the document reads another file", async () => {
		const source = signedFixture("approval-rsa.pdf")
		const { call, open } = localEdit(source)
		const pages = await call("widgets", { pages: [0] })
		const field = pages[0]?.widgets.find(entry => entry.type === "text")

		await call("dispatch", {
			command: "forms.setField",
			args: { page: 0, widget: field?.id, value: { kind: "text", text: "one" } }
		})

		const file = open()?.base
		const dropSave = async (): Promise<mupdf.Buffer> => {
			await call("saveBegin", { inputBytes: source.length, memory: PDF_DESKTOP_MEMORY, invalidateConfirmed: false })

			const buffer = open()?.edit?.output?.buffer

			if (buffer === undefined) throw new Error("no output")

			await call("saveEnd", { outcome: "failed", next: "continue" })
			expect(open()).toMatchObject({ source: buffer, heap: file, base: file })

			return buffer
		}

		const first = await dropSave()

		expect(first.pointer).not.toBe(0)

		const second = await dropSave()

		expect([first.pointer, second.pointer === 0]).toEqual([0, false])

		// The rebuild reads the file the history starts at.
		await call("undo", {})
		expect(second.pointer).toBe(0)
		expect(file?.pointer).not.toBe(0)
		await call("redo", {})

		const third = await dropSave()

		await call("saveBegin", { inputBytes: source.length, memory: PDF_DESKTOP_MEMORY, invalidateConfirmed: false })
		await call("saveEnd", { outcome: "saved", next: "continue" })
		expect(third.pointer).toBe(0)

		await call("saveBegin", { inputBytes: source.length, memory: PDF_DESKTOP_MEMORY, invalidateConfirmed: false })
		await call("saveEnd", { outcome: "copied", next: "continue" })

		const last = open()?.source

		await call("close", {})
		expect([last?.pointer, file?.pointer]).toEqual([0, 0])
	})

	it("ends a dropped save on a rebuilt document when its output does not open", async () => {
		const source = signedFixture("approval-rsa.pdf")
		const { call, open } = localEdit(source)
		const text = async () => (await call("widgets", { pages: [0] }))[0]?.widgets.find(entry => entry.type === "text")

		await call("dispatch", {
			command: "forms.setField",
			args: { page: 0, widget: (await text())?.id, value: { kind: "text", text: "one" } }
		})
		await call("saveBegin", { inputBytes: source.length, memory: PDF_DESKTOP_MEMORY, invalidateConfirmed: false })

		const buffer = open()?.edit?.output?.buffer

		vi.spyOn(mupdf.Document, "openDocument").mockImplementationOnce(() => {
			throw new Error("damaged")
		})
		expect((await call("saveEnd", { outcome: "failed", next: "continue" })).state).toMatchObject({ dirty: true, canUndo: true })
		expect(buffer?.pointer).toBe(0)
		expect((await text())?.value).toBe("one")

		const begun = await call("saveBegin", { inputBytes: source.length, memory: PDF_DESKTOP_MEMORY, invalidateConfirmed: false })
		const written = open()?.edit?.output?.buffer.asUint8Array().slice() ?? new Uint8Array()

		expect(begun).toMatchObject({ status: "written", versions: 3 })
		expect(written.subarray(0, source.length)).toEqual(source)
		expect(Object.values(await pdfjsFieldValues(written))).toContain("one")
		await call("saveEnd", { outcome: "copied", next: "continue" })
		await call("undo", {})
		expect((await text())?.value).toBe("")
		await call("close", {})
	})
})
