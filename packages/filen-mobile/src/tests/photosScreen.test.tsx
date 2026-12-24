// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

const m = vi.hoisted(() => ({
	focused: true,
	listPhotos: vi.fn(),
	gapRefetchEnabled: vi.fn(),
	openPreview: vi.fn(),
	cellStates: new Map<string | undefined, unknown>(),
	list: null as ListProps | null
}))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@filen/shared", () => ({ cn: (...classes: unknown[]) => classes.filter(c => typeof c === "string").join(" "), run: vi.fn() }))
vi.mock("react-native", async () => ({ ...(await import("@/tests/mocks/reactNative")), ActivityIndicator: () => null }))
vi.mock("expo-router", () => ({
	useIsFocused: () => m.focused,
	useFocusEffect: (effect: () => void | (() => void)) => {
		const { focused } = m

		useEffect(() => (focused ? effect() : undefined), [focused, effect])
	}
}))
vi.mock("expo-router/react-navigation", () => ({ useHeaderHeight: () => 0 }))
vi.mock("@/lib/router", () => ({ router: { push: vi.fn() } }))
vi.mock("@/lib/time", () => ({ simpleDateNoTime: (date: Date) => date.toISOString().slice(0, 10) }))
vi.mock("@/lib/sort", () => ({
	itemSorter: { sortItems: (items: unknown[]) => items },
	captureTimestamp: (item: { capturedAt: number }) => item.capturedAt
}))
vi.mock("@/lib/decryption", () => ({
	driveItemDisplayName: (item: { data: { undecryptable?: boolean; uuid: string } }) =>
		item.data.undecryptable ? `cannot_decrypt_${item.data.uuid}` : `${item.data.uuid}.jpg`
}))
vi.mock("@/lib/previewType", () => ({ getDriveItemPreviewType: () => "image" }))

vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: () => ({ color: "#000" }) }))
vi.mock("@/hooks/useViewLayout", () => ({ default: () => ({ layout: { width: 300 }, onLayout: () => {} }) }))
vi.mock("@/hooks/useDrivePath", () => ({ default: () => PHOTOS_PATH }))
vi.mock("@/hooks/useFileKindVerdict", () => ({ default: () => undefined, useFileKindVerdicts: () => NO_VERDICTS }))
vi.mock("@/stores/useDrivePreview.store", () => ({ default: { getState: () => ({ open: m.openPreview }) } }))

vi.mock("@/components/ui/view", () => ({
	default: ({ children }: Children) => <div>{children}</div>,
	CrossGlassContainerView: ({ children }: Children) => <div data-testid="pill">{children}</div>
}))
vi.mock("@/components/ui/text", () => ({ default: ({ children }: Children) => <span>{children}</span> }))
vi.mock("@/components/ui/safeAreaView", () => ({ default: ({ children }: Children) => <div>{children}</div> }))
vi.mock("@/components/ui/button", () => ({ default: () => null }))
vi.mock("@/components/ui/listEmpty", () => ({ default: ({ title }: { title: string }) => title, LoadErrorEmpty: () => null }))
vi.mock("@expo/vector-icons/Ionicons", () => ({ default: () => null }))
vi.mock("@/components/ui/pressables", () => ({
	PressableOpacity: ({ children, onPress, accessibilityRole, accessibilityLabel, accessibilityState }: PressableProps) => {
		m.cellStates.set(accessibilityLabel, accessibilityState)

		return (
			<div
				role={accessibilityRole}
				aria-label={accessibilityLabel}
				aria-selected={accessibilityState?.selected}
				onClick={onPress}
			>
				{children}
			</div>
		)
	}
}))
vi.mock("@/components/ui/virtualList", () => ({
	default: (props: ListProps) => {
		useEffect(() => {
			m.list = props
		})

		if (props.loading) {
			return "spinner"
		}

		return props.data.length > 0
			? props.data.map((item, index) => (
					<Fragment key={props.keyExtractor(item)}>{props.renderItem({ item, index, target: "Cell" })}</Fragment>
				))
			: props.emptyComponent()
	}
}))

