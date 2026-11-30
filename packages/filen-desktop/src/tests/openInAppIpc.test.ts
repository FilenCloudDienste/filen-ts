import { describe, expect, it, vi } from "vitest"
import { registerOpenInAppIpc } from "../main/openInApp/ipc.ts"
import { notConfirmed } from "../main/openInApp/open.ts"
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
const WATCHING = { ok: true, value: { watching: true } }

function setup(
	options: {
		senderUrl?: string
		confirm?: () => Promise<boolean>
		open?: (item: unknown, options?: { confirmedExecutable?: boolean }) => unknown
	} = {}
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
	const confirmExecutable = vi.fn((_pageId: number, _name: string) => (options.confirm ?? (() => Promise.resolve(false)))())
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
		// Refused by the name the OS would open, as a reused copy downloaded as an executable.
		const opened = (_item: unknown, options?: { confirmedExecutable?: boolean }) =>
			Promise.resolve(options?.confirmedExecutable === true ? WATCHING : notConfirmed("tool.exe"))
		const declined = setup({ open: opened })

		await expect(declined.invoke("open", ITEM)).resolves.toEqual({ ok: false, error: { code: "interrupted", message: "cancelled" } })
		expect(declined.confirmExecutable).toHaveBeenCalledExactlyOnceWith(3, "tool.exe")
		expect(declined.service.open.mock.calls).toEqual([[ITEM]])

		const confirmed = setup({ open: opened, confirm: () => Promise.resolve(true) })

		await expect(confirmed.invoke("open", ITEM)).resolves.toEqual(WATCHING)
		expect(confirmed.service.open.mock.calls).toEqual([[ITEM], [ITEM, { confirmedExecutable: true }]])

		// Any other answer, even one that reads the same, goes back unprompted.
		for (const answer of [
			{ ok: false, error: { code: "invalidItem", message: "other" } },
			{ ok: false, error: { code: "invalidItem", message: "executable not confirmed" } }
		]) {
			const other = setup({ open: () => Promise.resolve(answer) })

			await expect(other.invoke("open", ITEM)).resolves.toEqual(answer)
			expect(other.confirmExecutable).not.toHaveBeenCalled()
		}
	})

	it("the prompt shows the name without controls, once for opens repeated while it shows", async () => {
		let answer: (confirmed: boolean) => void = () => undefined
		const { invoke, service, confirmExecutable } = setup({
			open: (_item, options) =>
				Promise.resolve(options?.confirmedExecutable === true ? WATCHING : notConfirmed("invoice\u202egpj.exe\n")),
			confirm: () =>
				new Promise<boolean>(resolve => {
					answer = resolve
				})
		})
		const first = invoke("open", ITEM)
		const second = invoke("open", ITEM)

		await vi.waitFor(() => {
			expect(service.open).toHaveBeenCalledTimes(2)
		})
		answer(true)

		await expect(first).resolves.toEqual(WATCHING)
		await expect(second).resolves.toEqual(WATCHING)
		expect(confirmExecutable).toHaveBeenCalledExactlyOnceWith(3, "invoicegpj.exe")

		// Settled: the next open asks again.
		const third = invoke("open", ITEM)

		await vi.waitFor(() => {
			expect(confirmExecutable).toHaveBeenCalledTimes(2)
		})
		answer(false)
		await expect(third).resolves.toMatchObject({ ok: false, error: { code: "interrupted" } })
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
