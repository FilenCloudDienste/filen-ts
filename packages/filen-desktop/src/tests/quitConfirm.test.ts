import { EventEmitter } from "node:events"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createCloudFilesHelper, KILL_WAIT_MS } from "../main/fileProvider/cloudFiles/helper.ts"
import { SHUTDOWN_TIMEOUT_MS } from "../main/native/supervisor.ts"
import {
	busyDetail,
	busyDetailKeys,
	createSessionEnd,
	shouldConfirmQuit,
	shouldConfirmRestart,
	stopBeforeQuit,
	unloadGuardAsks
} from "../main/quitConfirm.ts"
import { FakeHelperProcess } from "./cloudFilesFakes.ts"

const none = { unloadHolds: 0, nativeTransfers: 0, openCopies: 0, syncing: false, mountUploads: 0, cloudFilesUploads: 0 }
const idle = { ...none, installingUpdate: false, confirmed: false, sessionEnding: false }

describe("shouldConfirmQuit", () => {
	it("confirms with native transfers and no page holds", () => {
		expect(shouldConfirmQuit({ ...idle, nativeTransfers: 2 })).toBe(true)
		expect(shouldConfirmQuit(idle)).toBe(false)
	})

	it("leaves the confirm to the page's unload guard while it holds something", () => {
		expect(shouldConfirmQuit({ ...idle, nativeTransfers: 2, unloadHolds: 1 })).toBe(false)
	})

	it("does not confirm while installing an update after the user agreed", () => {
		expect(shouldConfirmQuit({ ...idle, nativeTransfers: 2, installingUpdate: true })).toBe(false)
	})

	it("does not confirm twice after the user confirmed", () => {
		expect(shouldConfirmQuit({ ...idle, nativeTransfers: 2, confirmed: true })).toBe(false)
	})

	it("never holds an OS session end", () => {
		expect(shouldConfirmQuit({ ...idle, nativeTransfers: 2, sessionEnding: true })).toBe(false)
	})

	it("quit and update restart ask while edits are unsynced", () => {
		expect(shouldConfirmQuit({ ...idle, openCopies: 1 })).toBe(true)
		expect(shouldConfirmQuit({ ...idle, openCopies: 1, sessionEnding: true })).toBe(false)
		expect(shouldConfirmRestart({ ...none, openCopies: 1 })).toBe(true)
	})

	it("quit and update restart ask while sync runs or the drive still uploads", () => {
		expect(shouldConfirmRestart({ ...none, syncing: true })).toBe(true)
		expect(shouldConfirmRestart({ ...none, mountUploads: 2 })).toBe(true)
		expect(shouldConfirmRestart({ ...none, cloudFilesUploads: 1 })).toBe(true)
		expect(shouldConfirmQuit({ ...idle, cloudFilesUploads: 1 })).toBe(true)
		expect(shouldConfirmQuit({ ...idle, cloudFilesUploads: 1, sessionEnding: true })).toBe(false)
		expect(shouldConfirmQuit({ ...none, syncing: true, installingUpdate: false, confirmed: false, sessionEnding: false })).toBe(true)
		expect(shouldConfirmQuit({ ...none, syncing: true, installingUpdate: false, confirmed: false, sessionEnding: true })).toBe(false)
	})
})

describe("shouldConfirmRestart", () => {
	it("asks while anything is busy, the page's holds included, and not when idle", () => {
		expect(shouldConfirmRestart(none)).toBe(false)
		expect(shouldConfirmRestart({ ...none, unloadHolds: 1 })).toBe(true)
		expect(shouldConfirmRestart({ ...none, nativeTransfers: 1 })).toBe(true)
	})
})

describe("busyDetailKeys", () => {
	it("names the open copies' edits only when nothing else runs", () => {
		expect(busyDetailKeys({ ...none, openCopies: 2 })).toEqual(["shellBusyOpenCopiesDetail"])
		expect(busyDetailKeys({ ...none, nativeTransfers: 1, openCopies: 2 })).toEqual(["shellBusyDetail"])
		expect(busyDetailKeys({ ...none, unloadHolds: 1, openCopies: 2 })).toEqual(["shellBusyDetail"])
		expect(busyDetailKeys({ ...none, nativeTransfers: 3 })).toEqual(["shellBusyDetail"])
		expect(busyDetailKeys({ ...none, openCopies: 1, syncing: true })).toEqual(["shellBusyDetail"])
		expect(busyDetailKeys({ ...none, openCopies: 1, mountUploads: 1 })).toEqual(["shellBusyDetail"])
		expect(busyDetailKeys({ ...none, openCopies: 1, cloudFilesUploads: 1 })).toEqual(["shellBusyDetail"])
		expect(busyDetailKeys({ ...none, nativeTransfers: 1, syncing: true })).toEqual(["shellBusyDetail"])
	})

	it("tells sync, the drive's uploads and the root's uploads one sentence each, then that they resume", () => {
		expect(busyDetailKeys({ ...none, syncing: true })).toEqual(["shellBusySyncing", "shellBusyResumes"])
		expect(busyDetailKeys({ ...none, mountUploads: 1 })).toEqual(["shellBusyMountUploading", "shellBusyResumes"])
		expect(busyDetailKeys({ ...none, cloudFilesUploads: 4 })).toEqual(["shellBusyCloudFilesUploading", "shellBusyResumes"])
		expect(busyDetailKeys({ ...none, syncing: true, mountUploads: 2 })).toEqual([
			"shellBusySyncing",
			"shellBusyMountUploading",
			"shellBusyResumes"
		])
		expect(busyDetailKeys({ ...none, syncing: true, mountUploads: 2, cloudFilesUploads: 1 })).toEqual([
			"shellBusySyncing",
			"shellBusyMountUploading",
			"shellBusyCloudFilesUploading",
			"shellBusyResumes"
		])
		expect(busyDetailKeys({ ...none, mountUploads: 2, cloudFilesUploads: 1 })).toEqual([
			"shellBusyMountUploading",
			"shellBusyCloudFilesUploading",
			"shellBusyResumes"
		])
	})
})

