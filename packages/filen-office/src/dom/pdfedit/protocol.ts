import type * as Mupdf from "mupdf"
import type { PdfAnnotationInfo, PdfAttachmentInfo, PdfCommentThread, PdfLinkInfo } from "../../core/pdfedit/annotations"
import type { PdfMemoryProfile } from "../../core/pdfedit/budget"
import type { RedactionFinding, RedactionManifest, RedactionMark, RedactionQuery, RedactionVerdict } from "../../core/pdfedit/redactVerify"
import type { PdfSavePlan, PdfSaveRefusal } from "../../core/pdfedit/savePlan"
import type { PdfSecurityChoice, PdfSecurityRefusal } from "../../core/pdfedit/security"
import type { PdfCommandResult, PdfEditState, PdfPageWidgets } from "../../core/pdfedit/state"
import type { PdfDigestName, PdfSignatureReport } from "../../core/pdfsign/types"
import type { PdfSignatureFieldHint } from "../pdf/signatureFields"
import type { MupdfFormat } from "./formats"
import type { PdfExtractArgs, PdfExtractBegun } from "./pages/extractRequest"
import type { PdfPageImage, PdfPageImageArgs } from "./pageImageRequest"
import type { PdfSourceAttach } from "./pages/sources"
import type { SyncRangePort } from "./syncRange"
import type { PdfPageText } from "./text"
import type { OcrRenderedPage } from "./ocr/pipeline"
import type { PreparedTextEdit, TextEditSource, TextEditStyle } from "./textEdit/prepare"
import type { PdfPageMarks } from "../../core/pdfedit/pageMarks"
import type { TextEditChar, TextEditHit } from "./textEdit/target"
import type { PdfTextLayout } from "./annotations/textAppearance"
import type { PdfTextLayoutCommand } from "./commands/annotations"

// What a page and a PDF engine worker (MuPDF) say to each other. Requests carry an id and get exactly one answer;
// the worker also posts events (a render started, the engine was poisoned). Everything is plain data; bitmaps and
// ports are transferred and typed structurally (the module builds without the DOM library).

// The MuPDF module as the host imports it and passes in; this package only imports its types.
export type MupdfModule = typeof Mupdf

// "edit": the document a user changes. "verify": opened read-only to check a file (signatures, a saved output);
// it never saves and never changes the document. "read": a document other than PDF (formats.ts: an e-book, an image
// file) opened to read; only the read requests (readRequests.ts) serve it, every PDF request is refused.
export type PdfEngineRole = "edit" | "verify" | "read"

// The bytes the engine reads: a sync range buffer (syncRange.ts) and the port its server listens on.
export interface PdfByteChannel {
	readonly buffer: SharedArrayBuffer
	readonly port: SyncRangePort
	readonly length: number
}

// Where an opened document's bytes are: behind a sync range channel, or (the read role only) the whole file,
// transferred.
export type PdfOpenSource = { readonly channel: PdfByteChannel } | { readonly bytes: Uint8Array }

// A reflowable document's page size (points) and the font size its text is set at (points).
export interface MupdfLayout {
	readonly width: number
	readonly height: number
	readonly em: number
}

// An ImageBitmap, transferred; whoever holds it last closes it.
export interface PdfBitmapLike {
	readonly width: number
	readonly height: number
	close(): void
}

export type PdfEngineFailure =
	// The file is not a PDF MuPDF can open.
	| "notPdf"
	// The document is encrypted and no correct password was given.
	| "needsPassword"
	// A byte read failed, timed out or was aborted; the document stays open for the next request.
	| "readFailed"
	// A wasm trap, out of memory or an internal abort: the engine refuses everything from now on.
	| "poisoned"
	// Cancelled by the page before it ran.
	| "cancelled"
	// No document is open, or the engine is closing.
	| "closed"
	// The request was malformed or not allowed in this role.
	| "badRequest"
	// The document does not allow the change (a read-only or signature-locked field, the author's restrictions).
	| "notAllowed"
	// MuPDF refused it (a damaged object, an unsupported feature).
	| "failed"
	// The document would grow past what the editor edits in this browser's memory (core/pdfedit/budget.ts fitsEdit), or
	// (the read role) a page's image is over the pixel budget, or the heap grew past its budget.
	| "overBudget"
	// (The read role) not a document of its format the engine reads: damaged, empty or locked by DRM.
	| "notSupported"

