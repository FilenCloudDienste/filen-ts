// Open in default app (desktop app): what the page sends main for an item or an Offline row, what it shows for main's
// answers, and the Needs attention list it mirrors.
import { beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import type { File, UuidStr } from "@filen/sdk-rs"
import type { DesktopOpenAttention, DesktopOpenEvent, DesktopOpenItem } from "@filen/shared/desktop"
import { parseEnvelope } from "@filen/shared/session"

const { bridge, emit, toast } = vi.hoisted(() => {
	let listener: ((event: unknown) => void) | undefined

	return {
		bridge: {
			openInApp: {
				open: vi.fn<(item: unknown) => Promise<unknown>>(() => Promise.resolve({ ok: true, value: { watching: true } })),
				attention: vi.fn(),
				uploadTo: vi.fn<(id: string, parent: unknown) => Promise<unknown>>(() => Promise.resolve({ ok: true, value: null })),
				retry: vi.fn(),
				show: vi.fn(),
				discard: vi.fn(),
				onEvents: (callback: (event: unknown) => void) => {
					listener = callback

					return () => undefined
				}
			}
		},
		emit: (event: unknown) => {
			listener?.(event)
		},
		toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() }
	}
})

const queryClient = vi.hoisted(() => ({ current: undefined as QueryClient | undefined }))
const sdkApi = vi.hoisted(() => ({ getFile: vi.fn<(uuid: string) => Promise<unknown>>(), getDirectory: vi.fn() }))

vi.mock("@/lib/sdk/client", () => ({ sdkApi }))

vi.mock("@/queries/client", () => {
	queryClient.current = new QueryClient()

	return { queryClient: queryClient.current }
})
vi.mock("sonner", () => ({ toast }))
vi.mock("@/lib/desktop", () => ({ desktopBridge: () => bridge, isDesktopApp: () => true, desktopPlatform: () => "darwin" }))
vi.mock("@/features/transfers/lib/nativeTransfers", () => ({
	uploadParent: (uuid: string | null) => ({ uuid: uuid ?? "root", ref: { variant: "AnyNormalDir.Root", value: "{}" } })
}))

import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import { DRIVE_LISTING_KEY_PREFIX } from "@/features/drive/queries/drive"
import { openInDefaultApp, openItemOf, opensInApp, openStoredInDefaultApp } from "@/features/openInApp/lib/openInApp"
import { loadOpenInApp, uploadAttentionTo, useOpenInAppStore } from "@/features/openInApp/lib/openInAppStore"
import { mockSharedFile, sharerRole } from "@/tests/fixtures/sdk"

const UUID = "33333333-3333-4333-8333-333333333333"
const STABLE = "44444444-4444-4444-8444-444444444444"

function mockFile(overrides: Partial<File> = {}): File {
	return {
		uuid: UUID,
		stableUUID: STABLE,
		parent: "22222222-2222-4222-8222-222222222222",
		size: 1_024n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 1_700_000_000_000n,
		chunks: 1n,
		canMakeThumbnail: true,
		meta: {
			type: "decoded",
			data: { name: "report.docx", mime: "application/msword", modified: 1n, size: 1_024n, key: "key", version: 2 }
		},
		...overrides
	}
}

const own = (overrides: Partial<File> = {}): DriveItem => narrowItem(mockFile(overrides))
const shared = (): DriveItem => narrowItem({ ...mockFile(), sharingRole: sharerRole(1, "a@filen.io") })
const sharedRoot = (): DriveItem => narrowItem(mockSharedFile({ uuid: UUID }))

beforeEach(() => {
	vi.clearAllMocks()
	queryClient.current?.clear()
})

