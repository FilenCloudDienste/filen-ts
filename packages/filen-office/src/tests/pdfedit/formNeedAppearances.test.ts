import { afterEach, describe, expect, it } from "vitest"
import * as mupdf from "mupdf"
import { PDF_DESKTOP_MEMORY } from "../../core/pdfedit"
import type { PdfEngineClient } from "../../dom/pdfedit/client"
import { resetForm, setFieldValue, type PdfFieldValue } from "../../dom/pdfedit/fillSign"
import { copyWidgets } from "../../dom/pdfedit/fillSign/widgetFonts"
import { updateFormField } from "../../dom/pdfedit/formDesign"
import { TileRenderer } from "../../dom/pdfedit/render"
import { loadIdentity, signBytes } from "../pdfSignCreateFixtures"
import { verifyBytes } from "../pdfSignFixtures"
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

function rgb(rgba: Uint8ClampedArray): Uint8Array {
	const out = new Uint8Array(595 * 842 * 3)

	for (let at = 0; at < 595 * 842; at++) out.set(rgba.subarray(at * 4, at * 4 + 3), at * 3)

	return out
}

// A page as a renderer of its own draws it: in view, as a thumbnail, or printed.
function viewed(document: mupdf.PDFDocument, index: number, how: "view" | "thumbnail" | "print" = "view"): Uint8Array {
	const renderer = new TileRenderer(mupdf, document)
	const print = how === "print" ? { annotations: true } : undefined
	const { rgba } = renderer.render(index, 1, 0, [0, 0, 595, 842], print, how === "thumbnail")

	renderer.destroy()

	return rgb(rgba)
}

// The page the engine's viewer draws, as RGB.
async function rendered(client: PdfEngineClient, page: number): Promise<Uint8Array> {
	const value: unknown = await client.call("render", { page, scale: 1, rotation: 0, tile: [0, 0, 595, 842], priority: "visible" })

	return rgb(Reflect.get(Reflect.get(value as object, "bitmap") as object, "rgba") as Uint8ClampedArray)
}

// A rectangle (top down) of a page's pixels.
function box(page: Uint8Array, [x0, y0, x1, y1]: readonly [number, number, number, number]): Uint8Array {
	const out = new Uint8Array((x1 - x0) * (y1 - y0) * 3)

	for (let y = y0; y < y1; y++) out.set(page.subarray((y * 595 + x0) * 3, (y * 595 + x1) * 3), (y - y0) * (x1 - x0) * 3)

	return out
}

// The form with a value in its first combo box.
function flaggedCountry(): Uint8Array {
	const document = read(form())

	named(document, "country").put("V", document.newString("DE"))

	return document.saveToBuffer("").asUint8Array().slice()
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

			for (const index of [0, 1]) expect(differing(await rendered(engine.client, index), viewed(after, index))).toBe(0)

			expect(differing(await rendered(engine.client, 1), other)).toBe(0)
		},
		TIMEOUT
	)
})

