import { describe, expect, it, vi } from "vitest"
import { registerOpenInAppIpc } from "../main/openInApp/ipc.ts"
import type { OpenInAppService } from "../main/openInApp/service.ts"
import type { IpcEvent } from "../main/pages.ts"
import { CHANNELS, OPEN_IN_APP_CALLS, type OpenInAppCall, openInAppChannel } from "../shared/channels.ts"
import { fakeIpc } from "./ipcFakes.ts"

const APP = "filen://app/"
const UUID = "4f8e2c1a-3b5d-4e6f-8a9b-0c1d2e3f4a5b"
// Not an RFC 4122 version or variant: another client may have made it.
const ODD_UUID = "4f8e2c1a-3b5d-0e6f-0a9b-0c1d2e3f4a5b"
const ID = "0d3c6b1e-8f4a-4c2d-9b7e-5a1f3e2d4c6b"
const FILE_REF = { variant: "AnyFile.File", value: `{"uuid":"${UUID}","meta":{}}` }
const ITEM = { uuid: UUID, stableUuid: "lineage-1", name: "a.txt", size: 10, file: FILE_REF, writable: true }
const PARENT = { uuid: ID, ref: { variant: "AnyDirWithContext.Normal.Dir", value: `{"uuid":"${ID}"}` } }
const REFUSED = "invalid openInApp payload"
const UNCONFIRMED = { ok: false, error: { code: "invalidItem", message: "executable not confirmed" } }
const WATCHING = { ok: true, value: { watching: true } }

function setup(
	options: { senderUrl?: string; confirm?: boolean; open?: (item: unknown, options?: { confirmedExecutable?: boolean }) => unknown } = {}
) {
	const { ipc, handlers, listeners } = fakeIpc()
	const ok = () => Promise.resolve({ ok: true, value: null })
	const service = {
		open: vi.fn(options.open ?? (() => Promise.resolve(WATCHING))),
		attention: vi.fn(() => Promise.resolve([])),
		uploadTo: vi.fn(ok),
		retry: vi.fn(ok),
		show: vi.fn(ok),
		discard: vi.fn(ok),
		subscribe: vi.fn()
	}
	const confirmExecutable = vi.fn(() => Promise.resolve(options.confirm ?? false))
	const event: IpcEvent = {
		senderFrame: { url: options.senderUrl ?? APP },
		sender: { id: 3, send: vi.fn(), isDestroyed: () => false }
	}

	registerOpenInAppIpc(ipc, service as unknown as OpenInAppService, url => url?.startsWith(APP) === true, { confirmExecutable })

	return {
		service,
		confirmExecutable,
		invoke: async (name: OpenInAppCall, ...args: unknown[]) => {
			const handler = handlers.get(openInAppChannel(name))

			if (handler === undefined) {
				throw new Error(`no handler for ${name}`)
			}

			return await handler(event, ...args)
		},
		subscribe: (on: unknown) => {
			listeners.get(CHANNELS.openInAppSubscribe)?.(event, on)
		}
	}
}

