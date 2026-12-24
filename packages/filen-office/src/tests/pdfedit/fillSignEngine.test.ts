import { readFileSync } from "node:fs"
import { afterEach, describe, expect, it, vi } from "vitest"
import * as mupdf from "mupdf"
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs"
import { PDF_DESKTOP_MEMORY, type PdfWidgetSummary } from "../../core/pdfedit"
import { PDF_ALLOW_NONE, permissionsValue } from "../../core/pdfedit/security"
import { normalizeStrokes, PDF_SIGNATURE_MAX_POINTS } from "../../core/pdfedit/visualSignature"
import { flattenAnnotations } from "../../dom/pdfedit/annotations/flatten"
import type { PdfEngineClient } from "../../dom/pdfedit/client"
import { missingRequiredFields, placeVisualSignature, resetForm, setFieldValue } from "../../dom/pdfedit/fillSign"
import { cropPages, outsideCropRects } from "../../dom/pdfedit/pages/crop"
import { addPdfSignatureField } from "../../dom/pdfedit/sign"
import { prepareSignatureText } from "../../dom/pdfedit/signText"
import { makeFormPdf, makePdf } from "./fixtures"
import { startEngine, stopEngines, upload } from "./harness"
import { pdfjsHints } from "./pdfjsFixtures"
import { signedFixture, verifyBytes } from "../pdfSignFixtures"
import { budget } from "../timing"

// Forms and Fill & Sign as the editor runs them: the commands (one journal step each, undo and redo), the widgets'
// tab order, the required-fields check before a save, XFA removal, and the saved file read back by MuPDF and pdf.js.
// Fixtures: src/tests/fixtures/pdfforms (src/scripts/pdfFormFixtures.ts).

afterEach(stopEngines)

const TIMEOUT = budget(30_000)
// The /P bit for filling in form fields.
const PDF_FILL_FORMS = 1 << 8
const FIXTURES = new URL("../fixtures/pdfforms/", import.meta.url)

function fixture(name: string): Uint8Array {
	return new Uint8Array(readFileSync(new URL(name, FIXTURES)))
}

async function widgets(client: PdfEngineClient, page = 0): Promise<PdfWidgetSummary[]> {
	return (await client.call("widgets", { pages: [page] })).flatMap(entry => entry.widgets)
}

async function widget(client: PdfEngineClient, field: string, page = 0): Promise<PdfWidgetSummary> {
	const found = (await widgets(client, page)).find(entry => entry.field === field)

	if (found === undefined) throw new Error(`no widget ${field}`)

	return found
}

// The document as a save writes it (a copy: the session goes on).
async function saved(client: PdfEngineClient, inputBytes: number): Promise<Uint8Array> {
	const begun = await client.call("saveBegin", { inputBytes, memory: PDF_DESKTOP_MEMORY, invalidateConfirmed: false })

	if (begun.status !== "written") throw new Error("refused")

	const { bytes } = await upload(client)

	await client.call("saveEnd", { outcome: "copied", next: "continue" })

	return bytes
}

async function pdfjsAnnotations(bytes: Uint8Array): Promise<Record<string, unknown>[][]> {
	const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 })
	const pdf = await task.promise
	const pages: Record<string, unknown>[][] = []

	for (let index = 1; index <= pdf.numPages; index++)
		pages.push((await (await pdf.getPage(index)).getAnnotations()) as Record<string, unknown>[])

	await task.destroy()

	return pages
}

// The glyphs a widget's appearance draws, and how many of them have no outline in their face (the missing glyph).
function glyphs(widget: mupdf.PDFWidget | undefined): { missing: number; drawn: number } {
	let missing = 0
	let drawn = 0
	const list = widget?.toDisplayList()
	const count = (text: mupdf.Text): void => {
		text.walk({
			showGlyph: (_font, _matrix, glyph, unicode) => {
				if (glyph < 0 || unicode === 0x20) return
				if (glyph === 0) missing++
				else drawn++
			}
		})
	}

	list?.run(new mupdf.Device({ fillText: text => count(text) }), mupdf.Matrix.identity)
	list?.destroy()

	return { missing, drawn }
}

