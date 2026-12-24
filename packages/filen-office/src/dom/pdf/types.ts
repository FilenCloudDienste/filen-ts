// The part of pdf.js (pdfjs-dist 6.5) the PDF viewer uses, typed structurally. The host passes its own pdf.js
// module in: the browser build with a real worker on web, the legacy build with an in-thread worker in a
// mobile WebView. This package never imports pdf.js, so neither build is bundled where the other is used,
// and a host's module is checked against these shapes where it is passed.

// pdf.js's PageViewport member for member, so a viewport passed back into pdf.js (the text layer) is accepted.
export interface PdfViewport {
	viewBox: number[]
	userUnit: number
	scale: number
	rotation: number
	offsetX: number
	offsetY: number
	transform: number[]
	width: number
	height: number
	// pdf.js types it Object, which this matches both ways.
	readonly rawDims: NonNullable<unknown>
	clone(params?: {
		scale?: number | undefined
		rotation?: number | undefined
		offsetX?: number | undefined
		offsetY?: number | undefined
		dontFlip?: boolean | undefined
	}): PdfViewport
	// [x, y]; pdf.js types the pair as any[].
	convertToViewportPoint(x: number, y: number): unknown[]
	convertToPdfPoint(x: number, y: number): unknown[]
}

export interface PdfRenderTask {
	readonly promise: Promise<unknown>
	cancel(): void
}

export interface PdfRenderParams {
	// An HTMLCanvasElement (typed loosely: this layer has no DOM types).
	readonly canvas?: unknown
	// A CanvasRenderingContext2D to draw with instead of the canvas's own (a print surface's).
	readonly canvasContext?: unknown
	readonly viewport: PdfViewport
	readonly transform?: readonly number[] | undefined
	// "print" renders the annotations flagged for printing instead of those for display ("display", the default).
	readonly intent?: string | undefined
	// pdf.js AnnotationMode: 0 none, 1 their appearances, 2 forms as HTML, 3 appearances with entered values.
	readonly annotationMode?: number | undefined
	// The optional content visibility to draw with (getOptionalContentConfig's, toggled); the document's default
	// without one. pdf.js's documents only.
	readonly optionalContentConfigPromise?: Promise<unknown> | undefined
}

export interface PdfTextContent {
	readonly items: readonly unknown[]
}

// `S` is what streamTextContent returns: a ReadableStream where the host has DOM types.
export interface PdfPage<S = unknown> {
	readonly userUnit: number
	// The page's own /Rotate (0, 90, 180 or 270).
	readonly rotate: number
	// `rotation` replaces the page's own /Rotate rather than adding to it.
	getViewport(params: { scale: number; rotation?: number }): PdfViewport
	render(params: PdfRenderParams): PdfRenderTask
	// The text content as a stream, for the text layer; with marked content, the spans a structure tree owns.
	streamTextContent(params?: { readonly includeMarkedContent?: boolean }): S
	// The page's structure tree (a tagged PDF's), null without one. pdf.js's documents only.
	getStructTree?(): Promise<unknown>
	getTextContent(params?: { readonly includeMarkedContent?: boolean }): Promise<PdfTextContent>
	getAnnotations(params: { intent: "display" | "print" | "any" }): Promise<unknown[]>
	cleanup(): unknown
}

export interface PdfDocument<S = unknown> {
	readonly numPages: number
	getPage(pageNumber: number): Promise<PdfPage<S>>
	getDestination(id: string): Promise<unknown[] | null>
	getPageIndex(ref: unknown): Promise<number>
	// The bookmarks tree (pdfOutline reads it); null without one.
	getOutline(): Promise<readonly unknown[] | null>
	// The Info dictionary as `info` (pdfDocumentInfo reads it).
	getMetadata(): Promise<{ readonly info: unknown }>
	// The author's permission flags (pdf.js PermissionFlag), null without restrictions.
	getPermissions?(): Promise<ReadonlySet<number> | null>
	// The signatures' metadata (field name, /ByteRange, ...) from the AcroForm alone, no page loaded; null when unsigned.
	getSignatures?(): Promise<unknown[] | null>
	// The AcroForm's fields by name, each a widget with its 0-based `page`; null without any. pdf.js's documents only.
	getFieldObjects?(): Promise<ReadonlyMap<string, readonly unknown[]> | null>
	// The optional content groups' visibility (a new config per call), for rendering and the layers list. pdf.js's
	// documents only.
	getOptionalContentConfig?(params?: { readonly intent?: string }): Promise<unknown>
	// Whether this document is a later revision of `other` (an edit's next state), handing out the same page object for
	// every page the edits between left alone and a new one for each page they touched.
	revises?(other: PdfDocument<S>): boolean
	// Another value once pages were added, removed or moved between revisions: a page object handed out again then has
	// links to other page numbers. Absent when the pages never move.
	readonly pageOrder?: number
}

export interface PdfLoadingTask<S = unknown> {
	readonly promise: Promise<PdfDocument<S>>
	// (updatePassword: (password: string) => void, reason: number) => void; pdf.js types it as Function.
	onPassword: unknown
	destroy(): Promise<void>
}

export interface PdfRangeTransport {
	requestDataRange(begin: number, end: number): void
	onDataRange(begin: number, chunk: Uint8Array | null): void
	abort(): void
}

// getDocument's parameters this package sets (pdfDocumentParams).
export interface PdfDocumentParams {
	readonly data?: Uint8Array
	readonly range?: PdfRangeTransport
	readonly rangeChunkSize?: number
	readonly disableStream?: boolean
	readonly disableAutoFetch?: boolean
	readonly cMapUrl?: string
	readonly cMapPacked?: boolean
	readonly standardFontDataUrl?: string
	readonly wasmUrl?: string
	readonly iccUrl?: string
	readonly BinaryDataFactory?: unknown
	readonly useWorkerFetch?: boolean
	readonly useSystemFonts?: boolean
	readonly maxImageSize?: number
	readonly canvasMaxAreaInBytes?: number
	readonly isOffscreenCanvasSupported?: boolean
	readonly enableXfa?: boolean
	readonly verbosity?: number
	// A pdf.js PDFWorker the host keeps: destroying the document leaves it running.
	readonly worker?: unknown
}

export interface PdfJs<S = unknown> {
	// Called with PdfDocumentParams only. Typed `unknown` as pdf.js's own parameter type names DOM classes this
	// layer cannot (its range transport); a method, so any pdf.js signature is accepted.
	getDocument(params: unknown): PdfLoadingTask<S>
	readonly GlobalWorkerOptions: { workerSrc: string }
	readonly PDFDataRangeTransport: new (length: number, initialData: Uint8Array | null) => PdfRangeTransport
}
