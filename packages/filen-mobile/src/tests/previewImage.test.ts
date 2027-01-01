// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach } from "vitest"
import { createElement } from "react"
import { act, fireEvent, render } from "@testing-library/react"

type ImageProps = {
	source: { uri: string; cacheKey?: string }
	recyclingKey?: string
	allowDownscaling?: boolean
	style: { width: number; height: number; transform?: unknown }
	onLoad: (e: { source: { width: number; height: number; isAnimated?: boolean } }) => void
	onDisplay: () => void
	onError?: () => void
}

type ViewProps = {
	children?: unknown
	collapsable?: boolean
	style: { opacity?: number; transform?: unknown }
}

const { native } = vi.hoisted(() => ({
	native: {
		image: null as unknown,
		imageParent: null as unknown,
		sharp: null as unknown,
		sharpParent: null as unknown,
		contentSize: undefined as unknown,
		onZoomChange: undefined as unknown
	}
}))

vi.mock("react-native", async () => ({
	...(await import("@/tests/mocks/reactNative")),
	useWindowDimensions: () => ({ width: 400, height: 800, scale: 2, fontScale: 1 })
}))

vi.mock("@/components/ui/image", async () => {
	const { createElement: h } = await import("react")

	return {
		default: (props: ImageProps) => {
			// The sharper copy is the one laid out larger than the window.
			if (props.style.width > 400) {
				native.sharp = props

				return h("img", { src: props.source.uri, "data-testid": "sharp" })
			}

			native.image = props

			return h("img", { src: props.source.uri })
		}
	}
})

vi.mock("@/components/ui/view", async () => {
	const { createElement: h } = await import("react")

	return {
		default: (props: ViewProps) => {
			// Only the sharper copy's parent scales.
			if (props.style.transform !== undefined) {
				native.sharpParent = props

				return h("div", { "data-testid": "sharp-parent" }, props.children as never)
			}

			native.imageParent = props

			return h("div", { "data-testid": "image-parent" }, props.children as never)
		}
	}
})

vi.mock("@/components/ui/zoomableView", async () => {
	const { createElement: h } = await import("react")

	return {
		default: (props: { children?: unknown; contentSize?: unknown; onZoomChange?: unknown }) => {
			native.contentSize = props.contentSize
			native.onZoomChange = props.onZoomChange

			return h("div", { "data-testid": "zoom" }, props.children as never)
		}
	}
})

vi.mock("@/components/drivePreview/previewLoadingOverlay", async () => {
	const { createElement: h } = await import("react")

	return {
		default: (props: { status: string; onRetry?: () => void }) =>
			h("button", { "data-testid": "overlay", "data-status": props.status, onClick: props.onRetry })
	}
})

import PreviewImage from "@/components/drivePreview/previewImage"

const FIRST_URL = "http://127.0.0.1:4000/file?token=a"
const SECOND_URL = "http://127.0.0.1:4000/file?token=b"

type PageProps = { fileUrl: string; cacheKey?: string; isActive?: boolean; onZoomChange?: (zoom: number) => void }

function renderImage(initial: PageProps) {
	const element = (props: PageProps) =>
		createElement(PreviewImage, { isActive: true, ...props, zoomScale: { value: 1 } as never, onPinchDismiss: vi.fn() })
	const view = render(element(initial))

	return {
		image: () => view.container.querySelector("img"),
		zoom: () => view.container.querySelector("[data-testid='zoom']"),
		overlay: () => view.container.querySelector("[data-testid='overlay']"),
		status: () => view.container.querySelector("[data-testid='overlay']")?.getAttribute("data-status") ?? "loaded",
		sharp: () => view.container.querySelector("[data-testid='sharp']"),
		show: (props: PageProps) => view.rerender(element(props))
	}
}

const image = () => native.image as ImageProps
const imageParent = () => native.imageParent as ViewProps
const sharp = () => native.sharp as ImageProps
const sharpParent = () => native.sharpParent as ViewProps

// What the native view gets: its handlers only count as set or not.
function nativeProps(props: ImageProps) {
	return Object.fromEntries(Object.entries(props).map(([name, value]) => [name, typeof value === "function" ? true : value]))
}