describe("busyDetail", () => {
	const english = (key: string): string =>
		({ shellBusySyncing: "Filen is syncing.", shellBusyMountUploading: "The drive uploads.", shellBusyResumes: "It resumes." })[key] ??
		key

	it("joins sentences with one space", () => {
		expect(busyDetail(["shellBusySyncing", "shellBusyMountUploading", "shellBusyResumes"], english)).toBe(
			"Filen is syncing. The drive uploads. It resumes."
		)
		expect(busyDetail(["shellBusyDetail"], () => "Only one.")).toBe("Only one.")
	})

	it("adds no space after a full-width sentence end, whatever the next sentence's language", () => {
		const mixed = (key: string): string =>
			({ shellBusySyncing: "Filen が同期しています。", shellBusyMountUploading: "仍在上传！", shellBusyResumes: "It resumes." })[
				key
			] ?? key

		expect(busyDetail(["shellBusySyncing", "shellBusyMountUploading", "shellBusyResumes"], mixed)).toBe(
			"Filen が同期しています。仍在上传！It resumes."
		)
		// English first, a translated sentence after it: a space, as after any other end.
		expect(busyDetail(["shellBusyResumes", "shellBusySyncing"], mixed)).toBe("It resumes. Filen が同期しています。")
	})

	it("keeps Thai and Korean sentences apart with a space", () => {
		const text = (key: string): string => ({ shellBusySyncing: "Filen กำลังซิงค์", shellBusyResumes: "재개됩니다." })[key] ?? key

		expect(busyDetail(["shellBusySyncing", "shellBusyResumes"], text)).toBe("Filen กำลังซิงค์ 재개됩니다.")
	})
})

describe("unloadGuardAsks", () => {
	it("asks unless an update installs or the OS session ends", () => {
		expect(unloadGuardAsks({ installingUpdate: false, sessionEnding: false })).toBe(true)
		expect(unloadGuardAsks({ installingUpdate: true, sessionEnding: false })).toBe(false)
		expect(unloadGuardAsks({ installingUpdate: false, sessionEnding: true })).toBe(false)
	})
})

describe("createSessionEnd", () => {
	it("is not ending until an event fires", () => {
		const sessionEnd = createSessionEnd(vi.fn())

		sessionEnd.watchPowerMonitor(new EventEmitter())
		sessionEnd.watchWindow(new EventEmitter())
		expect(sessionEnd.ending()).toBe(false)
	})

	it("ends on powerMonitor's shutdown (macOS, Linux)", () => {
		const onEnd = vi.fn()
		const sessionEnd = createSessionEnd(onEnd)
		const powerMonitor = new EventEmitter()

		sessionEnd.watchPowerMonitor(powerMonitor)
		powerMonitor.emit("shutdown")
		expect(sessionEnd.ending()).toBe(true)
		expect(onEnd).toHaveBeenCalledWith("shutdown")
	})

	it("ends on a window's session-end (Windows), reporting once", () => {
		const onEnd = vi.fn()
		const sessionEnd = createSessionEnd(onEnd)
		const first = new EventEmitter()
		const second = new EventEmitter()

		sessionEnd.watchWindow(first)
		sessionEnd.watchWindow(second)
		first.emit("session-end", { reasons: ["logoff"] })
		second.emit("session-end", { reasons: ["logoff"] })
		expect(sessionEnd.ending()).toBe(true)
		expect(onEnd).toHaveBeenCalledTimes(1)
		expect(onEnd).toHaveBeenCalledWith("session-end")
	})

	it("ends on a SIGTERM, so the quit it starts asks nothing while busy", () => {
		const onEnd = vi.fn()
		const sessionEnd = createSessionEnd(onEnd)

		sessionEnd.signaled()
		expect(sessionEnd.ending()).toBe(true)
		expect(onEnd).toHaveBeenCalledWith("SIGTERM")
		expect(
			shouldConfirmQuit({
				unloadHolds: 0,
				nativeTransfers: 0,
				openCopies: 0,
				syncing: true,
				mountUploads: 0,
				cloudFilesUploads: 3,
				installingUpdate: false,
				confirmed: false,
				sessionEnding: sessionEnd.ending()
			})
		).toBe(false)
	})
})

