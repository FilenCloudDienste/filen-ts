// @vitest-environment happy-dom
import { beforeEach, describe, expect, test, vi } from "vitest"
import "pdfjs-dist/legacy/build/pdf.worker.mjs"
import { AnnotationLayer, getDocument, type PDFDocumentProxy } from "pdfjs-dist/legacy/build/pdf.mjs"
import { createFormWidgetScope, hardenFormWidgets, type FormWidgetScope } from "@filen/shared/dom/formHardening"
import {
	coversPage,
	indexFieldObjects,
	keepStoredText,
	needsFieldObjects,
	prepareAnnotations,
	type PdfAnnotation,
	type PdfFieldObjects
} from "@/components/pdfPreview/formFields"
import { PDF_FONT, buildPdf, textAppearance } from "@/tests/fixtures/pdf"

/**
 * Drives the real annotation layer and the real worker over generated documents: the behaviour under test is
 * how pdf.js reads the annotations, the storage and the field index this module hands it.
 */

const EMPTY_APPEARANCE = "<< /Type /XObject /Subtype /Form /BBox [0 0 20 20] /Length 0 >>\nstream\n\nendstream"

/** Two pages, one widget of the field `form.name` on each. Objects 5 and 6 are the widgets. */
function twoPageForm({
	widget,
	field,
	appearance,
	listed = "10 0 R",
	name = "name",
	pageOneExtra = "",
	extra = []
}: {
	widget: (page: number) => string
	field: string
	appearance: string
	listed?: string
	name?: string
	pageOneExtra?: string
	extra?: string[]
}): Uint8Array {
	return buildPdf([
		`<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [${listed}] /DR << /Font << /Helv 7 0 R >> >> /DA (/Helv 12 Tf 0 g) >> >>`,
		"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
		`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Annots [5 0 R${pageOneExtra}] /Resources << >> >>`,
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Annots [6 0 R] /Resources << >> >>",
		widget(3),
		widget(4),
		PDF_FONT,
		`<< ${field} /T (${name}) /Parent 10 0 R /Kids [5 0 R 6 0 R] >>`,
		appearance,
		"<< /T (form) /Kids [8 0 R] >>",
		...extra
	])
}

const textForm = (options: { multiline?: boolean; listed?: string; name?: string; pageOneExtra?: string; extra?: string[] } = {}) =>
	twoPageForm({
		widget: page =>
			`<< /Type /Annot /Subtype /Widget /Parent 8 0 R /Rect [50 700 300 720] /DA (/Helv 12 Tf 0 g) /F 4 /P ${page} 0 R /AP << /N 9 0 R >> >>`,
		field: `/FT /Tx ${options.multiline ? "/Ff 4096 " : ""}/V (Alice)`,
		appearance: textAppearance("Alice"),
		...options
	})

const checkboxForm = () =>
	twoPageForm({
		widget: page =>
			`<< /Type /Annot /Subtype /Widget /Parent 8 0 R /Rect [50 700 70 720] /F 4 /P ${page} 0 R /AS /Off /AP << /N << /Yes 9 0 R /Off 9 0 R >> >> >>`,
		field: "/FT /Btn /V /Off",
		appearance: EMPTY_APPEARANCE
	})

/** Option "One" on page 1 and "Two" on page 2, with `selected` chosen in the file. */
const radioForm = (selected: "One" | "Two") =>
	twoPageForm({
		widget: page => {
			const option = page === 3 ? "One" : "Two"

			return `<< /Type /Annot /Subtype /Widget /Parent 8 0 R /Rect [50 700 70 720] /F 4 /P ${page} 0 R /AS /${option === selected ? option : "Off"} /AP << /N << /${option} 9 0 R /Off 9 0 R >> >> >>`
		},
		field: `/FT /Btn /Ff 32768 /V /${selected}`,
		appearance: EMPTY_APPEARANCE
	})

const RESET_BUTTON =
	"<< /Type /Annot /Subtype /Widget /FT /Btn /Ff 65536 /T (reset) /Rect [50 600 100 620] /F 4 /P 3 0 R /A << /S /ResetForm /Fields [(form.name)] >> >>"