export type PdfPermission = "print" | "printHq" | "copy" | "edit" | "annotate" | "form" | "assemble" | "accessibility"

export interface PdfDocumentSummary {
	readonly pageCount: number
	// Revisions in the file (incremental updates add one each).
	readonly versions: number
	// MuPDF rebuilt a broken cross-reference table (it read the whole file to do so).
	readonly repaired: boolean
	// "PDF 1.7" and the like.
	readonly format: string
	// "None", or the method ("Standard V5 R6 256-bit AES" and the like).
	readonly encryption: string
	readonly permissions: Readonly<Record<PdfPermission, boolean>>
}

export type PdfOpenResult =
	| { readonly status: "open"; readonly document: PdfDocumentSummary; readonly access: PdfAccess }
	| { readonly status: "password" }

// What the accepted password unlocked: an owner password lifts the document's restrictions.
export type PdfAccess = "none" | "user" | "owner"

export interface PdfPageInfo {
	// Points, after the page's own /Rotate (MuPDF's page space).
	readonly width: number
	readonly height: number
	readonly label: string
}

// A rectangle in device pixels of the page at the render's scale and rotation: [x0, y0, x1, y1].
export type PdfTile = readonly [number, number, number, number]

export type PdfRenderPriority = "visible" | "overlay" | "thumbnail" | "prefetch"

// A render for printing: the page with its annotations and form fields or without, pending redaction marks filled.
export interface PdfPrintRender {
	readonly annotations: boolean
}

export interface PdfRenderArgs {
	readonly page: number
	// The read role's layout generation the request belongs to (see layout).
	readonly generation?: number
	// Device pixels per point.
	readonly scale: number
	// View rotation added to the page's own, clockwise: 0, 90, 180 or 270.
	readonly rotation: 0 | 90 | 180 | 270
	readonly tile: PdfTile
	readonly priority: PdfRenderPriority
	readonly print?: PdfPrintRender
}

export interface PdfRenderValue {
	readonly bitmap: PdfBitmapLike
	// The tile drawn, clamped to the page.
	readonly tile: PdfTile
}

export interface PdfHeapReport {
	// The wasm memory's size: its high-water mark, as wasm memory never shrinks.
	readonly heapBytes: number
}

