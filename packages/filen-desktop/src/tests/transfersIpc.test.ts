import { stringifyEnvelope } from "@filen/shared/session"
import { describe, expect, it, vi } from "vitest"
import type { IpcEvent } from "../main/pages.ts"
import { fakeIpc } from "./ipcFakes.ts"
import { registerTransfersIpc } from "../main/transfers/ipc.ts"
import type { TransfersService } from "../main/transfers/service.ts"
import { CHANNELS, PAGE_ITEMS_MAX, PAGE_SDK_MAX_LENGTH, TRANSFERS_CALLS, type TransfersCall, transfersChannel } from "../shared/channels.ts"
import { wasmFile } from "./nativeFakes.ts"

const APP = "filen://app/"
const ID = "0d3c6b1e-8f4a-4c2d-9b7e-5a1f3e2d4c6b"
const FILE_REF = { variant: "AnyFile.File", value: stringifyEnvelope(wasmFile(ID, 10n)) }
const ITEM = { kind: "file", ref: FILE_REF, name: "a.txt", size: 10 }
const LONG_ITEM = { ...ITEM, ref: { ...FILE_REF, value: "x".repeat(8192) } }

function setup(senderUrl = APP) {
	const { ipc, handlers, listeners } = fakeIpc()
	const ok = () => Promise.resolve({ ok: true, value: null })
	const service = {
		startDownload: vi.fn(ok),
		retry: vi.fn(ok),
		cancel: vi.fn(),
		setPaused: vi.fn(),
		reveal: vi.fn(ok),
		open: vi.fn(ok),
		chooseDownloadDirectory: vi.fn(() => Promise.resolve({ status: "canceled" })),
		takeTurn: vi.fn(ok),
		releaseTurn: vi.fn(),
		pauseTurn: vi.fn(),
		subscribe: vi.fn()
	}
	const event: IpcEvent = {
		senderFrame: { url: senderUrl },
		sender: { id: 3, send: vi.fn(), isDestroyed: () => false }
	}

	registerTransfersIpc(ipc, service as unknown as TransfersService, url => url?.startsWith(APP) === true)

	return {
		service,
		invoke: async (name: TransfersCall, ...args: unknown[]) => {
			const handler = handlers.get(transfersChannel(name))

			if (handler === undefined) {
				throw new Error(`no handler for ${name}`)
			}

			return await handler(event, ...args)
		},
		subscribe: (on: unknown) => {
			listeners.get(CHANNELS.transfersSubscribe)?.(event, on)
		}
	}
}

