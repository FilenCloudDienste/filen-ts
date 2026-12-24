import { readFileSync } from "node:fs"
import { afterEach, describe, expect, it } from "vitest"
import * as mupdf from "mupdf"
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs"
import { PDF_DESKTOP_MEMORY } from "../../core/pdfedit"
import type { PdfAnnotationInfo, PdfTextFont } from "../../core/pdfedit/annotations"
import {
	fillTextFont,
	isFillFont,
	needsTextLayout,
	PDF_FILL_FONTS,
	standardFontShows,
	textFontOfResource,
	textFontResource,
	type PdfFillFont
} from "../../core/pdfedit/textFonts"
import type { PdfEngineClient } from "../../dom/pdfedit/client"
import { parseXfdf } from "../../core/pdfedit/xfdf"
import { xfdfNeedsTextLayout } from "../../dom/pdfedit/annotations"
import { appearanceFontNameOf, readDefaultAppearance } from "../../dom/pdfedit/annotations/shared"
import { PDF_TEXT_LAYOUT_MAX_KEY, TEXT_FORM, TEXT_LAYOUT_NEEDED, TEXT_LAYOUT_STALE } from "../../dom/pdfedit/annotations/textAppearance"
import { parseLayout } from "../../dom/pdfedit/commands/annotations"
import { makePdf } from "./fixtures"
import { startEngine, stopEngines, upload } from "./harness"
import { budget } from "../timing"

// Text boxes in embedded subset fonts through the engine: the layout request, the commands that draw it, and saved files
// read back by MuPDF and pdf.js.

afterEach(stopEngines)

const TIMEOUT = budget(60_000)
const AUTHOR = "Ann Lee"
const SUBSET = /^[A-Z]{6}\+/u

interface BoxArgs {
	readonly rect: readonly [number, number, number, number]
	readonly text: string
	readonly font: PdfTextFont
	readonly callout?: readonly [number, number]
}

async function addBox(client: PdfEngineClient, box: BoxArgs): Promise<number> {
	const base = { page: 0, author: AUTHOR, rect: box.rect, text: box.text, font: box.font, size: 14, color: [0, 0, 0.5], align: "left" }
	const command = box.callout === undefined ? "annotations.textBox" : "annotations.callout"
	const args = box.callout === undefined ? base : { ...base, anchor: box.callout }
	const layout = await client.call("annotationTextPrepare", { command, args })
	const result = await client.call("dispatch", { command, args: layout === null ? args : { ...args, layout } })

	if (result.created === undefined) throw new Error("nothing made")

	return result.created.id
}

async function annotations(client: PdfEngineClient): Promise<readonly PdfAnnotationInfo[]> {
	return (await client.call("annotations", { pages: [0] }))[0]?.annotations ?? []
}

async function saved(client: PdfEngineClient, source: Uint8Array): Promise<Uint8Array> {
	const begun = await client.call("saveBegin", { inputBytes: source.length, memory: PDF_DESKTOP_MEMORY, invalidateConfirmed: false })

	if (begun.status !== "written") throw new Error("refused")

	return (await upload(client)).bytes
}

// The file as it stands, editing going on afterwards.
async function written(client: PdfEngineClient, source: Uint8Array): Promise<Uint8Array> {
	const bytes = await saved(client, source)

	await client.call("saveEnd", { outcome: "failed", next: "continue" })

	return bytes
}

function reopen(bytes: Uint8Array): mupdf.PDFDocument {
	const document = mupdf.Document.openDocument(bytes, "application/pdf").asPDF()

	if (document === null) throw new Error("not a PDF")

	return document
}

function freeTexts(document: mupdf.PDFDocument): mupdf.PDFAnnotation[] {
	return document
		.loadPage(0)
		.getAnnotations()
		.filter(annotation => annotation.getType() === "FreeText")
}

// The fonts an annotation's laid-out text draws with: resource object number and /BaseFont.
function textFonts(annotation: mupdf.PDFAnnotation): { readonly id: number; readonly name: string }[] {
	const out: { id: number; name: string }[] = []

	annotation
		.getObject()
		.get("AP", "N", "Resources", "XObject", TEXT_FORM, "Resources", "Font")
		.forEach(value => {
			out.push({ id: value.asIndirect(), name: value.get("BaseFont").asName() })
		})

	return out
}

// The bounds (page space) of the text an annotation's appearance draws.
function textBounds(annotation: mupdf.PDFAnnotation): readonly [number, number, number, number] {
	const list = annotation.toDisplayList()
	const text = list.toStructuredText("preserve-whitespace")
	const { blocks } = JSON.parse(text.asJSON()) as { blocks: { bbox: { x: number; y: number; w: number; h: number } }[] }

	text.destroy()
	list.destroy()

	const x0 = Math.min(...blocks.map(block => block.bbox.x))
	const y0 = Math.min(...blocks.map(block => block.bbox.y))

	return [
		x0,
		y0,
		Math.max(...blocks.map(block => block.bbox.x + block.bbox.w)),
		Math.max(...blocks.map(block => block.bbox.y + block.bbox.h))
	]
}

function shownText(annotation: mupdf.PDFAnnotation): string {
	const list = annotation.toDisplayList()
	const text = list.toStructuredText("preserve-whitespace")
	const out = text.asText()

	text.destroy()
	list.destroy()

	return out.replace(/\s+/gu, " ").trim()
}

// The text of a font's ToUnicode CMap's targets.
function unicodeOf(font: mupdf.PDFObject): string {
	const cmap = font.get("ToUnicode").readStream().asString()
	let out = ""

	const entries = [...cmap.matchAll(/beginbfchar\n([^]*?)endbfchar/gu)].map(block => block[1] ?? "").join("\n")

	for (const match of entries.matchAll(/<[0-9A-F]{4}> <([0-9A-F]*)>/gu)) {
		const hex = match[1] ?? ""

		for (let at = 0; at < hex.length; at += 4) out += String.fromCharCode(Number.parseInt(hex.slice(at, at + 4), 16))
	}

	return out
}