const linkService = {
	getAnchorUrl: () => "#",
	externalLinkTarget: null,
	externalLinkRel: null,
	eventBus: null
}

async function open(data: Uint8Array) {
	return await getDocument({
		data,
		useWorkerFetch: false,
		useSystemFonts: true,
		verbosity: 0
	}).promise
}

/**
 * What the viewer does for one page, with nothing else in the DOM, as after the page before was released, or
 * with `besideOthers` next to the pages already rendered.
 */
async function renderPage(
	pdfDocument: PDFDocumentProxy,
	scope: FormWidgetScope,
	pageNumber: number,
	indexed?: PdfFieldObjects,
	besideOthers = false
) {
	const page = await pdfDocument.getPage(pageNumber)
	const viewport = page.getViewport({ scale: 0.65 }).clone({ dontFlip: true })
	const div = document.createElement("div")

	if (!besideOthers) {
		document.body.replaceChildren()
	}

	document.body.append(div)

	const annotations: PdfAnnotation[] = await page.getAnnotations({ intent: "display" })

	await new AnnotationLayer({
		div,
		page,
		viewport,
		linkService,
		annotationStorage: pdfDocument.annotationStorage,
		accessibilityManager: null,
		annotationCanvasMap: null,
		annotationEditorUIManager: null,
		structTreeLayer: null,
		commentManager: null
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
	} as any).render({
		annotations: prepareAnnotations(annotations, pdfDocument.annotationStorage, scope),
		div,
		page,
		viewport,
		linkService,
		renderForms: true,
		fieldObjects: indexed
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
	} as any)

	keepStoredText(div, pdfDocument.annotationStorage)
	hardenFormWidgets(div, scope)

	return {
		div,
		annotations,
		field: () => {
			const field = div.querySelector<HTMLInputElement>("input, textarea")

			if (!field) {
				throw new Error("no field rendered")
			}

			return field
		}
	}
}

function type(field: HTMLInputElement, value: string): void {
	field.value = value
	field.dispatchEvent(new Event("input"))
}

function check(field: HTMLInputElement, checked: boolean): void {
	field.checked = checked
	field.dispatchEvent(new Event("change"))
}

async function openWithIndex(data: Uint8Array) {
	const pdfDocument = await open(data)
	const scope = createFormWidgetScope()
	const edited = vi.fn()

	Object.assign(pdfDocument.annotationStorage, { onSetModified: edited })

	return {
		pdfDocument,
		scope,
		edited,
		indexed: indexFieldObjects((await pdfDocument.getFieldObjects()) as PdfFieldObjects | null, scope)
	}
}

beforeEach(() => {
	document.body.replaceChildren()
})

describe("a page rendered again", () => {
	test.each([
		["single line", false],
		["multiline", true]
	])("shows the typed value of a prefilled %s field, and keeps it when typing on", async (_, multiline) => {
		const pdfDocument = await open(textForm({ multiline }))
		const scope = createFormWidgetScope()

		type((await renderPage(pdfDocument, scope, 1)).field(), "Bob")

		const again = (await renderPage(pdfDocument, scope, 1)).field()

		expect(again.value).toBe("Bob")

		type(again, `${again.value}!`)
		again.dispatchEvent(new Event("blur"))

		expect(again.value).toBe("Bob!")
		expect(pdfDocument.annotationStorage.getRawValue("5R")).toEqual({ value: "Bob!" })
	})

	test("keeps a cleared field empty", async () => {
		const pdfDocument = await open(textForm())
		const scope = createFormWidgetScope()

		type((await renderPage(pdfDocument, scope, 1)).field(), "")

		expect((await renderPage(pdfDocument, scope, 1)).field().value).toBe("")
	})

	test("still shows the typed value after a save has reset the modified flag", async () => {
		const pdfDocument = await open(textForm())
		const scope = createFormWidgetScope()

		type((await renderPage(pdfDocument, scope, 1)).field(), "Bob")
		pdfDocument.annotationStorage.resetModified()

		expect((await renderPage(pdfDocument, scope, 1)).field().value).toBe("Bob")
	})

	test("leaves an unedited field and pdf.js's own annotation data alone", async () => {
		const pdfDocument = await open(textForm())
		const scope = createFormWidgetScope()

		expect((await renderPage(pdfDocument, scope, 1)).field().value).toBe("Alice")

		const annotations: PdfAnnotation[] = [{ id: "5R", textContent: ["Alice"] }, { id: "6R", textContent: ["Alice"] }]
		const prepared = prepareAnnotations(annotations, { has: id => id === "5R" }, scope)

		expect(prepared[0]?.textContent).toBeUndefined()
		expect(prepared[1]).toBe(annotations[1])
		expect(annotations[0]?.textContent).toEqual(["Alice"])
	})
})

