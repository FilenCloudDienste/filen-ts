// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach } from "vitest"
import { createElement } from "react"
import { fireEvent, render } from "@testing-library/react"

const { mockUseFileUrlQuery } = vi.hoisted(() => ({
	mockUseFileUrlQuery: vi.fn()
}))

vi.mock("react-native", async () => {
	const actual = await import("@/tests/mocks/reactNative")

	return {
		...actual,
		useWindowDimensions: () => ({ width: 400, height: 800, scale: 2, fontScale: 1 })
	}
})

vi.mock("@/components/drivePreview/previewStatus", async () => {
	const { createElement: h } = await import("react")

	return {
		PreviewSpinner: () => h("div", { "data-testid": "spinner" })
	}
})

vi.mock("@/constants", async () => await import("@/tests/mocks/constants"))

vi.mock("zustand/shallow", async () => await import("@/tests/mocks/zustandShallow"))

vi.mock("@/stores/useDrivePreview.store", () => ({
	default: (selector: (state: { currentIndex: number }) => unknown) => selector({ currentIndex: 0 })
}))

vi.mock("@/components/drivePreview/gallery", () => ({
	galleryItemKey: (item: { type: string; data: { data?: { uuid: string }; url?: string } }) =>
		item.type === "drive" ? (item.data.data?.uuid ?? "") : (item.data.url ?? "")
}))

vi.mock("@/queries/useFileUrl.query", () => ({
	default: mockUseFileUrlQuery
}))

vi.mock("@/components/ui/view", async () => {
	const { createElement: h } = await import("react")

	return {
		default: (props: { children?: unknown }) => h("div", null, props.children as never)
	}
})

vi.mock("@/components/drivePreview/unavailableOfflineNotice", async () => {
	const { createElement: h } = await import("react")

	return {
		default: () => h("div", { "data-testid": "offline-notice" }, "unavailable_offline")
	}
})

vi.mock("@/components/drivePreview/previewSlot", async () => {
	const { createElement: h } = await import("react")

	return {
		default: (props: { isActive: boolean; children?: unknown }) =>
			h("div", { "data-testid": "slot", "data-active": String(props.isActive) }, props.children as never)
	}
})

vi.mock("@/components/drivePreview/previewRawImage", async () => {
	const { createElement: h } = await import("react")

	return {
		default: (props: { isActive: boolean; item: { data: { uuid: string } } }) =>
			h("div", { "data-testid": "preview-raw-image", "data-active": String(props.isActive), "data-uuid": props.item.data.uuid })
	}
})

vi.mock("@/components/drivePreview/previewImage", async () => {
	const { createElement: h } = await import("react")

	return {
		default: (props: { fileUrl: string; cacheKey?: string; isActive: boolean }) =>
			h("img", {
				"data-testid": "preview-image",
				"data-active": String(props.isActive),
				src: props.fileUrl,
				"data-cache-key": props.cacheKey
			})
	}
})

vi.mock("@/components/drivePreview/previewLoadFailedNotice", async () => {
	const { createElement: h } = await import("react")

	return {
		default: (props: { onRetry: () => void }) => h("button", { "data-testid": "load-failed", onClick: props.onRetry })
	}
})

function marker(testId: string) {
	return async () => {
		const { createElement: h } = await import("react")

		return { default: () => h("div", { "data-testid": testId }) }
	}
}

vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@/components/drivePreview/transportStreamGate", marker("ts-gate"))

vi.mock("@/components/ui/listEmpty", async () => {
	const { createElement: h } = await import("react")

	return { default: (props: { onBlack?: boolean }) => h("div", { "data-testid": "no-preview", "data-on-black": props.onBlack }) }
})

vi.mock("@/components/drivePreview/previewSvg", marker("preview-svg"))
vi.mock("@/components/drivePreview/previewVideo", marker("preview-video"))
vi.mock("@/components/drivePreview/previewAudio", marker("preview-audio"))
vi.mock("@/components/drivePreview/previewText", marker("preview-text"))
vi.mock("@/components/drivePreview/previewPdf", marker("preview-pdf"))
vi.mock("@/components/drivePreview/previewDocx", marker("preview-docx"))

