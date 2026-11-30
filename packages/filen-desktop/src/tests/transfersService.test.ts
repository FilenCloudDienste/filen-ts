import path from "node:path"
import type { DesktopTransferEvent, DesktopTransferKind } from "@filen/shared/desktop"
import { localCollisionKey } from "@filen/shared/localName"
import { stringifyEnvelope } from "@filen/shared/session"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { DEFAULT_PREFS } from "../main/prefs.ts"
import { createTransfersService, type DownloadWatch, type NativeDownloadItem } from "../main/transfers/service.ts"
import { CHANNELS, TRANSFER_ITEMS_MAX } from "../shared/channels.ts"
import {
	type FromNative,
	LISTING_TTL_MS,
	type NativeOpArgs,
	type NativeTransferEvent,
	type NativeTransferSpec,
	type TransfersOp
} from "../shared/nativeProtocol.ts"
import { wasmDir, wasmFile } from "./nativeFakes.ts"

const DOWNLOADS = path.resolve("Downloads")
const FIXED = path.resolve("Fixed")
const PICKED = path.resolve("Picked")
const at = (dir: string, ...names: string[]) => path.join(dir, ...names)
const FILE_UUID = "4f8e2c1a-3b5d-4e6f-8a9b-0c1d2e3f4a5b"
const DIR_UUID = "6c5d4e3f-2a1b-4c0d-9e8f-7a6b5c4d3e2f"
const PARENT_UUID = "7d6e5f4a-3b2c-4d1e-8f9a-8b7c6d5e4f3a"
const LISTING = "2f5e8d3a-0b6c-4e4f-9d9a-7c3b5a4f6e8d"
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function fileItem(name = "a.txt", uuid = FILE_UUID): NativeDownloadItem {
	return { kind: "file", ref: { variant: "AnyFile.File", value: stringifyEnvelope(wasmFile(uuid, 10n, name)) }, name, size: 10 }
}

function dirItem(name = "Projects"): NativeDownloadItem {
	return {
		kind: "directory",
		ref: { variant: "AnyDirWithContext.Normal.Dir", value: stringifyEnvelope(wasmDir(DIR_UUID, name)) },
		name,
		size: 0
	}
}

const PARENT = { uuid: PARENT_UUID, ref: { variant: "AnyNormalDir.Dir" as const, value: stringifyEnvelope(wasmDir(PARENT_UUID)) } }

type Answer = (args: unknown) => Promise<unknown>

function setup(
	options: {
		platform?: NodeJS.Platform
		downloadDirectory?: string | null
		userId?: string | null
		now?: () => number
		stored?: readonly string[]
		storedDirectories?: readonly string[]
	} = {}
) {
	let generation = 1
	const answers: Partial<Record<TransfersOp, Answer>> = {}
	const ok = (value: unknown = null) => Promise.resolve({ ok: true, value })
	const supervisor = {
		callTransfers: vi.fn(
			<K extends TransfersOp>(op: K, args: NativeOpArgs<K>, _userId?: string, _timeoutMs?: number) =>
				(answers[op]?.(args) ?? ok()) as never
		),
		callTransfersIfRunning: vi.fn(<K extends TransfersOp>(_op: K, _args: NativeOpArgs<K>, _userId?: string) => ok() as never),
		user: vi.fn(() => Promise.resolve(options.userId === null ? null : { userId: options.userId ?? "1" })),
		ensure: vi.fn(),
		generation: () => generation
	}
	const disk = new Map<string, "file" | "directory">([
		[DOWNLOADS, "directory"],
		[PICKED, "directory"],
		[FIXED, "directory"]
	])
	const sizes = new Map<string, number>()
	let downloadDirectory = options.downloadDirectory === undefined ? null : options.downloadDirectory
	const prefs = {
		get: () => ({ ...DEFAULT_PREFS, downloadDirectory }),
		setDownloadDirectory: vi.fn((value: string | null) => {
			downloadDirectory = value

			return Promise.resolve({ ...DEFAULT_PREFS, downloadDirectory })
		})
	}
	const dialogs = {
		save: vi.fn((_options: Electron.SaveDialogOptions): Promise<string | null> => Promise.resolve(at(PICKED, "chosen.txt"))),
		open: vi.fn((_options: Electron.OpenDialogOptions): Promise<string[] | null> => Promise.resolve([PICKED]))
	}
	const fs = {
		stat: vi.fn((target: string) => {
			const kind = disk.get(target)

			return Promise.resolve(
				kind === undefined
					? null
					: { isFile: () => kind === "file", isDirectory: () => kind === "directory", size: sizes.get(target) ?? 0 }
			)
		}),
		exists: vi.fn((target: string) => Promise.resolve(disk.has(target)))
	}
	const shell = { showItemInFolder: vi.fn(), openPath: vi.fn((_target: string) => Promise.resolve("")) }
	const journal = { add: vi.fn(), remove: vi.fn(), discard: vi.fn(() => Promise.resolve()), sweep: vi.fn(() => Promise.resolve()) }
	const log = { info: vi.fn(), warn: vi.fn() }
	const stored = new Set(options.stored ?? [])
	const storedDirectories = new Set(options.storedDirectories ?? [])
	const offline = {
		localPath: vi.fn((uuid: string) => (stored.has(uuid) ? path.join("/offline/files", uuid) : null)),
		holdsDirectory: vi.fn((uuid: string) => storedDirectories.has(uuid))
	}
	const service = createTransfersService({
		supervisor,
		prefs,
		dialogs,
		fs,
		shell,
		journal,
		offline,
		downloadsDir: () => DOWNLOADS,
		platform: options.platform ?? "darwin",
		now: options.now ?? (() => 1000),
		log
	})
	const sent: DesktopTransferEvent[][] = []
	const page = {
		id: 7,
		send: vi.fn((channel: string, payload: unknown) => {
			if (channel === CHANNELS.transfersEvents) {
				sent.push(payload as DesktopTransferEvent[])
			}
		})
	}
	const startCalls = () =>
		supervisor.callTransfers.mock.calls
			.filter(call => call[0] === "transfersStart")
			.map(call => call[1] as { specs: NativeTransferSpec[] })
	const specs = () => startCalls().flatMap(call => call.specs)
	const host = (events: NativeTransferEvent[], userId = "1") => {
		service.nativeEvent({ t: "transfers", events } satisfies FromNative, userId)
	}

	return {
		service,
		supervisor,
		answers,
		prefs,
		dialogs,
		fs,
		disk,
		sizes,
		shell,
		journal,
		offline,
		log,
		page,
		sent,
		startCalls,
		specs,
		host,
		setGeneration: (next: number) => {
			generation = next
		}
	}
}

function started(result: unknown): string[] {
	const value = result as { ok: true; value: { status: "started"; ids: string[] } }

	expect(value).toMatchObject({ ok: true, value: { status: "started" } })

	return value.value.ids
}

beforeEach(() => {
	vi.useRealTimers()
})

