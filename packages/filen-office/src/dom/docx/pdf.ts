import { writeDocxPdf, type DocxPdfReport } from "../../core/docx/pdf/write"
import type { DocxPdfDocument } from "../../core/docx/pdf/types"
import { pageRangeIndices } from "../../core/pdfedit/pageRanges"
import { bytesSource, type ByteSource } from "../../core/opc/index"
import type { PdfFontAssets } from "../../core/pdfwrite/fonts/index"
import { ARCHIVAL_PDFA, PdfWriteError, pdfProtectionRefusal, type PdfProtection } from "../../core/pdfwrite/index"
import { markupInfo, parseDocxMarkupMode } from "./annotations"
import { DocxEngine, type DocxEngineServices } from "./engine"
import type { DocxWorkerScope } from "./host"
import { docxPdfSnapshot } from "./pdfSnapshot"
import type { DocxErrorReason, DocxEvent, DocxOpenOptions } from "./protocol"
import {
	DocxPdfExportError,
	isDocxPdfRequest,
	reportOf,
	type DocxPdfBlob,
	type DocxPdfErrorReason,
	type DocxPdfExportOptions,
	type DocxPdfFromWorker,
	type DocxPdfInput
} from "./pdfClient"

// PDF export where the work is done (a worker on the web): a document given as its bytes is opened and laid
// out here (the Final view, or the review mode asked for), a snapshot from an editor is painted as it came; then the
// pages are painted into a PDF (core/docx/pdf) and handed back as a Blob. Progress goes out per page; a cancel
// stops at the next page or slice.

export interface DocxPdfRun {
	readonly options: DocxPdfExportOptions
	readonly signal: { readonly aborted: boolean; readonly reason?: unknown }
	readonly onProgress?: (phase: "layout" | "pages", done: number, total: number) => void
}

export interface DocxPdfExported {
	readonly blob: DocxPdfBlob
	readonly report: DocxPdfReport
}

function aborted(): Error {
	return Object.assign(new Error("The PDF export was aborted"), { name: "AbortError" })
}

// Opens the document in an engine of its own (retained) and lays it out: in the Final view, else as the review mode
// asked for shows it, with its comments where the mode shows them.
async function laidOut(
	source: ByteSource,
	services: DocxEngineServices,
	run: DocxPdfRun
): Promise<{ engine: DocxEngine; document: DocxPdfDocument }> {
	let failure: { reason: DocxErrorReason; message: string } | undefined
	let pages = 0
	// Untrusted (a message): an unknown mode is none.
	const markup = parseDocxMarkupMode(run.options.markup)
	const shown = markup === undefined ? undefined : markupInfo(markup)
	const options: DocxOpenOptions = {
		view: shown?.view ?? "final",
		...(shown === undefined || run.options.markupFilter === undefined ? {} : { markupFilter: run.options.markupFilter }),
		retain: true,
		...(run.options.format === undefined ? {} : { format: run.options.format }),
		...(run.options.chartText === undefined ? {} : { chartText: run.options.chartText })
	}
	const engine = new DocxEngine(
		source,
		services,
		(event: DocxEvent) => {
			if (event.type === "error") failure = { reason: event.reason, message: event.message }
			else if (event.type === "pages") {
				pages = Math.max(pages, event.pageCount)
				run.onProgress?.("layout", event.pages.length > 0 ? pages : 0, event.final ? event.pageCount : 0)
			}
		},
		options
	)

	try {
		await engine.run()

		if (run.signal.aborted) throw aborted()
		if (failure !== undefined)
			throw new DocxPdfExportError(failure.reason === "needsPassword" ? "needsPassword" : "openFailed", failure.message)

		const live = engine.pdfSource(shown)

		if (live === undefined) throw new DocxPdfExportError("openFailed", "The document could not be laid out")

		const document = await docxPdfSnapshot(live, {
			signal: run.signal,
			slicing: { pause: services.yield, sliceMs: services.sliceMs ?? 16, now: services.now ?? Date.now },
			title: run.options.title
		})

		return { engine, document }
	} catch (error) {
		engine.close()

		throw error
	}
}