// Every request: its arguments and its answer's value. A new request is one entry here and one in the server's
// request table (requests.ts).
export interface PdfEngineOps {
	open: {
		readonly args: PdfOpenSource & {
			readonly role: PdfEngineRole
			readonly password?: string
			// The edit role's memory profile (what it lets the document grow to), and the read role's (its heap budget); the
			// desktop one when absent.
			readonly memory?: PdfMemoryProfile
			// --- The read role ---
			readonly format?: MupdfFormat
			// A reflowable document's first layout; MuPDF's default when absent.
			readonly layout?: MupdfLayout
			// The book's language (BCP 47) when the page knows it: picks the face for Han text MuPDF finds untagged.
			readonly language?: string
			// The most source pixels one image of a drawn page may have (the page's pixel budget for this file).
			readonly maxImagePixels?: number
		}
		readonly value: PdfOpenResult
	}
	authenticate: { readonly args: { readonly password: string }; readonly value: PdfOpenResult }
	pages: {
		readonly args: { readonly from: number; readonly count: number; readonly generation?: number }
		readonly value: readonly PdfPageInfo[]
	}
	render: { readonly args: PdfRenderArgs; readonly value: PdfRenderValue }
	// Drops a page's cached display list (the page left the view).
	evict: { readonly args: { readonly pages: readonly number[]; readonly generation?: number }; readonly value: null }
	heap: { readonly args: Record<string, never>; readonly value: PdfHeapReport }
	close: { readonly args: Record<string, never>; readonly value: PdfHeapReport }
	// The open document's signatures checked on its raw bytes. `fields` are what a second parser (pdf.js) found, null
	// when it could not tell. Served by a worker that registers verifySignaturesRequest (verifyRequest.ts).
	verifySignatures: {
		readonly args: { readonly fields: readonly PdfSignatureFieldHint[] | null }
		readonly value: PdfSignatureReport
	}
	// The signatures of the file as it now is, as this engine reads them: the hints for a file pdf.js never read (one
	// the editor wrote). Served with verifySignatures (signatureHintsRequest).
	signatureHints: { readonly args: Record<string, never>; readonly value: readonly PdfSignatureFieldHint[] }
	// --- The edit role ---
	// The document as the editor reports it.
	state: { readonly args: Record<string, never>; readonly value: PdfEditState }
	// The widgets of these 0-based pages.
	widgets: { readonly args: { readonly pages: readonly number[] }; readonly value: readonly PdfPageWidgets[] }
	// The document's outline as it now is, shaped as pdf.js's getOutline (pages/outline.ts readOutline).
	editOutline: { readonly args: Record<string, never>; readonly value: readonly PdfEditOutlineNode[] }
	// One command (commands/index.ts) as one journal operation. `pages`: the ones the page shows (at most
	// PDF_STEP_WIDGET_PAGES). A page operation, which moves every page after it, and any command that touches more pages
	// than that answer the widgets of the touched pages among them only.
	dispatch: {
		readonly args: {
			readonly command: string
			readonly args: unknown
			readonly op?: PdfCommandOp
			readonly pages?: readonly number[]
		}
		readonly value: PdfCommandResult
	}
	// The form's required fields still empty (the warning on save): how many, and the first in page order.
	requiredFields: { readonly args: Record<string, never>; readonly value: PdfRequiredFields }
	// `steps` back at once (1 when absent): through the journal where it can, else one rebuild. Every page redraws;
	// the answer carries the widgets of `pages` only (the ones the page shows, at most PDF_STEP_WIDGET_PAGES).
	undo: { readonly args: { readonly steps?: number; readonly pages?: readonly number[] }; readonly value: PdfCommandResult }
	redo: { readonly args: { readonly pages?: readonly number[] }; readonly value: PdfCommandResult }
	// A save: planned (core/pdfedit/savePlan.ts), then written into the heap and held there until saveEnd.
	saveBegin: {
		readonly args: {
			readonly inputBytes: number
			readonly memory: PdfMemoryProfile
			readonly invalidateConfirmed: boolean
		}
		readonly value: PdfSaveBegun
	}
	// Serves the held output's bytes on a sync range channel (to a verifying engine), until saveEnd.
	serveOutput: { readonly args: { readonly buffer: SharedArrayBuffer; readonly port: SyncRangePort }; readonly value: null }
	// Streams the held output to an upload over a save port (@filen/shared/savePort) and answers whether the upload
	// made the file.
	writeOutput: { readonly args: { readonly port: unknown }; readonly value: { readonly uploaded: boolean } }
	// Ends a save: the upload made the file a new version of the document's file ("saved"), a new file beside it
	// ("copied"), or nothing ("failed"). The held output is dropped, or adopted as the document: after "saved", and after
	// an incremental save, which the engine goes on on whatever became of it (its changes stay unsaved unless "saved").
	saveEnd: { readonly args: { readonly outcome: PdfSaveOutcome; readonly next: PdfAfterSave }; readonly value: PdfSaveEnded }
	// A second document held open for inserting its pages (pages/sources.ts), and its release.
	attachSource: {
		readonly args: { readonly channel: PdfByteChannel; readonly password?: string }
		readonly value: PdfSourceAttach
	}
	detachSource: { readonly args: { readonly source: number }; readonly value: null }
	// A new file of pages of the document (extract, split), held like a save's output (pages/extractRequest.ts).
	extractBegin: { readonly args: PdfExtractArgs; readonly value: PdfExtractBegun }
	// A page as it now stands drawn as a PNG or JPEG file (pageImageRequest.ts).
	pageImage: { readonly args: PdfPageImageArgs; readonly value: PdfPageImage }
	// --- Any role ---
	// A page's text lines and links (the text layer, find, links after the swap).
	text: { readonly args: { readonly page: number; readonly generation?: number }; readonly value: PdfPageText }
	// Where a named destination or a page object leads: a 0-based page and a point in its bottom-left user space; null
	// when nowhere.
	destination: {
		readonly args: ({ readonly name: string } | { readonly pageObject: number }) & { readonly generation?: number }
		readonly value: PdfDestinationPoint | null
	}
	// --- The read role (readRequests.ts). Its pages, render, text, destination (a link's URI as `name`) and evict carry
	// the layout generation they were asked under; one that is no longer current is answered "cancelled" before any
	// work. ---
	// Lays a reflowable document out again as generation `generation`, which must be above the current one (a lower one
	// is stale: cancelled). Layouts still queued behind are dropped (cancelled) for the newest, as a running one cannot
	// be stopped.
	layout: {
		readonly args: MupdfLayout & { readonly generation: number }
		readonly value: { readonly pageCount: number; readonly generation: number }
	}
	// The table of contents, shaped as pdf.js's outline, its destinations resolved to page indexes.
	outline: { readonly args: { readonly generation: number }; readonly value: readonly PdfReadOutlineNode[] }
	metadata: { readonly args: Record<string, never>; readonly value: PdfReadMetadata }
	// The first page from `around` outward (around, around + 1, around - 1, ...) within `radius` whose text holds
	// `text`; null when none.
	locate: {
		readonly args: { readonly text: string; readonly around: number; readonly radius: number; readonly generation: number }
		readonly value: number | null
	}
	// A page drawn whole at the scale that fits `maxPixels` (an image file's page never above its image's own pixels),
	// its tiles assembled here into one ImageBitmap ("bitmap") or one RGBA buffer ("rgba"), transferred. Refused
	// ("overBudget") like render for a page whose largest image is over the open's pixel budget.
	renderPage: {
		readonly args: {
			readonly page: number
			readonly generation: number
			readonly maxPixels: number
			readonly output: "bitmap" | "rgba"
		}
		readonly value: PdfRenderPageValue
	}
	// The source pixels of the page's largest image, from its header (an image file's page: also from the page's bounds
	// at the image's resolution, the larger winning); null when the page has no image. Nothing is decoded.
	imageExtent: {
		readonly args: { readonly page: number; readonly generation: number }
		readonly value: { readonly width: number; readonly height: number } | null
	}
	// --- Annotations (any role; annotationRequests.ts) ---
	// The annotations drawn on these 0-based pages (MuPDF page space: points, top-left origin, y down).
	annotations: { readonly args: { readonly pages: readonly number[] }; readonly value: readonly PdfPageAnnotations[] }
	// The link annotations of these 0-based pages, for the link tool (MuPDF page space).
	links: { readonly args: { readonly pages: readonly number[] }; readonly value: readonly PdfPageLinks[] }
	// The comment threads of these pages (every page when omitted).
	comments: { readonly args: { readonly pages?: readonly number[] }; readonly value: readonly PdfCommentThread[] }
	// The document's attachments: its embedded files and its file attachment annotations.
	attachments: { readonly args: Record<string, never>; readonly value: readonly PdfAttachmentInfo[] }
	// One attachment's bytes (transferred), null when it is gone or empty.
	attachment: { readonly args: { readonly source: PdfAttachmentInfo["source"] }; readonly value: Uint8Array | null }
	// The document's comments as an XFDF file (core/pdfedit/xfdf.ts) naming `href` (the PDF's file name) when given.
	exportXfdf: { readonly args: { readonly href: string | null }; readonly value: string }
	// --- The verify role, on a written file (opened, and unlocked with the document's password) ---
	checkSaved: { readonly args: PdfSaveExpectation; readonly value: PdfSaveCheck }
	// The written file checked against what the steps redacted (redact/verify.ts). Served by a worker that registers
	// verifyRedactionRequest (protectRequests.ts); run after checkSaved, as it changes the document in memory.
	verifyRedaction: { readonly args: { readonly manifest: RedactionManifest }; readonly value: RedactionVerdict }
	// --- Protect: redaction and security (edit role) ---
	// The pending redaction marks of these 0-based pages (every page when absent), in page order. With `text`, each text
	// mark carries the characters under it (one structured-text pass per page with a text mark: only for a list to read).
	redactMarks: {
		readonly args: { readonly pages?: readonly number[]; readonly text?: boolean }
		readonly value: readonly RedactionMark[]
	}
	// Find & redact's search of every page's text.
	redactFind: { readonly args: { readonly query: RedactionQuery }; readonly value: readonly RedactionFinding[] }
	// A page's text lines with their characters' edges, in MuPDF page space (the text mark tool's selection).
	textGeometry: { readonly args: { readonly page: number }; readonly value: readonly PdfTextGeometryLine[] }
	// The protection the next save writes (null: the file's own, unchanged). Refused when the session may not.
	securitySet: {
		readonly args: { readonly choice: PdfSecurityChoice | null }
		readonly value: { readonly ok: true; readonly state: PdfEditState } | { readonly ok: false; readonly reason: PdfSecurityRefusal }
	}
	// Unlocks owner rights with a typed owner password; false when it is not the owner password.
	securityUnlock: {
		readonly args: { readonly password: string }
		readonly value: { readonly ok: true; readonly state: PdfEditState } | { readonly ok: false }
	}
	// --- Tools (toolRequests.ts, signRequests.ts) ---
	// The text a click on a page can edit, at `point` in the page's display space (points, y down).
	textHit: {
		readonly args: { readonly page: number; readonly point: readonly [number, number]; readonly unit?: "block" | "line" }
		readonly value: TextEditHit
	}
	// The page under an opened text editor as Done would leave it before the new text: `chars` removed as
	// textEdit.replace removes them, `rect` (display space, points) drawn with a small margin at `scale` device px per
	// point (lowered for a large rect). Nothing changes: the removal is abandoned. "unsafe": Done would be refused;
	// "busy": a gesture's operation or a save is open, nothing was drawn.
	textPreview: {
		readonly args: {
			readonly page: number
			readonly chars: readonly TextEditChar[]
			readonly rect: readonly [number, number, number, number]
			readonly scale: number
		}
		readonly value: PdfTextPreview
	}
	// New text laid out into a one-page overlay PDF, with its size (null for empty text), before the command that grafts
	// it. Served by a worker that registers textPrepareRequest with its font files.
	textPrepare: {
		readonly args: { readonly source: TextEditSource; readonly text: string; readonly style: TextEditStyle }
		readonly value: PreparedTextEdit | null
	}
	// The text of the text boxes a command would make or change (`args` as it takes them, without a layout) laid out with
	// every other laid-out text box in a bundled face they use, for the command's `layout`; null when none needs one (a
	// standard face shows their text). `missing`: their text has characters no font here can draw (they show as empty
	// boxes). Served by a worker that registers annotationTextPrepareRequest with its font files.
	annotationTextPrepare: {
		readonly args: { readonly command: PdfTextLayoutCommand; readonly args: unknown }
		readonly value: (PdfTextLayout & { readonly missing: boolean }) | null
	}
	// Page marks laid out into an overlay PDF with a page per page of `pages` (distinct, 0-based), each the size of its
	// page as it shows, before the command that grafts it (pageMarks.add). `missing` as in annotationTextPrepare. Served
	// by a worker that registers marksPrepareRequest with its font files.
	marksPrepare: {
		readonly args: { readonly pages: readonly number[]; readonly spec: PdfPageMarks }
		readonly value: { readonly bytes: Uint8Array; readonly missing: boolean }
	}
	// The pages text recognition would read (isOcrCandidate): scanned, with (near) no text. Pages `from` (0 by default,
	// at most the page count) on, `count` of them (every page by default), so a large document is scanned in runs that
	// let renders and cancels in between; `pageCount` is the document's.
	ocrScan: {
		readonly args: { readonly from?: number; readonly count?: number }
		readonly value: { readonly scanned: readonly number[]; readonly pageCount: number }
	}
	// A page rendered for the recogniser (its pixels transferred).
	ocrRender: { readonly args: { readonly page: number }; readonly value: OcrRenderedPage }
	// Empties MuPDF's resource store (after a batch of renders).
	ocrFlush: { readonly args: Record<string, never>; readonly value: null }
	// The signing save: the placed signature (sign.addField) signed as the last step of a save, held like saveBegin's
	// output (serveOutput, writeOutput, saveEnd follow). The CMS is asked for on `signer`.
	signBegin: { readonly args: PdfSignBeginArgs; readonly value: PdfSignBegun }
	// A placed signature that was not signed or not kept: its step goes, with the redo of it. Answered like an undo.
	signDiscard: { readonly args: { readonly pages?: readonly number[] }; readonly value: PdfCommandResult }
}

