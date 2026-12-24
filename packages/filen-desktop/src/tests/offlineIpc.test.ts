import { describe, expect, it, vi } from "vitest"
import { registerOfflineIpc } from "../main/offline/ipc.ts"
import type { OfflineService } from "../main/offline/service.ts"
import type { IpcEvent } from "../main/pages.ts"
import { CHANNELS, OFFLINE_CALLS, type OfflineCall, offlineChannel, PAGE_ITEMS_MAX, PAGE_SDK_MAX_LENGTH } from "../shared/channels.ts"
import { fakeIpc } from "./ipcFakes.ts"

const APP = "filen://app/"
const ID = "0d3c6b1e-8f4a-4c2d-9b7e-5a1f3e2d4c6b"
const FILE_REF = { variant: "AnyFile.File", value: '{"uuid":"x"}' }
const DIR_REF = { variant: "AnyDirWithContext.Normal.Dir", value: '{"uuid":"y"}' }
const SHARED_DIR_REF = { variant: "AnyDirWithContext.Shared.Dir", value: '{"uuid":"s"}' }
const ITEM = { uuid: "4f8e2c1a-3b5d-4e6f-8a9b-0c1d2e3f4a5b", kind: "file", ref: FILE_REF, name: "a.txt", size: 10, parent: null }
const LONG_ITEM = { ...ITEM, ref: { ...FILE_REF, value: "x".repeat(8192) } }
const REFUSED = "invalid offline payload"

function setup(senderUrl = APP) {
	const { ipc, handlers, listeners } = fakeIpc()
	const ok = () => Promise.resolve({ ok: true, value: null })
	const service = {
		mark: vi.fn(ok),
		unmark: vi.fn(ok),
		items: vi.fn(ok),
		listDirectory: vi.fn(ok),
		search: vi.fn(ok),
		syncNow: vi.fn(ok),
		retry: vi.fn(ok),
		removeAll: vi.fn(ok),
		subscribe: vi.fn()
	}
	const event: IpcEvent = {
		senderFrame: { url: senderUrl },
		sender: { id: 3, send: vi.fn(), isDestroyed: () => false }
	}

	registerOfflineIpc(ipc, service as unknown as OfflineService, url => url?.startsWith(APP) === true)

	return {
		service,
		invoke: async (name: OfflineCall, ...args: unknown[]) => {
			const handler = handlers.get(offlineChannel(name))

			if (handler === undefined) {
				throw new Error(`no handler for ${name}`)
			}

			return await handler(event, ...args)
		},
		subscribe: (on: unknown) => {
			listeners.get(CHANNELS.offlineSubscribe)?.(event, on)
		}
	}
}

