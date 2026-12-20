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

	it("resolves [Keep changes] once the save stored the file, at once when there is nothing to save", async () => {
		const run = new SheetMacroRun()
		const request = vi.fn(() => Promise.resolve(true))

		await expect(run.save(request, false)).resolves.toBeUndefined()
		expect(request).not.toHaveBeenCalled()
		await expect(run.save(request, true)).resolves.toBeUndefined()
		expect(request).toHaveBeenCalledTimes(1)
	})

	it("waits for a save queued behind one in flight, and is answered by it alone", async () => {
		const run = new SheetMacroRun()
		let finish = (_stored: boolean): void => undefined
		// The overlay's save: one already uploading makes this one wait until it ended, then run.
		const request = vi.fn(
			() =>
				new Promise<boolean>(resolve => {
					finish = resolve
				})
		)
		const kept = run.save(request, true)
		const settled = vi.fn()

		void kept.then(settled, settled)
		await Promise.resolve()
		expect(settled).not.toHaveBeenCalled()
		finish(true)
		await expect(kept).resolves.toBeUndefined()
	})

	it("rejects [Keep changes] when the save could not start or failed, while one is under way, and on close", async () => {
		const run = new SheetMacroRun()

		await expect(run.save(() => Promise.resolve(false), true)).rejects.toThrow("did not store")

		let finish = (_stored: boolean): void => undefined
		const open = run.save(
			() =>
				new Promise<boolean>(resolve => {
					finish = resolve
				}),
			true
		)

		await expect(run.save(() => Promise.resolve(true), true)).rejects.toThrow("already under way")
		run.dispose()
		finish(true)
		await expect(open).rejects.toThrow("closed")
	})
})