// `tile`: device pixels of the page at `scale` (its display space × scale), what the bitmap shows.
export type PdfTextPreview =
	| { readonly status: "clean"; readonly bitmap: PdfBitmapLike; readonly tile: PdfTile; readonly scale: number }
	| { readonly status: "unsafe" }
	| { readonly status: "busy" }

// A line of text: its box and its characters' edges from the left (n characters, n + 1 ascending x positions), MuPDF
// page space. `rtl`: it reads from the right.
export interface PdfTextGeometryLine {
	readonly rect: readonly [number, number, number, number]
	readonly edges: readonly number[]
	readonly rtl?: true
}

export interface PdfRequiredFields {
	readonly count: number
	// The first one's widget.
	readonly first: { readonly page: number; readonly widget: number } | null
}

export interface PdfPageAnnotations {
	readonly page: number
	readonly annotations: readonly PdfAnnotationInfo[]
}

export interface PdfPageLinks {
	readonly page: number
	readonly links: readonly PdfLinkInfo[]
}

// A port the signing save asks for the CMS on: it posts { digest } and is answered { cms } or { error }.
export interface PdfSignPort {
	postMessage(message: PdfSignRequest): void
	addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void
	start?(): void
	close(): void
}

export interface PdfSignRequest {
	readonly digest: Uint8Array
}

