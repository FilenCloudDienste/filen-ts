import { describe, expect, it, vi } from "vitest"
import { SheetMacroRun } from "@/features/spreadsheet/macros/sheetMacroRun"

// What the workbook's save paths read of its macro runs, and the save [Keep changes] waits for.

describe("a workbook's macro run state", () => {
	it("tells its subscribers when autosave pauses and resumes and when a run starts and ends", () => {
		const run = new SheetMacroRun()
		const listener = vi.fn()

		run.subscribe(listener)
		run.pause()
		run.setRunning(true)
		expect(run.getSnapshot()).toEqual({ paused: true, running: true })
		run.setRunning(false)
		run.pause()
		expect(run.running).toBe(false)
		expect(run.paused).toBe(true)
		run.resume()
		expect(run.paused).toBe(false)
		expect(listener).toHaveBeenCalledTimes(4)
	})

	it("resolves [Keep changes] once the save landed, at once when there is nothing to save", async () => {
		const run = new SheetMacroRun()
		const request = vi.fn(() => true)

		await expect(run.save(request, false)).resolves.toBeUndefined()
		expect(request).not.toHaveBeenCalled()

		const kept = run.save(request, true)

		run.saving(true)
		run.committed()
		run.saving(false)
		await expect(kept).resolves.toBeUndefined()
		expect(request).toHaveBeenCalledTimes(1)
	})

	it("rejects [Keep changes] when the save could not start, when it settled without landing, and on close", async () => {
		const run = new SheetMacroRun()

		await expect(run.save(() => false, true)).rejects.toThrow("could not start")

		const failed = run.save(() => true, true)

		// Settled before it was seen to start: still waiting.
		run.saving(false)
		run.saving(true)
		run.saving(false)
		await expect(failed).rejects.toThrow("failed")

		const open = run.save(() => true, true)

		await expect(run.save(() => true, true)).rejects.toThrow("already under way")
		run.dispose()
		await expect(open).rejects.toThrow("closed")
	})
})
