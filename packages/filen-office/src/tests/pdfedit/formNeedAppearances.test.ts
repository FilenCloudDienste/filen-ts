import { afterEach, describe, expect, it } from "vitest"
import * as mupdf from "mupdf"
import { PDF_DESKTOP_MEMORY } from "../../core/pdfedit"
import type { PdfEngineClient } from "../../dom/pdfedit/client"
import { resetForm } from "../../dom/pdfedit/fillSign"
import { updateFormField } from "../../dom/pdfedit/formDesign"
import { budget } from "../timing"
import { startEngine, stopEngines, upload } from "./harness"

// Forms with /NeedAppearances, under which readers, MuPDF too, draw every widget from its value: an edit keeps the flag,
// since other fields may hold what is drawn here with other glyphs than theirs, or none.

const open: mupdf.PDFDocument[] = []

afterEach(() => {
	stopEngines()

	for (const document of open.splice(0)) document.destroy()
})

const TIMEOUT = budget(30_000)
const MONEY = 'AFNumber_Format(2, 0, 0, 0, "$", true);'
const PICTURE = "0 0.5 0 rg 0 0 200 30 re f"
// Fields whose value alone does not tell what they show.
const PRESENTED = ["secret", "custom"]

function read(bytes: Uint8Array): mupdf.PDFDocument {
	const document = new mupdf.PDFDocument(bytes.slice())

	document.disableJS()
	open.push(document)

	return document
}

// Page 0: a combo box, a list box and a formatted amount; page 1: another combo box with a value, a check box and a
// push button with a picture of its own, a check box, an empty text field and a signature field without an appearance,
// and a password field and a field formatted by a script of its own, both with one.
function form(): Uint8Array {
	const document = read(new mupdf.PDFDocument().saveToBuffer("").asUint8Array().slice())
	const fields = document.newArray()
	const pages = [0, 1].map(() => {
		document.insertPage(-1, document.addPage([0, 0, 595, 842], 0, document.newDictionary(), ""))

		return document.newArray()
	})
	const add = (page: number, name: string, top: number, entries: Record<string, unknown>, height = 30): mupdf.PDFObject => {
		const field = document.addObject({
			Type: "Annot",
			Subtype: "Widget",
			F: 4,
			T: `(${name})`,
			DA: "(/Helv 11 Tf 0 g)",
			P: document.findPage(page),
			Rect: [72, top, 272, top + height],
			...entries
		})

		fields.push(field)
		pages[page]?.push(field)

		return field
	}
	const options = (field: mupdf.PDFObject): void => {
		const array = document.newArray()

		for (const pair of [
			["DE", "Germany"],
			["FR", "France"]
		]) {
			const option = document.newArray()

			for (const item of pair) option.push(document.newString(item))

			array.push(option)
		}

		field.put("Opt", array)
	}
	const picture = document.addStream(PICTURE, { Type: "XObject", Subtype: "Form", BBox: [0, 0, 200, 30] })
	const FF_COMBO = 1 << 17

	options(add(0, "country", 740, { FT: "Ch", Ff: FF_COMBO, DV: "(DE)" }))
	options(add(0, "list", 600, { FT: "Ch" }, 60))

	const action = document.addObject({ S: "JavaScript" })

	action.put("JS", document.newString(MONEY))
	add(0, "amount", 500, { FT: "Tx", V: "(1234.5)" }).put("AA", document.addObject({ F: action }))
	options(add(1, "origin", 740, { FT: "Ch", Ff: FF_COMBO, V: "(DE)" }))
	add(1, "agree", 600, { FT: "Btn", V: "Yes", AS: "Yes" }).put(
		"AP",
		document.addObject({ N: document.addObject({ Yes: picture, Off: picture }) })
	)
	add(1, "logo", 500, { FT: "Btn", Ff: 1 << 16 }).put("AP", document.addObject({ N: picture }))
	add(1, "plain", 400, { FT: "Btn", V: "Yes", AS: "Yes" })
	add(1, "empty", 300, { FT: "Tx" })
	add(1, "signature", 260, { FT: "Sig" })

	const script = document.addObject({ S: "JavaScript" })

	script.put("JS", document.newString("event.value = '$' + event.value;"))
	add(1, "secret", 200, { FT: "Tx", Ff: 1 << 13, V: "(hunter)" }).put("AP", document.addObject({ N: picture }))
	add(1, "custom", 100, { FT: "Tx", V: "(77.5)", AP: document.addObject({ N: picture }) }).put("AA", document.addObject({ F: script }))
	pages.forEach((annots, index) => document.findPage(index).put("Annots", annots))

	const acroForm = document.addObject({ DA: "(/Helv 11 Tf 0 g)", NeedAppearances: true })
	const font = document.addSimpleFont(new mupdf.Font("Helvetica"))

	acroForm.put("Fields", fields)
	acroForm.put("DR", document.addObject({ Font: { Helv: font } }))
	document.getTrailer().get("Root").put("AcroForm", acroForm)

	return document.saveToBuffer("").asUint8Array().slice()
}