describe("openItemOf", () => {
	it("own files with a lineage open writable from every surface, uncached parent included; only shared files open read-only", () => {
		const item = openItemOf(own())

		expect(item).toMatchObject({ uuid: UUID, stableUuid: STABLE, name: "report.docx", size: 1024, writable: true })
		expect(item?.file?.variant).toBe("AnyFile.File")
		expect(parseEnvelope(item?.file?.value ?? "")).toMatchObject({ uuid: UUID, stableUUID: STABLE })
		// Every own surface maps the same item the same way, and no parent is sent.
		expect(openItemOf(own(), "recents")).toEqual(item)
		expect(openItemOf(own(), "links")).toEqual(item)
		expect(item).not.toHaveProperty("parent")
		// A file without a lineage cannot be followed: read-only.
		expect(openItemOf(own({ stableUUID: undefined }))?.writable).toBe(false)

		expect(openItemOf(shared(), "sharedIn")).toMatchObject({ writable: false, stableUuid: null, file: { variant: "AnyFile.File" } })
		expect(openItemOf(sharedRoot(), "sharedIn")).toMatchObject({ writable: false, file: { variant: "AnyFile.Shared" } })
		// Shared by me holds the user's own files.
		expect(openItemOf(shared(), "sharedOut")).toMatchObject({ writable: true, stableUuid: STABLE })
	})

	it("a Shared by me root opens as the own file a cached listing holds, else read-only through the share", () => {
		expect(openItemOf(sharedRoot(), "sharedOut")?.writable).toBe(false)

		queryClient.current?.setQueryData([...DRIVE_LISTING_KEY_PREFIX, { variant: "drive" }, "x"], [own()])

		expect(openItemOf(sharedRoot(), "sharedOut")).toMatchObject({ writable: true, file: { variant: "AnyFile.File" } })
	})

	it("the menus' cheap check agrees with the mapping", () => {
		for (const item of [own(), own({ stableUUID: undefined }), shared(), sharedRoot(), own({ parent: UUID as UuidStr })]) {
			expect(opensInApp(item)).toBe(openItemOf(item) !== null)
		}
	})

	it("maps nothing for directories, undecryptable files, linked embeds or ids main refuses", () => {
		expect(
			openItemOf(
				narrowItem({
					uuid: UUID,
					parent: UUID as UuidStr,
					color: "default",
					timestamp: 1n,
					favorited: false,
					meta: { type: "decoded", data: { name: "Docs" } }
				})
			)
		).toBeNull()
		expect(openItemOf(own({ meta: { type: "encrypted", data: "x" } }))).toBeNull()
		expect(openItemOf(own({ parent: UUID as UuidStr }))).toBeNull()
		expect(openItemOf(own({ uuid: "not-a-uuid-0000-0000-000000000000" }))).toBeNull()
	})
})