describe("stopBeforeQuit", () => {
	afterEach(() => {
		vi.useRealTimers()
	})

	function stoppable(active: boolean) {
		const stopped = Promise.withResolvers<undefined>()

		return { active: () => active, stop: vi.fn(() => stopped.promise), stopped }
	}

	function run(nativeHost: ReturnType<typeof stoppable>, cloudFiles: ReturnType<typeof stoppable> | null) {
		const infos: string[] = []
		const quit = vi.fn()
		const deferred = stopBeforeQuit({ nativeHost, cloudFiles, info: message => infos.push(message), quit })

		return { deferred, infos, quit }
	}

	it("quits at once with nothing running", () => {
		for (const cloudFiles of [null, stoppable(false)]) {
			const { deferred, quit } = run(stoppable(false), cloudFiles)

			expect(deferred).toBe(false)
			expect(quit).not.toHaveBeenCalled()
		}
	})

	it("without Cloud Files, quits again once the native host stopped", async () => {
		for (const cloudFiles of [null, stoppable(false)]) {
			const host = stoppable(true)
			const { deferred, infos, quit } = run(host, cloudFiles)

			expect(deferred).toBe(true)
			expect(cloudFiles?.stop.mock.calls ?? []).toEqual([])
			await Promise.resolve()
			expect(quit).not.toHaveBeenCalled()
			host.stopped.resolve(undefined)
			await vi.waitFor(() => {
				expect(quit).toHaveBeenCalledOnce()
			})
			expect(infos).toEqual(["quit: stopping the native host", "quit: native host stopped"])
		}
	})

	it("stops the Cloud Files helper beside the native host, and quits once both stopped, a failed one too", async () => {
		const host = stoppable(true)
		const helper = stoppable(true)
		const { deferred, infos, quit } = run(host, helper)

		expect(deferred).toBe(true)
		expect(host.stop).toHaveBeenCalledOnce()
		expect(helper.stop).toHaveBeenCalledOnce()
		host.stopped.resolve(undefined)
		await vi.waitFor(() => {
			expect(infos).toContain("quit: native host stopped")
		})
		// The helper still stopping holds the quit.
		expect(quit).not.toHaveBeenCalled()
		helper.stopped.reject(new Error("stop failed"))
		await vi.waitFor(() => {
			expect(quit).toHaveBeenCalledOnce()
		})
		expect(infos).toEqual([
			"quit: stopping the native host",
			"quit: stopping the Cloud Files helper",
			"quit: native host stopped",
			"quit: Cloud Files helper stopped"
		])
	})

	it("stops only the helper when the native host is not running", async () => {
		const host = stoppable(false)
		const helper = stoppable(true)
		const { infos, quit } = run(host, helper)

		expect(host.stop).not.toHaveBeenCalled()
		helper.stopped.resolve(undefined)
		await vi.waitFor(() => {
			expect(quit).toHaveBeenCalledOnce()
		})
		expect(infos).toEqual(["quit: stopping the Cloud Files helper", "quit: Cloud Files helper stopped"])
	})

	it("quits once a helper that hangs and survives its kill was given up on", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })

		const proc = new FakeHelperProcess(() => ({ stall: true }))

		// Answers neither the shutdown nor the end of its input, and TerminateProcess does not end it.
		proc.stdin.removeAllListeners("end")
		proc.kill = () => {
			proc.kills++
		}

		const helper = createCloudFilesHelper({
			command: () => ({ file: "filen-cloud-files.exe", args: [] }),
			spawn: () => proc,
			keepAlive: () => true,
			replay: () => Promise.resolve(),
			onEvent: () => undefined,
			log: { info: () => undefined, warn: () => undefined },
			now: () => Date.now(),
			maxConcurrentFiles: () => 3,
			networkOnline: () => true,
			runningChanged: () => undefined
		})
		// An unregister in flight, as a sign-out's teardown leaves one.
		const pending = helper.call({ t: "unregister", userId: "42", deleteHydrated: true }).catch(() => undefined)

		await vi.advanceTimersByTimeAsync(0)
		expect(helper.running()).toBe(true)

		const host = stoppable(true)
		const quit = vi.fn()

		stopBeforeQuit({ nativeHost: host, cloudFiles: { active: helper.running, stop: helper.stop }, info: () => undefined, quit })
		host.stopped.resolve(undefined)
		await vi.advanceTimersByTimeAsync(SHUTDOWN_TIMEOUT_MS)
		expect(proc.kills).toBe(1)
		expect(quit).not.toHaveBeenCalled()
		await vi.advanceTimersByTimeAsync(KILL_WAIT_MS)
		expect(quit).toHaveBeenCalledOnce()
		await pending
	})
})