describe("text box faces", () => {
	it("maps faces to /DA names and back", () => {
		expect(textFontResource("Helv")).toBe("Helv")
		expect(textFontResource("Carlito")).toBe("FoCarlito")
		expect(textFontOfResource("FoCaladea")).toBe("Caladea")
		expect(textFontOfResource("TiRo")).toBe("TiRo")
		expect(textFontOfResource("Arial")).toBeNull()
		expect(textFontOfResource("FoArial")).toBeNull()
		expect(PDF_FILL_FONTS.map(fillTextFont)).toEqual(["Helv", "TiRo", "Cour", "Arimo", "Tinos", "Cousine", "Carlito", "Caladea"])
		expect(isFillFont("Caladea")).toBe(true)
		expect(isFillFont("Helv")).toBe(false)
	})

	it("lays out text a standard face cannot show, and every bundled face", () => {
		expect(standardFontShows("Café — “quoted” €5\n\tok")).toBe(true)
		expect(standardFontShows("Привет")).toBe(false)
		expect(needsTextLayout("Helv", "Hello")).toBe(false)
		expect(needsTextLayout("Helv", "日本")).toBe(true)
		expect(needsTextLayout("Arimo", "Hello")).toBe(true)
		expect(needsTextLayout("Arimo", "   ")).toBe(false)
	})

	it("reads the face /DA names, in linear time for a long run of digits", () => {
		const document = new mupdf.PDFDocument()
		const object = document.newDictionary()
		const read = (da: string): string => {
			object.put("DA", document.newString(da))

			return appearanceFontNameOf(object)
		}

		expect(read("/FoArimo 12 Tf 0 g")).toBe("FoArimo")
		expect(read("0 g /Helv .5 Tf")).toBe("Helv")
		expect(read("/Cour 12.25 Tf")).toBe("Cour")
		expect(read("/Helv 12")).toBe("")

		const started = performance.now()

		expect(read(`/a ${"1".repeat(1_000_000)}x`)).toBe("")
		expect(read(`/a ${"1".repeat(50)} `.repeat(20_000))).toBe("")
		expect(performance.now() - started).toBeLessThan(budget(1000))
		document.destroy()
	})

	it("reads a /DA's font, size and colour", () => {
		expect(readDefaultAppearance("/FoArimo 12 Tf 0 0 0.5 rg")).toEqual({ font: "FoArimo", size: 12, color: [0, 0, 0.5] })
		expect(readDefaultAppearance("0.25 g/Helv .5 Tf 1 0 0 rg")).toEqual({ font: "Helv", size: 0.5, color: [1, 0, 0] })
		expect(readDefaultAppearance("0 g")).toEqual({ font: "", size: null, color: [0] })
		expect(readDefaultAppearance("/Helv 1.2.3 Tf 1 0 rg")).toEqual({ font: "", size: null, color: null })
		expect(readDefaultAppearance("")).toEqual({ font: "", size: null, color: null })
	})

	it("reads imported text boxes' /DA in linear time, a 1024-digit run in every entry", () => {
		const digits = "1".repeat(1024)
		const entry = `<freetext page='0' rect='72,600,300,650'><defaultappearance>${digits}</defaultappearance><contents>Hi</contents></freetext>`
		const entries = parseXfdf(
			`<?xml version='1.0' encoding='UTF-8'?><xfdf xmlns='http://ns.adobe.com/xfdf/'><annots>${entry.repeat(5000)}</annots></xfdf>`
		)

		expect(entries).toHaveLength(5000)
		expect(entries[0]?.defaultAppearance).toBe(digits)

		const started = performance.now()

		expect(entries.some(xfdfNeedsTextLayout)).toBe(false)
		expect(readDefaultAppearance(`${digits.slice(4)} g`).color).toEqual([Number(digits.slice(4))])
		expect(performance.now() - started).toBeLessThan(budget(500))
	})
})

