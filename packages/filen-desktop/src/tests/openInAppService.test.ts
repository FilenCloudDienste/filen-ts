import path from "node:path"
import type {
	DesktopOpenEvent,
	DesktopOpenItem,
	DesktopTransferResult,
	DesktopTransferStart,
	DesktopUploadParent
} from "@filen/shared/desktop"
import { describe, expect, test, vi } from "vitest"
import { codedError } from "../main/atomicFile.ts"
import type { CloudState } from "../main/openInApp/decide.ts"
import type { CopySnapshot, JournalEntry, JournalStatus, OpenJournal } from "../main/openInApp/journal.ts"
import { ORPHAN_MAX_AGE_MS } from "../main/openInApp/open.ts"
import {
	createOpenInAppService,
	isEditorLeftover,
	moveIntoDirectory,
	type OpenInAppDeps,
	SAVE_DEBOUNCE_MS
} from "../main/openInApp/service.ts"
import type { Page } from "../main/pages.ts"
import type { TransfersService, UploadSettle } from "../main/transfers/service.ts"

const ROOT = path.resolve("open-copies")
const USER = "1"
const OTHER = "2"
const UUID = "11111111-1111-4111-8111-111111111111"
const STABLE = "22222222-2222-4222-8222-222222222222"
const HEAD = "33333333-3333-4333-8333-333333333333"
const COPY = "44444444-4444-4444-8444-444444444444"
const SUBDIR = "55555555-5555-4555-8555-555555555555"
const DAY = 24 * 60 * 60 * 1000
const NOW = 100 * DAY
const OPENED: CopySnapshot = { size: 5, mtimeNs: "1000" }
const V1: CopySnapshot = { size: 6, mtimeNs: "2000" }
const V2: CopySnapshot = { size: 7, mtimeNs: "3000" }
const ROOT_PARENT: DesktopUploadParent = {
	uuid: "66666666-6666-4666-8666-666666666666",
	ref: { variant: "AnyNormalDir.Root", value: "{}" }
}
const DIR_PARENT: DesktopUploadParent = { uuid: SUBDIR, ref: { variant: "AnyNormalDir.Dir", value: `{"uuid":"${SUBDIR}"}` } }

function copyPath(session: string, name = "report.docx"): string {
	return path.join(ROOT, session, name)
}

function entryOf(overrides: Partial<JournalEntry> = {}): JournalEntry {
	return {
		id: "e1",
		userId: USER,
		path: copyPath("s-abc000"),
		sessionId: "e1",
		uuid: UUID,
		stableUuid: STABLE,
		name: "report.docx",
		writable: true,
		openedAt: NOW - 1000,
		opened: OPENED,
		uploaded: null,
		state: "watching",
		attention: null,
		...overrides
	}
}

function same(overrides: Partial<{ uuid: string; name: string; parent: DesktopUploadParent }> = {}): DesktopTransferResult<CloudState> {
	return { ok: true, value: { verdict: "same", uuid: UUID, name: "report.docx", parent: ROOT_PARENT, ...overrides } }
}

function memoryJournal(initial: JournalEntry[]) {
	const entries = new Map(initial.map(entry => [entry.id, entry]))
	const state: { status: JournalStatus; failWrites: boolean } = { status: "ok", failWrites: false }
	// While held, writes queue in order (as the real journal's serial writes) until release().
	let held: (() => void)[] | null = null
	const write = <T>(run: () => T): Promise<T> => {
		if (state.status === "unreadable") {
			return Promise.reject(codedError("journalUnreadable"))
		}

		if (state.failWrites) {
			return Promise.reject(codedError("ENOSPC"))
		}

		const queue = held

		return queue === null ? Promise.resolve(run()) : new Promise<T>(done => queue.push(() => done(run())))
	}
	const hold = () => {
		held = []
	}
	const release = () => {
		const queue = held ?? []

		held = null

		for (const run of queue) {
			run()
		}
	}
	const journal: OpenJournal = {
		entries: userId => (state.status === "unreadable" ? [] : [...entries.values()].filter(entry => entry.userId === userId)),
		all: () => (state.status === "unreadable" ? [] : [...entries.values()]),
		put: entry =>
			write(() => {
				entries.set(entry.id, entry)
			}),
		update: (id, change) =>
			write(() => {
				const existing = entries.get(id)

				if (existing === undefined) {
					return null
				}

				const next = change(existing)

				entries.set(id, next)

				return next
			}),
		remove: id => {
			entries.delete(id)

			return Promise.resolve()
		},
		status: () => state.status,
		sweepAllowed: () => state.status === "ok",
		reload: () => Promise.resolve(state.status !== "unreadable")
	}

	return { journal, entries, state, hold, release }
}

interface Upload {
	request: Parameters<TransfersService["startUpload"]>[0]
	settle(row: Partial<UploadSettle>): void
}

function setup(options: { entries?: JournalEntry[]; files?: [string, CopySnapshot][]; user?: string | null } = {}) {
	let clock = NOW
	const timers: { at: number; run: () => void; cancelled: boolean }[] = []
	const files = new Map<string, CopySnapshot>(options.files ?? (options.entries ?? []).map(entry => [entry.path, OPENED]))
	const lstatErrors: string[] = []
	const { journal, entries, state, hold, release } = memoryJournal(options.entries ?? [])
	const watchers: { dir: string; listener: (filename: string | null) => void; onError: (error: unknown) => void; closed: boolean }[] = []
	const uploads: Upload[] = []
	const startResults: DesktopTransferResult<DesktopTransferStart>[] = []
	const resolveResults: DesktopTransferResult<CloudState>[] = []
	const user = { value: options.user === undefined ? USER : options.user }
	const sent: DesktopOpenEvent[] = []
	let sessions = 0
	const startUpload = vi.fn<TransfersService["startUpload"]>(request => {
		const next = startResults.shift()

		if (next !== undefined) {
			return Promise.resolve(next)
		}

		uploads.push({
			request,
			settle: row => {
				request.uploadWatch?.onSettled({ id: "row", outcome: "done", uploadedUuid: null, uploadedStableUuid: null, ...row })
			}
		})

		return Promise.resolve({ ok: true, value: { status: "started", ids: ["row"] } })
	})
	const settleDownload = (watch: { onSettled(row: { id: string; outcome: "done"; path: string }): void }, target: string) => {
		files.set(target, OPENED)
		queueMicrotask(() => {
			watch.onSettled({ id: "row", outcome: "done", path: target })
		})
	}
	const started: DesktopTransferResult<DesktopTransferStart> = { ok: true, value: { status: "started", ids: ["row"] } }
	const startDownload = vi.fn<TransfersService["startDownload"]>(request => {
		if (request.destination.kind === "exact" && request.watch !== undefined) {
			settleDownload(request.watch, request.destination.path)
		}

		return Promise.resolve(started)
	})
	const resolve = vi.fn<OpenInAppDeps["resolve"]>(() => Promise.resolve(resolveResults.shift() ?? same()))
	const freeName = vi.fn<OpenInAppDeps["freeName"]>(args =>
		Promise.resolve({
			ok: true,
			value: {
				name:
					args.style === "editedCopy"
						? args.name.replace(".docx", " (edited copy).docx")
						: args.name.replace(".docx", " (1).docx")
			}
		})
	)
	const missingDirs = new Set<string>()
	// Paths holding something other than a regular file (a package directory an app saved): lstat reads them as null.
	const others = new Set<string>()
	const rm = vi.fn<OpenInAppDeps["unlinkFile"]>(target => {
		if (others.has(target)) {
			return Promise.reject(codedError("EISDIR"))
		}

		files.delete(target)

		return Promise.resolve()
	})
	const rmdir = vi.fn<OpenInAppDeps["rmdir"]>(dir =>
		Promise.resolve(![...files.keys(), ...others].some(file => path.dirname(file) === dir))
	)
	const failWatch = { value: 0 }
	const moveToDownloads = vi.fn<OpenInAppDeps["moveToDownloads"]>(paths =>
		Promise.resolve({
			dir: "/Downloads/Filen unsaved edits",
			moved: paths.filter(file => files.delete(file))
		})
	)
	const confirmSignOut = vi.fn(() => Promise.resolve(true))
	const raise = vi.fn()
	const notifyMoved = vi.fn()
	const notifyKept = vi.fn()
	const demandChanged = vi.fn()
	const showItemInFolder = vi.fn()
	const tempSweep = vi.fn<OpenInAppDeps["temp"]["sweep"]>(() => Promise.resolve())
	const openPath = vi.fn(() => Promise.resolve(""))
	const deps: OpenInAppDeps = {
		root: ROOT,
		temp: {
			sessionDir: () => Promise.resolve(path.join(ROOT, `s-new${String(sessions++).padStart(3, "0")}`)),
			deleteNow: () => Promise.resolve(),
			sweep: tempSweep
		},
		transfers: { startDownload, startStoredDownload: vi.fn(), startUpload },
		journal,
		openPath,
		lstat: file => {
			const error = lstatErrors.shift()

			return error === undefined ? Promise.resolve(files.get(file) ?? null) : Promise.reject(codedError(error))
		},
		platform: "darwin",
		now: () => clock,
		log: { info: vi.fn(), warn: vi.fn() },
		resolve,
		freeName,
		watch: (dir, listener, onError) => {
			if (failWatch.value > 0) {
				failWatch.value--

				throw codedError("EMFILE")
			}

			const watcher = { dir, listener, onError, closed: false }

			watchers.push(watcher)

			return {
				close: () => {
					watcher.closed = true
				}
			}
		},
		unlinkFile: rm,
		nodeKind: file => Promise.resolve(others.has(file) ? "other" : files.has(file) ? "file" : null),
		rmdir,
		listDir: dir =>
			missingDirs.has(dir)
				? Promise.reject(codedError("ENOENT"))
				: Promise.resolve([...files.keys(), ...others].filter(file => path.dirname(file) === dir).map(file => path.basename(file))),
		moveToDownloads,
		user: () => Promise.resolve(user.value),
		shell: { showItemInFolder },
		dialogs: { confirmSignOut },
		alerts: { raise, account: vi.fn(), stop: vi.fn() },
		notifyMoved,
		notifyKept,
		demandChanged,
		setTimer: (run, ms) => {
			const timer = { at: clock + ms, run, cancelled: false }

			timers.push(timer)

			return () => {
				timer.cancelled = true
			}
		}
	}
	const service = createOpenInAppService(deps)
	const page: Page = {
		id: 7,
		send: (_channel, payload) => {
			sent.push(payload as DesktopOpenEvent)
		}
	}
	const flush = async () => {
		for (let i = 0; i < 30; i++) {
			await new Promise(done => setImmediate(done))
		}
	}
	const advance = async (ms: number) => {
		const until = clock + ms

		for (;;) {
			const next = timers.filter(timer => !timer.cancelled && timer.at <= until).sort((a, b) => a.at - b.at)[0]

			if (next === undefined) {
				break
			}

			next.cancelled = true
			clock = next.at
			next.run()
			await flush()
		}

		clock = until
		await flush()
	}
	// The user writes the copy and the OS reports it under `filename`.
	const write = (file: string, snapshot: CopySnapshot | null, filename: string | null = path.basename(file)) => {
		if (snapshot === null) {
			files.delete(file)
		} else {
			files.set(file, snapshot)
		}

		for (const watcher of watchers) {
			if (!watcher.closed && watcher.dir === path.dirname(file)) {
				watcher.listener(filename)
			}
		}
	}
	const live = () => watchers.filter(watcher => !watcher.closed)
	const watchError = () => {
		for (const watcher of live()) {
			watcher.onError(codedError("EMFILE"))
		}
	}

	return {
		service,
		deps,
		entries,
		state,
		hold,
		release,
		files,
		lstatErrors,
		uploads,
		startResults,
		resolveResults,
		user,
		sent,
		page,
		startUpload,
		startDownload,
		resolve,
		freeName,
		rm,
		rmdir,
		moveToDownloads,
		confirmSignOut,
		raise,
		notifyMoved,
		notifyKept,
		demandChanged,
		showItemInFolder,
		tempSweep,
		flush,
		advance,
		write,
		live,
		watchError,
		failWatch,
		missingDirs,
		others
	}
}