describe("a page of a form with /NeedAppearances", () => {
	const VALUES: readonly (readonly [string, PdfFieldValue])[] = [
		["country", { kind: "choice", values: ["FR"] }],
		["amount", { kind: "text", text: "1234.5" }]
	]

	// Page 0 filled in without the flag: what it is to look like.
	function filled(): mupdf.PDFDocument {
		const document = read(form())

		document.getTrailer().get("Root", "AcroForm").delete("NeedAppearances")

		const page = document.loadPage(0)

		for (const [name, value] of VALUES) setFieldValue(document, page, 0, named(document, name).asIndirect(), value)

		page.destroy()

		return document
	}

	// The same values under the flag, beside no appearance or an empty one no reader drew the value into.
	function flagged(stale: boolean): Uint8Array {
		const document = filled()

		for (const [name] of VALUES) {
			const field = named(document, name)

			field.delete("AP")

			if (stale)
				field.put("AP", { N: document.addStream("/Tx BMC EMC", { Type: "XObject", Subtype: "Form", BBox: [0, 0, 200, 30] }) })
		}

		document.getTrailer().get("Root", "AcroForm").put("NeedAppearances", true)

		return document.saveToBuffer("").asUint8Array().slice()
	}

	const vOf = (document: mupdf.PDFDocument): string[] => VALUES.map(([name]) => String(named(document, name).get("V")))

	it.each([
		["no stored appearance", false],
		["an older stored appearance", true]
	])("shows labels and formatted amounts (%s)", (_, stale) => {
		const wanted = pixels(filled(), 0)
		const bytes = flagged(stale)

		for (const journal of [false, true]) {
			const document = read(bytes)

			if (journal) document.enableJournal()

			const values = vOf(document)

			for (const how of ["view", "thumbnail", "print", "view"] as const) expect(differing(viewed(document, 0, how), wanted)).toBe(0)

			expect(vOf(document)).toEqual(values)
			expect(document.canUndo()).toBe(false)
			if (journal) expect(document.hasUnsavedChanges()).toBe(false)
		}
	})

	it("shows a field listed twice, and a widget apart from its field, by the label", () => {
		const document = read(flagged(false))
		const field = named(document, "country")
		const annots = document.findPage(0).get("Annots")
		const kid = document.addObject({ Type: "Annot", Subtype: "Widget", F: 4, Rect: [72, 740, 272, 770] })
		const kids = document.newArray()

		for (const key of ["Type", "Subtype", "Rect", "P", "F"]) field.delete(key)

		kid.put("Parent", field)
		kids.push(kid)
		field.put("Kids", kids)
		annots.put(0, kid)
		annots.push(kid)

		const wanted = filled()

		wanted.findPage(0).get("Annots").push(named(wanted, "country"))

		expect(differing(viewed(document, 0), pixels(wanted, 0))).toBe(0)
		expect(kid.get("V").isNull()).toBe(true)
		expect(field.get("V").asString()).toBe("FR")
	})

	it(
		"looks the same through undo, redo and a gesture, and drawing it changes nothing a save writes",
		async () => {
			const source = flagged(true)
			const at = { page: 0, widget: named(read(source), "country").asIndirect() }
			const outputs: Uint8Array[] = []

			for (const drawn of [false, true]) {
				const { client, open } = startEngine(source)
				const draw = async (): Promise<Uint8Array | null> => (drawn ? rendered(client, 0) : null)
				const move = (top: number, op?: { id: string; final: boolean }): Promise<unknown> =>
					client.call("dispatch", {
						command: "forms.moveField",
						args: { ...at, rect: [72, top, 300, top + 30] } as never,
						...(op === undefined ? {} : { op })
					})

				await open()
				await draw()
				await client.call("dispatch", {
					command: "forms.setField",
					args: { ...at, value: { kind: "choice", values: ["DE"] } } as never
				})

				const before = await draw()

				await move(200)

				const moved = await draw()

				await client.call("undo", {})

				if (before !== null) expect(differing((await draw()) ?? before, before)).toBe(0)

				await client.call("redo", {})

				if (moved !== null) expect(differing((await draw()) ?? moved, moved)).toBe(0)

				await move(300, { id: "drag", final: false })
				await draw()
				await move(400, { id: "drag", final: true })
				await draw()
				await client.call("undo", {})

				if (moved !== null) expect(differing((await draw()) ?? moved, moved)).toBe(0)

				const after = await saved(client, source.length)

				expect(flag(after)).toBe(true)
				expect(vOf(after)).toEqual(["(DE)", "(1234.5)"])
				expect(named(after, "amount").get("AP", "N").readStream().asString()).toBe("/Tx BMC EMC")
				await draw()
				outputs.push(after.saveToBuffer("decompress").asUint8Array().slice())
			}

			const [plain, viewedOutput] = outputs.map(bytes =>
				Buffer.from(bytes)
					.toString("latin1")
					.replace(/\/ID\[[^\]]*\]/gu, "")
			)

			expect(viewedOutput).toBe(plain)
		},
		TIMEOUT
	)

	it("leaves a signed form valid when it was drawn before it was filled in", async () => {
		const signed = await signBytes(flagged(true), await loadIdentity("rsa2048"))
		const document = read(signed)

		document.enableJournal()
		viewed(document, 0)

		const page = document.loadPage(0)

		document.beginOperation("fill")
		setFieldValue(document, page, 0, named(document, "country").asIndirect(), { kind: "choice", values: ["DE"] })
		document.endOperation()
		page.destroy()
		viewed(document, 0)

		const bytes = document.saveToBuffer("incremental").asUint8Array().slice()
		const { signatures } = await verifyBytes(bytes.slice())

		expect(Buffer.from(bytes.subarray(0, signed.length)).equals(Buffer.from(signed))).toBe(true)
		expect(signatures[0]?.changes).toEqual({ allowed: true, kinds: ["form"] })
	})
})