describe("text boxes in embedded fonts", () => {
	it(
		"embeds a subset, names it in /DA and /DR, and keeps text and face through a save",
		async () => {
			const source = makePdf({ pages: 1 })
			const engine = startEngine(source)

			await engine.open()
			await addBox(engine.client, { rect: [72, 100, 300, 160], text: "Hello Arimo", font: "Arimo" })

			const listed = await annotations(engine.client)

			expect(listed[0]).toMatchObject({ type: "FreeText", text: "Hello Arimo", font: "Arimo" })

			const bytes = await saved(engine.client, source)
			const document = reopen(bytes)
			const [box] = freeTexts(document)

			if (box === undefined) throw new Error("no text box")

			expect(box.getObject().get("DA").asString()).toMatch(/^\/FoArimo 14 Tf/u)
			expect(box.getContents()).toBe("Hello Arimo")
			expect(shownText(box)).toBe("Hello Arimo")

			// Drawn at the box's top left as MuPDF places a standard face's text (first baseline 0.8 em down; the line's
			// bounds take the face's ascent above that).
			const [x0, y0, x1, y1] = textBounds(box)

			expect(x0).toBeGreaterThanOrEqual(72)
			expect(x0).toBeLessThan(76)
			expect(y0).toBeGreaterThanOrEqual(100 - 14 * 0.25)
			expect(y1).toBeLessThan(100 + 14 * 1.3)
			expect(x1).toBeLessThan(300)

			const shared = document.getTrailer().get("Root", "AcroForm", "DR", "Font", "FoArimo")
			const name = shared.get("BaseFont").asName()

			expect(name).toMatch(SUBSET)
			expect(name.replace(SUBSET, "")).toBe("Arimo-Regular")
			expect(shared.get("DescendantFonts", 0, "FontDescriptor", "FontFile2").isStream()).toBe(true)
			// The appearance draws with the very font /DR holds.
			expect(textFonts(box).map(font => font.id)).toContain(shared.asIndirect())
			expect([...new Set(unicodeOf(shared))].sort().join("")).toBe(" AHeilmor")

			const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 })
			const loaded = await task.promise
			const page = await loaded.getPage(1)
			const [read] = (await page.getAnnotations()) as {
				subtype: string
				textContent?: string[]
				defaultAppearanceData?: { fontName: string }
			}[]

			// pdf.js decodes the appearance's text through the embedded font, and reads the face /DA names.
			expect(read).toMatchObject({
				subtype: "FreeText",
				textContent: ["Hello Arimo"],
				defaultAppearanceData: { fontName: "FoArimo" }
			})

			await task.destroy()
			document.destroy()
		},
		TIMEOUT
	)

	it(
		"falls back to embedded Noto subsets for text the face lacks, keeping a standard face's /DA",
		async () => {
			const source = makePdf({ pages: 1 })
			const engine = startEngine(source)
			const text = "Привет Ελλάδα 你好 مرحبا"

			await engine.open()
			await addBox(engine.client, { rect: [72, 100, 400, 200], text, font: "Helv", callout: [40, 40] })

			const document = reopen(await saved(engine.client, source))
			const [box] = freeTexts(document)

			if (box === undefined) throw new Error("no text box")

			const names = textFonts(box).map(font => font.name.replace(SUBSET, ""))

			expect(box.getDefaultAppearance().font).toBe("Helv")
			expect(box.getIntent()).toBe("FreeTextCallout")
			expect(names).toContain("Arimo-Regular")
			expect(names.some(name => name.startsWith("NotoSansSC"))).toBe(true)
			expect(names.some(name => name.startsWith("NotoNaskhArabic"))).toBe(true)
			expect(textFonts(box).every(font => SUBSET.test(font.name))).toBe(true)
			expect(shownText(box)).toContain("Привет Ελλάδα 你好")
			// MuPDF reads glyphs left to right, so the right-to-left run reads in the order it shows.
			expect(shownText(box)).toContain([..."مرحبا"].reverse().join(""))
			// A standard face has no font of its own to share.
			expect(document.getTrailer().get("Root", "AcroForm").isNull()).toBe(true)
			document.destroy()
		},
		TIMEOUT
	)

	it(
		"re-subsets the shared font when a box's text changes, for every box using it",
		async () => {
			const source = makePdf({ pages: 1 })
			const engine = startEngine(source)

			await engine.open()

			const first = await addBox(engine.client, { rect: [72, 100, 300, 140], text: "abc", font: "Carlito" })

			await addBox(engine.client, { rect: [72, 200, 300, 240], text: "xyz", font: "Carlito" })

			const args = { page: 0, id: first, text: "def" }
			const layout = await engine.client.call("annotationTextPrepare", { command: "annotations.text", args })

			expect(layout?.entries).toHaveLength(2)

			if (layout === null) throw new Error("no layout")

			await engine.client.call("dispatch", { command: "annotations.text", args: { ...args, layout } })

			const document = reopen(await saved(engine.client, source))
			const boxes = freeTexts(document)
			const shared = document.getTrailer().get("Root", "AcroForm", "DR", "Font", "FoCarlito")
			const glyphs = [...unicodeOf(shared)].sort().join("")

			expect(boxes.map(shownText)).toEqual(["def", "xyz"])
			expect(glyphs).toBe("defxyz")

			for (const box of boxes) expect(textFonts(box).map(font => font.id)).toEqual([shared.asIndirect()])

			document.destroy()
		},
		TIMEOUT
	)

	it(
		"adds little to the file for a short text",
		async () => {
			const source = makePdf({ pages: 1 })
			const standard = startEngine(source)
			const embedded = startEngine(source)

			await standard.open()
			await embedded.open()
			await addBox(standard.client, { rect: [72, 100, 300, 140], text: "Hello", font: "Helv" })
			await addBox(embedded.client, { rect: [72, 100, 300, 140], text: "Hello", font: "Tinos" })

			const growth = (await saved(embedded.client, source)).length - (await saved(standard.client, source)).length

			expect(growth).toBeLessThan(12 * 1024)
		},
		TIMEOUT
	)

	it(
		"leaves the standard-font path as MuPDF draws it",
		async () => {
			const source = makePdf({ pages: 1 })
			const engine = startEngine(source)
			const args = {
				page: 0,
				author: AUTHOR,
				rect: [72, 100, 300, 140],
				text: "Plain text",
				font: "TiRo",
				size: 12,
				color: [0, 0, 0],
				align: "left"
			}

			await engine.open()

			expect(await engine.client.call("annotationTextPrepare", { command: "annotations.textBox", args })).toBeNull()

			await engine.client.call("dispatch", { command: "annotations.textBox", args })

			const document = reopen(await saved(engine.client, source))
			const [box] = freeTexts(document)
			const normal = box?.getObject().get("AP", "N")

			expect(box?.getDefaultAppearance().font).toBe("TiRo")
			expect(normal?.readStream().asString()).toContain("/TiRo 12 Tf")
			expect(normal?.get("Resources", "XObject", TEXT_FORM).isNull()).toBe(true)
			expect(document.getTrailer().get("Root", "AcroForm").isNull()).toBe(true)
			document.destroy()
		},
		TIMEOUT
	)

	it(
		"lays a box's changed text or face out for the rect that comes with the change",
		async () => {
			const source = makePdf({ pages: 1 })
			const engine = startEngine(source)

			await engine.open()

			const id = await addBox(engine.client, { rect: [72, 100, 272, 140], text: "Short", font: "Arimo" })
			const text = "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen LAST"

			for (const [command, args] of [
				["annotations.text", { page: 0, id, text, rect: [72, 100, 272, 220] }],
				["annotations.style", { page: 0, id, style: { font: "Cousine" }, rect: [72, 100, 272, 260] }]
			] as const) {
				const layout = await engine.client.call("annotationTextPrepare", { command, args })

				if (layout === null) throw new Error("no layout")

				const { bytes, entries } = layout

				await engine.client.call("dispatch", { command, args: { ...args, layout: { bytes, entries } } })
			}

			const [info] = await annotations(engine.client)

			expect(info).toMatchObject({ font: "Cousine", rect: [72, 100, 272, 260] })

			const document = reopen(await saved(engine.client, source))
			const [box] = freeTexts(document)

			if (box === undefined) throw new Error("no text box")

			const [, top, , bottom] = textBounds(box)

			expect(shownText(box)).toContain("LAST")
			expect(top).toBeGreaterThan(95)
			expect(bottom).toBeLessThanOrEqual(260)
			// More lines than the box had room for.
			expect(bottom - top).toBeGreaterThan(60)
			document.destroy()
		},
		TIMEOUT
	)

	it(
		"keeps the laid-out text through a move and an opacity change, refuses a relayout without one, and undoes",
		async () => {
			const source = makePdf({ pages: 1 })
			const engine = startEngine(source)

			await engine.open()

			const id = await addBox(engine.client, { rect: [72, 100, 300, 140], text: "Moved", font: "Cousine" })

			await engine.client.call("dispatch", { command: "annotations.move", args: { page: 0, id, dx: 20, dy: 30 } })
			// Opacity leaves the layout as it was: no new one needed, the text drawn under the appearance's opacity.
			await engine.client.call("dispatch", { command: "annotations.style", args: { page: 0, id, style: { opacity: 0.5 } } })
			await expect(
				engine.client.call("dispatch", { command: "annotations.style", args: { page: 0, id, style: { font: "Caladea" } } })
			).rejects.toThrow(TEXT_LAYOUT_NEEDED)

			const restyle = { page: 0, id, style: { font: "Caladea" as const } }
			const layout = await engine.client.call("annotationTextPrepare", { command: "annotations.style", args: restyle })

			if (layout === null) throw new Error("no layout")

			await engine.client.call("dispatch", { command: "annotations.style", args: { ...restyle, layout } })

			expect((await annotations(engine.client))[0]).toMatchObject({ font: "Caladea", rect: [92, 130, 320, 170] })

			await engine.client.call("undo", {})

			expect((await annotations(engine.client))[0]?.font).toBe("Cousine")

			const document = reopen(await saved(engine.client, source))
			const [box] = freeTexts(document)

			if (box === undefined) throw new Error("no text box")

			expect(shownText(box)).toBe("Moved")

			const appearance = box.getObject().get("AP", "N").readStream().asString()

			expect(appearance.indexOf(" gs")).toBeGreaterThan(-1)
			expect(appearance.indexOf(" gs")).toBeLessThan(appearance.indexOf(`/${TEXT_FORM} Do`))
			expect(textFonts(box).map(font => font.name.replace(SUBSET, ""))).toEqual(["Cousine-Regular"])
			document.destroy()
		},
		TIMEOUT
	)

	it(
		"answers a new box in a standard face with Latin text from its arguments, without a dry run",
		async () => {
			const source = makePdf({ pages: 1 })
			const engine = startEngine(source)
			// A page the document lacks: a dry run would fail on it.
			const box = {
				page: 9,
				author: AUTHOR,
				rect: [72, 100, 300, 140],
				text: "Plain",
				font: "Helv",
				size: 12,
				color: [0, 0, 0],
				align: "left"
			}
			const prepare = (command: "annotations.textBox" | "annotations.callout" | "fillSign.text", args: Record<string, unknown>) =>
				engine.client.call("annotationTextPrepare", { command, args })

			await engine.open()
			expect(await prepare("annotations.textBox", box)).toBeNull()
			expect(await prepare("annotations.callout", { ...box, anchor: [40, 40] })).toBeNull()
			expect(
				await prepare("fillSign.text", {
					page: 9,
					box: [72, 100, 300, 130],
					author: "",
					text: "Plain",
					font: "sans",
					size: 12,
					color: [0, 0, 0]
				})
			).toBeNull()
			await expect(prepare("annotations.textBox", { ...box, font: "Arimo" })).rejects.toThrow()
			await expect(
				prepare("fillSign.text", {
					page: 9,
					box: [72, 100, 300, 130],
					author: "",
					text: "日本",
					font: "sans",
					size: 12,
					color: [0, 0, 0]
				})
			).rejects.toThrow()
		},
		TIMEOUT
	)

	it(
		"lays out Fill & Sign text a standard face cannot show, and refuses it without a layout",
		async () => {
			const source = makePdf({ pages: 1 })
			const engine = startEngine(source)
			const args = { page: 0, box: [72, 100, 300, 130], author: "", text: "Αθήνα, 2026", font: "sans", size: 12, color: [0, 0, 0] }

			await engine.open()
			await expect(engine.client.call("dispatch", { command: "fillSign.text", args })).rejects.toThrow(TEXT_LAYOUT_NEEDED)

			const layout = await engine.client.call("annotationTextPrepare", { command: "fillSign.text", args })

			if (layout === null) throw new Error("no layout")

			await engine.client.call("dispatch", { command: "fillSign.text", args: { ...args, layout } })

			const document = reopen(await saved(engine.client, source))
			const [box] = freeTexts(document)

			if (box === undefined) throw new Error("no text box")

			expect(shownText(box)).toBe("Αθήνα, 2026")
			expect(textFonts(box).map(font => font.name.replace(SUBSET, ""))).toEqual(["Arimo-Regular"])
			document.destroy()
		},
		TIMEOUT
	)

	it(
		"draws Fill & Sign text in every bundled face, with a fallback face for text it lacks, and the standard faces unembedded",
		async () => {
			const source = makePdf({ pages: 1 })
			const engine = startEngine(source)
			const place = async (font: PdfFillFont, text: string, top: number): Promise<void> => {
				const args = { page: 0, box: [72, top, 400, top + 30], author: "", text, font, size: 12, color: [0, 0, 0] }
				const layout = await engine.client.call("annotationTextPrepare", { command: "fillSign.text", args })

				await engine.client.call("dispatch", { command: "fillSign.text", args: layout === null ? args : { ...args, layout } })
			}

			await engine.open()
			expect(PDF_FILL_FONTS).toEqual(["sans", "serif", "mono", "Arimo", "Tinos", "Cousine", "Carlito", "Caladea"])
			expect(
				await engine.client.call("annotationTextPrepare", {
					command: "fillSign.text",
					args: { page: 0, box: [72, 40, 400, 70], author: "", text: "Plain", font: "serif", size: 12, color: [0, 0, 0] }
				})
			).toBeNull()
			await expect(
				engine.client.call("dispatch", {
					command: "fillSign.text",
					args: { page: 0, box: [72, 40, 400, 70], author: "", text: "No layout", font: "Carlito", size: 12, color: [0, 0, 0] }
				})
			).rejects.toThrow(TEXT_LAYOUT_NEEDED)

			const embedded = PDF_FILL_FONTS.filter(font => font !== "sans" && font !== "serif" && font !== "mono")

			for (const [index, font] of embedded.entries()) await place(font, `${font} text`, 100 + index * 40)

			await place("Carlito", "Carlito 日本", 320)
			await place("mono", "Courier", 360)

			const document = reopen(await saved(engine.client, source))
			const boxes = freeTexts(document)
			const byText = new Map(boxes.map(box => [shownText(box), box]))

			for (const font of embedded) {
				const box = byText.get(`${font} text`)

				if (box === undefined) throw new Error(`no ${font} box`)

				expect(box.getObject().get("DA").asString()).toMatch(new RegExp(`^/Fo${font} 12 Tf`, "u"))
				expect(textFonts(box).map(face => face.name.replace(SUBSET, ""))).toEqual([`${font}-Regular`])
				expect(textFonts(box).every(face => SUBSET.test(face.name))).toBe(true)
			}

			const mixed = byText.get("Carlito 日本")

			if (mixed === undefined) throw new Error("no fallback box")

			expect(textFonts(mixed).map(face => face.name.replace(SUBSET, ""))[0]).toBe("Carlito-Regular")
			expect(textFonts(mixed).length).toBeGreaterThan(1)

			const standard = byText.get("Courier")

			if (standard === undefined) throw new Error("no standard box")

			expect(standard.getDefaultAppearance().font).toBe("Cour")
			expect(standard.getObject().get("AP", "N", "Resources", "XObject", TEXT_FORM).isNull()).toBe(true)
			document.destroy()
		},
		TIMEOUT
	)
})

