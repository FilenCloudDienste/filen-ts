import { describe, expect, test, vi } from "vitest"
import { type JournalEntry, openJournal } from "../main/openInApp/journal.ts"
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
		expect(journal.corrupt()).toBe(false)

		const reopened = await openJournal(file, { warn: vi.fn() })

		expect(reopened.entries("1")).toEqual([mine])
		expect(reopened.entries("2")).toEqual([theirs])
		expect(reopened.corrupt()).toBe(false)

		await reopened.remove("a")
		expect((await openJournal(file, { warn: vi.fn() })).all()).toEqual([theirs])
	})

	test("a missing journal reads as empty and is not corrupt", async () => {
		const file = memoryFile()
		const warn = vi.fn()
		const journal = await openJournal(file, { warn })

		expect(journal.all()).toEqual([])
		expect(journal.corrupt()).toBe(false)
		expect(warn).not.toHaveBeenCalled()
	})

	test.each([
		["not JSON", Buffer.from("{")],
		["an unknown version", stored([entry("a", "1")], 2)],
		["no entries list", Buffer.from(JSON.stringify({ version: 1 }))]
	])(
		"a corrupt or unknown-version journal reads as empty, is marked corrupt and is not overwritten until a put (%s)",
		async (_what, data) => {
			const file = memoryFile(data)
			const warn = vi.fn()
			const journal = await openJournal(file, { warn })

			expect(journal.all()).toEqual([])
			expect(journal.corrupt()).toBe(true)
			expect(warn).toHaveBeenCalledTimes(1)

			await journal.remove("a")
			expect(file.writes).toBe(0)
			expect(file.data).toBe(data)

			await journal.put(entry("c", "1"))
			expect(file.writes).toBe(1)
			expect(journal.corrupt()).toBe(true)
			expect((await openJournal(file, { warn: vi.fn() })).all()).toEqual([entry("c", "1")])
		}
	)

	test("an invalid entry is dropped alone and marks the journal corrupt", async () => {
		const good = entry("a", "1")
		const warn = vi.fn()
		const journal = await openJournal(
			memoryFile(
				stored([
					good,
					{ ...entry("b", "1"), state: "lost" },
					{ ...entry("c", "1"), opened: { size: 1, mtimeNs: "12x" } },
					{ ...entry("d", "1"), path: "relative/report.docx" }
				])
			),
			{ warn }
		)

		expect(journal.all()).toEqual([good])
		expect(journal.corrupt()).toBe(true)
		expect(warn).toHaveBeenCalledTimes(1)
	})

	test("an unreadable journal starts empty and corrupt, and is adopted once it reads before the first write", async () => {
		const kept = entry("a", "1")
		const file = memoryFile(stored([kept]))
		const read = file.read

		file.read = () => Promise.reject(Object.assign(new Error("busy"), { code: "EBUSY" }))

		const journal = await openJournal(file, { warn: vi.fn() })

		expect(journal.all()).toEqual([])
		expect(journal.corrupt()).toBe(true)

		file.read = read
		await journal.put(entry("b", "2"))
		expect(journal.all()).toEqual([kept, entry("b", "2")])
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
