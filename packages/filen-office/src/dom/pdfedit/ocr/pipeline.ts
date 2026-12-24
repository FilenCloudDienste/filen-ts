import type { PdfMatrix } from "../../../core/pdfedit/matrix"
import { OCR_BATCH_PAGES, ocrOverlayMatrix } from "../../../core/pdfedit/ocrGeometry"
import { OcrError } from "./client"
import type { OcrPageEdit } from "./page"
import type { OcrPageResult, OcrRecogniseArgs } from "./protocol"

// Text recognition over many pages, independent of where each step runs: the engine renders pages (in batches of
// OCR_BATCH_PAGES, its store emptied after each), the recognisers read them (one per worker, each busy with one page
// at a time), and the engine lays each page's text over it as soon as it is read (one journal operation per page).
// Each rendered page's pixels go to exactly one recogniser and are transferred, never copied. Rendering runs ahead of
// recognition, across batches too, by at most one page per recogniser waiting for it: the engine renders the next page
// while the recognisers read, and rendered pixels never pile up. With `exclusive` a batch is recognised only after it was
// rendered and the next batch rendered only after it was read (one heavy worker busy at a time, for small-memory
// devices). A recogniser whose worker died gets no further page; with none left the run ends with the pages it settled.

export interface OcrRenderedPage {
	readonly pixels: Uint8Array<ArrayBuffer>
	readonly width: number
	readonly height: number
	readonly stride: number
	readonly dpi: number
	readonly pixelToPage: PdfMatrix
}

export type OcrPageOutcome =
	| { readonly page: number; readonly status: "done"; readonly words: number; readonly confidence: number }
	| { readonly page: number; readonly status: "failed"; readonly reason: string }

export interface OcrRunReport {
	readonly outcomes: readonly OcrPageOutcome[]
	// Stopped by its signal.
	readonly cancelled: boolean
	// The last recogniser died before every page was tried.
	readonly broken?: boolean
}

export interface OcrPipeline {
	readonly pages: readonly number[]
	render(page: number): Promise<OcrRenderedPage>
	// Empties the engine's store (MuPDF emptyStore) after a batch.
	flush(): Promise<void>
	readonly recognisers: readonly ((args: OcrRecogniseArgs) => Promise<OcrPageResult>)[]
	apply(edit: OcrPageEdit): Promise<void>
	readonly exclusive?: boolean
	readonly signal?: { readonly aborted: boolean }
	// A page started (rendering) or settled.
	onPage?(page: number, outcome: OcrPageOutcome | null): void
}

function reasonOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

type Recogniser = OcrPipeline["recognisers"][number]

// The worker is gone for good. Asked of the error: a worker reports the failed call before its end.
function died(error: unknown): boolean {
	return error instanceof OcrError && (error.failure === "poisoned" || error.failure === "closed")
}

export async function runOcrPages(pipeline: OcrPipeline): Promise<OcrRunReport> {
	if (pipeline.recognisers.length === 0) throw new Error("no recogniser")

	const outcomes: OcrPageOutcome[] = []
	const idle = [...pipeline.recognisers]
	const waiting: ((recognise: Recogniser | null) => void)[] = []
	let live = pipeline.recognisers.length
	const aborted = (): boolean => pipeline.signal?.aborted === true

	const settle = (outcome: OcrPageOutcome): void => {
		outcomes.push(outcome)
		pipeline.onPage?.(outcome.page, outcome)
	}

	// Null once none is left.
	const acquire = (): Promise<Recogniser | null> => {
		if (live === 0) return Promise.resolve(null)

		const free = idle.pop()

		return free === undefined ? new Promise(resolve => waiting.push(resolve)) : Promise.resolve(free)
	}

	const release = (recognise: Recogniser): void => {
		const next = waiting.shift()

		if (next === undefined) idle.push(recognise)
		else next(recognise)
	}

	// Rendered pages no recogniser has taken yet, and the render waiting for one of them to be taken.
	let queued = 0
	let room: (() => void) | null = null
	const hasRoom = (): boolean => queued < live || live === 0
	const wakeRender = (): void => {
		if (!hasRoom()) return

		room?.()
		room = null
	}
	const roomToRender = (): Promise<void> =>
		hasRoom()
			? Promise.resolve()
			: new Promise(resolve => {
					room = resolve
				})

	const retire = (): void => {
		live--

		if (live > 0) return

		for (const resolve of waiting.splice(0)) resolve(null)

		wakeRender()
	}

	const read = async (page: number, rendered: OcrRenderedPage): Promise<void> => {
		queued++

		const recognise = await acquire()

		queued--
		wakeRender()

		// Left untried.
		if (recognise === null) return

		let result: OcrPageResult

		try {
			result = await recognise({
				pixels: rendered.pixels,
				width: rendered.width,
				height: rendered.height,
				stride: rendered.stride,
				dpi: rendered.dpi,
				orient: true
			})
		} catch (error) {
			// A cancel terminates the recognisers under their pages: not a failure.
			const cancelled = aborted()

			if (!cancelled && died(error)) retire()
			else release(recognise)

			if (!cancelled) settle({ page, status: "failed", reason: reasonOf(error) })

			return
		}

		release(recognise)

		if (aborted()) return

		try {
			await pipeline.apply({
				page,
				pdf: result.pdf,
				matrix: ocrOverlayMatrix(rendered.pixelToPage, rendered.width, rendered.height, rendered.dpi, result.turns)
			})
			settle({ page, status: "done", words: result.words, confidence: result.confidence })
		} catch (error) {
			settle({ page, status: "failed", reason: reasonOf(error) })
		}
	}

	const exclusive = pipeline.exclusive === true
	const reading: Promise<void>[] = []
	const stopped = (): boolean => aborted() || live === 0

	for (let at = 0; at < pipeline.pages.length && !stopped(); at += OCR_BATCH_PAGES) {
		const batch = pipeline.pages.slice(at, at + OCR_BATCH_PAGES)
		const rendered: { readonly page: number; readonly value: OcrRenderedPage }[] = []

		for (const page of batch) {
			if (!exclusive) await roomToRender()

			if (stopped()) break

			pipeline.onPage?.(page, null)

			try {
				const value = await pipeline.render(page)

				if (exclusive) rendered.push({ page, value })
				else reading.push(read(page, value))
			} catch (error) {
				settle({ page, status: "failed", reason: reasonOf(error) })
			}
		}

		await pipeline.flush().catch(() => undefined)

		if (exclusive) await Promise.all(rendered.map(({ page, value }) => read(page, value)))
	}

	await Promise.all(reading)

	const cancelled = aborted()

	return { outcomes, cancelled, broken: !cancelled && outcomes.length < pipeline.pages.length }
}
