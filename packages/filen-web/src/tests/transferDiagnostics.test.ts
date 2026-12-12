import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { log } from "@/lib/log"
import { errorLogText, redactLogText, type ErrorDTO } from "@/lib/sdk/errors"
import { useTransfersStore, type Transfer } from "@/features/transfers/store/useTransfersStore"
import { settleTransferFailure } from "@/features/transfers/lib/settle"
import {
	DIAGNOSTICS_TICK_MS,
	FAILURE_WINDOW_MS,
	REARMED_STALL_MS,
	STALL_MS,
	logNativeTransferFailure,
	logTransferFailure,
	startTransferDiagnostics
} from "@/features/transfers/lib/diagnostics"

// The diagnostics log: one line per failed transfer (never per cancel, repeats summed), and while an upload or
// download is active one shared check that notes stalls, a queue that never starts, and a late timer.

const failed: ErrorDTO = { species: "sdk", kind: "Reqwest", label: "x", message: "request failed", innerMessage: "connection reset" }
const cancelled: ErrorDTO = { species: "sdk", kind: "Cancelled", label: "Cancelled", message: "cancelled" }

function row(id: string, overrides: Partial<Omit<Transfer, "paused">> = {}): Omit<Transfer, "paused"> {
	return {
		id,
		direction: "upload",
		name: "secret-name.txt",
		size: 1000,
		bytesTransferred: 0,
		status: "uploading",
		parentUuid: null,
		startedAt: Date.now(),
		...overrides
	}
}

function warnings(): string[] {
	return vi.mocked(log.warn).mock.calls.map(call => String(call[1]))
}

function infos(): string[] {
	return vi.mocked(log.info).mock.calls.map(call => String(call[1]))
}

const store = () => useTransfersStore.getState()

function ticks(count: number): void {
	vi.advanceTimersByTime(DIAGNOSTICS_TICK_MS * count)
}

let stop: () => void = () => undefined

beforeEach(() => {
	vi.useFakeTimers()
	vi.setSystemTime(1_000_000)
	vi.stubGlobal("document", { visibilityState: "visible" })
	vi.stubGlobal("navigator", { onLine: true })
	useTransfersStore.setState({ transfers: [], speedSamples: [], rowSpeedSamples: {}, uploadBatches: {}, batchSpeedSamples: {} })
	stop = startTransferDiagnostics({ reachability: () => "online/true", preset: () => "balanced" })
	vi.mocked(log.warn).mockClear()
	vi.mocked(log.info).mockClear()
})

afterEach(() => {
	stop()
	vi.useRealTimers()
})

