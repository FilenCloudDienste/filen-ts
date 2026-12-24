import { describe, expect, it } from "vitest"
import { IDENTITY_MATRIX } from "../../core/pdfedit/matrix"
import { OcrError } from "../../dom/pdfedit/ocr/client"
import { runOcrPages, type OcrPipeline, type OcrRenderedPage } from "../../dom/pdfedit/ocr/pipeline"
import type { OcrPageResult, OcrRecogniseArgs } from "../../dom/pdfedit/ocr/protocol"

// The pipeline's ordering and failure handling, with stand-ins for the engine and the recognisers (the real
// recogniser runs in filen-web's ocrPipeline test).

function rendered(page: number): OcrRenderedPage {
	return { pixels: new Uint8Array([page]), width: 1, height: 1, stride: 1, dpi: 72, pixelToPage: IDENTITY_MATRIX }
}

function result(args: OcrRecogniseArgs): OcrPageResult {
	return { pdf: new Uint8Array(args.pixels), turns: 0, confidence: 90, words: 3, doubtfulWords: 0, orientationPasses: 0 }
}

function harness(overrides: Partial<OcrPipeline> = {}) {
	const log: string[] = []
	const pipeline: OcrPipeline = {
		pages: [0, 1, 2, 3, 4, 5],
		render: page => {
			log.push(`render ${String(page)}`)

			return Promise.resolve(rendered(page))
		},
		flush: () => {
			log.push("flush")

			return Promise.resolve()
		},
		recognisers: [
			args => {
				log.push(`read ${String(args.pixels[0])}`)

				return Promise.resolve(result(args))
			}
		],
		apply: edit => {
			log.push(`apply ${String(edit.page)}`)

			return Promise.resolve()
		},
		...overrides
	}

	return { log, pipeline }
}

describe("OCR pipeline", () => {
	it("renders in batches of four, flushing after each, and applies every page", async () => {
		const { log, pipeline } = harness()
		const report = await runOcrPages(pipeline)

		expect(report.cancelled).toBe(false)
		expect(report.outcomes.map(outcome => outcome.status)).toEqual(["done", "done", "done", "done", "done", "done"])
		expect(log.filter(line => line === "flush")).toHaveLength(2)
		expect(log.indexOf("flush")).toBeGreaterThan(log.indexOf("render 3"))
		expect(log.indexOf("flush")).toBeLessThan(log.indexOf("render 4"))
	})

	it("recognises a batch only after rendering it when exclusive", async () => {
		const { log, pipeline } = harness({ exclusive: true })

		await runOcrPages(pipeline)

		expect(log.indexOf("read 0")).toBeGreaterThan(log.indexOf("flush"))
		// The next batch renders only once this one has been read.
		expect(log.indexOf("render 4")).toBeGreaterThan(log.indexOf("apply 3"))
	})

	it("renders the next batch while the recognisers read the last one, a page ahead per recogniser", async () => {
		const reads: (() => void)[] = []
		let renders = 0
		let taken = 0
		let mostAhead = 0
		const { log, pipeline } = harness({
			pages: [0, 1, 2, 3, 4, 5, 6, 7],
			render: page => {
				log.push(`render ${String(page)}`)
				renders++
				mostAhead = Math.max(mostAhead, renders - taken)

				return Promise.resolve(rendered(page))
			},
			recognisers: [
				args => {
					taken++
					log.push(`read ${String(args.pixels[0])}`)

					return new Promise<OcrPageResult>(resolve => {
						reads.push(() => {
							resolve(result(args))
						})
					})
				}
			]
		})
		const run = runOcrPages(pipeline)

		for (let page = 0; page < 8; page++) {
			await new Promise(resolve => setTimeout(resolve, 0))

			if (page === 3) {
				// Page 3, the batch's last, is being read: the next batch's first page is rendered meanwhile.
				expect(log.at(-1)).toBe("render 4")
				expect(log).toContain("read 3")
				expect(log).not.toContain("apply 3")
			}

			reads.shift()?.()
		}

		const report = await run

		expect(report.outcomes).toHaveLength(8)
		// At most one rendered page waits for the recogniser.
		expect(mostAhead).toBe(1)
	})

	it("reports a page that fails and goes on", async () => {
		const { pipeline } = harness({
			render: page => (page === 1 ? Promise.reject(new Error("render broke")) : Promise.resolve(rendered(page))),
			apply: edit => (edit.page === 2 ? Promise.reject(new Error("graft broke")) : Promise.resolve())
		})
		const report = await runOcrPages(pipeline)

		expect(report.outcomes.filter(outcome => outcome.status === "failed")).toEqual([
			{ page: 1, status: "failed", reason: "render broke" },
			{ page: 2, status: "failed", reason: "graft broke" }
		])
		expect(report.outcomes).toHaveLength(6)
	})

	it("stops at a cancel and applies nothing more", async () => {
		const signal = { aborted: false }
		const { log, pipeline } = harness({
			signal,
			recognisers: [
				args => {
					if (args.pixels[0] === 2) signal.aborted = true

					return Promise.resolve(result(args))
				}
			]
		})
		const report = await runOcrPages(pipeline)

		expect(report.cancelled).toBe(true)
		expect(log).not.toContain("apply 2")
		expect(log).not.toContain("render 4")
	})

	it("shares pages between two recognisers", async () => {
		const seen = new Set<number>()
		const slow = (index: number) => async (args: OcrRecogniseArgs) => {
			seen.add(index)
			await new Promise(resolve => setTimeout(resolve, 5))

			return result(args)
		}
		const { pipeline } = harness({ recognisers: [slow(0), slow(1)] })
		const report = await runOcrPages(pipeline)

		expect(report.outcomes).toHaveLength(6)
		expect(seen.size).toBe(2)
	})
})

