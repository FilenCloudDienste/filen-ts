import path from "node:path"
import type { DesktopOfflineEvent, DesktopOfflineMarkItem, DesktopOfflineStatus, DesktopOfflineUuids } from "@filen/shared/desktop"
import { describe, expect, it, vi } from "vitest"
import type { AtomicFile } from "../main/atomicFile.ts"
import { createOfflineService } from "../main/offline/service.ts"
import type { ExternalRowSpec, ExternalRows } from "../main/transfers/service.ts"
import { CHANNELS, TRANSFER_ITEMS_MAX } from "../shared/channels.ts"
import type { NativeOfflineMessage, NativeOpArgs, NativeOpResult, OfflineOp } from "../shared/nativeProtocol.ts"
import { offlineFilePath } from "../shared/offlineLayout.ts"

const FILE = "4f8e2c1a-3b5d-4e6f-8a9b-0c1d2e3f4a5b"
const DIR = "6c5d4e3f-2a1b-4c0d-9e8f-7a6b5c4d3e2f"
const OTHER = "7d6e5f4a-3b2c-4d1e-8f9a-8b7c6d5e4f3a"
const OFFLINE_DIR = path.resolve("offline", "1")

const ITEMS: DesktopOfflineMarkItem[] = [
	{ uuid: FILE, kind: "file", ref: { variant: "AnyFile.File", value: `{"uuid":"${FILE}"}` }, name: "a.txt", size: 10, parent: null },
	{
		uuid: DIR,
		kind: "directory",
		ref: { variant: "AnyDirWithContext.Normal.Dir", value: `{"uuid":"${DIR}"}` },
		name: "Projects",
		size: 0,
		parent: null
	}
]

const IDLE: DesktopOfflineStatus = { items: 0, errors: 0, totalBytes: 0, syncing: false }

function uuids(partial: Partial<DesktopOfflineUuids> = {}): DesktopOfflineUuids {
	return { files: [], directories: [], roots: [], ...partial }
}

function message(fields: Partial<NativeOfflineMessage> = {}): NativeOfflineMessage {
	return { t: "offline", snapshot: false, final: true, rows: false, status: IDLE, added: uuids(), removed: uuids(), ...fields }
}

type Answer = (args: unknown) => Promise<unknown>

function setup(options: { status?: string | null; userId?: string | null; writeGate?: Promise<void> } = {}) {
	const answers: Partial<Record<OfflineOp, Answer>> = {}
	const ok = (value: unknown = null) => Promise.resolve({ ok: true, value })
	const calls: string[] = []
	const supervisor = {
		callOffline: vi.fn(<K extends OfflineOp>(op: K, args: NativeOpArgs<K>, _userId?: string, _timeoutMs?: number) => {
			calls.push(`call ${op}`)

			return (answers[op]?.(args) ?? ok()) as never
		}),
		callOfflineIfRunning: vi.fn(<K extends OfflineOp>(_op: K, _args: NativeOpArgs<K>, _userId?: string) => ok() as never),
		user: vi.fn(() => Promise.resolve(options.userId === null ? null : { userId: options.userId ?? "1" })),
		ensure: vi.fn((reason: string) => {
			calls.push(`ensure ${reason}`)
		})
	}
	const external: {
		request: { userId: string; origin: "offline"; rows: readonly ExternalRowSpec[]; cancel(ids: readonly string[]): void }
		rows: ExternalRows
	}[] = []
	let nextId = 0
	const transfers = {
		startExternal: vi.fn((request: (typeof external)[number]["request"]) => {
			const rows: ExternalRows = {
				ids: request.rows.map(() => `row-${String(nextId++)}`),
				acked: vi.fn(),
				failed: vi.fn()
			}

			calls.push("startExternal")
			external.push({ request, rows })

			return rows
		})
	}
	const files = new Map<string, string>()

	if (options.status !== undefined && options.status !== null) {
		files.set(path.join(OFFLINE_DIR, "status.json"), options.status)
	}

	const statusReads = vi.fn()
	const statusFile = (dir: string): AtomicFile => {
		const file = path.join(dir, "status.json")

		return {
			read: () => {
				statusReads(file)

				const data = files.get(file)

				return Promise.resolve(data === undefined ? null : Buffer.from(data))
			},
			write: async data => {
				await options.writeGate
				calls.push(`write ${data.toString("utf8")}`)
				files.set(file, data.toString("utf8"))
			},
			remove: () => {
				files.delete(file)

				return Promise.resolve()
			}
		}
	}
	const dirFor = vi.fn((userId: string) => {
		calls.push("dirFor")

		return Promise.resolve(path.resolve("offline", userId))
	})
	const log = { info: vi.fn(), warn: vi.fn() }
	const service = createOfflineService({ supervisor, transfers, dirFor, statusFile, log })
	const events: DesktopOfflineEvent[] = []
	const page = {
		id: 3,
		send: vi.fn((channel: string, payload: unknown) => {
			if (channel === CHANNELS.offlineEvents) {
				events.push(payload as DesktopOfflineEvent)
			}
		})
	}
	const stored = () => {
		const data = files.get(path.join(OFFLINE_DIR, "status.json"))

		return data === undefined ? undefined : (JSON.parse(data) as unknown)
	}
	const host = (fields: Partial<NativeOfflineMessage> = {}, userId = "1") => {
		service.nativeEvent(message(fields), userId)
	}

	return { service, supervisor, answers, transfers, external, dirFor, statusReads, log, page, events, stored, calls, host }
}

