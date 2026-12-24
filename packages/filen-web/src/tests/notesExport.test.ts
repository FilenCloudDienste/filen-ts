// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { onlineManager, QueryClient } from "@tanstack/react-query"
import type { Note } from "@filen/sdk-rs"
import { mockNote, undecryptableNote } from "@/tests/fixtures/notes"

// Same worker-free seams as the other notes suites: the sdk client imports a Vite `?worker`, and the
// real query client owns the OPFS persistence pipeline neither is wanted here.
const { getNoteContent } = vi.hoisted(() => ({ getNoteContent: vi.fn<(note: Note) => Promise<string | undefined>>() }))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { getNoteContent } }))
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("@/lib/i18n", () => ({ i18n: { t: (key: string) => key } }))

const { downloadBlob } = vi.hoisted(() => ({ downloadBlob: vi.fn<(filename: string, blob: Blob) => void>() }))

vi.mock("@/lib/downloadBlob", () => ({ downloadBlob }))
vi.mock("@/features/notes/lib/searchIndex", () => ({ noteSearchIndex: { record: vi.fn(), remove: vi.fn() } }))

// A fake archive recording exactly what entered it, so the assertions are on the zip's contents
// rather than on generateAsync's opaque output.
const { zipEntries, zipSetup } = vi.hoisted(() => ({ zipEntries: [] as { name: string; content: string }[], zipSetup: { fail: false } }))

vi.mock("jszip", () => ({
	default: class {
		public constructor() {
			if (zipSetup.fail) {
				throw new Error("archive setup failed")
			}
		}

		public file(name: string, content: string): void {
			zipEntries.push({ name, content })
		}

		public generateAsync(): Promise<Blob> {
			return Promise.resolve(new Blob(["zip"]))
		}
	}
}))

import { queryClient as testQueryClient } from "@/queries/client"
import { noteContentQueryKey, noteContentQueryRead } from "@/features/notes/queries/noteContent"
import { useNotesInflightStore } from "@/features/notes/store/useNotesInflight"
import { exportNote, exportAllNotes } from "@/features/notes/lib/export"
import { socketAuthenticated } from "@/lib/sdk/socketSession"
import { testUuid } from "@/tests/support/uuid"

beforeEach(() => {
	vi.clearAllMocks()
	getNoteContent.mockReset()
	// A fresh epoch retires every read an earlier test recorded.
	socketAuthenticated()
	zipEntries.length = 0
	zipSetup.fail = false
	testQueryClient.clear()
	useNotesInflightStore.setState({ inflightContent: {} })
})

afterEach(() => {
	onlineManager.setOnline(true)
})

describe("exportNote", () => {
	it("downloads a decryptable note under its type-faithful filename", async () => {
		const note = mockNote({ title: "recipe", noteType: "md" })
		getNoteContent.mockResolvedValueOnce("# body")

		await expect(exportNote(note)).resolves.toStrictEqual({ status: "success" })
		expect(downloadBlob).toHaveBeenCalledTimes(1)
		expect(downloadBlob.mock.calls[0]?.[0]).toBe("recipe.md")
	})

	it("reports an error and downloads nothing when the content never decrypted", async () => {
		getNoteContent.mockResolvedValueOnce(undefined)

		const outcome = await exportNote(mockNote())

		expect(outcome.status).toBe("error")
		expect(downloadBlob).not.toHaveBeenCalled()
	})

	it("exports an EMPTY note as a real empty file (empty is not undecryptable)", async () => {
		getNoteContent.mockResolvedValueOnce("")

		await expect(exportNote(mockNote())).resolves.toStrictEqual({ status: "success" })
		expect(downloadBlob).toHaveBeenCalledTimes(1)
	})

	// Export stays enabled offline, so it must read what the editor shows — the queued edit — not the
	// server's pre-edit content. A "backup" missing everything just typed is worse than no backup.
	it("exports a queued outbox edit with a COLD content cache, never round-tripping to the SDK", async () => {
		const note = mockNote()
		useNotesInflightStore.setState({ inflightContent: { [note.uuid]: [{ timestamp: 1, note, content: "typed offline" }] } })

		await expect(exportNote(note)).resolves.toStrictEqual({ status: "success" })
		expect(getNoteContent).not.toHaveBeenCalled()
		expect(downloadBlob).toHaveBeenCalledTimes(1)
	})
})

