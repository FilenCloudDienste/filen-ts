import { describe, expect, test, vi } from "vitest"
import { deferredJournal, type JournalEntry, type OpenJournal, openJournal } from "../main/openInApp/journal.ts"
import { memoryFile } from "./fileFakes.ts"

function entry(id: string, userId: string, change: Partial<JournalEntry> = {}): JournalEntry {
	return {
		id,
		userId,
		path: `/data/open/${id}/report.docx`,
		sessionId: `session-${id}`,
		uuid: "11111111-1111-4111-8111-111111111111",
		stableUuid: "22222222-2222-4222-8222-222222222222",
		name: "report.docx",
		writable: true,
		openedAt: 1_000,
		opened: { size: 10, mtimeNs: "1700000000123456789" },
		uploaded: null,
		state: "watching",
		attention: null,
		...change
	}
}

function stored(entries: unknown[], version: unknown = 1): Buffer {
	return Buffer.from(JSON.stringify({ version, entries }))
}

describe("openJournal", () => {
	test("entries round-trip and are scoped by userId", async () => {
		const file = memoryFile()
		const journal = await openJournal(file, { warn: vi.fn() })
		const mine = entry("a", "1")
		const theirs = entry("b", "2", {
			uploaded: { size: 12, mtimeNs: "1700000000999999999" },
			state: "ask",
			attention: { kind: "editedCopy", copyName: "report (edited copy).docx", at: 2_000 }
		})

		await journal.put(mine)
		await journal.put(theirs)

		expect(journal.entries("1")).toEqual([mine])
		expect(journal.entries("2")).toEqual([theirs])
		expect(journal.entries("3")).toEqual([])
		expect(journal.all()).toEqual([mine, theirs])
		expect(journal.status()).toBe("ok")
		expect(journal.sweepAllowed()).toBe(true)

		const reopened = await openJournal(file, { warn: vi.fn() })

		expect(reopened.entries("1")).toEqual([mine])
		expect(reopened.entries("2")).toEqual([theirs])
		expect(reopened.status()).toBe("ok")

		await reopened.remove("a")
		expect((await openJournal(file, { warn: vi.fn() })).all()).toEqual([theirs])
	})

	test("a copy dated before 1970 round-trips; an entry an older version kept as invalid for it is read again", async () => {
		const opened = { size: 10, mtimeNs: "-315622800000000000" }
		const old = entry("a", "1", { opened, uploaded: { size: 12, mtimeNs: "-3600000000000" } })
		const file = memoryFile(stored([old]))
		const warn = vi.fn()
		const journal = await openJournal(file, { warn })

		expect(journal.all()).toEqual([old])
		expect(journal.status()).toBe("ok")
		expect(journal.sweepAllowed()).toBe(true)
		expect(warn).not.toHaveBeenCalled()

		for (const mtimeNs of ["-0", "-", "--1", "-01"]) {
			const invalid = await openJournal(memoryFile(stored([entry("a", "1", { opened: { size: 10, mtimeNs } })])), { warn })

			expect(invalid.status(), mtimeNs).toBe("corrupt")
		}
	})

	test("updates queued back to back each see the one before; a missing entry is not written", async () => {
		const file = memoryFile()
		const journal = await openJournal(file, { warn: vi.fn() })

		await journal.put(entry("a", "1"))

		const [first, second, missing] = await Promise.all([
			journal.update("a", current => ({ ...current, uuid: "33333333-3333-4333-8333-333333333333" })),
			journal.update("a", current => ({ ...current, state: current.state === "watching" ? "idle" : current.state })),
			journal.update("b", current => ({ ...current, state: "idle" }))
		])

		expect(first?.uuid).toBe("33333333-3333-4333-8333-333333333333")
		expect(second).toMatchObject({ uuid: "33333333-3333-4333-8333-333333333333", state: "idle" })
		expect(missing).toBeNull()
		expect((await openJournal(file, { warn: vi.fn() })).all()).toEqual([second])
	})

	test("a missing journal reads as empty and is ok", async () => {
		const file = memoryFile()
		const warn = vi.fn()
		const journal = await openJournal(file, { warn })

		expect(journal.all()).toEqual([])
		expect(journal.status()).toBe("ok")
		expect(journal.sweepAllowed()).toBe(true)
		expect(warn).not.toHaveBeenCalled()
	})

	test.each([
		["not JSON", Buffer.from("{")],
		["an unknown version", stored([entry("a", "1")], 2)],
		["no entries list", Buffer.from(JSON.stringify({ version: 1 }))]
	])(
		"a corrupt or unknown-version journal reads as empty, sweeps nothing and is set aside before a put replaces it (%s)",
		async (_what, data) => {
			const file = memoryFile(data)
			const aside: (Buffer | null)[] = []

			file.setAside = suffix => {
				expect(suffix).toBe("corrupt")
				aside.push(file.data)
				file.data = null

				return Promise.resolve()
			}

			const warn = vi.fn()
			const journal = await openJournal(file, { warn })

			expect(journal.all()).toEqual([])
			expect(journal.status()).toBe("corrupt")
			expect(journal.sweepAllowed()).toBe(false)
			expect(warn).toHaveBeenCalledTimes(1)

			await journal.remove("a")
			expect(file.writes).toBe(0)
			expect(file.data).toBe(data)

			await journal.put(entry("c", "1"))
			await journal.put(entry("d", "1"))
			expect(aside).toEqual([data])
			expect(file.writes).toBe(2)
			// Corrupt for the whole run, even once replaced.
			expect(journal.sweepAllowed()).toBe(false)
			expect((await openJournal(file, { warn: vi.fn() })).all()).toEqual([entry("c", "1"), entry("d", "1")])
		}
	)

	test("a corrupt journal that cannot be set aside is not written over", async () => {
		const data = Buffer.from("{")
		const file = memoryFile(data)

		file.setAside = () => Promise.reject(new Error("EPERM"))

		const journal = await openJournal(file, { warn: vi.fn() })

		await expect(journal.put(entry("c", "1"))).rejects.toThrow("EPERM")
		expect(file.writes).toBe(0)
		expect(file.data).toBe(data)
		expect(journal.all()).toEqual([])
	})

	test("a corrupt journal deleted meanwhile has nothing to set aside and is written", async () => {
		const file = memoryFile(Buffer.from("{"))
		const setAside = vi.fn(() => Promise.reject(Object.assign(new Error("gone"), { code: "ENOENT" })))

		file.setAside = setAside

		const journal = await openJournal(file, { warn: vi.fn() })

		await journal.put(entry("c", "1"))
		await journal.put(entry("d", "1"))
		expect(setAside).toHaveBeenCalledOnce()
		expect(file.writes).toBe(2)
		expect(journal.all()).toEqual([entry("c", "1"), entry("d", "1")])
	})

	test("an invalid entry is kept as it is, never acted on and written back on every write", async () => {
		const good = entry("a", "1")
		const invalid = [
			{ ...entry("b", "2"), state: "lost" },
			{ ...entry("c", "2"), opened: { size: 1, mtimeNs: "12x" } },
			{ ...entry("d", "2"), path: "relative/report.docx" }
		]
		const file = memoryFile(stored([good, ...invalid]))
		const warn = vi.fn()
		const journal = await openJournal(file, { warn })

		expect(journal.all()).toEqual([good])
		expect(journal.entries("2")).toEqual([])
		expect(journal.status()).toBe("corrupt")
		expect(journal.sweepAllowed()).toBe(false)
		expect(warn).toHaveBeenCalledTimes(1)

		await journal.put(entry("e", "1"))
		await journal.remove("a")

		expect(JSON.parse(file.text() ?? "")).toEqual({ version: 1, entries: [entry("e", "1"), ...invalid] })
	})

	test("an unreadable journal knows nothing, sweeps nothing and is never written over until it reads", async () => {
		const kept = entry("a", "1")
		const file = memoryFile(stored([kept]))
		const read = file.read
		const data = file.data

		file.read = () => Promise.reject(Object.assign(new Error("busy"), { code: "EBUSY" }))

		const journal = await openJournal(file, { warn: vi.fn() })

		expect(journal.all()).toEqual([])
		expect(journal.status()).toBe("unreadable")
		expect(journal.sweepAllowed()).toBe(false)

		await expect(journal.put(entry("b", "2"))).rejects.toThrow("journalUnreadable")
		await expect(journal.remove("a")).rejects.toThrow("journalUnreadable")
		expect(await journal.reload()).toBe(false)
		expect(file.writes).toBe(0)
		expect(file.data).toBe(data)

		file.read = read
		expect(await journal.reload()).toBe(true)
		expect(journal.status()).toBe("ok")
		expect(journal.sweepAllowed()).toBe(true)
		expect(journal.all()).toEqual([kept])
	})

	test("an unreadable journal is adopted by a put once it reads", async () => {
		const kept = entry("a", "1")
		const file = memoryFile(stored([kept]))
		const read = file.read

		file.read = () => Promise.reject(Object.assign(new Error("busy"), { code: "EBUSY" }))

		const journal = await openJournal(file, { warn: vi.fn() })

		file.read = read
		await journal.put(entry("b", "2"))
		expect(journal.all()).toEqual([kept, entry("b", "2")])
		expect(journal.status()).toBe("ok")
	})

	test("writes are atomic and only on change", async () => {
		const file = memoryFile()
		const journal = await openJournal(file, { warn: vi.fn() })
		const first = entry("a", "1")

		await journal.put(first)
		expect(file.writes).toBe(1)

		await journal.put({ ...first })
		await journal.remove("missing")
		expect(file.writes).toBe(1)

		await journal.put({ ...first, state: "idle" })
		expect(file.writes).toBe(2)

		// A failed write leaves the journal as it was.
		file.write = () => Promise.reject(new Error("disk full"))
		await expect(journal.put({ ...first, state: "stale" })).rejects.toThrow("disk full")
		await expect(journal.remove("a")).rejects.toThrow("disk full")
		expect(journal.all()).toEqual([{ ...first, state: "idle" }])
	})

	test("writes are serialized in call order", async () => {
		const file = memoryFile()
		const journal = await openJournal(file, { warn: vi.fn() })
		const order: string[] = []
		const write = file.write
		let inFlight = 0

		file.write = async data => {
			inFlight++
			expect(inFlight).toBe(1)
			await new Promise(resolve => setTimeout(resolve, 1))
			order.push((JSON.parse(data.toString()) as { entries: { id: string }[] }).entries.map(e => e.id).join(","))
			inFlight--

			return write(data)
		}

		await Promise.all([journal.put(entry("a", "1")), journal.put(entry("b", "1")), journal.remove("a")])

		expect(order).toEqual(["a", "a,b", "b"])
	})
})

describe("deferredJournal", () => {
	test("reads as unreadable until opened, then serves the journal; a failed open is tried again", async () => {
		const file = memoryFile()
		const warn = vi.fn()
		let fail = true
		let resolveOpen: (journal: OpenJournal) => void = () => undefined
		const open = vi.fn(() => {
			if (fail) {
				fail = false

				return Promise.reject(new Error("EACCES"))
			}

			return new Promise<OpenJournal>(resolve => {
				resolveOpen = resolve
			})
		})
		const journal = deferredJournal(open, { warn })

		await new Promise(resolve => setImmediate(resolve))
		expect(journal.status()).toBe("unreadable")
		expect(journal.sweepAllowed()).toBe(false)
		expect(journal.entries("1")).toEqual([])
		expect(warn).toHaveBeenCalledTimes(1)

		const reloaded = journal.reload()

		resolveOpen(await openJournal(file, { warn }))
		expect(await reloaded).toBe(true)
		expect(open).toHaveBeenCalledTimes(2)

		await journal.put(entry("a", "1"))
		expect(journal.entries("1")).toEqual([entry("a", "1")])
		expect(journal.status()).toBe("ok")
		await journal.remove("a")
		expect(journal.all()).toEqual([])
	})
})