import GalleryItem from "@/components/drivePreview/galleryItem"
import fileKindVerdicts from "@/lib/fileKindVerdicts"
import { isUnavailableOffline } from "@/components/drivePreview/previewAvailability"

type ItemOptions = { size?: bigint; verdict?: string; unplayable?: boolean; uuid?: string }

function itemElement(name: string, index = 0, { size = 1n, verdict, unplayable, uuid = "file-uuid" }: ItemOptions = {}) {
	return createElement(GalleryItem, {
		info: {
			item: {
				type: "drive" as const,
				data: {
					type: "file" as const,
					data: { uuid, size, canMakeThumbnail: true, undecryptable: false, decryptedMeta: { name } }
				},
				...(verdict === undefined ? {} : { verdict }),
				...(unplayable ? { unplayable } : {})
			},
			index,
			target: "Cell",
			extraData: undefined
		} as never,
		galleryZoomScale: { value: 1 } as never,
		goBack: vi.fn()
	})
}

function renderItem(name: string, index = 0, options: ItemOptions = {}) {
	return render(itemElement(name, index, options))
}

describe("GalleryItem — URL resolution only for URL-rendered types", () => {
	beforeEach(() => {
		// A disabled query never fetches; an enabled one is still waiting on the HTTP provider.
		mockUseFileUrlQuery.mockReset().mockReturnValue({ status: "pending", fetchStatus: "idle", data: undefined })
	})

	it.each([
		["doc.pdf", "preview-pdf"],
		["doc.docx", "preview-docx"],
		["notes.txt", "preview-text"],
		["main.ts", "preview-text"],
		["icon.svg", "preview-svg"],
		["song.mp3", "preview-audio"]
	])("%s mounts its own preview at once, with no URL lookup", (name, testId) => {
		const { container } = renderItem(name)

		expect(mockUseFileUrlQuery).toHaveBeenCalledWith(expect.objectContaining({ type: "drive" }), { enabled: false })
		expect(container.querySelector(`[data-testid='${testId}']`)).not.toBeNull()
		expect(container.querySelector("[data-testid='spinner']")).toBeNull()
	})

	it.each(["photo.jpg", "clip.mp4"])("%s still waits for its URL", name => {
		const { container } = renderItem(name)

		expect(mockUseFileUrlQuery).toHaveBeenCalledWith(expect.objectContaining({ type: "drive" }), { enabled: true })
		expect(container.querySelector("[data-testid='spinner']")).not.toBeNull()
	})

	it("never shows the gallery's offline notice for a self-resolving type", () => {
		mockUseFileUrlQuery.mockReturnValue({ status: "success", fetchStatus: "idle", data: null })

		const { container } = renderItem("doc.pdf")

		expect(container.querySelector("[data-testid='offline-notice']")).toBeNull()
		expect(container.querySelector("[data-testid='preview-pdf']")).not.toBeNull()
	})
})

describe("GalleryItem — a file no viewer takes", () => {
	it("shows the no-preview page on the black backdrop and resolves no URL", () => {
		mockUseFileUrlQuery.mockReset().mockReturnValue({ status: "pending", fetchStatus: "idle", data: undefined })

		const { container } = renderItem("archive.zip")

		expect(container.querySelector("[data-testid='no-preview']")?.getAttribute("data-on-black")).toBe("true")
		expect(mockUseFileUrlQuery).toHaveBeenCalledWith(expect.objectContaining({ type: "drive" }), { enabled: false })
	})
})

