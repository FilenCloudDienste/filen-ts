import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Remote } from "comlink"
import type { LockId, StringifiedClient } from "@filen/sdk-rs"
import type { SdkWorkerApi } from "@/workers/sdk.worker"

// A sign-out (or a client replaced) while SDK calls still run: wasm-bindgen's free() throws while an async method
// still borrows the client, so the stand-in does the same, and the worker must free it only once they settled.
const { exposed, makeClient } = vi.hoisted(() => {
	function makeClient() {
		let running = 0
		const pending: (() => void)[] = []
		// A call that settles only when the test lets it, like a move waiting for another client's drive lock.
		const borrow = <T>(value: T): Promise<T> => {
			running += 1

			return new Promise<T>(resolve => {
				pending.push(() => {
					running -= 1
					resolve(value)
				})
			})
		}
		const client = {
			settleAll: () => {
				for (const settle of pending.splice(0)) {
					settle()
				}
			},
			root: () => ({ uuid: "root" }),
			setLockListener: vi.fn(() => Promise.resolve()),
			waitForLockReleases: vi.fn(() => Promise.resolve()),
			releaseLocks: vi.fn((_locks: LockId[]) => borrow(undefined)),
			uploadFile: vi.fn(
				(_data: Uint8Array, params: { managedFuture?: { abortSignal?: AbortSignal } }) =>
					new Promise((_resolve, reject) => {
						params.managedFuture?.abortSignal?.addEventListener("abort", () => {
							reject(new Error("aborted"))
						})
					})
			),
			free: vi.fn(() => {
				if (running > 0) {
					throw new Error("attempted to take ownership of Rust value while it was borrowed")
				}
			})
		}

		return client
	}

	return { exposed: new Map<"api", unknown>(), makeClient }
})

let nextClient = makeClient()

vi.mock("@filen/sdk-rs", () => ({
	default: vi.fn(),
	initThreadPool: vi.fn(),
	UnauthClient: { from_config: () => ({ free: vi.fn(), fromStringified: () => nextClient }) }
}))

vi.mock("comlink", () => ({
	expose: (api: unknown) => {
		exposed.set("api", api)
	},
	proxy: (value: unknown) => value,
	transfer: (value: unknown) => value
}))

await import("@/workers/sdk.worker")

const api = exposed.get("api") as Remote<SdkWorkerApi>
const BLOB = {} as StringifiedClient
const LOCK: LockId = { uuid: "00000001-0000-4000-8000-000000000000", resource: "drive-write" }

beforeEach(() => {
	nextClient = makeClient()
})

afterEach(async () => {
	nextClient.settleAll()
	await api.logout()
})

describe("sdk worker sign-out with calls in flight", () => {
	it("signs out at once and frees the client only once its calls settled", async () => {
		const client = nextClient
		await api.injectClient(BLOB)
		const call = api.releaseLocks([LOCK])

		await api.logout()

		expect(await api.hasClient()).toBe(false)
		expect(client.free).not.toHaveBeenCalled()

		client.settleAll()
		await call

		expect(client.free).toHaveBeenCalledOnce()
		expect(client.free).toHaveReturned()
	})

	it("frees a replaced client once its calls settled", async () => {
		const first = nextClient
		await api.injectClient(BLOB)
		const call = api.releaseLocks([LOCK])

		nextClient = makeClient()
		await api.injectClient(BLOB)

		expect(first.free).not.toHaveBeenCalled()

		first.settleAll()
		await call

		expect(first.free).toHaveBeenCalledOnce()
		expect(first.free).toHaveReturned()
	})

	it("aborts the calls that take an abort", async () => {
		const client = nextClient
		await api.injectClient(BLOB)
		const save = api.uploadFileBytes(null, new Uint8Array(1), "a.txt", "text/plain", { abortToken: "save-1" })

		await api.logout()

		await expect(save).rejects.toThrow("aborted")
		expect(client.free).toHaveBeenCalledOnce()
		expect(client.free).toHaveReturned()
	})

	it("searches no more once another tab signs out, until a new client", async () => {
		await api.injectClient(BLOB)
		await api.searchShutdown()

		await expect(api.searchOpen({ rootUuid: null, name: "a" }, () => undefined)).rejects.toMatchObject({
			kind: "SearchSupersededError"
		})
		expect(await api.hasClient()).toBe(true)
	})

	it("frees an idle client at once", async () => {
		const client = nextClient
		await api.injectClient(BLOB)

		await api.logout()

		expect(client.free).toHaveBeenCalledOnce()
	})
})