describe("open in app ipc", () => {
	it("untrusted senders are ignored", async () => {
		const { invoke, service, subscribe, confirmExecutable } = setup({ senderUrl: "https://evil.example/" })

		for (const name of OPEN_IN_APP_CALLS) {
			await expect(invoke(name)).rejects.toThrow("untrusted sender")
		}

		subscribe(true)

		for (const method of Object.values(service)) {
			expect(method).not.toHaveBeenCalled()
		}

		expect(confirmExecutable).not.toHaveBeenCalled()
	})

	it("open passes an own, a shared and a stored-only item to the service", async () => {
		const { invoke, service } = setup()
		const shared = { ...ITEM, stableUuid: null, file: { ...FILE_REF, variant: "AnyFile.Shared" }, writable: false }
		const stored = { ...ITEM, uuid: ODD_UUID, file: null }

		await expect(invoke("open", ITEM)).resolves.toEqual(WATCHING)
		await invoke("open", shared)
		await invoke("open", stored)

		expect(service.open.mock.calls).toEqual([[ITEM], [shared], [stored]])
	})

	it("open refuses a mismatched uuid, a writable shared file, a writable item without a lineage, linked refs and overlong names", async () => {
		const { invoke, service } = setup()
		const refused = [
			{ ...ITEM, uuid: ID },
			{ ...ITEM, file: { ...FILE_REF, value: '{"uuid":"x"}' } },
			{ ...ITEM, file: { ...FILE_REF, variant: "AnyFile.Shared" } },
			{ ...ITEM, stableUuid: null },
			{ ...ITEM, file: null, stableUuid: null },
			{ ...ITEM, file: { ...FILE_REF, variant: "AnyFile.Linked" }, writable: false },
			{ ...ITEM, file: { ...FILE_REF, variant: "AnyDirWithContext.Normal.Dir" } },
			{ ...ITEM, name: "x".repeat(1025) },
			{ ...ITEM, name: "" },
			{ ...ITEM, uuid: UUID.toUpperCase() },
			{ ...ITEM, size: -1 },
			{ ...ITEM, size: 1.5 },
			{ ...ITEM, writable: "yes" },
			// The page never says an executable was confirmed.
			{ ...ITEM, confirmedExecutable: true },
			{ uuid: UUID, name: "a.txt", size: 10, file: null, writable: false }
		]

		for (const item of refused) {
			await expect(invoke("open", item)).rejects.toThrow(REFUSED)
		}

		await expect(invoke("open", ITEM, { confirmedExecutable: true })).rejects.toThrow(REFUSED)
		await expect(invoke("open")).rejects.toThrow(REFUSED)
		expect(service.open).not.toHaveBeenCalled()
	})

	it("an executable opens only once main's own prompt was confirmed", async () => {
		const opened = (_item: unknown, options?: { confirmedExecutable?: boolean }) =>
			Promise.resolve(options?.confirmedExecutable === true ? WATCHING : UNCONFIRMED)
		const declined = setup({ open: opened, confirm: false })
		const item = { ...ITEM, name: "setup.exe" }

		await expect(declined.invoke("open", item)).resolves.toEqual({ ok: false, error: { code: "interrupted", message: "cancelled" } })
		expect(declined.confirmExecutable).toHaveBeenCalledExactlyOnceWith(3, "setup.exe")
		expect(declined.service.open.mock.calls).toEqual([[item]])

		const confirmed = setup({ open: opened, confirm: true })

		await expect(confirmed.invoke("open", item)).resolves.toEqual(WATCHING)
		expect(confirmed.service.open.mock.calls).toEqual([[item], [item, { confirmedExecutable: true }]])

		// Any other answer is the page's, unprompted.
		const other = setup({ open: () => Promise.resolve({ ok: false, error: { code: "invalidItem", message: "other" } }) })

		await other.invoke("open", ITEM)
		expect(other.confirmExecutable).not.toHaveBeenCalled()
	})

	it("uploadTo takes an id and a parent; the other calls an id or nothing", async () => {
		const { invoke, service } = setup()

		await invoke("uploadTo", ID, PARENT)
		await invoke("retry", ID)
		await invoke("show", ID)
		await invoke("discard", ID)
		await invoke("attention")

		expect(service.uploadTo).toHaveBeenCalledExactlyOnceWith(ID, PARENT)
		expect(service.retry).toHaveBeenCalledExactlyOnceWith(ID)
		expect(service.show).toHaveBeenCalledExactlyOnceWith(ID)
		expect(service.discard).toHaveBeenCalledExactlyOnceWith(ID)
		expect(service.attention).toHaveBeenCalledOnce()

		await expect(invoke("uploadTo", ID)).rejects.toThrow(REFUSED)
		await expect(invoke("uploadTo", "x", PARENT)).rejects.toThrow(REFUSED)
		await expect(invoke("uploadTo", ID, { ...PARENT, extra: 1 })).rejects.toThrow(REFUSED)

		for (const name of ["retry", "show", "discard"] as const) {
			await expect(invoke(name, "not-an-id")).rejects.toThrow(REFUSED)
			await expect(invoke(name, ID, ID)).rejects.toThrow(REFUSED)
		}

		await expect(invoke("attention", 1)).rejects.toThrow(REFUSED)
		expect(service.uploadTo).toHaveBeenCalledOnce()
		expect(service.retry).toHaveBeenCalledOnce()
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
