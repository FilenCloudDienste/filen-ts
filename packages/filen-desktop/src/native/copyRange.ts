import { constants } from "node:fs"
import type { Readable, Writable } from "node:stream"
import { pipeline } from "node:stream/promises"

// Copies a local file to a path, reporting the bytes: a clone where the volume makes one (APFS, Btrfs, ReFS), counted
// at once, else a stream counted per chunk that an abort stops between chunks. `onBytes` may return a promise the copy
// waits for before the next chunk (a pause).
export type CopyRange = (
	source: string,
	target: string,
	signal: AbortSignal,
	onBytes: (n: number) => Promise<void> | undefined
) => Promise<void>

export interface CopyRangeIo {
	copyFile(source: string, target: string, mode: number): Promise<void>
	stat(path: string): Promise<{ size: number }>
	createReadStream(path: string): Readable
	createWriteStream(path: string): Writable
}

// The source itself is gone or cannot be read: the store no longer holds what it named, as it should.
export class CopySourceUnusable extends Error {}

// A volume or OS that cannot clone (ENOTTY: a FUSE or network mount without the clone ioctl): the copy streams instead.
const NO_CLONE: ReadonlySet<unknown> = new Set(["ENOTSUP", "EXDEV", "ENOSYS", "EINVAL", "ENOTTY"])

function codeOf(error: unknown): unknown {
	return typeof error === "object" && error !== null && "code" in error ? error.code : undefined
}

export function createCopyRange(io: CopyRangeIo): CopyRange {
	async function copy(source: string, target: string, signal: AbortSignal, onBytes: Parameters<CopyRange>[3]): Promise<void> {
		signal.throwIfAborted()

		try {
			await io.copyFile(source, target, constants.COPYFILE_FICLONE_FORCE)
			await onBytes((await io.stat(target)).size)

			return
		} catch (error) {
			if (!NO_CLONE.has(codeOf(error))) {
				throw error
			}
		}

		const read = io.createReadStream(source)
		const write = io.createWriteStream(target)
		// The stream that failed first: the pipeline then destroys the other with the same error, and reports the
		// source's failure, the target's and an abort's alike.
		const failure: { first: { from: "read" | "write"; error: unknown } | null } = { first: null }

		read.once("error", (error: unknown) => {
			failure.first ??= { from: "read", error }
		})
		write.once("error", (error: unknown) => {
			failure.first ??= { from: "write", error }
		})

		try {
			await pipeline(
				read,
				async function* (chunks: AsyncIterable<Buffer>) {
					for await (const chunk of chunks) {
						const wait = onBytes(chunk.length)

						if (wait !== undefined) {
							await wait
						}

						yield chunk
					}
				},
				write,
				{ signal }
			)
		} catch (error) {
			const failed = failure.first

			if (!signal.aborted && failed?.from === "read" && codeOf(failed.error) !== "ENOENT") {
				throw new CopySourceUnusable(String(codeOf(failed.error)))
			}

			throw error
		}
	}

	return async (source, target, signal, onBytes) => {
		try {
			await copy(source, target, signal, onBytes)
		} catch (error) {
			// ENOENT names the source or the target's directory: only a source that is gone is the store's.
			if (
				codeOf(error) === "ENOENT" &&
				(await io.stat(source).then(
					() => false,
					(statError: unknown) => codeOf(statError) === "ENOENT"
				))
			) {
				throw new CopySourceUnusable("ENOENT")
			}

			throw error
		}
	}
}