describe("offline ipc", () => {
	it("untrusted senders are ignored", async () => {
		const { invoke, service, subscribe } = setup("https://evil.example/")

		for (const name of OFFLINE_CALLS) {
			await expect(invoke(name)).rejects.toThrow("untrusted sender")
		}

		subscribe(true)

		for (const method of Object.values(service)) {
			expect(method).not.toHaveBeenCalled()
		}
	})

	it("mark passes own and shared items to the service", async () => {
		const { invoke, service } = setup()
		const items = [
			ITEM,
			{ uuid: ID, kind: "directory", ref: DIR_REF, name: "Projects", size: 0, parent: null },
			{ ...ITEM, ref: { ...FILE_REF, variant: "AnyFile.Shared" }, parent: SHARED_DIR_REF }
		]

		await invoke("mark", items)
		await invoke("mark", [])

		expect(service.mark.mock.calls).toEqual([[items], [[]]])
	})

	it("mark refuses a drive-root or linked ref before the service sees it", async () => {
		const { invoke, service } = setup()

		await expect(
			invoke("mark", [
				{ ...ITEM, kind: "directory", ref: { ...DIR_REF, variant: "AnyDirWithContext.Normal.Root" }, name: "Root", size: 0 }
			])
		).rejects.toThrow(REFUSED)
		await expect(invoke("mark", [{ ...ITEM, ref: { ...FILE_REF, variant: "AnyFile.Linked" } }])).rejects.toThrow(REFUSED)
		await expect(invoke("mark", [{ ...ITEM, parent: DIR_REF }])).rejects.toThrow(REFUSED)
		await expect(invoke("mark", [{ ...ITEM, name: "" }])).rejects.toThrow(REFUSED)
		await expect(invoke("mark", [{ ...ITEM, id: ID }])).rejects.toThrow(REFUSED)
		await expect(invoke("mark", [{ ...ITEM, uuid: "x" }])).rejects.toThrow(REFUSED)
		await expect(
			invoke(
				"mark",
				Array.from({ length: PAGE_ITEMS_MAX + 1 }, () => ITEM)
			)
		).rejects.toThrow(REFUSED)
		// SDK values past what one page call takes together.
		await expect(
			invoke(
				"mark",
				Array.from({ length: PAGE_SDK_MAX_LENGTH / 8192 + 1 }, () => LONG_ITEM)
			)
		).rejects.toThrow(REFUSED)
		await expect(invoke("mark", ITEM)).rejects.toThrow(REFUSED)
		await expect(invoke("mark", [ITEM], 1)).rejects.toThrow(REFUSED)
		expect(service.mark).not.toHaveBeenCalled()
	})

	it("mark takes more items, and more SDK values, than one host call", async () => {
		const { invoke, service } = setup()

		await invoke(
			"mark",
			Array.from({ length: 10_001 }, () => ITEM)
		)
		await invoke(
			"mark",
			Array.from({ length: 2100 }, () => LONG_ITEM)
		)

		expect(service.mark).toHaveBeenCalledTimes(2)
	})

	it("unmark refuses non-uuids", async () => {
		const { invoke, service } = setup()

		await invoke("unmark", [ID])
		await invoke("retry", [ID])

		expect(service.unmark).toHaveBeenCalledExactlyOnceWith([ID])
		expect(service.retry).toHaveBeenCalledExactlyOnceWith([ID])

		for (const name of ["unmark", "retry"] as const) {
			await expect(invoke(name, [ID, "not-a-uuid"])).rejects.toThrow(REFUSED)
			await expect(invoke(name, ID)).rejects.toThrow(REFUSED)
			await expect(
				invoke(
					name,
					Array.from({ length: 10_001 }, () => ID)
				)
			).rejects.toThrow(REFUSED)
		}

		expect(service.unmark).toHaveBeenCalledOnce()
		expect(service.retry).toHaveBeenCalledOnce()
	})

	it("search refuses an empty query and a limit above 500", async () => {
		const { invoke, service } = setup()

		const within = { root: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", path: "docs/2024" }

		await invoke("search", "report", 500, null)
		await invoke("search", "x".repeat(255), 1, within)

		expect(service.search.mock.calls).toEqual([
			["report", 500, null],
			["x".repeat(255), 1, within]
		])
		await expect(invoke("search", "", 10, null)).rejects.toThrow(REFUSED)
		await expect(invoke("search", "report", 501, null)).rejects.toThrow(REFUSED)
		await expect(invoke("search", "report", 0, null)).rejects.toThrow(REFUSED)
		await expect(invoke("search", "report", 1.5, null)).rejects.toThrow(REFUSED)
		await expect(invoke("search", "x".repeat(256), 10, null)).rejects.toThrow(REFUSED)
		await expect(invoke("search", "report", 10)).rejects.toThrow(REFUSED)
		await expect(invoke("search", "report", 10, { root: "not-a-uuid", path: "" })).rejects.toThrow(REFUSED)
		await expect(invoke("search", "report", 10, { ...within, path: "x".repeat(32_768) })).rejects.toThrow(REFUSED)
		await expect(invoke("search", "report", 10, { ...within, extra: 1 })).rejects.toThrow(REFUSED)
		expect(service.search).toHaveBeenCalledTimes(2)
	})

	it("listDirectory takes a uuid; items, syncNow and removeAll take nothing", async () => {
		const { invoke, service } = setup()

		await invoke("listDirectory", ID)
		await invoke("items")
		await invoke("syncNow")
		await invoke("removeAll")

		expect(service.listDirectory).toHaveBeenCalledExactlyOnceWith(ID)
		expect(service.items).toHaveBeenCalledOnce()
		expect(service.syncNow).toHaveBeenCalledOnce()
		expect(service.removeAll).toHaveBeenCalledOnce()
		await expect(invoke("listDirectory", "not-a-uuid")).rejects.toThrow(REFUSED)
		await expect(invoke("items", 1)).rejects.toThrow(REFUSED)
		await expect(invoke("removeAll", true)).rejects.toThrow(REFUSED)
	})

	it("subscribe takes a boolean from a trusted page", () => {
		const { service, subscribe } = setup()

		subscribe("yes")
		subscribe(true)
		subscribe(false)

		expect(service.subscribe.mock.calls).toEqual([
			[expect.objectContaining({ id: 3 }), true],
			[expect.objectContaining({ id: 3 }), false]
		])
	})
})