describe("transfers service: downloads", () => {
	it("downloads one file into the fixed directory without a dialog", async () => {
		const { service, dialogs, specs } = setup({ downloadDirectory: FIXED })
		const ids = started(await service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page" }))

		expect(dialogs.save).not.toHaveBeenCalled()
		expect(dialogs.open).not.toHaveBeenCalled()
		expect(specs()).toEqual([{ id: ids[0], t: "downloadFile", file: fileItem().ref, path: at(FIXED, "a.txt"), conflict: "keepBoth" }])
		expect(ids[0]).toMatch(UUID)
	})

	it("asks with a save dialog for one file when no directory is set and replaces there", async () => {
		const { service, dialogs, specs } = setup()

		await service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page" })

		expect(dialogs.save).toHaveBeenCalledWith({ defaultPath: at(DOWNLOADS, "a.txt") })
		expect(specs()).toMatchObject([{ t: "downloadFile", path: at(PICKED, "chosen.txt"), conflict: "replace" }])

		// The next save dialog opens where the last one saved.
		await service.startDownload({ items: [fileItem("b.txt")], destination: { kind: "prefs" }, origin: "page" })

		expect(dialogs.save).toHaveBeenLastCalledWith({ defaultPath: at(PICKED, "b.txt") })
	})

	it("a fixed directory that no longer exists falls back to the dialog and logs the path", async () => {
		const { service, dialogs, log } = setup({ downloadDirectory: path.resolve("Gone") })

		await service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page" })

		expect(dialogs.save).toHaveBeenCalledOnce()
		expect(log.warn).toHaveBeenCalledWith(expect.stringContaining(path.resolve("Gone")))
	})

	it("logs each start with its destination and each settle with its id, code and path", async () => {
		const { service, log, host } = setup({ downloadDirectory: FIXED })
		const ids = started(
			await service.startDownload({ items: [fileItem(), fileItem("b.txt")], destination: { kind: "prefs" }, origin: "page" })
		)

		expect(log.info).toHaveBeenCalledWith(`transfers: 2 downloads started into ${FIXED}`)

		host([
			{ k: "settled", id: ids[0] ?? "", outcome: "done" },
			{ k: "settled", id: ids[1] ?? "", outcome: "error", error: { code: "localFull" } }
		])

		expect(log.info).toHaveBeenCalledWith(`transfers: ${ids[0] ?? ""} done ${at(FIXED, "a.txt")}`)
		expect(log.warn).toHaveBeenCalledWith(`transfers: ${ids[1] ?? ""} error: localFull ${at(FIXED, "b.txt")}`)
	})

	it("asks for a directory for a multi-selection", async () => {
		const { service, dialogs, specs } = setup()

		await service.startDownload({ items: [fileItem(), fileItem("b.txt")], destination: { kind: "prefs" }, origin: "page" })

		expect(dialogs.open).toHaveBeenCalledWith({ properties: ["openDirectory", "createDirectory"], defaultPath: DOWNLOADS })
		expect(specs().map(spec => spec.path)).toEqual([at(PICKED, "a.txt"), at(PICKED, "b.txt")])
	})

	it("ask forces the directory picker even with a fixed directory", async () => {
		const { service, dialogs, specs } = setup({ downloadDirectory: FIXED })

		await service.startDownload({ items: [fileItem()], destination: { kind: "prefs", ask: true }, origin: "page" })

		expect(dialogs.open).toHaveBeenCalledOnce()
		expect(specs()).toMatchObject([{ path: at(PICKED, "a.txt"), conflict: "keepBoth" }])
	})

	it("a canceled dialog starts nothing and calls no host", async () => {
		const { service, dialogs, supervisor } = setup()

		dialogs.save.mockResolvedValue(null)
		dialogs.open.mockResolvedValue(null)

		expect(await service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page" })).toEqual({
			ok: true,
			value: { status: "canceled" }
		})
		expect(await service.startDownload({ items: [fileItem(), dirItem()], destination: { kind: "prefs" }, origin: "page" })).toEqual({
			ok: true,
			value: { status: "canceled" }
		})
		expect(supervisor.callTransfers).not.toHaveBeenCalled()
	})

	it("no signed-in user answers unauthenticated", async () => {
		const { service, supervisor } = setup({ userId: null })

		expect(await service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page" })).toEqual({
			ok: false,
			error: { code: "unauthenticated" }
		})
		expect(supervisor.callTransfers).not.toHaveBeenCalled()
	})

	it("keeps both on a name collision, also between two downloads started together", async () => {
		const { service, disk, specs } = setup({ downloadDirectory: FIXED })

		disk.set(at(FIXED, "a.txt"), "file")
		await Promise.all([
			service.startDownload({ items: [fileItem(), fileItem("A.TXT")], destination: { kind: "prefs" }, origin: "page" }),
			service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page" })
		])

		const paths = specs().map(spec => spec.path)

		// The fake disk is case-sensitive: "A.TXT" is free there, and only the reservations keep the three apart.
		expect(paths.map(target => localCollisionKey(path.basename(target))).sort()).toEqual(["a (1).txt", "a (2).txt", "a.txt"])
		expect(paths).not.toContain(at(FIXED, "a.txt"))
	})

	it("a settled download frees its reserved name", async () => {
		const { service, specs, host } = setup({ downloadDirectory: FIXED })
		const [id] = started(await service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page" }))

		host([{ k: "settled", id: id ?? "", outcome: "error", error: { code: "unknown" } }])
		await service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page" })

		expect(specs().map(spec => spec.path)).toEqual([at(FIXED, "a.txt"), at(FIXED, "a.txt")])
	})

	it("runs a remote name through localName", async () => {
		const { service, specs } = setup({ platform: "win32", downloadDirectory: FIXED })

		await service.startDownload({ items: [fileItem("CON")], destination: { kind: "prefs" }, origin: "page" })

		expect(specs()[0]?.path).toBe(at(FIXED, "CON_"))
	})

	it("downloads a directory as a downloadDirectory spec into a free name", async () => {
		const { service, disk, specs, journal } = setup({ downloadDirectory: FIXED })

		disk.set(at(FIXED, "Projects"), "directory")

		const [id] = started(await service.startDownload({ items: [dirItem()], destination: { kind: "prefs" }, origin: "page" }))

		expect(specs()).toEqual([{ id, t: "downloadDirectory", dir: dirItem().ref, path: at(FIXED, "Projects (1)") }])
		expect(journal.add).toHaveBeenCalledWith([{ id, dir: at(FIXED, "Projects (1)"), names: [], tree: true }])
	})

	it("journals the staging and SDK temp names of a file download", async () => {
		const { service, journal } = setup({ downloadDirectory: FIXED })
		const [id] = started(await service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page" }))

		expect(journal.add).toHaveBeenCalledWith([{ id, dir: FIXED, names: [`${id ?? ""}.filendl`, `${FILE_UUID}.filendl`], tree: false }])
	})

	it("starts every item of one action with one host call", async () => {
		const { service, startCalls } = setup({ downloadDirectory: FIXED })

		await service.startDownload({
			items: [fileItem(), fileItem("b.txt"), dirItem()],
			destination: { kind: "prefs" },
			origin: "page"
		})

		expect(startCalls()).toHaveLength(1)
		expect(startCalls()[0]?.specs).toHaveLength(3)
	})

	it("a host failure at start settles every id error and returns the error", async () => {
		const { service, answers, page, sent, journal } = setup({ downloadDirectory: FIXED })

		service.subscribe(page, true)
		answers.transfersStart = () => Promise.resolve({ ok: false, error: { code: "hostUnavailable" } })

		const result = await service.startDownload({
			items: [fileItem(), fileItem("b.txt")],
			destination: { kind: "prefs" },
			origin: "page"
		})

		expect(result).toEqual({ ok: false, error: { code: "hostUnavailable" } })

		const ids = sent.flatMap(events => events.flatMap(event => (event.t === "added" ? event.transfers.map(row => row.id) : [])))

		expect(sent.flat().filter(event => event.t === "settled")).toEqual(
			ids.map(id => ({ t: "settled", id, outcome: "error", error: { code: "hostUnavailable" } }))
		)
		expect(journal.discard).toHaveBeenCalledWith(ids)
		expect(service.active()).toBe(0)
	})

	it("a timed-out start cancels on a running host and settles timeout", async () => {
		const { service, answers, supervisor } = setup({ downloadDirectory: FIXED })

		answers.transfersStart = () => Promise.resolve({ ok: false, error: { code: "timeout" } })

		const result = await service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page" })

		expect(result).toEqual({ ok: false, error: { code: "timeout" } })
		expect(supervisor.callTransfersIfRunning).toHaveBeenCalledWith("transfersCancel", { ids: [expect.stringMatching(UUID)] }, "1")
		expect(service.active()).toBe(0)
	})

	it("a host that is starting while transfersStart runs does not interrupt the new rows", async () => {
		const { service, answers } = setup({ downloadDirectory: FIXED })
		const reply = Promise.withResolvers<unknown>()

		answers.transfersStart = () => reply.promise

		const starting = service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page" })

		await vi.waitFor(() => {
			expect(service.active()).toBe(1)
		})
		service.hostChanged({ state: "running" }, 1)
		service.hostChanged({ state: "starting" }, 1)
		service.hostChanged({ state: "running" }, 2)
		reply.resolve({ ok: true, value: null })
		started(await starting)

		expect(service.active()).toBe(1)
	})

	it("running to off settles only rows of that generation interrupted and unlinks their staging files", async () => {
		const { service, journal, setGeneration } = setup({ downloadDirectory: FIXED })
		const watch = { onSettled: vi.fn() }

		service.hostChanged({ state: "running" }, 1)

		const [first] = started(await service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page", watch }))

		service.hostChanged({ state: "off" }, 1)
		setGeneration(2)
		service.hostChanged({ state: "running" }, 2)

		const [second] = started(
			await service.startDownload({ items: [fileItem("b.txt")], destination: { kind: "prefs" }, origin: "page" })
		)

		service.hostChanged({ state: "restarting", retryAt: 5 }, 1)

		expect(watch.onSettled).toHaveBeenCalledWith({
			id: first,
			outcome: "error",
			error: { code: "interrupted" },
			path: at(FIXED, "a.txt")
		})
		expect(journal.discard).toHaveBeenCalledWith([first])
		expect(service.list().map(row => row.id)).toEqual([second])
	})

	it("host stop settles active transfers interrupted and calls watch.onSettled", async () => {
		const { service, page, sent } = setup({ downloadDirectory: FIXED })
		const watch = { onSettled: vi.fn() }

		service.hostChanged({ state: "running" }, 1)

		const [id] = started(await service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page", watch }))

		service.subscribe(page, true)
		service.hostChanged({ state: "failed", reason: "crashLoop" }, 1)

		expect(sent.at(-1)).toEqual([{ t: "settled", id, outcome: "error", error: { code: "interrupted" } }])
		expect(watch.onSettled).toHaveBeenCalledOnce()
		expect(service.active()).toBe(0)
	})

	it("pushes added, progress and settled to a subscribed page and nothing to an unsubscribed one", async () => {
		const { service, page, sent, host } = setup({ downloadDirectory: FIXED })
		const other = { id: 8, send: vi.fn() }

		service.subscribe(page, true)
		service.subscribe(other, true)
		service.subscribe(other, false)

		const [id = ""] = started(await service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page" }))

		host([
			{ k: "progress", id, size: 10, bytes: 4, files: null },
			{ k: "settled", id, outcome: "done", savedPath: at(FIXED, "a.txt") }
		])

		expect(sent).toEqual([
			[{ t: "snapshot", transfers: [] }],
			[
				{
					t: "added",
					transfers: [
						{
							id,
							direction: "download",
							kind: "file",
							origin: "page",
							group: expect.stringMatching(UUID) as string,
							name: "a.txt",
							parentUuid: null,
							size: 10,
							bytes: 0,
							files: null,
							paused: false,
							startedAt: 1000,
							revealable: true
						}
					]
				}
			],
			[
				{ t: "progress", updates: [{ id, size: 10, bytes: 4, files: null }] },
				{ t: "settled", id, outcome: "done" }
			]
		])
		expect(other.send).toHaveBeenCalledTimes(1)
	})

	it("ignores another user's events and progress for unknown ids", async () => {
		const { service, page, sent, host } = setup({ downloadDirectory: FIXED })
		const [id = ""] = started(await service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page" }))

		service.subscribe(page, true)
		host([{ k: "settled", id, outcome: "done" }], "2")
		host([{ k: "progress", id: LISTING, size: 1, bytes: 1, files: null }])

		expect(sent).toHaveLength(1)
		expect(service.active()).toBe(1)
	})

	it("a page subscribing late gets a snapshot with bytes and paused state", async () => {
		const { service, page, sent, host } = setup({ downloadDirectory: FIXED })
		const [id = ""] = started(await service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page" }))

		host([{ k: "progress", id, size: 10, bytes: 6, files: null }])
		service.setPaused([id], true)
		service.subscribe(page, true)

		expect(sent).toEqual([[{ t: "snapshot", transfers: [expect.objectContaining({ id, bytes: 6, paused: true }) as unknown] }]])
	})

	it("pageGone stops sends to that page", async () => {
		const { service, page, sent } = setup({ downloadDirectory: FIXED })

		service.subscribe(page, true)
		service.pageGone(page.id)
		await service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page" })

		expect(sent).toHaveLength(1)
	})

	it("signedOut settles cancelled without calling the host", async () => {
		const { service, supervisor, page, sent, journal } = setup({ downloadDirectory: FIXED })
		const watch = { onSettled: vi.fn() }
		const [id] = started(await service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page", watch }))

		supervisor.callTransfers.mockClear()
		service.subscribe(page, true)

		const discardStaging = service.signedOut()

		expect(sent.at(-1)).toEqual([{ t: "settled", id, outcome: "cancelled" }])
		expect(watch.onSettled).toHaveBeenCalledWith({ id, outcome: "cancelled", path: at(FIXED, "a.txt") })
		// The host may still write there until it has stopped.
		expect(journal.discard).not.toHaveBeenCalled()
		await discardStaging()
		expect(journal.discard).toHaveBeenCalledWith([id])
		expect(supervisor.callTransfers).not.toHaveBeenCalled()
		expect(supervisor.callTransfersIfRunning).not.toHaveBeenCalled()
		expect(service.active()).toBe(0)
	})

	it("sign-out during a pending start ends its rows cancelled once and discards staging after the host stopped", async () => {
		const { service, answers, page, sent, journal } = setup({ downloadDirectory: FIXED })
		const reply = Promise.withResolvers<unknown>()

		answers.transfersStart = () => reply.promise
		service.subscribe(page, true)

		const starting = service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page" })

		await vi.waitFor(() => {
			expect(service.active()).toBe(1)
		})

		const [id] = service.list().map(row => row.id)
		const discardStaging = service.signedOut()

		reply.resolve({ ok: true, value: null })
		await starting
		expect(journal.discard).not.toHaveBeenCalled()
		await discardStaging()

		expect(journal.discard).toHaveBeenCalledWith([id])
		expect(sent.flat().filter(event => event.t === "settled")).toEqual([{ t: "settled", id, outcome: "cancelled" }])
		expect(service.active()).toBe(0)
	})

	it("a start still asking for its destination when sign-out lands starts nothing", async () => {
		const { service, dialogs, supervisor, journal } = setup()
		const saved = Promise.withResolvers<string | null>()

		dialogs.save.mockReturnValue(saved.promise)

		const starting = service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page" })

		await vi.waitFor(() => {
			expect(dialogs.save).toHaveBeenCalled()
		})
		service.signedOut()
		saved.resolve(at(PICKED, "a.txt"))

		expect(await starting).toEqual({ ok: false, error: { code: "unauthenticated" } })
		expect(supervisor.callTransfers).not.toHaveBeenCalled()
		expect(journal.add).not.toHaveBeenCalled()
		expect(service.active()).toBe(0)
	})

	it("a session restart (running to starting) interrupts the old generation's rows", async () => {
		const { service } = setup({ downloadDirectory: FIXED })

		service.hostChanged({ state: "running" }, 1)
		await service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page" })
		service.hostChanged({ state: "starting" }, 1)

		expect(service.active()).toBe(0)
	})

	it("a host crash while transfersStart is pending leaves the rows to the start's own result", async () => {
		const { service, answers, page, sent } = setup({ downloadDirectory: FIXED })
		const reply = Promise.withResolvers<unknown>()

		answers.transfersStart = () => reply.promise
		service.hostChanged({ state: "running" }, 1)
		service.subscribe(page, true)

		const starting = service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page" })

		await vi.waitFor(() => {
			expect(service.active()).toBe(1)
		})
		service.hostChanged({ state: "restarting", retryAt: 5 }, 1)
		expect(service.active()).toBe(1)
		reply.resolve({ ok: false, error: { code: "hostUnavailable" } })

		expect(await starting).toEqual({ ok: false, error: { code: "hostUnavailable" } })
		expect(sent.flat().filter(event => event.t === "settled")).toEqual([
			{ t: "settled", id: expect.stringMatching(UUID) as string, outcome: "error", error: { code: "hostUnavailable" } }
		])
	})

	it("settles a row once: a duplicate settle in one message and a host settle after a local one are dropped", async () => {
		const { service, page, sent, host, journal } = setup({ downloadDirectory: FIXED })
		const [a = "", b = ""] = started(
			await service.startDownload({ items: [fileItem(), fileItem("b.txt")], destination: { kind: "prefs" }, origin: "page" })
		)

		service.hostChanged({ state: "running" }, 1)
		service.subscribe(page, true)
		host([
			{ k: "settled", id: a, outcome: "done" },
			{ k: "settled", id: a, outcome: "error", error: { code: "unknown" } }
		])
		service.hostChanged({ state: "off" }, 1)
		host([{ k: "settled", id: b, outcome: "done" }])

		expect(sent.flat().filter(event => event.t === "settled")).toEqual([
			{ t: "settled", id: a, outcome: "done" },
			{ t: "settled", id: b, outcome: "error", error: { code: "interrupted" } }
		])
		expect(journal.remove).toHaveBeenCalledTimes(1)
	})

	it("two downloads started at once into one directory keep both", async () => {
		const { service, specs } = setup({ downloadDirectory: FIXED })

		await Promise.all([
			service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page" }),
			service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page" })
		])

		expect(
			specs()
				.map(spec => spec.path)
				.sort()
		).toEqual([at(FIXED, "a (1).txt"), at(FIXED, "a.txt")])
	})

	it("a reload re-subscribes for a fresh snapshot and two windows each get every round once", async () => {
		const { service, page, sent, host } = setup({ downloadDirectory: FIXED })
		const other = { id: 8, send: vi.fn() }

		service.subscribe(page, true)

		const [id = ""] = started(await service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page" }))

		host([{ k: "progress", id, size: 10, bytes: 4, files: null }])
		service.subscribe(page, true)
		service.subscribe(other, true)
		host([{ k: "progress", id, size: 10, bytes: 8, files: null }])

		expect(sent.at(-2)).toEqual([{ t: "snapshot", transfers: [expect.objectContaining({ id, bytes: 4 }) as unknown] }])
		expect(sent.at(-1)).toEqual([{ t: "progress", updates: [{ id, size: 10, bytes: 8, files: null }] }])
		expect(sent.filter(events => events[0]?.t === "progress")).toHaveLength(2)
		expect(other.send).toHaveBeenCalledTimes(2)
	})

	it("a planning failure releases every name the action reserved", async () => {
		const { service, fs, specs } = setup({ downloadDirectory: FIXED })

		fs.exists.mockImplementation((target: string) =>
			target === at(FIXED, "b.txt") ? Promise.reject(new Error("EIO")) : Promise.resolve(false)
		)

		await expect(
			service.startDownload({ items: [fileItem(), fileItem("b.txt")], destination: { kind: "prefs" }, origin: "page" })
		).rejects.toThrow("EIO")
		expect(service.active()).toBe(0)

		fs.exists.mockResolvedValue(false)
		await service.startDownload({ items: [fileItem(), fileItem("b.txt")], destination: { kind: "prefs" }, origin: "page" })

		expect(specs().map(spec => spec.path)).toEqual([at(FIXED, "a.txt"), at(FIXED, "b.txt")])
	})

	it("reads the SDK temp's uuid wherever the File's uuid key sits", async () => {
		const { service, journal } = setup({ downloadDirectory: FIXED })
		const { uuid, ...rest } = wasmFile(FILE_UUID, 10n)
		const item: NativeDownloadItem = {
			kind: "file",
			ref: { variant: "AnyFile.File", value: stringifyEnvelope({ ...rest, uuid }) },
			name: "a.txt",
			size: 10
		}
		const [id] = started(await service.startDownload({ items: [item], destination: { kind: "prefs" }, origin: "page" }))

		expect(journal.add).toHaveBeenCalledWith([{ id, dir: FIXED, names: [`${id ?? ""}.filendl`, `${FILE_UUID}.filendl`], tree: false }])
	})

	it("cancel and pause never start the host", async () => {
		const { service, supervisor, page, sent } = setup({ downloadDirectory: FIXED })
		const [id = ""] = started(await service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page" }))

		supervisor.callTransfers.mockClear()
		service.subscribe(page, true)
		service.setPaused([id], true)
		service.setPaused([id], true)
		service.cancel([id, LISTING])

		expect(supervisor.callTransfers).not.toHaveBeenCalled()
		expect(supervisor.callTransfersIfRunning.mock.calls).toEqual([
			["transfersPause", { ids: [id], paused: true }, "1"],
			["transfersCancel", { ids: [id] }, "1"]
		])
		expect(sent.at(-1)).toEqual([{ t: "paused", ids: [id], paused: true }])
	})

	it("a cancel or pause before the host acked the start is sent once it acks", async () => {
		const { service, answers, supervisor } = setup({ downloadDirectory: FIXED })
		const reply = Promise.withResolvers<unknown>()

		answers.transfersStart = () => reply.promise

		const starting = service.startDownload({ items: [fileItem(), fileItem("b.txt")], destination: { kind: "prefs" }, origin: "page" })

		await vi.waitFor(() => {
			expect(service.list()).toHaveLength(2)
		})

		const [first = "", second = ""] = service.list().map(row => row.id)

		service.setPaused([first], true)
		service.cancel([second])
		supervisor.callTransfersIfRunning.mockClear()
		reply.resolve({ ok: true, value: null })
		await starting

		expect(supervisor.callTransfersIfRunning.mock.calls).toEqual([
			["transfersPause", { ids: [first], paused: true }, "1"],
			["transfersCancel", { ids: [second] }, "1"]
		])
	})

	it("active(userId) counts only that user's running transfers", async () => {
		const { service } = setup({ downloadDirectory: FIXED })

		await service.startDownload({ items: [fileItem(), fileItem("b.txt")], destination: { kind: "prefs" }, origin: "page" })

		expect(service.active("1")).toBe(2)
		expect(service.active("2")).toBe(0)
		expect(service.active()).toBe(2)
	})

	it("the last settle calls supervisor.ensure", async () => {
		const { service, supervisor, host } = setup({ downloadDirectory: FIXED })
		const [a = "", b = ""] = started(
			await service.startDownload({ items: [fileItem(), fileItem("b.txt")], destination: { kind: "prefs" }, origin: "page" })
		)

		host([{ k: "settled", id: a, outcome: "done" }])
		expect(supervisor.ensure).not.toHaveBeenCalled()
		host([{ k: "settled", id: b, outcome: "done" }])

		expect(supervisor.ensure).toHaveBeenCalledWith("transfers settled")
	})

	it("startDownload with origin drag shows in the page like any other", async () => {
		const { service, page, sent } = setup()

		service.subscribe(page, true)
		await service.startDownload({
			items: [fileItem()],
			destination: { kind: "exact", path: at(PICKED, "drop.txt"), conflict: "replace" },
			origin: "drag",
			revealable: false
		})

		expect(sent.at(-1)).toEqual([
			{ t: "added", transfers: [expect.objectContaining({ origin: "drag", name: "a.txt", revealable: false }) as unknown] }
		])
	})

	it("watch reports progress, the SDK temp and the settle with the saved path", async () => {
		const { service, host } = setup({ downloadDirectory: FIXED })
		const watch = { onProgress: vi.fn(), onTemp: vi.fn(), onSettled: vi.fn() } satisfies DownloadWatch
		const [id = ""] = started(
			await service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page", watch })
		)

		expect(watch.onTemp).toHaveBeenCalledWith(id, at(FIXED, `${FILE_UUID}.filendl`))
		host([
			{ k: "progress", id, size: 10, bytes: 3, files: null },
			{ k: "settled", id, outcome: "done", savedPath: at(FIXED, "a (1).txt") }
		])

		expect(watch.onProgress).toHaveBeenCalledWith(id, 3, 10)
		expect(watch.onSettled).toHaveBeenCalledWith({ id, outcome: "done", path: at(FIXED, "a (1).txt") })
	})

	it("a stored file downloads with the offline flag", async () => {
		const { service, specs, journal, offline } = setup({ downloadDirectory: FIXED, stored: [FILE_UUID] })
		const ids = started(await service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page" }))
		const id = ids[0] ?? ""

		expect(offline.localPath).toHaveBeenCalledWith(FILE_UUID)
		expect(specs()).toEqual([
			{ id, t: "downloadFile", file: fileItem().ref, path: at(FIXED, "a.txt"), conflict: "keepBoth", offline: true }
		])
		expect(journal.add).toHaveBeenCalledWith([{ id, dir: FIXED, names: [`${id}.filendl`, `${FILE_UUID}.filendl`], tree: false }])
	})

	it("a directory the store holds downloads as downloadOfflineDirectory", async () => {
		const { service, specs, journal } = setup({ downloadDirectory: FIXED, storedDirectories: [DIR_UUID] })
		const ids = started(await service.startDownload({ items: [dirItem()], destination: { kind: "prefs" }, origin: "page" }))
		const id = ids[0] ?? ""

		expect(specs()).toEqual([{ id, t: "downloadOfflineDirectory", dir: dirItem().ref, uuid: DIR_UUID, path: at(FIXED, "Projects") }])
		expect(journal.add).toHaveBeenCalledWith([{ id, dir: at(FIXED, "Projects"), names: [], tree: true }])

		// A directory shared with the user: its uuid is the shared directory's.
		const shared: NativeDownloadItem = {
			kind: "directory",
			ref: {
				variant: "AnyDirWithContext.Shared.Dir",
				value: stringifyEnvelope({ dir: { inner: wasmDir(DIR_UUID, "Shared"), sharedTag: true }, shareInfo: { sharer: {} } })
			},
			name: "Shared",
			size: 0
		}

		await service.startDownload({ items: [shared], destination: { kind: "prefs" }, origin: "page" })

		expect(specs()[1]).toMatchObject({ t: "downloadOfflineDirectory", dir: shared.ref, uuid: DIR_UUID })

		// The root of a share: its uuid is its RootDirWithMeta's.
		const root: NativeDownloadItem = {
			kind: "directory",
			ref: {
				variant: "AnyDirWithContext.Shared.Root",
				value: stringifyEnvelope({
					dir: {
						inner: {
							uuid: DIR_UUID,
							color: "default",
							timestamp: 3n,
							meta: { type: "decoded", data: { name: "Root", created: 1n } }
						},
						sharingRole: { sharer: {} },
						writeAccess: false
					},
					shareInfo: { sharer: {} }
				})
			},
			name: "Root",
			size: 0
		}

		await service.startDownload({ items: [root], destination: { kind: "prefs" }, origin: "page" })

		expect(specs()[2]).toMatchObject({ t: "downloadOfflineDirectory", dir: root.ref, uuid: DIR_UUID })
	})

	it("anything else downloads as before", async () => {
		const { service, specs } = setup({ downloadDirectory: FIXED, stored: [DIR_UUID], storedDirectories: [FILE_UUID] })

		await service.startDownload({ items: [fileItem(), dirItem()], destination: { kind: "prefs" }, origin: "page" })

		expect(specs()).toEqual([
			expect.not.objectContaining({ offline: expect.anything() }),
			expect.objectContaining({ t: "downloadDirectory" })
		])
		expect(specs()[0]).toMatchObject({ t: "downloadFile" })

		// A held directory whose ref the store cannot hold (the drive root, a linked directory) stays a downloadDirectory.
		const root: NativeDownloadItem = {
			kind: "directory",
			ref: { variant: "AnyDirWithContext.Normal.Root", value: stringifyEnvelope({ uuid: FILE_UUID }) },
			name: "Root",
			size: 0
		}

		await service.startDownload({ items: [root], destination: { kind: "prefs" }, origin: "page" })

		expect(specs()[2]).toMatchObject({ t: "downloadDirectory" })

		// A linked (anonymous) file never takes the local path, though the store holds its uuid.
		const { service: held, specs: heldSpecs } = setup({ downloadDirectory: FIXED, stored: [FILE_UUID] })
		const linked: NativeDownloadItem = { ...fileItem(), ref: { variant: "AnyFile.Linked", value: fileItem().ref.value } }

		await held.startDownload({ items: [linked, fileItem("b.txt")], destination: { kind: "prefs" }, origin: "page" })

		expect(heldSpecs()[0]).not.toHaveProperty("offline")
		expect(heldSpecs()[1]).toMatchObject({ offline: true })
	})
})

describe("transfers service: listings", () => {
	const entries = [
		{ segments: ["Projects"], directory: true, size: 0, mtimeMs: null, listIndex: null, source: 0 },
		{ segments: ["Projects", "b.txt"], directory: false, size: 5, mtimeMs: 2, listIndex: 0, source: 0 }
	]

	it("listTree holds the listing for demand until released", async () => {
		const { service, answers, supervisor } = setup()

		answers.transfersListTree = () => Promise.resolve({ ok: true, value: { entries } })

		expect(await service.listTree({ listingId: LISTING, items: [dirItem()], maxEntries: 100 })).toEqual({
			ok: true,
			value: { entries }
		})
		expect(supervisor.callTransfers).toHaveBeenCalledWith(
			"transfersListTree",
			{ listingId: LISTING, items: [{ ref: dirItem().ref, name: "Projects" }], maxEntries: 100 },
			"1",
			600_000
		)
		expect(service.active("1")).toBe(1)
		service.releaseTree(LISTING)

		expect(service.active("1")).toBe(0)
		expect(supervisor.callTransfersIfRunning).toHaveBeenCalledWith("transfersReleaseTree", { listingId: LISTING }, "1")
		expect(supervisor.ensure).toHaveBeenCalledWith("listing released")
	})

	it("a release while listTree is pending reaches the host at once and nothing is held after", async () => {
		const { service, answers, supervisor } = setup()
		const reply = Promise.withResolvers<unknown>()

		answers.transfersListTree = () => reply.promise

		const listed = service.listTree({ listingId: LISTING, items: [dirItem()], maxEntries: 100 })

		await vi.waitFor(() => {
			expect(supervisor.callTransfers).toHaveBeenCalled()
		})
		service.releaseTree(LISTING)
		service.releaseTree(LISTING)

		expect(supervisor.callTransfersIfRunning).toHaveBeenCalledTimes(1)
		expect(supervisor.callTransfersIfRunning).toHaveBeenCalledWith("transfersReleaseTree", { listingId: LISTING }, "1")

		reply.resolve({ ok: true, value: { entries } })

		expect(await listed).toEqual({ ok: true, value: { entries } })
		expect(service.active("1")).toBe(0)
		service.releaseTree(LISTING)
		expect(supervisor.callTransfersIfRunning).toHaveBeenCalledTimes(1)
	})

	it("a timed-out listTree releases the listing on a running host", async () => {
		const { service, answers, supervisor } = setup()

		answers.transfersListTree = () => Promise.resolve({ ok: false, error: { code: "timeout" } })

		expect(await service.listTree({ listingId: LISTING, items: [dirItem()], maxEntries: 100 })).toEqual({
			ok: false,
			error: { code: "timeout" }
		})
		expect(supervisor.callTransfersIfRunning).toHaveBeenCalledWith("transfersReleaseTree", { listingId: LISTING }, "1")
		expect(service.active()).toBe(0)
	})

	it("a listing main holds expires with the host's TTL", async () => {
		vi.useFakeTimers()

		const { service, answers, supervisor } = setup({ now: Date.now })

		answers.transfersListTree = () => Promise.resolve({ ok: true, value: { entries } })
		await service.listTree({ listingId: LISTING, items: [dirItem()], maxEntries: 100 })
		await vi.advanceTimersByTimeAsync(LISTING_TTL_MS - 1)
		expect(service.active()).toBe(1)
		await vi.advanceTimersByTimeAsync(1)

		expect(service.active()).toBe(0)
		expect(supervisor.ensure).toHaveBeenCalledWith("listing expired")
		expect(vi.getTimerCount()).toBe(0)
		vi.useRealTimers()
	})

	it("startListedDownload rows are not revealable", async () => {
		const { service, answers, specs, page, sent, journal } = setup()

		answers.transfersListTree = () => Promise.resolve({ ok: true, value: { entries } })
		await service.listTree({ listingId: LISTING, items: [dirItem()], maxEntries: 100 })
		service.subscribe(page, true)

		const temp = path.resolve("drag", "Projects", "b.txt")
		const [id] = started(
			await service.startListedDownload({
				listingId: LISTING,
				entries: [{ index: 0, path: temp, name: "b.txt", size: 5 }],
				watch: { onSettled: vi.fn() }
			})
		)

		expect(specs()).toEqual([{ id, t: "downloadListed", listingId: LISTING, index: 0, path: temp }])
		expect(sent.at(-1)).toEqual([
			{ t: "added", transfers: [expect.objectContaining({ origin: "drag", revealable: false, size: 5 }) as unknown] }
		])
		expect(journal.add).toHaveBeenCalledWith([{ id, dir: path.dirname(temp), names: [`${id ?? ""}.filendl`], tree: false }])
	})

	it("startListedDownload of a listing main does not hold answers invalidItem", async () => {
		const { service, supervisor } = setup()

		expect(
			await service.startListedDownload({
				listingId: LISTING,
				entries: [{ index: 0, path: path.resolve("x"), name: "x", size: 1 }],
				watch: { onSettled: vi.fn() }
			})
		).toEqual({ ok: false, error: { code: "invalidItem" } })
		expect(supervisor.callTransfers).not.toHaveBeenCalled()
	})

	it("a host stop drops the listings it held", async () => {
		const { service, answers } = setup()

		service.hostChanged({ state: "running" }, 1)
		answers.transfersListTree = () => Promise.resolve({ ok: true, value: { entries } })
		await service.listTree({ listingId: LISTING, items: [dirItem()], maxEntries: 100 })
		service.hostChanged({ state: "off" }, 1)

		expect(service.active()).toBe(0)
	})
})

describe("transfers service: reveal, open, uploads, directory pref", () => {
	async function finished(setupResult: ReturnType<typeof setup>, revealable?: boolean) {
		const { service, host } = setupResult
		const [id = ""] = started(
			await service.startDownload({
				items: [fileItem()],
				destination: { kind: "prefs" },
				origin: "page",
				...(revealable === undefined ? {} : { revealable })
			})
		)

		host([{ k: "settled", id, outcome: "done", savedPath: at(FIXED, "a.txt") }])

		return id
	}

	it("reveal answers localMissing for an evicted or missing path and calls showItemInFolder otherwise", async () => {
		const harness = setup({ downloadDirectory: FIXED })
		const id = await finished(harness)

		expect(await harness.service.reveal(id)).toEqual({ ok: false, error: { code: "localMissing" } })
		harness.disk.set(at(FIXED, "a.txt"), "file")
		expect(await harness.service.reveal(id)).toEqual({ ok: true, value: null })
		expect(harness.shell.showItemInFolder).toHaveBeenCalledWith(at(FIXED, "a.txt"))
		expect(await harness.service.reveal(LISTING)).toEqual({ ok: false, error: { code: "localMissing" } })
	})

	it("open opens a finished download and reports the shell's refusal", async () => {
		const harness = setup({ downloadDirectory: FIXED })
		const id = await finished(harness)

		harness.disk.set(at(FIXED, "a.txt"), "file")
		expect(await harness.service.open(id)).toEqual({ ok: true, value: null })
		harness.shell.openPath.mockResolvedValue("no application")
		expect(await harness.service.open(id)).toEqual({ ok: false, error: { code: "unknown", message: "no application" } })
	})

	it("a download that is not revealable is never revealed", async () => {
		const harness = setup({ downloadDirectory: FIXED })
		const id = await finished(harness, false)

		harness.disk.set(at(FIXED, "a.txt"), "file")

		expect(await harness.service.reveal(id)).toEqual({ ok: false, error: { code: "localMissing" } })
	})

	it("keeps the last 200 finished downloads for reveal", async () => {
		const harness = setup({ downloadDirectory: FIXED })
		const first = await finished(harness)

		harness.disk.set(at(FIXED, "a.txt"), "file")

		for (let n = 0; n < 200; n++) {
			await finished(harness)
		}

		expect(await harness.service.reveal(first)).toEqual({ ok: false, error: { code: "localMissing" } })
	})

	it("upload stats paths: directories become uploadDirectory specs, missing paths are skipped", async () => {
		const { service, disk, sizes, specs, log } = setup()
		const file = path.resolve("up", "b.txt")
		const dir = path.resolve("up", "Photos")

		disk.set(file, "file")
		sizes.set(file, 42)
		disk.set(dir, "directory")

		const result = await service.startUpload({ paths: [file, path.resolve("up", "gone.txt"), dir], parent: PARENT, origin: "page" })

		expect(result).toEqual({ ok: true, value: { status: "started", ids: specs().map(spec => spec.id), skipped: [1] } })
		expect(specs()).toEqual([
			{ id: expect.stringMatching(UUID) as string, t: "uploadFile", path: file, parent: PARENT.ref },
			{ id: expect.stringMatching(UUID) as string, t: "uploadDirectory", path: dir, parent: PARENT.ref, name: "Photos" }
		])
		expect(log.warn).toHaveBeenCalledWith(expect.stringContaining(path.resolve("up", "gone.txt")))
	})

	it("an upload row names its parent and size", async () => {
		const { service, disk, sizes, page, sent } = setup()
		const file = path.resolve("up", "b.txt")

		disk.set(file, "file")
		sizes.set(file, 42)
		service.subscribe(page, true)
		await service.startUpload({ paths: [file], parent: PARENT, origin: "page" })

		expect(sent.at(-1)).toEqual([
			{
				t: "added",
				transfers: [
					expect.objectContaining({
						direction: "upload",
						kind: "file",
						name: "b.txt",
						parentUuid: PARENT_UUID,
						size: 42,
						revealable: false
					}) as unknown
				]
			}
		])
	})

	it("an upload with no usable path calls no host", async () => {
		const { service, supervisor } = setup()

		expect(await service.startUpload({ paths: [path.resolve("gone")], parent: PARENT, origin: "page" })).toEqual({
			ok: true,
			value: { status: "started", ids: [], skipped: [0] }
		})
		expect(supervisor.callTransfers).not.toHaveBeenCalled()
	})

	it("splits a start whose SDK values pass 16 MiB into several host calls", async () => {
		const { service, disk, startCalls } = setup()
		const parent = { uuid: PARENT_UUID, ref: { variant: "AnyNormalDir.Dir" as const, value: "x".repeat(8000) } }
		const paths = Array.from({ length: 2500 }, (_, n) => path.resolve("up", `${String(n)}.txt`))

		for (const file of paths) {
			disk.set(file, "file")
		}

		const ids = started(await service.startUpload({ paths, parent, origin: "page" }))

		expect(ids).toHaveLength(2500)
		expect(startCalls().length).toBeGreaterThan(1)
		expect(
			startCalls()
				.flatMap(call => call.specs)
				.map(spec => spec.id)
		).toEqual(ids)
	})

	it("a failed later batch cancels the acked rows of earlier batches and ends the rest", async () => {
		const { service, disk, answers, supervisor, startCalls, host, page, sent } = setup()
		const parent = { uuid: PARENT_UUID, ref: { variant: "AnyNormalDir.Dir" as const, value: "x".repeat(8000) } }
		const paths = Array.from({ length: 2500 }, (_, n) => path.resolve("up", `${String(n)}.txt`))
		let calls = 0

		for (const file of paths) {
			disk.set(file, "file")
		}

		answers.transfersStart = () =>
			Promise.resolve(++calls === 1 ? { ok: true, value: null } : { ok: false, error: { code: "unknown" } })
		service.subscribe(page, true)

		const result = await service.startUpload({ paths, parent, origin: "page" })

		expect(result).toEqual({ ok: false, error: { code: "unknown" } })

		const all = sent.flat().flatMap(event => (event.t === "added" ? event.transfers.map(row => row.id) : []))
		const acked = startCalls()[0]?.specs.map(spec => spec.id) ?? []

		expect(startCalls().length).toBeGreaterThan(1)
		expect(supervisor.callTransfersIfRunning).toHaveBeenCalledWith("transfersCancel", { ids: acked }, "1")
		expect(
			sent
				.flat()
				.filter(event => event.t === "settled")
				.map(event => (event.t === "settled" ? event.id : ""))
		).toEqual(all.slice(acked.length))
		expect(service.active()).toBe(acked.length)

		host(acked.map(id => ({ k: "settled", id, outcome: "cancelled" })))
		expect(service.active()).toBe(0)
	})

	it("logs an upload's start and its settle with the local path", async () => {
		const { service, log, disk, host } = setup()
		const local = path.resolve("up", "a.txt")

		disk.set(local, "file")

		const ids = started(await service.startUpload({ paths: [local], parent: PARENT, origin: "page" }))

		host([{ k: "settled", id: ids[0] ?? "", outcome: "done" }])

		expect(log.info).toHaveBeenCalledWith(`transfers: 1 upload started into directory ${PARENT_UUID}`)
		expect(log.info).toHaveBeenCalledWith(`transfers: ${ids[0] ?? ""} done ${local}`)
	})

	it("more picked paths than one host call takes go in calls of TRANSFER_ITEMS_MAX specs", async () => {
		const { service, dialogs, disk, startCalls } = setup()
		const paths = Array.from({ length: TRANSFER_ITEMS_MAX + 1 }, (_, n) => path.resolve("up", `${String(n)}.txt`))

		for (const file of paths) {
			disk.set(file, "file")
		}

		dialogs.open.mockResolvedValue(paths)
		await service.pickUpload("file", PARENT)

		expect(startCalls().map(call => call.specs.length)).toEqual([TRANSFER_ITEMS_MAX, 1])
	})

	it("pickUpload opens a native dialog and uploads its paths", async () => {
		const { service, dialogs, disk, specs } = setup()
		const picked = path.resolve("up", "Photos")

		disk.set(picked, "directory")
		dialogs.open.mockResolvedValue([picked])

		const result = await service.pickUpload("directory" satisfies DesktopTransferKind, PARENT)

		expect(dialogs.open).toHaveBeenCalledWith({ properties: ["openDirectory", "multiSelections"] })
		expect(result).toEqual({ ok: true, value: { status: "started", ids: [specs()[0]?.id] } })

		dialogs.open.mockResolvedValue(null)
		expect(await service.pickUpload("file", PARENT)).toEqual({ ok: true, value: { status: "canceled" } })
		expect(dialogs.open).toHaveBeenLastCalledWith({ properties: ["openFile", "multiSelections"] })
	})

	it("chooseDownloadDirectory stores and returns the chosen path", async () => {
		const { service, dialogs, prefs } = setup()

		dialogs.open.mockResolvedValue([FIXED])

		expect(await service.chooseDownloadDirectory()).toEqual({ status: "chosen", path: FIXED })
		expect(dialogs.open).toHaveBeenCalledWith({ properties: ["openDirectory", "createDirectory"], defaultPath: DOWNLOADS })
		expect(prefs.setDownloadDirectory).toHaveBeenCalledWith(FIXED)

		dialogs.open.mockResolvedValue(null)
		expect(await service.chooseDownloadDirectory()).toEqual({ status: "canceled" })
		expect(dialogs.open).toHaveBeenLastCalledWith({ properties: ["openDirectory", "createDirectory"], defaultPath: FIXED })
	})
})

describe("transfers service: retry", () => {
	const ERROR = { code: "unknown", kind: "Reqwest" } as const

	function fail(host: ReturnType<typeof setup>["host"], id: string, userId?: string) {
		host([{ k: "settled", id, outcome: "error", error: ERROR }], userId)
	}

	async function failedUpload(harness: ReturnType<typeof setup>, file = path.resolve("a", "x.txt")) {
		harness.disk.set(file, "file")

		const [id = ""] = started(await harness.service.startUpload({ paths: [file], parent: PARENT, origin: "page" }))

		fail(harness.host, id)

		return id
	}

	it("re-runs a failed upload from the path and parent it kept, as a new row", async () => {
		const harness = setup()
		const file = path.resolve("a", "x.txt")
		const id = await failedUpload(harness, file)

		const result = await harness.service.retry([id])
		const ids = started(result)

		expect(result).toEqual({ ok: true, value: { status: "started", ids, skipped: [] } })
		expect(ids).toHaveLength(1)
		expect(ids[0]).not.toBe(id)
		expect(harness.specs().at(-1)).toEqual({ id: ids[0], t: "uploadFile", path: file, parent: PARENT.ref })
	})

	it("re-runs a failed download into the destination it resolved, without asking again", async () => {
		const harness = setup()
		const [id = ""] = started(
			await harness.service.startDownload({ items: [fileItem(), fileItem("b.txt")], destination: { kind: "prefs" }, origin: "page" })
		)

		expect(harness.dialogs.open).toHaveBeenCalledOnce()
		fail(harness.host, id)

		const ids = started(await harness.service.retry([id]))

		expect(harness.dialogs.open).toHaveBeenCalledOnce()
		expect(harness.dialogs.save).not.toHaveBeenCalled()
		expect(harness.specs().at(-1)).toEqual({
			id: ids[0],
			t: "downloadFile",
			file: fileItem().ref,
			path: at(PICKED, "a.txt"),
			conflict: "keepBoth"
		})
	})

	// The page keeps its newest-started 200 finished rows, which may have settled first: their Retry must still run.
	it("keeps a failure that settled before 250 later ones", async () => {
		const harness = setup()
		const first = await failedUpload(harness, path.resolve("a", "first.txt"))

		for (let i = 0; i < 250; i++) {
			await failedUpload(harness, path.resolve("a", `later-${i}.txt`))
		}

		const result = await harness.service.retry([first])

		expect(result).toMatchObject({ ok: true, value: { status: "started", skipped: [] } })
		expect(started(result)).toHaveLength(1)
	})

	it("re-runs a save dialog's download to the exact path it chose, replacing there", async () => {
		const harness = setup()
		const [id = ""] = started(
			await harness.service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page" })
		)

		fail(harness.host, id)
		started(await harness.service.retry([id]))

		expect(harness.dialogs.save).toHaveBeenCalledOnce()
		expect(harness.specs().at(-1)).toMatchObject({ t: "downloadFile", path: at(PICKED, "chosen.txt"), conflict: "replace" })
	})

	it("keeps no record for a drag-out row, a finished row or another user's row", async () => {
		const drag = setup({ downloadDirectory: FIXED })
		const [dragId = ""] = started(
			await drag.service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "drag" })
		)

		fail(drag.host, dragId)
		expect(await drag.service.retry([dragId])).toEqual({ ok: true, value: { status: "started", ids: [], skipped: [0] } })

		const done = setup()
		const file = path.resolve("a", "x.txt")

		done.disk.set(file, "file")

		const [doneId = ""] = started(await done.service.startUpload({ paths: [file], parent: PARENT, origin: "page" }))

		done.host([{ k: "settled", id: doneId, outcome: "done" }])
		expect(await done.service.retry([doneId])).toEqual({ ok: true, value: { status: "started", ids: [], skipped: [0] } })

		const other = setup()
		const otherId = await failedUpload(other)

		other.supervisor.user.mockResolvedValue({ userId: "2" })
		expect(await other.service.retry([otherId])).toEqual({ ok: true, value: { status: "started", ids: [], skipped: [0] } })
		expect(drag.startCalls()).toHaveLength(1)
		expect(done.startCalls()).toHaveLength(1)
		expect(other.startCalls()).toHaveLength(1)
	})

	it("forgets the oldest record past TRANSFER_ITEMS_MAX and every record on sign-out", async () => {
		const harness = setup()
		const first = await failedUpload(harness)
		const second = await failedUpload(harness)

		for (let n = 0; n < TRANSFER_ITEMS_MAX - 1; n++) {
			await failedUpload(harness)
		}

		const result = await harness.service.retry([first, second])

		expect(result).toMatchObject({ ok: true, value: { status: "started", skipped: [0] } })
		expect(started(result)).toHaveLength(1)

		const kept = await failedUpload(harness)

		harness.service.signedOut()
		expect(await harness.service.retry([kept])).toEqual({ ok: true, value: { status: "started", ids: [], skipped: [0] } })
	})

	it("takes a record once: a second retry of the same id skips it", async () => {
		const harness = setup()
		const id = await failedUpload(harness)

		expect(started(await harness.service.retry([id]))).toHaveLength(1)
		expect(await harness.service.retry([id])).toEqual({ ok: true, value: { status: "started", ids: [], skipped: [0] } })
	})

	it("re-issues uploads one start per parent and downloads one per destination; a path now gone is skipped by its index", async () => {
		const harness = setup({ downloadDirectory: FIXED })
		const gone = path.resolve("a", "gone.txt")
		const kept = await failedUpload(harness, path.resolve("a", "y.txt"))
		const lost = await failedUpload(harness, gone)
		const downloads = started(
			await harness.service.startDownload({ items: [fileItem(), fileItem("b.txt")], destination: { kind: "prefs" }, origin: "page" })
		)

		for (const id of downloads) {
			fail(harness.host, id)
		}

		harness.disk.delete(gone)

		const before = harness.startCalls().length
		const result = await harness.service.retry([lost, ...downloads, kept])

		expect(result).toMatchObject({ ok: true, value: { status: "started", skipped: [0] } })
		expect(started(result)).toHaveLength(3)
		expect(
			harness
				.startCalls()
				.slice(before)
				.map(call => call.specs.map(spec => spec.t))
		).toEqual([["uploadFile"], ["downloadFile", "downloadFile"]])
	})

	it("a re-issue the host refuses replaces the retried rows with failed ones that can be retried again", async () => {
		const harness = setup()
		const id = await failedUpload(harness)

		harness.answers.transfersStart = () => Promise.resolve({ ok: false, error: { code: "hostUnavailable" } })

		const [next = ""] = started(await harness.service.retry([id]))

		expect(next).not.toBe(id)

		delete harness.answers.transfersStart

		expect(started(await harness.service.retry([next]))).toHaveLength(1)
	})

	it("an interrupted row can be retried", async () => {
		const harness = setup()
		const file = path.resolve("a", "x.txt")

		harness.disk.set(file, "file")
		harness.service.hostChanged({ state: "running" }, 1)

		const [id = ""] = started(await harness.service.startUpload({ paths: [file], parent: PARENT, origin: "page" }))

		harness.service.hostChanged({ state: "off" }, 1)
		expect(started(await harness.service.retry([id]))).toHaveLength(1)
	})
})

describe("transfers service: external rows", () => {
	const ITEM_FILE = "4f8e2c1a-3b5d-4e6f-8a9b-0c1d2e3f4a5b"
	const ITEM_DIR = "6c5d4e3f-2a1b-4c0d-9e8f-7a6b5c4d3e2f"
	const ROWS = [
		{ kind: "file" as const, name: "a.txt", parentUuid: null, size: 10, itemUuid: ITEM_FILE },
		{ kind: "directory" as const, name: "Projects", parentUuid: PARENT_UUID, size: 0, itemUuid: ITEM_DIR }
	]

	it("external rows show as non-revealable downloads, progress and settle from host events, and count as active", async () => {
		const { service, supervisor, page, sent, host } = setup()
		const cancel = vi.fn()

		service.subscribe(page, true)

		const external = service.startExternal({ userId: "1", origin: "offline", rows: ROWS, cancel })
		const [file = "", dir = ""] = external.ids

		expect(external.ids).toHaveLength(2)
		expect(sent[1]).toEqual([
			{
				t: "added",
				transfers: [
					{
						id: file,
						direction: "download",
						kind: "file",
						origin: "offline",
						group: expect.stringMatching(UUID) as string,
						name: "a.txt",
						parentUuid: null,
						size: 10,
						bytes: 0,
						files: null,
						paused: false,
						startedAt: 1000,
						revealable: false,
						itemUuid: ITEM_FILE
					},
					expect.objectContaining({
						id: dir,
						kind: "directory",
						origin: "offline",
						parentUuid: PARENT_UUID,
						revealable: false,
						itemUuid: ITEM_DIR
					})
				]
			}
		])

		const [first, second] = (sent[1]?.[0] as { transfers: { group: string }[] }).transfers

		expect(first?.group).toBe(second?.group)
		expect(service.active("1")).toBe(2)
		external.acked()

		host([
			{ k: "progress", id: file, size: 10, bytes: 5, files: null },
			{ k: "settled", id: file, outcome: "done" }
		])
		expect(sent.at(-1)).toEqual([
			{ t: "progress", updates: [{ id: file, size: 10, bytes: 5, files: null }] },
			{ t: "settled", id: file, outcome: "done" }
		])
		expect(service.active("1")).toBe(1)

		host([{ k: "settled", id: dir, outcome: "error", error: { code: "storageFull" } }])
		expect(service.active()).toBe(0)
		expect(supervisor.ensure).toHaveBeenCalledWith("transfers settled")
		// A failed offline row keeps no record for the transfers retry (its Retry is the offline store's).
		expect(started(await service.retry([dir]))).toEqual([])
		expect(supervisor.callTransfers).not.toHaveBeenCalled()
		expect(cancel).not.toHaveBeenCalled()
	})

	it("cancelling an external row calls its cancel; setPaused leaves it out of the paused push", async () => {
		const { service, supervisor, page, sent } = setup({ downloadDirectory: FIXED })
		const cancel = vi.fn()
		const [own = ""] = started(await service.startDownload({ items: [fileItem()], destination: { kind: "prefs" }, origin: "page" }))
		const external = service.startExternal({ userId: "1", origin: "offline", rows: ROWS, cancel })
		const [early = "", late = ""] = external.ids

		service.subscribe(page, true)
		// Before the ack the host does not know the row: the cancel waits for it.
		service.cancel([early])
		expect(cancel).not.toHaveBeenCalled()
		external.acked()
		expect(cancel.mock.calls).toEqual([[[early]]])

		service.setPaused([own, late], true)
		expect(sent.at(-1)).toEqual([{ t: "paused", ids: [own], paused: true }])
		expect(service.list().find(row => row.id === late)?.paused).toBe(false)
		service.setPaused([late], true)
		expect(sent.at(-1)).toEqual([{ t: "paused", ids: [own], paused: true }])

		service.cancel([late, own])
		service.cancel([late])
		expect(cancel.mock.calls).toEqual([[[early]], [[late]]])
		expect(supervisor.callTransfersIfRunning.mock.calls).toEqual([
			["transfersPause", { ids: [own], paused: true }, "1"],
			["transfersCancel", { ids: [own] }, "1"]
		])
	})

	it("a failed external start ends its rows with the error", () => {
		const { service, page, sent, supervisor } = setup()
		const external = service.startExternal({ userId: "1", origin: "offline", rows: ROWS, cancel: vi.fn() })
		const [file = "", dir = ""] = external.ids

		service.subscribe(page, true)
		external.failed({ code: "hostUnavailable" })

		expect(sent.at(-1)).toEqual([
			{ t: "settled", id: file, outcome: "error", error: { code: "hostUnavailable" } },
			{ t: "settled", id: dir, outcome: "error", error: { code: "hostUnavailable" } }
		])
		expect(service.active()).toBe(0)
		expect(supervisor.ensure).toHaveBeenCalledWith("transfers settled")
	})

	it("a host exit interrupts acked external rows", () => {
		const { service, page, sent } = setup()

		service.hostChanged({ state: "running" }, 1)

		const acked = service.startExternal({ userId: "1", origin: "offline", rows: ROWS.slice(0, 1), cancel: vi.fn() })
		const pending = service.startExternal({ userId: "1", origin: "offline", rows: ROWS.slice(1), cancel: vi.fn() })

		acked.acked()
		service.subscribe(page, true)
		service.hostChanged({ state: "off" }, 1)

		expect(sent.at(-1)).toEqual([{ t: "settled", id: acked.ids[0], outcome: "error", error: { code: "interrupted" } }])
		// Not acked yet: its own call's answer ends it.
		expect(service.list().map(row => row.id)).toEqual(pending.ids)
	})
})

describe("transfers service: open in app", () => {
	const UPLOADED_UUID = "8e7f6a5b-4c3d-4e2f-9a1b-9c8d7e6f5a4b"
	const STABLE_UUID = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d"
	const OPEN_TARGET = path.resolve("open-copies", "s-abc123", "a.txt")

	function watchOf() {
		return { onSettled: vi.fn() }
	}

	it("the upload watch hears the settle; the row shows the cloud name", async () => {
		const { service, disk, sizes, specs, page, sent, host } = setup()
		const file = path.resolve("open-copies", "s-abc123", "a.txt")
		const uploadWatch = watchOf()

		disk.set(file, "file")
		sizes.set(file, 42)
		service.subscribe(page, true)

		const [id = ""] = started(
			await service.startUpload({ paths: [file], parent: PARENT, origin: "open", name: "a (edited copy).txt", uploadWatch })
		)

		expect(specs()).toEqual([{ id, t: "uploadFile", path: file, parent: PARENT.ref, name: "a (edited copy).txt" }])
		expect(sent.at(-1)).toEqual([
			{
				t: "added",
				transfers: [
					expect.objectContaining({ origin: "open", name: "a (edited copy).txt", size: 42, revealable: false }) as unknown
				]
			}
		])

		host([{ k: "settled", id, outcome: "done", uploadedUuid: UPLOADED_UUID, uploadedStableUuid: STABLE_UUID }])

		expect(uploadWatch.onSettled.mock.calls).toEqual([
			[{ id, outcome: "done", uploadedUuid: UPLOADED_UUID, uploadedStableUuid: STABLE_UUID }]
		])
	})

	it("a failed open upload tells its watch, keeps no retry record and reports no uploaded ids", async () => {
		const { service, disk, host } = setup()
		const file = path.resolve("open-copies", "s-abc123", "a.txt")
		const uploadWatch = watchOf()

		disk.set(file, "file")

		const [id = ""] = started(await service.startUpload({ paths: [file], parent: PARENT, origin: "open", name: "a.txt", uploadWatch }))

		host([{ k: "settled", id, outcome: "error", error: { code: "storageFull", kind: "MaxStorageReached" } }])

		expect(uploadWatch.onSettled.mock.calls).toEqual([
			[
				{
					id,
					outcome: "error",
					error: { code: "storageFull", kind: "MaxStorageReached" },
					uploadedUuid: null,
					uploadedStableUuid: null
				}
			]
		])
		expect(await service.retry([id])).toEqual({ ok: true, value: { status: "started", ids: [], skipped: [0] } })
	})

	it("a name with more than one path is invalid", async () => {
		const { service, disk, supervisor } = setup()
		const a = path.resolve("up", "a.txt")
		const b = path.resolve("up", "b.txt")

		disk.set(a, "file")
		disk.set(b, "file")

		expect(await service.startUpload({ paths: [a, b], parent: PARENT, origin: "open", name: "a.txt" })).toEqual({
			ok: false,
			error: { code: "invalidItem" }
		})
		expect(await service.startUpload({ paths: [], parent: PARENT, origin: "open", name: "a.txt" })).toEqual({
			ok: false,
			error: { code: "invalidItem" }
		})
		expect(await service.startUpload({ paths: [a], parent: PARENT, origin: "open", name: "" })).toEqual({
			ok: false,
			error: { code: "invalidItem" }
		})
		expect(await service.startUpload({ paths: [a], parent: PARENT, origin: "open", name: "x".repeat(1025) })).toEqual({
			ok: false,
			error: { code: "invalidItem" }
		})
		expect(supervisor.callTransfers).not.toHaveBeenCalled()
	})

	it("a name for a directory path skips it", async () => {
		const { service, disk, supervisor } = setup()
		const dir = path.resolve("up", "Photos")

		disk.set(dir, "directory")

		expect(await service.startUpload({ paths: [dir], parent: PARENT, origin: "open", name: "Other" })).toEqual({
			ok: true,
			value: { status: "started", ids: [], skipped: [0] }
		})
		expect(supervisor.callTransfers).not.toHaveBeenCalled()
	})

	it("startStoredDownload copies the store's file into the target as a non-revealable open row", async () => {
		const { service, specs, page, sent, journal, host } = setup()
		const watch = watchOf()

		service.subscribe(page, true)

		const [id = ""] = started(
			await service.startStoredDownload({ uuid: FILE_UUID, name: "a.txt", size: 10, target: OPEN_TARGET, watch })
		)

		expect(specs()).toEqual([{ id, t: "downloadStored", uuid: FILE_UUID, path: OPEN_TARGET }])
		expect(journal.add).toHaveBeenCalledWith([{ id, dir: path.dirname(OPEN_TARGET), names: [`${id}.filendl`], tree: false }])
		expect(sent.at(-1)).toEqual([
			{
				t: "added",
				transfers: [
					expect.objectContaining({
						direction: "download",
						kind: "file",
						origin: "open",
						name: "a.txt",
						size: 10,
						revealable: false
					}) as unknown
				]
			}
		])

		host([{ k: "settled", id, outcome: "error", error: { code: "localMissing" } }])

		expect(watch.onSettled).toHaveBeenCalledWith({ id, outcome: "error", error: { code: "localMissing" }, path: OPEN_TARGET })
		expect(await service.retry([id])).toEqual({ ok: true, value: { status: "started", ids: [], skipped: [0] } })
		expect(await service.reveal(id)).toEqual({ ok: false, error: { code: "localMissing" } })
	})

	it("startStoredDownload refuses a non-store uuid, a relative target, a Windows name with a colon, and no user", async () => {
		const { service, supervisor } = setup()
		const request = { uuid: FILE_UUID, name: "a.txt", size: 10, target: OPEN_TARGET, watch: watchOf() }
		const invalid = { ok: false, error: { code: "invalidItem" } }

		expect(await service.startStoredDownload({ ...request, uuid: "../secret" })).toEqual(invalid)
		expect(await service.startStoredDownload({ ...request, target: "open/a.txt" })).toEqual(invalid)

		const windows = setup({ platform: "win32" })

		expect(await windows.service.startStoredDownload({ ...request, target: "C:\\Users\\u\\open\\a:b.txt" })).toEqual(invalid)
		expect(windows.supervisor.callTransfers).not.toHaveBeenCalled()

		const signedOut = setup({ userId: null })

		expect(await signedOut.service.startStoredDownload(request)).toEqual({ ok: false, error: { code: "unauthenticated" } })
		expect(supervisor.callTransfers).not.toHaveBeenCalled()
	})

	it("onSettledDone fires for done rows only", async () => {
		const { service, disk, host } = setup({ downloadDirectory: FIXED })
		const listener = vi.fn()
		const stop = service.onSettledDone(listener)
		const file = path.resolve("up", "b.txt")

		disk.set(file, "file")

		const [up = ""] = started(await service.startUpload({ paths: [file], parent: PARENT, origin: "page" }))
		const [down = "", other = "", cancelled = ""] = started(
			await service.startDownload({
				items: [fileItem(), fileItem("b.txt"), fileItem("c.txt")],
				destination: { kind: "prefs" },
				origin: "page"
			})
		)

		host([
			{ k: "settled", id: up, outcome: "done" },
			{ k: "settled", id: down, outcome: "completedWithErrors" },
			{ k: "settled", id: other, outcome: "error", error: { code: "unknown" } },
			{ k: "settled", id: cancelled, outcome: "cancelled" }
		])

		expect(listener).toHaveBeenCalledOnce()

		stop()

		const [again = ""] = started(await service.startUpload({ paths: [file], parent: PARENT, origin: "page" }))

		host([{ k: "settled", id: again, outcome: "done" }])

		expect(listener).toHaveBeenCalledOnce()
	})
})
