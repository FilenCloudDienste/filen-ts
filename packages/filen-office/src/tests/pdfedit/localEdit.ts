import * as mupdf from "mupdf"
import { PDF_DESKTOP_MEMORY } from "../../core/pdfedit"
import type { OpenDocument, PdfEngineContext } from "../../dom/pdfedit/context"
import { startEdit } from "../../dom/pdfedit/editRequests"
import type { PdfEngineArgs, PdfEngineOp, PdfEngineValue } from "../../dom/pdfedit/protocol"
import { TileRenderer, wasmHeapBytes } from "../../dom/pdfedit/render"
import { PDF_ENGINE_REQUESTS, type PdfRequestHandler } from "../../dom/pdfedit/requests"
import type { SyncRangeReader } from "../../dom/pdfedit/stream"
import { fileRevisions } from "../../dom/pdfedit/verifyRequest"

// An unencrypted document open for editing on the test's own thread, its requests run directly: for what the engine
// worker hides (its clock, the buffers it holds, a MuPDF call that fails). The file is a buffer in the heap, as one a
// save wrote and the history starts at.

export interface LocalEdit {
	// The open document; null once closed.
	readonly open: () => OpenDocument | null
	call<K extends PdfEngineOp>(op: K, args: PdfEngineArgs<K>): Promise<PdfEngineValue<K>>
}

export function localEdit(bytes: Uint8Array): LocalEdit {
	const file = new mupdf.Buffer(bytes)
	const document = mupdf.Document.openDocument(file, "application/pdf").asPDF()

	if (document === null) throw new Error("not a PDF")

	const edit = startEdit(
		document,
		{
			status: "open",
			document: {
				pageCount: document.countPages(),
				versions: document.countVersions(),
				repaired: false,
				format: "",
				encryption: "None",
				permissions: {
					print: true,
					printHq: true,
					copy: true,
					edit: true,
					annotate: true,
					form: true,
					assemble: true,
					accessibility: true
				}
			},
			access: "none"
		},
		undefined,
		fileRevisions(mupdf, file, undefined),
		PDF_DESKTOP_MEMORY,
		bytes.length
	)
	let current: OpenDocument | null = {
		document,
		reader: { close: () => undefined } as unknown as SyncRangeReader,
		renderer: new TileRenderer(mupdf, document),
		role: "edit",
		edit,
		heap: file,
		base: file,
		source: file
	}
	const context: PdfEngineContext = {
		mupdf,
		host: {
			readDeadlineMs: 1000,
			now: () => performance.now(),
			toBitmap: () => Promise.reject(new Error("nothing is drawn here"))
		},
		get current() {
			return current
		},
		setCurrent: next => {
			current = next
		},
		open: () => {
			if (current === null) throw new Error("closed")

			return current
		},
		openRead: () => {
			throw new Error("a PDF is open")
		},
		reading: null,
		setReading: () => undefined,
		heapBytes: () => wasmHeapBytes(mupdf)
	}

	return {
		open: () => current,
		call: async <K extends PdfEngineOp>(op: K, args: PdfEngineArgs<K>) => {
			const handler = PDF_ENGINE_REQUESTS[op] as PdfRequestHandler<K>

			return (await handler(context, args)).value
		}
	}
}
