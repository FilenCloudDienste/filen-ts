import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { macAddonOutput } from "../../scripts/buildMacAddon.ts"
import type { DragOutAddonMac } from "../main/dragOut/addon.ts"
import { createQuarantine, type MacAddon } from "../native/quarantine.ts"

// The built addon for this machine, loaded for real: run `node scripts/buildMacAddon.ts --dev` first.
const output = process.platform === "darwin" && (process.arch === "arm64" || process.arch === "x64") ? macAddonOutput(process.arch) : null
const built = output !== null && existsSync(output)
// CI's macOS job builds the addon first: there a missing addon is a failure, never a skip.
const required = output !== null && process.env["CI"] === "true"

const QUARANTINE = /^[0-9a-f]{4};[0-9a-f]{8};[^;]*;[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}\n?$/

let directory: string

beforeEach(async () => {
	directory = await mkdtemp(path.join(tmpdir(), "filen-mac-addon-"))
})

afterEach(async () => {
	await rm(directory, { recursive: true, force: true })
})

function quarantineOf(file: string): string {
	return execFileSync("xattr", ["-p", "com.apple.quarantine", file], { encoding: "utf8" })
}

it.runIf(required && !built)("the macOS addon is built in CI", () => {
	expect.fail(`${output ?? ""} is missing: run node scripts/buildMacAddon.ts --dev`)
})

