import type { ByteSink } from "../../../core/opc/index"
import type { Refused, SlideRef } from "../../../core/presentation/model"
import type { CallSignal } from "../engine"
import type { SessionFaces } from "../engine/view"
import type { ConversionReport, PortLike, PresentationSessionApi } from "../protocol"
import type { PdfProtection, PdfSecurityKey } from "../../../core/pdfwrite/crypto"
import type { HandoutMasterExport, JobDeckInfo, NotesPageExport, SlideExport } from "../../../core/presentation/pages"
import type { DocxPdfExportReport } from "../../docx/pdfClient"
import { convertJob } from "./convert"
import { pdfJob } from "./pdf"
import { rasterJob } from "./raster"
import { handoutsJob } from "./handouts"
import { videoJob } from "./video"
import type { SlideShowTiming } from "../../../core/presentation/showVideo"

// The jobs a presentation jobs worker runs (one per export, terminated afterwards), each in its own file with one
// owner. A job reads the open session, unsaved edits included, through a port to the presentation worker
// (jobsPort), slide by slide, and streams its output; it never receives the deck's password.

export type JobKind = "pdf" | "raster" | "convert" | "video" | "handouts"

export interface PdfJobRequest {
	readonly layout: "slides" | "notes" | "handouts"
	// Handouts: slides per page.
	readonly perPage?: 1 | 2 | 3 | 4 | 6 | 9
	// Every slide when absent.
	readonly slides?: readonly SlideRef[]
	readonly includeHidden: boolean
	// Encrypt with the source's password (asked of the session, never sent here).
	readonly protect: boolean
	// Encrypt with these passwords and permissions instead (the session makes the key).
	readonly protection?: PdfProtection
	// An archival PDF/A file (ARCHIVAL_PDFA); not with `protect` or `protection`, as a PDF/A file cannot be encrypted.
	readonly pdfa?: boolean
	readonly title?: string
	readonly lang?: string
	readonly deterministic?: boolean
}

export interface RasterJobRequest {
	readonly format: "png" | "jpeg"
	readonly widthPx: number
	// JPEG, 0..1.
	readonly quality?: number
	readonly slides?: readonly SlideRef[]
	// Several images as one stored zip.
	readonly zip: boolean
}

export interface ConvertJobRequest {
	readonly target: "pptx" | "odp"
}

// The slides played as a video (MP4) or an animated GIF, each entering with its transition and staying for its own
// advance time, else `defaultSlideMs`; hidden slides left out.
export interface VideoJobRequest {
	readonly format: "mp4" | "gif"
	// The frame height (px); the width follows the deck's proportions.
	readonly heightPx: number
	readonly defaultSlideMs: number
}

// Handouts as a word processor document (RTF): a row per slide, its picture with its speaker notes beside it.
export interface HandoutsJobRequest {
	readonly includeHidden: boolean
}

export interface JobRequests {
	readonly pdf: PdfJobRequest
	readonly raster: RasterJobRequest
	readonly convert: ConvertJobRequest
	readonly video: VideoJobRequest
	readonly handouts: HandoutsJobRequest
}

export interface JobSessionExports {
	deckInfo?(): Promise<JobDeckInfo>
	exportSlides?(refs: readonly SlideRef[]): Promise<readonly SlideExport[]>
	notesPage?(slide: SlideRef): Promise<NotesPageExport>
	handoutMaster?(pageNumber: number): Promise<HandoutMasterExport | null>
	image?(part: string): ReturnType<PresentationSessionApi["image"]>
	// The faces text was laid out in so far, from an index on (all without one), and the index to ask from next.
	faces?(from?: number): Promise<SessionFaces>
	// The key of `protection`, else of the deck's own password (undefined without one).
	pdfSecurity?(protection?: PdfProtection): Promise<PdfSecurityKey | undefined>
	// What a slide plays in an exported show.
	slideTiming?(slide: SlideRef): Promise<SlideShowTiming>
	// The job has read all it needs: the deck may close without ending it. Nothing is read after it.
	release?(): void
}

// The session as a job reads it.
export type JobSession = Pick<PresentationSessionApi, "render" | "media" | "freshParts"> & JobSessionExports

export interface JobContext {
	readonly session: JobSession
	readonly output: ByteSink
	readonly signal: CallSignal
	progress(done: number, total: number): void
}

export type JobOutcome =
	| {
			readonly kind: "done"
			readonly bytes: number
			readonly contentType: string
			readonly report?: ConversionReport
			// A PDF's content drawn approximately or left out, as the Word document's PDF export reports it.
			readonly pdf?: DocxPdfExportReport
	  }
	| Refused

export interface JobDefinition<K extends JobKind> {
	run(request: JobRequests[K], context: JobContext): Promise<JobOutcome>
}

export const PRESENTATION_JOBS: { readonly [K in JobKind]: JobDefinition<K> } = {
	pdf: pdfJob,
	raster: rasterJob,
	convert: convertJob,
	video: videoJob,
	handouts: handoutsJob
}

export function runPresentationJob<K extends JobKind>(kind: K, request: JobRequests[K], context: JobContext): Promise<JobOutcome> {
	const job: JobDefinition<K> = PRESENTATION_JOBS[kind]

	return job.run(request, context)
}

export type JobRun = {
	readonly [K in JobKind]: { readonly t: "run"; readonly id: number; readonly kind: K; readonly request: JobRequests[K] }
}[JobKind]

// The page and a jobs worker: `session` is the port to the presentation worker's jobsPort, `output` the port the
// job's bytes are pulled through (the save port's pull protocol).
export type ToPresentationJobsWorker =
	| (JobRun & { readonly session: PortLike; readonly output: PortLike })
	| { readonly t: "abort"; readonly id: number }

export type FromPresentationJobsWorker =
	| { readonly t: "progress"; readonly id: number; readonly done: number; readonly total: number }
	| { readonly t: "done"; readonly id: number; readonly outcome: JobOutcome }
