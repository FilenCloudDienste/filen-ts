// @vitest-environment happy-dom

// The versions screen judges what is an old version against the file it was opened for. Once that file is no
// longer the current one it must not delete what it lists: a restored version is the live file.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

type Button = { id: string; title?: string; onPress?: () => unknown; buttons?: Button[] }
type RowProps = { title: string; selectable?: boolean; selected?: boolean; onPress?: () => void; trailing: ReactElement<{ buttons: Button[] }> }
type HeaderProps = { title: string; rightItems?: { buttons?: Button[]; props?: { onPress: () => unknown } }[] }

const mocks = vi.hoisted(() => ({
	sdk: { listFileVersions: vi.fn(), restoreFileVersion: vi.fn(), deleteFileVersion: vi.fn() },
	dismiss: vi.fn(),
	confirm: vi.fn(),
	alert: vi.fn(),
	params: {} as Record<string, string>,
	rows: new Map<string, unknown>(),
	header: null as unknown
}))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))
vi.mock("react-i18next", () => ({
	useTranslation: () => ({ t: (key: string, options?: { count?: number }) => (options?.count === undefined ? key : `${key}:${options.count}`) })
}))
vi.mock("@/lib/alerts", () => ({ default: { error: mocks.alert } }))
vi.mock("@/lib/promptFlow", () => ({ confirmPrompt: mocks.confirm }))
vi.mock("@/lib/router", () => ({ goBackIfPossible: mocks.dismiss }))
vi.mock("@/components/ui/fullScreenLoadingModal", async () => {
	const { run } = await import("@filen/shared")

	return { runWithLoading: run }
})
vi.mock("@filen/sdk-rs", async () => await import("@/tests/mocks/sdkRs"))
vi.mock("@/queries/client", async () => await (await import("@/tests/mocks/queryClient")).createQueryClientMock({ trackServerReads: true }))
vi.mock("@/lib/auth", () => ({ default: { getSdkClients: async () => ({ authedSdkClient: mocks.sdk }) } }))
vi.mock("@/lib/cache", () => ({ default: { rootUuid: "root", fileUuidToNormalFile: new Map([["head", {}]]), cacheNewFile: vi.fn() } }))
vi.mock("@/lib/sdkUnwrap", () => ({
	unwrapParentUuid: () => null,
	unwrapFileMeta: (file: unknown) => file,
	unwrappedFileIntoDriveItem: (data: unknown) => ({ type: "file", data })
}))
vi.mock("@/features/drive/queries/useDriveItems.query", () => ({}))
vi.mock("@/features/drive/queries/useDirectorySize.query", () => ({ markDirectorySizesStale: vi.fn() }))
vi.mock("@/features/drive/socketCreateBatcher", () => ({ default: { flushNow: vi.fn() } }))
vi.mock("@/features/drive/drive", async () => {
	const { restoreFileVersion, deleteVersion } = await import("@/features/drive/driveTrash")

	return { default: { restoreFileVersion, deleteVersion } }
})
vi.mock("@/lib/serializer", () => ({ deserializeRouteParam: (param?: string) => (param ? JSON.parse(param) : null) }))
vi.mock("@/lib/time", () => ({ simpleDate: (timestamp: number) => `v${timestamp}` }))
vi.mock("@/stores/useApp.store", () => ({ default: { getState: () => ({ pathname: "/fileVersions" }) } }))
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }))
vi.mock("expo-router", async () => {
	const { useEffect } = await import("react")

	return { useLocalSearchParams: () => mocks.params, useFocusEffect: (effect: () => undefined | (() => void)) => useEffect(effect, [effect]) }
})
vi.mock("@/hooks/useDismissStack", () => ({ default: () => mocks.dismiss }))
vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: () => ({ color: "#000" }) }))
vi.mock("@/hooks/useIsOnline", () => ({ default: () => true }))
vi.mock("@/components/ui/safeAreaView", () => ({ ScreenBody: ({ children }: { children?: ReactNode }) => children }))
vi.mock("@/components/ui/listEmpty", () => ({ default: () => null, LoadErrorEmpty: () => null }))
vi.mock("@/components/ui/ellipsisMenuTrigger", () => ({ default: () => null }))
vi.mock("@/components/ui/menu", () => ({ default: () => null }))
vi.mock("@/components/ui/selectAllMenuButton", () => ({
	selectAllMenuButton: ({ allSelected }: { allSelected: boolean }) => ({ id: "selectAll", title: String(allSelected) })
}))
vi.mock("@/components/ui/settingsHeader", () => ({
	default: (props: HeaderProps) => {
		mocks.header = props

		return null
	}
}))
vi.mock("@/components/ui/listRow", () => ({
	default: (props: RowProps) => {
		mocks.rows.set(props.title, props)

		return `[${props.title}]`
	}
}))
vi.mock("@/components/ui/virtualList", () => ({
	default: ({ data, renderItem, keyExtractor }: ListProps) =>
		data.map(item => createElement(Fragment, { key: keyExtractor(item) }, renderItem({ item })))
}))