// The file with a text box MuPDF draws (no layout of its own), as earlier releases and other writers leave a standard
// face's text.
function withLegacyBox(source: Uint8Array, text: string): Uint8Array {
	const document = reopen(source)
	const page = document.loadPage(0)
	const box = page.createAnnotation("FreeText")

	box.setRect([72, 100, 300, 160])
	box.setDefaultAppearance("Helv", 14, [0, 0, 0])
	box.setContents(text)
	box.setIntent("FreeTextCallout")
	box.setCalloutLine([
		[40, 40],
		[72, 130]
	])
	box.update()

	const bytes = document.saveToBuffer("").asUint8Array().slice()

	page.destroy()
	document.destroy()

	return bytes
}

function xfdfOf(text: string): Uint8Array {
	return new TextEncoder().encode(
		"<?xml version='1.0' encoding='UTF-8'?><xfdf xmlns='http://ns.adobe.com/xfdf/' xml:space='preserve'><annots>" +
			"<freetext page='0' rect='72,600,300,650' name='f1'><defaultappearance>/Helv 14 Tf 0 0 0 rg</defaultappearance>" +
			"<contents>" +
			text +
			"</contents></freetext><square page='0' rect='72,400,120,450' name='s1'/></annots></xfdf>"
	)
}

describe("text boxes laid out elsewhere or before", () => {
	it(
		"moves and re-anchors a box MuPDF draws with text a standard face cannot show, and lays it out on a resize",
		async () => {
			const source = withLegacyBox(makePdf({ pages: 1 }), "Привет")
			const engine = startEngine(source)

			await engine.open()

			const [listed] = await annotations(engine.client)

			if (listed === undefined) throw new Error("no text box")

			const ref = { page: 0, id: listed.id }

			await engine.client.call("dispatch", { command: "annotations.move", args: { ...ref, dx: 10, dy: 10 } })
			await engine.client.call("dispatch", { command: "annotations.anchor", args: { ...ref, anchor: [30, 30] } })

			const kept = reopen(await written(engine.client, source))

			expect(freeTexts(kept)[0]?.getObject().get("AP", "N", "Resources", "XObject", TEXT_FORM).isNull()).toBe(true)
			kept.destroy()

			const resize = { ...ref, rect: [82, 110, 340, 190] }

			await expect(engine.client.call("dispatch", { command: "annotations.resize", args: resize })).rejects.toThrow(
				TEXT_LAYOUT_NEEDED
			)

			const layout = await engine.client.call("annotationTextPrepare", { command: "annotations.resize", args: resize })

			if (layout === null) throw new Error("no layout")

			await engine.client.call("dispatch", { command: "annotations.resize", args: { ...resize, layout } })

			const document = reopen(await saved(engine.client, source))
			const [box] = freeTexts(document)

			if (box === undefined) throw new Error("no text box")

			expect(shownText(box)).toBe("Привет")
			expect(textFonts(box).map(font => font.name.replace(SUBSET, ""))).toEqual(["Arimo-Regular"])
			document.destroy()
		},
		TIMEOUT
	)

	it(
		"lays out imported text boxes a standard face cannot show, by their place, and refuses them without a layout",
		async () => {
			const source = makePdf({ pages: 1 })
			const engine = startEngine(source)
			const args = { xfdf: xfdfOf("Привет, мир") }

			await engine.open()

			// Text a standard face shows takes no layout.
			expect(
				await engine.client.call("annotationTextPrepare", { command: "annotations.importXfdf", args: { xfdf: xfdfOf("Hi") } })
			).toBeNull()
			await expect(engine.client.call("dispatch", { command: "annotations.importXfdf", args })).rejects.toThrow(TEXT_LAYOUT_NEEDED)

			const layout = await engine.client.call("annotationTextPrepare", { command: "annotations.importXfdf", args })

			if (layout === null) throw new Error("no layout")

			expect(layout.entries).toHaveLength(1)
			expect(layout.entries[0]?.self).toBeUndefined()

			await engine.client.call("dispatch", { command: "annotations.importXfdf", args: { ...args, layout } })

			const document = reopen(await saved(engine.client, source))
			const [box] = freeTexts(document)

			if (box === undefined) throw new Error("no text box")

			expect(box.getDefaultAppearance().font).toBe("Helv")
			expect(shownText(box)).toBe("Привет, мир")
			expect(textFonts(box).every(font => SUBSET.test(font.name))).toBe(true)
			document.destroy()
		},
		TIMEOUT
	)
})

