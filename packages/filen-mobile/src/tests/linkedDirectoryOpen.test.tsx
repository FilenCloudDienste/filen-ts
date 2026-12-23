// @vitest-environment happy-dom

// Opening a public directory link reads its root to check the password. Its screen shows that read: request counts
// against a real QueryClient, the real opener and the screen's own path and listing hooks.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

const h = vi.hoisted(() => ({
	params: {} as Record<string, string>,
	sdk: {
		getDirPublicLinkInfo: vi.fn(),
		listLinkedDir: vi.fn()
	},
	prompt: vi.fn(),
	alert: vi.fn()
}))

vi.mock("expo-router", () => ({
	useLocalSearchParams: () => h.params,
	useNavigation: () => ({ getId: () => "/linkedDir/[uuid]-1" }),
	useFocusEffect: (effect: () => (() => void) | undefined) => useEffect(effect, [effect])
}))
vi.mock("@filen/shared", async () => await import("@/tests/mocks/filenShared"))
vi.mock("@filen/sdk-rs", async () => ({
	...(await import("@/tests/mocks/sdkRs")),
	ErrorKind: { WrongPassword: "WrongPassword" },
	DirMeta_Tags: { Decoded: "Decoded" }
}))
vi.mock("@/lib/sdkUnwrap", () => ({
	linkedFileIntoDriveItem: vi.fn(),
	unwrapParentUuid: () => null,
	unwrapFileMeta: (file: unknown) => file,
	unwrapDirMeta: (dir: unknown) => dir,
	unwrappedFileIntoDriveItem: (file: { uuid: string }) => ({ type: "file", data: file }),
	unwrappedDirIntoDriveItem: (dir: { uuid: string }) => ({ type: "directory", data: dir })
}))
vi.mock("@/lib/auth", () => ({ default: { getSdkClients: async () => ({ authedSdkClient: h.sdk }) } }))
vi.mock("@/lib/sdkErrors", () => ({
	unwrapSdkError: (error: { sdkKind?: string }) => (error.sdkKind ? { kind: () => error.sdkKind } : null)
}))
vi.mock("@/lib/alerts", () => ({ default: { error: h.alert } }))
vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))
vi.mock("@/lib/promptFlow", () => ({ inputPrompt: h.prompt }))
vi.mock("@/lib/router", () => ({
	router: {
		push: ({ params }: { params: Record<string, string> }) => {
			h.params = params
		}
	}
}))
vi.mock("@/components/ui/fullScreenLoadingModal", async () => {
	const { run } = await import("@/tests/mocks/filenShared")

	return { runWithLoading: run }
})
vi.mock("@/features/drive/utils", () => ({
	linkPasswordState: vi.fn(),
	linkedRootOf: (info: { uuid: string }, password: string | undefined) => ({ dir: info.uuid, rootUuid: info.uuid, meta: { password } })
}))
vi.mock("@/features/drive/drivePublicLink", () => ({ enablePublicLink: vi.fn(), disablePublicLink: vi.fn(), updatePublicLink: vi.fn() }))
vi.mock("@/features/drive/driveTrash", () => ({
	deletePermanently: vi.fn(),
	trash: vi.fn(),
	restore: vi.fn(),
	emptyTrash: vi.fn(),
	restoreFileVersion: vi.fn(),
	deleteVersion: vi.fn()
}))
vi.mock("@/features/drive/driveDirectory", () => ({ createDirectory: vi.fn(), move: vi.fn() }))
vi.mock("@/features/drive/driveMetadata", () => ({ favorite: vi.fn(), rename: vi.fn(), setDirColor: vi.fn() }))
vi.mock("@/features/drive/driveShare", () => ({ shareWithFilenUser: vi.fn(), removeShare: vi.fn() }))
vi.mock("@/features/drive/store/useDriveSelect.store", () => ({ getDriveSelectSession: () => undefined }))
vi.mock("@/features/drive/clipboard", () => ({ cachedParentOf: vi.fn() }))
vi.mock("@/features/drive/socketCreateBatcher", () => ({ default: { flushNow: vi.fn() } }))
vi.mock("@/features/cameraUpload/cameraUpload", () => ({
	default: { getConfig: vi.fn() },
	useCameraUploadConfig: () => ({ config: { enabled: false, remoteDir: null } })
}))
vi.mock("@/features/cameraUpload/remoteListing", () => ({ listCameraUploadRemote: vi.fn(), remoteWalkDropsEntries: vi.fn() }))
vi.mock("@/features/copy/copyRunner", () => ({ default: { refetchOnceWritten: () => false } }))
vi.mock("@/features/offline/offline", () => ({ default: {} }))
vi.mock("@/queries/client", async () => ({
	...(await (await import("@/tests/mocks/queryClient")).createQueryClientMock({ trackServerReads: true })),
	preserveArrayIdentity: (_prev: unknown, next: unknown) => next
}))