describe("errorLogText", () => {
	it("joins kind, message, inner detail and the server's answer", () => {
		expect(errorLogText(failed)).toBe("Reqwest: request failed (inner: connection reset)")
		expect(errorLogText({ species: "plain", label: "m", message: "m" })).toBe("plain: m")
		expect(errorLogText({ species: "sdk", kind: "Server", label: "b", message: "a", serverCode: "c", serverMessage: "b" })).toBe(
			"Server: a [server c]"
		)
	})

	it.each([
		[
			"a request's URL, to the end",
			"error sending request for url (https://ingest.filen.io/v3/upload?uuid=1&uploadKey=k): timed out",
			"error sending request"
		],
		["a URL holding parentheses", "failed for url (https://x.io/a?n=(1)&uploadKey=SECRET)", "failed"],
		["a URL", "GET https://egest.filen.io/a/b?c=d failed", "GET [url] failed"],
		["a quoted path with spaces", "open '/Users/alice/My Docs/tax return.pdf'", "open '…'"],
		["a quoted Windows path with spaces", "open 'C:\\Users\\John Smith\\Documents\\tax.pdf'", "open '…'"],
		["a quoted file name", "cannot read 'tax return.pdf'", "cannot read '…'"],
		["a double-quoted name", 'item "holiday photos" missing', 'item "…" missing'],
		["a path with spaces", "open /Users/alice/Library/Application Support/Filen/x.db", "open [path]"],
		["a file URL with spaces", "file:///Users/alice/My Docs/tax.pdf", "[path]"],
		["a home path with spaces", "~/Documents/secret plan.txt", "[path]"],
		["a Windows path", "cannot write C:\\Users\\me\\a.txt", "cannot write [path]"],
		["a UNC path", "cannot write \\\\server\\share\\a.txt", "cannot write [path]"],
		[
			"a scheme-less URL's query values",
			"ingest.filen.io/v3/upload?uuid=0f8fad5b-d9cb-469f-a165-70867728950e&uploadKey=SECRETKEY&hash=abc",
			"ingest.filen.io/v3/upload?uuid=…&uploadKey=…&hash=…"
		],
		["an email", "no account for alice@example.com", "no account for [email]"],
		["a bare file name with spaces", "File tax return.pdf already exists", "File [name] already exists"],
		["a bare file name", "cannot open report.docx now", "cannot open [name] now"],
		["a uuid", "gone: 0f8fad5b-d9cb-469f-a165-70867728950e", "gone: [uuid]"],
		["nothing in plain text", "upload/done failed, can't retry (os error 54)", "upload/done failed, can't retry (os error 54)"]
	])("drops %s from free text", (_name, text, redacted) => {
		expect(redactLogText(text)).toBe(redacted)
	})

	it("caps the text, and stays fast on a long input", () => {
		expect(redactLogText("x".repeat(400))).toHaveLength(301)

		const started = performance.now()

		redactLogText("a.b-".repeat(25_000))
		redactLogText("a".repeat(100_000))

		expect(performance.now() - started).toBeLessThan(250)
	})

	it("redacts every free-text field of a DTO, and logs a server code without its message", () => {
		expect(
			errorLogText({
				species: "sdk",
				kind: "Reqwest",
				label: "x",
				message: "request for url (https://a.example/x?key=1)",
				innerMessage: "open /tmp/a",
				serverCode: "file_not_found",
				serverMessage: "File tax return.pdf not found"
			})
		).toBe("Reqwest: request (inner: open [path]) [server file_not_found]")
		expect(
			errorLogText({ species: "sdk", kind: "Server", label: "x", message: "m", serverMessage: "busy, ask alice@example.com" })
		).toBe("Server: m [server: busy, ask [email]]")
	})
})

describe("logTransferFailure", () => {
	it("logs one line with the row's figures and the page's state, never its name", () => {
		store().add(row("t1"))
		store().add(row("t2", { direction: "download" }))
		vi.setSystemTime(1_004_000)
		store().setProgress("t1", 400)
		vi.setSystemTime(1_010_000)

		logTransferFailure("t1", failed)

		expect(warnings()).toEqual([
			"failed id=t1 dir=upload size=1000 done=400 ms=10000 idle=6000 vis=visible online=true reach=online/true active=2 preset=balanced err=Reqwest: request failed (inner: connection reset)"
		])
	})

	it("dates idle from the last byte, not from reports that moved none (service worker heartbeats)", () => {
		store().add(row("t1", { direction: "download", browserManaged: true }))
		vi.setSystemTime(1_004_000)
		store().setProgress("t1", 400)

		for (let second = 5; second <= 100; second++) {
			vi.setSystemTime(1_000_000 + second * 1000)
			store().setProgress("t1", 400)
		}

		logTransferFailure("t1", failed)

		expect(warnings()[0]).toContain(" idle=96000 ")
	})

	it("logs a directory run's file from its own figures", () => {
		store().startUploadBatch({ id: "run", parentUuid: null, directoryName: "dir" }, { files: 1, bytes: 50 })
		store().startRunFile({ id: "f1", batchId: "run", size: 50, counted: 50 })
		vi.setSystemTime(1_002_000)
		store().setProgressMany({ f1: 20 })
		vi.setSystemTime(1_005_000)

		logTransferFailure("f1", failed)

		expect(warnings()[0]).toMatch(/^failed id=f1 dir=upload size=50 done=20 ms=5000 idle=3000 /u)
	})

	it("logs nothing for a cancel, an id that is no transfer, or a drive job", () => {
		store().add(row("t1"))
		store().add(row("job", { direction: "copy", status: "copying" }))

		logTransferFailure("t1", cancelled)
		logTransferFailure("unknown", failed)
		logTransferFailure("job", failed)

		expect(log.warn).not.toHaveBeenCalled()
	})

	it("is logged by settleTransferFailure for a failure, not for a cancel", () => {
		store().add(row("t1"))
		store().add(row("t2"))

		settleTransferFailure(store(), "t1", cancelled)

		expect(log.warn).not.toHaveBeenCalled()

		settleTransferFailure(store(), "t2", failed)

		expect(warnings()).toEqual([expect.stringMatching(/^failed id=t2 dir=upload size=1000 done=0 /u)])
	})

	it("sums repeats of one kind past the first ten of a window into one line", () => {
		for (let i = 0; i < 25; i++) {
			store().add(row(`t${String(i)}`))
			logTransferFailure(`t${String(i)}`, failed)
		}

		store().add(row("other"))
		logTransferFailure("other", { species: "sdk", kind: "Server", label: "x", message: "boom", serverCode: "internal" })

		const failures = (): string[] => warnings().filter(line => line.startsWith("failed"))

		expect(failures()).toHaveLength(11)

		vi.advanceTimersByTime(FAILURE_WINDOW_MS)

		expect(failures()).toHaveLength(12)
		expect(failures()[11]).toBe("failed +15 more err=Reqwest")
	})
})