function pngSignature(width = 90, height = 30): Uint8Array {
	const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, width, height], false)

	pixmap.clear(40)

	const png = pixmap.asPNG().slice()

	pixmap.destroy()

	return png
}

describe("form commands", () => {
	it(
		"fills every kind of field as one step each, refuses password and read-only fields, and saves",
		async () => {
			const source = fixture("acroform.pdf")
			const engine = startEngine(source)

			await engine.open()

			const set = async (field: string, value: unknown, page = 0) =>
				engine.client.call("dispatch", {
					command: "forms.setField",
					args: { page, widget: (await widget(engine.client, field, page)).id, value }
				})

			await set("name", { kind: "text", text: "Jane Doe" })
			await set("code", { kind: "text", text: "AB12CD99" })
			await set("agree", { kind: "checkbox", checked: true })
			await set("country", { kind: "choice", values: ["France"] })
			await set("city", { kind: "text", text: "Hamburg" })

			const toppings = await set("toppings", { kind: "choice", values: ["Olives", "Cheese"] })

			expect(toppings.widgets[0]?.widgets.find(entry => entry.field === "toppings")?.selected).toEqual(["Cheese", "Olives"])

			// The radio group's other button is on page 1: both pages change.
			const radio = await set("choice", { kind: "radio" }, 1)

			expect(radio.pages).toEqual([0, 1])
			expect((await widget(engine.client, "choice", 0)).value).toBe("B")

			await expect(set("password", { kind: "text", text: "s3cret" })).rejects.toMatchObject({ failure: "notAllowed" })
			await expect(set("readonly", { kind: "text", text: "x" })).rejects.toMatchObject({ failure: "notAllowed" })
			await expect(set("country", { kind: "choice", values: ["Spain"] })).rejects.toMatchObject({ failure: "badRequest" })
			await expect(set("agree", { kind: "nonsense" })).rejects.toMatchObject({ failure: "badRequest" })

			const state = await engine.client.call("state", {})

			expect(state).toMatchObject({ undoLabel: "forms.setField", changes: ["formFill"] })

			await engine.client.call("undo", {})
			expect((await widget(engine.client, "choice", 0)).value).toBe("Off")
			await engine.client.call("redo", {})
			expect((await widget(engine.client, "choice", 0)).value).toBe("B")

			const bytes = await saved(engine.client, source.length)
			const values = new Map(
				(await pdfjsAnnotations(bytes)).flat().map(annotation => [String(annotation["fieldName"]), annotation["fieldValue"]])
			)

			expect(values.get("name")).toBe("Jane Doe")
			expect(values.get("code")).toBe("AB12CD")
			expect(values.get("agree")).toBe("Yes")
			expect(values.get("country")).toEqual(["France"])
			expect(values.get("city")).toEqual(["Hamburg"])
			expect(values.get("toppings")).toEqual(["Cheese", "Olives"])
			// Never written.
			expect(values.get("password")).toBe("")
		},
		TIMEOUT
	)

	it(
		"reports the required fields still empty and clears the form",
		async () => {
			const engine = startEngine(fixture("acroform.pdf"))

			await engine.open()

			const required = await widget(engine.client, "required")

			expect(await engine.client.call("requiredFields", {})).toEqual({ count: 1, first: { page: 0, widget: required.id } })

			await engine.client.call("dispatch", {
				command: "forms.setField",
				args: { page: 0, widget: required.id, value: { kind: "text", text: "done" } }
			})
			expect(await engine.client.call("requiredFields", {})).toEqual({ count: 0, first: null })

			const reset = await engine.client.call("dispatch", { command: "forms.reset", args: {} })

			expect(reset.pages).toEqual([0, 1])
			expect((await widget(engine.client, "required")).value).toBe("")
			expect((await engine.client.call("requiredFields", {})).count).toBe(1)
		},
		TIMEOUT
	)

	it.each(["approval-rsa.pdf", "certified-p2.pdf", "two-signatures.pdf"])(
		"clears a signed form's fields and keeps its signatures: %s",
		async name => {
			const source = signedFixture(name)
			const engine = startEngine(source)

			await engine.open()

			const before = (await pdfjsHints(source)) ?? []

			await engine.client.call("dispatch", {
				command: "forms.setField",
				args: { page: 0, widget: (await widget(engine.client, "Name")).id, value: { kind: "text", text: "Jane" } }
			})

			const reset = await engine.client.call("dispatch", { command: "forms.reset", args: {} })

			expect(reset.pages).toEqual([0])
			expect((await widget(engine.client, "Name")).value).toBe("")

			const bytes = await saved(engine.client, source.length)
			const { signatures } = await verifyBytes(bytes)

			expect(await pdfjsHints(bytes)).toEqual(before)
			expect(signatures).toHaveLength(before.length)
			expect(signatures.at(-1)?.changes).toEqual({ allowed: true, kinds: ["form"] })
		},
		TIMEOUT
	)

	it(
		"changes nothing when a signature locks every field",
		async () => {
			const source = signedFixture("fieldmdp-locked-filled.pdf")
			const engine = startEngine(source)

			await engine.open()

			const reset = await engine.client.call("dispatch", { command: "forms.reset", args: {} })

			expect(reset.pages).toEqual([])
			expect(reset.state.dirty).toBe(false)
			expect((await widget(engine.client, "Name")).value).toBe("Mallory")
			expect((await engine.client.call("requiredFields", {})).count).toBe(0)
		},
		TIMEOUT
	)

	it(
		"draws text in scripts MuPDF has no face for, after undo and in the saved file",
		async () => {
			const source = fixture("acroform.pdf")
			const engine = startEngine(source)

			await engine.open()

			const set = async (field: string, text: string) =>
				engine.client.call("dispatch", {
					command: "forms.setField",
					args: { page: 0, widget: (await widget(engine.client, field)).id, value: { kind: "text", text } }
				})
			const texts = {
				name: "สมชาย ใจดี",
				notes: "प्रिया\nবাংলা",
				zip: "דוד",
				required: "Nguyễn Văn Đức",
				city: "مرحبا"
			}

			for (const [field, text] of Object.entries(texts)) await set(field, text)

			// The faces the undone steps embedded are embedded again.
			for (let step = 0; step < 5; step++) await engine.client.call("undo", {})
			for (const [field, text] of Object.entries(texts)) await set(field, text)

			const reopened = new mupdf.PDFDocument(await saved(engine.client, source.length))
			const page = reopened.loadPage(0)

			for (const [field, text] of Object.entries(texts)) {
				const found = page.getWidgets().find(entry => entry.getName() === field)

				expect(found?.getValue()).toBe(text)
				expect(glyphs(found)).toEqual({ missing: 0, drawn: expect.toSatisfy((count: number) => count > 2) })
			}

			page.destroy()
			reopened.destroy()
		},
		TIMEOUT
	)

	it(
		"removes a hybrid form's XFA as an undoable step",
		async () => {
			const source = fixture("hybrid-xfa.pdf")
			const engine = startEngine(source)

			await engine.open()
			expect((await engine.client.call("state", {})).form.xfa).toBe("hybrid")

			await engine.client.call("dispatch", { command: "forms.removeXfa", args: {} })
			// Counted as a content change: a signed document's save would invalidate its signatures.
			expect(await engine.client.call("state", {})).toMatchObject({ form: { xfa: "none" }, changes: ["content"] })

			await engine.client.call("undo", {})
			expect((await engine.client.call("state", {})).form.xfa).toBe("hybrid")

			await engine.client.call("redo", {})

			const reopened = new mupdf.PDFDocument(await saved(engine.client, source.length))

			expect(reopened.getTrailer().get("Root", "AcroForm", "XFA").isNull()).toBe(true)
			reopened.destroy()
		},
		TIMEOUT
	)

	it(
		"counts removing a signed form's XFA as invalidating its signatures, and goes on with the file that rewrote them",
		async () => {
			// A signed form given an XFA packet afterwards (a hybrid form the signer signed).
			const signed = new mupdf.PDFDocument(readFileSync(new URL("../fixtures/pdfsign/approval-rsa.pdf", import.meta.url)))

			signed.getTrailer().get("Root", "AcroForm").put("XFA", signed.newString("<xdp:xdp/>"))

			const source = signed.saveToBuffer("incremental").asUint8Array().slice()

			signed.destroy()

			const engine = startEngine(source)

			await engine.open()
			expect(await engine.client.call("state", {})).toMatchObject({ tools: { formFill: null }, form: { xfa: "hybrid" } })

			await engine.client.call("dispatch", { command: "forms.removeXfa", args: {} })

			const begun = await engine.client.call("saveBegin", {
				inputBytes: source.length,
				memory: PDF_DESKTOP_MEMORY,
				invalidateConfirmed: false
			})

			expect(begun).toMatchObject({ status: "refused", reason: "invalidatesSignatures", plan: { mode: "full" } })

			// Confirmed: the rewrite becomes the file, and the engine goes on with it, so its signature check reads the
			// written file, never the signed one it opened.
			const before = await engine.client.call("verifySignatures", { fields: await pdfjsHints(source) })

			expect(before.signatures[0]?.state).not.toBe("invalid")

			const confirmed = await engine.client.call("saveBegin", {
				inputBytes: source.length,
				memory: PDF_DESKTOP_MEMORY,
				invalidateConfirmed: true
			})

			expect(confirmed).toMatchObject({ status: "written", plan: { mode: "full", invalidates: ["Signature1"] } })
			const { bytes: written } = await upload(engine.client)

			const ended = await engine.client.call("saveEnd", { outcome: "saved", next: "continue" })

			expect(ended).toMatchObject({ history: "reset", state: { dirty: false, form: { xfa: "none" } } })

			const after = await engine.client.call("verifySignatures", { fields: await pdfjsHints(written) })

			expect(after.signatures[0]?.state).toBe("invalid")

			// The file it now reads is its own: the hints for it are the engine's reading, as pdf.js would read the same
			// bytes, and the check against them is the verdict; the opened file's hints no longer describe it.
			expect(ended.state.ownFile).toBe(true)

			const own = await engine.client.call("signatureHints", {})

			expect(own).toEqual(await pdfjsHints(written))
			expect((await engine.client.call("verifySignatures", { fields: own })).signatures[0]?.state).toBe("invalid")
			expect((await engine.client.call("verifySignatures", { fields: await pdfjsHints(source) })).signatures[0]).toMatchObject({
				unverifiableReason: "parserMismatch"
			})
		},
		TIMEOUT
	)

	it(
		"orders a page's widgets by its structure tree when /Tabs is /S",
		async () => {
			const document = new mupdf.PDFDocument(fixture("acroform.pdf"))
			const page = document.findPage(0)
			const annots = page.get("Annots")
			const widgetsInOrder: mupdf.PDFObject[] = []

			for (let index = 0; index < annots.length; index++) widgetsInOrder.push(annots.get(index))

			// The structure reaches the page's widgets in reverse order.
			const kids = document.newArray()

			for (const annotation of [...widgetsInOrder].reverse()) {
				const objr = document.newDictionary()

				objr.put("Type", document.newName("OBJR"))
				objr.put("Obj", annotation)
				kids.push(objr)
			}

			const element = document.addObject(document.newDictionary())

			element.put("S", document.newName("Form"))
			element.put("K", kids)

			const root = document.addObject(document.newDictionary())

			root.put("Type", document.newName("StructTreeRoot"))
			root.put("K", element)
			document.getTrailer().get("Root").put("StructTreeRoot", root)
			page.put("Tabs", document.newName("S"))

			const bytes = document.saveToBuffer("garbage=no").asUint8Array().slice()
			const annotationOrder = widgetsInOrder.map(annotation => annotation.asIndirect())

			document.destroy()

			const engine = startEngine(bytes)

			await engine.open()

			const ordered = await widgets(engine.client)

			expect(ordered.map(entry => entry.id)).toEqual(annotationOrder.filter(id => ordered.some(entry => entry.id === id)).reverse())

			// Page 1 has no /Tabs: annotation order.
			const second = await widgets(engine.client, 1)

			expect(second.map(entry => entry.field)).toEqual(["choice", "page2"])
		},
		TIMEOUT
	)
})

