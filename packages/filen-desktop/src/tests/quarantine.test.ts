import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it, vi } from "vitest"
import { createQuarantine, MAC_QUARANTINE_BATCH, ZONE_IDENTIFIER, ZONE_WRITES_IN_FLIGHT, zoneIdentifierPath } from "../native/quarantine.ts"

// The addon's rejection: the first failure's message and how many paths of the call failed.
function quarantineFailed(message: string, failures: number): Error {
	return Object.assign(new Error(message), { code: "quarantineFailed", failures })
}

// The cloud's date, as the SDK leaves it on a finished download.
const CLOUD_DATE = new Date("2015-01-02T03:04:05Z")

function setup(platform: NodeJS.Platform, options: { addon?: boolean; fail?: string } = {}) {
	const macAddon = { quarantine: vi.fn((_paths: string[]) => Promise.resolve()) }
	const writeFile = vi.fn((file: string, _data: string) =>
		file === options.fail ? Promise.reject(new Error(`EPERM: ${file}`)) : Promise.resolve()
	)
	const statFile = vi.fn((_file: string) => Promise.resolve({ atime: CLOUD_DATE, mtime: CLOUD_DATE }))
	const setTimes = vi.fn((_file: string, _atime: Date, _mtime: Date) => Promise.resolve())
	const warn = vi.fn()
	const quarantine = createQuarantine({
		platform,
		macAddon: options.addon === false ? null : macAddon,
		fs: { stat: statFile, utimes: setTimes, writeFile },
		log: { warn }
	})

	return { quarantine, macAddon, statFile, setTimes, writeFile, warn }
}

// NTFS keeps one set of times per file: opening or writing any of its streams moves them.
function setupNtfs(options: { fail?: string } = {}) {
	const modified = new Map<string, Date>()
	const ntfs = setup("win32")

	ntfs.statFile.mockImplementation(file => Promise.resolve({ atime: CLOUD_DATE, mtime: modified.get(file) ?? CLOUD_DATE }))
	ntfs.setTimes.mockImplementation((file, _atime, mtime) => {
		modified.set(file, mtime)

		return Promise.resolve()
	})
	ntfs.writeFile.mockImplementation(async stream => {
		await Promise.resolve()
		modified.set(stream.replace(/:Zone\.Identifier$/, ""), new Date())

		if (stream === options.fail) {
			throw new Error(`ENOSPC: ${stream}`)
		}
	})

	return { ...ntfs, modified }
}