describe("opening", () => {
	it("an own store-only row opens writable with its stored lineage; a shared one read-only", async () => {
		await openStoredInDefaultApp({ uuid: UUID, name: "a.txt", size: 3, stableUuid: STABLE, scope: "own" })
		await openStoredInDefaultApp({ uuid: UUID, name: "a.txt", size: 3, stableUuid: STABLE, scope: "shared" })
		await openStoredInDefaultApp({ uuid: UUID, name: "a.txt", size: 3, stableUuid: null, scope: "own" })

		expect(bridge.openInApp.open.mock.calls.map(([item]) => item)).toEqual([
			{ uuid: UUID, stableUuid: STABLE, name: "a.txt", size: 3, file: null, writable: true },
			{ uuid: UUID, stableUuid: STABLE, name: "a.txt", size: 3, file: null, writable: false },
			{ uuid: UUID, stableUuid: null, name: "a.txt", size: 3, file: null, writable: false }
		] satisfies DesktopOpenItem[])
	})

	it("a Shared by me root no listing holds opens as the own file fetched once; read-only through the share if that fails", async () => {
		sdkApi.getFile.mockResolvedValueOnce(mockFile())
		await openInDefaultApp(sharedRoot(), "sharedOut")
		expect(sdkApi.getFile).toHaveBeenCalledWith(UUID)
		expect(bridge.openInApp.open.mock.calls[0]?.[0]).toMatchObject({
			uuid: UUID,
			stableUuid: STABLE,
			writable: true,
			file: { variant: "AnyFile.File" }
		})

		sdkApi.getFile.mockRejectedValueOnce(new Error("offline"))
		await openInDefaultApp(sharedRoot(), "sharedOut")
		expect(bridge.openInApp.open.mock.calls[1]?.[0]).toMatchObject({ writable: false, file: { variant: "AnyFile.Shared" } })

		// A cached own row needs no request.
		queryClient.current?.setQueryData([...DRIVE_LISTING_KEY_PREFIX, { variant: "drive" }, "x"], [own()])
		await openInDefaultApp(sharedRoot(), "sharedOut")
		expect(sdkApi.getFile).toHaveBeenCalledTimes(2)
		expect(bridge.openInApp.open.mock.calls[2]?.[0]).toMatchObject({ writable: true })
	})

	it("an executable opens through main's prompt; a declined prompt shows nothing", async () => {
		bridge.openInApp.open.mockResolvedValueOnce({ ok: false, error: { code: "interrupted", message: "cancelled" } })

		await openInDefaultApp(
			own({ meta: { type: "decoded", data: { name: "setup.exe", mime: "", modified: 1n, size: 1n, key: "k", version: 2 } } })
		)

		// Sent as is: main asks before it opens.
		expect(bridge.openInApp.open).toHaveBeenCalledOnce()
		expect(toast.error).not.toHaveBeenCalled()
		expect(toast.info).not.toHaveBeenCalled()
	})

	it("a failed open says why; a read-only copy says its edits stay here", async () => {
		bridge.openInApp.open.mockResolvedValueOnce({ ok: false, error: { code: "localFull" } })
		await openInDefaultApp(own())
		expect(toast.error).toHaveBeenCalledWith("The disk is full.", expect.anything() as unknown)

		bridge.openInApp.open.mockResolvedValueOnce({ ok: true, value: { watching: false } })
		await openInDefaultApp(shared(), "sharedIn")
		expect(toast.info).toHaveBeenCalledWith(
			"Opened read-only: changes to this file are not saved to Filen",
			expect.anything() as unknown
		)

		await openInDefaultApp(own())
		expect(toast.info).toHaveBeenCalledOnce()
	})
})

describe("events", () => {
	const entry = (id: string, at: number, kind: DesktopOpenAttention["kind"] = "fileGone"): DesktopOpenAttention => ({
		id,
		kind,
		name: `${id}.docx`,
		copyName: null,
		at
	})

	it("a save toasts once; attention updates the group without a toast", () => {
		loadOpenInApp()
		loadOpenInApp()

		emit({ t: "saved", name: "a.docx" } satisfies DesktopOpenEvent)
		emit({ t: "saved", name: "a.docx" } satisfies DesktopOpenEvent)

		expect(toast.success).toHaveBeenCalledTimes(2)
		expect(toast.success.mock.calls[0]).toEqual(["Saved to Filen: a.docx", { id: "open-in-app-saved:a.docx" }])
		expect(toast.success.mock.calls[1]?.[1]).toEqual(toast.success.mock.calls[0]?.[1])

		emit({ t: "attention", entries: [entry("old", 1), entry("new", 3), entry("mid", 2)] } satisfies DesktopOpenEvent)

		expect(useOpenInAppStore.getState().attention.map(each => each.id)).toEqual(["new", "mid", "old"])
		expect(toast.error).not.toHaveBeenCalled()
		expect(toast.info).not.toHaveBeenCalled()
		expect(toast.success).toHaveBeenCalledTimes(2)
	})

	it("an empty list from main (sign-out, another account) clears the page's", () => {
		loadOpenInApp()
		emit({ t: "attention", entries: [entry("a", 1)] } satisfies DesktopOpenEvent)
		emit({ t: "attention", entries: [] } satisfies DesktopOpenEvent)

		expect(useOpenInAppStore.getState().attention).toEqual([])
	})

	it("Upload to Filen sends the picked directory, the root as the account's", async () => {
		await uploadAttentionTo("id-1", { uuid: null, name: "My drive" })

		expect(bridge.openInApp.uploadTo).toHaveBeenCalledWith("id-1", { uuid: "root", ref: expect.anything() as unknown })
	})
})