describe("a field with widgets on several pages", () => {
	test("saves a text field's new value on the page that was not rendered", async () => {
		const { pdfDocument, scope, indexed } = await openWithIndex(textForm())

		type((await renderPage(pdfDocument, scope, 1, indexed)).field(), "Bob")

		expect((await renderPage(pdfDocument, scope, 2, indexed)).field().value).toBe("Bob")

		const saved = await open(await pdfDocument.saveDocument())
		const other = await (await saved.getPage(2)).getAnnotations()

		expect(other[0].fieldValue).toBe("Bob")
		expect(other[0].textContent).toEqual(["Bob"])
	})

	test.each([
		["single line", false],
		["multiline", true]
	])("keeps the new value in a %s field that was already rendered when it is left again", async (_, multiline) => {
		const { pdfDocument, scope, indexed } = await openWithIndex(textForm({ multiline }))
		const first = (await renderPage(pdfDocument, scope, 1, indexed)).field()
		const second = (await renderPage(pdfDocument, scope, 2, indexed, true)).field()

		type(first, "Bob")
		second.dispatchEvent(new Event("focus"))
		second.dispatchEvent(new Event("blur"))

		expect(second.value).toBe("Bob")

		type(second, `${second.value}!`)

		expect(first.value).toBe("Bob!")
		expect(pdfDocument.annotationStorage.getRawValue("5R")).toEqual({ value: "Bob!" })
		expect(pdfDocument.annotationStorage.getRawValue("6R")).toEqual({ value: "Bob!" })
	})

	test("keeps a field empty that was cleared through its other widget", async () => {
		const { pdfDocument, scope, indexed } = await openWithIndex(textForm())
		const first = (await renderPage(pdfDocument, scope, 1, indexed)).field()
		const second = (await renderPage(pdfDocument, scope, 2, indexed, true)).field()

		type(first, "")
		second.dispatchEvent(new Event("blur"))

		expect(second.value).toBe("")
	})

	test("leaves the formatted text of an unedited field alone when it is left", async () => {
		const { pdfDocument, scope, edited, indexed } = await openWithIndex(
			twoPageForm({
				widget: page =>
					`<< /Type /Annot /Subtype /Widget /Parent 8 0 R /Rect [50 700 300 720] /DA (/Helv 12 Tf 0 g) /F 4 /P ${page} 0 R /AP << /N 9 0 R >> >>`,
				field: "/FT /Tx /V (1000)",
				appearance: textAppearance("1,000.00")
			})
		)
		const field = (await renderPage(pdfDocument, scope, 1, indexed)).field()

		field.dispatchEvent(new Event("focus"))
		field.dispatchEvent(new Event("blur"))

		expect(field.value).toBe("1,000.00")
		expect(edited).not.toHaveBeenCalled()
	})

	test("ticks a checkbox on the page that was not rendered", async () => {
		const { pdfDocument, scope, edited, indexed } = await openWithIndex(checkboxForm())
		const first = (await renderPage(pdfDocument, scope, 1, indexed)).field()

		expect(edited).not.toHaveBeenCalled()

		check(first, true)

		expect(pdfDocument.annotationStorage.getRawValue("6R")).toEqual({ value: true })
		expect((await renderPage(pdfDocument, scope, 2, indexed)).field().checked).toBe(true)
	})

	test("clears the other option of a radio group on the page that was not rendered", async () => {
		const { pdfDocument, scope, indexed } = await openWithIndex(radioForm("Two"))

		check((await renderPage(pdfDocument, scope, 1, indexed)).field(), true)

		expect(pdfDocument.annotationStorage.getRawValue("5R")).toEqual({ value: true })
		expect(pdfDocument.annotationStorage.getRawValue("6R")).toEqual({ value: false })
		expect((await renderPage(pdfDocument, scope, 2, indexed)).field().checked).toBe(false)
	})

	test("does not mark a form with a preselected radio button as edited when it is opened", async () => {
		const { pdfDocument, scope, edited, indexed } = await openWithIndex(radioForm("One"))

		expect((await renderPage(pdfDocument, scope, 1, indexed)).field().checked).toBe(true)
		expect((await renderPage(pdfDocument, scope, 2, indexed)).field().checked).toBe(false)
		expect(edited).not.toHaveBeenCalled()
		expect(pdfDocument.annotationStorage.size).toBe(0)
	})

	test("resets a field named by a reset button on every page", async () => {
		const { pdfDocument, scope, indexed } = await openWithIndex(
			textForm({
				listed: "10 0 R 11 0 R",
				pageOneExtra: " 11 0 R",
				extra: [RESET_BUTTON]
			})
		)
		const { div, field } = await renderPage(pdfDocument, scope, 1, indexed)

		type(field(), "Bob")
		div.querySelector("a")?.click()

		expect(field().value).toBe("")
		expect(pdfDocument.annotationStorage.getRawValue("5R")).toEqual({ value: "" })
		expect(pdfDocument.annotationStorage.getRawValue("6R")).toEqual({ value: "" })
	})
})