vi.mock("@/features/drive/store/useDrive.store", async () => {
	const { create } = await import("zustand")

	return {
		default: create(() => ({
			selectedItems: [] as TestPhoto[],
			clearSelectedItems: () => {},
			toggleSelectedItem: () => {}
		})),
		isUuidSelected: (items: TestPhoto[], uuid: string) => items.some(item => item.data.uuid === uuid)
	}
})
vi.mock("@/features/drive/hooks/useDriveListingGapRefetch", () => ({
	default: (_path: unknown, enabled: boolean) => m.gapRefetchEnabled(enabled)
}))
vi.mock("@/features/drive/queries/useDriveItems.query", () => ({
	default: (_params: unknown, options: { enabled: boolean }) =>
		useQuery({ queryKey: ["photos"], queryFn: () => m.listPhotos(), refetchOnMount: "always", ...options })
}))
vi.mock("@/features/drive/components/item/menu", () => ({ default: ({ children }: Children) => <div>{children}</div> }))
vi.mock("@/features/drive/components/item/thumbnail", () => ({ default: () => null }))
vi.mock("@/features/drive/components/item/indicators", () => ({ IndicatorBadge: () => null }))
vi.mock("@/features/offline/hooks/useIsItemStoredOffline", () => ({ default: () => false }))
vi.mock("@/features/cameraUpload/cameraUpload", () => ({
	default: { sync: vi.fn() },
	useCameraUploadConfig: () => ({ config: { enabled: true, remoteDir: {}, onlyWhileCharging: false } })
}))
vi.mock("@/features/cameraUpload/remoteListing", () => ({ remoteListingPosition: () => 0 }))
vi.mock("@/features/cameraUpload/queries/useCameraUploadDestination.query", () => ({
	useCameraUploadDestination: () => ({ usable: true, loading: false })
}))
vi.mock("@/features/photos/photosGridTiles", () => ({ usePhotosGridTiles: () => [3], clampPhotosGridTiles: (tiles: number) => tiles }))
vi.mock("@/features/photos/utils", () => ({ holdsAnyOf: () => false, isPhotoGridItem: () => true }))
vi.mock("@/features/photos/components/photosHeader", () => ({ default: () => null }))
vi.mock("@/features/photos/components/waitingForPower", () => ({ default: () => null }))

import { Fragment, useEffect, type ReactNode } from "react"
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query"
import useDriveStore from "@/features/drive/store/useDrive.store"
import type { DriveItem } from "@/types"
import Photos from "@/features/photos/screens/photos"

type Children = { children?: ReactNode }

type PressableProps = Children & {
	onPress?: () => void
	accessibilityRole?: string
	accessibilityLabel?: string
	accessibilityState?: { selected?: boolean }
}

type TestPhoto = { type: "file"; capturedAt: number; data: { uuid: string; undecryptable?: boolean } }

type ListProps = {
	data: TestPhoto[]
	loading: boolean
	keyExtractor: (item: TestPhoto) => string
	renderItem: (info: { item: TestPhoto; index: number; target: string }) => ReactNode
	emptyComponent: () => ReactNode
	onViewableItemsChanged: (info: { viewableItems: { item: TestPhoto; index: number | null }[] }) => void
}

const PHOTOS_PATH = { type: "photos", uuid: null }
const NO_VERDICTS = new Map()

function photo(uuid: string, day: string): TestPhoto {
	return { type: "file", capturedAt: Date.parse(day), data: { uuid } }
}

const today = photo("today", "2026-05-03")
const yesterday = photo("yesterday", "2026-05-02")
const older = photo("older", "2026-05-01")

let client: QueryClient

function mount() {
	const screen = () => (
		<QueryClientProvider client={client}>
			<Photos />
		</QueryClientProvider>
	)
	const view = render(screen())

	return {
		...view,
		setFocused: (focused: boolean) => {
			m.focused = focused
			view.rerender(screen())
		},
		pill: () => view.queryByTestId("pill")?.textContent
	}
}

// FlashList reports only when the set of viewable indices changes.
function reportViewable(...indices: number[]): void {
	act(() => {
		m.list?.onViewableItemsChanged({
			viewableItems: indices.flatMap(index => {
				const item = m.list?.data[index]

				return item ? [{ item, index }] : []
			})
		})
	})
}

async function setListing(items: TestPhoto[]): Promise<void> {
	await act(async () => {
		client.setQueryData(["photos"], items)
		await Promise.resolve()
	})
	await waitFor(() => expect(m.list?.data).toEqual(items))
}