import { act, cleanup, render, waitFor } from "@testing-library/react"
import { QueryClientProvider } from "@tanstack/react-query"
import { createElement, Fragment, type ReactElement, type ReactNode } from "react"
import queryClient from "@/queries/client"
import events from "@/lib/events"
import useSocketStore from "@/stores/useSocket.store"
import useFileVersionsStore from "@/features/drive/store/useFileVersions.store"
import FileVersions from "@/features/drive/screens/fileVersions"
import { BASE_QUERY_KEY } from "@/features/drive/queries/useDriveItemVersions.query"
import type { DriveItem } from "@/types"

type Version = { uuid: string; timestamp: number; size: number }
type ListProps = { data: Version[]; renderItem: (info: { item: Version }) => ReactNode; keyExtractor: (item: Version) => string }

const V1 = { uuid: "v1", timestamp: 1, size: 1 }
const V2 = { uuid: "v2", timestamp: 2, size: 1 }

function fileItem(uuid: string, stableUuid = "lineage"): DriveItem {
	return { type: "file", data: { uuid, stableUuid, parent: null } } as unknown as DriveItem
}

function row(version: Version): RowProps {
	return mocks.rows.get(`v${version.timestamp}`) as RowProps
}

async function tap(version: Version, id: string): Promise<void> {
	await act(async () => {
		await row(version).trailing.props.buttons.find(button => button.id === id)?.onPress?.()
	})
}

function header(): HeaderProps {
	return mocks.header as HeaderProps
}

async function deleteSelected(): Promise<void> {
	await act(async () => {
		await header()
			.rightItems?.[0]?.buttons?.find(button => button.id === "bulkDelete")
			?.onPress?.()
	})
}

async function open(): Promise<HTMLElement> {
	mocks.params = { item: JSON.stringify(fileItem("head")) }

	const { container } = render(createElement(QueryClientProvider, { client: queryClient }, createElement(FileVersions)))

	await waitFor(() => expect(container.textContent).toBe("[v1][v2]"))

	return container
}

async function deleteAll(): Promise<void> {
	await act(async () => {
		await header().rightItems?.[0]?.props?.onPress()
	})
}

const HEAD = { uuid: "head", timestamp: 3, size: 1 }

async function disconnect(): Promise<void> {
	await act(async () => useSocketStore.getState().setState("disconnected"))
}

// Later than every read so far.
async function reconnect(): Promise<void> {
	await new Promise(resolve => setTimeout(resolve, 5))
	await act(async () => useSocketStore.getState().setState("connected"))
}

function deleted(): string[] {
	return mocks.sdk.deleteFileVersion.mock.calls.map(([version]) => (version as Version).uuid)
}

beforeEach(() => {
	vi.clearAllMocks()
	queryClient.clear()
	mocks.rows.clear()
	useSocketStore.setState({ state: "connected", connectedAt: 1, disconnectedAt: 0 })
	useFileVersionsStore.getState().clearSelectedVersions()
	mocks.confirm.mockResolvedValue(true)
	mocks.sdk.listFileVersions.mockResolvedValue([HEAD, V1, V2])
	mocks.sdk.deleteFileVersion.mockResolvedValue(undefined)
	mocks.sdk.restoreFileVersion.mockImplementation(async (_file: unknown, version: Version) => ({
		uuid: version.uuid,
		stableUuid: "lineage",
		parent: null,
		region: "r"
	}))
})

afterEach(() => {
	cleanup()
})

