import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it, vi } from "vitest"
import { atomicFile, codedError } from "../main/atomicFile.ts"
import { createFilesAtOnceFile, macAppGroupDir } from "../main/fileProvider/filesAtOnceFile.ts"
import { memoryFile } from "./fileFakes.ts"

function setup(initial: string | null = null) {
	const file = memoryFile(initial === null ? null : Buffer.from(initial))
	const ensureDir = vi.fn(() => Promise.resolve())
	const warn = vi.fn()
	const sidecar = createFilesAtOnceFile({ file, ensureDir, log: { warn } })

	return { file, ensureDir, warn, sidecar }
}

// Lets the writer's awaits run.
async function settle(): Promise<void> {
	for (let turn = 0; turn < 10; turn++) {
		await Promise.resolve()
	}
}

describe("createFilesAtOnceFile", () => {
	it("is the extension's file in the app group container", () => {
		expect(macAppGroupDir("/Users/u")).toBe("/Users/u/Library/Group Containers/7YTW5D2K7P.io.filen.desktop")
	})

	it("writes the cap as the extension reads it, creating the container first", async () => {
		const { file, ensureDir, sidecar } = setup()

		sidecar.set(6)
		await settle()

		expect(file.text()).toBe('{"maxConcurrentFiles":6}')
		expect(ensureDir).toHaveBeenCalledOnce()

		sidecar.set(0)
		await settle()
		expect(file.text()).toBe('{"maxConcurrentFiles":0}')

		// A Custom value off the segments, up to 100.
		sidecar.set(77)
		await settle()
		expect(file.text()).toBe('{"maxConcurrentFiles":77}')
		expect(file.writes).toBe(3)
	})

	it("writes only on change, leaving a file that already holds the cap", async () => {
		const { file, ensureDir, sidecar } = setup('{"maxConcurrentFiles":3}')

		sidecar.set(3)
		await settle()
		sidecar.set(3)
		await settle()

		expect(file.writes).toBe(0)
		expect(ensureDir).not.toHaveBeenCalled()

		sidecar.set(1)
		await settle()
		sidecar.set(1)
		await settle()
		expect(file.writes).toBe(1)
	})

	it("writes the latest of values set while a write runs, once", async () => {
		const { file, sidecar } = setup()

		sidecar.set(1)
		sidecar.set(2)
		sidecar.set(10)
		await settle()

		expect(file.text()).toBe('{"maxConcurrentFiles":10}')
		expect(file.writes).toBe(1)
	})

	it("logs a failed write without a path and writes the same value at the next set", async () => {
		const { file, warn, sidecar } = setup()
		const write = file.write

		file.write = () => Promise.reject(codedError("EACCES"))
		sidecar.set(5)
		await settle()

		expect(warn).toHaveBeenCalledExactlyOnceWith("files at once: transfers.json not written: EACCES")
		expect(file.text()).toBeNull()

		file.write = write
		sidecar.set(5)
		await settle()
		expect(file.text()).toBe('{"maxConcurrentFiles":5}')
		expect(file.writes).toBe(1)
	})

	it("after a failed write, reads the file again and leaves it when it already holds the value", async () => {
		const { file, sidecar } = setup()
		const write = file.write
		const read = vi.spyOn(file, "read")

		file.write = () => Promise.reject(codedError("EIO"))
		sidecar.set(2)
		await settle()

		// Written meanwhile by another copy of the app.
		file.data = Buffer.from('{"maxConcurrentFiles":2}')
		file.write = write
		sidecar.set(2)
		await settle()

		expect(read).toHaveBeenCalledTimes(2)
		expect(file.writes).toBe(0)

		sidecar.set(2)
		await settle()
		expect(read).toHaveBeenCalledTimes(2)
	})

	it("replaces the file on disk atomically", async () => {
		const dir = await mkdtemp(path.join(tmpdir(), "files-at-once-"))
		const target = path.join(dir, "group", "transfers.json")

		try {
			const sidecar = createFilesAtOnceFile({
				file: atomicFile(target),
				ensureDir: async () => {
					await mkdir(path.dirname(target), { recursive: true })
				},
				log: { warn: vi.fn() }
			})

			sidecar.set(2)
			await vi.waitFor(async () => {
				expect(JSON.parse(await readFile(target, "utf8"))).toEqual({ maxConcurrentFiles: 2 })
			})
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})
})
