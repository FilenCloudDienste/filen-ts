// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { cleanup, fireEvent, render } from "@testing-library/react"
import { createElement, type ReactNode } from "react"

const mocks = vi.hoisted(() => ({
	useVideoPlayer: vi.fn(),
	thumbnail: vi.fn(),
	openAttachmentPreview: vi.fn()
}))

vi.mock("expo-video", () => ({ useVideoPlayer: mocks.useVideoPlayer, VideoView: () => null }))
vi.mock("@filen/shared", async () => ({
	...(await import("@/tests/mocks/filenShared")),
	cn: (...classes: unknown[]) => classes.filter(Boolean).join(" ")
}))
vi.mock("@expo/vector-icons/Ionicons", () => ({
	default: ({ name }: { name: string }) => createElement("i", { "data-testid": name })
}))
vi.mock("@/components/ui/view", () => ({
	default: ({ children, className }: { children?: ReactNode; className?: string }) => createElement("div", { className }, children)
}))
vi.mock("@/components/ui/text", () => ({
	default: ({ children, className }: { children?: ReactNode; className?: string }) => createElement("span", { className }, children)
}))
vi.mock("@/components/ui/pressables", () => ({
	PressableScale: ({ children, onPress }: { children?: ReactNode; onPress: () => void }) =>
		createElement("button", { onClick: onPress }, children)
}))
vi.mock("@/features/drive/components/item/thumbnail", () => ({ default: mocks.thumbnail }))
vi.mock("@/lib/sdkUnwrap", () => ({
	linkedFileIntoDriveItem: (file: { uuid: string }) => ({ type: "file", data: { uuid: file.uuid } })
}))
vi.mock("@/features/chats/utils", () => ({ openAttachmentPreview: mocks.openAttachmentPreview }))

import VideoAttachment from "@/features/chats/components/chat/message/videoAttachment"

const LINKED = { type: "file", file: { uuid: "f1" } }

function renderVideo(linked?: typeof LINKED, fromSelf = false) {
	return render(
		createElement(VideoAttachment, {
			url: "http://127.0.0.1:18199/file?token=a",
			name: "clip.mp4",
			maxWidth: 200,
			fromSelf,
			linked: linked as never
		})
	)
}

beforeEach(() => {
	vi.clearAllMocks()
	mocks.thumbnail.mockImplementation(() => createElement("img"))
})

afterEach(() => {
	cleanup()
})

describe("VideoAttachment", () => {
	// A player that never plays stops reading its stream half-way, which holds the SDK's transfer memory.
	it("shows the linked file's thumbnail and creates no player", () => {
		const { getByTestId } = renderVideo(LINKED)

		expect(mocks.useVideoPlayer).not.toHaveBeenCalled()
		expect(mocks.thumbnail.mock.calls[0]?.[0]).toMatchObject({
			item: { type: "file", data: { uuid: "f1" } },
			size: { icon: 0, thumbnail: 200 },
			generateWidth: 768,
			contentFit: "cover"
		})
		expect(getByTestId("play-circle-outline")).toBeTruthy()
	})

	it("shows the play button alone for a video that is no linked file, and loads nothing", () => {
		const { getByTestId } = renderVideo()

		expect(mocks.useVideoPlayer).not.toHaveBeenCalled()
		expect(mocks.thumbnail).not.toHaveBeenCalled()
		expect(getByTestId("play-circle-outline")).toBeTruthy()
	})

	// The received tile is light grey in light mode, on which the bare white icon cannot be seen.
	it.each([false, true])("backs the play button with a dark circle on every tile (own message: %s)", fromSelf => {
		const { getByTestId } = renderVideo(undefined, fromSelf)

		expect(getByTestId("play-circle-outline").parentElement?.className.split(" ")).toEqual(
			expect.arrayContaining(["rounded-full", "bg-black/50"])
		)
	})

	it("names the file under the thumbnail, so a frame covers the name", () => {
		const { getByText, container } = renderVideo(LINKED)
		const name = getByText("clip.mp4")
		const frame = container.querySelector("img")

		expect(frame).not.toBeNull()
		expect(name.compareDocumentPosition(frame as Element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
	})

	it("writes the name in white on the blue tile of an own message", () => {
		expect(renderVideo(LINKED, true).getByText("clip.mp4").className.split(" ")).toContain("text-white")
		cleanup()
		expect(renderVideo(LINKED).getByText("clip.mp4").className.split(" ")).not.toContain("text-white")
	})

	it("opens the preview on tap", () => {
		const { getByRole } = renderVideo(LINKED)

		fireEvent.click(getByRole("button"))

		expect(mocks.openAttachmentPreview).toHaveBeenCalledExactlyOnceWith({
			linked: LINKED,
			url: "http://127.0.0.1:18199/file?token=a",
			name: "clip.mp4"
		})
	})
})