describe("text boxes through XFDF", () => {
	it(
		"keeps a bundled face through an export and an import",
		async () => {
			const source = makePdf({ pages: 1 })
			const engine = startEngine(source)

			await engine.open()
			await addBox(engine.client, { rect: [72, 100, 300, 140], text: "Round trip", font: "Tinos" })

			const xfdf = new TextEncoder().encode(await engine.client.call("exportXfdf", { href: null }))

			expect(new TextDecoder().decode(xfdf)).toContain("/FoTinos 14 Tf")

			const target = startEngine(source)
			const args = { xfdf }

			await target.open()
			await expect(target.client.call("dispatch", { command: "annotations.importXfdf", args })).rejects.toThrow(TEXT_LAYOUT_NEEDED)

			const layout = await target.client.call("annotationTextPrepare", { command: "annotations.importXfdf", args })

			if (layout === null) throw new Error("no layout")

			await target.client.call("dispatch", { command: "annotations.importXfdf", args: { ...args, layout } })

			expect((await annotations(target.client))[0]).toMatchObject({ type: "FreeText", text: "Round trip", font: "Tinos" })

			const document = reopen(await saved(target.client, source))
			const [box] = freeTexts(document)

			if (box === undefined) throw new Error("no text box")

			expect(box.getObject().get("DA").asString()).toMatch(/^\/FoTinos 14 Tf/u)
			expect(shownText(box)).toBe("Round trip")
			expect(textFonts(box).map(font => font.name.replace(SUBSET, ""))).toEqual(["Tinos-Regular"])
			document.destroy()
		},
		TIMEOUT
	)
})