describe("sustained failures", () => {
	it("halve the lines of each window that follows a saturated one, down to one, and recover after a quiet window", () => {
		const failures = (): string[] => warnings().filter(line => line.startsWith("failed"))
		let next = 0

		function failFor(seconds: number): void {
			for (let i = 0; i < seconds; i++) {
				const id = `t${String(next++)}`

				store().add(row(id))
				logTransferFailure(id, failed)
				vi.advanceTimersByTime(1000)
			}
		}

		failFor(600)

		const own = failures().filter(line => !line.startsWith("failed +"))

		// 10, 5, 2, then 1 a window, plus one summed line a window.
		expect(own).toHaveLength(10 + 5 + 2 + 7)
		expect(failures().length).toBeLessThan(40)

		vi.advanceTimersByTime(FAILURE_WINDOW_MS * 2)
		vi.mocked(log.warn).mockClear()
		failFor(30)

		expect(failures()).toHaveLength(10)
	})
})

describe("logNativeTransferFailure", () => {
	it("logs the code and kind only, never the host's message", () => {
		store().applyNativeChange({ add: [{ ...row("n1", { direction: "download" }), paused: false, native: true }] })

		logNativeTransferFailure("n1", false, {
			code: "timeout",
			kind: "Reqwest",
			message: "request for url (https://x/y?k=1) at /Users/me/a.txt"
		})
		logNativeTransferFailure("n1", true, { code: "localFull" })

		expect(warnings()).toEqual([
			"failed id=n1 dir=download size=1000 done=0 ms=0 idle=0 vis=visible online=true reach=online/true active=1 preset=balanced err=code=timeout kind=Reqwest",
			"partial id=n1 dir=download size=1000 done=0 ms=0 idle=0 vis=visible online=true reach=online/true active=1 preset=balanced err=code=localFull"
		])
	})
})