describe("GalleryItem — rawImage", () => {
	beforeEach(() => {
		mockUseFileUrlQuery.mockReset().mockReturnValue({ status: "pending", data: undefined })
	})

	it("disables the file-url query and mounts PreviewRawImage inside PreviewSlot for the active page", () => {
		const { container } = renderItem("shot.cr2")

		expect(mockUseFileUrlQuery).toHaveBeenCalledWith(expect.objectContaining({ type: "drive" }), { enabled: false })

		const raw = container.querySelector("[data-testid='preview-raw-image']")

		expect(raw?.getAttribute("data-uuid")).toBe("file-uuid")
		expect(raw?.getAttribute("data-active")).toBe("true")
		expect(container.querySelector("[data-testid='slot']")?.getAttribute("data-active")).toBe("true")
	})

	it("keeps a neighbouring RAW page inert (PreviewSlot inactive)", () => {
		const { container } = renderItem("shot.cr2", 1)

		expect(container.querySelector("[data-testid='slot']")?.getAttribute("data-active")).toBe("false")
	})

	it("keeps the file-url query enabled for an ordinary image and renders PreviewImage", () => {
		mockUseFileUrlQuery.mockReturnValue({ status: "success", data: "file:///cache/photo.jpg" })

		const { container } = renderItem("photo.jpg")

		expect(mockUseFileUrlQuery).toHaveBeenCalledWith(expect.objectContaining({ type: "drive" }), { enabled: true })
		expect(container.querySelector("img[data-testid='preview-image']")?.getAttribute("src")).toBe("file:///cache/photo.jpg")
		expect(container.querySelector("[data-testid='preview-raw-image']")).toBeNull()
	})

	it("tells an image page whether it is the one on screen", () => {
		mockUseFileUrlQuery.mockReturnValue({ status: "success", data: "file:///cache/photo.jpg" })

		expect(renderItem("photo.jpg").container.querySelector("img")?.getAttribute("data-active")).toBe("true")
		expect(renderItem("photo.jpg", 1).container.querySelector("img")?.getAttribute("data-active")).toBe("false")
	})

	it("renders the shared offline notice for an ordinary image the resolver could not serve", () => {
		mockUseFileUrlQuery.mockReturnValue({ status: "success", data: null })

		const { container } = renderItem("photo.jpg")

		expect(container.querySelector("[data-testid='offline-notice']")).not.toBeNull()
	})

	it("keys an image the HTTP provider serves by its file, and one on disk by its URL", () => {
		mockUseFileUrlQuery.mockReturnValue({ status: "success", data: "http://127.0.0.1:4000/file?token=a" })

		expect(renderItem("photo.jpg").container.querySelector("img")?.getAttribute("data-cache-key")).toBe("full:file-uuid")

		mockUseFileUrlQuery.mockReturnValue({ status: "success", data: "file:///cache/photo.jpg" })

		expect(renderItem("photo.jpg").container.querySelector("img")?.hasAttribute("data-cache-key")).toBe(false)
	})

	it("mounts the image page anew for another file in the same slot, not for another URL of the same one", () => {
		mockUseFileUrlQuery.mockReturnValue({ status: "success", data: "http://127.0.0.1:4000/file?token=a" })

		const { container, rerender } = renderItem("photo.jpg", 0, { uuid: "first" })
		const image = () => container.querySelector("[data-testid='preview-image']")
		const first = image()

		mockUseFileUrlQuery.mockReturnValue({ status: "success", data: "file:///cache/photo.jpg" })
		rerender(itemElement("photo.jpg", 0, { uuid: "first" }))

		expect(image()).toBe(first)

		rerender(itemElement("photo.jpg", 0, { uuid: "second" }))

		expect(image()).not.toBeNull()
		expect(image()).not.toBe(first)
	})

	it.each(["photo.jpg", "clip.mp4"])("offers a Retry when the URL of %s could not be resolved", name => {
		const refetch = vi.fn()

		mockUseFileUrlQuery.mockReturnValue({ status: "error", data: undefined, error: new Error("timeout"), refetch })

		const { container } = renderItem(name)

		fireEvent.click(container.querySelector("[data-testid='load-failed']") as Element)

		expect(refetch).toHaveBeenCalledTimes(1)
		expect(container.querySelector("[data-testid='spinner']")).toBeNull()
	})

	it("never shows the offline notice for RAW from the disabled file-url query", () => {
		mockUseFileUrlQuery.mockReturnValue({ status: "success", data: null })

		const { container } = renderItem("shot.cr2")

		expect(container.querySelector("[data-testid='offline-notice']")).toBeNull()
		expect(container.querySelector("[data-testid='preview-raw-image']")).not.toBeNull()
	})
})