// Paints a snapshot into a PDF Blob.
export async function paintDocxPdf(
	document: DocxPdfDocument,
	assets: PdfFontAssets,
	run: DocxPdfRun,
	services?: Pick<DocxEngineServices, "yield" | "sliceMs" | "now">
): Promise<DocxPdfExported> {
	const pages = run.options.pages === undefined ? undefined : pageRangeIndices(run.options.pages, document.pages.length)

	if (pages?.length === 0) throw new DocxPdfExportError("noPages", "The document has none of the pages asked for")

	const total = pages?.length ?? document.pages.length
	const password = securityOf(run.options)
	const result = await writeDocxPdf(document, {
		assets,
		signal: run.signal,
		...(password === undefined ? {} : { password }),
		...(run.options.pdfa === true ? { pdfa: ARCHIVAL_PDFA } : {}),
		...(run.options.deterministic === true ? { deterministic: true } : {}),
		...(run.options.lang === undefined ? {} : { lang: run.options.lang }),
		...(pages === undefined ? {} : { pages }),
		...(services === undefined
			? {}
			: { slicing: { pause: services.yield, sliceMs: services.sliceMs ?? 16, now: services.now ?? Date.now } }),
		onProgress: done => run.onProgress?.("pages", done, total)
	})

	const BlobClass: unknown = Reflect.get(globalThis, "Blob")

	if (typeof BlobClass !== "function") throw new DocxPdfExportError("failed", "Blob is not available")

	const blob = new (BlobClass as new (parts: readonly unknown[], options: { readonly type: string }) => DocxPdfBlob)(result.parts, {
		type: "application/pdf"
	})

	const untranslated = run.options.untranslated ?? 0

	if (untranslated <= 0) return { blob, report: result.report }

	const refused = new Map(result.report.refused)

	refused.set("untranslated", (refused.get("untranslated") ?? 0) + untranslated)

	return { blob, report: { missing: result.report.missing, refused } }
}

// A document given as its bytes, laid out here and painted.
export async function exportDocxPdf(
	source: ByteSource | Uint8Array,
	services: DocxEngineServices,
	assets: PdfFontAssets,
	run: DocxPdfRun
): Promise<DocxPdfExported> {
	// Passwords the PDF cannot take are refused before the document is laid out.
	const password = securityOf(run.options)
	const refusal = password === undefined ? undefined : pdfProtectionRefusal(password)

	if (refusal !== undefined) throw refusalError(refusal)

	const { engine, document } = await laidOut(source instanceof Uint8Array ? bytesSource(source) : source, services, run)

	try {
		return await paintDocxPdf(document, assets, run, services)
	} finally {
		engine.close()
	}
}

// The export's protection: chosen for it, else the source's own password.
function securityOf(options: DocxPdfExportOptions): string | PdfProtection | undefined {
	return options.protection ?? options.password
}

function refusalError(refusal: "password" | "protection"): DocxPdfExportError {
	return refusal === "password"
		? new DocxPdfExportError("passwordUnsupported", "The PDF cannot be encrypted with this password")
		: new DocxPdfExportError("protectionInvalid", PROTECTION_MESSAGE)
}

const PROTECTION_MESSAGE = "The permissions password must be set and differ from the open password"

function errorReason(error: unknown): { reason: DocxPdfErrorReason; message: string } {
	if (error instanceof DocxPdfExportError) return { reason: error.reason, message: error.message }
	if (error instanceof Error && error.name === "AbortError") return { reason: "aborted", message: error.message }
	if (error instanceof PdfWriteError && error.reason === "password") return { reason: "passwordUnsupported", message: error.message }
	if (error instanceof PdfWriteError && error.reason === "protection") return { reason: "protectionInvalid", message: PROTECTION_MESSAGE }

	return { reason: "failed", message: error instanceof Error ? error.message : String(error) }
}

// Serves PDF exports for the page: each request runs to its Blob, its progress posted as it goes; a cancel
// stops it at the next page or slice. `services` opens documents given as bytes; `assets` serves the fonts.
export function serveDocxPdfWorker(
	scope: DocxWorkerScope,
	services: (input: DocxPdfInput) => DocxEngineServices,
	assets: PdfFontAssets
): void {
	const running = new Map<number, { aborted: boolean; reason?: unknown }>()
	const post = (message: DocxPdfFromWorker): void => scope.post(message, [])
	// A snapshot's pictures, asked of the page as the painter reaches them (its reader stays there).
	const reads = new Map<number, (bytes: Uint8Array | null) => void>()
	let nextRead = 0
	const withReader = (document: DocxPdfDocument, id: number): DocxPdfDocument =>
		document.mediaPages === undefined || document.readMedia !== undefined
			? document
			: {
					...document,
					readMedia: part =>
						new Promise(resolve => {
							const request = nextRead++

							reads.set(request, resolve)
							post({ type: "media", id, request, part })
						})
				}

	scope.listen(data => {
		if (!isDocxPdfRequest(data)) return

		if (data.type === "media") {
			const resolve = reads.get(data.request)

			reads.delete(data.request)
			resolve?.(data.bytes)

			return
		}

		if (data.type === "cancel") {
			const signal = running.get(data.id)

			if (signal !== undefined) signal.aborted = true

			return
		}

		const signal = { aborted: false }
		const id = data.id
		const run: DocxPdfRun = {
			options: data.options,
			signal,
			onProgress: (phase, done, total) => post({ type: "progress", id, phase, done, total })
		}

		running.set(id, signal)
		void (async () => {
			try {
				const input = data.input
				const exported =
					input.kind === "bytes"
						? await exportDocxPdf(input.bytes, services(input), assets, run)
						: await paintDocxPdf(withReader(input.document, id), assets, run, services(input))

				post({ type: "done", id, blob: exported.blob, report: reportOf(exported.report) })
			} catch (error) {
				post({ type: "error", id, ...errorReason(error) })
			} finally {
				running.delete(id)
			}
		})()
	})
}