describe("createQuarantine", () => {
	it("win32 writes ZoneId=3 into each file's Zone.Identifier stream and skips directories", async () => {
		const { quarantine, writeFile, macAddon } = setup("win32")

		await quarantine.mark(["C:\\d\\a.txt", "C:\\d\\sub\\b.txt"], ["C:\\d\\sub"])

		expect(ZONE_IDENTIFIER).toBe("[ZoneTransfer]\r\nZoneId=3\r\n")
		expect(zoneIdentifierPath("C:\\d\\a.txt")).toBe("C:\\d\\a.txt:Zone.Identifier")
		expect(writeFile.mock.calls).toEqual([
			["C:\\d\\a.txt:Zone.Identifier", ZONE_IDENTIFIER],
			["C:\\d\\sub\\b.txt:Zone.Identifier", ZONE_IDENTIFIER]
		])
		expect(macAddon.quarantine).not.toHaveBeenCalled()
	})

	it("win32 marks every other file when one fails, then rejects naming it", async () => {
		const { quarantine, writeFile } = setup("win32", { fail: "C:\\a.txt:Zone.Identifier" })

		await expect(quarantine.mark(["C:\\a.txt", "C:\\b.txt"], [])).rejects.toThrow("C:\\a.txt")
		expect(writeFile).toHaveBeenCalledTimes(2)
	})

	it("win32 keeps each file's modified date, which writing the stream moves", async () => {
		const { quarantine, writeFile: write, modified, warn } = setupNtfs()

		await quarantine.mark(["C:\\a.txt", "C:\\b.txt"], [])

		expect(write).toHaveBeenCalledTimes(2)
		expect([...modified]).toEqual([
			["C:\\a.txt", CLOUD_DATE],
			["C:\\b.txt", CLOUD_DATE]
		])
		expect(warn).not.toHaveBeenCalled()
	})

	it("win32 keeps the modified date of a file whose stream write fails", async () => {
		const { quarantine, modified } = setupNtfs({ fail: "C:\\a.txt:Zone.Identifier" })

		await expect(quarantine.mark(["C:\\a.txt"], [])).rejects.toThrow("ENOSPC")
		expect(modified.get("C:\\a.txt")).toEqual(CLOUD_DATE)
	})

	it("win32 marks a file whose times cannot be read and leaves its times alone", async () => {
		const { quarantine, statFile, setTimes, writeFile: write, warn } = setup("win32")

		statFile.mockRejectedValueOnce(new Error("EBUSY"))

		await quarantine.mark(["C:\\a.txt", "C:\\b.txt"], [])

		expect(write.mock.calls.map(([stream]) => stream).sort()).toEqual(["C:\\a.txt:Zone.Identifier", "C:\\b.txt:Zone.Identifier"])
		expect(setTimes.mock.calls).toEqual([["C:\\b.txt", CLOUD_DATE, CLOUD_DATE]])
		expect(warn.mock.calls).toEqual([["modified date not kept: C:\\a.txt: EBUSY"]])
	})

	it("win32 logs dates it could not restore once per batch, and the files count as marked", async () => {
		const { quarantine, setTimes, writeFile: write, warn } = setup("win32")
		const files = Array.from({ length: ZONE_WRITES_IN_FLIGHT * 2 }, (_, index) => `C:\\${String(index)}`)

		setTimes.mockRejectedValue(new Error("EPERM"))

		await expect(quarantine.mark(files, [])).resolves.toBeUndefined()
		expect(write).toHaveBeenCalledTimes(files.length)
		expect(warn.mock.calls).toEqual([[`modified date not kept: C:\\0: EPERM (and ${String(files.length - 1)} more)`]])
	})

	it.runIf(process.platform === "win32")("win32 marks a real file and keeps its modified date", async () => {
		const directory = await mkdtemp(path.join(tmpdir(), "filen-zone-"))

		try {
			const file = path.join(directory, "a.txt")
			const quarantine = createQuarantine({
				platform: "win32",
				macAddon: null,
				fs: { stat, utimes, writeFile },
				log: { warn: message => expect.fail(message) }
			})

			await writeFile(file, "a")
			await utimes(file, CLOUD_DATE, CLOUD_DATE)
			await quarantine.mark([file], [])

			expect(await readFile(zoneIdentifierPath(file), "utf8")).toBe(ZONE_IDENTIFIER)
			expect((await stat(file)).mtimeMs).toBe(CLOUD_DATE.getTime())
		} finally {
			await rm(directory, { recursive: true, force: true })
		}
	})

	it("darwin passes every path to the addon in one call", async () => {
		const { quarantine, macAddon, writeFile } = setup("darwin")

		await quarantine.mark(["/d/sub/x.txt"], ["/d/sub"])
		await quarantine.mark([], [])

		expect(macAddon.quarantine.mock.calls).toEqual([[["/d/sub/x.txt", "/d/sub"]]])
		expect(writeFile).not.toHaveBeenCalled()
	})

	it("darwin rejects with what the addon rejected", async () => {
		const { quarantine, macAddon } = setup("darwin")

		macAddon.quarantine.mockRejectedValue(quarantineFailed("/d/x.txt: denied", 1))

		await expect(quarantine.mark(["/d/x.txt"], [])).rejects.toThrow(/^\/d\/x\.txt: denied$/)
	})

	it("darwin hands the addon one bounded batch at a time and names the first failure of all", async () => {
		const { quarantine, macAddon } = setup("darwin")
		const files = Array.from({ length: MAC_QUARANTINE_BATCH * 2 + 1 }, (_, index) => `/d/${String(index)}`)
		let inFlight = 0
		let mostInFlight = 0

		macAddon.quarantine.mockImplementation(async paths => {
			inFlight++
			mostInFlight = Math.max(mostInFlight, inFlight)
			await new Promise(resolve => setTimeout(resolve, 1))
			inFlight--

			if (paths.includes("/d/1")) {
				throw quarantineFailed("/d/1: denied", 2)
			}

			if (paths.includes(`/d/${String(MAC_QUARANTINE_BATCH * 2)}`)) {
				throw quarantineFailed("/d/last: denied", 1)
			}
		})

		await expect(quarantine.mark(files, ["/d"])).rejects.toThrow(/^\/d\/1: denied \(and 2 more\)$/)
		expect(macAddon.quarantine.mock.calls.map(([paths]) => paths.length)).toEqual([MAC_QUARANTINE_BATCH, MAC_QUARANTINE_BATCH, 2])
		expect(macAddon.quarantine.mock.calls.flatMap(([paths]) => paths)).toEqual([...files, "/d"])
		expect(mostInFlight).toBe(1)
	})

	it("win32 keeps a bounded number of writes in flight", async () => {
		const { quarantine, writeFile: write } = setup("win32")
		let inFlight = 0
		let mostInFlight = 0

		write.mockImplementation(async () => {
			inFlight++
			mostInFlight = Math.max(mostInFlight, inFlight)
			await new Promise(resolve => setTimeout(resolve, 1))
			inFlight--
		})

		await quarantine.mark(
			Array.from({ length: ZONE_WRITES_IN_FLIGHT * 4 }, (_, index) => `C:\\d\\${String(index)}`),
			[]
		)

		expect(write).toHaveBeenCalledTimes(ZONE_WRITES_IN_FLIGHT * 4)
		expect(mostInFlight).toBe(ZONE_WRITES_IN_FLIGHT)
	})

	it("win32 starts a bounded slice of a 10k-file batch at a time and returns before any write lands", async () => {
		const { quarantine, statFile, writeFile: write } = setup("win32")
		const pending: (() => void)[] = []

		write.mockImplementation(() => new Promise<void>(resolve => pending.push(resolve)))

		let settled = false
		const marked = quarantine
			.mark(
				Array.from({ length: 10_000 }, (_, index) => `C:\\d\\${String(index)}`),
				[]
			)
			.then(() => {
				settled = true
			})

		expect(statFile).toHaveBeenCalledTimes(ZONE_WRITES_IN_FLIGHT)

		await new Promise(resolve => setImmediate(resolve))

		expect(statFile).toHaveBeenCalledTimes(ZONE_WRITES_IN_FLIGHT)
		expect(write).toHaveBeenCalledTimes(ZONE_WRITES_IN_FLIGHT)

		pending.shift()?.()
		await new Promise(resolve => setImmediate(resolve))

		expect(statFile).toHaveBeenCalledTimes(ZONE_WRITES_IN_FLIGHT + 1)
		expect(write).toHaveBeenCalledTimes(ZONE_WRITES_IN_FLIGHT + 1)
		expect(settled).toBe(false)

		while (!settled) {
			for (const release of pending.splice(0)) {
				release()
			}

			await new Promise(resolve => setImmediate(resolve))
		}

		await marked

		expect(write).toHaveBeenCalledTimes(10_000)
	})

	it("linux marks nothing", async () => {
		const { quarantine, macAddon, writeFile } = setup("linux")

		await quarantine.mark(["/d/x.txt"], ["/d"])

		expect(macAddon.quarantine).not.toHaveBeenCalled()
		expect(writeFile).not.toHaveBeenCalled()
	})

	it("a missing mac addon makes mark a logged no-op", async () => {
		const { quarantine, warn } = setup("darwin", { addon: false })

		await quarantine.mark(["/d/x.txt"], [])
		await quarantine.mark(["/d/y.txt"], [])

		expect(warn).toHaveBeenCalledTimes(1)
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("not quarantined"))
	})
})