async function flush(): Promise<void> {
	for (let i = 0; i < 20; i++) {
		await Promise.resolve()
	}
}

describe("offline service: mark", () => {
	it("mark shows one offline row per item, carrying its item's uuid, and sends both for the host to check", async () => {
		const { service, supervisor, external } = setup({ status: '{"version":1,"hasItems":true}' })
		const result = await service.mark(ITEMS)

		expect(result).toEqual({ ok: true, value: { status: "started", ids: ["row-0", "row-1"] } })
		expect(external).toHaveLength(1)
		expect(external[0]?.request).toMatchObject({
			userId: "1",
			origin: "offline",
			rows: [
				{ kind: "file", name: "a.txt", parentUuid: null, size: 10, itemUuid: FILE },
				{ kind: "directory", name: "Projects", parentUuid: null, size: 0, itemUuid: DIR }
			]
		})
		expect(supervisor.callOffline).toHaveBeenCalledWith(
			"offlineMark",
			{
				items: ITEMS.map((item, index) => ({ ...item, id: `row-${String(index)}` }))
			},
			"1"
		)
		expect(external[0]?.rows.acked).toHaveBeenCalledOnce()
		expect(external[0]?.rows.failed).not.toHaveBeenCalled()

		// Cancelling a row unmarks its item on the host.
		external[0]?.request.cancel(["row-1"])
		expect(supervisor.callOffline).toHaveBeenLastCalledWith("offlineCancel", { ids: ["row-1"] }, "1")
	})

	it("the first mark with no host ever started creates the directory and stores hasItems", async () => {
		const { service, stored, calls, dirFor } = setup()

		await service.mark(ITEMS)

		expect(dirFor).toHaveBeenCalledWith("1")
		expect(stored()).toEqual({ version: 1, hasItems: true })
		expect(calls.indexOf('write {"version":1,"hasItems":true}')).toBeGreaterThan(calls.indexOf("dirFor"))
		expect(calls.indexOf('write {"version":1,"hasItems":true}')).toBeLessThan(calls.indexOf("call offlineMark"))
		expect(await service.hasItems("1")).toBe(true)
	})

	it("a failed first mark does not keep the host up", async () => {
		const { service, answers, supervisor, stored, calls } = setup()

		answers.offlineMark = () => Promise.resolve({ ok: false, error: { code: "hostUnavailable" } })

		expect(await service.mark(ITEMS)).toEqual({ ok: false, error: { code: "hostUnavailable" } })
		expect(stored()).toEqual({ version: 1, hasItems: false })
		expect(await service.hasItems("1")).toBe(false)
		expect(supervisor.ensure).toHaveBeenCalledWith("offline")
		expect(calls.slice(-2)).toEqual(['write {"version":1,"hasItems":false}', "ensure offline"])
	})

	it("a failed mark keeps hasItems true when items existed before it", async () => {
		const { service, answers, stored, host } = setup()

		host({ snapshot: true, status: { ...IDLE, items: 1 }, added: uuids({ roots: [DIR], directories: [DIR] }) })
		await flush()
		answers.offlineMark = () => Promise.resolve({ ok: false, error: { code: "unknown" } })
		await service.mark(ITEMS)

		expect(stored()).toEqual({ version: 1, hasItems: true })
	})

	it("a failed mark call ends its rows with the error", async () => {
		const { service, answers, external, supervisor } = setup({ status: '{"version":1,"hasItems":true}' })

		answers.offlineMark = () => Promise.resolve({ ok: false, error: { code: "storageFull" } })

		expect(await service.mark(ITEMS)).toEqual({ ok: false, error: { code: "storageFull" } })
		expect(external[0]?.rows.failed).toHaveBeenCalledWith({ code: "storageFull" })
		expect(external[0]?.rows.acked).not.toHaveBeenCalled()
		expect(supervisor.callOfflineIfRunning).not.toHaveBeenCalled()
	})

	it("a timed-out mark cancels its rows on a running host", async () => {
		const { service, answers, supervisor } = setup({ status: '{"version":1,"hasItems":true}' })

		answers.offlineMark = () => Promise.resolve({ ok: false, error: { code: "timeout" } })
		await service.mark(ITEMS)

		expect(supervisor.callOfflineIfRunning).toHaveBeenCalledWith("offlineCancel", { ids: ["row-0", "row-1"] }, "1")
	})

	it("a mark of more items than one host call takes goes in several, its rows acked with each", async () => {
		const { service, supervisor, external } = setup()
		const items = Array.from({ length: TRANSFER_ITEMS_MAX + 1 }, () => ITEMS[0] as DesktopOfflineMarkItem)
		const result = await service.mark(items)
		const rows = external[0]?.rows
		const ids = rows?.ids ?? []

		expect(result).toEqual({ ok: true, value: { status: "started", ids } })
		expect(external).toHaveLength(1)
		expect(
			supervisor.callOffline.mock.calls.map(([op, args]) => [op, (args as { items: { id: string }[] }).items.map(item => item.id)])
		).toEqual([
			["offlineMark", ids.slice(0, TRANSFER_ITEMS_MAX)],
			["offlineMark", ids.slice(TRANSFER_ITEMS_MAX)]
		])
		expect(vi.mocked(rows?.acked)?.mock.calls).toEqual([[ids.slice(0, TRANSFER_ITEMS_MAX)], [ids.slice(TRANSFER_ITEMS_MAX)]])
	})

	it("a mark whose SDK values pass 16 MiB goes in several host calls", async () => {
		const { service, supervisor } = setup()
		const item = { ...(ITEMS[0] as DesktopOfflineMarkItem), ref: { variant: "AnyFile.File" as const, value: "x".repeat(8000) } }

		await service.mark(Array.from({ length: 2500 }, () => item))

		expect(supervisor.callOffline.mock.calls.length).toBeGreaterThan(1)
	})

	it.each(["unknown", "timeout"] as const)(
		"a later part failing with %s fails the whole mark and cancels what the host took",
		async code => {
			const { service, answers, external, supervisor, stored } = setup()
			let calls = 0

			answers.offlineMark = () => Promise.resolve(++calls === 1 ? { ok: true, value: null } : { ok: false, error: { code } })

			const items = Array.from({ length: 2 * TRANSFER_ITEMS_MAX + 1 }, () => ITEMS[0] as DesktopOfflineMarkItem)

			expect(await service.mark(items)).toEqual({ ok: false, error: { code } })

			const rows = external[0]?.rows
			const ids = rows?.ids ?? []
			const parts = [ids.slice(0, TRANSFER_ITEMS_MAX), ids.slice(TRANSFER_ITEMS_MAX, 2 * TRANSFER_ITEMS_MAX)]

			expect(calls).toBe(2)
			expect(rows?.failed).toHaveBeenCalledExactlyOnceWith({ code })
			expect(supervisor.callOfflineIfRunning.mock.calls).toEqual(
				parts.slice(0, code === "timeout" ? 2 : 1).map(part => ["offlineCancel", { ids: part }, "1"])
			)
			// The host holds the first part until it handled the cancel; its next round says what is left.
			expect(stored()).toEqual({ version: 1, hasItems: true })
		}
	)

	it("mark without a signed-in user starts nothing", async () => {
		const { service, transfers, supervisor } = setup({ userId: null })

		expect(await service.mark(ITEMS)).toEqual({ ok: false, error: { code: "unauthenticated" } })
		expect(transfers.startExternal).not.toHaveBeenCalled()
		expect(supervisor.callOffline).not.toHaveBeenCalled()
	})
})

