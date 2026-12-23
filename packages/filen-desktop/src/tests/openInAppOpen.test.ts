import path from "node:path"
import type { DesktopOpenItem, DesktopTransferOutcome, DesktopTransferResult, DesktopTransferStart } from "@filen/shared/desktop"
import type { LocalPlatform } from "@filen/shared/localName"
import { describe, expect, test, vi } from "vitest"
import { codedError } from "../main/atomicFile.ts"
import type { CopySnapshot, JournalEntry, JournalStatus, OpenJournal } from "../main/openInApp/journal.ts"
import { localCopyName, openCopy, type OpenCopyDeps, unconfirmedExecutableName } from "../main/openInApp/open.ts"
import { openCopiesRoot } from "../shared/tempLayout.ts"
import type { DownloadWatch, TransfersService } from "../main/transfers/service.ts"

const ROOT = path.resolve("open-copies")
const USER = "1"
const UUID = "11111111-1111-4111-8111-111111111111"
const NEWER = "44444444-4444-4444-8444-444444444444"
const STABLE = "22222222-2222-4222-8222-222222222222"
const SNAPSHOT: CopySnapshot = { size: 5, mtimeNs: "1000" }

function item(overrides: Partial<DesktopOpenItem> = {}): DesktopOpenItem {
	return {
		uuid: UUID,
		stableUuid: STABLE,
		name: "report.docx",
		size: 5,
		file: { variant: "AnyFile.File", value: `{"uuid":"${UUID}"}` },
		writable: true,
		...overrides
	}
}

function memoryJournal(initial: JournalEntry[] = []) {
	const entries = new Map(initial.map(entry => [entry.id, entry]))
	let status: JournalStatus = "ok"
	let readable = true
	const journal: OpenJournal = {
		// As the real journal: nothing is known while it is unreadable.
		entries: userId => (status === "unreadable" ? [] : [...entries.values()].filter(entry => entry.userId === userId)),
		all: () => (status === "unreadable" ? [] : [...entries.values()]),
		put: entry => {
			if (status === "unreadable") {
				return Promise.reject(codedError("journalUnreadable"))
			}

			entries.set(entry.id, entry)

			return Promise.resolve()
		},
		update: (id, change) => {
			if (status === "unreadable") {
				return Promise.reject(codedError("journalUnreadable"))
			}

			const existing = entries.get(id)

			if (existing === undefined) {
				return Promise.resolve(null)
			}

			const next = change(existing)

			entries.set(id, next)

			return Promise.resolve(next)
		},
		remove: id => {
			entries.delete(id)

			return Promise.resolve()
		},
		status: () => status,
		sweepAllowed: () => status === "ok",
		reload: () => {
			if (readable) {
				status = "ok"
			}

			return Promise.resolve(readable)
		}
	}

	return {
		journal,
		entries,
		unreadable: (forGood: boolean) => {
			status = "unreadable"
			readable = !forGood
		}
	}
}

function setup(
	options: {
		platform?: LocalPlatform
		outcome?: DesktopTransferOutcome
		openPath?: (target: string) => string
		entries?: JournalEntry[]
		existing?: string[]
	} = {}
) {
	const files = new Map<string, CopySnapshot>((options.existing ?? []).map(file => [file, SNAPSHOT]))
	let sessions = 0
	const dirs = new Map<string, string>()
	const deleted: string[] = []
	const warnings: string[] = []
	const { journal, entries, unreadable } = memoryJournal(options.entries)
	const settle = (watch: DownloadWatch, target: string) => {
		const outcome = options.outcome ?? "done"

		if (outcome === "done") {
			files.set(target, SNAPSHOT)
		}

		queueMicrotask(() => {
			watch.onSettled({
				id: "row",
				outcome,
				...(outcome === "error" ? { error: { code: "localMissing" as const } } : {}),
				path: outcome === "done" ? target : null
			})
		})
	}
	const started: DesktopTransferResult<DesktopTransferStart> = { ok: true, value: { status: "started", ids: ["row"] } }
	const startDownload = vi.fn<TransfersService["startDownload"]>(request => {
		const destination = request.destination

		if (destination.kind !== "exact" || request.watch === undefined) {
			throw new Error("an exact watched download expected")
		}

		settle(request.watch, destination.path)

		return Promise.resolve(started)
	})
	const startStoredDownload = vi.fn<TransfersService["startStoredDownload"]>(request => {
		settle(request.watch, request.target)

		return Promise.resolve(started)
	})
	const openPath = vi.fn((target: string) => Promise.resolve(options.openPath?.(target) ?? ""))
	const deps: OpenCopyDeps = {
		root: ROOT,
		temp: {
			sessionDir: id => {
				let dir = dirs.get(id)

				if (dir === undefined) {
					dir = path.join(ROOT, `s-abc${String(sessions++).padStart(3, "0")}`)
					dirs.set(id, dir)
				}

				return Promise.resolve(dir)
			},
			deleteNow: id => {
				const dir = dirs.get(id)

				if (dir !== undefined) {
					deleted.push(dir)

					for (const file of files.keys()) {
						if (path.dirname(file) === dir) {
							files.delete(file)
						}
					}
				}

				return Promise.resolve()
			}
		},
		transfers: { startDownload, startStoredDownload },
		journal,
		openPath,
		lstat: file => Promise.resolve(files.get(file) ?? null),
		platform: options.platform ?? "darwin",
		now: () => 1_000,
		log: { warn: message => warnings.push(message) }
	}

	return { deps, startDownload, startStoredDownload, openPath, entries, deleted, files, unreadable, warnings }
}