describe("the shared check", () => {
	it("runs only while an upload or download is active", () => {
		expect(vi.getTimerCount()).toBe(0)

		store().add(row("t1"))

		expect(vi.getTimerCount()).toBe(1)

		store().settle("t1", "done")

		expect(vi.getTimerCount()).toBe(0)
	})

	it("runs for the desktop app's native rows", () => {
		store().applyNativeChange({ add: [{ ...row("n1"), paused: false, native: true }] })

		expect(vi.getTimerCount()).toBe(1)

		store().applyNativeChange({ settle: { id: "n1", status: "done" } })

		expect(vi.getTimerCount()).toBe(0)
	})

	it("does not start for a drive job alone", () => {
		store().add(row("job", { direction: "copy", status: "copying" }))

		expect(vi.getTimerCount()).toBe(0)
	})

	it("warns once per stalled transfer and notes when it moves again", () => {
		store().add(row("t1"))
		store().setProgress("t1", 100)

		ticks(4)

		expect(warnings()).toEqual(["stalled id=t1 dir=upload size=1000 bytes=100 ms=60000"])

		ticks(4)

		expect(warnings()).toHaveLength(1)

		store().setProgress("t1", 200)
		ticks(1)

		expect(infos()).toEqual([expect.stringMatching(/^moving again id=t1 stalled=\d+$/u)])
	})

	it("logs the SDK's network state in place of a stall", () => {
		store().add(row("t1"))
		store().setProgress("t1", 100)
		store().setProgressMany({}, { t1: "waitingForNetwork" })

		ticks(4)

		expect(warnings()).toEqual(["waitingForNetwork id=t1 dir=upload size=1000 bytes=100 ms=60000"])

		// A row already logged as held logs each change of its state at the next check.
		store().setProgressMany({}, { t1: "retrying" })
		ticks(1)
		store().setProgressMany({}, { t1: null })
		ticks(1)

		expect(warnings()).toEqual([
			"waitingForNetwork id=t1 dir=upload size=1000 bytes=100 ms=60000",
			"retrying id=t1 dir=upload size=1000 bytes=100",
			"resumed id=t1 dir=upload size=1000 bytes=100"
		])
	})

	it("does not flap on a slow link that reports a chunk every 90 s", () => {
		store().add(row("t1", { size: 1_000_000 }))

		for (let chunk = 1; chunk <= 20; chunk++) {
			store().setProgress("t1", chunk * 1000)
			ticks(6)
		}

		expect(warnings()).toHaveLength(1)
		expect(infos()).toHaveLength(1)
	})

	it("reports a second, real stall after a recovery, once it lasts the longer threshold", () => {
		store().add(row("t1"))
		store().setProgress("t1", 100)
		ticks(4)
		store().setProgress("t1", 200)
		ticks(1)

		expect(infos()).toHaveLength(1)

		// The final hang, from the last byte: one check has already passed since.
		ticks(REARMED_STALL_MS / DIAGNOSTICS_TICK_MS - 2)

		expect(warnings()).toHaveLength(1)

		ticks(1)

		expect(warnings()).toEqual([
			"stalled id=t1 dir=upload size=1000 bytes=100 ms=60000",
			`stalled id=t1 dir=upload size=1000 bytes=200 ms=${String(REARMED_STALL_MS)}`
		])
	})

	it("forgets a settled row, so the same id starts afresh", () => {
		store().add(row("keep"))
		store().setPaused("keep", true)
		store().add(row("t1"))
		store().setProgress("t1", 100)
		ticks(4)
		store().settle("t1", "error")
		store().remove("t1")
		ticks(1)
		store().add(row("t1"))
		store().setProgress("t1", 100)
		ticks(5)

		expect(warnings().filter(line => line.startsWith("stalled id=t1"))).toHaveLength(2)
	})

	it("does not count a paused transfer as stalled", () => {
		store().add(row("t1"))
		store().setProgress("t1", 100)
		store().setPaused("t1", true)

		ticks(8)

		expect(log.warn).not.toHaveBeenCalled()
	})

	it("does not report a queue that waited on a long pause, once it resumes", () => {
		store().add(row("q1"))
		store().add(row("q2"))
		store().setPausedMany(new Set(["q1", "q2"]), true)
		ticks(20)
		store().setPausedMany(new Set(["q1", "q2"]), false)
		ticks(3)

		expect(log.warn).not.toHaveBeenCalled()
	})

	it("does not let one row that stays paused hide a queue that never starts", () => {
		store().add(row("paused"))
		store().add(row("q1"))
		store().setPaused("paused", true)
		ticks(1)

		ticks(STALL_MS / DIAGNOSTICS_TICK_MS)

		expect(warnings()).toEqual([expect.stringMatching(/^none started queued=1 ms=\d+$/u)])
	})

	it("does not count a queued transfer as stalled while another moves", () => {
		store().add(row("moving"))
		store().add(row("queued"))

		for (let i = 1; i <= 8; i++) {
			store().setProgress("moving", i * 10)
			ticks(1)
		}

		expect(log.warn).not.toHaveBeenCalled()
	})

	it("caps the stall lines of one check", () => {
		for (let i = 0; i < 8; i++) {
			store().add(row(`t${String(i)}`))
			store().setProgress(`t${String(i)}`, 100)
		}

		ticks(4)

		expect(warnings()).toHaveLength(6)
		expect(warnings()[5]).toBe("stalled +3 more")
	})

	it("never counts a queued transfer as stalled, however long the others take to finish", () => {
		store().add(row("finishing"))
		store().setProgress("finishing", 1000)
		store().add(row("queued"))

		ticks(40)

		expect(warnings()).toEqual(["finalizing id=finishing dir=upload size=1000 bytes=1000 ms=60000"])
	})

	it("notes once when nothing in the queue has started, until something moves", () => {
		store().add(row("q1"))
		store().add(row("q2"))

		ticks(12)

		expect(warnings()).toEqual([expect.stringMatching(/^none started queued=2 ms=\d+$/u)])

		store().setProgress("q1", 10)
		ticks(1)

		expect(warnings()).toHaveLength(1)
	})

	it("does not report a queue of small files that drains between checks", () => {
		for (let i = 0; i < 200; i++) {
			store().add(row(`q${String(i)}`))
		}

		for (let i = 0; i < 40; i++) {
			vi.advanceTimersByTime(5000)
			store().settle(`q${String(i)}`, "done")
		}

		expect(log.warn).not.toHaveBeenCalled()
	})

	it("does not report rows with nothing to measure yet: empty files, a zip walking its tree, a scanning run", () => {
		store().startUploadBatch({ id: "run", parentUuid: null, directoryName: "empty" }, { files: 10, bytes: 0 })
		store().startUploadBatch({ id: "scan", parentUuid: null, directoryName: "big" }, { files: 0, bytes: 0 }, { scanning: true })
		store().add(row("zip", { direction: "download", size: 0 }))

		for (let i = 0; i < 10; i++) {
			store().startRunFile({ id: `f${String(i)}`, batchId: "run", size: 0, counted: 0 })
			ticks(1)
			store().settleRunFile(`f${String(i)}`, "done")
		}

		expect(log.warn).not.toHaveBeenCalled()
	})

	it("treats a retried write going back to 0 as started, never as recovered or queued", () => {
		store().add(row("t1"))
		store().add(row("q1"))
		store().setProgress("t1", 500)
		ticks(4)
		store().setProgress("t1", 0)
		ticks(8)

		expect(warnings()).toEqual([
			"stalled id=t1 dir=upload size=1000 bytes=500 ms=60000",
			"stalled id=t1 dir=upload size=1000 bytes=0 ms=60000"
		])
		expect(infos()).toEqual([])
	})

	it("notes a check that ran far later than due, as after a sleep, and nothing else", () => {
		for (let i = 0; i < 3; i++) {
			store().add(row(`t${String(i)}`))
			store().setProgress(`t${String(i)}`, 100)
		}

		ticks(1)

		// The clock jumps while the timer does not fire; afterwards the transfers move again.
		vi.setSystemTime(Date.now() + 120_000)
		ticks(1)

		for (let i = 0; i < 3; i++) {
			store().setProgress(`t${String(i)}`, 200)
		}

		ticks(1)

		expect(warnings()).toEqual(["timer late gap=135000 vis=visible active=3"])
		expect(infos()).toEqual([])
	})

	it("caps the recovery lines of one check", () => {
		for (let i = 0; i < 8; i++) {
			store().add(row(`t${String(i)}`))
			store().setProgress(`t${String(i)}`, 100)
		}

		ticks(4)

		for (let i = 0; i < 8; i++) {
			store().setProgress(`t${String(i)}`, 200)
		}

		ticks(1)

		expect(infos()).toHaveLength(6)
		expect(infos()[5]).toBe("moving again +3 more")
	})

	it("allows a hidden tab its minute-aligned timers", () => {
		store().add(row("t1"))
		vi.stubGlobal("document", { visibilityState: "hidden" })

		vi.setSystemTime(Date.now() + 45_000)
		ticks(1)

		expect(warnings().filter(line => line.startsWith("timer late"))).toEqual([])
	})

	it("judges a gap that began hidden as a hidden tab's, after it became visible", () => {
		store().add(row("t1"))
		store().setProgress("t1", 1)
		vi.stubGlobal("document", { visibilityState: "hidden" })
		ticks(1)
		vi.setSystemTime(Date.now() + 60_000)
		vi.stubGlobal("document", { visibilityState: "visible" })
		ticks(1)

		expect(warnings().filter(line => line.startsWith("timer late"))).toEqual([])
	})
})

describe("the store's last-moved times", () => {
	it("are dropped with a run's row however it goes: discarded, or cancelled while scanning", async () => {
		const { rowMovedAt } = await import("@/features/transfers/store/useTransfersStore")

		for (const [id, scanning] of [
			["discarded", false],
			["scanning", true]
		] as const) {
			store().startUploadBatch({ id, parentUuid: null, directoryName: id }, { files: 1, bytes: 10 }, { scanning })
			store().startRunFile({ id: `${id}-f`, batchId: id, size: 10, counted: 10 })
			store().setProgressMany({ [`${id}-f`]: 5 })

			expect(rowMovedAt(id)).toBe(Date.now())
		}

		store().discardUploadBatches(new Set(["discarded"]))
		store().cancelUploadBatches(new Set(["scanning"]))

		expect(rowMovedAt("discarded")).toBeUndefined()
		expect(rowMovedAt("scanning")).toBeUndefined()
	})
})