describe.skipIf(!built)("filen-mac.node", () => {
	const addon = (): MacAddon & DragOutAddonMac => createRequire(import.meta.url)(output ?? "") as MacAddon & DragOutAddonMac

	it("quarantine marks a temp file and a directory", async () => {
		const file = path.join(directory, "a.txt")
		const dir = path.join(directory, "sub")

		await writeFile(file, "a")
		await mkdir(dir)
		await addon().quarantine([file, dir])

		// flags;hex timestamp;agent;event id, written by LaunchServices. It fills the agent field from the signed app it
		// knows (empty for a bare node), and keeps the "Filen" agent name with the event.
		expect(quarantineOf(file)).toMatch(QUARANTINE)
		expect(quarantineOf(dir)).toMatch(QUARANTINE)
	})

	it("marks every other path when one fails, then rejects naming the first failure and counting all", async () => {
		const file = path.join(directory, "a.txt")
		const missing = path.join(directory, "missing.txt")

		await writeFile(file, "a")

		await expect(addon().quarantine([missing, file, `${missing}2`])).rejects.toThrow(
			expect.objectContaining({ code: "quarantineFailed", failures: 2, message: expect.stringContaining(missing) })
		)
		expect(quarantineOf(file)).toMatch(QUARANTINE)
	})

	it("cloneFile clones on the same volume with the source's dates, and refuses a taken target or a missing source", async () => {
		const source = path.join(directory, "a.txt")
		const clone = path.join(directory, "b.txt")
		const modified = new Date("2015-01-02T03:04:05Z")
		const failed = expect.objectContaining({ code: "cloneFailed" })
		const cloneFile = (from: string, to: string) => addon().cloneFile?.(from, to) ?? Promise.reject(new Error("no cloneFile"))

		await writeFile(source, "a")
		await utimes(source, modified, modified)
		await cloneFile(source, clone)

		expect(await readFile(clone, "utf8")).toBe("a")
		expect((await stat(clone)).mtimeMs).toBe(modified.getTime())
		await expect(cloneFile(source, clone)).rejects.toThrow(failed)
		await expect(cloneFile(path.join(directory, "missing"), path.join(directory, "c.txt"))).rejects.toThrow(failed)
		await expect(cloneFile("", clone)).rejects.toThrow(expect.objectContaining({ code: "invalidArgument" }))
	})

	it("rejects anything but an array of non-empty strings", async () => {
		const invalid = (value: unknown) => (addon().quarantine as (paths: unknown) => Promise<void>)(value)

		await expect(invalid("/a")).rejects.toThrow(expect.objectContaining({ code: "invalidArgument" }))
		await expect(invalid([""])).rejects.toThrow(expect.objectContaining({ code: "invalidArgument" }))
		await expect(invalid([1])).rejects.toThrow(expect.objectContaining({ code: "invalidArgument" }))
	})

	it("marks a 10k-path batch off the JS thread", async () => {
		const files = Array.from({ length: 10_000 }, (_, index) => path.join(directory, String(index)))

		for (const file of files) {
			await writeFile(file, "")
		}

		const quarantine = createQuarantine({
			platform: "darwin",
			macAddon: addon(),
			fs: { stat, utimes, writeFile },
			log: { warn: () => undefined }
		})
		let settled = false
		const marked = quarantine.mark(files, []).then(() => {
			settled = true
		})

		// Work done on the JS thread would settle every batch in microtasks, before the next loop turn.
		await new Promise(resolve => setImmediate(resolve))

		expect(settled).toBe(false)

		await marked

		expect(quarantineOf(files[0] ?? "")).toMatch(QUARANTINE)
		expect(quarantineOf(files[9_999] ?? "")).toMatch(QUARANTINE)
	}, 120_000)

	describe("drag-out", () => {
		const png = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
			"base64"
		)
		// A handle the addon must never dereference: it is no window's content view, so every call fails before using it.
		const handle = Buffer.alloc(8)

		handle.writeBigUInt64LE(1n)

		function options(overrides: Record<string, unknown> = {}): Parameters<DragOutAddonMac["begin"]>[0] {
			return {
				view: handle,
				items: [{ name: "a.txt", directory: false, contentType: "public.plain-text" }],
				image: { png, width: 32, height: 32 },
				onWrite: () => undefined,
				onCancel: () => undefined,
				onEnded: () => undefined,
				...overrides
			} as Parameters<DragOutAddonMac["begin"]>[0]
		}

		it("exports begin, progressAt, progress and fulfil", () => {
			for (const name of ["begin", "progressAt", "progress", "fulfil"] as const) {
				expect(addon()[name]).toBeTypeOf("function")
			}
		})

		it("begin with a 4-byte or an all-zero 8-byte view buffer throws invalidArgument", () => {
			const invalid = expect.objectContaining({ code: "invalidArgument" })

			expect(() => addon().begin(options({ view: Buffer.alloc(4, 1) }))).toThrow(invalid)
			expect(() => addon().begin(options({ view: Buffer.alloc(8) }))).toThrow(invalid)
			expect(() => addon().begin(options({ view: "handle" }))).toThrow(invalid)
		})

		it("begin refuses names a file system would split, empty item lists and bad images with invalidArgument", () => {
			const invalid = expect.objectContaining({ code: "invalidArgument" })
			const item = (name: string) => ({ items: [{ name, directory: false, contentType: null }] })

			for (const name of ["", ".", "..", "a/b", "a\u0000b"]) {
				expect(() => addon().begin(options(item(name)))).toThrow(invalid)
			}

			expect(() => addon().begin(options({ items: [] }))).toThrow(invalid)
			expect(() => addon().begin(options({ image: { png: Buffer.from("not a png"), width: 32, height: 32 } }))).toThrow(invalid)
			expect(() => addon().begin(options({ image: { png, width: 0, height: 32 } }))).toThrow(invalid)
			expect(() => addon().begin(options({ onWrite: null }))).toThrow(invalid)
		})

		it("begin with a handle that is no open window's content view throws invalidArgument without touching it", () => {
			expect(() => addon().begin(options())).toThrow(expect.objectContaining({ code: "invalidArgument" }))
		})

		it("begin takes an optional failure message: with, without or malformed, only the handle is refused", () => {
			const noWindow = expect.objectContaining({ code: "invalidArgument", message: expect.stringContaining("no open window") })

			for (const failureMessage of [undefined, "Filen konnte dieses Objekt nicht laden.", 42]) {
				expect(() => addon().begin(options({ failureMessage }))).toThrow(noWindow)
			}
		})

		it("fulfil, progress and progressAt of an unknown ticket are ignored", () => {
			expect(addon().fulfil(123_456, null)).toBeUndefined()
			expect(addon().fulfil(123_456, "cancelled")).toBeUndefined()
			expect(addon().progress(123_456, 1, 2)).toBeUndefined()
			expect(addon().progressAt(123_456, path.join(directory, "a.filendl"))).toBeUndefined()
		})

		it("ticket calls with the wrong argument types throw invalidArgument", () => {
			const invalid = expect.objectContaining({ code: "invalidArgument" })
			const untyped = addon() as unknown as Record<string, (...args: unknown[]) => unknown>

			expect(() => untyped["fulfil"]?.("1", null)).toThrow(invalid)
			expect(() => untyped["fulfil"]?.(1, 2)).toThrow(invalid)
			expect(() => untyped["progress"]?.(1, -1, 2)).toThrow(invalid)
			expect(() => untyped["progressAt"]?.(1, "")).toThrow(invalid)
		})
	})
})
