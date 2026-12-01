import { closeSync, mkdirSync, openSync, renameSync, statSync, writeSync } from "node:fs"
import { mkdir, open, readFile, rename, stat } from "node:fs/promises"
import path from "node:path"
import { errorCode } from "./atomicFile.ts"
import { redact } from "./redact.ts"

// The shell's own log: two files at most, each at most this size. When the current one would outgrow it, it becomes
// the previous one (replacing the older) and a new one starts.
export const LOG_FILE_MAX_BYTES = 1024 * 1024
// A longer line is cut, so one message can never take a file's whole budget.
export const LOG_LINE_MAX_LENGTH = 4096
// A rotation the OS refused (another process holds a file without delete sharing, as an indexer or a viewer may) is
// tried again only after this many more bytes were logged, and past LOG_FILE_REFUSED_CAP_BYTES new lines are dropped
// until one succeeds.
const ROTATE_RETRY_BYTES = LOG_FILE_MAX_BYTES / 8
const LOG_FILE_REFUSED_CAP_BYTES = 2 * LOG_FILE_MAX_BYTES

export type LogLevel = "info" | "warn" | "error"

// The thread pool's file operations a batch uses; tests hold them to reach each point of a write.
export interface FileLogIo {
	open: typeof open
}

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

// Lines are batched and appended off the caller's path, one batch at a time, always in append mode, so other writers
// (a second instance quitting at once, a test harness) and a deleted file never tear or pad it. A failing disk never
// throws into the caller: the batch is dropped and the failure goes to the console.
export function createFileLog(directory: string, now: () => Date = () => new Date(), io: FileLogIo = { open }): FileLog {
	const current = path.join(directory, "main.log")
	const previous = path.join(directory, "main.1.log")
	// The current file's size as last known: decides rotation only, re-read from each batch's open handle.
	let size: number | null = null
	let pending = ""
	let tail: Promise<void> = Promise.resolve()
	let scheduled = false
	let sync = false
	// The directory is being deleted (clear): nothing is written, so nothing recreates it meanwhile.
	let clearing = false
	// After a refused rotation: how many more bytes (written or dropped) pass before it is tried again.
	let rotateRetryIn = 0
	// The async flush's rotation rename is on the thread pool.
	let renaming = false
	// Bytes dropped past the cap since the last rotation; the file says when dropping starts and, once a rotation
	// succeeds, how much went.
	let dropped = 0
	// The batch taken by the async flush, until its write starts (then a flushSync leaves it to land on its own) or a
	// flushSync appends it instead.
	let inFlight: { data: Buffer; started: boolean; admitted: boolean } | null = null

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

	// What `length` more bytes need: written to the current file, a rotation first, or dropped (a refused rotation
	// is retried only after ROTATE_RETRY_BYTES more, and past the cap nothing more is written until one succeeds).
	function plan(length: number): "write" | "rotate" | "drop" {
		const known = size ?? 0

		if (known === 0 || known + length <= LOG_FILE_MAX_BYTES) {
			return "write"
		}

		if (rotateRetryIn > 0) {
			rotateRetryIn = Math.max(0, rotateRetryIn - length)

			return known + length <= LOG_FILE_REFUSED_CAP_BYTES ? "write" : "drop"
		}

		return "rotate"
	}

	// After a rotation's rename (error null: done): whether `length` bytes are written now.
	function rotated(error: unknown, length: number): boolean {
		// A missing file needs no rotation.
		if (error === null || errorCode(error) === "ENOENT") {
			size = 0
			rotateRetryIn = 0

			return true
		}

		const known = size ?? 0

		rotateRetryIn = ROTATE_RETRY_BYTES
		console.warn(`log rotation refused: ${errorCode(error)}`)

		return known + length <= LOG_FILE_REFUSED_CAP_BYTES
	}

	function line(message: string): Buffer {
		return Buffer.from(formatLogLine(now(), "warn", message))
	}

	// What goes to the file for `data` once its rotation was decided: the data, a marker instead when dropping starts,
	// or nothing while it goes on; after a rotation that ended a drop, the data behind a line saying how much went.
	function admitted(data: Buffer, fits: boolean): Buffer | null {
		if (!fits) {
			dropped += data.length

			return dropped === data.length ? line("log: the file cannot be rotated; new lines are dropped until it can") : null
		}

		// Back under the limit, by this writer's rotation or another's: the drop ended.
		if (dropped > 0 && (size ?? 0) < LOG_FILE_MAX_BYTES) {
			const notice = line(`log: ${String(dropped)} bytes were dropped while the file could not be rotated`)

			dropped = 0

			return Buffer.concat([notice, data])
		}

		return data
	}

	// The rotation's rename moves whatever main.log is now: its size is read again first, so a stale one never moves
	// another writer's fresh file (a second instance rotated meanwhile) over main.1.log.
	function admitSync(data: Buffer): Buffer | null {
		let next = plan(data.length)

		if (next === "rotate" && !renaming) {
			size = statSync(current, { throwIfNoEntry: false })?.size ?? 0
			next = plan(data.length)
		}

		// While the async flush's rename runs, a second one would move these lines over the previous file.
		if (next !== "rotate" || renaming) {
			return admitted(data, next !== "drop")
		}

		try {
			renameSync(current, previous)

			return admitted(data, rotated(null, data.length))
		} catch (error) {
			return admitted(data, rotated(error, data.length))
		}
	}

	function appendSync(data: Buffer): void {
		let fd: number

		try {
			fd = openSync(current, "a", 0o600)
		} catch (error) {
			if (errorCode(error) !== "ENOENT") {
				throw error
			}

			// The directory went (deleted from outside): made again.
			mkdirSync(directory, { recursive: true, mode: 0o700 })
			fd = openSync(current, "a", 0o600)
		}

		try {
			for (let offset = 0; offset < data.length;) {
				const written = writeSync(fd, data, offset, data.length - offset)

				if (written === 0) {
					throw Object.assign(new Error("nothing written"), { code: "ESHORTWRITE" })
				}

				offset += written
			}

			size = (size ?? 0) + data.length
		} finally {
			closeSync(fd)
		}
	}

	async function flush(): Promise<void> {
		if (pending.length === 0 || clearing) {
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

				size ??= found
			} catch (error) {
				take()
				failed(error)

				return
			}
		}

		const data = take()

		if (data === null) {
			return
		}

		const batch = { data, started: false, admitted: false }

		inFlight = batch

		try {
			const next = plan(data.length)
			let fits = next === "write"

			if (next === "rotate") {
				// Through the stat too: a flushSync meanwhile never rotates on its own.
				renaming = true

				try {
					// The rename moves whatever main.log is now: a stale size never moves another writer's fresh file
					// (a second instance rotated meanwhile) over main.1.log.
					size = await stat(current).then(
						stats => stats.size,
						() => 0
					)

					const again = plan(data.length)

					fits =
						again === "rotate"
							? await rename(current, previous).then(
									() => rotated(null, data.length),
									(error: unknown) => rotated(error, data.length)
								)
							: again === "write"
				} finally {
					renaming = false
				}
			}

			if (inFlight !== batch) {
				return
			}

			const out = admitted(data, fits)

			if (out === null) {
				inFlight = null

				return
			}

			batch.data = out
			batch.admitted = true

			const handle = await io.open(current, "a", 0o600).catch(async (error: unknown) => {
				if (errorCode(error) !== "ENOENT") {
					throw error
				}

				await mkdir(directory, { recursive: true, mode: 0o700 })

				return io.open(current, "a", 0o600)
			})

			try {
				// A flushSync appended it meanwhile.
				if (inFlight !== batch) {
					return
				}

				batch.started = true

				const written = batch.data

				for (let offset = 0; offset < written.length;) {
					const { bytesWritten } = await handle.write(written, offset, written.length - offset)

					if (bytesWritten === 0) {
						throw Object.assign(new Error("nothing written"), { code: "ESHORTWRITE" })
					}

					offset += bytesWritten
				}

				// Other writers' lines count too.
				size = (await handle.stat()).size
			} finally {
				await handle.close()
			}
		} catch (error) {
			if (inFlight === batch || batch.started) {
				failed(error)
			}
		} finally {
			if (inFlight === batch) {
				inFlight = null
			}
		}
	}

	function flushSync(): void {
		if (clearing) {
			return
		}

		// Appended here only while its write has not started; a started one lands on its own.
		const taken = inFlight !== null && !inFlight.started ? inFlight : null

		if (taken !== null) {
			inFlight = null
		}

		const data = take()

		if (taken === null && data === null) {
			return
		}

		try {
			if (size === null) {
				mkdirSync(directory, { recursive: true, mode: 0o700 })
				size = statSync(current, { throwIfNoEntry: false })?.size ?? 0
			}

			// A batch already admitted (its rotation decided, a marker or notice in it) is appended as it is.
			const takenOut = taken === null ? null : taken.admitted ? taken.data : admitSync(taken.data)

			if (takenOut !== null) {
				appendSync(takenOut)
			}

			const dataOut = data === null ? null : admitSync(data)

			if (dataOut !== null) {
				appendSync(dataOut)
			}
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
				clearing = true
				pending = ""
				size = null
				inFlight = null

				try {
					await remove(directory)
				} finally {
					clearing = false
				}
			})

			tail = cleared.catch(() => undefined)

			return cleared
		}
	}
}