describe("OCR pipeline when a recogniser dies", () => {
	const tick = () => new Promise(resolve => setTimeout(resolve, 0))

	// A recogniser that dies on one page and rejects every later call, as an OcrClient does.
	const dying = (page: number, reads: number[]) => {
		let dead = false

		return async (args: OcrRecogniseArgs): Promise<OcrPageResult> => {
			const read = args.pixels[0] ?? -1

			reads.push(read)

			if (!dead) await tick()

			if (dead || read === page) {
				dead = true

				throw new OcrError("poisoned", "out of memory")
			}

			return result(args)
		}
	}

	it("stops rendering once the only one is gone, leaving the unread pages untried", async () => {
		const reads: number[] = []
		const started: number[] = []
		const { log, pipeline } = harness({
			pages: Array.from({ length: 40 }, (_, page) => page),
			recognisers: [dying(2, reads)],
			onPage: (page, outcome) => {
				if (outcome === null) started.push(page)
			}
		})
		const report = await runOcrPages(pipeline)

		expect(report).toEqual({
			cancelled: false,
			broken: true,
			outcomes: [
				{ page: 0, status: "done", words: 3, confidence: 90 },
				{ page: 1, status: "done", words: 3, confidence: 90 },
				{ page: 2, status: "failed", reason: "out of memory" }
			]
		})
		expect(reads).toEqual([0, 1, 2])
		// The page after the crash was already rendered, and the one after that waited for room.
		expect(started).toEqual([0, 1, 2, 3])
		expect(log.filter(line => line.startsWith("render"))).toHaveLength(4)
	})

	it("ends an exclusive run whose batch waits for the only one", async () => {
		const reads: number[] = []
		const { log, pipeline } = harness({ exclusive: true, recognisers: [dying(1, reads)] })
		const report = await runOcrPages(pipeline)

		expect(report).toMatchObject({ cancelled: false, broken: true })
		expect(report.outcomes.map(({ page, status }) => [page, status])).toEqual([
			[0, "done"],
			[1, "failed"]
		])
		expect(reads).toEqual([0, 1])
		expect(log).not.toContain("render 4")
	})

	it("goes on with the other one, a single page ahead of it", async () => {
		const reads: number[] = []
		let unread = 0
		let mostAhead = 0
		const { pipeline } = harness({
			pages: Array.from({ length: 20 }, (_, page) => page),
			render: page => {
				unread++

				// By then the pages rendered ahead for the dead one have been read.
				if (page >= 8) mostAhead = Math.max(mostAhead, unread)

				return Promise.resolve(rendered(page))
			},
			recognisers: [dying(3, reads), dying(3, reads)].map(recognise => (args: OcrRecogniseArgs) => {
				unread--

				return recognise(args)
			})
		})
		const report = await runOcrPages(pipeline)

		expect(report).toMatchObject({ cancelled: false, broken: false })
		expect(report.outcomes).toHaveLength(20)
		expect(report.outcomes.filter(outcome => outcome.status === "failed")).toEqual([
			{ page: 3, status: "failed", reason: "out of memory" }
		])
		// Each page was handed out once: none went to the dead one.
		expect([...reads].sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, page) => page))
		expect(mostAhead).toBe(1)
	})

	it("ends only after a page being laid over has settled", async () => {
		let finish: () => void = () => undefined
		let ended = false
		const { pipeline } = harness({
			recognisers: [dying(1, [])],
			apply: () =>
				new Promise(resolve => {
					finish = resolve
				})
		})
		const run = runOcrPages(pipeline).then(report => {
			ended = true

			return report
		})

		for (let at = 0; at < 10; at++) await tick()

		expect(ended).toBe(false)

		finish()

		const report = await run

		expect(report.broken).toBe(true)
		expect(report.outcomes.map(({ page, status }) => [page, status])).toEqual([
			[1, "failed"],
			[0, "done"]
		])
	})

	it("ends normally when the last page kills the last one", async () => {
		const { pipeline } = harness({ recognisers: [dying(5, [])] })
		const report = await runOcrPages(pipeline)

		expect(report).toMatchObject({ cancelled: false, broken: false })
		expect(report.outcomes).toHaveLength(6)
		expect(report.outcomes.at(-1)).toEqual({ page: 5, status: "failed", reason: "out of memory" })
	})

	it("keeps one that only refused a page", async () => {
		const { pipeline } = harness({
			recognisers: [
				args =>
					args.pixels[0] === 1
						? Promise.reject(new OcrError("failed", "recognition failed"))
						: args.pixels[0] === 2
							? Promise.reject(new OcrError("badRequest", "bad page"))
							: Promise.resolve(result(args))
			]
		})
		const report = await runOcrPages(pipeline)

		expect(report).toMatchObject({ cancelled: false, broken: false })
		expect(report.outcomes.map(outcome => outcome.status)).toEqual(["done", "failed", "failed", "done", "done", "done"])
	})

	it("stays cancelled when the cancel terminates them", async () => {
		const signal = { aborted: false }
		const { log, pipeline } = harness({
			signal,
			recognisers: [
				async args => {
					await tick()

					if (args.pixels[0] !== 1 && !signal.aborted) return result(args)

					signal.aborted = true

					throw new OcrError("closed", "terminated")
				}
			]
		})
		const report = await runOcrPages(pipeline)

		expect(report).toMatchObject({ cancelled: true, broken: false })
		expect(report.outcomes.map(({ page, status }) => [page, status])).toEqual([[0, "done"]])
		expect(log).not.toContain("render 4")
	})
})