describe("Fill & Sign commands", () => {
	it(
		"places text, marks, a drawn and an image signature as steps; undo and redo; saved for MuPDF and pdf.js",
		async () => {
			const source = fixture("acroform.pdf")
			const engine = startEngine(source)

			await engine.open()

			const strokes = normalizeStrokes([
				[0, 0, 30, 40, 60, 0],
				[10, 20, 50, 20]
			])

			if (strokes === null) throw new Error("no strokes")

			const place = (command: string, args: Record<string, unknown>) =>
				engine.client.call("dispatch", { command, args: { page: 1, author: "Jane Doe", ...args } })

			const text = await place("fillSign.text", {
				box: [300, 100, 500, 130],
				text: "Signed in Berlin",
				font: "sans",
				size: 14,
				color: [0, 0, 0]
			})

			expect(text.pages).toEqual([1])
			expect(text.state).toMatchObject({ undoLabel: "fillSign.text", changes: ["annotate"] })

			await place("fillSign.mark", { box: [100, 200, 120, 220], mark: "check", color: [0, 0, 0] })
			await place("fillSign.mark", { box: [130, 200, 150, 220], mark: "cross", color: [0, 0, 0] })
			await place("fillSign.mark", { box: [160, 205, 170, 215], mark: "dot", color: [0, 0, 0] })
			await place("fillSign.signature", { box: [100, 300, 400, 400], role: "signature", signature: strokes })

			const image = await place("fillSign.signature", {
				box: [100, 450, 220, 490],
				role: "initials",
				signature: { kind: "image", png: pngSignature(), width: 90, height: 30 }
			})

			expect(image.state.changes).toEqual(expect.arrayContaining(["annotate", "visualSign"]))

			// Refused: a box off the page, a picture that is not a PNG, an unknown mark.
			await expect(place("fillSign.mark", { box: [5000, 5000, 5020, 5020], mark: "check", color: [0, 0, 0] })).rejects.toMatchObject({
				failure: "badRequest"
			})
			await expect(
				place("fillSign.signature", {
					box: [100, 450, 220, 490],
					role: "signature",
					signature: { kind: "image", png: new Uint8Array([1, 2, 3]), width: 1, height: 1 }
				})
			).rejects.toMatchObject({ failure: "badRequest" })
			await expect(place("fillSign.mark", { box: [10, 10, 30, 30], mark: "star", color: [0, 0, 0] })).rejects.toMatchObject({
				failure: "badRequest"
			})

			await engine.client.call("undo", {})

			const afterUndo = new mupdf.PDFDocument(await saved(engine.client, source.length))

			expect(
				afterUndo
					.loadPage(1)
					.getAnnotations()
					.map(annotation => annotation.getType())
			).toEqual(["FreeText", "Ink", "Ink", "Circle", "Ink"])
			afterUndo.destroy()

			await engine.client.call("redo", {})

			const bytes = await saved(engine.client, source.length)
			const reopened = new mupdf.PDFDocument(bytes)
			const annotations = reopened.loadPage(1).getAnnotations()

			expect(annotations.map(annotation => annotation.getType())).toEqual(["FreeText", "Ink", "Ink", "Circle", "Ink", "Stamp"])
			expect(annotations.every(annotation => annotation.getAuthor() === "Jane Doe")).toBe(true)
			expect(annotations[4]?.getSubject()).toBe("Signature")
			expect(annotations[5]?.getSubject()).toBe("Initials")
			reopened.destroy()

			const theirs = (await pdfjsAnnotations(bytes))[1]?.map(annotation => annotation["subtype"]) ?? []

			expect(theirs).toEqual(expect.arrayContaining(["FreeText", "Ink", "Circle", "Stamp"]))
		},
		TIMEOUT
	)
})

