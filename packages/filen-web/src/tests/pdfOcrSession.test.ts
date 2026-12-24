import { beforeEach, describe, expect, it, vi } from "vitest"
import { IDENTITY_MATRIX } from "@filen/office/core/pdfedit/matrix"
import type { FromOcr, ToOcr } from "@filen/office/dom/pdfedit/ocr"

// The recognition workers played on this thread: each answers its first request ("load") as the test has it; one that
// loads reads a page, then dies on the next.

const { recoverIfNewerBuild } = vi.hoisted(() => ({ recoverIfNewerBuild: vi.fn() }))

type Answer = "breaks" | "engineDies" | "modelFailed" | "diesReading"

let answers: Answer[] = []
const stopped = vi.fn()

class FakeOcrWorker extends EventTarget {
	private readonly answer = answers.shift() ?? "modelFailed"

	private requests = 0

	postMessage({ id }: ToOcr): void {
		this.requests++

		if (this.answer === "breaks") {
			queueMicrotask(() => {
				this.dispatchEvent(new Event("error"))
			})

			return
		}

		// A dying engine fails the call first, then tells the worker's end, each in its own task.
		const replies: FromOcr[] =
			this.answer === "diesReading" && this.requests === 1
				? [{ t: "ok", id, value: null }]
				: this.answer === "diesReading" && this.requests === 2
					? [
							{
								t: "ok",
								id,
								value: {
									pdf: new Uint8Array(1),
									turns: 0,
									confidence: 90,
									words: 3,
									doubtfulWords: 0,
									orientationPasses: 0
								}
							}
						]
					: this.answer === "engineDies" || this.answer === "diesReading"
						? [
								{ t: "error", id, failure: "poisoned", message: "out of memory" },
								{ t: "poisoned", message: "out of memory" }
							]
						: [{ t: "error", id, failure: "modelFailed", message: "offline" }]

		for (const data of replies)
			setTimeout(() => {
				this.dispatchEvent(new MessageEvent("message", { data }))
			})
	}

	terminate(): void {
		stopped()
	}
}

vi.mock("@/features/pdf/workers/ocrRelaxedSimd.worker.ts?worker", () => ({ default: FakeOcrWorker }))
vi.mock("@/features/pdf/workers/ocrSimd.worker.ts?worker", () => ({ default: FakeOcrWorker }))
vi.mock("@/features/pdf/workers/ocrPlain.worker.ts?worker", () => ({ default: FakeOcrWorker }))
vi.mock("@/lib/appUpdate", () => ({ recoverIfNewerBuild }))

const { OcrModelsError, recogniseDocument } = await import("@/features/pdf/ocr/ocrSession")

function recognise(): Promise<unknown> {
	return recogniseDocument({
		engine: {
			render: () => Promise.reject(new Error("unused")),
			flush: () => Promise.resolve(),
			apply: () => Promise.resolve()
		},
		pages: [0],
		languages: ["eng"],
		workers: 1,
		signal: new AbortController().signal
	}).catch((error: unknown) => error)
}

beforeEach(() => {
	answers = []
})

describe("recogniseDocument when the recognition cannot start", () => {
	it("does not blame the models for a worker that broke, and looks for a newer build", async () => {
		answers = ["breaks"]

		const error = await recognise()

		expect(error).toBeInstanceOf(Error)
		expect(error).not.toBeInstanceOf(OcrModelsError)
		expect(recoverIfNewerBuild).toHaveBeenCalledTimes(1)
		expect(stopped).toHaveBeenCalledTimes(1)
	})

	it("does not blame the models for an engine that died loading them", async () => {
		answers = ["engineDies"]

		const error = await recognise()

		expect(error).toMatchObject({ failure: "poisoned" })
		expect(error).not.toBeInstanceOf(OcrModelsError)
		expect(stopped).toHaveBeenCalledTimes(1)
	})

	it("tells models that did not load apart", async () => {
		answers = ["modelFailed"]

		expect(await recognise()).toBeInstanceOf(OcrModelsError)
		expect(recoverIfNewerBuild).not.toHaveBeenCalled()
		expect(stopped).toHaveBeenCalledTimes(1)
	})
})

describe("recogniseDocument when a worker dies reading", () => {
	function recognisePages(signal: AbortSignal, onRender: (page: number) => void = () => undefined) {
		const rendered: number[] = []
		const run = recogniseDocument({
			engine: {
				render: page => {
					rendered.push(page)
					onRender(page)

					return Promise.resolve({
						pixels: new Uint8Array(1),
						width: 1,
						height: 1,
						stride: 1,
						dpi: 72,
						pixelToPage: IDENTITY_MATRIX
					})
				},
				flush: () => Promise.resolve(),
				apply: () => Promise.resolve()
			},
			pages: Array.from({ length: 20 }, (_, page) => page),
			languages: ["eng"],
			workers: 1,
			signal
		})

		return { rendered, run }
	}

	it("breaks off at that page, keeping what was read", async () => {
		answers = ["diesReading"]

		const { rendered, run } = recognisePages(new AbortController().signal)

		expect(await run).toEqual({
			cancelled: false,
			broken: true,
			outcomes: [
				{ page: 0, status: "done", words: 3, confidence: 90 },
				{ page: 1, status: "failed", reason: "out of memory" }
			]
		})
		expect(rendered).toEqual([0, 1, 2])
	})

	it("reports a cancel, which closes the workers, as cancelled", async () => {
		answers = ["diesReading"]

		const controller = new AbortController()
		const { run } = recognisePages(controller.signal, page => {
			if (page === 1) controller.abort()
		})

		expect(await run).toEqual({ cancelled: true, broken: false, outcomes: [] })
	})
})
