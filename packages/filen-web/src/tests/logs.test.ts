import { describe, expect, it, vi } from "vitest"
import { LOG_RING_MAX, consoleOnly, log, type LogEntry } from "@/lib/log"
import { ErrorWithDTO, plainErrorDTO } from "@/lib/sdk/errors"
import {
	collectLogs,
	formatLogEntry,
	formatLogEntries,
	logsExportFilename,
	logsExportText,
	mergeLogEntries
} from "@/features/settings/lib/logs"

// The global setup mocks this module; the ring buffer test needs the real one.
vi.unmock("@/lib/log")

function entry(overrides: Partial<LogEntry> = {}): LogEntry {
	return { t: Date.parse("2026-01-02T03:04:05.000Z"), level: "info", scope: "boot", msg: "ready", ...overrides }
}

describe("formatLogEntry", () => {
	it("formats as [ISO time] LEVEL [scope] message, level uppercased", () => {
		expect(formatLogEntry(entry())).toBe("[2026-01-02T03:04:05.000Z] INFO [boot] ready")
	})

	it("uppercases every level", () => {
		expect(formatLogEntry(entry({ level: "warn" }))).toContain("WARN")
		expect(formatLogEntry(entry({ level: "error" }))).toContain("ERROR")
		expect(formatLogEntry(entry({ level: "debug" }))).toContain("DEBUG")
	})
})

describe("formatLogEntries", () => {
	it("joins entries one per line, in the given order", () => {
		const first = entry({ msg: "first" })
		const second = entry({ msg: "second" })

		expect(formatLogEntries([first, second])).toBe(`${formatLogEntry(first)}\n${formatLogEntry(second)}`)
	})

	it("is an empty string for no entries", () => {
		expect(formatLogEntries([])).toBe("")
	})
})

describe("logsExportText", () => {
	it("opens with the build, the browser and the export time, then the entries", () => {
		const first = entry({ msg: "first" })
		const text = logsExportText([first], {
			build: "abc123",
			userAgent: "TestBrowser/1.0",
			exportedAt: new Date("2026-03-04T05:06:07.000Z")
		})

		expect(text).toBe(`Filen web abc123\nTestBrowser/1.0\nExported 2026-03-04T05:06:07.000Z\n\n${formatLogEntry(first)}`)
	})
})

describe("logsExportFilename", () => {
	it("is a .txt filename carrying a timestamp", () => {
		expect(logsExportFilename()).toMatch(/^filen-web-logs\.\d+\.txt$/)
	})
})

describe("log ring buffer", () => {
	it("keeps exactly LOG_RING_MAX entries, dropping the oldest", () => {
		const spy = vi.spyOn(console, "debug").mockImplementation(() => undefined)

		for (let i = 0; i < LOG_RING_MAX + 5; i++) {
			log.debug("ring", `entry ${i.toString()}`)
		}

		spy.mockRestore()

		const entries = log.dump()

		expect(entries).toHaveLength(LOG_RING_MAX)
		expect(entries[0]?.msg).toBe("entry 5")
		expect(entries.at(-1)?.msg).toBe(`entry ${(LOG_RING_MAX + 4).toString()}`)
	})
})

describe("mergeLogEntries", () => {
	it("orders page and worker entries by time and tags each worker entry's scope with its realm", () => {
		const page = [entry({ t: 10, scope: "drive", msg: "page first" }), entry({ t: 40, scope: "drive", msg: "page last" })]
		const merged = mergeLogEntries(page, [
			{ realm: "sdk-worker", entries: [entry({ t: 20, scope: "sdk.worker", msg: "listDir" })] },
			{ realm: "service-worker", entries: [entry({ t: 30, scope: "sw", msg: "stream failed" })] }
		])

		expect(merged.map(e => [e.t, e.scope, e.msg])).toEqual([
			[10, "drive", "page first"],
			[20, "sdk-worker/sdk.worker", "listDir"],
			[30, "service-worker/sw", "stream failed"],
			[40, "drive", "page last"]
		])
	})

	it("leaves the realm's own entries untouched", () => {
		const own = entry({ t: 5, scope: "db.worker" })

		mergeLogEntries([], [{ realm: "db-worker", entries: [own] }])

		expect(own.scope).toBe("db.worker")
	})
})