describe("GalleryItem — transport stream gate", () => {
	const STREAM_SIZED = 2n * 1024n * 1024n

	beforeEach(() => {
		mockUseFileUrlQuery.mockReset().mockReturnValue({ status: "pending", fetchStatus: "idle", data: undefined })
	})

	it("holds an unchecked .ts behind the gate, its URL resolved for the read", () => {
		const { container } = renderItem("capture.ts", 0, { size: STREAM_SIZED })

		expect(mockUseFileUrlQuery).toHaveBeenCalledWith(expect.objectContaining({ type: "drive" }), { enabled: true })
		expect(container.querySelector("[data-testid='ts-gate']")).not.toBeNull()
		expect(container.querySelector("[data-testid='preview-text']")).toBeNull()
	})

	it("resolves no URL for a neighbouring gated page", () => {
		const { container } = renderItem("capture.ts", 1, { size: STREAM_SIZED })

		expect(mockUseFileUrlQuery).toHaveBeenCalledWith(expect.objectContaining({ type: "drive" }), { enabled: false })
		expect(container.querySelector("[data-testid='slot']")?.getAttribute("data-active")).toBe("false")
	})

	it("never gates a file too small to be a stream, or a declaration file", () => {
		expect(renderItem("main.ts").container.querySelector("[data-testid='preview-text']")).not.toBeNull()
		expect(renderItem("lib.d.ts", 0, { size: STREAM_SIZED }).container.querySelector("[data-testid='preview-text']")).not.toBeNull()
	})

	it("renders by the verdict the page holds", () => {
		expect(
			renderItem("main.ts", 0, { size: STREAM_SIZED, verdict: "notTransportStream" }).container.querySelector(
				"[data-testid='preview-text']"
			)
		).not.toBeNull()

		// iOS (the mocked platform): AVPlayer plays no progressive transport stream.
		const stream = renderItem("capture.ts", 0, { size: STREAM_SIZED, verdict: "transportStream" }).container

		expect(stream.querySelector("[data-testid='no-preview']")).not.toBeNull()
		expect(stream.querySelector("[data-testid='ts-gate']")).toBeNull()
	})

	it("shows no preview for a stream the gate found unplayable", () => {
		const { container } = renderItem("clip.m2ts", 0, { size: STREAM_SIZED, unplayable: true })

		expect(container.querySelector("[data-testid='no-preview']")?.getAttribute("data-on-black")).toBe("true")
		expect(container.querySelector("[data-testid='ts-gate']")).toBeNull()
	})

	it("keeps an .mp4 on the video page it opened with when a player records it holds audio alone", () => {
		fileKindVerdicts.record("file-uuid", "audio")

		expect(renderItem("voice.mp4").container.querySelector("[data-testid='spinner']")).not.toBeNull()
		expect(renderItem("voice.mp4", 0, { verdict: "audio" }).container.querySelector("[data-testid='preview-audio']")).not.toBeNull()
	})
})

describe("isUnavailableOffline", () => {
	it("is a paused fetch, or a failed one while offline", () => {
		expect(isUnavailableOffline({ status: "pending", fetchStatus: "paused" }, true)).toBe(true)
		expect(isUnavailableOffline({ status: "error", fetchStatus: "idle" }, false)).toBe(true)
	})

	it("is not a failure while online, a load in progress, or a success", () => {
		expect(isUnavailableOffline({ status: "error", fetchStatus: "idle" }, true)).toBe(false)
		expect(isUnavailableOffline({ status: "pending", fetchStatus: "fetching" }, false)).toBe(false)
		expect(isUnavailableOffline({ status: "success", fetchStatus: "paused" }, false)).toBe(false)
	})
})