describe("file versions screen", () => {
	it("a row takes a press only while versions are selected", async () => {
		await open()

		expect(row(V1).onPress).toBeUndefined()

		await tap(V1, "select")

		expect(header().title).toBe("selected:1")
		expect(row(V2)).toMatchObject({ selectable: true, selected: false })

		act(() => row(V2).onPress?.())

		expect(header().title).toBe("selected:2")
	})

	it("counts and deletes only listed versions", async () => {
		await open()
		act(() => useFileVersionsStore.getState().setSelectedVersions([V1, { ...V2, uuid: "gone" }] as never))

		expect(header().title).toBe("selected:1")
		expect(header().rightItems?.[0]?.buttons?.find(button => button.id === "selectAll")?.title).toBe("false")

		await deleteSelected()

		expect(deleted()).toEqual(["v1"])
	})

	it("shows no selection when nothing selected is listed", async () => {
		await open()
		act(() => useFileVersionsStore.getState().setSelectedVersions([{ ...V2, uuid: "gone" }] as never))

		expect(header().title).toBe("file_versions")
		expect(row(V1).selectable).toBe(false)
	})

	it("closes once after a restore, whose own event arrives before the reply", async () => {
		await open()
		await tap(V1, "select")
		mocks.sdk.restoreFileVersion.mockImplementation(async () => {
			events.emit("driveFileRevised", { item: fileItem("v1"), previousUuid: "head" })

			return { uuid: "v1", stableUuid: "lineage", parent: null, region: "r" }
		})

		await tap(V1, "restore")

		expect(mocks.dismiss).toHaveBeenCalledTimes(1)
		expect(useFileVersionsStore.getState().selectedVersions).toEqual([])
	})

	it("closes after a restore without its event, and stays open when the restore fails", async () => {
		await open()
		mocks.sdk.restoreFileVersion.mockRejectedValueOnce(new Error("offline"))
		await tap(V1, "restore")

		expect(mocks.dismiss).not.toHaveBeenCalled()
		expect(mocks.alert).toHaveBeenCalledTimes(1)

		await tap(V1, "restore")

		expect(mocks.dismiss).toHaveBeenCalledTimes(1)
	})

	it.each([
		["restored elsewhere", () => events.emit("driveFileRevised", { item: fileItem("v1", "other"), previousUuid: "head" })],
		["edited elsewhere", () => events.emit("driveFileRevised", { item: fileItem("new") })],
		["trashed elsewhere", () => events.emit("driveFileGone", { uuid: "head", reason: "trashed" })]
	])("closes when the file is %s", async (_name, happen) => {
		await open()
		act(() => void happen())

		expect(mocks.dismiss).toHaveBeenCalledTimes(1)
	})

	it("stays open for another file, a rename, and the event of a version deleted here", async () => {
		await open()
		act(() => {
			events.emit("driveFileRevised", { item: fileItem("x2", "x"), previousUuid: "x1" })
			events.emit("driveItemUpdated", { item: fileItem("head"), previousUuid: "head" })
			events.emit("driveFileGone", { uuid: "v1", reason: "deleted", stableUuid: "lineage" })
		})

		expect(mocks.dismiss).not.toHaveBeenCalled()
	})

	it("a delete being confirmed while a version is restored elsewhere spares that version, now the live file", async () => {
		await open()
		await tap(V1, "select")
		await tap(V2, "select")
		mocks.confirm.mockImplementationOnce(async () => {
			events.emit("driveFileRevised", { item: fileItem("v1"), previousUuid: "head" })

			return true
		})

		await deleteSelected()

		expect(deleted()).toEqual(["v2"])
		expect(mocks.alert).toHaveBeenCalledTimes(1)
	})

	it("reads the versions again after the socket was down: a restore meanwhile leaves nothing to delete", async () => {
		const container = await open()

		mocks.sdk.listFileVersions.mockResolvedValue([{ uuid: "head", timestamp: 3, size: 1 }])

		await act(async () => {
			useSocketStore.getState().setState("disconnected")
			useSocketStore.setState({ state: "connected", connectedAt: Date.now() + 60_000 })
		})

		await waitFor(() => expect(container.textContent).toBe(""))
		expect(mocks.sdk.listFileVersions).toHaveBeenCalledTimes(2)
	})
})

