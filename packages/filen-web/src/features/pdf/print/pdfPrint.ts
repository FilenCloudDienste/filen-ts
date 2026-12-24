import { pageRangesCount, pageRangesPages, type PageRange } from "@filen/office/core/pdfedit/pageRanges"
import { pdfBox, type PdfPage, type PdfViewport } from "@filen/office/dom/pdf"
import type { PdfDomDocument } from "@filen/office/react/pdf"
import { log } from "@/lib/log"
import { createPrintRoot, type PrintRoot } from "@/lib/print/printRoot"
import { pdfPrintCanvas, pdfPrintEncoding } from "@/features/pdf/print/pdfPrint.logic"

// Prints a PDF's pages from pdf.js: each page rendered with the print intent (the annotations flagged for printing)
// onto a canvas at the chosen resolution, encoded, and shown in the shared print root at the page's own size. Pending
// redaction marks (Redact annotations not yet applied) are filled black over the rendering, so what they cover never
// reaches the printer (after the swap the editor's engine draws them so itself). Pages
// are rendered one after another and each canvas is released once its picture is made, so one page's pixels are alive
// at a time. Firefox renders each page itself while it prints (mozPrintCallback), so nothing is made beforehand there
// unless the job asks for it (drawFirst).

// pdf.js AnnotationMode.
const ANNOTATIONS_NONE = 0
const ANNOTATIONS_APPEARANCES = 1
// The side of the sample a page's encoding is judged from (pdfPrintEncoding).
const SAMPLE_SIDE = 64
const JPEG_QUALITY = 0.9

export interface PdfPrintJob {
	readonly document: PdfDomDocument
	readonly ranges: readonly PageRange[]
	readonly dpi: number
	readonly maxPixels: number
	readonly annotations: boolean
	// Every page is drawn before the browser prints, Firefox included: it draws its pages only after printPdf resolved
	// (afterprint comes first), so the document must outlive the job otherwise.
	readonly drawFirst: boolean
	readonly signal: AbortSignal
	readonly onProgress?: (done: number, total: number) => void
}

// Firefox's print callback: the canvas is drawn into for the printer. done() is its only answer, and a page that never
// gives it keeps the ones after it from printing.
interface MozPrintContext {
	readonly context: CanvasRenderingContext2D
	done(): void
}

function lazyPrintSupported(): boolean {
	return typeof HTMLCanvasElement !== "undefined" && "mozPrintCallback" in HTMLCanvasElement.prototype
}

function toBlob(canvas: HTMLCanvasElement, type: string): Promise<Blob> {
	return new Promise((resolve, reject) => {
		canvas.toBlob(
			blob => {
				if (blob === null) reject(new Error("canvas could not be encoded"))
				else resolve(blob)
			},
			type,
			type === "image/jpeg" ? JPEG_QUALITY : undefined
		)
	})
}

// The rendered page's encoding, from a small downscaled copy of it.
function encodingOf(canvas: HTMLCanvasElement): "image/jpeg" | "image/png" {
	const sample = document.createElement("canvas")

	sample.width = SAMPLE_SIDE
	sample.height = SAMPLE_SIDE

	const context = sample.getContext("2d", { willReadFrequently: true })

	if (context === null) return "image/png"

	context.drawImage(canvas, 0, 0, SAMPLE_SIDE, SAMPLE_SIDE)

	return pdfPrintEncoding(context.getImageData(0, 0, SAMPLE_SIDE, SAMPLE_SIDE).data)
}

type PageLayout = ReturnType<typeof pageLayout>

// A page's size in points with its own /Rotate, and the canvas it prints on.
function pageLayout(page: PdfPage, job: PdfPrintJob) {
	const viewport = page.getViewport({ scale: 1 })
	const canvas = pdfPrintCanvas(viewport.width, viewport.height, job.dpi, job.maxPixels)

	return { width: viewport.width, height: viewport.height, canvas, viewport: page.getViewport({ scale: canvas.scale }) }
}

// The rectangle of each pending redaction mark of the page (pdf.js annotation data), in the page's user space.
export function redactionRects(annotations: readonly unknown[]): (readonly [number, number, number, number])[] {
	const rects: (readonly [number, number, number, number])[] = []

	for (const annotation of annotations) {
		if (typeof annotation !== "object" || annotation === null || Reflect.get(annotation, "subtype") !== "Redact") continue

		const rect: unknown = Reflect.get(annotation, "rect")

		if (Array.isArray(rect) && rect.length === 4 && rect.every(value => typeof value === "number" && Number.isFinite(value)))
			rects.push([rect[0] as number, rect[1] as number, rect[2] as number, rect[3] as number])
	}

	return rects
}

// The page's pending redaction marks, whatever their flags: pdf.js gives the print intent only the annotations flagged
// to print (/F with Print, not Hidden), and a mark another tool wrote without them still covers what must not print.
// pdf.js keeps no QuadPoints of a Redact mark, so its /Rect (around every quad) is what is filled.
export async function pendingRedactionRects(page: Pick<PdfPage, "getAnnotations">): Promise<(readonly [number, number, number, number])[]> {
	return redactionRects(await page.getAnnotations({ intent: "any" }))
}

type RedactionRects = Awaited<ReturnType<typeof pendingRedactionRects>>