beforeEach(() => {
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
	m.focused = true
	m.list = null
	m.listPhotos.mockReset().mockResolvedValue([yesterday, older])
	m.gapRefetchEnabled.mockReset()
	m.openPreview.mockReset()
	useDriveStore.setState({ selectedItems: [] })
})

afterEach(() => {
	cleanup()
	client.clear()
})

describe("the listing of a tab that is mounted but hidden", () => {
	it("is read once, when the tab is first focused", async () => {
		m.focused = false
		client.setQueryData(["photos"], [older])

		const { setFocused } = mount()

		await act(async () => {
			await new Promise(resolve => setTimeout(resolve, 0))
		})

		expect(m.listPhotos).not.toHaveBeenCalled()
		expect(m.gapRefetchEnabled).not.toHaveBeenCalledWith(true)

		setFocused(true)

		await waitFor(() => expect(m.list?.data).toEqual([yesterday, older]))
		expect(m.gapRefetchEnabled).toHaveBeenLastCalledWith(true)

		setFocused(false)

		expect(m.gapRefetchEnabled).toHaveBeenLastCalledWith(true)

		setFocused(true)

		await act(async () => {
			await new Promise(resolve => setTimeout(resolve, 0))
		})

		expect(m.listPhotos).toHaveBeenCalledOnce()
	})
})

describe("the date pill", () => {
	it("follows the first visible photo", async () => {
		const { pill } = mount()

		await waitFor(() => expect(m.list?.data).toHaveLength(2))
		expect(pill()).toBeUndefined()

		reportViewable(0, 1)
		expect(pill()).toBe("2026-05-02")

		reportViewable(1)
		expect(pill()).toBe("2026-05-01")
	})

	it("shows the date of a photo added at the top, which changes no visible index", async () => {
		const { pill } = mount()

		await waitFor(() => expect(m.list?.data).toHaveLength(2))
		reportViewable(0, 1)
		await setListing([today, yesterday, older])

		expect(pill()).toBe("2026-05-03")
	})

	it("is gone once the grid is empty", async () => {
		const { pill } = mount()

		await waitFor(() => expect(m.list?.data).toHaveLength(2))
		reportViewable(0, 1)
		await setListing([])
		reportViewable()

		expect(pill()).toBeUndefined()
	})

	it("stays while no photo is fully visible", async () => {
		const { pill } = mount()

		await waitFor(() => expect(m.list?.data).toHaveLength(2))
		reportViewable(1)
		reportViewable()

		expect(pill()).toBe("2026-05-01")
	})

	it("is still there when the tab is focused again", async () => {
		const { pill, setFocused } = mount()

		await waitFor(() => expect(m.list?.data).toHaveLength(2))
		reportViewable(0, 1)
		setFocused(false)
		setFocused(true)

		expect(pill()).toBe("2026-05-02")
	})

	it("shows a photo dated at the epoch", async () => {
		m.listPhotos.mockResolvedValue([photo("epoch", "1970-01-01")])

		const { pill } = mount()

		await waitFor(() => expect(m.list?.data).toHaveLength(1))
		reportViewable(0)

		expect(pill()).toBe("1970-01-01")
	})
})

describe("a photo cell", () => {
	it("opens the preview over the current grid", async () => {
		const { getByRole } = mount()

		await waitFor(() => expect(m.list?.data).toHaveLength(2))
		await setListing([today, yesterday, older])
		fireEvent.click(getByRole("button", { name: "older.jpg" }))

		expect(m.openPreview).toHaveBeenCalledWith({
			initialItem: { type: "drive", data: { item: older, drivePath: PHOTOS_PATH } },
			items: [today, yesterday, older].map(data => ({ type: "drive", data }))
		})
	})

	it("is named after its photo and says whether it is selected only while selecting", async () => {
		const { getByRole } = mount()

		await waitFor(() => expect(m.list?.data).toHaveLength(2))

		const cell = (name: string) => getByRole("button", { name }).getAttribute("aria-selected")

		expect([cell("yesterday.jpg"), cell("older.jpg")]).toEqual([null, null])

		act(() => useDriveStore.setState({ selectedItems: [yesterday as unknown as DriveItem] }))

		expect([cell("yesterday.jpg"), cell("older.jpg")]).toEqual(["true", "false"])

		act(() => useDriveStore.setState({ selectedItems: [] }))

		// Android keeps the last state when the prop is gone.
		expect(m.cellStates.get("yesterday.jpg")).toEqual({})
	})
})
