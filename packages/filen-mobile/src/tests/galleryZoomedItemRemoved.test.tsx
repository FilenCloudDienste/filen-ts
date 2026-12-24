// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { act, cleanup, render } from "@testing-library/react"
import type { GalleryItemTagged } from "@/components/drivePreview/gallery"

type ListProps = {
	scrollEnabled: boolean
	renderItem: (info: { item: GalleryItemTagged; index: number }) => {
		props: { galleryZoomScale: { value: number }; onZoomChange: (zoom: number) => void }
	}
}

const h = vi.hoisted(() => ({
	list: null as unknown,
	bars: null as unknown,
	gesture: null as unknown,
	focused: true,
	unlock: vi.fn(async () => {}),
	lock: vi.fn(async () => {})
}))

vi.mock("react-native", () => ({
	Platform: { OS: "android" },
	StyleSheet: { absoluteFill: {} },
	useWindowDimensions: () => ({ width: 320, height: 640 })
}))
vi.mock("react-native-svg", () => ({
	default: () => null,
	Defs: () => null,
	LinearGradient: () => null,
	Rect: () => null,
	Stop: () => null
}))
vi.mock("react-native-edge-to-edge", () => ({
	SystemBars: (props: unknown) => {
		h.bars = props

		return null
	}
}))
vi.mock("react-native-gesture-handler", () => ({
	GestureDetector: ({ gesture, children }: { gesture: unknown; children: React.ReactNode }) => {
		h.gesture = gesture

		return children
	},
	GestureStateManager: {},
	usePanGesture: (config: unknown) => config
}))
vi.mock("react-native-reanimated", async () => {
	const { useState } = await import("react")

	return {
		useSharedValue: (value: unknown) => useState(() => ({ value, get: () => value }))[0],
		useAnimatedStyle: () => ({}),
		withSpring: (value: unknown) => value,
		interpolate: () => 1,
		Extrapolation: { CLAMP: "clamp" }
	}
})
vi.mock("react-native-worklets", () => ({ scheduleOnRN: vi.fn() }))
vi.mock("expo-router", () => ({ useNavigation: () => ({}), useIsFocused: () => h.focused }))
vi.mock("expo-screen-orientation", () => ({
	Orientation: { PORTRAIT_UP: 1, PORTRAIT_DOWN: 2, LANDSCAPE_LEFT: 3, LANDSCAPE_RIGHT: 4 },
	OrientationLock: { PORTRAIT_UP: 3, PORTRAIT_DOWN: 4, LANDSCAPE_LEFT: 6, LANDSCAPE_RIGHT: 7 },
	getOrientationAsync: async () => 1,
	lockAsync: h.lock,
	unlockAsync: h.unlock
}))
vi.mock("@shopify/flash-list", () => ({
	FlashList: (props: unknown) => {
		h.list = props

		return null
	}
}))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/router", () => ({ router: { canGoBack: () => true, back: vi.fn(), push: vi.fn() } }))
vi.mock("@/lib/fileKindVerdicts", () => ({ default: { get: () => undefined } }))
vi.mock("@/lib/previewType", () => ({
	getPreviewType: (name: string) => (name.endsWith(".zip") || name.endsWith(".m2ts") ? "unknown" : "image"),
	isImagePreviewType: (type: string) => type === "image",
	isUncheckedTransportStream: (name: string) => name.endsWith(".m2ts")
}))
vi.mock("@/features/drive/driveSelectors", () => ({ isFileItem: () => true }))
vi.mock("@/components/ui/view", () => ({ default: ({ children }: { children?: React.ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/ui/animated", () => ({ AnimatedView: ({ children }: { children?: React.ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/ui/listEmpty", () => ({ default: () => null }))
vi.mock("@/components/ui/button", () => ({ default: () => null }))
vi.mock("@/components/drivePreview/header", () => ({ default: () => null }))
vi.mock("@/components/drivePreview/galleryItem", () => ({ default: () => null }))
vi.mock("@/components/drivePreview/remoteFileState", () => ({ endPreviewNotices: vi.fn() }))
vi.mock("@/components/drivePreview/galleryVideoPlayers", () => ({ default: { pauseAllExcept: vi.fn(), releaseAll: vi.fn() } }))

import Gallery from "@/components/drivePreview/gallery"
import useDrivePreviewStore from "@/stores/useDrivePreview.store"
import useAppStore from "@/stores/useApp.store"
import events from "@/lib/events"

const photo = (uuid: string) => ({ type: "drive", data: { type: "file", data: { uuid, size: 1n } } }) as unknown as GalleryItemTagged

function list(): ListProps {
	return h.list as ListProps
}

function pageProps() {
	return list().renderItem({ item: photo("b"), index: 1 }).props
}

function zoomIn() {
	act(() => {
		pageProps().galleryZoomScale.value = 2
		pageProps().onZoomChange(2)
	})
}

beforeEach(() => {
	h.focused = true
	h.unlock.mockClear()
	useAppStore.setState({ biometricUnlocked: true })
	useDrivePreviewStore.setState({
		items: [photo("a"), photo("b"), photo("c")],
		currentItem: photo("b"),
		currentIndex: 1,
		initialScrollIndex: 1
	})
	vi.stubGlobal("requestAnimationFrame", () => 0)
})

afterEach(() => {
	cleanup()
	vi.unstubAllGlobals()
})

describe("removing a file while the gallery is zoomed in", () => {
	it("unlocks paging and rotation when the zoomed photo itself is removed", () => {
		render(<Gallery />)
		zoomIn()

		expect(list().scrollEnabled).toBe(false)

		act(() => {
			events.emit("driveItemRemoved", { uuid: "b" })
		})

		expect(list().scrollEnabled).toBe(true)
		expect(pageProps().galleryZoomScale.value).toBe(1)
		expect(h.unlock).toHaveBeenCalledOnce()
	})

	it("keeps the zoom when another photo is removed", () => {
		render(<Gallery />)
		zoomIn()

		act(() => {
			events.emit("driveItemRemoved", { uuid: "a" })
		})

		expect(list().scrollEnabled).toBe(false)
		expect(pageProps().galleryZoomScale.value).toBe(2)
		expect(h.unlock).not.toHaveBeenCalled()
	})
})

describe("swiping down to close", () => {
	const showAlone = (name: string, asText?: boolean) => {
		const item = {
			type: "drive",
			data: { type: "file", data: { uuid: "z", size: 1n, decryptedMeta: { name } } },
			asText
		} as unknown as GalleryItemTagged

		act(() => useDrivePreviewStore.setState({ items: [item], currentItem: item, currentIndex: 0, initialScrollIndex: 0 }))
	}

	it("closes the no-preview page, until its file is shown as text", () => {
		showAlone("archive.zip")
		render(<Gallery />)

		expect(h.gesture).toMatchObject({ enabled: true })

		act(() => useDrivePreviewStore.getState().showAsText("z"))

		expect(h.gesture).toMatchObject({ enabled: false })
	})

	it("stays off while a read still decides what the page shows", () => {
		showAlone("clip.m2ts")
		render(<Gallery />)

		expect(h.gesture).toMatchObject({ enabled: false })
	})
})

describe("the gallery's system bars", () => {
	it("follow the page on screen and the preview's focus", () => {
		const { rerender } = render(<Gallery />)

		expect(h.bars).toEqual({
			style: { statusBar: "light", navigationBar: "light" },
			hidden: { statusBar: false, navigationBar: false }
		})

		h.focused = false
		rerender(<Gallery />)

		expect(h.bars).toMatchObject({ style: { statusBar: undefined, navigationBar: undefined } })
	})
	it("go back to the theme while the app lock is up", () => {
		render(<Gallery />)

		act(() => useAppStore.setState({ biometricUnlocked: false }))

		expect(h.bars).toMatchObject({ style: { statusBar: undefined, navigationBar: undefined } })

		act(() => useAppStore.setState({ biometricUnlocked: true }))

		expect(h.bars).toMatchObject({ style: { statusBar: "light", navigationBar: "light" } })
	})
})