describe("a page drawn beside what MuPDF fails on", () => {
	// Page 0 with an "amount" broken by `damage` beside its combo box, page 1 as it is.
	function damaged(damage: (document: mupdf.PDFDocument, field: mupdf.PDFObject) => void): Uint8Array {
		const document = read(flaggedCountry())

		damage(document, named(document, "amount"))

		return document.saveToBuffer("").asUint8Array().slice()
	}

	const LABEL = [72, 72, 272, 102] as const

	// The combo box, as the engine draws it and as it looks with its label.
	async function label(client: PdfEngineClient): Promise<number> {
		const wanted = read(form())

		wanted.getTrailer().get("Root", "AcroForm").delete("NeedAppearances")

		const page = wanted.loadPage(0)

		setFieldValue(wanted, page, 0, named(wanted, "country").asIndirect(), { kind: "choice", values: ["DE"] })
		page.destroy()

		return differing(box(await rendered(client, 0), LABEL), box(pixels(wanted, 0), LABEL))
	}

	const dangling = (document: mupdf.PDFDocument, field: mupdf.PDFObject): void => {
		field.put("AP", document.newIndirect(9999))
	}

	it.each([
		["an appearance that is missing", dangling],
		[
			"an appearance that is a number",
			(_: mupdf.PDFDocument, field: mupdf.PDFObject): void => {
				field.put("AP", 5)
			}
		],
		[
			"a parent that is its own",
			(document: mupdf.PDFDocument, field: mupdf.PDFObject): void => {
				const parent = document.addObject({})

				parent.put("Parent", parent)
				field.put("Parent", parent)
				field.delete("V")
			}
		]
	])(
		"changes nothing and leaves the document editable (%s)",
		async (_, damage) => {
			const source = damaged(damage)
			const { client, open } = startEngine(source)
			const origin = { page: 1, widget: named(read(source), "origin").asIndirect() }

			await open()
			expect(await label(client)).toBe(0)
			await rendered(client, 0)
			await client.call("dispatch", {
				command: "forms.setField",
				args: { ...origin, value: { kind: "choice", values: ["FR"] } } as never
			})

			expect(await label(client)).toBe(0)
			await client.call("undo", {})
			await client.call("redo", {})

			const after = await saved(client, source.length)

			expect(["country", "origin"].map(name => named(after, name).get("V").asString())).toEqual(["DE", "FR"])
		},
		TIMEOUT
	)
})

