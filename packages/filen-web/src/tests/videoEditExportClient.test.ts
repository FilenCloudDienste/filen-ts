import { describe, expect, it, vi } from "vitest"
import type { ExportWorkerProgress, ExportWorkerResult, StartExportArgs } from "@/features/preview/videoEdit/worker/exportApi"

// The page's handle on one export: its progress reaches the caller only until its answer, and a worker that never
// answers can be given up.
const h = vi.hoisted(() => ({
	answer: null as PromiseWithResolvers<ExportWorkerResult> | null,
	progress: null as ((progress: ExportWorkerProgress) => unknown) | null,
	workers: [] as { terminated: boolean; dispatchEvent(event: Event): boolean }[],
	cancels: [] as string[]
}))

vi.mock("@/features/preview/videoEdit/worker/export.worker.ts?worker", () => ({
	default: class extends EventTarget {
		terminated = false

		constructor() {
			super()
			h.workers.push(this)
		}

		terminate(): void {
			this.terminated = true
		}
	}
}))
vi.mock("@/lib/appUpdate", () => ({ recoverIfNewerBuild: vi.fn() }))
vi.mock("comlink", async importOriginal => {
	const actual = await importOriginal<typeof import("comlink")>()

	return {
		...actual,
		wrap: () => {
			let released = false

			return {
				startExport: (_args: StartExportArgs, onProgress: (progress: ExportWorkerProgress) => unknown) => {
					h.progress = onProgress
					h.answer = Promise.withResolvers()

					return h.answer.promise
				},
				// As a Comlink proxy: any use after its release throws, before a promise exists.
				cancel: (id: string) => {
					if (released) {
						throw new Error("Proxy has been released and is not useable")
					}

					h.cancels.push(id)

					return Promise.resolve()
				},
				[actual.releaseProxy]: () => {
					released = true
				}
			}
		},
		transfer: <T>(value: T) => value,
		proxy: <T>(value: T) => value
	}
})

const { exporter } = await import("@/features/preview/videoEdit/exportClient")

const ARGS = { exportId: "e", source: {}, output: {} } as unknown as StartExportArgs
const PROGRESS: ExportWorkerProgress = { outputSeconds: 1, outputDuration: 10, bytesWritten: 100, phase: "exporting" }

const ANSWERS: [string, ExportWorkerResult][] = [
	["done", { status: "done" } as unknown as ExportWorkerResult],
	["cancelled", { status: "cancelled" }]
]

describe("exporter", () => {
	it.each(ANSWERS)("ignores progress that arrives after the export's answer (%s)", async (_label, answer) => {
		const onProgress = vi.fn()
		const run = exporter.run(ARGS, onProgress)

		await vi.waitFor(() => {
			expect(h.progress).not.toBeNull()
		})
		h.progress?.(PROGRESS)
		expect(onProgress).toHaveBeenCalledTimes(1)

		h.answer?.resolve(answer)
		await run.result

		// The callback's own port keeps no order with the result's: its report comes in last.
		h.progress?.({ ...PROGRESS, outputSeconds: 2 })
		expect(onProgress).toHaveBeenCalledTimes(1)
		h.progress = null
	})
	it("gives a worker up: the run ends as lost and the next export gets a fresh worker", async () => {
		const run = exporter.run(ARGS, vi.fn())
		const worker = h.workers.at(-1)
		const made = h.workers.length

		run.abandon()
		run.abandon()

		expect(await run.result).toMatchObject({ status: "error", cause: "workerLost" })
		expect(worker?.terminated).toBe(true)
		expect(() => {
			run.cancel()
		}).not.toThrow()

		const next = exporter.run(ARGS, vi.fn())

		expect(h.workers).toHaveLength(made + 1)
		h.answer?.resolve({ status: "cancelled" })
		await next.result
	})

	it("ends a cancelled run it gave up as cancelled, and every other run of that worker as lost", async () => {
		const cancelled = exporter.run({ ...ARGS, exportId: "cancelled" }, vi.fn())
		const other = exporter.run({ ...ARGS, exportId: "other" }, vi.fn())

		cancelled.cancel()
		expect(h.cancels.at(-1)).toBe("cancelled")
		cancelled.abandon()

		expect(await cancelled.result).toEqual({ status: "cancelled" })
		expect(await other.result).toMatchObject({ status: "error", cause: "workerLost" })
	})

	it("leaves the worker alone once the run answered", async () => {
		const run = exporter.run(ARGS, vi.fn())

		h.answer?.resolve({ status: "cancelled" })
		await run.result
		run.abandon()

		expect(h.workers.at(-1)?.terminated).toBe(false)
	})

	it("takes a cancel after its worker died", async () => {
		const run = exporter.run(ARGS, vi.fn())

		h.workers.at(-1)?.dispatchEvent(new Event("error"))

		expect(() => {
			run.cancel()
		}).not.toThrow()
		expect(await run.result).toEqual({ status: "cancelled" })
	})
})
