import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Remote } from "comlink"
import type { Dir, DirMeta, SocketEvent, StringifiedClient, UuidStr } from "@filen/sdk-rs"
import type { SdkWorkerApi } from "@/workers/sdk.worker"

// The breadcrumb's name of a directory no cached listing holds: the worker answers it from its directory cache, which
// has to follow a rename made elsewhere.

const { exposed, fakeClient } = vi.hoisted(() => ({
	exposed: new Map<"api", unknown>(),
	fakeClient: {
		root: vi.fn(() => ({ uuid: "00000000-0000-4000-8000-000000000000" })),
		addEventListener: vi.fn<(callback: (event: SocketEvent) => void, types: null) => Promise<{ free: () => void }>>(),
		getDirOptional: vi.fn<(uuid: UuidStr) => Promise<Dir | undefined>>(),
		free: vi.fn()
	}
}))

vi.mock("@filen/sdk-rs", () => ({
	default: vi.fn(),
	initThreadPool: vi.fn(),
	UnauthClient: { from_config: () => ({ free: vi.fn(), fromStringified: () => fakeClient }) }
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
const DIR = crypto.randomUUID()

function named(name: string): Dir {
	return {
		uuid: DIR,
		parent: crypto.randomUUID(),
		color: "default",
		timestamp: 1n,
		favorited: false,
		meta: { type: "decoded", data: { name } }
	}
}

function renamed(uuid: UuidStr, meta: DirMeta): SocketEvent {
	return { type: "drive", driveMessageId: 1n, inner: { type: "folderMetadataChanged", uuid, meta } }
}

let emit: (event: SocketEvent) => void
let onEvent: ReturnType<typeof vi.fn<(event: SocketEvent) => void>>

beforeEach(async () => {
	vi.clearAllMocks()
	await api.injectClient("session" as unknown as StringifiedClient)

	onEvent = vi.fn()
	fakeClient.addEventListener.mockImplementation(callback => {
		emit = callback

		return Promise.resolve({ free: vi.fn() })
	})
	await api.subscribeToSocket(onEvent)

	fakeClient.getDirOptional.mockResolvedValue(named("Old"))
	expect(await api.resolveDirectoryName(DIR)).toBe("Old")
	fakeClient.getDirOptional.mockClear()
})

describe("resolveDirectoryName after a rename made elsewhere", () => {
	it("answers the new name without a request, already as the page hears of the event", async () => {
		const names: Promise<string | null>[] = []

		onEvent.mockImplementation(() => {
			names.push(api.resolveDirectoryName(DIR))
		})
		emit(renamed(DIR, { type: "decoded", data: { name: "New" } }))

		expect(await Promise.all(names)).toEqual(["New"])
		expect(fakeClient.getDirOptional).not.toHaveBeenCalled()
	})

	it("keeps the known name when the new one can't be decrypted", async () => {
		emit(renamed(DIR, { type: "encrypted", data: "cipher" }))

		expect(await api.resolveDirectoryName(DIR)).toBe("Old")
	})

	it("caches nothing for a directory it doesn't hold", async () => {
		const other = crypto.randomUUID()

		emit(renamed(other, { type: "decoded", data: { name: "New" } }))
		fakeClient.getDirOptional.mockResolvedValue({ ...named("Asked"), uuid: other })

		expect(await api.resolveDirectoryName(other)).toBe("Asked")
		expect(fakeClient.getDirOptional).toHaveBeenCalledOnce()
	})

	it.each<[string, SocketEvent]>([
		["a socket gap", { type: "reconnecting" }],
		["an event it could not read", { type: "driveMalformed" } as SocketEvent]
	])("asks the server once after %s, which may have hidden a rename", async (_label, event) => {
		emit(event)
		fakeClient.getDirOptional.mockResolvedValue(named("New"))

		expect(await api.resolveDirectoryName(DIR)).toBe("New")
		expect(await api.resolveDirectoryName(DIR)).toBe("New")
		expect(fakeClient.getDirOptional).toHaveBeenCalledOnce()
	})

	it("asks again once a gap ended, for a rename made after a lookup during it", async () => {
		emit({ type: "reconnecting" })
		fakeClient.getDirOptional.mockResolvedValue(named("During"))
		expect(await api.resolveDirectoryName(DIR)).toBe("During")

		emit({ type: "authSuccess" })
		fakeClient.getDirOptional.mockResolvedValue(named("New"))

		expect(await api.resolveDirectoryName(DIR)).toBe("New")
		expect(await api.resolveDirectoryName(DIR)).toBe("New")
		expect(fakeClient.getDirOptional).toHaveBeenCalledTimes(2)
	})

	it("asks nothing after an authSuccess that ends no gap", async () => {
		emit({ type: "authSuccess" })
		expect(await api.resolveDirectoryName(DIR)).toBe("Old")
		expect(fakeClient.getDirOptional).not.toHaveBeenCalled()

		emit({ type: "reconnecting" })
		emit({ type: "authSuccess" })
		fakeClient.getDirOptional.mockResolvedValue(named("New"))
		expect(await api.resolveDirectoryName(DIR)).toBe("New")

		emit({ type: "authSuccess" })
		expect(await api.resolveDirectoryName(DIR)).toBe("New")
		expect(fakeClient.getDirOptional).toHaveBeenCalledOnce()
	})

	it("asks once for a directory that is gone, and keeps its last name", async () => {
		emit({ type: "reconnecting" })
		fakeClient.getDirOptional.mockResolvedValue(undefined)

		expect(await api.resolveDirectoryName(DIR)).toBe("Old")
		expect(await api.resolveDirectoryName(DIR)).toBe("Old")
		expect(fakeClient.getDirOptional).toHaveBeenCalledOnce()
	})

	it("falls back to the last name when asking fails, and asks again the next time", async () => {
		emit({ type: "reconnecting" })
		fakeClient.getDirOptional.mockRejectedValueOnce(new Error("offline"))

		expect(await api.resolveDirectoryName(DIR)).toBe("Old")

		fakeClient.getDirOptional.mockResolvedValue(named("New"))

		expect(await api.resolveDirectoryName(DIR)).toBe("New")
	})
})