function display() {
	act(() => {
		image().onLoad({ source: { width: 40, height: 30 } })
		image().onDisplay()
	})
}

function fail() {
	act(() => image().onError?.())
}

// A photo larger than the window, as iOS (the source's size) or Android (the size it was decoded to) reports it.
function displayPhoto(source: { width: number; height: number; isAnimated?: boolean } = { width: 4032, height: 3024 }) {
	act(() => {
		image().onLoad({ source })
		image().onDisplay()
	})
}

function zoomTo(zoom: number) {
	act(() => (native.onZoomChange as (zoom: number) => void)(zoom))
}

describe("PreviewImage", () => {
	beforeEach(() => {
		native.image = null
		native.imageParent = null
		native.sharp = null
		native.sharpParent = null
		native.contentSize = undefined
	})

	it("loads a failed image again on Retry, in a new native view under the same zoom view", () => {
		const page = renderImage({ fileUrl: FIRST_URL })
		const failedView = page.image()
		const zoom = page.zoom()

		act(() => image().onLoad({ source: { width: 40, height: 30 } }))
		fail()
		expect(page.status()).toBe("error")

		fireEvent.click(page.overlay() as Element)

		expect(page.status()).toBe("loading")
		expect(native.contentSize).toBeUndefined()
		expect(page.image()).not.toBe(failedView)
		expect(page.zoom()).toBe(zoom)
	})

	it("caches and recycles by the given key, or by the URL without one", () => {
		const page = renderImage({ fileUrl: FIRST_URL, cacheKey: "full:uuid" })

		expect(image().source).toEqual({ uri: FIRST_URL, cacheKey: "full:uuid" })

		const recyclingKey = image().recyclingKey

		page.show({ fileUrl: SECOND_URL, cacheKey: "full:uuid" })

		expect(image().source).toEqual({ uri: SECOND_URL, cacheKey: "full:uuid" })
		expect(image().recyclingKey).toBe(recyclingKey)

		page.show({ fileUrl: "file:///cache/raw.jpg" })

		expect(image().source.cacheKey).toBeUndefined()
		expect(image().recyclingKey).toContain("file:///cache/raw.jpg")
	})

	it("keeps a shown image, its size and its view when only the URL of the file changes", () => {
		const page = renderImage({ fileUrl: FIRST_URL, cacheKey: "full:uuid" })
		const view = page.image()

		display()
		page.show({ fileUrl: SECOND_URL, cacheKey: "full:uuid" })

		expect(page.status()).toBe("loaded")
		expect(native.contentSize).toEqual({ width: 40, height: 30 })
		expect(page.image()).toBe(view)
	})

	it("loads a failed image again when the URL of its file changes", () => {
		const page = renderImage({ fileUrl: FIRST_URL, cacheKey: "full:uuid" })

		act(() => image().onLoad({ source: { width: 40, height: 30 } }))
		fail()
		page.show({ fileUrl: SECOND_URL, cacheKey: "full:uuid" })

		expect(page.status()).toBe("loading")
		expect(native.contentSize).toBeUndefined()
		expect(image().source.uri).toBe(SECOND_URL)
	})

	it("starts over for another file", () => {
		const page = renderImage({ fileUrl: FIRST_URL, cacheKey: "full:uuid" })

		display()
		page.show({ fileUrl: SECOND_URL, cacheKey: "full:other" })

		expect(page.status()).toBe("loading")
		expect(native.contentSize).toBeUndefined()
	})

	it("draws a zoomed photo from a copy laid out at twice the window, over the same area", () => {
		const onZoomChange = vi.fn()
		const page = renderImage({ fileUrl: FIRST_URL, cacheKey: "full:uuid", onZoomChange })

		displayPhoto()
		expect(page.sharp()).toBeNull()

		zoomTo(10)

		expect(onZoomChange).toHaveBeenCalledWith(10)
		expect(page.sharp()).not.toBeNull()
		expect(sharp().source).toEqual({ uri: FIRST_URL, cacheKey: "full:uuid" })
		// iOS decodes for the frame of the image's own view, which a transform on that view would shrink back to the window.
		expect(sharp().style).toEqual({ width: 800, height: 1600 })
		expect(page.sharp()?.parentElement?.getAttribute("data-testid")).toBe("sharp-parent")
		expect(sharpParent().style).toEqual({
			position: "absolute",
			width: 800,
			height: 1600,
			left: -200,
			top: -400,
			transform: [{ scaleX: 0.5 }, { scaleY: 0.5 }]
		})
		// Off, it drops Android's bitmap size guard.
		expect(sharp().allowDownscaling).not.toBe(false)
		expect(native.contentSize).toEqual({ width: 4032, height: 3024 })
	})

	it("sharpens a photo of which Android reports the decoded size", () => {
		const page = renderImage({ fileUrl: FIRST_URL })

		displayPhoto({ width: 799, height: 599 })
		zoomTo(2)

		expect(page.sharp()).not.toBeNull()
	})

	it("keeps the smaller copy on screen, in its view and without the overlay, until the sharper one displays", () => {
		const page = renderImage({ fileUrl: FIRST_URL })
		const view = page.image()

		displayPhoto()
		zoomTo(3)

		expect(page.status()).toBe("loaded")
		expect(imageParent().style.opacity).toBe(1)

		act(() => sharp().onDisplay())

		expect(imageParent().style.opacity).toBe(0)
		expect(page.image()).toBe(view)

		zoomTo(1)

		expect(page.sharp()).toBeNull()
		expect(imageParent().style.opacity).toBe(1)
		expect(page.image()).toBe(view)

		// The next one starts under the smaller copy again.
		zoomTo(3)

		expect(page.sharp()).not.toBeNull()
		expect(imageParent().style.opacity).toBe(1)
	})

	// iOS loads and decodes the image again on any prop change of its view, style included, and on Android a view that
	// moves to another parent is detached.
	it("changes no prop of the smaller copy while zooming and keeps it under the same native parent", () => {
		const page = renderImage({ fileUrl: FIRST_URL, cacheKey: "full:uuid" })

		displayPhoto()

		const before = nativeProps(image())
		const parent = page.image()?.parentElement

		zoomTo(3)
		expect(nativeProps(image())).toEqual(before)

		act(() => sharp().onDisplay())
		expect(nativeProps(image())).toEqual(before)
		expect(imageParent().style.opacity).toBe(0)
		// Without it the parent is a native view only while its opacity is not 1.
		expect(imageParent().collapsable).toBe(false)

		zoomTo(1)
		expect(nativeProps(image())).toEqual(before)
		expect(imageParent().style.opacity).toBe(1)
		expect(imageParent().collapsable).toBe(false)
		expect(page.image()?.parentElement).toBe(parent)
	})

	it("releases the sharper copy when the page is left while zoomed", () => {
		const page = renderImage({ fileUrl: FIRST_URL })

		displayPhoto()
		zoomTo(3)
		act(() => sharp().onDisplay())
		page.show({ fileUrl: FIRST_URL, isActive: false })

		expect(page.sharp()).toBeNull()
		expect(imageParent().style.opacity).toBe(1)
	})

	it("releases the sharper copy when another file takes over", () => {
		const page = renderImage({ fileUrl: FIRST_URL, cacheKey: "full:uuid" })

		displayPhoto()
		zoomTo(3)
		page.show({ fileUrl: SECOND_URL, cacheKey: "full:other" })

		expect(page.sharp()).toBeNull()
		expect(page.status()).toBe("loading")
	})

	it("loads no second copy of an animated image or of one the window already shows in full", () => {
		const animated = renderImage({ fileUrl: FIRST_URL })

		displayPhoto({ width: 4032, height: 3024, isAnimated: true })
		zoomTo(3)

		expect(animated.sharp()).toBeNull()

		const small = renderImage({ fileUrl: SECOND_URL })

		displayPhoto({ width: 640, height: 480 })
		zoomTo(3)

		expect(small.sharp()).toBeNull()
	})
})
