import { readFileSync } from "node:fs"
import { afterEach, describe, expect, it } from "vitest"
import * as mupdf from "mupdf"
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs"
import { PDF_DESKTOP_MEMORY, type PdfWidgetSummary } from "../../core/pdfedit"
import type { PdfEngineClient } from "../../dom/pdfedit/client"
import { collectFields } from "../../dom/pdfedit/fields"
import { detectedFieldName, detectPageFields, lineArt, PDF_DETECT_MAX_SEGMENTS } from "../../dom/pdfedit/formDetect"
import { readPageFields } from "../../dom/pdfedit/fillSign/fields"
import { addFormField, deleteFormField, formFieldNames, updateFormField } from "../../dom/pdfedit/formDesign"
import { startEngine, stopEngines, upload } from "./harness"
import { arimoCodes, makeDocument } from "./textEditFixtures"
import { budget } from "../timing"

// Preparing a form in the editor: fields of every kind added, their properties changed, moved, deleted and detected
// on a flat page, each one undo step; the saved file read back by MuPDF and pdf.js as a fillable form.

afterEach(stopEngines)

const TIMEOUT = budget(30_000)

// A flat form: "Name:" before a run of underscores, an empty box labelled on its left, a small square before
// "Subscribe", a blank rule after "Signature", text sitting on an underline, and a table grid of empty cells.
function flatFormPdf(): Uint8Array {
	const document = new mupdf.PDFDocument()
	const font = document.addSimpleFont(new mupdf.Font("Helvetica"))
	const content = [
		"BT /F1 12 Tf 72 760 Td (Name: ______________________) Tj ET",
		"BT /F1 12 Tf 72 700 Td (City) Tj ET",
		"0 G 1 w 140 694 200 22 re S",
		"0 G 1 w 72 646 12 12 re S",
		"BT /F1 12 Tf 92 648 Td (Subscribe) Tj ET",
		"BT /F1 12 Tf 72 600 Td (Signature) Tj ET",
		"0 G 1 w 150 598 m 350 598 l S",
		"BT /F1 12 Tf 72 550 Td (Underlined heading) Tj ET",
		"0 G 1 w 72 548 m 200 548 l S",
		"0 G 1 w 72 400 m 372 400 l S 72 380 m 372 380 l S 72 360 m 372 360 l S",
		"0 G 1 w 72 360 m 72 400 l S 222 360 m 222 400 l S 372 360 m 372 400 l S"
	].join("\n")

	document.insertPage(-1, document.addPage([0, 0, 595, 842], 0, document.addObject({ Font: { F1: font } }), content))
	document.insertPage(-1, document.addPage([0, 0, 595, 842], 90, document.addObject({ Font: { F1: font } }), ""))

	const saved = document.saveToBuffer("compress").asUint8Array().slice()

	document.destroy()

	return saved
}

async function widgets(client: PdfEngineClient, page = 0): Promise<PdfWidgetSummary[]> {
	return (await client.call("widgets", { pages: [page] })).flatMap(entry => entry.widgets)
}

async function widget(client: PdfEngineClient, field: string, page = 0): Promise<PdfWidgetSummary> {
	const found = (await widgets(client, page)).find(entry => entry.field === field)

	if (found === undefined) throw new Error(`no widget ${field}`)

	return found
}

async function saved(client: PdfEngineClient, inputBytes: number): Promise<Uint8Array> {
	const begun = await client.call("saveBegin", { inputBytes, memory: PDF_DESKTOP_MEMORY, invalidateConfirmed: false })

	if (begun.status !== "written") throw new Error("refused")

	const { bytes } = await upload(client)

	await client.call("saveEnd", { outcome: "copied", next: "continue" })

	return bytes
}

async function pdfjsFields(bytes: Uint8Array): Promise<Record<string, unknown>[]> {
	const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 })
	const pdf = await task.promise
	const fields: Record<string, unknown>[] = []

	for (let index = 1; index <= pdf.numPages; index++)
		fields.push(...((await (await pdf.getPage(index)).getAnnotations()) as Record<string, unknown>[]))

	await task.destroy()

	return fields
}