describe("the field index", () => {
	test("is not built from a document without fields", () => {
		expect(indexFieldObjects(null, createFormWidgetScope())).toBeUndefined()
	})

	test("is not built when the document uses an opaque name itself", () => {
		const fieldObjects: PdfFieldObjects = new Map([
			["name", [{ id: "1R", page: 0 }]],
			["pdfField-0", [{ id: "2R", page: 0 }]]
		])

		expect(indexFieldObjects(fieldObjects, createFormWidgetScope())).toBeUndefined()
	})

	test("does not touch the map pdf.js caches", () => {
		const fieldObjects: PdfFieldObjects = new Map([["name", [{ id: "1R", page: 0 }]]])

		indexFieldObjects(fieldObjects, createFormWidgetScope())

		expect([...fieldObjects.keys()]).toEqual(["name"])
	})

	test("does not cover a page with a widget the form does not list", async () => {
		const listed = await openWithIndex(textForm())
		const unlisted = await openWithIndex(textForm({ listed: "11 0 R", extra: ["<< /FT /Tx /T (other) >>"] }))

		for (const { expected, form } of [
			{ expected: true, form: listed },
			{ expected: false, form: unlisted }
		]) {
			const annotations = await (await form.pdfDocument.getPage(1)).getAnnotations()

			expect(coversPage(form.indexed ?? new Map(), annotations, form.scope)).toBe(expected)
		}
	})

	test("does not cover a widget pdf.js could not place on a page", () => {
		const scope = createFormWidgetScope()
		const indexed = indexFieldObjects(new Map([["name", [{ id: "1R", page: -1 }]]]), scope)

		expect(coversPage(indexed ?? new Map(), [{ id: "1R", fieldType: "Tx", fieldName: "name" }], scope)).toBe(false)
	})

	test("is only needed by a page with widgets that share a value, or a reset button", () => {
		expect(needsFieldObjects([{ id: "1R" }])).toBe(false)
		expect(needsFieldObjects([{ id: "1R", fieldType: "Ch", fieldName: "a" }])).toBe(false)
		expect(needsFieldObjects([{ id: "1R", fieldType: "Tx", fieldName: "a" }])).toBe(true)
		expect(needsFieldObjects([{ id: "1R", resetForm: { fields: [], refs: [], include: true } }])).toBe(true)
	})
})