export type PdfSignAnswer = { readonly cms: Uint8Array } | { readonly error: string }

export interface PdfSignBeginArgs {
	readonly inputBytes: number
	readonly memory: PdfMemoryProfile
	// The signer's digest (the signed ranges are hashed with it).
	readonly digest: PdfDigestName
	readonly signer: PdfSignPort
}

export type PdfSignBegun =
	| {
			readonly status: "written"
			readonly size: number
			readonly versions: number
			// The signature's field (fully qualified) and its byte range in the written file.
			readonly field: string
			readonly byteRange: readonly [number, number, number, number]
	  }
	// The rewrite the unsaved changes need first and the signing save do not fit the memory budget together.
	| { readonly status: "refused"; readonly reason: "overBudget" }

// A step of a drag or another gesture: the steps sharing an id are one journal operation, ended by the step with
// `final` (or by any other change, undo, redo or save).
export interface PdfCommandOp {
	readonly id: string
	readonly final: boolean
}

// A save, written into the engine's heap before anything leaves it.
export type PdfSaveBegun =
	| {
			readonly status: "written"
			readonly plan: PdfSavePlan
			readonly size: number
			// The revisions the written file has, and its encryption method ("None", MuPDF's name otherwise): what
			// checkSaved expects.
			readonly versions: number
			readonly encryption: string
			// What the steps redacted, for verifyRedaction; null when nothing was.
			readonly redaction: RedactionManifest | null
			// A step since the last save removed content: a save in place leaves it in the file's earlier versions.
			readonly removesContent: boolean
			// The protection written: kept, removed, or new (its passwords open the written file).
			readonly protection: PdfSaveProtection
	  }
	| { readonly status: "refused"; readonly plan: PdfSavePlan; readonly reason: PdfSaveRefusal }