describe("transfers ipc", () => {
	it("every call rejects an untrusted sender", async () => {
		const { invoke, service, subscribe } = setup("https://evil.example/")

		for (const name of TRANSFERS_CALLS) {
			await expect(invoke(name)).rejects.toThrow("untrusted sender")
		}

		subscribe(true)
		expect(service.subscribe).not.toHaveBeenCalled()
	})

	it("download passes checked items to the service as a page download to the prefs destination", async () => {
		const { invoke, service } = setup()

		await invoke("download", [ITEM])
		await invoke("download", [ITEM], { ask: true })

		expect(service.startDownload.mock.calls).toEqual([
			[{ items: [ITEM], destination: { kind: "prefs" }, origin: "page", revealable: true }],
			[{ items: [ITEM], destination: { kind: "prefs", ask: true }, origin: "page", revealable: true }]
		])
	})

	it("download refuses items past the limits", async () => {
		const { invoke, service } = setup()
		const refused = "invalid transfers payload"

		await expect(
			invoke(
				"download",
				Array.from({ length: PAGE_ITEMS_MAX + 1 }, () => ITEM)
			)
		).rejects.toThrow(refused)
		await expect(invoke("download", [{ ...ITEM, name: "x".repeat(1025) }])).rejects.toThrow(refused)
		await expect(invoke("download", [{ ...ITEM, name: "" }])).rejects.toThrow(refused)
		await expect(invoke("download", [{ ...ITEM, size: -1 }])).rejects.toThrow(refused)
		await expect(invoke("download", [{ ...ITEM, size: 1.5 }])).rejects.toThrow(refused)
		await expect(invoke("download", [{ ...ITEM, ref: { variant: "File", value: "{}" } }])).rejects.toThrow(refused)
		await expect(invoke("download", [{ ...ITEM, ref: { ...FILE_REF, value: "x".repeat(8193) } }])).rejects.toThrow(refused)
		await expect(
			invoke(
				"download",
				Array.from({ length: PAGE_SDK_MAX_LENGTH / 8192 + 1 }, () => LONG_ITEM)
			)
		).rejects.toThrow(refused)
		await expect(invoke("download", [])).rejects.toThrow(refused)
		await expect(invoke("download", [ITEM], { ask: true, extra: 1 })).rejects.toThrow(refused)
		expect(service.startDownload).not.toHaveBeenCalled()
	})

	it("download takes more items, and more SDK values, than one host call", async () => {
		const { invoke, service } = setup()

		await invoke(
			"download",
			Array.from({ length: 10_001 }, () => ITEM)
		)
		await invoke(
			"download",
			Array.from({ length: 2100 }, () => LONG_ITEM)
		)

		expect(service.startDownload).toHaveBeenCalledTimes(2)
	})

	it("offers no upload or pick-upload call", () => {
		expect(TRANSFERS_CALLS as readonly string[]).not.toContain("upload")
		expect(TRANSFERS_CALLS as readonly string[]).not.toContain("pickUpload")
	})

	it("cancel and setPaused take uuids", async () => {
		const { invoke, service } = setup()

		await invoke("cancel", [ID])
		await invoke("setPaused", [ID], true)

		expect(service.cancel).toHaveBeenCalledWith([ID])
		expect(service.setPaused).toHaveBeenCalledWith([ID], true)
		await expect(invoke("cancel", ["not-a-uuid"])).rejects.toThrow("invalid transfers payload")
		await expect(invoke("setPaused", [ID], "yes")).rejects.toThrow("invalid transfers payload")
	})

	it("checks retry's ids and hands them to the service", async () => {
		const { invoke, service } = setup()

		await invoke("retry", [ID])

		expect(service.retry).toHaveBeenCalledExactlyOnceWith([ID])
		await expect(invoke("retry", [ID, "not-a-uuid"])).rejects.toThrow("invalid transfers payload")
		await expect(invoke("retry", [])).rejects.toThrow("invalid transfers payload")
		await expect(invoke("retry", ID)).rejects.toThrow("invalid transfers payload")
		expect(service.retry).toHaveBeenCalledOnce()
	})

	it("reveal, open and chooseDownloadDirectory reach the service", async () => {
		const { invoke, service } = setup()

		await invoke("reveal", ID)
		await invoke("open", ID)
		await invoke("chooseDownloadDirectory")

		expect(service.reveal).toHaveBeenCalledWith(ID)
		expect(service.open).toHaveBeenCalledWith(ID)
		expect(service.chooseDownloadDirectory).toHaveBeenCalledOnce()
		await expect(invoke("chooseDownloadDirectory", "/tmp")).rejects.toThrow("invalid transfers payload")
	})

	it("file turns take a uuid and reach the service as the sending page's", async () => {
		const { invoke, service } = setup()
		const page = expect.objectContaining({ id: 3 })

		await invoke("takeTurn", ID, false)
		await invoke("pauseTurn", ID, true)
		await invoke("releaseTurn", ID)

		expect(service.takeTurn).toHaveBeenCalledExactlyOnceWith(page, ID, false)
		expect(service.pauseTurn).toHaveBeenCalledExactlyOnceWith(page, ID, true)
		expect(service.releaseTurn).toHaveBeenCalledExactlyOnceWith(page, ID)

		const refused = "invalid transfers payload"

		await expect(invoke("takeTurn", "not-a-uuid", false)).rejects.toThrow(refused)
		await expect(invoke("takeTurn", ID)).rejects.toThrow(refused)
		await expect(invoke("pauseTurn", ID, "yes")).rejects.toThrow(refused)
		await expect(invoke("releaseTurn", [ID])).rejects.toThrow(refused)
		expect(service.takeTurn).toHaveBeenCalledOnce()
	})

	it("subscribe takes a boolean from a trusted page", () => {
		const { service, subscribe } = setup()

		subscribe("yes")
		subscribe(true)

		expect(service.subscribe).toHaveBeenCalledOnce()
		expect(service.subscribe).toHaveBeenCalledWith(expect.objectContaining({ id: 3 }), true)
	})
})