const flag = (document: mupdf.PDFDocument): boolean => document.getTrailer().get("Root", "AcroForm", "NeedAppearances").asBoolean()

function named(document: mupdf.PDFDocument, name: string): mupdf.PDFObject {
	const fields = document.getTrailer().get("Root", "AcroForm", "Fields")

	for (let index = 0; index < fields.length; index++) if (fields.get(index, "T").asString() === name) return fields.get(index)

	throw new Error(`no field ${name}`)
}

// A field's text as its page draws it, from a page loaded anew.
function shown(document: mupdf.PDFDocument, name: string): string {
	for (let index = 0; index < document.countPages(); index++) {
		const page = document.loadPage(index)

		try {
			const widget = page.getWidgets().find(candidate => candidate.getName() === name)

			if (widget !== undefined) return widget.toDisplayList().toStructuredText("").asText().trim()
		} finally {
			page.destroy()
		}
	}

	throw new Error(`no widget ${name}`)
}

function pixels(document: mupdf.PDFDocument, index: number): Uint8Array {
	const page = document.loadPage(index)
	const pixmap = page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true)
	const stride = pixmap.getStride()
	const samples = pixmap.getPixels()
	const out = new Uint8Array(595 * 842 * 3)

	for (let y = 0; y < 842; y++) out.set(samples.subarray(y * stride, y * stride + 595 * 3), y * 595 * 3)

	pixmap.destroy()
	page.destroy()

	return out
}

// The page the engine's viewer draws, as RGB.
async function rendered(client: PdfEngineClient, page: number): Promise<Uint8Array> {
	const value: unknown = await client.call("render", { page, scale: 1, rotation: 0, tile: [0, 0, 595, 842], priority: "visible" })
	const rgba = Reflect.get(Reflect.get(value as object, "bitmap") as object, "rgba") as Uint8ClampedArray
	const out = new Uint8Array(595 * 842 * 3)

	for (let at = 0; at < 595 * 842; at++) out.set(rgba.subarray(at * 4, at * 4 + 3), at * 3)

	return out
}

function differing(a: Uint8Array, b: Uint8Array): number {
	return a.reduce((count, value, at) => (Math.abs(value - (b[at] ?? 0)) > 2 ? count + 1 : count), 0)
}

async function saved(client: PdfEngineClient, inputBytes: number): Promise<mupdf.PDFDocument> {
	const begun = await client.call("saveBegin", { inputBytes, memory: PDF_DESKTOP_MEMORY, invalidateConfirmed: false })

	if (begun.status !== "written") throw new Error("refused")

	const { bytes } = await upload(client)

	await client.call("saveEnd", { outcome: "copied", next: "continue" })

	return read(bytes)
}