// A written file's protection. "new": AES-256 with these passwords and /P (the owner password opens it with owner
// rights). Held in memory only.
export type PdfSaveProtection =
	| { readonly kind: "keep" }
	| { readonly kind: "none" }
	| { readonly kind: "new"; readonly userPassword: string; readonly ownerPassword: string; readonly permissions: number }

// What a written file must be: verification after a save opens it in another engine and checks it.
export interface PdfSaveExpectation {
	readonly pageCount: number
	readonly versions: number
	// The encryption method, as PdfDocumentSummary gives it ("None" when not encrypted).
	readonly encryption: string
	// New protection is checked round trip: /P, the owner password, the password to open, no empty password.
	readonly protection?: PdfSaveProtection
}

export type PdfSaveCheck = { readonly ok: true } | { readonly ok: false; readonly reason: string }

// How the session goes on after a save: with its undo history ("continue": a step back past the save opens the file the
// history starts at again, which must stay readable), or starting again on the written file held in the heap ("adopt":
// where the old file may go). An incremental save always goes on on the written file, opened in place.
export type PdfAfterSave = "continue" | "adopt"

export type PdfSaveOutcome = "saved" | "copied" | "failed"

// An outline item of the edited document: its destination a named destination's name, or an explicit one whose page is
// a { num, gen } reference (as pdf.js gives it, so a page moved since still resolves by its object).
export interface PdfEditOutlineNode {
	readonly title: string
	readonly dest: string | readonly unknown[] | null
	readonly items: readonly PdfEditOutlineNode[]
}