describe("text layouts replayed and refused", () => {
	it(
		"refuses a layout another change overtook",
		async () => {
			const source = makePdf({ pages: 1 })
			const engine = startEngine(source)

			await engine.open()

			const first = await addBox(engine.client, { rect: [72, 100, 300, 140], text: "one", font: "Tinos" })
			const second = await addBox(engine.client, { rect: [72, 200, 300, 240], text: "two", font: "Tinos" })
			const args = { page: 0, id: first, text: "uno" }
			const layout = await engine.client.call("annotationTextPrepare", { command: "annotations.text", args })

			if (layout === null) throw new Error("no layout")

			const change = { page: 0, id: second, text: "dos" }
			const other = await engine.client.call("annotationTextPrepare", { command: "annotations.text", args: change })

			if (other === null) throw new Error("no layout")

			await engine.client.call("dispatch", { command: "annotations.text", args: { ...change, layout: other } })
			await expect(engine.client.call("dispatch", { command: "annotations.text", args: { ...args, layout } })).rejects.toThrow(
				TEXT_LAYOUT_STALE
			)
		},
		TIMEOUT
	)

	it(
		"draws the stored layouts again on a redo and on a rebuild past a save",
		async () => {
			const source = makePdf({ pages: 1 })
			const engine = startEngine(source)

			await engine.open()
			await addBox(engine.client, { rect: [72, 100, 300, 140], text: "first", font: "Caladea" })
			await addBox(engine.client, { rect: [72, 200, 300, 240], text: "second", font: "Caladea" })

			const begun = await engine.client.call("saveBegin", {
				inputBytes: source.length,
				memory: PDF_DESKTOP_MEMORY,
				invalidateConfirmed: false
			})

			expect(begun.status).toBe("written")
			await upload(engine.client)
			await engine.client.call("saveEnd", { outcome: "saved", next: "continue" })

			// Back past the save: the file as opened, the first box's step run again with its layout.
			await engine.client.call("undo", {})

			const rebuilt = reopen(await written(engine.client, source))

			expect(freeTexts(rebuilt).map(shownText)).toEqual(["first"])
			rebuilt.destroy()

			await engine.client.call("redo", {})

			const document = reopen(await saved(engine.client, source))
			const boxes = freeTexts(document)
			const shared = document.getTrailer().get("Root", "AcroForm", "DR", "Font", "FoCaladea")

			expect(boxes.map(shownText)).toEqual(["first", "second"])

			for (const box of boxes) expect(textFonts(box).map(font => font.id)).toEqual([shared.asIndirect()])

			document.destroy()
		},
		TIMEOUT
	)

	it(
		"leaves a signed document's form dictionary alone",
		async () => {
			const source = new Uint8Array(readFileSync(new URL("../fixtures/pdfsign/approval-rsa.pdf", import.meta.url)))
			const engine = startEngine(source)

			await engine.open()
			await addBox(engine.client, { rect: [72, 200, 300, 240], text: "First", font: "Arimo" })

			// Without a shared font, a new box in the same face leaves the other boxes' subsets as they are.
			const args = {
				page: 0,
				author: AUTHOR,
				rect: [72, 100, 300, 140],
				text: "Signed copy",
				font: "Arimo",
				size: 14,
				color: [0, 0, 0],
				align: "left"
			}
			const layout = await engine.client.call("annotationTextPrepare", { command: "annotations.textBox", args })

			expect(layout?.entries).toHaveLength(1)
			expect(layout?.entries[0]?.self).toBe(true)

			await addBox(engine.client, { rect: [72, 100, 300, 140], text: "Signed copy", font: "Arimo" })

			const begun = await engine.client.call("saveBegin", {
				inputBytes: source.length,
				memory: PDF_DESKTOP_MEMORY,
				invalidateConfirmed: false
			})

			expect(begun.status).toBe("written")

			const document = reopen((await upload(engine.client)).bytes)
			const box = freeTexts(document).find(entry => entry.getContents() === "Signed copy")

			if (box === undefined) throw new Error("no text box")

			expect(shownText(box)).toBe("Signed copy")
			expect(freeTexts(document).map(shownText)).toContain("First")
			expect(document.getTrailer().get("Root", "AcroForm", "DR", "Font", "FoArimo").isNull()).toBe(true)
			document.destroy()
		},
		TIMEOUT
	)

	it(
		"lays out only boxes in the same bundled face, and leaves out a box whose text is longer than a layout takes",
		async () => {
			const base = makePdf({ pages: 1 })
			const engine = startEngine(base)

			await engine.open()
			await addBox(engine.client, { rect: [72, 100, 300, 140], text: "long", font: "Arimo" })
			await addBox(engine.client, { rect: [72, 300, 300, 340], text: "other face", font: "Tinos" })

			// The first box's text made longer than a layout takes, its appearance left as it is.
			const edited = reopen(await saved(engine.client, base))
			const [long] = freeTexts(edited)

			long?.getObject().put("Contents", edited.newString("a".repeat(150_000)))

			const source = edited.saveToBuffer("").asUint8Array().slice()

			edited.destroy()

			const next = startEngine(source)

			await next.open()

			const args = {
				page: 0,
				author: AUTHOR,
				rect: [72, 200, 300, 240],
				text: "new",
				font: "Arimo",
				size: 14,
				color: [0, 0, 0],
				align: "left"
			}
			const layout = await next.client.call("annotationTextPrepare", { command: "annotations.textBox", args })

			expect(layout?.entries).toHaveLength(1)
			expect(layout?.entries[0]?.self).toBe(true)
		},
		TIMEOUT
	)

	it("takes entry keys as long as a text at the limit escapes to", () => {
		const bytes = new Uint8Array(1)
		const key = "\\n".repeat(150_000)

		expect(key.length).toBeLessThanOrEqual(PDF_TEXT_LAYOUT_MAX_KEY)
		expect(parseLayout({ layout: { bytes, entries: [{ self: true, key }] } }).ok).toBe(true)
		expect(parseLayout({ layout: { bytes, entries: [{ self: true, key: "x".repeat(PDF_TEXT_LAYOUT_MAX_KEY + 1) }] } }).ok).toBe(false)
		expect(parseLayout({ layout: { bytes, entries: [{ page: 0, at: 1, key: "a" }] } }).ok).toBe(true)
		expect(
			parseLayout({
				layout: {
					bytes,
					entries: [
						{ self: true, key: "a" },
						{ self: true, key: "b" }
					]
				}
			}).ok
		).toBe(false)
	})
})

type TextCommand = "annotations.textBox" | "annotations.callout" | "annotations.text" | "fillSign.text"

// Runs a text command with the layout its request answers.
async function dispatchText(client: PdfEngineClient, command: TextCommand, args: Record<string, unknown>): Promise<number> {
	const layout = await client.call("annotationTextPrepare", { command, args })
	const result = await client.call("dispatch", { command, args: layout === null ? args : { ...args, layout } })

	return result.created?.id ?? -1
}

interface ShownLine {
	readonly direction: readonly [number, number]
	readonly box: readonly [number, number, number, number]
}

// The lines (page space) an annotation's appearance draws: their direction and bounds.
function shownLines(annotation: mupdf.PDFAnnotation): ShownLine[] {
	const list = annotation.toDisplayList()
	const text = list.toStructuredText("preserve-whitespace")
	const out: ShownLine[] = []

	text.walk({
		beginLine: (bbox, _wmode, direction) => {
			out.push({
				direction: [Math.round(direction[0]), Math.round(direction[1])],
				box: [bbox[0], bbox[1], bbox[2], bbox[3]]
			})
		}
	})
	text.destroy()
	list.destroy()

	return out
}

function expectLines(actual: readonly ShownLine[], expected: readonly ShownLine[], shift: readonly [number, number] = [0, 0]): void {
	expect(actual.map(line => line.direction)).toEqual(expected.map(line => line.direction))

	for (const [index, line] of actual.entries())
		for (const [side, value] of line.box.entries())
			expect(value).toBeCloseTo((expected[index]?.box[side] ?? Number.NaN) + (shift[side % 2] ?? 0), 1)
}

