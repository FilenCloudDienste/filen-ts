import { beforeEach, describe, expect, it, vi } from "vitest"
import type { FromOcr, ToOcr } from "@filen/office/dom/pdfedit/ocr"

// The recognition workers played on this thread: each answers its first request ("load") as the test has it.

const { recoverIfNewerBuild } = vi.hoisted(() => ({ recoverIfNewerBuild: vi.fn() }))

type Answer = "breaks" | "engineDies" | "modelFailed"

let answers: Answer[] = []
const stopped = vi.fn()

class FakeOcrWorker extends EventTarget {
	private readonly answer = answers.shift() ?? "modelFailed"

	postMessage({ id }: ToOcr): void {
		if (this.answer === "breaks") {
			queueMicrotask(() => {
				this.dispatchEvent(new Event("error"))
			})

			return
		}

		// A dying engine fails the call first, then tells the worker's end, each in its own task.
		const replies: FromOcr[] =
			this.answer === "engineDies"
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