describe("a visual signature on a signed or restricted document", () => {
	const args = {
		page: 0,
		author: "Jane Doe",
		box: [100, 300, 200, 340],
		role: "signature",
		signature: { kind: "strokes", width: 100, height: 40, strokes: [[0, 0, 50, 40, 100, 0]] }
	}

	it(
		"is refused where the certification allows no annotation, as a mark is",
		async () => {
			const engine = startEngine(signedFixture("certified-p2.pdf"))

			await engine.open()
			expect((await engine.client.call("state", {})).tools).toMatchObject({ sign: null, visualSign: "signed" })
			await expect(engine.client.call("dispatch", { command: "fillSign.signature", args })).rejects.toMatchObject({
				failure: "notAllowed"
			})
			expect((await engine.client.call("state", {})).dirty).toBe(false)
		},
		TIMEOUT
	)

	it.each(["certified-p3.pdf", "approval-rsa.pdf"])(
		"is saved as a change the signer allowed: %s",
		async name => {
			const source = signedFixture(name)
			const engine = startEngine(source)

			await engine.open()
			await engine.client.call("dispatch", { command: "fillSign.signature", args })

			const bytes = await saved(engine.client, source.length)

			expect(bytes.subarray(0, source.length)).toEqual(source)
			expect((await verifyBytes(bytes)).signatures.at(-1)?.changes).toEqual({ allowed: true, kinds: ["annotation"] })
		},
		TIMEOUT
	)

	it(
		"is placed on a file whose author allows only filling in forms",
		async () => {
			const document = new mupdf.PDFDocument(makeFormPdf())
			const restricted = document
				.saveToBuffer({
					encrypt: "aes-256",
					"owner-password": "owner",
					"user-password": "",
					permissions: permissionsValue(PDF_ALLOW_NONE) | PDF_FILL_FORMS
				})
				.asUint8Array()
				.slice()

			document.destroy()

			const engine = startEngine(restricted)

			await engine.open()
			expect((await engine.client.call("state", {})).tools).toMatchObject({ annotate: "restricted", visualSign: null })
			expect((await engine.client.call("dispatch", { command: "fillSign.signature", args })).pages).toEqual([0])
		},
		TIMEOUT
	)

	it(
		"takes a stroke of one point over the limit, as saved signatures may hold, and no longer one",
		async () => {
			const engine = startEngine(makePdf({ pages: 1 }))

			await engine.open()

			const place = (points: number) => {
				const stroke = Array.from({ length: points * 2 }, (_, index) => index % 40)

				return engine.client.call("dispatch", {
					command: "fillSign.signature",
					args: { ...args, signature: { ...args.signature, strokes: [stroke] } }
				})
			}

			expect((await place(PDF_SIGNATURE_MAX_POINTS + 1)).pages).toEqual([0])
			await expect(place(PDF_SIGNATURE_MAX_POINTS + 2)).rejects.toMatchObject({ failure: "badRequest" })
		},
		TIMEOUT
	)
})