function fillRedactions(rects: RedactionRects, viewport: PdfViewport, context: CanvasRenderingContext2D): void {
	if (rects.length === 0) return

	context.save()
	context.setTransform(1, 0, 0, 1, 0, 0)
	context.fillStyle = "#000"

	for (const [x0, y0, x1, y1] of rects) {
		const [ax, ay] = viewport.convertToViewportPoint(x0, y0)
		const [bx, by] = viewport.convertToViewportPoint(x1, y1)
		const box = pdfBox(Number(ax), Number(ay), Number(bx), Number(by))

		context.fillRect(Math.floor(box.left), Math.floor(box.top), Math.ceil(box.width) + 1, Math.ceil(box.height) + 1)
	}

	context.restore()
}

async function renderInto(
	page: PdfPage,
	layout: PageLayout,
	job: PdfPrintJob,
	target: HTMLCanvasElement | CanvasRenderingContext2D
): Promise<void> {
	const task = page.render({
		// pdf.js draws into a canvas it is given and ignores the context; left out, it takes the context's own canvas and
		// does the same. Only an explicit null makes it draw on the context.
		...(target instanceof HTMLCanvasElement ? { canvas: target } : { canvas: null, canvasContext: target }),
		viewport: layout.viewport,
		intent: "print",
		annotationMode: job.annotations ? ANNOTATIONS_APPEARANCES : ANNOTATIONS_NONE
	})
	const cancel = (): void => {
		task.cancel()
	}

	job.signal.addEventListener("abort", cancel, { once: true })
	await task.promise.finally(() => {
		job.signal.removeEventListener("abort", cancel)
	})
}

// The page with its redaction marks filled, on a canvas of its own (its pixels go with releaseCanvas).
async function drawPage(page: PdfPage, layout: PageLayout, job: PdfPrintJob, rects: RedactionRects): Promise<HTMLCanvasElement> {
	const canvas = document.createElement("canvas")

	canvas.width = layout.canvas.width
	canvas.height = layout.canvas.height

	await renderInto(page, layout, job, canvas)

	const context = canvas.getContext("2d")

	if (context === null) throw new Error("no canvas to print on")

	fillRedactions(rects, layout.viewport, context)

	return canvas
}

function releaseCanvas(canvas: HTMLCanvasElement): void {
	canvas.width = 0
	canvas.height = 0
}

// The page on Firefox's print surface. The surface records what is drawn, so in a print to a PDF file the text under a
// filled box stays readable: a page with redaction marks is drawn on its own canvas and reaches the surface as pixels.
// Firefox asks for a page again for each preview and once more for the printer: every time gets a new canvas.
async function drawForPrinter(page: PdfPage, layout: PageLayout, job: PdfPrintJob, surface: CanvasRenderingContext2D): Promise<void> {
	const rects = await pendingRedactionRects(page)

	if (rects.length === 0) {
		await renderInto(page, layout, job, surface)

		return
	}

	const canvas = await drawPage(page, layout, job, rects)

	surface.drawImage(canvas, 0, 0)
	releaseCanvas(canvas)
}

// Every page as an encoded picture in the root.
async function addRenderedPages(root: PrintRoot, job: PdfPrintJob, total: number): Promise<void> {
	let done = 0

	for (const number of pageRangesPages(job.ranges)) {
		job.signal.throwIfAborted()

		const page = await job.document.getPage(number)
		const layout = pageLayout(page, job)
		const canvas = await drawPage(page, layout, job, await pendingRedactionRects(page))
		const blob = await toBlob(canvas, encodingOf(canvas))
		const url = URL.createObjectURL(blob)
		const picture = document.createElement("img")

		// The canvas's pixels go now; the encoded picture is all the root keeps.
		releaseCanvas(canvas)
		page.cleanup()
		root.keepUrl(url)
		picture.alt = ""
		picture.src = url
		root.addPage({ width: layout.width, height: layout.height, unit: "pt" }).append(picture)
		job.onProgress?.(++done, total)
	}
}

// One canvas per page that Firefox draws when it prints: only the page sizes are read beforehand.
async function addLazyPages(root: PrintRoot, job: PdfPrintJob, total: number): Promise<void> {
	let done = 0

	for (const number of pageRangesPages(job.ranges)) {
		job.signal.throwIfAborted()

		const page = await job.document.getPage(number)
		const layout = pageLayout(page, job)
		const canvas = document.createElement("canvas")

		canvas.width = layout.canvas.width
		canvas.height = layout.canvas.height
		Reflect.set(canvas, "mozPrintCallback", (print: MozPrintContext) => {
			drawForPrinter(page, layout, job, print.context)
				.catch((error: unknown) => {
					log.warn("preview", "pdf print page failed", error)
				})
				.finally(() => {
					page.cleanup()
					print.done()
				})
		})
		root.addPage({ width: layout.width, height: layout.height, unit: "pt" }).append(canvas)
		job.onProgress?.(++done, total)
	}
}

// Prints the pages; resolves once the print dialog closed, rejects with the abort's reason when cancelled first.
export async function printPdf(job: PdfPrintJob): Promise<void> {
	const root = createPrintRoot()
	const total = pageRangesCount(job.ranges)

	try {
		if (lazyPrintSupported() && !job.drawFirst) await addLazyPages(root, job, total)
		else await addRenderedPages(root, job, total)

		await root.print({ signal: job.signal })
	} finally {
		root.dispose()
	}
}
