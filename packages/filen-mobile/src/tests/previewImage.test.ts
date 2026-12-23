// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach } from "vitest"
import { createElement } from "react"
import { act, fireEvent, render } from "@testing-library/react"

type ImageProps = {
	source: { uri: string; cacheKey?: string }
	recyclingKey?: string
	onLoad: (e: { source: { width: number; height: number } }) => void
	onDisplay: () => void
	onError: () => void
}

const { native } = vi.hoisted(() => ({
	native: { image: null as unknown, contentSize: undefined as unknown }
}))

vi.mock("react-native", async () => ({
	...(await import("@/tests/mocks/reactNative")),
	useWindowDimensions: () => ({ width: 400, height: 800, scale: 2, fontScale: 1 })
}))

vi.mock("@/components/ui/image", async () => {
	const { createElement: h } = await import("react")

	return {
		default: (props: ImageProps) => {
			native.image = props

			return h("img", { src: props.source.uri })
		}
	}
})

vi.mock("@/components/ui/zoomableView", async () => {
	const { createElement: h } = await import("react")

	return {
		default: (props: { children?: unknown; contentSize?: unknown }) => {
			native.contentSize = props.contentSize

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

function renderImage(initial: { fileUrl: string; cacheKey?: string }) {
	const element = (props: { fileUrl: string; cacheKey?: string }) =>
		createElement(PreviewImage, { ...props, zoomScale: { value: 1 } as never, onPinchDismiss: vi.fn() })
	const view = render(element(initial))

	return {
		image: () => view.container.querySelector("img"),
		zoom: () => view.container.querySelector("[data-testid='zoom']"),
		overlay: () => view.container.querySelector("[data-testid='overlay']"),
		status: () => view.container.querySelector("[data-testid='overlay']")?.getAttribute("data-status") ?? "loaded",
		show: (props: { fileUrl: string; cacheKey?: string }) => view.rerender(element(props))
	}
}

const image = () => native.image as ImageProps

function display() {
	act(() => {
		image().onLoad({ source: { width: 40, height: 30 } })
		image().onDisplay()
	})
}

function fail() {
	act(() => image().onError())
}

describe("PreviewImage", () => {
	beforeEach(() => {
		native.image = null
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
})