describe("offline service: reads", () => {
	it("without items, reads answer locally without starting the host", async () => {
		const { service, supervisor } = setup()

		expect(await service.items()).toEqual({ ok: true, value: [] })
		expect(await service.listDirectory(DIR)).toEqual({ ok: true, value: null })
		expect(await service.search("a", 10, null)).toEqual({ ok: true, value: [] })
		expect(await service.syncNow()).toEqual({ ok: true, value: null })
		expect(await service.retry([DIR])).toEqual({ ok: true, value: null })
		expect(await service.removeAll()).toEqual({ ok: true, value: null })
		expect(await service.unmark([DIR])).toEqual({ ok: true, value: null })
		expect(supervisor.callOffline).not.toHaveBeenCalled()
	})

	it("with items, reads go to the host and unwrap its answers", async () => {
		const { service, supervisor, answers } = setup({ status: '{"version":1,"hasItems":true}' })

		answers.offlineItems = () => Promise.resolve({ ok: true, value: { items: [] } satisfies NativeOpResult<"offlineItems"> })
		answers.offlineList = () => Promise.resolve({ ok: true, value: { missing: true } })
		answers.offlineSearch = () => Promise.resolve({ ok: false, error: { code: "unknown" } })

		expect(await service.items()).toEqual({ ok: true, value: [] })
		expect(await service.listDirectory(DIR)).toEqual({ ok: true, value: null })
		expect(await service.search("a", 10, null)).toEqual({ ok: false, error: { code: "unknown" } })
		expect(await service.unmark([DIR])).toEqual({ ok: true, value: null })
		expect(await service.retry([])).toEqual({ ok: true, value: null })
		expect(supervisor.callOffline.mock.calls.map(call => [call[0], call[1]])).toEqual([
			["offlineItems", {}],
			["offlineList", { uuid: DIR }],
			["offlineSearch", { query: "a", limit: 10, within: null }],
			["offlineUnmark", { uuids: [DIR] }]
		])
	})

	it("demand reads the status file once per user; an unreadable one keeps the host", async () => {
		const { service, statusReads, log } = setup({ status: "{not json" })

		expect(await service.hasItems("1")).toBe(true)
		expect(await service.hasItems("1")).toBe(true)
		expect(statusReads).toHaveBeenCalledOnce()
		expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("offline: status unreadable"))
		expect(await service.hasItems("2")).toBe(false)
		expect(statusReads).toHaveBeenCalledTimes(2)
	})
})