async function resumed(context: ReturnType<typeof setup>) {
	await context.service.resume(USER)
	await context.flush()

	return context
}

describe("open in app: saving copies back", () => {
	test("a change is saved 2 s after the last write as a new version under the head's name and parent", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))
		const file = copyPath("s-abc000")

		context.service.subscribe(context.page, true)
		context.resolveResults.push(same({ name: "renamed.docx" }))
		context.write(file, V1)
		await context.advance(1500)
		context.write(file, V1)
		await context.advance(SAVE_DEBOUNCE_MS - 1)
		expect(context.resolve).not.toHaveBeenCalled()

		await context.advance(1)
		expect(context.resolve).toHaveBeenCalledWith({ stableUuid: STABLE, openedUuid: UUID })
		expect(context.startUpload).toHaveBeenCalledTimes(1)
		expect(context.uploads[0]?.request).toMatchObject({ path: file, parent: ROOT_PARENT, origin: "open", name: "renamed.docx" })

		context.uploads[0]?.settle({ uploadedUuid: HEAD, uploadedStableUuid: STABLE })
		await context.flush()
		expect(context.entries.get("e1")).toMatchObject({ uuid: HEAD, uploaded: V1, name: "renamed.docx", state: "watching" })
		expect(context.sent).toContainEqual({ t: "saved", name: "renamed.docx" })
		expect(context.freeName).not.toHaveBeenCalled()
	})

	test("a save in a subdirectory lands in that subdirectory as a new version", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))

		context.resolveResults.push(same({ parent: DIR_PARENT }))
		context.write(copyPath("s-abc000"), V1)
		await context.advance(SAVE_DEBOUNCE_MS)

		expect(context.uploads[0]?.request).toMatchObject({ parent: DIR_PARENT, name: "report.docx" })
		expect(context.freeName).not.toHaveBeenCalled()
	})

	test("an atomic replace or an NFD recreate is one save of the copy only", async () => {
		const name = "Résumé.docx"
		const file = copyPath("s-abc000", name)
		const context = await resumed(setup({ entries: [entryOf({ path: file, name })] }))

		// A safe save: a temp sibling written, the copy gone for a moment, then renamed over it (in NFD, upper case).
		context.write(path.join(path.dirname(file), ".Résumé.docx.sb-1234"), V1)
		await context.advance(SAVE_DEBOUNCE_MS)
		expect(context.resolve).not.toHaveBeenCalled()

		context.files.delete(file)
		context.write(file, V1, name.normalize("NFD").toUpperCase())
		await context.advance(SAVE_DEBOUNCE_MS)

		expect(context.startUpload).toHaveBeenCalledTimes(1)
		expect(context.uploads[0]?.request.path).toBe(file)
		expect(context.live()).toHaveLength(1)
	})

	test("a transient EPERM never ends the watch; a confirmed ENOENT drops the entry", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))
		const file = copyPath("s-abc000")

		context.lstatErrors.push("EPERM")
		context.write(file, V1)
		await context.advance(SAVE_DEBOUNCE_MS)
		expect(context.live()).toHaveLength(1)
		expect(context.resolve).not.toHaveBeenCalled()

		// Looked at once more after the next debounce.
		await context.advance(SAVE_DEBOUNCE_MS)
		expect(context.startUpload).toHaveBeenCalledTimes(1)
		context.uploads[0]?.settle({ uploadedUuid: HEAD, uploadedStableUuid: STABLE })
		await context.flush()

		// Gone for one look only: kept.
		context.write(file, null)
		await context.advance(SAVE_DEBOUNCE_MS)
		context.files.set(file, { ...V1 })
		await context.advance(SAVE_DEBOUNCE_MS)
		expect(context.entries.has("e1")).toBe(true)

		context.write(file, null)
		await context.advance(SAVE_DEBOUNCE_MS)
		expect(context.entries.has("e1")).toBe(true)
		await context.advance(SAVE_DEBOUNCE_MS)
		expect(context.entries.has("e1")).toBe(false)
		// Only an empty session directory goes; anything an app left there waits for the orphan sweep.
		expect(context.rm).not.toHaveBeenCalled()
		expect(context.rmdir).toHaveBeenCalledWith(path.dirname(file))
		expect(context.live()).toHaveLength(0)
	})

	test("a change during an upload saves again with the latest bytes and shows no error", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))
		const file = copyPath("s-abc000")

		context.write(file, V1)
		await context.advance(SAVE_DEBOUNCE_MS)
		expect(context.startUpload).toHaveBeenCalledTimes(1)

		context.files.set(file, V2)
		context.uploads[0]?.settle({ outcome: "error", error: { code: "unknown", kind: "FileChangedDuringSync" } })
		await context.flush()

		expect(context.startUpload).toHaveBeenCalledTimes(2)
		context.uploads[1]?.settle({ uploadedUuid: HEAD, uploadedStableUuid: STABLE })
		await context.flush()

		expect(context.entries.get("e1")).toMatchObject({ uploaded: V2, uuid: HEAD, state: "watching", attention: null })
		expect(context.raise).not.toHaveBeenCalled()
	})

	test("a change landing after the SDK's check but before the settle is uploaded next", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))
		const file = copyPath("s-abc000")

		context.write(file, V1)
		await context.advance(SAVE_DEBOUNCE_MS)
		context.write(file, V2)
		await context.advance(SAVE_DEBOUNCE_MS)
		// One save at a time.
		expect(context.startUpload).toHaveBeenCalledTimes(1)

		context.uploads[0]?.settle({ uploadedUuid: HEAD, uploadedStableUuid: STABLE })
		await context.flush()
		expect(context.startUpload).toHaveBeenCalledTimes(2)
		expect(context.resolve).toHaveBeenLastCalledWith({ stableUuid: STABLE, openedUuid: HEAD })

		context.uploads[1]?.settle({ uploadedUuid: COPY, uploadedStableUuid: STABLE })
		await context.flush()
		expect(context.entries.get("e1")).toMatchObject({ uploaded: V2, uuid: COPY })
	})

	test("a missing uploadedUuid re-resolves and adopts the head only when it is provably ours", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))
		const file = copyPath("s-abc000")

		context.write(file, V1)
		await context.advance(SAVE_DEBOUNCE_MS)
		// The head of our lineage, of the size we uploaded: ours.
		context.resolveResults.push({
			ok: true,
			value: { verdict: "newer", uuid: HEAD, name: "report.docx", size: V1.size, modified: 0, parent: ROOT_PARENT }
		})
		context.uploads[0]?.settle({ uploadedUuid: null, uploadedStableUuid: null })
		await context.flush()
		expect(context.resolve).toHaveBeenCalledTimes(2)
		expect(context.entries.get("e1")).toMatchObject({ uuid: HEAD, uploaded: V1, state: "watching" })

		context.resolveResults.push(same({ uuid: HEAD }))
		context.write(file, V2)
		await context.advance(SAVE_DEBOUNCE_MS)
		expect(context.freeName).not.toHaveBeenCalled()
		expect(context.uploads[1]?.request.name).toBe("report.docx")
	})

	test("a missing uploadedUuid whose head is not provably ours marks the copy stale; its next save is an edited copy", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))
		const file = copyPath("s-abc000")

		context.write(file, V1)
		await context.advance(SAVE_DEBOUNCE_MS)
		context.resolveResults.push({
			ok: true,
			value: { verdict: "newer", uuid: HEAD, name: "report.docx", size: 999, parent: ROOT_PARENT }
		})
		context.uploads[0]?.settle({ uploadedUuid: null, uploadedStableUuid: null })
		await context.flush()
		expect(context.entries.get("e1")).toMatchObject({ uuid: UUID, uploaded: V1, state: "stale" })

		// Stale copies are no longer watched; a later save (here a Retry) never goes over the head.
		context.resolveResults.push({
			ok: true,
			value: { verdict: "newer", uuid: HEAD, name: "report.docx", size: 999, parent: ROOT_PARENT }
		})
		context.files.set(file, V2)
		await context.service.retry("e1")
		await context.flush()
		expect(context.freeName).toHaveBeenCalledWith(expect.objectContaining({ style: "editedCopy" }))
	})

	test("a journal write that fails after a saved version re-resolves the head before the next save", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))
		const file = copyPath("s-abc000")

		context.write(file, V1)
		await context.advance(SAVE_DEBOUNCE_MS)
		const update = context.deps.journal.update

		context.deps.journal.update = () => Promise.reject(codedError("EIO"))
		context.uploads[0]?.settle({ uploadedUuid: HEAD, uploadedStableUuid: STABLE })
		await context.flush()
		context.deps.journal.update = update
		expect(context.entries.get("e1")?.uuid).toBe(UUID)

		context.resolveResults.push({
			ok: true,
			value: { verdict: "newer", uuid: HEAD, name: "report.docx", size: V1.size, modified: 0, parent: ROOT_PARENT }
		})
		context.write(file, V2)
		await context.advance(SAVE_DEBOUNCE_MS)
		expect(context.freeName).not.toHaveBeenCalled()
		expect(context.entries.get("e1")?.uuid).toBe(HEAD)
	})

	test("a lost watch landing while a saved version is written never undoes it", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))
		const file = copyPath("s-abc000")

		context.write(file, V1)
		await context.advance(SAVE_DEBOUNCE_MS)
		context.hold()
		context.uploads[0]?.settle({ uploadedUuid: HEAD, uploadedStableUuid: STABLE })
		await context.flush()
		// The watch fails, and setting it up again fails: the entry rests idle.
		context.failWatch.value = 1
		context.watchError()
		await context.advance(SAVE_DEBOUNCE_MS)
		context.release()
		await context.flush()

		expect(context.entries.get("e1")).toMatchObject({ uuid: HEAD, uploaded: V1, state: "idle" })
		expect(context.freeName).not.toHaveBeenCalled()
	})

	test("a confirmed absence waits while other files in the session directory change", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))
		const file = copyPath("s-abc000")
		const temp = path.join(path.dirname(file), "report.docx.tmp")

		context.write(file, null)
		await context.advance(SAVE_DEBOUNCE_MS)
		// The app writes its replacement under another name for longer than a debounce.
		for (let i = 0; i < 3; i++) {
			await context.advance(SAVE_DEBOUNCE_MS - 500)
			context.write(temp, V1)
		}

		expect(context.entries.has("e1")).toBe(true)
		context.files.delete(temp)
		context.write(file, V1)
		await context.advance(SAVE_DEBOUNCE_MS)
		expect(context.entries.has("e1")).toBe(true)
		expect(context.startUpload).toHaveBeenCalledTimes(1)
		expect(context.rmdir).not.toHaveBeenCalled()
	})

	test("an adopted head must match our upload's modification time too", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))

		context.write(copyPath("s-abc000"), V1)
		await context.advance(SAVE_DEBOUNCE_MS)
		// Same lineage and size, but stamped by another device.
		context.resolveResults.push({
			ok: true,
			value: { verdict: "newer", uuid: HEAD, name: "report.docx", size: V1.size, modified: 5, parent: ROOT_PARENT }
		})
		context.uploads[0]?.settle({ uploadedUuid: null, uploadedStableUuid: null })
		await context.flush()
		expect(context.entries.get("e1")).toMatchObject({ uuid: UUID, state: "stale" })
	})

	test("an adopted head's modification time may differ from the copy's by the SDK's millisecond rounding only", async () => {
		const cases: [string, number, string][] = [
			["1000600000", 1001, "watching"],
			["1000400000", 1000, "watching"],
			["1000400000", 1002, "stale"],
			// Before 1970: rounded or floored, the copy's own time cut toward zero.
			["-315622800000600000", -315622800001, "watching"],
			["-315622800000600000", 0, "stale"]
		]

		for (const [mtimeNs, modified, state] of cases) {
			const context = await resumed(setup({ entries: [entryOf()] }))
			const saved = { size: 8, mtimeNs }

			context.write(copyPath("s-abc000"), saved)
			await context.advance(SAVE_DEBOUNCE_MS)
			context.resolveResults.push({
				ok: true,
				value: { verdict: "newer", uuid: HEAD, name: "report.docx", size: 8, modified, parent: ROOT_PARENT }
			})
			context.uploads[0]?.settle({ uploadedUuid: null, uploadedStableUuid: null })
			await context.flush()
			expect(context.entries.get("e1")?.state).toBe(state)
		}
	})

	test("a gone copy whose directory cannot be listed is kept at sign-out, never deleted unseen", async () => {
		const entry = entryOf({ state: "idle" })
		const context = setup({ entries: [entry], files: [] })

		context.deps.listDir = () => Promise.reject(codedError("EACCES"))
		await context.service.signedOut(USER)()
		expect(context.rm).not.toHaveBeenCalled()
		expect(context.entries.has("e1")).toBe(true)
	})

	test("a gone copy's entry goes only once its directory is removed", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))
		const file = copyPath("s-abc000")

		// An app writes into the directory between the listing and the removal.
		context.rmdir.mockResolvedValueOnce(false)
		context.write(file, null)
		await context.advance(SAVE_DEBOUNCE_MS * 2)
		expect(context.entries.has("e1")).toBe(true)
		expect(context.rmdir).toHaveBeenCalledTimes(1)
	})

	test("a gone copy with files left beside it stops counting at quit once its watch ends", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))
		const file = copyPath("s-abc000")

		context.files.set(path.join(path.dirname(file), "report.docx.sb-1234"), V1)
		context.write(file, null)
		await context.advance(SAVE_DEBOUNCE_MS * 2)
		expect(context.service.unsynced()).toBe(1)

		await context.advance(DAY)
		expect(context.service.unsynced()).toBe(0)
		expect(context.entries.has("e1")).toBe(true)
	})

	test("a copy gone while its session directory holds files keeps its entry, watched and counted; it comes back as a change", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))
		const file = copyPath("s-abc000")

		context.files.set(path.join(path.dirname(file), "report.docx.sb-1234"), V1)
		context.write(file, null)
		await context.advance(SAVE_DEBOUNCE_MS * 3)

		expect(context.entries.get("e1")?.state).toBe("idle")
		expect(context.live()).toHaveLength(1)
		expect(context.rmdir).not.toHaveBeenCalled()
		expect(context.service.unsynced()).toBe(1)
		expect(await context.service.confirmSignOut()).toBe(true)
		expect(context.confirmSignOut).toHaveBeenCalledWith(1)

		// Back with the very bytes it had: still a save.
		context.write(file, OPENED)
		await context.advance(SAVE_DEBOUNCE_MS)
		expect(context.startUpload).toHaveBeenCalledTimes(1)
	})

	test("a gone copy's directory that holds files is never swept; sign-out moves what is left", async () => {
		const entry = entryOf({ state: "idle", openedAt: NOW - 3 * DAY })
		const temp = path.join(path.dirname(entry.path), "report.docx.tmp")
		const context = await resumed(setup({ entries: [entry], files: [[temp, V1]] }))

		expect(context.entries.has("e1")).toBe(true)
		expect(context.rm).not.toHaveBeenCalled()
		expect(context.rmdir).not.toHaveBeenCalled()

		await context.service.signedOut(USER)()
		expect(context.moveToDownloads).toHaveBeenCalledWith([temp])
		expect(context.entries.size).toBe(0)
	})

	test("a watch that cannot be set up again leaves the entry idle, its expiry kept and its changes counted", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))
		const file = copyPath("s-abc000")

		context.failWatch.value = 1
		context.watchError()
		await context.advance(SAVE_DEBOUNCE_MS)
		expect(context.live()).toHaveLength(0)
		expect(context.entries.get("e1")?.state).toBe("idle")
		expect(context.service.unsynced()).toBe(1)

		// An edit nothing reported is saved when the expiry comes.
		context.files.set(file, V1)
		await context.advance(DAY)
		expect(context.startUpload).toHaveBeenCalledTimes(1)
	})

	test("a save waiting after a timeout retries when the app is activated", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))

		context.service.activated()
		await context.flush()
		expect(context.resolve).not.toHaveBeenCalled()

		context.resolveResults.push({ ok: false, error: { code: "timeout" } })
		context.write(copyPath("s-abc000"), V1)
		await context.advance(SAVE_DEBOUNCE_MS)
		expect(context.entries.get("e1")?.state).toBe("waiting")

		context.service.activated()
		await context.flush()
		expect(context.startUpload).toHaveBeenCalledTimes(1)
	})

	test("a watch that failed is set up again once", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))

		context.watchError()
		expect(context.live()).toHaveLength(0)
		await context.advance(SAVE_DEBOUNCE_MS)
		expect(context.live()).toHaveLength(1)
	})

	test("a refused or empty start, or a cancel, returns to idle without an alert", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))
		const file = copyPath("s-abc000")

		context.startResults.push({ ok: false, error: { code: "invalidItem" } })
		context.write(file, V1)
		await context.advance(SAVE_DEBOUNCE_MS)

		context.startResults.push({ ok: true, value: { status: "started", ids: [] } })
		context.write(file, V2)
		await context.advance(SAVE_DEBOUNCE_MS)

		context.write(file, { ...V2, mtimeNs: "4000" })
		await context.advance(SAVE_DEBOUNCE_MS)
		context.uploads[0]?.settle({ outcome: "cancelled" })
		await context.flush()

		expect(context.startUpload).toHaveBeenCalledTimes(3)
		expect(context.entries.get("e1")).toMatchObject({ state: "watching", attention: null, uploaded: null })
		expect(context.raise).not.toHaveBeenCalled()

		// A lost session waits for the network instead.
		context.startResults.push({ ok: false, error: { code: "unauthenticated" } })
		context.write(file, V1)
		await context.advance(SAVE_DEBOUNCE_MS)
		expect(context.entries.get("e1")?.state).toBe("waiting")
	})

	test("a cloud uuid that moved on saves as an edited copy, alerts and follows it", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))
		const file = copyPath("s-abc000")

		context.service.subscribe(context.page, true)
		context.resolveResults.push({ ok: true, value: { verdict: "newer", uuid: HEAD, name: "report.docx", parent: DIR_PARENT } })
		context.write(file, V1)
		await context.advance(SAVE_DEBOUNCE_MS)

		expect(context.freeName).toHaveBeenCalledWith({ parent: DIR_PARENT.ref, name: "report.docx", style: "editedCopy" })
		expect(context.uploads[0]?.request).toMatchObject({ parent: DIR_PARENT, name: "report (edited copy).docx" })

		context.uploads[0]?.settle({ uploadedUuid: COPY, uploadedStableUuid: COPY })
		await context.flush()

		expect(context.entries.get("e1")).toMatchObject({
			uuid: COPY,
			stableUuid: COPY,
			uploaded: V1,
			attention: { kind: "editedCopy", copyName: "report (edited copy).docx" }
		})
		expect(context.raise).toHaveBeenCalledWith(USER, "editedCopy", "report.docx", "report (edited copy).docx")
		expect(await context.service.attention()).toEqual([
			{ id: "e1", kind: "editedCopy", name: "report.docx", copyName: "report (edited copy).docx", at: expect.any(Number) }
		])

		// Its next save follows the copy's own lineage.
		context.write(file, V2)
		await context.advance(SAVE_DEBOUNCE_MS)
		expect(context.resolve).toHaveBeenLastCalledWith({ stableUuid: COPY, openedUuid: COPY })
	})

	test("an edited copy that landed on a file of that name meanwhile is listed as a version of it", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))

		context.resolveResults.push({ ok: true, value: { verdict: "newer", uuid: HEAD, name: "report.docx", parent: ROOT_PARENT } })
		context.write(copyPath("s-abc000"), V1)
		await context.advance(SAVE_DEBOUNCE_MS)
		context.uploads[0]?.settle({ uploadedUuid: COPY, uploadedStableUuid: SUBDIR })
		await context.flush()

		expect(context.entries.get("e1")).toMatchObject({
			uuid: COPY,
			stableUuid: SUBDIR,
			attention: { kind: "savedAsVersion", copyName: "report (edited copy).docx" }
		})
		expect(context.raise).not.toHaveBeenCalled()
	})

	test("a gone file or parent keeps the copy, alerts and lists it; Upload to Filen uploads a keep-both new file", async () => {
		const context = await resumed(setup({ entries: [entryOf(), entryOf({ id: "e2", sessionId: "e2", path: copyPath("s-abc001") })] }))

		context.resolveResults.push({ ok: true, value: { verdict: "fileGone" } }, { ok: true, value: { verdict: "parentGone" } })
		context.write(copyPath("s-abc000"), V1)
		context.write(copyPath("s-abc001"), V1)
		await context.advance(SAVE_DEBOUNCE_MS)

		expect(context.entries.get("e1")).toMatchObject({ state: "ask", attention: { kind: "fileGone" } })
		expect(context.entries.get("e2")).toMatchObject({ state: "ask", attention: { kind: "parentGone" } })
		expect(context.raise).toHaveBeenCalledWith(USER, "fileGone", "report.docx")
		expect(context.raise).toHaveBeenCalledWith(USER, "parentGone", "report.docx")
		expect((await context.service.attention()).map(entry => entry.kind).sort()).toEqual(["fileGone", "parentGone"])
		expect(context.startUpload).not.toHaveBeenCalled()
		expect(context.service.unsynced()).toBe(2)

		expect(await context.service.uploadTo("e1", DIR_PARENT)).toEqual({ ok: true, value: null })
		expect(context.freeName).toHaveBeenCalledWith({ parent: DIR_PARENT.ref, name: "report.docx", style: "keepBoth" })
		expect(context.uploads[0]?.request).toMatchObject({ parent: DIR_PARENT, name: "report (1).docx" })

		context.uploads[0]?.settle({ uploadedUuid: COPY, uploadedStableUuid: COPY })
		await context.flush()
		expect(context.entries.get("e1")).toMatchObject({ uuid: COPY, stableUuid: COPY, attention: null, uploaded: V1 })
		expect((await context.service.attention()).map(entry => entry.id)).toEqual(["e2"])
	})

	test("account full keeps the copy with Retry", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))

		context.write(copyPath("s-abc000"), V1)
		await context.advance(SAVE_DEBOUNCE_MS)
		context.uploads[0]?.settle({ outcome: "error", error: { code: "storageFull", kind: "MaxStorageReached" } })
		await context.flush()

		expect(context.entries.get("e1")).toMatchObject({ state: "ask", attention: { kind: "storageFull" } })
		expect(context.raise).toHaveBeenCalledWith(USER, "storageFull", "report.docx")

		expect(await context.service.retry("e1")).toEqual({ ok: true, value: null })
		await context.flush()
		context.uploads[1]?.settle({ uploadedUuid: HEAD, uploadedStableUuid: STABLE })
		await context.flush()
		expect(context.entries.get("e1")).toMatchObject({ state: "watching", attention: null, uuid: HEAD })
	})

	test("a copy the app holds while it uploads is read once more after the debounce; only a repeat asks", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))

		context.write(copyPath("s-abc000"), V1)
		await context.advance(SAVE_DEBOUNCE_MS)
		context.uploads[0]?.settle({ outcome: "error", error: { code: "localInUse" } })
		await context.flush()
		expect(context.raise).not.toHaveBeenCalled()
		expect(context.entries.get("e1")?.state).toBe("watching")

		await context.advance(SAVE_DEBOUNCE_MS - 1)
		expect(context.startUpload).toHaveBeenCalledTimes(1)
		await context.advance(1)
		expect(context.startUpload).toHaveBeenCalledTimes(2)

		context.uploads[1]?.settle({ outcome: "error", error: { code: "localDenied" } })
		await context.flush()
		expect(context.entries.get("e1")).toMatchObject({ state: "ask", attention: { kind: "refused" } })
		expect(context.raise).toHaveBeenCalledWith(USER, "refused", "report.docx")
	})

	test("an offline save waits and uploads on the next network evidence or change, never on a timer", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))
		const file = copyPath("s-abc000")

		context.resolveResults.push({ ok: false, error: { code: "unknown", kind: "Reqwest" } })
		context.write(file, V1)
		await context.advance(SAVE_DEBOUNCE_MS)

		expect(context.entries.get("e1")?.state).toBe("waiting")
		expect(context.service.waiting(USER)).toBe(1)
		expect(context.service.waiting(OTHER)).toBe(0)
		expect(context.demandChanged).toHaveBeenCalledTimes(1)

		await context.advance(DAY / 2)
		expect(context.resolve).toHaveBeenCalledTimes(1)

		context.service.networkBack()
		await context.flush()
		expect(context.startUpload).toHaveBeenCalledTimes(1)
		context.uploads[0]?.settle({ uploadedUuid: HEAD, uploadedStableUuid: STABLE })
		await context.flush()
		expect(context.service.waiting()).toBe(0)

		// Offline again; a new change tries once more.
		context.resolveResults.push({ ok: false, error: { code: "hostUnavailable" } })
		context.write(file, V2)
		await context.advance(SAVE_DEBOUNCE_MS)
		expect(context.entries.get("e1")?.state).toBe("waiting")
		context.write(file, { ...V2, mtimeNs: "5000" })
		await context.advance(SAVE_DEBOUNCE_MS)
		expect(context.startUpload).toHaveBeenCalledTimes(2)
	})

	test("network evidence during a save that then fails offline tries it once more after it ends", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))
		const file = copyPath("s-abc000")
		let answer: ((result: Awaited<ReturnType<OpenInAppDeps["resolve"]>>) => void) | undefined

		context.resolve.mockImplementationOnce(
			() =>
				new Promise(resolve => {
					answer = resolve
				})
		)
		context.write(file, V1)
		await context.advance(SAVE_DEBOUNCE_MS)
		expect(context.resolve).toHaveBeenCalledTimes(1)

		// The network came back while the save still asked the network that was gone.
		context.service.networkBack()
		await context.flush()
		answer?.({ ok: false, error: { code: "unknown", kind: "Reqwest" } })
		await context.flush()

		expect(context.resolve).toHaveBeenCalledTimes(2)
		expect(context.startUpload).toHaveBeenCalledTimes(1)
	})

	test("a save waiting on the host retries once the host runs, at no cost while nothing waits", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))
		const file = copyPath("s-abc000")

		context.service.hostRunning()
		await context.flush()
		expect(context.resolve).not.toHaveBeenCalled()

		context.write(file, V1)
		await context.advance(SAVE_DEBOUNCE_MS)
		context.uploads[0]?.settle({ outcome: "error", error: { code: "interrupted" } })
		await context.flush()
		expect(context.entries.get("e1")?.state).toBe("waiting")

		context.service.hostRunning()
		await context.flush()
		expect(context.startUpload).toHaveBeenCalledTimes(2)
	})

	test("an open of a copy being saved waits for the save, then reuses the copy; a save in flight keeps the host demanded", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))
		const file = copyPath("s-abc000")

		context.write(file, V1)
		await context.advance(SAVE_DEBOUNCE_MS)
		expect(context.service.saving(USER)).toBe(1)
		expect(context.service.saving(OTHER)).toBe(0)

		// The page already lists the version this save makes.
		const opening = context.service.open({
			uuid: HEAD,
			stableUuid: STABLE,
			name: "report.docx",
			size: 6,
			file: { variant: "AnyFile.File", value: `{"uuid":"${HEAD}"}` },
			writable: true
		})

		await context.flush()
		expect(context.deps.openPath).not.toHaveBeenCalled()

		context.uploads[0]?.settle({ uploadedUuid: HEAD, uploadedStableUuid: STABLE })
		expect(await opening).toEqual({ ok: true, value: { watching: true } })
		expect(context.startDownload).not.toHaveBeenCalled()
		expect(context.deps.openPath).toHaveBeenCalledWith(file)
		expect(context.service.saving(USER)).toBe(0)
	})

	test("a writable open of a copy open read-only watches it; an edit made meanwhile goes up as a version", async () => {
		const readOnly = entryOf({ writable: false, stableUuid: null, state: "idle" })
		const item: DesktopOpenItem = {
			uuid: UUID,
			stableUuid: STABLE,
			name: "report.docx",
			size: 5,
			file: { variant: "AnyFile.File", value: `{"uuid":"${UUID}"}` },
			writable: true
		}
		const unchanged = await resumed(setup({ entries: [readOnly] }))

		expect(await unchanged.service.open(item)).toEqual({ ok: true, value: { watching: true } })
		await unchanged.flush()
		expect(unchanged.entries.get("e1")).toMatchObject({ writable: true, stableUuid: STABLE, state: "watching" })
		expect(unchanged.resolve).not.toHaveBeenCalled()

		const edited = await resumed(setup({ entries: [readOnly], files: [[readOnly.path, V1]] }))

		expect(await edited.service.open(item)).toEqual({ ok: true, value: { watching: true } })
		await edited.flush()
		expect(edited.resolve).toHaveBeenCalledWith({ stableUuid: STABLE, openedUuid: UUID })
		expect(edited.uploads[0]?.request).toMatchObject({ path: readOnly.path, name: "report.docx" })
		expect(edited.freeName).not.toHaveBeenCalled()
	})

	test("an invalid cloud file keeps the copy and asks, never waits", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))

		context.resolveResults.push({ ok: false, error: { code: "invalidItem" } })
		context.write(copyPath("s-abc000"), V1)
		await context.advance(SAVE_DEBOUNCE_MS)

		expect(context.entries.get("e1")).toMatchObject({ state: "ask", attention: { kind: "unreadable" } })
		expect(context.raise).toHaveBeenCalledWith(USER, "unreadable", "report.docx")
	})

	test("a resolve the network does not explain asks as unreadable; a timeout still waits", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))
		const file = copyPath("s-abc000")

		context.resolveResults.push({ ok: false, error: { code: "unknown", kind: "InternalServerError" } })
		context.write(file, V1)
		await context.advance(SAVE_DEBOUNCE_MS)
		expect(context.entries.get("e1")).toMatchObject({ state: "ask", attention: { kind: "unreadable" } })
		expect(context.service.waiting()).toBe(0)

		context.resolveResults.push({ ok: false, error: { code: "timeout" } })
		await context.service.retry("e1")
		await context.flush()
		expect(context.entries.get("e1")?.state).toBe("waiting")
		expect(context.service.waiting()).toBe(1)
	})
})