describe("form authoring commands", () => {
	it(
		"adds a field of every kind, each one undo step, and saves a form pdf.js fills",
		async () => {
			const source = flatFormPdf()
			const engine = startEngine(source)

			await engine.open()

			const add = (args: Record<string, unknown>) =>
				engine.client.call("dispatch", {
					command: "forms.addField",
					args: { page: 0, name: null, group: null, tooltip: "", ...args }
				})

			const text = await add({ kind: "text", rect: [100, 100, 260, 122], tooltip: "Your name" })

			expect(text.created).toMatchObject({ page: 0 })
			expect(text.widgets[0]?.widgets).toEqual([
				expect.objectContaining({
					id: text.created?.id,
					type: "text",
					field: "Text1",
					label: "Your name",
					rect: [100, 720, 260, 742]
				})
			])

			await add({ kind: "checkbox", rect: [100, 140, 114, 154] })
			await add({ kind: "combobox", rect: [100, 170, 260, 192] })
			await add({ kind: "listbox", rect: [100, 200, 260, 260] })
			await add({ kind: "radio", rect: [100, 280, 114, 294] })
			await add({ kind: "radio", rect: [130, 280, 144, 294], group: "Group1" })
			await add({ kind: "text", rect: [50, 50, 200, 72], page: 1 })

			const page = await widgets(engine.client)

			expect(page.map(entry => [entry.type, entry.field, entry.onState])).toEqual([
				["text", "Text1", null],
				["checkbox", "Check Box1", "Yes"],
				["combobox", "Dropdown1", null],
				["listbox", "List Box1", null],
				["radio", "Group1", "Choice1"],
				["radio", "Group1", "Choice2"]
			])
			expect(page.filter(entry => entry.type === "checkbox" || entry.type === "radio").map(entry => entry.value)).toEqual([
				"Off",
				"Off",
				"Off"
			])

			const state = await engine.client.call("state", {})

			expect(state).toMatchObject({ undoLabel: "forms.addField", changes: ["content"], form: { fields: 6 } })

			// Names are checked: a taken one, a period, a group that is none.
			await expect(add({ kind: "text", rect: [10, 10, 60, 30], name: "Text1" })).rejects.toMatchObject({
				failure: "badRequest",
				message: "forms.nameTaken"
			})
			await expect(add({ kind: "text", rect: [10, 10, 60, 30], name: "a.b" })).rejects.toMatchObject({ message: "forms.badName" })
			await expect(add({ kind: "radio", rect: [10, 10, 24, 24], group: "Text1" })).rejects.toMatchObject({ message: "forms.noGroup" })
			await expect(add({ kind: "button", rect: [10, 10, 60, 30] })).rejects.toMatchObject({ failure: "badRequest" })
			await expect(add({ kind: "text", rect: [10, 10, 10.5, 30] })).rejects.toMatchObject({ failure: "badRequest" })

			await engine.client.call("undo", {})
			expect(await widgets(engine.client, 1)).toEqual([])
			await engine.client.call("undo", {})
			expect((await widgets(engine.client)).filter(entry => entry.type === "radio")).toHaveLength(1)
			await engine.client.call("redo", {})
			await engine.client.call("redo", {})
			expect((await engine.client.call("state", {})).form.fields).toBe(6)

			const bytes = await saved(engine.client, source.length)
			const fields = await pdfjsFields(bytes)

			expect(fields.map(field => [field["fieldType"], field["fieldName"]])).toEqual([
				["Tx", "Text1"],
				["Btn", "Check Box1"],
				["Ch", "Dropdown1"],
				["Ch", "List Box1"],
				["Btn", "Group1"],
				["Btn", "Group1"],
				["Tx", "Text2"]
			])

			const reopened = new mupdf.PDFDocument(bytes)
			const form = reopened.getTrailer().get("Root", "AcroForm")

			expect(form.get("DA").asString()).toBe("/Helv 0 Tf 0 g")
			expect(form.get("DR", "Font", "Helv", "BaseFont").asName()).toBe("Helvetica")
			expect(form.get("Fields").length).toBe(6)
			reopened.destroy()
		},
		TIMEOUT
	)

	it(
		"turns a rotated page's field appearance upright",
		async () => {
			const engine = startEngine(flatFormPdf())

			await engine.open()

			const added = await engine.client.call("dispatch", {
				command: "forms.addField",
				args: { page: 1, kind: "text", rect: [50, 50, 250, 72], name: null, group: null, tooltip: "" }
			})
			const created = added.widgets[0]?.widgets[0]

			expect(created?.rect).toEqual([50, 595 - 72, 250, 595 - 50])

			const bytes = await saved(engine.client, flatFormPdf().length)
			const reopened = new mupdf.PDFDocument(bytes)
			const widgetObject = reopened.loadPage(1).getWidgets()[0]?.getObject()

			expect(widgetObject?.get("MK", "R").asNumber()).toBe(90)
			reopened.destroy()
		},
		TIMEOUT
	)

	it(
		"changes a field's properties, refusing ones its kind lacks, and moves and deletes widgets",
		async () => {
			const source = flatFormPdf()
			const engine = startEngine(source)

			await engine.open()

			const dispatch = (command: string, args: Record<string, unknown>) =>
				engine.client.call("dispatch", { command: command as "forms.updateField", args: args as never })
			const add = (args: Record<string, unknown>) =>
				dispatch("forms.addField", { page: 0, name: null, group: null, tooltip: "", ...args })

			await add({ kind: "text", rect: [100, 100, 260, 122] })
			await add({ kind: "text", rect: [100, 130, 260, 152] })
			await add({ kind: "checkbox", rect: [100, 160, 114, 174] })
			await add({ kind: "combobox", rect: [100, 190, 260, 212] })
			await add({ kind: "radio", rect: [100, 220, 114, 234] })
			await add({ kind: "radio", rect: [130, 220, 144, 234], group: "Group1" })

			const update = async (field: string, properties: Record<string, unknown>, index = 0) =>
				dispatch("forms.updateField", {
					page: 0,
					widget: (await widgets(engine.client)).filter(entry => entry.field === field)[index]?.id,
					properties
				})

			await update("Text1", { name: "First name", tooltip: "Given name", required: true, multiline: true, maxLength: 20 })
			expect(await widget(engine.client, "First name")).toMatchObject({
				label: "Given name",
				required: true,
				multiline: true,
				maxLength: 20,
				readOnly: false
			})
			expect((await engine.client.call("state", {})).undoLabel).toBe("forms.updateField")

			await expect(update("Text2", { name: "First name" })).rejects.toMatchObject({ message: "forms.nameTaken" })
			await expect(update("Text2", { options: [] })).rejects.toMatchObject({ message: "forms.wrongKind" })
			await expect(update("Check Box1", { exportValue: "Off" })).rejects.toMatchObject({ message: "forms.badExportValue" })
			await expect(update("Text2", { colour: "red" })).rejects.toMatchObject({ failure: "badRequest" })

			await update("Dropdown1", {
				options: [
					{ value: "fr", label: "France" },
					{ value: "Spain", label: "Spain" }
				],
				editable: true
			})
			expect(await widget(engine.client, "Dropdown1")).toMatchObject({
				options: [
					{ value: "fr", label: "France" },
					{ value: "Spain", label: "Spain" }
				],
				editable: true
			})

			await update("Check Box1", { exportValue: "Agreed", readOnly: true })
			expect(await widget(engine.client, "Check Box1")).toMatchObject({ onState: "Agreed", readOnly: true })

			await update("Group1", { exportValue: "Left" })
			await update("Group1", { name: "Side", required: true }, 1)
			expect(
				(await widgets(engine.client))
					.filter(entry => entry.type === "radio")
					.map(entry => [entry.field, entry.onState, entry.required])
			).toEqual([
				["Side", "Left", true],
				["Side", "Choice2", true]
			])

			// The chosen button of a group goes: none is chosen.
			const radios = (await widgets(engine.client)).filter(entry => entry.type === "radio")

			await dispatch("forms.setField", { page: 0, widget: radios[0]?.id, value: { kind: "radio" } })
			expect((await widget(engine.client, "Side")).value).toBe("Left")

			const moved = await dispatch("forms.moveField", { page: 0, widget: radios[1]?.id, rect: [300, 300, 320, 320] })

			expect(moved.widgets[0]?.widgets.find(entry => entry.id === radios[1]?.id)?.rect).toEqual([300, 522, 320, 542])

			await dispatch("forms.deleteField", { page: 0, widget: radios[0]?.id })

			const left = (await widgets(engine.client)).filter(entry => entry.type === "radio")

			expect(left.map(entry => [entry.field, entry.value])).toEqual([["Side", "Off"]])

			await dispatch("forms.deleteField", { page: 0, widget: left[0]?.id })
			expect((await widgets(engine.client)).map(entry => entry.field)).toEqual(["First name", "Text2", "Check Box1", "Dropdown1"])
			expect((await engine.client.call("state", {})).form.fields).toBe(4)

			await dispatch("forms.deleteField", { page: 0, widget: (await widget(engine.client, "Text2")).id })

			const reopened = new mupdf.PDFDocument(await saved(engine.client, source.length))
			const fields = reopened.getTrailer().get("Root", "AcroForm", "Fields")

			// The emptied radio group left the field list with its last button.
			expect(Array.from({ length: fields.length }, (_, index) => fields.get(index).get("T").asString())).toEqual([
				"First name",
				"Check Box1",
				"Dropdown1"
			])
			reopened.destroy()
		},
		TIMEOUT
	)

	it(
		"detects a flat form's fields as one undo step, named by their labels",
		async () => {
			const source = flatFormPdf()
			const engine = startEngine(source)

			await engine.open()

			const detected = await engine.client.call("dispatch", { command: "forms.detectFields", args: { pages: [0, 1] } })

			expect(detected.pages).toEqual([0])

			const found = await widgets(engine.client)

			expect(found.map(entry => [entry.type, entry.field, entry.label])).toEqual([
				["text", "Name", "Name"],
				["text", "City", "City"],
				["checkbox", "Subscribe", "Subscribe"],
				["text", "Signature", "Signature"]
			])

			// Fields already there are never doubled.
			const again = await engine.client.call("dispatch", { command: "forms.detectFields", args: { pages: [0] } })

			expect(again.pages).toEqual([])
			expect(await widgets(engine.client)).toHaveLength(4)

			await engine.client.call("undo", {})
			await engine.client.call("undo", {})
			expect(await widgets(engine.client)).toHaveLength(0)
		},
		TIMEOUT
	)

	it(
		"refuses to change a form that holds XFA",
		async () => {
			const engine = startEngine(new Uint8Array(readFileSync(new URL("../fixtures/pdfforms/hybrid-xfa.pdf", import.meta.url))))

			await engine.open()
			await expect(
				engine.client.call("dispatch", {
					command: "forms.addField",
					args: { page: 0, kind: "text", rect: [10, 10, 100, 30], name: null, group: null, tooltip: "" }
				})
			).rejects.toMatchObject({ failure: "notAllowed", message: "forms.xfa" })
			await expect(engine.client.call("dispatch", { command: "forms.detectFields", args: { pages: [0] } })).rejects.toMatchObject({
				failure: "notAllowed"
			})

			const before = await widgets(engine.client)
			const field = before[0]?.id ?? 0

			for (const [command, args] of [
				["forms.updateField", { page: 0, widget: field, properties: { required: true } }],
				["forms.moveField", { page: 0, widget: field, rect: [300, 300, 400, 330] }],
				["forms.deleteField", { page: 0, widget: field }]
			] as const) {
				await expect(engine.client.call("dispatch", { command, args })).rejects.toMatchObject({
					failure: "notAllowed",
					message: "forms.xfa"
				})
			}

			expect(before).not.toEqual([])
			expect(await widgets(engine.client)).toEqual(before)
		},
		TIMEOUT
	)
})