describe("exportAllNotes", () => {
	// A failure to set up the archive must take the error outcome, not reject.
	it("reports an error and downloads nothing when the archive cannot be set up", async () => {
		zipSetup.fail = true
		getNoteContent.mockResolvedValue("body")

		const outcome = await exportAllNotes([mockNote({ uuid: testUuid("a") })])

		expect(outcome.status).toBe("error")
		expect(getNoteContent).not.toHaveBeenCalled()
		expect(downloadBlob).not.toHaveBeenCalled()
	})

	it("skips a note whose content never decrypted and zips only the readable ones", async () => {
		const readable = mockNote({ uuid: testUuid("a"), title: "readable" })
		const unreadable = mockNote({ uuid: testUuid("b"), title: "unreadable" })

		getNoteContent.mockImplementation(note => Promise.resolve(note.uuid === readable.uuid ? "body" : undefined))

		await expect(exportAllNotes([readable, unreadable])).resolves.toStrictEqual({ status: "success", skipped: 1 })
		expect(zipEntries.map(entry => entry.name)).toStrictEqual(["readable.txt"])
		expect(downloadBlob).toHaveBeenCalledTimes(1)
	})

	it("skips a metadata-undecryptable note without ever fetching its content", async () => {
		const readable = mockNote({ uuid: testUuid("a"), title: "readable" })
		const ghost = undecryptableNote({ uuid: testUuid("b") })

		getNoteContent.mockResolvedValue("body")

		await expect(exportAllNotes([readable, ghost])).resolves.toStrictEqual({ status: "success", skipped: 1 })
		expect(zipEntries.map(entry => entry.name)).toStrictEqual(["readable.txt"])
		expect(getNoteContent).toHaveBeenCalledExactlyOnceWith(readable)
	})

	it("produces no archive at all when every exportable note is skipped", async () => {
		getNoteContent.mockResolvedValue(undefined)

		await expect(exportAllNotes([mockNote({ uuid: testUuid("a") }), mockNote({ uuid: testUuid("b") })])).resolves.toStrictEqual({
			status: "success",
			skipped: 2
		})
		expect(zipEntries).toHaveLength(0)
		expect(downloadBlob).not.toHaveBeenCalled()
	})

	it("zips one entry per note when titles collide with a generated suffix or differ only in case", async () => {
		getNoteContent.mockResolvedValue("body")

		await expect(
			exportAllNotes([
				mockNote({ uuid: testUuid("a"), title: "Foo" }),
				mockNote({ uuid: testUuid("b"), title: "Foo (2)" }),
				mockNote({ uuid: testUuid("c"), title: "foo" })
			])
		).resolves.toStrictEqual({ status: "success", skipped: 0 })

		const names = zipEntries.map(entry => entry.name)

		expect(names).toHaveLength(3)
		expect(new Set(names.map(name => name.toLowerCase())).size).toBe(3)
	})

	it("excludes trashed notes from both the archive and the skip count", async () => {
		const active = mockNote({ uuid: testUuid("a"), title: "active" })
		const trashed = mockNote({ uuid: testUuid("b"), title: "trashed", trash: true })

		getNoteContent.mockResolvedValue("body")

		await expect(exportAllNotes([active, trashed])).resolves.toStrictEqual({ status: "success", skipped: 0 })
		expect(zipEntries.map(entry => entry.name)).toStrictEqual(["active.txt"])
	})

	it("fetches sequentially, never as a parallel burst", async () => {
		const first = mockNote({ uuid: testUuid("a"), title: "first" })
		const second = mockNote({ uuid: testUuid("b"), title: "second" })
		let inFlight = 0
		let maxInFlight = 0

		getNoteContent.mockImplementation(async () => {
			inFlight += 1
			maxInFlight = Math.max(maxInFlight, inFlight)

			await Promise.resolve()

			inFlight -= 1

			return "body"
		})

		await exportAllNotes([first, second])

		expect(maxInFlight).toBe(1)
		expect(getNoteContent.mock.calls.map(call => call[0])).toStrictEqual([first, second])
	})

	it("zips an unsynced outbox edit ahead of the older content the last push left in the cache", async () => {
		const note = mockNote({ uuid: testUuid("a"), title: "draft" })
		testQueryClient.setQueryData(noteContentQueryKey(note.uuid), "synced old")
		useNotesInflightStore.setState({ inflightContent: { [note.uuid]: [{ timestamp: 1, note, content: "typed new" }] } })

		await exportAllNotes([note])

		expect(zipEntries).toStrictEqual([{ name: "draft.txt", content: "typed new" }])
		expect(getNoteContent).not.toHaveBeenCalled()
	})

	it("reuses a cached body a read confirmed under the live socket", async () => {
		const note = mockNote({ uuid: testUuid("a"), title: "warm" })
		getNoteContent.mockResolvedValueOnce("cached body")
		await noteContentQueryRead(note)
		getNoteContent.mockClear()

		await exportAllNotes([note])

		expect(getNoteContent).not.toHaveBeenCalled()
		expect(zipEntries).toStrictEqual([{ name: "warm.txt", content: "cached body" }])
	})

	it("reads the current body over an unconfirmed cached one, leaving the cache alone", async () => {
		const note = mockNote({ uuid: testUuid("a"), title: "restored" })
		testQueryClient.setQueryData(noteContentQueryKey(note.uuid), "restored body", { updatedAt: 1 })
		getNoteContent.mockResolvedValueOnce("edited elsewhere")

		await exportAllNotes([note])

		expect(getNoteContent).toHaveBeenCalledExactlyOnceWith(note)
		expect(zipEntries).toStrictEqual([{ name: "restored.txt", content: "edited elsewhere" }])
		expect(testQueryClient.getQueryState(noteContentQueryKey(note.uuid))).toMatchObject({ data: "restored body", dataUpdatedAt: 1 })
	})

	it("uses the cached body offline, confirmed or not", async () => {
		const note = mockNote({ uuid: testUuid("a"), title: "offline" })
		testQueryClient.setQueryData(noteContentQueryKey(note.uuid), "restored body")
		onlineManager.setOnline(false)

		await exportAllNotes([note])

		expect(getNoteContent).not.toHaveBeenCalled()
		expect(zipEntries).toStrictEqual([{ name: "offline.txt", content: "restored body" }])
	})

	it("reports a failed online read instead of exporting the unconfirmed cached body", async () => {
		const note = mockNote({ uuid: testUuid("a") })
		testQueryClient.setQueryData(noteContentQueryKey(note.uuid), "restored body")
		getNoteContent.mockRejectedValueOnce(new Error("network"))

		await expect(exportAllNotes([note])).resolves.toMatchObject({ status: "error" })
		expect(downloadBlob).not.toHaveBeenCalled()
	})

	it("exports what was typed while the read ran, queued or already pushed", async () => {
		const queued = mockNote({ uuid: testUuid("a"), title: "queued" })
		const pushed = mockNote({ uuid: testUuid("b"), title: "pushed" })
		testQueryClient.setQueryData(noteContentQueryKey(queued.uuid), "restored body")
		testQueryClient.setQueryData(noteContentQueryKey(pushed.uuid), "restored body")
		getNoteContent.mockImplementation(note => {
			if (note.uuid === queued.uuid) {
				// Typed back to the cached text: still the newest version.
				useNotesInflightStore.setState({ inflightContent: { [note.uuid]: [{ timestamp: 1, note, content: "restored body" }] } })
			} else {
				testQueryClient.setQueryData(noteContentQueryKey(note.uuid), "typed and pushed")
			}

			return Promise.resolve("read before typing")
		})

		await exportAllNotes([queued, pushed])

		expect(zipEntries.map(entry => entry.content)).toStrictEqual(["restored body", "typed and pushed"])
	})

	it("names every entry so that Windows can create it", async () => {
		getNoteContent.mockResolvedValue("body")

		const titles = ["Wed Dec 23 2026 14:05:33", "a:b", "a?b", "con", "<x>|*", "Foo (2)"]

		await exportAllNotes(titles.map((title, index) => mockNote({ uuid: testUuid(String(index)), title })))

		expect(zipEntries.map(entry => entry.name)).toStrictEqual([
			"Wed Dec 23 2026 14_05_33.txt",
			"a_b.txt",
			"a_b (2).txt",
			"con_.txt",
			"_x___.txt",
			"Foo (2).txt"
		])
	})

	it("keeps two identical over-long titles apart within 255 bytes, extension included", async () => {
		getNoteContent.mockResolvedValue("body")

		await exportAllNotes(["a", "b"].map(label => mockNote({ uuid: testUuid(label), title: "\u00e9".repeat(200) })))

		const names = zipEntries.map(entry => entry.name)

		expect(new Set(names).size).toBe(2)
		expect(names[1]).toMatch(/ \(2\)\.txt$/)

		for (const name of names) {
			expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(255)
			expect(name.endsWith(".txt")).toBe(true)
		}
	})
})