describe("signature pictures and the memory budget", () => {
	const memory = { ...PDF_DESKTOP_MEMORY, editMaxBytes: 8 * 1024 * 1024 }

	const signFieldArgs = (png: Uint8Array) => ({
		placement: { kind: "rect", page: 0, rect: [320, 100, 520, 160] },
		visual: { kind: "image", png },
		lines: [],
		name: null,
		reason: null,
		location: null,
		time: 0,
		certify: null,
		capacity: 1024
	})

	it(
		"refuses a flat signature picture whose decoded pixels exceed the budget, in both commands, and keeps the engine usable",
		async () => {
			const engine = startEngine(makePdf({ pages: 1 }))

			await engine.open(undefined, memory)

			// A few kilobytes of PNG, 16 MB of pixels (RGB and an alpha channel's worth).
			const flat = pngSignature(2000, 2000)

			expect(flat.length).toBeLessThan(1024 * 1024)
			await expect(
				engine.client.call("dispatch", {
					command: "fillSign.signature",
					args: {
						page: 0,
						author: "",
						box: [100, 450, 220, 490],
						role: "signature",
						signature: { kind: "image", png: flat, width: 1, height: 1 }
					}
				})
			).rejects.toMatchObject({ failure: "overBudget" })
			await expect(engine.client.call("dispatch", { command: "sign.addField", args: signFieldArgs(flat) })).rejects.toMatchObject({
				failure: "overBudget"
			})

			// Not poisoned: a picture of a signature's size is placed by either command.
			const placed = await engine.client.call("dispatch", {
				command: "fillSign.signature",
				args: {
					page: 0,
					author: "",
					box: [100, 450, 220, 490],
					role: "initials",
					signature: { kind: "image", png: pngSignature(), width: 90, height: 30 }
				}
			})

			expect(placed.pages).toEqual([0])

			const field = await engine.client.call("dispatch", { command: "sign.addField", args: signFieldArgs(pngSignature()) })

			expect(field.pages).toEqual([0])
		},
		TIMEOUT
	)

	it(
		"places a signature's text laid out by the engine, takes it back and refuses it without its layout or with another's",
		async () => {
			const engine = startEngine(makePdf({ pages: 1 }))

			await engine.open()

			const lines = ["John Smith によるデジタル署名", "日付: 2026年12月24日"]
			const base = { ...signFieldArgs(pngSignature()), lines }
			const place = (args: object) =>
				engine.client.call("dispatch", { command: "sign.addField", args: { ...base, ...args }, pages: [0] })
			const widgets = async () => (await engine.client.call("widgets", { pages: [0] }))[0]?.widgets.length ?? 0

			await expect(place({})).rejects.toMatchObject({ failure: "notAllowed", message: "sign.textLayout" })
			expect(await widgets()).toBe(0)

			const layout = await prepareSignatureText(lines, "ja", args => engine.client.call("textPrepare", args))

			if (layout === null) throw new Error("no layout")

			expect(layout.missing).toBe(false)

			for (const malformed of [
				{ ...layout, extents: layout.extents.slice(1) },
				{
					...layout,
					extents: [
						[0, Number.NaN],
						[0, 1]
					]
				},
				{
					...layout,
					extents: [
						[5, 1],
						[0, 1]
					]
				},
				{ ...layout, bytes: new Uint8Array() },
				null
			])
				await expect(place({ layout: malformed })).rejects.toMatchObject({ failure: "badRequest" })

			// Bytes that are no PDF: abandoned whole.
			await expect(place({ layout: { ...layout, bytes: new Uint8Array(64) } })).rejects.toBeDefined()
			expect(await widgets()).toBe(0)

			expect((await place({ layout })).state).toMatchObject({ undoLabel: "sign.addField" })
			expect(await widgets()).toBe(1)

			await engine.client.call("signDiscard", { pages: [0] })
			expect(await widgets()).toBe(0)
		},
		TIMEOUT
	)

	it("destroys the signature picture when stamping it throws", () => {
		const document = new mupdf.PDFDocument(makePdf({ pages: 1 }))
		const destroy = vi.spyOn(mupdf.Image.prototype, "destroy")

		vi.spyOn(mupdf.PDFAnnotation.prototype, "setStampImage").mockImplementation(() => {
			throw new Error("out of memory")
		})

		try {
			expect(() =>
				placeVisualSignature(
					mupdf,
					document.loadPage(0),
					{ kind: "image", png: pngSignature(), width: 90, height: 30 },
					{
						box: [100, 450, 220, 490],
						role: "signature",
						author: "",
						date: new Date(0)
					}
				)
			).toThrow("out of memory")
			expect(destroy).toHaveBeenCalledTimes(1)
		} finally {
			vi.restoreAllMocks()
			document.destroy()
		}
	})

	it("destroys the signature field's picture when adding it to the document throws", () => {
		const document = new mupdf.PDFDocument(makePdf({ pages: 1 }))
		const destroy = vi.spyOn(mupdf.Image.prototype, "destroy")

		vi.spyOn(document, "addImage").mockImplementation(() => {
			throw new Error("out of memory")
		})

		try {
			expect(() =>
				addPdfSignatureField(mupdf, document, {
					placement: { kind: "rect", page: 0, rect: [320, 100, 520, 160] },
					visual: { kind: "image", png: pngSignature() },
					lines: [],
					name: null,
					reason: null,
					location: null,
					time: new Date(0),
					certify: null,
					capacity: 1024
				})
			).toThrow("out of memory")
			expect(destroy).toHaveBeenCalledTimes(1)
		} finally {
			vi.restoreAllMocks()
			document.destroy()
		}
	})
})