describe("a form with /NeedAppearances", () => {
	it.each(["forms.setField", "forms.moveField"] as const)(
		"leaves the other fields and the flag to the readers that draw them (%s)",
		async command => {
			const source = form()
			const at = { page: 0, widget: named(read(source), "country").asIndirect() }
			const args = command === "forms.setField" ? { value: { kind: "choice", values: ["FR"] } } : { rect: [72, 60, 300, 90] }
			const engine = startEngine(source)

			await engine.open()

			const other = await rendered(engine.client, 1)
			const outcome = await engine.client.call("dispatch", { command, args: { ...at, ...args } as never })

			expect(outcome.pages).toEqual([0])

			const after = await saved(engine.client, source.length)

			expect(flag(after)).toBe(true)
			expect(PRESENTED.map(name => named(after, name).get("AP", "N").readStream().asString())).toEqual([PICTURE, PICTURE])
			expect(["origin", "amount"].map(name => named(after, name).get("V").asString())).toEqual(["DE", "1234.5"])
			expect(named(after, "empty").get("AP").isNull()).toBe(true)

			for (const index of [0, 1]) expect(differing(await rendered(engine.client, index), pixels(after, index))).toBe(0)

			expect(differing(await rendered(engine.client, 1), other)).toBe(0)
		},
		TIMEOUT
	)
})

describe("a field whose widgets hold values", () => {
	it("draws one that repeats its default value from its value, and one with another value from that", () => {
		const document = read(form())
		const field = named(document, "origin")
		const annots = document.findPage(1).get("Annots")
		const kids = document.newArray()

		document.getTrailer().get("Root", "AcroForm").delete("NeedAppearances")

		for (const top of [740, 700]) {
			const kid = document.addObject({
				Type: "Annot",
				Subtype: "Widget",
				F: 4,
				DV: "(none)",
				P: document.findPage(1),
				Rect: [72, top, 272, top + 30]
			})

			kid.put("Parent", field)
			kids.push(kid)
			annots.push(kid)
		}

		for (const key of ["Type", "Subtype", "Rect", "P", "F"]) field.delete(key)

		kids.get(1).put("V", document.newString("June"))
		annots.delete(0)
		field.put("V", document.newString("Jane"))
		field.put("DV", document.newString("none"))
		field.put("Kids", kids)

		const open = document.loadPage(1)

		updateFormField(document, open, 1, kids.get(0).asIndirect(), { required: true })
		open.destroy()

		const after = read(document.saveToBuffer("").asUint8Array().slice())

		for (const current of [document, after]) {
			const page = current.loadPage(1)
			const widgets = page.getWidgets().filter(widget => widget.getName() === "origin")

			expect(widgets.map(widget => widget.getValue())).toEqual(["Jane", "June"])
			expect(widgets.map(widget => widget.toDisplayList().toStructuredText("").asText().trim())).toEqual(["Jane", "June"])
			expect(widgets.map(widget => [widget.getObject().get("V").isNull(), widget.getObject().get("DV").asString()])).toEqual([
				[true, "none"],
				[false, "none"]
			])
			page.destroy()
		}
	})
})

describe("clearing a form", () => {
	it("opens each page once, one at a time", () => {
		const document = read(form())

		document.getTrailer().get("Root", "AcroForm").delete("NeedAppearances")

		const load = document.loadPage.bind(document)
		const opened: number[] = []
		let held = 0

		document.loadPage = index => {
			const page = load(index)
			const destroy = page.destroy.bind(page)

			opened.push(index)
			held++
			expect(held).toBe(1)
			page.destroy = () => {
				held--
				destroy()
			}

			return page
		}

		named(document, "origin").put("DV", document.newString("FR"))
		resetForm(document)
		expect(opened).toEqual([0, 1])
		expect([shown(document, "country"), shown(document, "origin")]).toEqual(["Germany", "France"])
	})
})