function byContents(document: mupdf.PDFDocument, text: string): mupdf.PDFAnnotation {
	const box = freeTexts(document).find(entry => entry.getContents() === text)

	if (box === undefined) throw new Error(`no box "${text}"`)

	return box
}

function formMatrix(annotation: mupdf.PDFAnnotation): string {
	return annotation.getObject().get("AP", "N", "Resources", "XObject", TEXT_FORM, "Matrix").toString(true, true)
}

describe("text boxes on turned pages", () => {
	const style = { size: 14, color: [0, 0, 0], align: "left" }
	const boxes: readonly { readonly command: TextCommand; readonly args: Record<string, unknown> }[] = [
		{ command: "annotations.textBox", args: { ...style, rect: [60, 60, 260, 100], text: "Laid out Carlito text", font: "Carlito" } },
		{ command: "annotations.textBox", args: { ...style, rect: [60, 120, 260, 160], text: "Привет мир как дела", font: "Helv" } },
		{
			command: "annotations.callout",
			args: { ...style, rect: [60, 200, 260, 240], text: "Zażółć gęślą jaźń", font: "Helv", anchor: [320, 300] }
		},
		{ command: "fillSign.text", args: { ...style, box: [60, 320, 260, 350], text: "Иван Петров", font: "sans", size: 12 } }
	]

	it(
		"draws text boxes, callouts and Fill & Sign text upright at every page rotation",
		async () => {
			const source = makePdf({ pages: 1 })
			let upright: readonly ShownLine[][] = []

			for (const degrees of [0, 90, 180, -90] as const) {
				const engine = startEngine(source)

				await engine.open()

				if (degrees !== 0) await engine.client.call("dispatch", { command: "pages.rotate", args: { pages: [0], degrees } })

				for (const { command, args } of boxes) await dispatchText(engine.client, command, { page: 0, author: AUTHOR, ...args })

				const document = reopen(await saved(engine.client, source))
				const drawn = freeTexts(document)
				const lines = drawn.map(shownLines)

				expect(drawn).toHaveLength(boxes.length)

				if (degrees === 0) {
					upright = lines
					expect(lines.map(entry => entry.length)).toEqual([1, 1, 1, 1])
					expect(drawn.map(formMatrix)).toEqual(["null", "null", "null", "null"])
				}

				for (const [index, entry] of lines.entries()) {
					const box = (boxes[index]?.args["rect"] ?? boxes[index]?.args["box"]) as readonly number[]

					expectLines(entry, upright[index] ?? [])

					for (const line of entry) {
						expect(line.box[0]).toBeGreaterThanOrEqual((box[0] ?? 0) - 1)
						expect(line.box[2]).toBeLessThanOrEqual((box[2] ?? 0) + 1)
						expect(line.box[1]).toBeGreaterThanOrEqual((box[1] ?? 0) - 4)
						expect(line.box[3]).toBeLessThanOrEqual((box[3] ?? 0) + 1)
					}
				}

				document.destroy()
			}
		},
		TIMEOUT
	)

	it(
		"keeps a box's look when its page was turned before it moves or shares its font, until its own text changes",
		async () => {
			const source = makePdf({ pages: 1 })
			const engine = startEngine(source)
			const box = { page: 0, author: AUTHOR, ...style, font: "Carlito" }
			const turn = (degrees: 90 | -90) => engine.client.call("dispatch", { command: "pages.rotate", args: { pages: [0], degrees } })
			const read = async <T>(run: (document: mupdf.PDFDocument) => T): Promise<T> => {
				const document = reopen(await written(engine.client, source))

				try {
					return run(document)
				} finally {
					document.destroy()
				}
			}

			await engine.open()

			const first = await dispatchText(engine.client, "annotations.textBox", {
				...box,
				rect: [60, 60, 260, 100],
				text: "first box here"
			})
			const before = await read(document => shownLines(byContents(document, "first box here")))

			await turn(90)
			// Up the page as turned is towards the left of the page as it was.
			await engine.client.call("dispatch", { command: "annotations.move", args: { page: 0, id: first, dx: 0, dy: 40 } })
			await turn(-90)

			const moved = await read(document => {
				const found = byContents(document, "first box here")

				expect(formMatrix(found)).toBe("null")

				return shownLines(found)
			})

			expectLines(moved, before, [40, 0])

			await turn(90)
			await dispatchText(engine.client, "annotations.textBox", { ...box, rect: [300, 60, 500, 100], text: "second box here" })

			await read(document => {
				const second = byContents(document, "second box here")
				const kept = byContents(document, "first box here")

				expect(shownLines(second).map(line => line.direction)).toEqual([[1, 0]])
				expect(formMatrix(kept)).toBe("null")
				// One subset for both, whichever way each is turned.
				expect(textFonts(kept)).toEqual(textFonts(second))
			})

			await turn(-90)
			await read(document => expectLines(shownLines(byContents(document, "first box here")), moved))
			await turn(90)
			await dispatchText(engine.client, "annotations.text", { page: 0, id: first, text: "edited" })

			await read(document => {
				expect(shownLines(byContents(document, "edited")).map(line => line.direction)).toEqual([[1, 0]])
				// Laid out again for the shared font, turned as before.
				expect(shownLines(byContents(document, "second box here")).map(line => line.direction)).toEqual([[1, 0]])
			})
		},
		TIMEOUT
	)

	it(
		"refuses a layout made before its page was turned upside down",
		async () => {
			const source = makePdf({ pages: 1 })
			const engine = startEngine(source)
			const args = { page: 0, author: AUTHOR, ...style, rect: [60, 60, 260, 100], text: "stale", font: "Arimo" }

			await engine.open()

			const layout = await engine.client.call("annotationTextPrepare", { command: "annotations.textBox", args })

			await engine.client.call("dispatch", { command: "pages.rotate", args: { pages: [0], degrees: 180 } })
			await expect(engine.client.call("dispatch", { command: "annotations.textBox", args: { ...args, layout } })).rejects.toThrow(
				TEXT_LAYOUT_STALE
			)
		},
		TIMEOUT
	)
})