describe("the page's copies of the service worker's lines", () => {
	it("are dropped where the worker's ring still holds the same line, and kept where it no longer does (a restart)", () => {
		const page = [
			entry({ t: 1_000, scope: "sw-worker", msg: "not found id=0a1b2c3d entry=none" }),
			entry({ t: 2_000, scope: "sw-worker", msg: "sw started id=9f8e7d6c" }),
			// The same text far from the worker's entry: another occurrence, kept.
			entry({ t: 60_000, scope: "sw-worker", msg: "not found id=0a1b2c3d entry=none" }),
			entry({ t: 1_000, scope: "audio", msg: "not found id=0a1b2c3d entry=none" })
		]
		const merged = mergeLogEntries(
			page,
			[{ realm: "service-worker", entries: [entry({ t: 1_500, scope: "sw", msg: "not found id=0a1b2c3d entry=none" })] }],
			"service-worker"
		)

		expect(merged.map(e => [e.t, e.scope, e.msg])).toEqual([
			[1_000, "audio", "not found id=0a1b2c3d entry=none"],
			[1_500, "service-worker/sw", "not found id=0a1b2c3d entry=none"],
			[2_000, "sw-worker", "sw started id=9f8e7d6c"],
			[60_000, "sw-worker", "not found id=0a1b2c3d entry=none"]
		])
	})
})

describe("collectLogs", () => {
	it("pulls the SDK worker's and the db worker's rings and merges them with the page's", async () => {
		const merged = await collectLogs([entry({ t: 3, scope: "page" })], {
			sdk: { dumpLogs: () => Promise.resolve([entry({ t: 1, scope: "sdk.worker" })]) },
			storage: () => Promise.resolve({ api: { dumpLogs: () => Promise.resolve([entry({ t: 2, scope: "db.worker" })]) } })
		})

		expect(merged.map(e => e.scope)).toEqual(["sdk-worker/sdk.worker", "db-worker/db.worker", "page"])
	})

	it("keeps the page's entries when a worker cannot answer", async () => {
		const merged = await collectLogs([entry({ scope: "page" })], {
			sdk: { dumpLogs: () => Promise.reject(new Error("gone")) },
			storage: () => Promise.reject(new Error("no db leader after 10s"))
		})

		expect(merged.map(e => e.scope)).toEqual(["page"])
	})

	const noWorkers = {
		sdk: { dumpLogs: () => Promise.resolve([]) },
		storage: () => Promise.resolve({ api: { dumpLogs: () => Promise.resolve([]) } })
	}

	function stubController(postMessage: (message: unknown, transfer: MessagePort[]) => void): void {
		vi.stubGlobal("navigator", { serviceWorker: { controller: { postMessage } } })
	}

	it("merges the controlling service worker's ring, answered on the transferred port", async () => {
		stubController((message, [port]) => {
			expect(message).toEqual({ type: "FILEN_SW_DUMP_LOGS" })
			port?.postMessage([entry({ t: 1, scope: "sw" })])
		})

		try {
			const merged = await collectLogs([entry({ t: 2, scope: "page" })], noWorkers)

			expect(merged.map(e => e.scope)).toEqual(["service-worker/sw", "page"])
		} finally {
			vi.unstubAllGlobals()
		}
	})

	it("gives up on a silent service worker after the timeout and closes its port", async () => {
		vi.useFakeTimers()
		stubController(() => undefined)
		const close = vi.spyOn(MessagePort.prototype, "close")

		try {
			const pending = collectLogs([entry({ scope: "page" })], noWorkers)

			await vi.advanceTimersByTimeAsync(2_000)

			expect((await pending).map(e => e.scope)).toEqual(["page"])
			expect(close).toHaveBeenCalledTimes(1)
		} finally {
			close.mockRestore()
			vi.unstubAllGlobals()
			vi.useRealTimers()
		}
	})
})

describe("consoleOnly", () => {
	it("hands a value to the console but keeps it out of the ring", () => {
		const error = new Error("with stack")
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined)

		log.error("console-only-test", "uploadFile", "Reqwest: failed", consoleOnly(error))

		expect(log.dump().at(-1)).toMatchObject({ scope: "console-only-test", msg: "uploadFile Reqwest: failed" })
		expect(consoleError).toHaveBeenCalledWith("[console-only-test]", "uploadFile", "Reqwest: failed", error)
	})
})