import { renderHook, cleanup, act } from "@testing-library/react"
import { QueryClientProvider } from "@tanstack/react-query"
import { useEffect, type ReactNode } from "react"
import queryClient from "@/queries/client"
import drive from "@/features/drive/drive"
import cache from "@/lib/cache"
import useDrivePath from "@/hooks/useDrivePath"
import useDriveItemsQuery, { driveItemsQueryMarkAllStale } from "@/features/drive/queries/useDriveItems.query"
import useDriveListingGapRefetch from "@/features/drive/hooks/useDriveListingGapRefetch"
import useSocketStore from "@/stores/useSocket.store"
import type { LinkedRootDir } from "@filen/sdk-rs"

const root = { inner: { uuid: "root", meta: { tag: "Decoded", inner: [{ name: "Holidays" }] } } } as unknown as LinkedRootDir

async function open(password?: string): Promise<void> {
	await drive.openLinkedDirectory({ linkUuid: "link", linkKey: "key", root, ...(password !== undefined ? { password } : {}) })
}

const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>

async function mountScreen() {
	const screen = renderHook(
		() => {
			const path = useDrivePath()
			const query = useDriveItemsQuery({ path })

			useDriveListingGapRefetch(path, path.type !== null)

			return query
		},
		{ wrapper }
	)

	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, 10))
	})

	return screen
}

function requests(): [info: number, listings: number] {
	return [h.sdk.getDirPublicLinkInfo.mock.calls.length, h.sdk.listLinkedDir.mock.calls.length]
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000_000_000 })
	vi.clearAllMocks()
	queryClient.clear()
	cache.clear()
	h.params = {}
	useSocketStore.setState({ state: "connected", connectedAt: Date.now() - 60_000, disconnectedAt: 0 })
	h.sdk.getDirPublicLinkInfo.mockResolvedValue({ uuid: "root" })
	h.sdk.listLinkedDir.mockImplementation(async () => ({ dirs: [{ inner: { uuid: "sub" } }], files: [{ uuid: "file" }] }))
})

afterEach(() => {
	cleanup()
	vi.useRealTimers()
})

describe("opening a public directory link", () => {
	it("shows the listing it was opened with, read once", async () => {
		await open()

		const { result } = await mountScreen()

		expect(result.current.data?.map(item => item.data.uuid)).toEqual(["sub", "file"])
		expect(result.current.isFetching).toBe(false)
		expect(requests()).toEqual([1, 1])
		expect(cache.uuidToAnyDriveItem.has("file")).toBe(true)

		await act(async () => {
			await result.current.refetch()
		})

		expect(requests()).toEqual([2, 2])
	})

	it("reads again on a later mount, and on one after the listing was invalidated", async () => {
		await open()
		vi.setSystemTime(Date.now() + 60_000)

		const { unmount } = await mountScreen()

		expect(requests()).toEqual([2, 2])
		unmount()

		await open()
		driveItemsQueryMarkAllStale()
		await mountScreen()

		expect(requests()).toEqual([4, 4])
	})

	it("reads again after a clock set back", async () => {
		await open()
		vi.setSystemTime(Date.now() - 60_000)
		await mountScreen()

		expect(requests()).toEqual([2, 2])
	})

	it("reads a listing restored from an earlier launch", async () => {
		await open()

		const { queryKey } = queryClient.getQueryCache().getAll()[0] ?? {}

		queryClient.clear()
		queryClient.setQueryData(queryKey ?? [], [], { updatedAt: Date.now() - 86_400_000 })
		await mountScreen()

		expect(requests()).toEqual([2, 2])
	})

	it.each([
		["while the link was opened", async () => {
			h.sdk.listLinkedDir.mockImplementationOnce(async () => {
				vi.setSystemTime(Date.now() + 1000)
				useSocketStore.getState().setState("disconnected")
				vi.setSystemTime(Date.now() + 20_000)
				useSocketStore.getState().setState("connected")

				return { dirs: [], files: [] }
			})
			await open()
			await mountScreen()
		}],
		["on its screen", async () => {
			await open()
			await mountScreen()
			vi.setSystemTime(Date.now() + 1000)

			await act(async () => {
				useSocketStore.getState().setState("disconnected")
				vi.setSystemTime(Date.now() + 1000)
				useSocketStore.getState().setState("connected")
				await new Promise(resolve => setTimeout(resolve, 10))
			})
		}]
	])("reads again after the socket was down %s", async (_name, happen) => {
		await happen()

		expect(requests()).toEqual([2, 2])
	})

	it("asks for the password once and keeps nothing of the failed try", async () => {
		h.sdk.listLinkedDir.mockRejectedValueOnce({ sdkKind: "WrongPassword" })
		h.prompt.mockImplementation(async () => {
			expect(queryClient.getQueryCache().getAll()).toEqual([])

			return "secret"
		})

		await open()

		expect(h.prompt).toHaveBeenCalledTimes(1)

		const { result } = await mountScreen()

		expect(result.current.data).toHaveLength(2)
		expect(requests()).toEqual([2, 2])
	})

	it("opens nothing with a wrong password", async () => {
		h.sdk.listLinkedDir.mockRejectedValue({ sdkKind: "WrongPassword" })

		await open("wrong")

		expect(h.alert).toHaveBeenCalledTimes(1)
		expect(h.params).toEqual({})
		expect(queryClient.getQueryCache().getAll()).toEqual([])
	})
})