describe("pages the form and page tools load", () => {
	// The fills of pure red the page draws with its annotations: one per square, drawn or baked.
	function redFills(page: mupdf.PDFPage): number {
		let fills = 0
		const device = new mupdf.Device({
			fillPath: (_path, _evenOdd, _ctm, _colorspace, color) => {
				if (color[0] === 1 && color[1] === 0 && color[2] === 0) fills++
			}
		})

		page.run(device, mupdf.Matrix.identity)
		device.close()

		return fills
	}

	// The form fixture with a red square annotation on each page.
	function formWithSquares(): mupdf.PDFDocument {
		const document = new mupdf.PDFDocument(makeFormPdf())

		for (let index = 0; index < document.countPages(); index++) {
			const page = document.loadPage(index)
			const square = page.createAnnotation("Square")

			square.setRect([300, 300, 400, 400])
			square.setInteriorColor([1, 0, 0])
			square.setColor([1, 0, 0])
			square.update()
			page.destroy()
		}

		return document
	}

	function expectFlattened(document: mupdf.PDFDocument): void {
		for (let index = 0; index < document.countPages(); index++) {
			const page = document.loadPage(index)

			expect(page.getAnnotations()).toEqual([])
			expect(redFills(page)).toBe(1)
			page.destroy()
		}
	}

	it("leaves no page open after the required-fields check, so a flatten shows at once", () => {
		const document = formWithSquares()

		missingRequiredFields(document)
		resetForm(document)
		flattenAnnotations(document)
		expectFlattened(document)
	})

	it("leaves no page open after a crop, so a flatten shows at once", () => {
		const document = formWithSquares()

		cropPages(document, [0, 1], { top: 10, right: 10, bottom: 10, left: 10 })
		outsideCropRects(document, [0, 1], { top: 10, right: 10, bottom: 10, left: 10 })
		flattenAnnotations(document)
		expectFlattened(document)
	})

	it("updates every widget of a field on every page with one walk of the page tree", () => {
		const pages = 20
		const document = new mupdf.PDFDocument(makePdf({ pages }))
		const font = document.addSimpleFont(new mupdf.Font("Helvetica"))
		const field = document.addObject({ FT: "Tx", T: document.newString("initials"), DA: document.newString("/Helv 10 Tf 0 g") })
		const kids = document.newArray()

		for (let index = 0; index < pages; index++) {
			const page = document.findPage(index)
			const widget = document.addObject({ Type: "Annot", Subtype: "Widget", F: 4, Parent: field, P: page, Rect: [72, 72, 172, 92] })

			page.put("Annots", [widget])
			kids.push(widget)
		}

		field.put("Kids", kids)
		document
			.getTrailer()
			.get("Root")
			.put("AcroForm", document.addObject({ Fields: [field], DR: { Font: { Helv: font } } }))

		const first = document.loadPage(0)
		const widget = first.getWidgets()[0]

		if (widget === undefined) throw new Error("no widget")

		const findPage = vi.spyOn(document, "findPage")
		const touched = setFieldValue(document, first, 0, widget.getObject().asIndirect(), { kind: "text", text: "AB" })

		expect(findPage.mock.calls.length).toBeLessThanOrEqual(pages)
		expect(touched.sort((a, b) => a - b)).toEqual(Array.from({ length: pages }, (_, index) => index))
		first.destroy()

		for (let index = 0; index < pages; index++) {
			const page = document.loadPage(index)

			expect(page.getWidgets()[0]?.getValue()).toBe("AB")
			expect(page.getWidgets()[0]?.getObject().get("AP", "N").readStream().asString()).toContain("AB")
			page.destroy()
		}
	})

	it("signs into a field whose widget names no page, found through the page's annotations", () => {
		const document = new mupdf.PDFDocument(makePdf({ pages: 2 }))
		const widget = document.addObject({
			Type: "Annot",
			Subtype: "Widget",
			FT: "Sig",
			T: document.newString("Sig1"),
			F: 4,
			Rect: [72, 72, 272, 132]
		})

		document.findPage(1).put("Annots", [widget])
		document
			.getTrailer()
			.get("Root")
			.put("AcroForm", document.addObject({ Fields: [widget] }))

		const draft = addPdfSignatureField(mupdf, document, {
			placement: { kind: "field", name: "Sig1" },
			visual: null,
			lines: ["Signed"],
			name: null,
			reason: null,
			location: null,
			time: new Date(0),
			certify: null,
			capacity: 1024
		})

		expect(draft.pages).toEqual([1])
	})
})