describe("errors in the ring", () => {
	function logged(...args: unknown[]): string | undefined {
		const spy = vi.spyOn(console, "warn").mockImplementation(() => undefined)

		try {
			log.warn("errors-test", ...args)

			expect(spy).toHaveBeenCalledWith("[errors-test]", ...args)
		} finally {
			spy.mockRestore()
		}

		return log.dump().at(-1)?.msg
	}

	// The wasm surface the SDK's error has: not an Error, its data behind accessors of the prototype.
	const sdkErrorPrototype = {
		get kind() {
			return "Reqwest"
		},
		get message() {
			return "request failed"
		},
		server_message: () => undefined
	}

	function liveSdkError(): object {
		return Object.assign(Object.create(sdkErrorPrototype) as object, { __wbg_ptr: 1234 })
	}

	it("keep their name and message", () => {
		expect(logged("failed", new TypeError("boom"))).toBe("failed TypeError: boom")
		expect(logged("failed", new Error("boom"))).toBe("failed plain: boom")
		expect(logged("failed", new DOMException("full", "QuotaExceededError"))).toBe("failed QuotaExceededError: full")
	})

	it("keep them inside a logged object", () => {
		expect(logged("failed", { key: "a", error: new TypeError("boom") })).toBe('failed {"key":"a","error":"TypeError: boom"}')
	})

	it("read the DTO an Error carries", () => {
		expect(logged(new ErrorWithDTO({ ...plainErrorDTO("gone", "DownloadGone"), serverCode: "file_not_found" }))).toBe(
			"DownloadGone: gone [server file_not_found]"
		)
	})

	it("keep the refusal an Error carries beside its message", () => {
		const refused = (message: string, fields: object): Error => Object.assign(new Error(message), fields)

		expect(logged({ error: refused("slide", { reason: "notFound" }) })).toBe('{"error":"plain: slide [notFound]"}')
		expect(logged(refused("not a zip", { code: "truncated" }))).toBe("plain: not a zip [truncated]")
		expect(logged(refused("engine call", { failure: "password" }))).toBe("plain: engine call [password]")
		expect(logged(refused("closed", { reason: "closed" }))).toBe("plain: closed")
		expect(logged(refused("boom", { reason: { name: "a.pdf" } }))).toBe("plain: boom")
		expect(logged(refused("boom", { reason: "/Users/someone/taxes.pdf" }))).toBe("plain: boom [[path]]")
	})

	it("keep an Error's own numeric code, but not the legacy number of a DOMException", () => {
		const coded = (message: string, code: number | undefined): Error => Object.assign(new Error(message), { code })

		expect(logged(coded("video element errored", 2))).toBe("plain: video element errored [code 2]")
		expect(logged({ error: coded("2 of 3 failed", 2) })).toBe('{"error":"plain: 2 of 3 failed [code 2]"}')
		expect(logged(coded("boom", undefined))).toBe("plain: boom")
		expect(new DOMException("stopped", "AbortError")).toHaveProperty("code", 20)
		expect(logged(new DOMException("stopped", "AbortError"))).toBe("AbortError: stopped")
	})

	it("read a live SDK error, which is no Error", () => {
		expect(logged(liveSdkError())).toBe("Reqwest: request failed")
		expect(logged({ error: liveSdkError() })).toBe('{"error":"Reqwest: request failed"}')
	})

	it("are redacted", () => {
		expect(logged(new Error("cannot open /Users/someone/taxes.pdf"))).toBe("plain: cannot open [path]")
	})

	it("leave a plain DTO and other values as they were", () => {
		const dto = plainErrorDTO("boom", "TypeError")

		expect(logged(dto, { size: 1n }, undefined)).toBe(`${JSON.stringify(dto)} {"size":"1n"} undefined`)
	})

	it("never make logging throw", () => {
		const error = new Error("boom")

		Object.defineProperty(error, "message", {
			get: () => {
				throw new Error("unreadable")
			}
		})

		expect(() => logged({ error })).not.toThrow()
		expect(() => logged(error)).not.toThrow()
	})
})