// A restore the socket could not tell of leaves the live file in the list on screen.
describe("deleting versions of a list the socket may have left behind", () => {
	it("costs no read while the socket has been up since the list was read", async () => {
		await open()
		await deleteAll()

		expect(deleted()).toEqual(["v1", "v2"])
		expect(mocks.sdk.listFileVersions).toHaveBeenCalledTimes(1)
	})

	it("reads the list once for all of them while the socket is down, and spares a version restored meanwhile", async () => {
		await open()
		await disconnect()
		mocks.sdk.listFileVersions.mockResolvedValue([HEAD])
		await deleteAll()

		expect(deleted()).toEqual([])
		expect(mocks.alert).toHaveBeenCalledExactlyOnceWith(new Error("remote_change_title"))
		expect(mocks.sdk.listFileVersions).toHaveBeenCalledTimes(2)
	})

	it("deletes what the list still has while the socket is down", async () => {
		await open()
		await disconnect()
		await deleteAll()

		expect(deleted()).toEqual(["v1", "v2"])
		expect(mocks.sdk.listFileVersions).toHaveBeenCalledTimes(2)
	})

	it("reads the list again when the read after the reconnect failed, and deletes nothing if that fails too", async () => {
		await open()
		mocks.sdk.listFileVersions.mockRejectedValue(new Error("offline"))
		await disconnect()
		await reconnect()
		await waitFor(() => expect(mocks.sdk.listFileVersions).toHaveBeenCalledTimes(2))
		await deleteAll()

		expect(deleted()).toEqual([])
		expect(mocks.alert).toHaveBeenCalledExactlyOnceWith(new Error("offline"))

		mocks.sdk.listFileVersions.mockResolvedValue([HEAD, V2])
		await deleteAll()

		expect(deleted()).toEqual(["v2"])
	})

	it("waits for the read after the reconnect, and keeps what is restored during it", async () => {
		await open()

		const read = Promise.withResolvers<Version[]>()

		mocks.sdk.listFileVersions.mockReturnValue(read.promise)
		await disconnect()
		await reconnect()

		let settled: Promise<void> | undefined

		await act(async () => {
			settled = Promise.resolve(header().rightItems?.[0]?.props?.onPress()).then(() => {})
		})

		expect(deleted()).toEqual([])

		await act(async () => {
			events.emit("driveFileRevised", { item: fileItem("v1"), previousUuid: "head" })
			// Taken before the restore.
			read.resolve([HEAD, V1, V2])
			await settled
		})

		expect(deleted()).toEqual(["v2"])
		expect(mocks.sdk.listFileVersions).toHaveBeenCalledTimes(2)
	})

	it("reads the list again when the socket connects during a read begun while it was down", async () => {
		await open()

		const read = Promise.withResolvers<Version[]>()

		await disconnect()
		// In the same millisecond the reconnect would read again by itself.
		await new Promise(resolve => setTimeout(resolve, 5))
		mocks.sdk.listFileVersions.mockReturnValue(read.promise)

		let settled: Promise<void> | undefined

		await act(async () => {
			settled = Promise.resolve(header().rightItems?.[0]?.props?.onPress()).then(() => {})
		})

		mocks.sdk.listFileVersions.mockResolvedValue([HEAD, V2])
		await reconnect()
		await act(async () => {
			read.resolve([HEAD, V1, V2])
			await settled
		})

		expect(deleted()).toEqual(["v2"])
		expect(mocks.sdk.listFileVersions).toHaveBeenCalledTimes(3)
	})

	it("replaces a read begun before the socket went down, once", async () => {
		queryClient.setQueryData([BASE_QUERY_KEY, { uuid: "head" }], [HEAD, V1, V2])
		mocks.sdk.listFileVersions.mockReturnValue(new Promise(() => {}))
		await open()
		await disconnect()
		mocks.sdk.listFileVersions.mockResolvedValue([HEAD, V2])
		await deleteAll()

		expect(deleted()).toEqual(["v2"])
		expect(mocks.sdk.listFileVersions).toHaveBeenCalledTimes(2)
	})

	it("reads the list again after a drive event the socket could not read, and spares a version it restored", async () => {
		const container = await open()

		mocks.sdk.listFileVersions.mockResolvedValue([HEAD, V2])

		await act(async () => {
			events.emit("driveChangesMissed")
			await header().rightItems?.[0]?.props?.onPress()
		})

		expect(deleted()).toEqual(["v2"])
		await waitFor(() => expect(container.textContent).not.toContain("v1"))
	})

	it("reads the list again on screen after a drive event the socket could not read", async () => {
		const container = await open()

		mocks.sdk.listFileVersions.mockResolvedValue([HEAD, V2])
		act(() => events.emit("driveChangesMissed"))

		await waitFor(() => expect(container.textContent).toBe("[v2]"))
		expect(mocks.sdk.listFileVersions).toHaveBeenCalledTimes(2)
	})
})