function entryOf(overrides: Partial<JournalEntry> = {}): JournalEntry {
	return {
		id: "e1",
		userId: USER,
		path: path.join(ROOT, "s-old000", "report.docx"),
		sessionId: "e1",
		uuid: UUID,
		stableUuid: STABLE,
		name: "report.docx",
		writable: true,
		openedAt: 1,
		opened: SNAPSHOT,
		uploaded: null,
		state: "watching",
		attention: null,
		...overrides
	}
}

function valueOf<T>(result: DesktopTransferResult<T>): T {
	if (!result.ok) {
		throw new Error(`not ok: ${result.error.code}`)
	}

	return result.value
}

describe("open in app: opening a copy", () => {
	test("a file is downloaded into a fresh session directory as an open row, then opened", async () => {
		const { deps, startDownload, startStoredDownload, openPath, entries } = setup()
		const entry = valueOf(await openCopy(deps, USER, item()))

		expect(path.dirname(path.dirname(entry.path))).toBe(ROOT)
		expect(path.basename(entry.path)).toBe("report.docx")
		expect(startStoredDownload).not.toHaveBeenCalled()
		expect(startDownload).toHaveBeenCalledTimes(1)
		expect(startDownload.mock.calls[0]?.[0]).toMatchObject({
			items: [{ kind: "file", ref: item().file, name: "report.docx", size: 5 }],
			destination: { kind: "exact", path: entry.path, conflict: "replace" },
			origin: "open",
			revealable: false
		})
		expect(openPath).toHaveBeenCalledWith(entry.path)
		expect(entry).toMatchObject({
			userId: USER,
			uuid: UUID,
			stableUuid: STABLE,
			name: "report.docx",
			writable: true,
			openedAt: 1_000,
			opened: SNAPSHOT,
			uploaded: null,
			state: "watching",
			attention: null
		})
		expect([...entries.values()]).toEqual([entry])
	})

	test("a store-only entry is copied by downloadStored", async () => {
		const { deps, startDownload, startStoredDownload } = setup()
		const entry = valueOf(await openCopy(deps, USER, item({ file: null })))

		expect(startDownload).not.toHaveBeenCalled()
		expect(startStoredDownload.mock.calls[0]?.[0]).toMatchObject({ uuid: UUID, name: "report.docx", size: 5, target: entry.path })
	})

	test("re-opening reuses the live copy, unsynced change included, with no download", async () => {
		const live = entryOf({ state: "waiting", uploaded: null })
		const { deps, startDownload, startStoredDownload, openPath } = setup({ entries: [live], existing: [live.path] })

		expect(valueOf(await openCopy(deps, USER, item()))).toEqual(live)
		expect(startDownload).not.toHaveBeenCalled()
		expect(startStoredDownload).not.toHaveBeenCalled()
		expect(openPath).toHaveBeenCalledWith(live.path)
	})

	test("a writable open of a version open read-only makes that copy writable before it opens it, with no download", async () => {
		const readOnly = entryOf({ writable: false, stableUuid: null, state: "idle" })
		const { deps, startDownload, openPath, entries } = setup({ entries: [readOnly], existing: [readOnly.path] })
		const opened = valueOf(await openCopy(deps, USER, item()))

		expect(opened).toEqual({ ...readOnly, writable: true, stableUuid: STABLE, state: "idle" })
		expect(entries.get(readOnly.id)).toEqual(opened)
		expect(startDownload).not.toHaveBeenCalled()
		expect(openPath).toHaveBeenCalledWith(readOnly.path)
	})

	test("a read-only open of a version open writable reuses that copy as it is", async () => {
		const live = entryOf()
		const { deps, startDownload, entries } = setup({ entries: [live], existing: [live.path] })

		expect(valueOf(await openCopy(deps, USER, item({ writable: false, stableUuid: null })))).toEqual(live)
		expect(entries.get(live.id)).toEqual(live)
		expect(startDownload).not.toHaveBeenCalled()
	})

	test("re-opening never reuses another user's copy", async () => {
		const other = entryOf({ userId: "2" })
		const { deps, startDownload } = setup({ entries: [other], existing: [other.path] })
		const entry = valueOf(await openCopy(deps, USER, item()))

		expect(entry.path).not.toBe(other.path)
		expect(startDownload).toHaveBeenCalledTimes(1)
	})

	test("re-opening a stale copy downloads the newer version into a fresh copy", async () => {
		const stale = entryOf({ state: "stale" })
		const { deps, startDownload, entries } = setup({ entries: [stale], existing: [stale.path] })
		const fresh = valueOf(await openCopy(deps, USER, item()))
		const newer = valueOf(await openCopy(deps, USER, item({ uuid: NEWER })))

		expect(startDownload).toHaveBeenCalledTimes(2)
		expect(fresh.path).not.toBe(stale.path)
		expect(newer.path).not.toBe(fresh.path)
		// The stale copy stays until its sweep.
		expect(entries.get(stale.id)).toEqual(stale)
	})

	test("a copy gone on disk is downloaded again; its entry is left for the service to settle", async () => {
		const gone = entryOf()
		const { deps, startDownload, entries } = setup({ entries: [gone] })
		const entry = valueOf(await openCopy(deps, USER, item()))

		expect(startDownload).toHaveBeenCalledTimes(1)
		// Files saved beside it (a Save As) stay journaled until the service looked at its directory.
		expect(entries.get(gone.id)).toEqual(gone)
		expect(entries.get(entry.id)).toEqual(entry)
	})

	test("re-opening a newer version while the old copy holds an unsynced edit reopens that copy", async () => {
		const edited = entryOf({ state: "stale" })
		const clean = entryOf({ id: "e2", sessionId: "e2", path: path.join(ROOT, "s-cln000", "report.docx") })
		const { deps, startDownload, openPath, files } = setup({ entries: [edited], existing: [edited.path] })

		files.set(edited.path, { size: 9, mtimeNs: "9000" })
		expect(valueOf(await openCopy(deps, USER, item({ uuid: NEWER })))).toEqual(edited)
		expect(startDownload).not.toHaveBeenCalled()
		expect(openPath).toHaveBeenCalledWith(edited.path)

		// Without an edit, the newer version opens fresh.
		const second = setup({ entries: [clean], existing: [clean.path] })

		expect(valueOf(await openCopy(second.deps, USER, item({ uuid: NEWER }))).path).not.toBe(clean.path)
		expect(second.startDownload).toHaveBeenCalledTimes(1)
	})

	test("odd names stay one file in the session directory and keep their cloud name", async () => {
		for (const [platform, name, local] of [
			["darwin", "../x.txt", ".._x.txt"],
			["linux", "a/b.txt", "a_b.txt"],
			["win32", "CON.txt", "CON_.txt"],
			["win32", "notes:secret.txt", "notes_secret.txt"],
			["win32", "a\\..\\b.txt", "a_.._b.txt"]
		] as const) {
			const { deps, startDownload } = setup({ platform })
			const entry = valueOf(await openCopy(deps, USER, item({ name })))

			expect(path.dirname(path.dirname(entry.path)), name).toBe(ROOT)
			expect(path.basename(entry.path), name).toBe(local)
			expect(entry.name, name).toBe(name)
			expect(startDownload.mock.calls[0]?.[0].items[0]?.name, name).toBe(name)
		}

		const dir = "C:\\Users\\someone with a long name\\AppData\\Local\\Filen\\open-copies\\s-abc123"
		const long = `${"é".repeat(125)}abcd.txt`

		for (const name of [long, `${"a".repeat(251)}.txt`, `${"a".repeat(170)}${"😀".repeat(20)}.txt`]) {
			const local = localCopyName(name, dir, "win32")

			expect(path.win32.join(dir, local).length, name).toBeLessThanOrEqual(259)
			expect(path.win32.dirname(path.win32.join(dir, local))).toBe(dir)
			expect(local.endsWith(".txt")).toBe(true)
			// No lone surrogate half.
			expect(local).toBe(Buffer.from(local, "utf8").toString("utf8"))
		}

		expect(localCopyName("short.txt", dir, "win32")).toBe("short.txt")
		// Only win32 cuts by path length.
		expect(localCopyName(`${"a".repeat(251)}.txt`, dir, "darwin")).toBe(`${"a".repeat(251)}.txt`)
	})

	test("the temp root (with the journal) is under LOCALAPPDATA on Windows, in userData elsewhere", () => {
		expect(openCopiesRoot({ platform: "win32", userData: "C:\\Roaming\\Filen", localBase: "C:\\Local\\Filen" })).toBe(
			"C:\\Local\\Filen\\open-copies"
		)
		expect(openCopiesRoot({ platform: "darwin", userData: "/u/Filen", localBase: "/l" })).toBe("/u/Filen/open-copies")
		expect(openCopiesRoot({ platform: "linux", userData: "/u/Filen", localBase: "/l" })).toBe("/u/Filen/open-copies")
	})

	test("a shared (not writable) item opens without a watching entry", async () => {
		const { deps } = setup()

		expect(valueOf(await openCopy(deps, USER, item({ writable: false, file: { variant: "AnyFile.Shared", value: "{}" } }))).state).toBe(
			"idle"
		)
		expect(valueOf(await openCopy(deps, USER, item({ uuid: NEWER, stableUuid: null }))).state).toBe("idle")
	})

	test("a store-only entry with a lineage opens watching", async () => {
		const { deps } = setup()

		expect(valueOf(await openCopy(deps, USER, item({ file: null }))).state).toBe("watching")
	})

	test("an openPath refusal removes the session and the entry", async () => {
		const { deps, entries, deleted, files } = setup({ openPath: () => "no app for this type" })
		const result = await openCopy(deps, USER, item())

		// The OS's text can name the path: never sent to the page.
		expect(result).toEqual({ ok: false, error: { code: "unknown", message: "openPathRefused" } })
		expect(entries.size).toBe(0)
		expect(deleted).toHaveLength(1)
		expect(files.size).toBe(0)
	})

	test("an openPath refusal of a reused copy keeps it and its entry", async () => {
		const live = entryOf({ state: "waiting" })
		const { deps, entries, deleted } = setup({ entries: [live], existing: [live.path], openPath: () => "refused" })

		expect(await openCopy(deps, USER, item())).toEqual({ ok: false, error: { code: "unknown", message: "openPathRefused" } })
		expect(entries.get(live.id)).toEqual(live)
		expect(deleted).toEqual([])
	})

	test("a failed or cancelled download deletes the session and writes no entry", async () => {
		for (const outcome of ["error", "cancelled"] as const) {
			const { deps, entries, deleted, openPath } = setup({ outcome })
			const result = await openCopy(deps, USER, item())

			expect(result.ok, outcome).toBe(false)
			expect(entries.size).toBe(0)
			expect(deleted).toHaveLength(1)
			expect(openPath).not.toHaveBeenCalled()
		}
	})

	test("a journal that cannot be written fails the open, deletes the session and opens nothing", async () => {
		const { deps, unreadable, startDownload, openPath, deleted } = setup()

		unreadable(true)

		const result = await openCopy(deps, USER, item())

		expect(result).toMatchObject({ ok: false, error: { code: "unknown" } })
		expect(startDownload).not.toHaveBeenCalled()
		expect(openPath).not.toHaveBeenCalled()
		// Refused before any session directory was made: nothing to delete.
		expect(deleted).toEqual([])

		// A put that rejects after the download.
		const later = setup()

		later.deps.journal.put = () => Promise.reject(codedError("journalUnreadable"))

		expect(await openCopy(later.deps, USER, item())).toMatchObject({ ok: false, error: { code: "unknown" } })
		expect(later.openPath).not.toHaveBeenCalled()
		expect(later.deleted).toHaveLength(1)
		expect(later.files.size).toBe(0)
	})

	test("an unreadable journal is read again before a live copy is looked for", async () => {
		const live = entryOf({ state: "waiting" })
		const { deps, unreadable, startDownload, openPath } = setup({ entries: [live], existing: [live.path] })

		unreadable(false)

		expect(valueOf(await openCopy(deps, USER, item()))).toEqual(live)
		expect(startDownload).not.toHaveBeenCalled()
		expect(openPath).toHaveBeenCalledWith(live.path)
	})

	test("a reused copy that cannot be read, or lies outside the root, is refused and kept", async () => {
		const live = entryOf()
		const denied = setup({ entries: [live], existing: [live.path] })

		denied.deps.lstat = () => Promise.reject(Object.assign(new Error("denied"), { code: "EACCES" }))

		expect(await openCopy(denied.deps, USER, item())).toEqual({ ok: false, error: { code: "localDenied", message: "EACCES" } })
		expect(denied.entries.get(live.id)).toEqual(live)
		expect(denied.startDownload).not.toHaveBeenCalled()

		const outside = entryOf({ path: path.resolve("elsewhere", "s-old000", "report.docx") })
		const moved = setup({ entries: [outside], existing: [outside.path] })

		expect(await openCopy(moved.deps, USER, item())).toMatchObject({ ok: false, error: { code: "invalidItem" } })
		expect(moved.openPath).not.toHaveBeenCalled()
		expect(moved.startDownload).not.toHaveBeenCalled()
	})

	test("a journal remove that fails is logged by id only", async () => {
		const { deps, warnings } = setup({ openPath: () => "/secret/path" })

		deps.journal.remove = () => Promise.reject(Object.assign(new Error("/secret/path"), { code: "EIO" }))

		expect((await openCopy(deps, USER, item())).ok).toBe(false)
		expect(warnings).toHaveLength(1)
		expect(warnings[0]).toMatch(/^open-in-app: entry [0-9a-f-]+ not removed: EIO$/)
	})

	test("an unreadable journal that reads again opens as usual", async () => {
		const { deps, unreadable } = setup()

		unreadable(false)

		expect(valueOf(await openCopy(deps, USER, item())).state).toBe("watching")
	})

	test("an executable opens only once main was told it was confirmed", async () => {
		for (const name of ["setup.exe", "run.command", "setup.exe. "]) {
			const { deps, startDownload, openPath } = setup({ platform: "win32" })

			expect(await openCopy(deps, USER, item({ name })), name).toMatchObject({ ok: false, error: { code: "invalidItem" } })
			expect(startDownload).not.toHaveBeenCalled()
			expect(openPath).not.toHaveBeenCalled()
			expect(valueOf(await openCopy(deps, USER, item({ name }), { confirmedExecutable: true })).state).toBe("watching")
		}

		const live = entryOf({ path: path.join(ROOT, "s-old000", "run.bat"), name: "run.bat" })
		const reused = setup({ entries: [live], existing: [live.path] })

		expect(await openCopy(reused.deps, USER, item({ name: "run.bat" }))).toMatchObject({ ok: false, error: { code: "invalidItem" } })
		expect(reused.openPath).not.toHaveBeenCalled()

		// Asked by the name that was refused: the copy the OS opens, when only it is executable.
		const renamed = setup({ entries: [live], existing: [live.path] })

		expect(unconfirmedExecutableName(await openCopy(renamed.deps, USER, item({ name: "notes.txt" })))).toBe("run.bat")
		expect(unconfirmedExecutableName(await openCopy(setup().deps, USER, item({ name: "setup.exe" })))).toBe("setup.exe")
		expect(unconfirmedExecutableName(await openCopy(setup().deps, USER, item()))).toBeNull()
	})

	test("a colon, kept in the local name off Windows, does not hide an executable", async () => {
		for (const platform of ["darwin", "linux"] as const) {
			for (const name of ["Report 12:30.command", "notes.txt:run.desktop", "setup.exe:x"]) {
				const { deps, startDownload, openPath } = setup({ platform })

				expect(unconfirmedExecutableName(await openCopy(deps, USER, item({ name }))), `${platform} ${name}`).toBe(name)
				expect(startDownload).not.toHaveBeenCalled()
				expect(openPath).not.toHaveBeenCalled()
			}

			const plain = setup({ platform })

			expect(valueOf(await openCopy(plain.deps, USER, item({ name: "Report 12:30.pdf" }))).state).toBe("watching")
			expect(plain.openPath).toHaveBeenCalledTimes(1)
		}
	})

	test("a target outside the temp root is refused before any download", async () => {
		const { deps, startDownload, startStoredDownload } = setup()

		deps.temp.sessionDir = () => Promise.resolve(path.resolve("elsewhere", "s-abc000"))

		expect(await openCopy(deps, USER, item())).toMatchObject({ ok: false, error: { code: "invalidItem" } })
		expect(await openCopy(deps, USER, item({ file: null }))).toMatchObject({ ok: false, error: { code: "invalidItem" } })
		expect(startDownload).not.toHaveBeenCalled()
		expect(startStoredDownload).not.toHaveBeenCalled()
	})
})
