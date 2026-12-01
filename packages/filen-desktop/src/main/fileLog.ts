import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs"
import { mkdir, readFile, stat } from "node:fs/promises"
import path from "node:path"
import { errorCode } from "./atomicFile.ts"
import { redact } from "./redact.ts"

// The shell's own log: two files at most, each at most this size. When the current one would outgrow it, it becomes
// the previous one (replacing the older) and a new one starts.
export const LOG_FILE_MAX_BYTES = 1024 * 1024
// A longer line is cut, so one message can never take a file's whole budget.
export const LOG_LINE_MAX_LENGTH = 4096

export type LogLevel = "info" | "warn" | "error"

export interface FileLog {
	write(level: LogLevel, message: string): void
	// Both files, oldest line first, once everything written so far is on disk.
	read(): Promise<string>
	// Writes what is pending now, blocking: for the last lines before the process ends, which a batch would lose.
	flushSync(): void
	// Writes what is pending and every later line at once, blocking: from the app's final quit pass on, where handlers
	// that run after it (electron-updater's install on quit) would otherwise lose their lines.
	syncFromNow(): void
	// Drops the lines not written yet and deletes the directory with `remove` (a sign-out); the next line starts a new
	// file. Rejects when it could not be deleted.
	clear(remove: (directory: string) => Promise<void>): Promise<void>
}

export function formatLogLine(at: Date, level: LogLevel, message: string): string {
	const line = `[${at.toISOString()}] ${level.toUpperCase()} ${redact(message).replaceAll(/\r?\n/g, " ")}`

	return `${line.length > LOG_LINE_MAX_LENGTH ? `${line.slice(0, LOG_LINE_MAX_LENGTH - 1)}…` : line}\n`
}

// Lines are batched and appended off the caller's path, one batch at a time. A failing disk never throws into the
// caller: the batch is dropped and the failure goes to the console.
export function createFileLog(directory: string, now: () => Date = () => new Date()): FileLog {
	const current = path.join(directory, "main.log")
	const previous = path.join(directory, "main.1.log")
	let size: number | null = null
	let pending = ""
	let tail: Promise<void> = Promise.resolve()
	let scheduled = false
	let sync = false

	// The pending lines as one batch, cut to the byte budget; null when there are none.
	function take(): Buffer | null {
		scheduled = false

		let data = Buffer.from(pending)

		pending = ""

		if (data.length === 0) {
			return null
		}

		// A burst larger than a file keeps its newest whole lines.
		if (data.length > LOG_FILE_MAX_BYTES) {
			data = data.subarray(data.length - LOG_FILE_MAX_BYTES)
			data = data.subarray(data.indexOf(0x0a) + 1)
		}

		return data
	}

	function failed(error: unknown): void {
		// The size is unknown after a failed write; the next batch re-reads it.
		size = null
		console.warn(`log write failed: ${errorCode(error)}`)
	}

	// The directory and the file's size are found off the caller's path once; the batch itself is taken and appended
	// (rotated when due) synchronously, so it never lands after lines a flushSync wrote meanwhile.
	async function flush(): Promise<void> {
		if (pending.length === 0) {
			scheduled = false

			return
		}

		if (size === null) {
			try {
				await mkdir(directory, { recursive: true, mode: 0o700 })

				const found = await stat(current).then(
					stats => stats.size,
					() => 0
				)

				// A flushSync meanwhile knows it better.
				size ??= found
			} catch (error) {
				take()
				failed(error)

				return
			}
		}

		flushSync()
	}

	function flushSync(): void {
		const data = take()

		if (data === null) {
			return
		}

		try {
			if (size === null) {
				mkdirSync(directory, { recursive: true, mode: 0o700 })
				size = statSync(current, { throwIfNoEntry: false })?.size ?? 0
			}

			if (size > 0 && size + data.length > LOG_FILE_MAX_BYTES) {
				renameSync(current, previous)
				size = 0
			}

			appendFileSync(current, data, { mode: 0o600 })
			size += data.length
		} catch (error) {
			failed(error)
		}
	}

	function enqueue(): Promise<void> {
		tail = tail.then(flush)

		return tail
	}

	async function readOptional(file: string): Promise<string> {
		try {
			return await readFile(file, "utf8")
		} catch (error) {
			if (errorCode(error) === "ENOENT") {
				return ""
			}

			throw error
		}
	}

	return {
		write: (level, message) => {
			pending += formatLogLine(now(), level, message)

			// Bounds what waits in memory while the disk is slow; flush trims it to the byte budget.
			if (pending.length > LOG_FILE_MAX_BYTES) {
				pending = pending.slice(pending.indexOf("\n", pending.length - LOG_FILE_MAX_BYTES) + 1)
			}

			if (sync) {
				flushSync()
			} else if (!scheduled) {
				scheduled = true
				setImmediate(() => {
					void enqueue()
				})
			}
		},
		read: async () => {
			await enqueue()

			return (await readOptional(previous)) + (await readOptional(current))
		},
		flushSync,
		syncFromNow: () => {
			sync = true
			flushSync()
		},
		clear: remove => {
			const cleared = tail.then(async () => {
				pending = ""
				size = null
				await remove(directory)
			})

			tail = cleared.catch(() => undefined)

			return cleared
		}
	}
}
