import { existsSync, readFileSync, statSync } from "node:fs"
import { mkdir, mkdtemp, open, readdir, rename, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createFileLog, formatLogLine, LOG_FILE_MAX_BYTES, LOG_LINE_MAX_LENGTH } from "../main/fileLog.ts"

const AT = new Date("2026-10-26T12:00:00.000Z")
const line = (text: string) => `[2026-10-26T12:00:00.000Z] INFO ${text}\n`
// Windows has no POSIX permission bits.
const posix = process.platform !== "win32"

describe("formatLogLine", () => {
	it("stamps, levels, redacts and keeps each entry on one bounded line", () => {
		expect(formatLogLine(AT, "warn", 'a\nb {"apiKey":"x"}')).toBe('[2026-10-26T12:00:00.000Z] WARN a b {"apiKey":[redacted]}\n')
		expect(formatLogLine(AT, "info", "x".repeat(LOG_LINE_MAX_LENGTH * 2)).length).toBe(LOG_LINE_MAX_LENGTH + 1)
	})
})

describe("createFileLog", () => {
	let directory = ""

	beforeEach(async () => {
		directory = await mkdtemp(path.join(os.tmpdir(), "filen-log-"))
	})

	afterEach(async () => {
		await rm(directory, { recursive: true, force: true })
	})

	it("appends lines owner-only and reads them back in order", async () => {
		const log = createFileLog(path.join(directory, "logs"), () => AT)

		log.write("info", "one")
		log.write("warn", "two")

		expect(await log.read()).toBe("[2026-10-26T12:00:00.000Z] INFO one\n[2026-10-26T12:00:00.000Z] WARN two\n")

		if (posix) {
			expect((await stat(path.join(directory, "logs", "main.log"))).mode & 0o777).toBe(0o600)
		}
	})

	it("writes pending lines at once on flushSync, in order after what was flushed before", async () => {
		const log = createFileLog(path.join(directory, "logs"), () => AT)
		const file = path.join(directory, "logs", "main.log")

		log.write("info", "one")
		await log.read()
		log.write("info", "two")
		log.flushSync()

		expect(readFileSync(file, "utf8")).toBe("[2026-10-26T12:00:00.000Z] INFO one\n[2026-10-26T12:00:00.000Z] INFO two\n")
		expect(await log.read()).toBe(readFileSync(file, "utf8"))
	})

	it("keeps a batch whose first write is still finding the file in order with a flushSync meanwhile", async () => {
		const log = createFileLog(path.join(directory, "logs"), () => AT)

		log.write("info", "one")
		// The batch's write has started and waits for the directory.
		await new Promise(resolve => setImmediate(resolve))
		log.write("info", "two")
		log.flushSync()

		expect(await log.read()).toBe("[2026-10-26T12:00:00.000Z] INFO one\n[2026-10-26T12:00:00.000Z] INFO two\n")
	})

	it("appends a batch whose write has not started on a flushSync, and skips its own write", async () => {
		const gate = Promise.withResolvers<void>()
		const opening = Promise.withResolvers<void>()
		const log = createFileLog(path.join(directory, "logs"), () => AT, {
			open: async (...args: Parameters<typeof open>) => {
				opening.resolve()
				await gate.promise

				return open(...args)
			}
		})

		log.write("info", "one")
		log.flushSync()
		log.write("info", "two")
		await opening.promise
		log.flushSync()
		log.write("info", "three")
		log.flushSync()
		gate.resolve()

		expect(await log.read()).toBe(line("one") + line("two") + line("three"))
	})

	it("leaves a batch whose write started to land on its own, once", async () => {
		const gate = Promise.withResolvers<void>()
		const writing = Promise.withResolvers<void>()
		const log = createFileLog(path.join(directory, "logs"), () => AT, {
			open: async (...args: Parameters<typeof open>) => {
				const handle = await open(...args)
				const write = handle.write.bind(handle)

				return Object.assign(handle, {
					write: async (...written: Parameters<typeof write>) => {
						writing.resolve()
						await gate.promise

						return write(...written)
					}
				})
			}
		})

		log.write("info", "one")
		log.flushSync()
		log.write("info", "two")
		await writing.promise
		log.write("info", "three")
		log.flushSync()
		gate.resolve()

		const text = await log.read()

		expect(text.startsWith(line("one"))).toBe(true)
		expect(text.split("\n").filter(entry => entry.endsWith(" two"))).toHaveLength(1)
		expect(text.split("\n").filter(entry => entry.endsWith(" three"))).toHaveLength(1)
		expect(text.length).toBe((line("one") + line("two") + line("three")).length)
	})

	it("keeps every line of two writers on one directory, untorn", async () => {
		const logs = path.join(directory, "logs")
		const primary = createFileLog(logs, () => AT)
		const second = createFileLog(logs, () => AT)

		primary.write("info", "primary one")
		await primary.read()
		second.write("info", "another instance quitting")
		second.flushSync()
		primary.write("info", "primary two")
		await primary.read()

		const text = readFileSync(path.join(logs, "main.log"), "utf8")

		expect(text).toBe(line("primary one") + line("another instance quitting") + line("primary two"))
		expect(text.includes("\0")).toBe(false)
	})

	it("starts the file again after it was deleted from outside, without padding", async () => {
		const logs = path.join(directory, "logs")
		const log = createFileLog(logs, () => AT)

		log.write("info", "one")
		await log.read()
		await rm(logs, { recursive: true, force: true })
		log.write("info", "two")
		await log.read()
		log.write("info", "three")
		log.flushSync()

		expect(readFileSync(path.join(logs, "main.log"), "utf8")).toBe(line("two") + line("three"))
	})

	it("writes nothing while the directory is being deleted, and the lines after into a new file", async () => {
		const logs = path.join(directory, "logs")
		const log = createFileLog(logs, () => AT)
		const removing = Promise.withResolvers<void>()
		const removed = Promise.withResolvers<void>()

		log.write("info", "before")
		await log.read()

		const cleared = log.clear(async target => {
			await rm(target, { recursive: true, force: true })
			removing.resolve()
			await removed.promise
		})

		await removing.promise
		log.write("info", "during")
		log.flushSync()
		expect(existsSync(logs)).toBe(false)
		removed.resolve()
		await cleared

		expect(await log.read()).toBe(line("during"))
	})

	it("backs off a refused rotation, caps the file and rotates once it is allowed", async () => {
		const logs = path.join(directory, "logs")
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)

		await mkdir(path.join(logs, "main.1.log", "held"), { recursive: true })
		await writeFile(path.join(logs, "main.log"), "x".repeat(LOG_FILE_MAX_BYTES - 10))

		const log = createFileLog(logs, () => AT)
		const message = "y".repeat(200)

		// Three megabytes logged while the rename is refused.
		for (let index = 0; index < (3 * LOG_FILE_MAX_BYTES) / 250; index++) {
			log.write("info", message)
			log.flushSync()
		}

		const refusals = warn.mock.calls.filter(([text]) => String(text).startsWith("log rotation refused")).length

		expect(refusals).toBeGreaterThan(0)
		expect(refusals).toBeLessThanOrEqual(3 * 8 + 1)
		// The cap, and the one line saying dropping started.
		const capped = readFileSync(path.join(logs, "main.log"), "utf8")

		expect(capped.length).toBeLessThanOrEqual(2 * LOG_FILE_MAX_BYTES + 200)
		expect(capped.match(/new lines are dropped until it can/g)).toHaveLength(1)
		expect(capped.trimEnd().endsWith("log: the file cannot be rotated; new lines are dropped until it can")).toBe(true)

		await rm(path.join(logs, "main.1.log"), { recursive: true })

		for (let index = 0; index < LOG_FILE_MAX_BYTES / 250; index++) {
			log.write("info", message)
			log.flushSync()
		}

		expect(statSync(path.join(logs, "main.1.log")).isFile()).toBe(true)
		expect(statSync(path.join(logs, "main.log")).size).toBeLessThanOrEqual(LOG_FILE_MAX_BYTES)

		// The first file after the rotation that ended the drop says how much went (it may have rotated again since).
		const after = readFileSync(path.join(logs, "main.1.log"), "utf8") + readFileSync(path.join(logs, "main.log"), "utf8")

		expect(after).toMatch(/WARN log: \d+ bytes were dropped while the file could not be rotated\n/)
		warn.mockRestore()
	})

	it("ends a drop when another writer rotated, and marks the next drop again", async () => {
		const logs = path.join(directory, "logs")
		const held = path.join(logs, "main.1.log", "held")
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
		const message = "y".repeat(200)
		const fill = async (bytes: number) => {
			for (let index = 0; index < bytes / 250; index++) {
				log.write("info", message)
				log.flushSync()
			}
		}

		await mkdir(held, { recursive: true })
		await writeFile(path.join(logs, "main.log"), "x".repeat(2 * LOG_FILE_MAX_BYTES))

		const log = createFileLog(logs, () => AT)

		await fill(LOG_FILE_MAX_BYTES / 2)
		expect(readFileSync(path.join(logs, "main.log"), "utf8").match(/new lines are dropped until it can/g)).toHaveLength(1)

		// Another writer rotates: main.log is fresh and small, our own rename never ran.
		await rm(path.join(logs, "main.1.log"), { recursive: true })
		await rename(path.join(logs, "main.log"), path.join(logs, "main.1.log"))
		await writeFile(path.join(logs, "main.log"), line("another instance"))
		await fill(LOG_FILE_MAX_BYTES / 2)

		const fresh = readFileSync(path.join(logs, "main.log"), "utf8")

		expect(fresh.startsWith(line("another instance"))).toBe(true)
		expect(fresh.slice(line("another instance").length)).toMatch(
			/^\S+ WARN log: \d+ bytes were dropped while the file could not be rotated\n/
		)

		// A second drop gets its own start line.
		await rm(path.join(logs, "main.1.log"))
		await mkdir(held, { recursive: true })
		await writeFile(path.join(logs, "main.log"), "x".repeat(2 * LOG_FILE_MAX_BYTES))
		// Enough for this writer's own count to reach the limit, where it reads the size and tries to rotate.
		await fill(LOG_FILE_MAX_BYTES)
		expect(readFileSync(path.join(logs, "main.log"), "utf8").match(/new lines are dropped until it can/g)).toHaveLength(1)
		warn.mockRestore()
	})

	it.each(["flushSync", "batch"] as const)(
		"reads the size again before rotating (%s), so another instance's fresh file is never moved over the previous one",
		async via => {
			const logs = path.join(directory, "logs")

			await mkdir(logs, { recursive: true })
			await writeFile(path.join(logs, "main.log"), `${"x".repeat(LOG_FILE_MAX_BYTES - 300)}\n`)

			const primary = createFileLog(logs, () => AT)

			primary.write("info", "primary one")
			await primary.read()

			// A second instance rotates the full file and starts a fresh one.
			const second = createFileLog(logs, () => AT)

			second.write("info", "y".repeat(400))
			second.flushSync()
			expect(statSync(path.join(logs, "main.1.log")).size).toBeGreaterThan(LOG_FILE_MAX_BYTES - 300)

			// The primary still believes the file is nearly full.
			primary.write("info", "z".repeat(400))

			if (via === "flushSync") {
				primary.flushSync()
			} else {
				await primary.read()
			}

			primary.write("info", "z".repeat(400))
			await primary.read()

			const previousLog = readFileSync(path.join(logs, "main.1.log"), "utf8")
			const currentLog = readFileSync(path.join(logs, "main.log"), "utf8")

			expect(previousLog.startsWith("x")).toBe(true)
			expect(previousLog).toContain(line("primary one"))
			expect(currentLog.startsWith(line("y".repeat(400)))).toBe(true)
			expect(currentLog.split("\n").filter(entry => entry.endsWith("z".repeat(400)))).toHaveLength(2)
		}
	)

	it("writes every line at once after syncFromNow, before the next tick", () => {
		const log = createFileLog(path.join(directory, "logs"), () => AT)
		const file = path.join(directory, "logs", "main.log")

		log.write("info", "batched")
		log.syncFromNow()
		expect(readFileSync(file, "utf8")).toBe("[2026-10-26T12:00:00.000Z] INFO batched\n")

		log.write("warn", "late")
		expect(readFileSync(file, "utf8")).toBe("[2026-10-26T12:00:00.000Z] INFO batched\n[2026-10-26T12:00:00.000Z] WARN late\n")
	})

	it("creates the directory owner-only on a flushSync before any batch", () => {
		const log = createFileLog(path.join(directory, "logs"), () => AT)

		log.write("warn", "first")
		log.flushSync()

		expect(readFileSync(path.join(directory, "logs", "main.log"), "utf8")).toBe("[2026-10-26T12:00:00.000Z] WARN first\n")

		if (posix) {
			expect(statSync(path.join(directory, "logs", "main.log")).mode & 0o777).toBe(0o600)
			expect(statSync(path.join(directory, "logs")).mode & 0o777).toBe(0o700)
		}
	})

	it("rotates into at most two files, each within the size bound, keeping the newest lines", async () => {
		const log = createFileLog(directory, () => AT)
		const message = "x".repeat(1000)
		const lines = Math.ceil((LOG_FILE_MAX_BYTES * 3) / message.length)

		for (let index = 0; index < lines; index++) {
			log.write("info", `${String(index)} ${message}`)
			// Flushed in several batches, as a running app would.
			if (index % 200 === 0) {
				await log.read()
			}
		}

		const content = await log.read()

		expect((await readdir(directory)).sort()).toEqual(["main.1.log", "main.log"])

		for (const file of ["main.1.log", "main.log"]) {
			expect((await stat(path.join(directory, file))).size).toBeLessThanOrEqual(LOG_FILE_MAX_BYTES)
		}

		expect(content.endsWith(`] INFO ${String(lines - 1)} ${message}\n`)).toBe(true)
		expect(content).not.toContain("] INFO 0 ")
	})

	it("keeps a burst larger than a file within the bound", async () => {
		const log = createFileLog(directory, () => AT)

		for (let index = 0; index < 3000; index++) {
			log.write("info", `${String(index)} ${"y".repeat(1000)}`)
		}

		await log.read()
		expect((await stat(path.join(directory, "main.log"))).size).toBeLessThanOrEqual(LOG_FILE_MAX_BYTES)
	})

	it("clears the directory with the lines not written yet, and starts a new file after", async () => {
		const logs = path.join(directory, "logs")
		const log = createFileLog(logs, () => AT)

		log.write("info", "before")
		await log.read()
		await writeFile(path.join(logs, "rclone.log"), "rclone\n")
		log.write("info", "dropped")
		await log.clear(target => rm(target, { recursive: true, force: true }))

		expect(existsSync(logs)).toBe(false)

		log.write("info", "after")
		expect(await log.read()).toBe("[2026-10-26T12:00:00.000Z] INFO after\n")
		expect(await readdir(logs)).toEqual(["main.log"])
	})

	it("rejects a clear that failed, and keeps logging", async () => {
		const log = createFileLog(path.join(directory, "logs"), () => AT)

		await expect(log.clear(() => Promise.reject(Object.assign(new Error("busy"), { code: "EBUSY" })))).rejects.toThrow("busy")

		log.write("info", "still")
		expect(await log.read()).toBe("[2026-10-26T12:00:00.000Z] INFO still\n")
	})
})