describe("text boxes of fractional sizes", () => {
	it(
		"keeps the laid-out text through moves by any distance",
		async () => {
			const source = makePdf({ pages: 1 })
			const engine = startEngine(source)
			let state = 7
			const random = (): number => {
				state = (state * 48271) % 2147483647

				return state / 2147483647
			}

			await engine.open()

			// Sizes about where the third decimal turns over, which float32 rounding crosses.
			for (const [index, font] of (["Carlito", "Helv", "Carlito"] as const).entries()) {
				const left = 60 + random() * 50
				const top = 60 + index * 120 + random() * 20
				const id = await addBox(engine.client, {
					rect: [left, top, left + 150.0005, top + 40.0005],
					text: font === "Helv" ? "Привет" : "Moved",
					font,
					...(index === 2 ? { callout: [400.123, 500.456] as const } : {})
				})

				for (let move = 0; move < 60; move++) {
					const back = move % 2 === 0 ? 1 : -1

					await engine.client.call("dispatch", {
						command: "annotations.move",
						args: { page: 0, id, dx: back * random() * 100, dy: back * random() * 100 }
					})
				}

				if (index === 2)
					await engine.client.call("dispatch", { command: "annotations.anchor", args: { page: 0, id, anchor: [410.7, 480.3] } })

				// More than rounding: a new layout.
				const rect = (await annotations(engine.client)).find(entry => entry.id === id)?.rect ?? [0, 0, 0, 0]

				await expect(
					engine.client.call("dispatch", {
						command: "annotations.resize",
						args: { page: 0, id, rect: [rect[0], rect[1], rect[2] + 0.1, rect[3]] }
					})
				).rejects.toThrow(TEXT_LAYOUT_NEEDED)
			}

			const document = reopen(await saved(engine.client, source))

			expect(freeTexts(document).map(shownText)).toEqual(["Moved", "Привет", "Moved"])
			expect(freeTexts(document).every(box => textFonts(box).length > 0)).toBe(true)
			document.destroy()
		},
		TIMEOUT
	)
})

describe("the other boxes a layout takes", () => {
	const BLOCK = 16 * 1024
	const PAGES = 60
	const box = { page: 0, author: AUTHOR, size: 14, color: [0, 0, 0], align: "left" }

	it(
		"reads only the pages this session laid boxes out on, and still shares one subset font",
		async () => {
			// A scan: every page's object lies between images larger than a block.
			const source = makePdf({ pages: PAGES, imageBytes: 3 * BLOCK })
			const engine = startEngine(source, { blockBytes: BLOCK, readAhead: 0, slots: 64 })

			await engine.open()

			const opened = engine.stats.bytesRead
			const first = await dispatchText(engine.client, "annotations.textBox", {
				...box,
				rect: [72, 100, 300, 140],
				text: "abc",
				font: "Carlito"
			})

			await dispatchText(engine.client, "annotations.textBox", {
				...box,
				page: 1,
				rect: [72, 200, 300, 240],
				text: "xyz",
				font: "Carlito"
			})
			await dispatchText(engine.client, "annotations.text", { page: 0, id: first, text: "def" })
			// A box taken back is gone from its page, not from its place.
			await dispatchText(engine.client, "annotations.textBox", { ...box, rect: [72, 300, 300, 340], text: "gone", font: "Carlito" })
			await engine.client.call("undo", {})

			const layout = await engine.client.call("annotationTextPrepare", {
				command: "annotations.text",
				args: { page: 0, id: first, text: "ghi" }
			})

			expect(layout?.entries).toHaveLength(2)
			expect(engine.stats.bytesRead - opened).toBeLessThan((PAGES / 4) * BLOCK)

			const document = reopen(await saved(engine.client, source))
			const shared = document.getTrailer().get("Root", "AcroForm", "DR", "Font", "FoCarlito")
			const second = document
				.loadPage(1)
				.getAnnotations()
				.find(annotation => annotation.getType() === "FreeText")

			expect([...unicodeOf(shared)].sort().join("")).toContain("defxyz")

			for (const entry of [byContents(document, "def"), second])
				expect(entry === undefined ? [] : textFonts(entry).map(font => font.id)).toEqual([shared.asIndirect()])

			document.destroy()
		},
		TIMEOUT
	)

	it(
		"finds them in every page of a document that came with the face, or whose pages changed",
		async () => {
			const source = makePdf({ pages: 3 })
			const engine = startEngine(source)
			const entries = async (client: PdfEngineClient) => {
				const args = { ...box, rect: [72, 300, 300, 340], text: "new", font: "Carlito" }
				const layout = await client.call("annotationTextPrepare", { command: "annotations.textBox", args })

				return layout?.entries.map(entry => (entry.self === true ? "self" : entry.page))
			}

			await engine.open()
			await dispatchText(engine.client, "annotations.textBox", {
				...box,
				page: 1,
				rect: [72, 100, 300, 140],
				text: "abc",
				font: "Carlito"
			})
			expect(await entries(engine.client)).toEqual(["self", 1])

			const reopened = startEngine(await written(engine.client, source))

			await reopened.open()
			expect(await entries(reopened.client)).toEqual(["self", 1])

			await engine.client.call("dispatch", { command: "pages.move", args: { order: [1, 2, 0] } })
			expect(await entries(engine.client)).toEqual(["self", 0])
			await engine.client.call("dispatch", { command: "pages.duplicate", args: { pages: [0] } })
			expect(await entries(engine.client)).toEqual(["self", 0, 1])
		},
		TIMEOUT
	)

	// The document is as long as at its first layout, in another face, with a page of a box in this one past its end.
	it.each<{ readonly name: string; readonly shorten: (client: PdfEngineClient) => Promise<unknown>; readonly at: readonly number[] }>([
		{
			name: "undone",
			shorten: async client => {
				await client.call("undo", {})
				await client.call("undo", {})
			},
			at: []
		},
		{
			name: "moved by a deleted page",
			shorten: client => client.call("dispatch", { command: "pages.delete", args: { pages: [0] } }),
			at: [2]
		}
	])(
		"finds them after a page added with one of them is $name",
		async ({ shorten, at }) => {
			const engine = startEngine(makePdf({ pages: 3 }))

			await engine.open()
			await dispatchText(engine.client, "annotations.textBox", { ...box, rect: [72, 100, 300, 140], text: "Привет", font: "Helv" })
			await engine.client.call("dispatch", { command: "pages.insertBlank", args: { at: 3, count: 1 } })
			await dispatchText(engine.client, "annotations.textBox", {
				...box,
				page: 3,
				rect: [72, 100, 300, 140],
				text: "abc",
				font: "Carlito"
			})
			await shorten(engine.client)

			const args = { ...box, rect: [72, 200, 300, 240], text: "xyz", font: "Carlito" }
			const layout = await engine.client.call("annotationTextPrepare", { command: "annotations.textBox", args })

			expect(layout?.entries.map(entry => (entry.self === true ? "self" : entry.page))).toEqual(["self", ...at])

			const added = await engine.client.call("dispatch", { command: "annotations.textBox", args: { ...args, layout } })

			expect(added.created?.page).toBe(0)
		},
		TIMEOUT
	)
})