// A read document's outline entry: pdf.js's shape, `dest` a 0-based page index with an XYZ point in the page's
// bottom-left user space (null: keep the axis), or null for a heading leading nowhere.
export interface PdfReadOutlineNode {
	readonly title: string
	readonly dest: readonly [number, { readonly name: "XYZ" }, number | null, number | null] | null
	readonly items: readonly PdfReadOutlineNode[]
}

// A read document's page drawn whole (renderPage).
export type PdfRenderPageValue =
	| { readonly output: "bitmap"; readonly bitmap: PdfBitmapLike }
	| { readonly output: "rgba"; readonly rgba: Uint8ClampedArray<ArrayBuffer>; readonly width: number; readonly height: number }

// What a read document says about itself: MuPDF's format name ("EPUB", "MOBI", "FictionBook2") and its title, author
// and subject when it has them.
export interface PdfReadMetadata {
	readonly format: string
	readonly title: string | null
	readonly author: string | null
	readonly subject: string | null
}

export interface PdfDestinationPoint {
	readonly page: number
	readonly left: number | null
	readonly top: number | null
}

export interface PdfSaveEnded {
	readonly state: PdfEditState
	// The heap's high-water mark: a caller replaces an engine past its respawn threshold.
	readonly heapBytes: number
	// Whether the undo history survived.
	readonly history: "kept" | "reset"
}

export type PdfEngineOp = keyof PdfEngineOps
export type PdfEngineArgs<K extends PdfEngineOp> = PdfEngineOps[K]["args"]
export type PdfEngineValue<K extends PdfEngineOp> = PdfEngineOps[K]["value"]

export type ToPdfEngine =
	| { readonly t: "call"; readonly id: number; readonly op: PdfEngineOp; readonly args: unknown }
	// Cancels requests still queued (a render scrolled out of view); one already running finishes.
	| { readonly t: "cancel"; readonly ids: readonly number[] }

export type FromPdfEngine =
	| { readonly t: "ok"; readonly id: number; readonly value: unknown }
	| { readonly t: "error"; readonly id: number; readonly failure: PdfEngineFailure; readonly message: string }
	// A render began: the page's watchdog times it from here.
	| { readonly t: "started"; readonly id: number }
	| { readonly t: "poisoned"; readonly message: string }

export function isFromPdfEngine(data: unknown): data is FromPdfEngine {
	if (typeof data !== "object" || data === null) return false

	const t: unknown = Reflect.get(data, "t")

	return t === "ok" || t === "error" || t === "started" || t === "poisoned"
}

export function isToPdfEngine(data: unknown): data is ToPdfEngine {
	if (typeof data !== "object" || data === null) return false

	const t: unknown = Reflect.get(data, "t")

	if (t === "cancel") return Array.isArray(Reflect.get(data, "ids"))

	return t === "call" && typeof Reflect.get(data, "id") === "number" && typeof Reflect.get(data, "op") === "string"
}

// The compiled MuPDF module handed to a starting engine worker (posted before anything else).
export const PDF_ENGINE_WASM = "filen.pdfEngine.wasm"

// The most pages a change of the whole document (an undo, a page operation) answers widgets for: those the page shows, not every page it ever read.
export const PDF_STEP_WIDGET_PAGES = 32