describe("form field detection on a page", () => {
	it("reads the page's text and line art in page space", () => {
		const document = new mupdf.PDFDocument(flatFormPdf())
		const page = document.loadPage(0)

		try {
			const found = detectPageFields(mupdf, page)

			expect(found.map(field => field.kind)).toEqual(["text", "text", "checkbox", "text"])
			// The underscores' run, above the baseline.
			expect(found[0]?.rect[0]).toBeGreaterThan(100)
			expect(found[0]?.rect[3]).toBeGreaterThan(842 - 760)
			// The box, inset; the square as drawn.
			expect(found[1]?.rect).toEqual([141, 842 - 715, 339, 842 - 695])
			expect(found[2]?.rect).toEqual([72, 842 - 658, 84, 842 - 646])
		} finally {
			page.destroy()
			document.destroy()
		}
	})

	// Drawn from left to right, as the glyphs stand on the page: Hebrew words turned round.
	function drawnAt(x: number, y: number, ...parts: string[]): string {
		const text = parts.map(part => (/\p{Script=Hebrew}/u.test(part) ? [...part].reverse().join("") : part)).join("")

		return `BT /F5 14 Tf ${String(x)} ${String(y)} Td ${arimoCodes(text)} Tj ET`
	}

	// The fields found on a page of `content`: kind, left edge and label.
	function labels(...content: string[]): string[] {
		const document = makeDocument({ pages: [{ content: content.join("\n"), mediaBox: [0, 0, 420, 300] }] })
		const page = document.loadPage(0)

		try {
			return detectPageFields(mupdf, page).map(field => `${field.kind} ${String(Math.round(field.rect[0]))} ${field.label}`)
		} finally {
			page.destroy()
			document.destroy()
		}
	}

	it("finds every field of a right-to-left form and names it by the text on its right, a check box by that on its left", () => {
		const drawn = (x: number, ...parts: string[]): string => drawnAt(x, 240, ...parts)
		const [name, phone, surname, agree, no, blank] = ["שם", "טלפון", "משפחה", "מסכים", "לא", "__________"]

		expect(labels(drawn(60, blank, " :", phone, "   ", blank, " :", name))).toEqual([`text 60 ${phone}`, `text 190 ${name}`])
		expect(labels(drawn(60, blank, " :", surname, " ", name))).toEqual([`text 60 ${name} ${surname}`])
		// Each part drawn on its own.
		expect(labels(drawn(60, blank), drawn(142, ":", phone), drawn(220, blank), drawn(302, ":", name))).toEqual([
			`text 60 ${phone}`,
			`text 220 ${name}`
		])
		expect(labels("1 w 60 238 m 200 238 l S", drawn(205, ":", name))).toEqual([`text 60 ${name}`])
		// Two drawn boxes in one row, each with its label.
		expect(labels("1 w 60 236 80 20 re S 220 236 80 20 re S", drawn(146, ":", phone), drawn(306, ":", name))).toEqual([
			`text 61 ${phone}`,
			`text 221 ${name}`
		])
		expect(labels("1 w 200 240 12 12 re S 110 240 12 12 re S", drawn(90, no), drawn(150, agree))).toEqual([
			`checkbox 200 ${agree}`,
			`checkbox 110 ${no}`
		])
		// Boxes inside one line of text, a blank from the words around them.
		const [single, married, other, gap] = ["רווק", "נשוי", "אחר", "     "]

		expect(
			labels(
				"1 w 175 240 10 10 re S 133 240 10 10 re S 90 240 10 10 re S",
				drawnAt(60, 240, other, gap, married, gap, single, gap, ":", name)
			)
		).toEqual([`checkbox 175 ${single}`, `checkbox 133 ${married}`, `checkbox 90 ${other}`])
	})

	it("names the fields of a left-to-right form by the text on their left, a check box by that on its right, in any script", () => {
		const [hebrew, no, yes, surname, city, dates] = ["עברית", "לאלא", "מסכים", "משפחה", "בעירייה", "תאריכים"]
		const [cityLabel, dateLabel] = [`City / ${city}`, `Date / ${dates}`]

		// A list of languages, another box on one of its rows.
		expect(
			labels(
				"1 w 50 240 12 12 re S 50 200 12 12 re S 50 160 12 12 re S 200 200 12 12 re S",
				drawnAt(68, 240, "English"),
				drawnAt(68, 200, hebrew),
				drawnAt(68, 160, "Deutsch"),
				drawnAt(218, 200, "Polski")
			)
		).toEqual(["checkbox 50 English", `checkbox 50 ${hebrew}`, "checkbox 50 Deutsch", "checkbox 200 Polski"])
		expect(labels("1 w 50 240 12 12 re S 250 240 12 12 re S", drawnAt(68, 240, "No / ", no), drawnAt(268, 240, "Yes / ", yes))).toEqual(
			[`checkbox 50 No / ${no}`, `checkbox 250 Yes / ${yes}`]
		)
		// One label and its field, and two in a row, drawn as underscores, rules and boxes.
		expect(labels("1 w 160 236 100 20 re S", drawnAt(50, 240, "City / ", city))).toEqual([`text 161 ${cityLabel}`])
		expect(labels("1 w 100 238 m 200 238 l S", drawnAt(50, 240, surname))).toEqual([`text 100 ${surname}`])
		expect(
			labels(drawnAt(50, 240, "City / ", city, " ______"), drawnAt(210, 240, "Date / ", dates, " ______")).map(label =>
				label.replace(/^text \d+ /u, "")
			)
		).toEqual([cityLabel, dateLabel])
		expect(
			labels(
				"1 w 150 238 m 205 238 l S 310 238 m 400 238 l S",
				drawnAt(50, 240, "City / ", city),
				drawnAt(210, 240, "Date / ", dates)
			)
		).toEqual([`text 150 ${cityLabel}`, `text 310 ${dateLabel}`])
		expect(
			labels("1 w 150 236 55 20 re S 310 236 90 20 re S", drawnAt(50, 240, "City / ", city), drawnAt(210, 240, "Date / ", dates))
		).toEqual([`text 151 ${cityLabel}`, `text 311 ${dateLabel}`])
	})
})