describe("open in app: startup, sweeps and sessions", () => {
	test("an edit made while the app was closed uploads at startup regardless of age", async () => {
		const entry = entryOf({ openedAt: NOW - 30 * DAY, state: "idle" })
		const context = await resumed(setup({ entries: [entry], files: [[entry.path, V1]] }))

		expect(context.startUpload).toHaveBeenCalledTimes(1)
		expect(context.live()).toHaveLength(0)
		context.uploads[0]?.settle({ uploadedUuid: HEAD, uploadedStableUuid: STABLE })
		await context.flush()
		expect(context.entries.get("e1")).toMatchObject({ uploaded: V1, state: "idle" })
	})

	test("startup drops unchanged entries older than 24 h and re-watches younger ones", async () => {
		const old = entryOf({ id: "old", sessionId: "old", path: copyPath("s-old000"), openedAt: NOW - 2 * DAY })
		const young = entryOf({ id: "young", sessionId: "young", path: copyPath("s-new000"), openedAt: NOW - DAY / 2 })
		const context = await resumed(setup({ entries: [old, young] }))

		expect(context.entries.has("old")).toBe(false)
		expect(context.rm).toHaveBeenCalledWith(old.path)
		expect(context.rmdir).toHaveBeenCalledWith(path.join(ROOT, "s-old000"))
		expect(context.live().map(watcher => watcher.dir)).toEqual([path.join(ROOT, "s-new000")])
		expect(context.resolve).not.toHaveBeenCalled()

		// Its watch ends with the rest of its 24 h.
		await context.advance(DAY / 2)
		expect(context.live()).toHaveLength(0)
		expect(context.entries.get("young")?.state).toBe("idle")
	})

	test("nothing runs without a session", async () => {
		const entry = entryOf({ state: "waiting" })
		const context = setup({ entries: [entry], files: [[entry.path, V1]], user: null })

		await context.service.resume(USER)
		context.service.networkBack()
		await context.flush()

		expect(context.resolve).not.toHaveBeenCalled()
		expect(context.rm).not.toHaveBeenCalled()
		expect(context.tempSweep).not.toHaveBeenCalled()
		expect(await context.service.attention()).toEqual([])
		expect(context.service.unsynced()).toBe(0)
		expect((await context.service.open({ uuid: UUID, stableUuid: STABLE, name: "a", size: 1, file: null, writable: true })).ok).toBe(
			false
		)
		expect(await context.service.retry("e1")).toMatchObject({ ok: false, error: { code: "unauthenticated" } })
		expect(context.startDownload).not.toHaveBeenCalled()
	})

	test("another account's copies are never evaluated, uploaded or swept", async () => {
		const theirs = entryOf({ id: "t1", sessionId: "t1", userId: OTHER, path: copyPath("s-oth000"), state: "waiting" })
		const theirsOld = entryOf({ id: "t2", sessionId: "t2", userId: OTHER, path: copyPath("s-oth001"), state: "idle", openedAt: 0 })
		const context = setup({ entries: [theirs, theirsOld], files: [[theirs.path, V1]] })

		await resumed(context)
		context.service.networkBack()
		await context.flush()

		expect(context.resolve).not.toHaveBeenCalled()
		expect(context.startUpload).not.toHaveBeenCalled()
		expect(context.rm).not.toHaveBeenCalled()
		expect(context.live()).toHaveLength(0)

		const keep = context.tempSweep.mock.calls[0]?.[1]

		expect(keep?.(path.join(ROOT, "s-oth000"))).toBe(true)
		expect(keep?.(path.join(ROOT, "s-oth001"))).toBe(true)
		expect(keep?.(path.join(ROOT, "s-orphan"))).toBe(false)
		expect(await context.service.retry("t1")).toMatchObject({ ok: false, error: { code: "invalidItem" } })
	})

	test("another account's waiting copies never make focus or a finished transfer read the session", async () => {
		const theirs = entryOf({ id: "t1", sessionId: "t1", userId: OTHER, path: copyPath("s-oth000"), state: "waiting" })
		const mine = entryOf({ state: "waiting" })
		const context = await resumed(setup({ entries: [theirs], files: [[theirs.path, V1]] }))
		const user = vi.spyOn(context.deps, "user")

		context.service.activated()
		context.service.networkBack()
		await context.flush()
		expect(user).not.toHaveBeenCalled()

		context.entries.set(mine.id, mine)
		context.files.set(mine.path, V1)
		context.service.activated()
		await context.flush()
		expect(user).toHaveBeenCalled()
		expect(context.resolve).toHaveBeenCalledWith({ stableUuid: STABLE, openedUuid: UUID })
		expect(context.resolve).toHaveBeenCalledTimes(1)
	})

	test("the sweep keeps waiting and ask copies and other users' copies; with a corrupt journal nothing is swept", async () => {
		const old = NOW - 3 * DAY
		const idle = entryOf({ id: "idle", sessionId: "idle", path: copyPath("s-idl000"), state: "idle", openedAt: old })
		const stale = entryOf({ id: "stale", sessionId: "stale", path: copyPath("s-stl000"), state: "stale", openedAt: old })
		const readOnly = entryOf({ id: "ro", sessionId: "ro", path: copyPath("s-rdo000"), state: "idle", writable: false, openedAt: old })
		const edited = entryOf({ id: "edited", sessionId: "edited", path: copyPath("s-edt000"), state: "idle", openedAt: old })
		const waiting = entryOf({ id: "waiting", sessionId: "waiting", path: copyPath("s-wai000"), state: "waiting", openedAt: old })
		const ask = entryOf({
			id: "ask",
			sessionId: "ask",
			path: copyPath("s-ask000"),
			state: "ask",
			openedAt: old,
			attention: { kind: "fileGone", copyName: null, at: 1 }
		})
		const other = entryOf({ id: "other", sessionId: "other", userId: OTHER, path: copyPath("s-oth000"), state: "idle", openedAt: old })
		const all = [idle, stale, readOnly, edited, waiting, ask, other]
		const files: [string, CopySnapshot][] = all.map(entry => [entry.path, entry === edited || entry === waiting ? V1 : OPENED])

		const corrupt = setup({ entries: all, files })

		corrupt.state.status = "corrupt"
		corrupt.resolveResults.push({ ok: false, error: { code: "hostUnavailable" } }, { ok: false, error: { code: "hostUnavailable" } })
		await resumed(corrupt)
		expect(corrupt.rm).not.toHaveBeenCalled()
		expect(corrupt.tempSweep).not.toHaveBeenCalled()

		const context = setup({ entries: all, files })

		context.resolveResults.push({ ok: false, error: { code: "hostUnavailable" } }, { ok: false, error: { code: "hostUnavailable" } })
		await resumed(context)

		expect([...context.entries.keys()].sort()).toEqual(["ask", "edited", "other", "waiting"])
		expect(context.rmdir.mock.calls.map(([dir]) => path.basename(dir)).sort()).toEqual(["s-idl000", "s-rdo000", "s-stl000"])
		expect(context.tempSweep).toHaveBeenCalledWith(ORPHAN_MAX_AGE_MS, expect.any(Function))
		expect(context.entries.get("edited")?.state).toBe("waiting")
	})

	test("a read-only copy with local changes is never swept and moves to Downloads at sign-out", async () => {
		const old = NOW - 3 * DAY
		const edited = entryOf({ writable: false, stableUuid: null, state: "idle", openedAt: old })
		const clean = entryOf({ id: "e2", sessionId: "e2", path: copyPath("s-abc001"), writable: false, state: "idle", openedAt: old })
		const context = await resumed(
			setup({
				entries: [edited, clean],
				files: [
					[edited.path, V1],
					[clean.path, OPENED]
				]
			})
		)

		expect([...context.entries.keys()]).toEqual(["e1"])
		expect(context.resolve).not.toHaveBeenCalled()
		expect(await context.service.confirmSignOut()).toBe(true)
		expect(context.confirmSignOut).toHaveBeenCalledWith(1)

		await context.service.signedOut(USER)()
		expect(context.moveToDownloads).toHaveBeenCalledWith([edited.path])
	})

	test("success reaches an open window as saved and is silent without one", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))
		const file = copyPath("s-abc000")

		context.write(file, V1)
		await context.advance(SAVE_DEBOUNCE_MS)
		context.uploads[0]?.settle({ uploadedUuid: HEAD, uploadedStableUuid: STABLE })
		await context.flush()
		expect(context.sent).toEqual([])

		context.service.subscribe(context.page, true)
		await context.flush()
		expect(context.sent).toEqual([{ t: "attention", entries: [] }])

		context.write(file, V2)
		await context.advance(SAVE_DEBOUNCE_MS)
		context.uploads[1]?.settle({ uploadedUuid: COPY, uploadedStableUuid: STABLE })
		await context.flush()
		expect(context.sent.at(-1)).toEqual({ t: "saved", name: "report.docx" })

		context.service.pageGone(context.page.id)
		context.write(file, V1)
		await context.advance(SAVE_DEBOUNCE_MS)
		context.uploads[2]?.settle({ uploadedUuid: HEAD, uploadedStableUuid: STABLE })
		await context.flush()
		expect(context.sent).toHaveLength(2)
	})

	test("two opens of one file at once download it once; a reopened copy is watched again", async () => {
		const context = setup()
		const item: DesktopOpenItem = {
			uuid: UUID,
			stableUuid: STABLE,
			name: "report.docx",
			size: 5,
			file: { variant: "AnyFile.File", value: `{"uuid":"${UUID}"}` },
			writable: true
		}
		const [first, second] = await Promise.all([context.service.open(item), context.service.open(item)])

		expect(first).toEqual({ ok: true, value: { watching: true } })
		expect(second).toEqual({ ok: true, value: { watching: true } })
		expect(context.startDownload).toHaveBeenCalledTimes(1)
		expect(context.live()).toHaveLength(1)
		expect(context.tempSweep).toHaveBeenCalled()

		await context.advance(DAY)
		expect(context.live()).toHaveLength(0)
		expect(await context.service.open(item)).toEqual({ ok: true, value: { watching: true } })
		expect(context.startDownload).toHaveBeenCalledTimes(1)
		expect(context.live()).toHaveLength(1)
	})

	describe("a reopened copy starts its 24 h over", () => {
		const HOUR = DAY / 24
		const item = (overrides: Partial<DesktopOpenItem> = {}): DesktopOpenItem => ({
			uuid: UUID,
			stableUuid: STABLE,
			name: "report.docx",
			size: 5,
			file: { variant: "AnyFile.File", value: `{"uuid":"${UUID}"}` },
			writable: true,
			...overrides
		})
		const readOnly = item({ stableUuid: null, writable: false })
		const another = item({ uuid: COPY, stableUuid: null, name: "other.docx", writable: false })

		test("a read-only copy reopened after 24 h is not swept by that open", async () => {
			const context = setup()

			await context.service.open(readOnly)
			await context.advance(25 * HOUR)
			expect(await context.service.open(readOnly)).toEqual({ ok: true, value: { watching: false } })
			await context.flush()
			expect(context.startDownload).toHaveBeenCalledTimes(1)
			expect(context.rm).not.toHaveBeenCalled()
			expect(context.entries.size).toBe(1)

			// Its new 24 h over, the next open sweeps it.
			await context.advance(25 * HOUR)
			await context.service.open(another)
			await context.flush()
			expect(context.rm).toHaveBeenCalledTimes(1)
		})

		test("a copy reopened while still watched is saved back past its first 24 h and kept by another open's sweep", async () => {
			const context = setup()

			await context.service.open(item())
			await context.advance(23.5 * HOUR)
			expect(await context.service.open(item())).toEqual({ ok: true, value: { watching: true } })

			await context.advance(HOUR)
			expect(context.live()).toHaveLength(1)
			await context.service.open(another)
			await context.flush()
			expect(context.rm).not.toHaveBeenCalled()

			context.write(copyPath("s-new000"), V1)
			await context.advance(SAVE_DEBOUNCE_MS)
			expect(context.uploads).toHaveLength(1)

			context.uploads[0]?.settle({ uploadedUuid: HEAD, uploadedStableUuid: STABLE })
			await context.advance(DAY)
			expect(context.live()).toHaveLength(0)
		})

		test("a reopen keeps what a save changed meanwhile", async () => {
			const context = setup()

			await context.service.open(item())
			await context.flush()
			context.write(copyPath("s-new000"), V1)
			await context.advance(SAVE_DEBOUNCE_MS)
			context.uploads[0]?.settle({ outcome: "error", error: { code: "storageFull" } })
			await context.flush()

			const [asking] = context.entries.values()

			await context.advance(HOUR)
			await context.service.open(item())
			expect([...context.entries.values()]).toEqual([{ ...asking, openedAt: NOW + SAVE_DEBOUNCE_MS + HOUR }])
		})

		test("a sweep already looking at the copy leaves it once it was reopened", async () => {
			const context = setup()

			await context.service.open(readOnly)
			await context.advance(25 * HOUR)

			const listDir = context.deps.listDir
			let list = () => undefined as void

			context.deps.listDir = dir =>
				new Promise(done => {
					list = () => {
						done(listDir(dir))
					}
				})
			await context.service.open(another)
			await context.flush()
			await context.service.open(readOnly)
			list()
			await context.flush()
			expect(context.rm).not.toHaveBeenCalled()
		})

		test("a sweep never takes a copy an open is handing to its app", async () => {
			const context = setup()

			await context.service.open(readOnly)
			await context.advance(25 * HOUR)

			let opened = () => undefined as void

			vi.mocked(context.deps.openPath).mockImplementationOnce(
				() =>
					new Promise(done => {
						opened = () => {
							done("")
						}
					})
			)

			const reopening = context.service.open(readOnly)

			await context.flush()
			await context.service.open(another)
			await context.flush()
			expect(context.rm).not.toHaveBeenCalled()

			opened()
			expect(await reopening).toEqual({ ok: true, value: { watching: false } })
			await context.flush()
			expect(context.rm).not.toHaveBeenCalled()
		})

		test("a copy reopened as its watch ends stays watched", async () => {
			const context = setup()

			await context.service.open(item())

			const lstat = context.deps.lstat
			let look = () => undefined as void

			context.deps.lstat = file =>
				new Promise(done => {
					look = () => {
						done(lstat(file))
					}
				})
			// The expiry's last look at the copy is still running.
			await context.advance(DAY)
			context.deps.lstat = lstat

			const reopening = context.service.open(item())

			look()
			expect(await reopening).toEqual({ ok: true, value: { watching: true } })
			await context.flush()
			expect([...context.entries.values()]).toMatchObject([{ state: "watching", openedAt: NOW + DAY }])
		})

		test("an edit made after the watch ended goes up when the copy is reopened", async () => {
			const context = setup()

			await context.service.open(item())
			await context.advance(25 * HOUR)
			expect(context.live()).toHaveLength(0)
			context.write(copyPath("s-new000"), V1)
			expect(await context.service.open(item())).toEqual({ ok: true, value: { watching: true } })
			await context.flush()
			expect(context.startDownload).toHaveBeenCalledTimes(1)
			expect(context.uploads).toHaveLength(1)
			expect(context.uploads[0]?.request).toMatchObject({ path: copyPath("s-new000"), name: "report.docx" })

			context.uploads[0]?.settle({ uploadedUuid: HEAD, uploadedStableUuid: STABLE })
			await context.advance(HOUR)
			expect(context.uploads).toHaveLength(1)
			expect([...context.entries.values()]).toMatchObject([{ uuid: HEAD, uploaded: V1, state: "watching" }])
		})

		test("an edit made to a stale copy after its watch ended goes up as an edited copy when it is reopened", async () => {
			const stale = entryOf({ state: "stale", openedAt: NOW - HOUR })
			const context = await resumed(setup({ entries: [stale] }))

			await context.advance(25 * HOUR)
			expect(context.live()).toHaveLength(0)
			context.write(stale.path, V1)
			expect(await context.service.open(item())).toEqual({ ok: true, value: { watching: true } })
			await context.flush()
			expect(context.startDownload).not.toHaveBeenCalled()
			expect(context.uploads.map(upload => upload.request.name)).toEqual(["report (edited copy).docx"])
		})

		test("reopening an unchanged copy, or one that asks, sends no request", async () => {
			const asking = entryOf({
				state: "ask",
				openedAt: NOW - 25 * HOUR,
				attention: { kind: "storageFull", copyName: null, at: NOW - 25 * HOUR }
			})

			for (const context of [
				setup({ entries: [entryOf({ state: "idle", openedAt: asking.openedAt })] }),
				setup({ entries: [asking], files: [[asking.path, V1]] })
			]) {
				expect(await context.service.open(item())).toEqual({ ok: true, value: { watching: true } })
				await context.flush()
				expect(context.startDownload).not.toHaveBeenCalled()
				expect(context.resolve).not.toHaveBeenCalled()
			}
		})

		test("startup leaves an old copy alone while its reopen is being written", async () => {
			const old = entryOf({ openedAt: NOW - 25 * HOUR })
			const context = setup({ entries: [old] })

			context.hold()

			const reopening = context.service.open(item())

			await context.flush()

			const resuming = context.service.resume(USER)

			await context.flush()
			context.release()
			expect(await reopening).toEqual({ ok: true, value: { watching: true } })
			await resuming
			await context.flush()
			expect(context.rm).not.toHaveBeenCalled()
			expect(context.entries.get(old.id)).toMatchObject({ state: "watching", openedAt: NOW })
		})

		test("startup leaves an old copy alone that was reopened while its directory was listed", async () => {
			const old = entryOf({ openedAt: NOW - 25 * HOUR })
			const context = setup({ entries: [old] })
			const listDir = context.deps.listDir
			let list = () => undefined as void

			context.deps.listDir = dir =>
				new Promise(done => {
					list = () => {
						done(listDir(dir))
					}
				})

			const resuming = context.service.resume(USER)

			await context.flush()
			context.deps.listDir = listDir
			await context.service.open(item())
			await context.flush()
			list()
			await resuming
			await context.flush()
			expect(context.rm).not.toHaveBeenCalled()
			expect(context.entries.get(old.id)).toMatchObject({ state: "watching", openedAt: NOW })
		})

		test("a renewal that cannot be written still opens the copy, and that open sweeps nothing", async () => {
			const context = setup()

			await context.service.open(readOnly)
			await context.advance(25 * HOUR)
			context.state.failWrites = true
			expect(await context.service.open(readOnly)).toEqual({ ok: true, value: { watching: false } })
			await context.flush()
			expect(context.deps.openPath).toHaveBeenCalledTimes(2)
			expect(context.rm).not.toHaveBeenCalled()
		})
	})

	test("sign-out asks while edits are unsynced", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))

		expect(await context.service.confirmSignOut()).toBe(true)
		expect(context.confirmSignOut).not.toHaveBeenCalled()

		// Written, not saved yet (still within the debounce).
		context.files.set(copyPath("s-abc000"), V1)
		expect(await context.service.confirmSignOut()).toBe(true)
		expect(context.confirmSignOut).toHaveBeenCalledWith(1)
	})

	test("a package directory an app saved in the copy's place is an edit: counted, moved at sign-out, never deleted", async () => {
		const entry = entryOf({ state: "idle" })
		const context = setup({ entries: [entry], files: [] })

		context.others.add(entry.path)
		await resumed(context)
		expect(await context.service.confirmSignOut()).toBe(true)
		expect(context.confirmSignOut).toHaveBeenCalledWith(1)

		const release = context.service.signedOut(USER)

		context.moveToDownloads.mockResolvedValueOnce({ dir: "/Downloads/Filen unsaved edits", moved: [] })
		await release()
		expect(context.moveToDownloads).toHaveBeenCalledWith([entry.path])
		expect(context.rm).not.toHaveBeenCalledWith(entry.path)
		// Not moved: kept for the next sign-in.
		expect(context.entries.has(entry.id)).toBe(true)
	})

	test("Discard of an asking copy whose path is now a directory removes nothing", async () => {
		const entry = entryOf({ state: "ask", attention: { kind: "fileGone", copyName: null, at: NOW } })
		const context = setup({ entries: [entry], files: [] })

		context.others.add(entry.path)
		await resumed(context)
		expect(await context.service.discard(entry.id)).toEqual({ ok: false, error: { code: "unknown", message: "EISDIR" } })
		expect(context.others.has(entry.path)).toBe(true)
		expect(context.rmdir).not.toHaveBeenCalled()
		expect(context.entries.get(entry.id)).toMatchObject({ state: "ask", attention: { kind: "fileGone" } })
	})

	test("Discard of a copy another app holds says why and keeps the entry; it goes once the app let go", async () => {
		const attention = { kind: "storageFull", copyName: null, at: NOW } as const
		const entry = entryOf({ state: "ask", attention })
		const context = await resumed(setup({ entries: [entry], files: [[entry.path, V1]] }))

		for (const [errno, code] of [
			["EBUSY", "localInUse"],
			["EPERM", "localDenied"]
		] as const) {
			context.rm.mockRejectedValueOnce(codedError(errno))
			expect(await context.service.discard(entry.id)).toEqual({ ok: false, error: { code, message: errno } })
			expect(context.entries.get(entry.id)).toMatchObject({ state: "ask", attention })
		}

		expect(await context.service.discard(entry.id)).toEqual({ ok: true, value: null })
		expect(context.entries.has(entry.id)).toBe(false)
	})

	test("an open whose download settles after sign-out records, opens and watches nothing", async () => {
		const context = await resumed(setup())
		const deleteNow = vi.spyOn(context.deps.temp, "deleteNow")
		let settle = () => undefined as void

		context.startDownload.mockImplementationOnce(request => {
			const { destination, watch } = request

			if (destination.kind === "exact" && watch !== undefined) {
				settle = () => {
					context.files.set(destination.path, OPENED)
					watch.onSettled({ id: "row", outcome: "done", path: destination.path })
				}
			}

			return Promise.resolve({ ok: true, value: { status: "started", ids: ["row"] } })
		})

		const opening = context.service.open({
			uuid: UUID,
			stableUuid: STABLE,
			name: "report.docx",
			size: 5,
			file: { variant: "AnyFile.File", value: `{"uuid":"${UUID}"}` },
			writable: true
		})

		await context.flush()

		const released = context.service.signedOut(USER)()

		settle()
		expect(await opening).toMatchObject({ ok: false, error: { code: "unauthenticated" } })
		await released
		expect(context.deps.openPath).not.toHaveBeenCalled()
		expect(context.entries.size).toBe(0)
		expect(deleteNow).toHaveBeenCalledTimes(1)
		expect(context.live()).toHaveLength(0)
	})

	test("an open whose entry is being written as the user signs out is removed before its copy is opened", async () => {
		const context = await resumed(setup())
		const deleteNow = vi.spyOn(context.deps.temp, "deleteNow")

		context.hold()

		const opening = context.service.open({
			uuid: UUID,
			stableUuid: STABLE,
			name: "report.docx",
			size: 5,
			file: { variant: "AnyFile.File", value: `{"uuid":"${UUID}"}` },
			writable: true
		})

		await context.flush()

		const released = context.service.signedOut(USER)()

		context.release()
		expect(await opening).toMatchObject({ ok: false, error: { code: "unauthenticated" } })
		await released
		expect(context.deps.openPath).not.toHaveBeenCalled()
		expect(context.entries.size).toBe(0)
		expect(deleteNow).toHaveBeenCalledTimes(1)
		expect(context.live()).toHaveLength(0)
	})

	test("sign-out moves unsynced copies to Filen unsaved edits in Downloads", async () => {
		const unsaved = entryOf({ state: "waiting" })
		const clean = entryOf({ id: "e2", sessionId: "e2", path: copyPath("s-abc001") })
		const context = await resumed(
			setup({
				entries: [unsaved, clean],
				files: [
					[unsaved.path, V1],
					[clean.path, OPENED]
				]
			})
		)

		context.resolveResults.length = 0
		const release = context.service.signedOut(USER)

		expect(context.live()).toHaveLength(0)
		context.user.value = null
		await release()

		expect(context.moveToDownloads).toHaveBeenCalledWith([unsaved.path])
		expect(context.notifyMoved).toHaveBeenCalledWith("/Downloads/Filen unsaved edits")
		expect(context.entries.size).toBe(0)
		expect(context.rmdir.mock.calls.map(([dir]) => path.basename(dir)).sort()).toEqual(["s-abc000", "s-abc001"])
	})

	test("sign-out keeps copies whose move to Downloads failed and tells where the others went", async () => {
		const unsaved = entryOf({ state: "waiting" })
		const second = entryOf({ id: "e2", sessionId: "e2", path: copyPath("s-abc001"), state: "waiting" })
		const context = setup({
			entries: [unsaved, second],
			files: [
				[unsaved.path, V1],
				[second.path, V1]
			]
		})

		context.moveToDownloads.mockResolvedValueOnce({ dir: "/Downloads/Filen unsaved edits", moved: [unsaved.path] })
		await context.service.signedOut(USER)()

		expect(context.notifyMoved).toHaveBeenCalledWith("/Downloads/Filen unsaved edits")
		expect(context.notifyKept).toHaveBeenCalledExactlyOnceWith(1, second.path)
		expect([...context.entries.keys()]).toEqual(["e2"])
		expect(context.rm).toHaveBeenCalledTimes(1)

		context.moveToDownloads.mockRejectedValueOnce(codedError("EACCES"))
		await context.service.signedOut(USER)()
		expect(context.entries.has("e2")).toBe(true)
		expect(context.rm).toHaveBeenCalledTimes(1)
		expect(context.notifyMoved).toHaveBeenCalledTimes(1)
		expect(context.notifyKept).toHaveBeenCalledTimes(2)
	})

	test("sign-out tells how many copies it could not move, not how many files, and none that are gone", async () => {
		const first = entryOf({ state: "waiting" })
		const sibling = path.join(path.dirname(first.path), "report-final.docx")
		const second = entryOf({ id: "e2", sessionId: "e2", path: copyPath("s-abc001"), state: "waiting" })
		const gone = entryOf({ id: "e3", sessionId: "e3", path: copyPath("s-abc002"), state: "waiting" })
		const context = setup({
			entries: [first, second, gone],
			files: [
				[first.path, V1],
				[sibling, V2],
				[second.path, V1]
			]
		})

		context.missingDirs.add(path.dirname(gone.path))
		context.moveToDownloads.mockResolvedValueOnce({ dir: "/Downloads/Filen unsaved edits", moved: [] })
		await context.service.signedOut(USER)()
		expect(context.moveToDownloads).toHaveBeenCalledWith([first.path, sibling, second.path, gone.path])
		expect(context.notifyMoved).not.toHaveBeenCalled()
		expect(context.notifyKept).toHaveBeenCalledExactlyOnceWith(2, first.path)

		context.files.clear()
		context.notifyKept.mockClear()
		context.missingDirs.add(path.dirname(first.path)).add(path.dirname(second.path))
		context.moveToDownloads.mockRejectedValueOnce(codedError("EACCES"))
		await context.service.signedOut(USER)()
		expect(context.notifyKept).not.toHaveBeenCalled()
	})

	test("sign-out removes only the signed-out user's other copies, earlier runs' included", async () => {
		const earlier = entryOf({ id: "e9", sessionId: "e9", path: copyPath("s-ear000"), state: "idle", openedAt: 1 })
		const theirs = entryOf({ id: "t1", sessionId: "t1", userId: OTHER, path: copyPath("s-oth000"), state: "waiting" })
		const context = setup({
			entries: [earlier, theirs],
			files: [
				[earlier.path, OPENED],
				[theirs.path, V1]
			]
		})

		await context.service.signedOut(USER)()

		expect(context.moveToDownloads).not.toHaveBeenCalled()
		expect([...context.entries.keys()]).toEqual(["t1"])
		expect(context.rmdir).toHaveBeenCalledWith(path.join(ROOT, "s-ear000"))
		expect(context.rmdir).toHaveBeenCalledTimes(1)
	})

	test("discard deletes the copy; dismissing an edited-copy alert keeps it", async () => {
		const gone = entryOf({ state: "ask", attention: { kind: "fileGone", copyName: null, at: 1 } })
		const edited = entryOf({
			id: "e2",
			sessionId: "e2",
			path: copyPath("s-abc001"),
			attention: { kind: "editedCopy", copyName: "report (edited copy).docx", at: 2 }
		})
		const context = await resumed(setup({ entries: [gone, edited] }))

		expect(await context.service.show("e1")).toEqual({ ok: true, value: null })
		expect(context.showItemInFolder).toHaveBeenCalledWith(gone.path)

		expect(await context.service.discard("e2")).toEqual({ ok: true, value: null })
		expect(context.entries.get("e2")?.attention).toBeNull()
		expect(context.rm).not.toHaveBeenCalled()

		expect(await context.service.discard("e1")).toEqual({ ok: true, value: null })
		expect(context.entries.has("e1")).toBe(false)
		expect(context.rm).toHaveBeenCalledWith(gone.path)
		expect(context.rmdir).toHaveBeenCalledWith(path.dirname(gone.path))
		expect(await context.service.attention()).toEqual([])

		// Only what Needs attention lists can be discarded.
		const watching = entryOf({ id: "e3", sessionId: "e3", path: copyPath("s-abc002") })

		context.entries.set("e3", watching)
		expect(await context.service.discard("e3")).toMatchObject({ ok: false, error: { code: "invalidItem" } })
		expect(context.entries.has("e3")).toBe(true)
	})
	test("a Save-As sibling survives the sweep, the resume drop and Discard; only the copy goes", async () => {
		const old = NOW - 3 * DAY
		const swept = entryOf({ state: "idle", openedAt: old })
		const resumed_ = entryOf({ id: "e2", sessionId: "e2", path: copyPath("s-abc001"), openedAt: old })
		const asked = entryOf({
			id: "e3",
			sessionId: "e3",
			path: copyPath("s-abc002"),
			state: "ask",
			attention: { kind: "fileGone", copyName: null, at: 1 }
		})
		const sibling = (entry: JournalEntry) => path.join(path.dirname(entry.path), "report-final.docx")
		const context = await resumed(
			setup({
				entries: [swept, resumed_, asked],
				files: [swept, resumed_, asked].flatMap(entry => [
					[entry.path, entry === asked ? V1 : OPENED] as [string, CopySnapshot],
					[sibling(entry), V2] as [string, CopySnapshot]
				])
			})
		)

		expect(await context.service.discard("e3")).toEqual({ ok: true, value: null })

		for (const entry of [swept, resumed_, asked]) {
			expect(context.files.has(entry.path)).toBe(false)
			expect(context.files.get(sibling(entry))).toEqual(V2)
			// Kept, so the sibling is never orphan-swept; the copy's notice is gone.
			expect(context.entries.get(entry.id)?.attention).toBeNull()
		}

		expect(context.rm.mock.calls.map(([target]) => target).sort()).toEqual([swept.path, resumed_.path, asked.path].sort())
		expect(await context.service.attention()).toEqual([])
	})

	test("a Save-As sibling of an unchanged copy is moved to Downloads at sign-out", async () => {
		const entry = entryOf()
		const sibling = path.join(path.dirname(entry.path), "report-final.docx")
		const context = setup({
			entries: [entry],
			files: [
				[entry.path, OPENED],
				[sibling, V2]
			]
		})

		expect(await context.service.confirmSignOut()).toBe(true)
		expect(context.confirmSignOut).toHaveBeenCalledWith(1)
		await context.service.signedOut(USER)()

		expect(context.moveToDownloads).toHaveBeenCalledWith([sibling])
		expect(context.entries.size).toBe(0)
		expect(context.rmdir).toHaveBeenCalledWith(path.dirname(entry.path))
	})

	test("an entry whose session directory is missing is kept, listed and counted, never dropped", async () => {
		const entry = entryOf({ state: "waiting" })
		const context = setup({ entries: [entry], files: [] })

		context.missingDirs.add(path.dirname(entry.path))
		await resumed(context)

		expect(context.entries.get("e1")).toMatchObject({ state: "ask", attention: { kind: "copyMissing" } })
		expect(context.raise).toHaveBeenCalledWith(USER, "copyMissing", "report.docx")
		expect(context.service.unsynced()).toBe(1)
		expect(context.tempSweep.mock.calls[0]?.[1]?.(path.dirname(entry.path))).toBe(true)

		await context.service.signedOut(USER)()
		expect(context.entries.has("e1")).toBe(true)

		// Only the user's Dismiss ends it.
		expect(await context.service.discard("e1")).toEqual({ ok: true, value: null })
		expect(context.entries.has("e1")).toBe(false)
	})

	test("two resumes at once (startup and a session change) raise one alert for a missing session directory", async () => {
		const entry = entryOf()
		const context = setup({ entries: [entry] })

		context.missingDirs.add(path.dirname(entry.path))
		context.files.delete(entry.path)
		await Promise.all([context.service.resume(USER), context.service.resume(USER)])
		await context.flush()

		expect(context.raise).toHaveBeenCalledTimes(1)
		expect(context.raise).toHaveBeenCalledWith(USER, "copyMissing", "report.docx")
	})

	test("the sweep keeps an edited-copy notice until it is dismissed", async () => {
		const noticed = entryOf({
			state: "idle",
			openedAt: 0,
			attention: { kind: "editedCopy", copyName: "report (edited copy).docx", at: 1 }
		})
		const context = await resumed(setup({ entries: [noticed] }))

		expect(context.entries.has("e1")).toBe(true)
		await context.service.discard("e1")
		await context.service.resume(USER)
		await context.flush()
		expect(context.entries.has("e1")).toBe(false)
	})

	test("a stale copy stays watched: a later save goes up as an edited copy", async () => {
		const context = await resumed(setup({ entries: [entryOf()] }))
		const file = copyPath("s-abc000")

		context.write(file, V1)
		await context.advance(SAVE_DEBOUNCE_MS)
		context.resolveResults.push({
			ok: true,
			value: { verdict: "newer", uuid: HEAD, name: "report.docx", size: 999, modified: 0, parent: ROOT_PARENT }
		})
		context.uploads[0]?.settle({ uploadedUuid: null, uploadedStableUuid: null })
		await context.flush()
		expect(context.entries.get("e1")?.state).toBe("stale")
		expect(context.live()).toHaveLength(1)

		context.resolveResults.push({ ok: true, value: { verdict: "newer", uuid: HEAD, name: "report.docx", parent: ROOT_PARENT } })
		context.write(file, V2)
		await context.advance(SAVE_DEBOUNCE_MS)
		expect(context.freeName).toHaveBeenCalledWith(expect.objectContaining({ style: "editedCopy" }))
	})
	test("editor lock and OS metadata files are never kept or moved: they go with the directory", async () => {
		for (const name of [
			"~$report.docx",
			".~lock.report.docx#",
			".DS_Store",
			"Thumbs.db",
			"desktop.ini",
			"DESKTOP.INI",
			".report.docx.swp"
		]) {
			expect(isEditorLeftover(name), name).toBe(true)
		}

		for (const name of ["report-final.docx", "~report.docx", "report.swp", ".hidden", "lock.report.docx#"]) {
			expect(isEditorLeftover(name), name).toBe(false)
		}

		const old = entryOf({ state: "idle", openedAt: 0 })
		const edited = entryOf({ id: "e2", sessionId: "e2", path: copyPath("s-abc001"), state: "waiting" })
		const leftovers = (entry: JournalEntry, names: string[]) =>
			names.map(name => [path.join(path.dirname(entry.path), name), V1] as [string, CopySnapshot])
		const context = setup({
			entries: [old, edited],
			files: [
				[old.path, OPENED],
				...leftovers(old, [".DS_Store", ".report.docx.swp"]),
				[edited.path, V1],
				...leftovers(edited, ["~$report.docx", ".DS_Store"])
			]
		})

		// Swept with its leftovers.
		context.resolveResults.push({ ok: false, error: { code: "hostUnavailable" } })
		await resumed(context)
		expect(context.entries.has("e1")).toBe(false)
		expect([...context.files.keys()].some(file => path.dirname(file) === path.dirname(old.path))).toBe(false)

		// Only the edit is moved at sign-out; the directory goes with its leftovers.
		await context.service.signedOut(USER)()
		expect(context.moveToDownloads).toHaveBeenCalledWith([edited.path])
		expect(context.entries.size).toBe(0)
	})

	test("an unchanged copy still open in an editor that left its lock is kept by the 24 h sweep until the lock goes", async () => {
		const word = entryOf({ state: "idle", openedAt: 0 })
		const libre = entryOf({ id: "e2", sessionId: "e2", path: copyPath("s-abc001"), state: "idle", openedAt: 0 })
		const wordLock = path.join(path.dirname(word.path), "~$port.docx")
		const context = setup({
			entries: [word, libre],
			files: [
				[word.path, OPENED],
				[wordLock, V1],
				[libre.path, OPENED],
				[path.join(path.dirname(libre.path), ".~lock.report.docx#"), V1]
			]
		})

		await resumed(context)
		expect(context.rm).not.toHaveBeenCalled()
		expect(context.entries.size).toBe(2)

		// The editor closed the document: the next sweep (any open) drops it.
		context.files.delete(wordLock)
		await context.service.open({
			uuid: COPY,
			stableUuid: null,
			name: "other.docx",
			size: 5,
			file: { variant: "AnyFile.File", value: `{"uuid":"${COPY}"}` },
			writable: false
		})
		await context.flush()
		expect(context.rm).toHaveBeenCalledWith(word.path)
		expect(context.entries.has(word.id)).toBe(false)
		expect(context.entries.has(libre.id)).toBe(true)
	})

	test("a copy older than 24 h found at startup with an editor's lock beside it is kept for a later sweep", async () => {
		const entry = entryOf({ openedAt: 0 })
		const context = setup({
			entries: [entry],
			files: [
				[entry.path, OPENED],
				[path.join(path.dirname(entry.path), "~$report.docx"), V1]
			]
		})

		await resumed(context)
		expect(context.rm).not.toHaveBeenCalled()
		expect(context.entries.get(entry.id)?.state).toBe("idle")
	})
})