describe("offline service: holdsDirectory", () => {
	it("holdsDirectory answers from the mirror", async () => {
		const { service, host } = setup({ status: '{"version":1,"hasItems":true}' })
		const status = { ...IDLE, items: 1 }

		await service.hasItems("1")
		expect(service.holdsDirectory(DIR)).toBe(false)

		host({ snapshot: true, final: true, status, added: uuids({ roots: [DIR], directories: [DIR], files: [FILE] }) })
		expect(service.holdsDirectory(DIR)).toBe(true)
		// A file or an unknown uuid is no directory of the store.
		expect(service.holdsDirectory(FILE)).toBe(false)
		expect(service.holdsDirectory(OTHER)).toBe(false)

		host({ status, removed: uuids({ roots: [DIR], directories: [DIR] }) })
		expect(service.holdsDirectory(DIR)).toBe(false)

		host({ status, added: uuids({ directories: [DIR] }) })
		expect(service.holdsDirectory(DIR)).toBe(true)
		await service.signedOut()
		expect(service.holdsDirectory(DIR)).toBe(false)
	})
})

describe("offline service: rounds", () => {
	it("a snapshot round replaces the mirror and reaches subscribed pages once, on final; changes follow", async () => {
		const { service, page, events, host } = setup({ status: '{"version":1,"hasItems":true}' })
		const status = { ...IDLE, items: 2, totalBytes: 10 }

		await service.hasItems("1")
		service.subscribe(page, true)
		await flush()
		expect(events).toEqual([{ t: "snapshot", status: IDLE, local: uuids() }])

		host({ snapshot: true, final: false, status, added: uuids({ files: [FILE] }) })
		expect(events).toHaveLength(1)
		expect(service.localPath(FILE)).toBeNull()

		host({ snapshot: true, final: true, status, added: uuids({ roots: [DIR, FILE], directories: [DIR] }) })
		expect(events).toEqual([
			{ t: "snapshot", status: IDLE, local: uuids() },
			{ t: "snapshot", status, local: uuids({ files: [FILE], directories: [DIR], roots: [DIR, FILE] }) }
		])
		expect(service.localPath(FILE)).toBe(offlineFilePath(OFFLINE_DIR, FILE))

		const next = { ...status, items: 1 }

		// `rows` holds when any message of the round set it.
		host({ status: next, removed: uuids({ files: [FILE], roots: [FILE] }), final: false, rows: true })
		host({ status: next, added: uuids({ files: [OTHER] }) })
		expect(events.at(-1)).toEqual({
			t: "changed",
			status: next,
			added: uuids({ files: [OTHER] }),
			removed: uuids({ files: [FILE], roots: [FILE] }),
			rows: true
		})
		expect(events).toHaveLength(3)
		expect(service.localPath(FILE)).toBeNull()
		expect(service.localPath(OTHER)).toBe(offlineFilePath(OFFLINE_DIR, OTHER))

		// A page subscribing later gets the mirror at once.
		const late: unknown[] = []

		service.subscribe({ id: 4, send: (_channel, payload) => late.push(payload) }, true)
		await flush()
		expect(late).toEqual([{ t: "snapshot", status: next, local: uuids({ files: [OTHER], directories: [DIR], roots: [DIR] }) }])

		service.pageGone(page.id)
		host({ status: next })
		expect(events).toHaveLength(3)
		expect(late).toHaveLength(2)
	})

	it("a round is applied with its final message's status", async () => {
		const { service, page, events, host } = setup()

		await service.hasItems("1")
		service.subscribe(page, true)
		await flush()
		host({ status: { ...IDLE, items: 5 }, final: false, rows: true, added: uuids({ roots: [DIR] }) })
		host({ status: { ...IDLE, items: 1 }, rows: true })

		expect(events.at(-1)).toEqual({
			t: "changed",
			status: { ...IDLE, items: 1 },
			added: uuids({ roots: [DIR] }),
			removed: uuids(),
			rows: true
		})
	})

	it("a status-only round reaches pages as a change without rows; a round of rows changed in place with them", async () => {
		const { service, page, events, host } = setup()

		await service.hasItems("1")
		service.subscribe(page, true)
		await flush()
		host({ status: { ...IDLE, syncing: true } })
		expect(events.at(-1)).toEqual({ t: "changed", status: { ...IDLE, syncing: true }, added: uuids(), removed: uuids(), rows: false })

		host({ rows: true })
		expect(events.at(-1)).toEqual({ t: "changed", status: IDLE, added: uuids(), removed: uuids(), rows: true })
	})

	it("a round never spans host instances", async () => {
		const { service, page, events, host } = setup()

		await service.hasItems("1")
		service.subscribe(page, true)
		await flush()
		host({ snapshot: true, final: false, added: uuids({ files: [FILE] }) })
		service.hostReset()
		// The new host's first message starts a round of its own.
		host({ snapshot: true, final: true, added: uuids({ files: [OTHER] }) })

		expect(events.at(-1)).toEqual({ t: "snapshot", status: IDLE, local: uuids({ files: [OTHER] }) })
		expect(service.localPath(FILE)).toBeNull()
	})

	it("a snapshot round drops a pending delta, and a delta drops a pending snapshot", async () => {
		const { service, page, events, host, log } = setup()

		await service.hasItems("1")
		service.subscribe(page, true)
		await flush()
		host({ final: false, added: uuids({ files: [FILE] }) })
		host({ snapshot: true, added: uuids({ files: [OTHER] }) })
		expect(events.at(-1)).toEqual({ t: "snapshot", status: IDLE, local: uuids({ files: [OTHER] }) })

		host({ snapshot: true, final: false, added: uuids({ files: [FILE] }) })
		host({ added: uuids({ roots: [DIR] }), rows: true })
		expect(events.at(-1)).toEqual({ t: "changed", status: IDLE, added: uuids({ roots: [DIR] }), removed: uuids(), rows: true })
		expect(service.localPath(FILE)).toBeNull()
		expect(log.warn).toHaveBeenCalledTimes(2)
	})

	it("a round that arrives before the user's directory is known is applied once it is", async () => {
		const { service, page, events, host } = setup()

		service.subscribe(page, true)
		await flush()
		host({ snapshot: true, added: uuids({ files: [FILE] }) })
		expect(events).toHaveLength(1)
		host({ added: uuids({ files: [OTHER] }) })
		await flush()

		expect(events.map(event => event.t)).toEqual(["snapshot", "snapshot", "changed"])
		expect(service.localPath(FILE)).toBe(offlineFilePath(OFFLINE_DIR, FILE))
		expect(service.localPath(OTHER)).toBe(offlineFilePath(OFFLINE_DIR, OTHER))
	})

	it("a snapshot of zero items stores hasItems false and re-evaluates demand", async () => {
		const { service, supervisor, stored, host, calls } = setup({ status: '{"version":1,"hasItems":true}' })

		expect(await service.hasItems("1")).toBe(true)
		host({ snapshot: true, status: { ...IDLE, items: 1 }, added: uuids({ roots: [DIR] }) })
		await flush()
		expect(supervisor.ensure).not.toHaveBeenCalled()

		host({ snapshot: true, status: IDLE })
		await flush()

		expect(stored()).toEqual({ version: 1, hasItems: false })
		expect(await service.hasItems("1")).toBe(false)
		expect(calls.slice(-2)).toEqual(['write {"version":1,"hasItems":false}', "ensure offline"])
	})

	it("localPath answers only stored file uuids", async () => {
		const { service, host } = setup()

		await service.hasItems("1")
		host({ snapshot: true, added: uuids({ files: [FILE], directories: [DIR], roots: [DIR] }) })

		expect(service.localPath(FILE)).toBe(offlineFilePath(OFFLINE_DIR, FILE))
		expect(service.localPath(DIR)).toBeNull()
		expect(service.localPath(OTHER)).toBeNull()
	})

	it("missing() reaches only a running host", async () => {
		const { service, supervisor, host } = setup()

		await service.hasItems("1")
		host({ snapshot: true, added: uuids({ files: [FILE] }) })
		service.missing(FILE)

		expect(supervisor.callOfflineIfRunning).toHaveBeenCalledWith("offlineMissing", { uuid: FILE }, "1")
		expect(supervisor.callOffline).not.toHaveBeenCalled()
	})

	it("a subscriber gets only the signed-in user's store, and its snapshot comes first", async () => {
		const { service, page, events, host, supervisor } = setup()

		await service.hasItems("1")
		host({ snapshot: true, status: { ...IDLE, items: 1 }, added: uuids({ roots: [DIR], files: [FILE] }) })
		await flush()

		// Another user signed in; the mirror is still the first user's.
		supervisor.user.mockImplementation(() => Promise.resolve({ userId: "2" }))
		service.subscribe(page, true)
		// A round before the snapshot was sent reaches the page only through it.
		host({ status: { ...IDLE, items: 1 }, added: uuids({ files: [OTHER] }) })
		expect(events).toEqual([])
		await flush()
		expect(events).toEqual([{ t: "snapshot", status: IDLE, local: uuids() }])

		// Signed out: nothing either.
		supervisor.user.mockImplementation(() => Promise.resolve(null))
		service.subscribe({ id: 4, send: (_channel, payload) => events.push(payload as DesktopOfflineEvent) }, true)
		await flush()
		expect(events.at(-1)).toEqual({ t: "snapshot", status: IDLE, local: uuids() })
	})

	it("an unsubscribe before the snapshot was sent leaves the page out", async () => {
		const { service, page, events, host } = setup()

		await service.hasItems("1")
		service.subscribe(page, true)
		service.subscribe(page, false)
		await flush()
		host({ snapshot: true, added: uuids({ files: [FILE] }) })
		await flush()

		expect(events).toEqual([])

		service.subscribe(page, true)
		service.pageGone(page.id)
		await flush()
		expect(events).toEqual([])
	})

	it("signedOut clears the mirror and the cached status", async () => {
		const { service, page, events, host, statusReads } = setup({ status: '{"version":1,"hasItems":true}' })

		await service.hasItems("1")
		host({ snapshot: true, final: false, added: uuids({ roots: [DIR] }) })
		host({ snapshot: true, status: { ...IDLE, items: 1 }, added: uuids({ files: [FILE] }) })
		await service.signedOut()

		expect(service.localPath(FILE)).toBeNull()
		service.subscribe(page, true)
		await flush()
		expect(events).toEqual([{ t: "snapshot", status: IDLE, local: uuids() }])
		await service.hasItems("1")
		expect(statusReads).toHaveBeenCalledTimes(2)
	})

	it("signedOut sends subscribed pages an idle, empty snapshot", async () => {
		const { service, page, events, host } = setup({ status: '{"version":1,"hasItems":true}' })

		await service.hasItems("1")
		service.subscribe(page, true)
		await flush()
		host({ snapshot: true, status: { ...IDLE, items: 1 }, added: uuids({ roots: [FILE], files: [FILE] }) })
		await service.signedOut()

		expect(events.at(-1)).toEqual({ t: "snapshot", status: IDLE, local: uuids() })
	})

	it("a late round of the signed-out user reaches no page and creates no directory", async () => {
		const { service, page, events, host, supervisor, dirFor, calls, log } = setup({ status: '{"version":1,"hasItems":true}' })

		await service.hasItems("1")
		service.subscribe(page, true)
		await flush()
		await service.signedOut()

		const sent = events.length
		const dirs = dirFor.mock.calls.length

		supervisor.user.mockImplementation(() => Promise.resolve(null))
		host({ snapshot: true, status: { ...IDLE, items: 1 }, added: uuids({ files: [FILE] }) })
		await flush()

		expect(events).toHaveLength(sent)
		expect(dirFor.mock.calls.length).toBe(dirs)
		expect(service.localPath(FILE)).toBeNull()
		expect(calls.filter(call => call.startsWith("write"))).toEqual([])
		expect(log.warn).toHaveBeenCalledWith("offline: a round of a user not signed in; dropped")

		// Another user signed in: the first user's round is still dropped.
		supervisor.user.mockImplementation(() => Promise.resolve({ userId: "2" }))
		host({ snapshot: true, status: { ...IDLE, items: 1 }, added: uuids({ files: [FILE] }) })
		await flush()
		expect(events).toHaveLength(sent)
		expect(service.localPath(FILE)).toBeNull()

		// The new user's own round applies.
		host({ snapshot: true, status: { ...IDLE, items: 1 }, added: uuids({ files: [OTHER] }) }, "2")
		await flush()
		expect(events.at(-1)).toEqual({ t: "snapshot", status: { ...IDLE, items: 1 }, local: uuids({ files: [OTHER] }) })
	})

	it("signedOut settles only once a status write begun before it finished", async () => {
		let finishWrite = (): void => undefined
		const writeGate = new Promise<void>(resolve => {
			finishWrite = resolve
		})
		const { service, calls } = setup({ writeGate })

		// A mark's status write is under way when the sign-out comes.
		const marking = service.mark(ITEMS)

		await flush()

		let settled = false
		const out = service.signedOut().then(() => {
			settled = true
		})

		await flush()
		expect(settled).toBe(false)
		finishWrite()
		await out
		expect(calls).toContain('write {"version":1,"hasItems":true}')
		await marking
	})

	it("a mark racing a sign-out writes no status and creates no directory for the signed-out user", async () => {
		const { service, calls, dirFor, external } = setup()

		const marking = service.mark(ITEMS)
		const out = service.signedOut()

		expect(await marking).toEqual({ ok: false, error: { code: "unauthenticated" } })
		await out
		expect(calls.filter(call => call.startsWith("write"))).toEqual([])
		expect(dirFor).not.toHaveBeenCalled()
		expect(external).toEqual([])
	})

	it("a read racing a sign-out creates no directory for the signed-out user", async () => {
		const { service, dirFor, supervisor } = setup({ status: '{"version":1,"hasItems":true}' })

		const reading = service.items()
		const out = service.signedOut()

		expect(await reading).toEqual({ ok: false, error: { code: "unauthenticated" } })
		await out
		expect(dirFor).not.toHaveBeenCalled()
		expect(supervisor.callOffline).not.toHaveBeenCalled()
	})
})