describe("form field authoring in the document", () => {
	function onStatesOf(widget: mupdf.PDFObject): string[] {
		const states: string[] = []

		widget
			.get("AP", "N")
			.resolve()
			.forEach((_value, key) => {
				if (typeof key === "string" && key !== "Off") states.push(key)
			})

		return states
	}

	function blank(): { readonly document: mupdf.PDFDocument; readonly page: mupdf.PDFPage } {
		const document = new mupdf.PDFDocument()

		document.insertPage(-1, document.addPage([0, 0, 595, 842], 0, document.newDictionary(), ""))

		return { document, page: document.loadPage(0) }
	}

	it("drops a parent field left empty when its merged kid widget is deleted", () => {
		const { document, page } = blank()

		try {
			const id = addFormField(document, page, { kind: "text", rect: [10, 10, 100, 30], name: "b", group: null, tooltip: "" })
			const widget = document.newIndirect(id)
			const parent = document.addObject(document.newDictionary())
			const kids = document.newArray()
			const fields = document.getTrailer().get("Root", "AcroForm", "Fields")

			parent.put("T", document.newString("a"))
			kids.push(widget)
			parent.put("Kids", kids)
			widget.put("Parent", parent)
			fields.delete(0)
			fields.push(parent)

			expect(collectFields(document).fields.map(field => field.name)).toEqual(["a.b"])

			deleteFormField(document, page, id)

			expect(collectFields(document).fields).toEqual([])
			expect(formFieldNames(document).clashes("a")).toBe(false)
		} finally {
			page.destroy()
			document.destroy()
		}
	})

	it("adds a radio button to a group that is its own widget, and keeps one value when a list turns single", () => {
		const { document, page } = blank()

		try {
			const radio = addFormField(document, page, { kind: "radio", rect: [10, 10, 24, 24], name: "Solo", group: null, tooltip: "" })
			const object = document.newIndirect(radio)
			const group = object.get("Parent")

			// Collapse the group into one merged widget.
			object.put("T", document.newString("Solo"))
			object.put("FT", document.newName("Btn"))
			object.put("Ff", group.get("Ff"))
			object.delete("Parent")

			const fields = document.getTrailer().get("Root", "AcroForm", "Fields")

			object.put("TU", document.newString("Pick one"))
			fields.delete(0)
			fields.push(object)

			const order = document.newArray()

			order.push(object)
			document.getTrailer().get("Root", "AcroForm").put("CO", order)

			const added = addFormField(document, page, { kind: "radio", rect: [40, 10, 54, 24], name: null, group: "Solo", tooltip: "" })
			const records = collectFields(document).fields

			expect(records.map(field => [field.name, field.widgets.length])).toEqual([["Solo", 2]])

			const split = object.get("Parent")

			expect(split.isIndirect()).toBe(true)
			expect(document.newIndirect(added).get("Parent").asIndirect()).toBe(split.asIndirect())
			expect(fields.length).toBe(1)
			expect(fields.get(0).asIndirect()).toBe(split.asIndirect())
			expect(order.get(0).asIndirect()).toBe(split.asIndirect())
			expect(split.get("TU").asString()).toBe("Pick one")
			expect(object.get("T").isNull()).toBe(true)
			expect(object.get("Ff").isNull()).toBe(true)

			// Distinct on states keep the two buttons mutually exclusive.
			const first = onStatesOf(object)
			const second = onStatesOf(document.newIndirect(added))

			expect(first).toHaveLength(1)
			expect(second).toHaveLength(1)
			expect(second[0]).not.toBe(first[0])

			const list = addFormField(document, page, { kind: "listbox", rect: [10, 60, 160, 120], name: "List", group: null, tooltip: "" })

			updateFormField(document, page, 0, list, {
				multiSelect: true,
				options: [
					{ value: "a", label: "A" },
					{ value: "b", label: "B" }
				]
			})

			const field = document.newIndirect(list)
			const values = document.newArray()

			values.push(document.newString("b"))
			values.push(document.newString("a"))
			field.put("V", values)
			updateFormField(document, page, 0, list, { multiSelect: false })

			expect(field.get("V").isString()).toBe(true)
			expect(field.get("V").asString()).toBe("b")
		} finally {
			page.destroy()
			document.destroy()
		}
	})

	// A radio group "Pick" of three buttons as Acrobat writes one: on states named by index, the export values in /Opt
	// (ISO 32000-1 §12.7.4.2.4), the third button its default. `add` puts another button in the group.
	function indexedGroup(document: mupdf.PDFDocument, page: mupdf.PDFPage, labels = ["Yes", "No", "Maybe"]) {
		const add = (group: string | null) =>
			addFormField(document, page, {
				kind: "radio",
				rect: [10, 10, 24, 24],
				name: group === null ? "Pick" : null,
				group,
				tooltip: ""
			})
		const ids = [add(null), add("Pick"), add("Pick")]
		const field = document.newIndirect(ids[0] ?? 0).get("Parent")
		const options = document.newArray()

		for (const [index, id] of ids.entries()) {
			const widget = document.newIndirect(id)
			const [state] = onStatesOf(widget)

			for (const which of ["N", "D"]) {
				const states = widget.get("AP", which)

				if (state === undefined || !states.isDictionary() || states.get(state).isNull()) continue

				states.put(String(index), states.get(state))
				states.delete(state)
			}

			options.push(document.newString(labels[index] ?? ""))
		}

		field.put("Opt", options)
		field.put("V", document.newName("1"))
		field.put("DV", document.newName("2"))

		return { add, ids, field, options }
	}

	function strings(list: mupdf.PDFObject): string[] {
		const array = list.resolve()

		return Array.from({ length: array.length }, (_, index) => array.get(index).asString())
	}

	it("keeps a radio group's /Opt in step with its buttons as one joins, one goes and an export value changes", () => {
		const { document, page } = blank()

		try {
			const { add, ids, field } = indexedGroup(document, page)
			const opt = () => strings(field.get("Opt"))
			// Read from the page anew, as the engine does after a change.
			const exported = () => {
				const fresh = document.loadPage(0)
				const read = readPageFields(fresh, 0).map(entry => [entry.onState, entry.exportValue])

				fresh.destroy()

				return read
			}

			expect(exported()).toEqual([
				["0", "Yes"],
				["1", "No"],
				["2", "Maybe"]
			])

			// A button joining the group gets an /Opt entry.
			const joined = add("Pick")
			const [joinedState] = onStatesOf(document.newIndirect(joined))

			expect(opt()).toEqual(["Yes", "No", "Maybe", joinedState])

			// The first button goes: its entry goes, the buttons after it move up an index, the value and the default
			// value follow their buttons.
			deleteFormField(document, page, ids[0] ?? 0)

			expect(opt()).toEqual(["No", "Maybe", joinedState])
			expect(exported()).toEqual([
				["0", "No"],
				["1", "Maybe"],
				[joinedState, joinedState]
			])
			expect(field.get("V").asName()).toBe("0")
			expect(field.get("DV").asName()).toBe("1")

			// An export value is the button's /Opt entry, changed there; its on state stays its index.
			const fresh = document.loadPage(0)

			updateFormField(document, fresh, 0, ids[2] ?? 0, { exportValue: "Perhaps" })
			fresh.destroy()

			expect(opt()).toEqual(["No", "Perhaps", joinedState])
			expect(exported()[1]).toEqual(["1", "Perhaps"])
			expect(field.get("DV").asName()).toBe("1")

			// The default button goes: the group has no default left.
			deleteFormField(document, page, ids[2] ?? 0)

			expect(opt()).toEqual(["No", joinedState])
			expect(field.get("DV").asName()).toBe("Off")
		} finally {
			page.destroy()
			document.destroy()
		}
	})

	it("gives a button joining a group with /Opt an export value none of the group's /Opt entries has", () => {
		const { document, page } = blank()

		try {
			const { add, field } = indexedGroup(document, page, ["Choice1", "Choice2", "Choice3"])
			const joined = add("Pick")
			const [joinedState] = onStatesOf(document.newIndirect(joined))
			const opt = strings(field.get("Opt"))

			expect(joinedState).toBe("Choice4")
			expect(opt).toEqual(["Choice1", "Choice2", "Choice3", "Choice4"])
			expect(new Set(opt).size).toBe(opt.length)
		} finally {
			page.destroy()
			document.destroy()
		}
	})

	it("gives a radio group its own copy of an /Opt it inherits before changing it", () => {
		const { document, page } = blank()

		try {
			const { ids, field, options } = indexedGroup(document, page)
			const fields = document.getTrailer().get("Root", "AcroForm", "Fields")
			const outer = document.addObject(document.newDictionary())
			const kids = document.newArray()

			// /Opt moves up to a field above the group, which the group inherits it from.
			outer.put("T", document.newString("Outer"))
			outer.put("Opt", options)
			kids.push(field)
			outer.put("Kids", kids)
			field.put("Parent", outer)
			field.delete("Opt")

			for (let index = fields.length - 1; index >= 0; index--) {
				if (fields.get(index).asIndirect() === field.asIndirect()) fields.delete(index)
			}

			fields.push(outer)

			deleteFormField(document, page, ids[0] ?? 0)

			expect(strings(field.get("Opt"))).toEqual(["No", "Maybe"])
			expect(strings(outer.get("Opt"))).toEqual(["Yes", "No", "Maybe"])
			expect(field.get("V").asName()).toBe("0")
			expect(field.get("DV").asName()).toBe("1")
		} finally {
			page.destroy()
			document.destroy()
		}
	})

	// A radio button collapsed into one merged widget named `name`, listed nowhere yet.
	function mergedRadio(document: mupdf.PDFDocument, page: mupdf.PDFPage, name: string): mupdf.PDFObject {
		const radio = addFormField(document, page, { kind: "radio", rect: [10, 10, 24, 24], name, group: null, tooltip: "" })
		const object = document.newIndirect(radio)
		const group = object.get("Parent")

		object.put("T", document.newString(name))
		object.put("FT", document.newName("Btn"))
		object.put("Ff", group.get("Ff"))
		object.delete("Parent")
		document.getTrailer().get("Root", "AcroForm", "Fields").delete(0)

		return object
	}

	it("splits a merged radio button listed under a parent whose /Parent link is missing", () => {
		const { document, page } = blank()

		try {
			const object = mergedRadio(document, page, "Solo")
			const parent = document.addObject(document.newDictionary())
			const kids = document.newArray()

			parent.put("T", document.newString("Group"))
			kids.push(object)
			parent.put("Kids", kids)
			document.getTrailer().get("Root", "AcroForm", "Fields").push(parent)

			expect(collectFields(document).fields.map(field => field.name)).toEqual(["Group.Solo"])

			const added = addFormField(document, page, {
				kind: "radio",
				rect: [40, 10, 54, 24],
				name: null,
				group: "Group.Solo",
				tooltip: ""
			})

			expect(collectFields(document).fields.map(field => [field.name, field.widgets.length])).toEqual([["Group.Solo", 2]])

			const split = object.get("Parent")

			expect(kids.length).toBe(1)
			expect(kids.get(0).asIndirect()).toBe(split.asIndirect())
			expect(split.get("Parent").asIndirect()).toBe(parent.asIndirect())
			expect(split.get("T").asString()).toBe("Solo")
			expect(document.newIndirect(added).get("Parent").asIndirect()).toBe(split.asIndirect())
			expect(onStatesOf(document.newIndirect(added))[0]).not.toBe(onStatesOf(object)[0])
		} finally {
			page.destroy()
			document.destroy()
		}
	})

	it("splits a merged radio button in /Fields whose stray /Parent does not list it", () => {
		const { document, page } = blank()

		try {
			const object = mergedRadio(document, page, "Solo")
			const stray = document.addObject(document.newDictionary())
			const fields = document.getTrailer().get("Root", "AcroForm", "Fields")

			stray.put("Kids", document.newArray())
			object.put("Parent", stray)
			fields.push(object)

			addFormField(document, page, { kind: "radio", rect: [40, 10, 54, 24], name: null, group: "Solo", tooltip: "" })

			expect(collectFields(document).fields.map(field => [field.name, field.widgets.length])).toEqual([["Solo", 2]])

			const split = object.get("Parent")

			expect(split.asIndirect()).not.toBe(stray.asIndirect())
			expect(fields.get(0).asIndirect()).toBe(split.asIndirect())
			expect(split.get("Parent").isNull()).toBe(true)
			expect(stray.get("Kids").length).toBe(0)
		} finally {
			page.destroy()
			document.destroy()
		}
	})

	it("reads no more line art than its cap from one path of many points", () => {
		const document = new mupdf.PDFDocument()
		const zigzag = Array.from({ length: 50_000 }, (_, index) => `${String(10 + index * 0.01)} ${index % 2 === 0 ? 10 : 830} l`)
		const content = ["0 G 1 w 10 10 m", ...zigzag, "S"].join("\n")

		document.insertPage(-1, document.addPage([0, 0, 595, 842], 0, document.newDictionary(), content))

		const page = document.loadPage(0)

		try {
			const art = lineArt(mupdf, page)

			expect(art.verticals.length).toBeGreaterThan(0)
			expect(art.rules.length + art.verticals.length).toBeLessThanOrEqual(PDF_DETECT_MAX_SEGMENTS)
		} finally {
			page.destroy()
			document.destroy()
		}
	})

	it("numbers detected names and new names past the ones taken, by lookup", () => {
		const { document, page } = blank()

		try {
			addFormField(document, page, { kind: "text", rect: [10, 10, 100, 30], name: "Name", group: null, tooltip: "" })
			addFormField(document, page, { kind: "text", rect: [10, 40, 100, 60], name: null, group: null, tooltip: "" })

			const taken = formFieldNames(document)

			taken.add("Section.Inner")

			expect(taken.clashes("Section")).toBe(true)
			expect(taken.clashes("Name")).toBe(true)
			expect(detectedFieldName({ kind: "text", rect: [0, 0, 1, 1], label: "Name" }, taken)).toBe("Name 2")

			taken.add("Name 2")

			expect(detectedFieldName({ kind: "text", rect: [0, 0, 1, 1], label: "Name" }, taken)).toBe("Name 3")
			expect(detectedFieldName({ kind: "text", rect: [0, 0, 1, 1], label: "" }, taken)).toBe("Text2")
		} finally {
			page.destroy()
			document.destroy()
		}
	})
})