describe("the copies a page's fields are drawn from", () => {
	const HIDDEN = (document: mupdf.PDFDocument, field: mupdf.PDFObject): void => {
		const group = document.addObject({ Type: "OCG", Name: "(layer)" })
		const listed = document.newArray()
		const off = document.newArray()
		const layers = document.addObject({})
		const initial = document.addObject({ BaseState: "ON" })

		listed.push(group)
		off.push(group)
		initial.put("OFF", off)
		layers.put("OCGs", listed)
		layers.put("D", initial)
		document.getTrailer().get("Root").put("OCProperties", layers)
		field.put("OC", group)
	}

	// Page 0 with values, once under the flag and once drawn by the editor without it.
	function pair(change: (document: mupdf.PDFDocument) => void): readonly [mupdf.PDFDocument, mupdf.PDFDocument] {
		const [asked, drawn] = [true, false].map(flagged => {
			const document = read(form())

			if (!flagged) document.getTrailer().get("Root", "AcroForm").delete("NeedAppearances")

			change(document)

			const page = document.loadPage(0)

			for (const [name, value] of [
				["country", { kind: "choice", values: ["DE"] }],
				["list", { kind: "choice", values: ["FR"] }],
				["amount", { kind: "text", text: "1234.5" }]
			] as const)
				setFieldValue(document, page, 0, named(document, name).asIndirect(), value)

			page.destroy()

			return document
		})

		if (asked === undefined || drawn === undefined) throw new Error("no pair")

		return [asked, drawn]
	}

	it.each<readonly [string, (document: mupdf.PDFDocument) => void]>([
		["a list box's chosen option", () => {}],
		[
			"a turned, cropped and scaled page",
			document => {
				const page = document.findPage(0)
				const crop = document.newArray()

				for (const at of [40, 60, 500, 800]) crop.push(at)

				page.put("CropBox", crop)
				page.put("Rotate", 90)
				page.put("UserUnit", 0.5)
			}
		],
		["a hidden field", document => void named(document, "country").put("F", 2)],
		["a field without flags", document => void named(document, "country").delete("F")],
		["a field on a layer that is off", document => HIDDEN(document, named(document, "country"))]
	])("place and show %s as the fields themselves", (_, change) => {
		const [asked, drawn] = pair(change)

		for (const how of ["view", "thumbnail", "print"] as const)
			expect(differing(viewed(asked, 0, how), viewed(drawn, 0, how)), how).toBe(0)
	})

	it(
		"are drawn into a page's picture",
		async () => {
			const pictures: Uint8Array[] = []

			for (const document of pair(() => {})) {
				const { client, open } = startEngine(document.saveToBuffer("").asUint8Array().slice())

				await open()

				const { bytes } = await client.call("pageImage", { page: 0, format: "png", dpi: 72, memory: PDF_DESKTOP_MEMORY })

				pictures.push(bytes)
			}

			expect(pictures[0]).toEqual(pictures[1])
		},
		TIMEOUT
	)

	it("keep a formatted text out of a comb field it has too many characters for", () => {
		const comb = (document: mupdf.PDFDocument): void => {
			const field = named(document, "amount")

			field.put("Ff", 1 << 24)
			field.put("MaxLen", 6)
			field.get("AA", "F").put("JS", document.newString(MONEY))
		}
		const [asked, drawn] = pair(comb)

		expect(shown(drawn, "amount").replace(/\s/gu, "")).toBe("1234.5")
		expect(differing(viewed(asked, 0), viewed(drawn, 0))).toBe(0)
	})

	// The combo box holding a value, its options replaced by one with that label, on a page that is drawn and that MuPDF draws.
	function labelled(label: string, language?: string): readonly [Uint8Array, Uint8Array] {
		const document = read(flaggedCountry())

		if (language !== undefined) document.getTrailer().get("Root").put("Lang", document.newString(language))

		const options = document.newArray()
		const option = document.newArray()

		for (const item of ["DE", label]) option.push(document.newString(item))

		options.push(option)
		named(document, "country").put("Opt", options)
		named(document, "amount").delete("V")

		return [viewed(document, 0), pixels(document, 0)]
	}

	it.each(["גרמניה", "ألمانيا", "เยอรมนี", "Việt Nam", "₪ 12", "Good 👍", "吉𠮷", "5 ≤ 6", "12 ₪", "广东省", "个人业务", "Business 业务"])(
		"leave a field its value when a character of its label (%s) has no glyph",
		label => {
			const [drawn, plain] = labelled(label)

			expect(differing(drawn, plain)).toBe(0)
		}
	)

	it.each([
		["Österreich – “Süd”"],
		["Łódź"],
		["Германия"],
		["Ελλάδα"],
		["日本"],
		["한국"],
		["É".repeat(80)],
		["Łódź ".repeat(60)],
		["个人业务", "zh-CN"]
	])("show a label like %s", (label, language?: string) => {
		const [drawn, plain] = labelled(label, language)

		expect(differing(drawn, plain)).toBeGreaterThan(0)
	})

	it("show a label beside one that cannot be drawn", () => {
		const document = read(flaggedCountry())
		const other = named(document, "origin")

		other.put("Rect", [72, 640, 272, 670])
		document.findPage(0).get("Annots").push(other)
		other.get("Opt", 0).put(1, document.newString("גרמניה"))

		const page = viewed(document, 0)
		const plain = pixels(document, 0)

		expect(differing(box(page, [72, 172, 272, 202]), box(plain, [72, 172, 272, 202]))).toBe(0)
		expect(differing(box(page, [72, 72, 272, 102]), box(plain, [72, 72, 272, 102]))).toBeGreaterThan(0)
	})

	it.each([
		["2", "+1 555 123 4567"],
		["0", "12345-6789"],
		["0", "K1A 0B1"]
	])("keep a value whole that is none its special format (%s) is for (%s)", (style, value) => {
		const document = read(form())
		const field = named(document, "amount")

		field.get("AA", "F").put("JS", document.newString(`AFSpecial_Format(${style});`))
		field.put("V", document.newString(value))

		expect(differing(viewed(document, 0), pixels(document, 0))).toBe(0)
	})

	it("take no options along but a list box's", () => {
		const document = read(flaggedCountry())
		const taken = (name: string, text: string | null): boolean => {
			const scratch = read(new mupdf.PDFDocument().saveToBuffer("").asUint8Array().slice())
			const page = copyWidgets(document, scratch, [{ widget: named(document, name), text }])
			const options = page.getWidgets()[0]?.getObject().get("Opt")

			page.destroy()

			return options?.isArray() === true
		}

		expect([taken("country", "Germany"), taken("list", null), taken("list", "FR")]).toEqual([false, true, true])
	})

	it(
		"are drawn under a text line that is being edited",
		async () => {
			const document = read(flaggedCountry())
			const page = document.findPage(0)

			page.put("Resources", { Font: { F: document.addSimpleFont(new mupdf.Font("Helvetica")) } })
			page.put("Contents", document.addStream("BT /F 12 Tf 72 773 Td (Line above) Tj ET", {}))

			const { client, open } = startEngine(document.saveToBuffer("").asUint8Array().slice())

			await open()

			const hit = await client.call("textHit", { page: 0, point: [80, 66], unit: "line" })

			if (hit?.kind !== "target") throw new Error("no text")

			// The combo box below the line, up to a part of its width.
			const rect = [72, 60, 172, 100] as const
			const preview = await client.call("textPreview", { page: 0, chars: hit.target.chars, rect, scale: 1 })

			if (preview.status !== "clean") throw new Error(preview.status)

			const [x0, y0, x1, y1] = preview.tile
			const patch = Reflect.get(preview.bitmap, "rgba") as Uint8ClampedArray
			const view = await rendered(client, 0)
			let ink = 0
			let changed = 0

			for (let y = 74; y < y1; y++)
				for (let x = x0; x < x1; x++) {
					const wanted = view[(y * 595 + x) * 3] ?? 0

					if (wanted < 200) ink++
					if (Math.abs(wanted - (patch[((y - y0) * (x1 - x0) + x - x0) * 4] ?? 0)) > 2) changed++
				}

			expect(ink).toBeGreaterThan(0)
			expect(changed).toBe(0)
		},
		TIMEOUT
	)

	it("leave a step that was undone in the journal", () => {
		const document = read(flaggedCountry())

		document.enableJournal()
		document.beginOperation("step")
		named(document, "country").put("TU", document.newString("tip"))
		document.endOperation()
		document.undo()
		viewed(document, 0)
		expect(document.canRedo()).toBe(true)
	})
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