describe("moveIntoDirectory", () => {
	function fakeFs(errors: { rename?: Record<string, string>; unlink?: string } = {}) {
		return {
			mkdir: vi.fn(() => Promise.resolve()),
			rename: vi.fn((from: string) => {
				const code = errors.rename?.[path.basename(from)]

				return code === undefined ? Promise.resolve() : Promise.reject(codedError(code))
			}),
			copyFile: vi.fn(() => Promise.resolve()),
			unlink: vi.fn(() => (errors.unlink === undefined ? Promise.resolve() : Promise.reject(codedError(errors.unlink)))),
			exists: () => Promise.resolve(false)
		}
	}

	test("logs the code of each file it leaves, no name, and nothing for one that is gone", async () => {
		const log = { warn: vi.fn() }
		const fs = fakeFs({ rename: { "a.docx": "EBUSY", "b.docx": "ENOENT" } })

		expect(await moveIntoDirectory("/dl", ["/s/1/a.docx", "/s/2/b.docx", "/s/3/c.docx"], fs, log)).toEqual({
			dir: "/dl",
			moved: ["/s/3/c.docx"]
		})
		expect(log.warn).toHaveBeenCalledExactlyOnceWith("open-in-app: unsaved file not moved: EBUSY")
	})

	test("a file copied to another volume counts as moved though its source cannot be deleted", async () => {
		const log = { warn: vi.fn() }
		const fs = fakeFs({ rename: { "a.docx": "EXDEV" }, unlink: "EBUSY" })

		expect(await moveIntoDirectory("/dl", ["/s/1/a.docx"], fs, log)).toEqual({ dir: "/dl", moved: ["/s/1/a.docx"] })
		expect(fs.copyFile).toHaveBeenCalledTimes(1)
		expect(log.warn).toHaveBeenCalledExactlyOnceWith("open-in-app: moved file's source not deleted: EBUSY")
	})
})
