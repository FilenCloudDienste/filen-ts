// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, renderHook, waitFor } from "@testing-library/react"
import { slideRef } from "@filen/office/core/presentation"
import { usePresentationPictureDrop } from "@/features/presentation/components/ribbon/insertObjects"
import type { PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import { droppedFileKind } from "@/features/presentation/hooks/useMediaInsert"
import "@/lib/i18n"

// Files dropped on the slide go in by their type: pictures as pictures, video and audio as media (as Insert ▸ Media
// inserts them), anything else refused with a toast.

const toasts = vi.hoisted(() => ({ errors: [] as string[] }))

vi.mock("sonner", () => ({
	toast: {
		error: (message: string) => {
			toasts.errors.push(message)
		},
		loading: () => "reading",
		dismiss: () => undefined
	}
}))
vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))

afterEach(() => {
	cleanup()
	toasts.errors.length = 0
})

function editorWith(registerMedia: () => Promise<never>): PresentationRibbonEditor {
	return {
		info: { editable: true, size: { cx: 12_192_000, cy: 6_858_000 }, format: "pptx" },
		render: { ref: slideRef(256) },
		selection: { getSnapshot: () => ({ slide: slideRef(256), ids: [] }) },
		command: () => Promise.resolve({ ok: true }),
		session: { registerMedia }
	} as unknown as PresentationRibbonEditor
}

function dropEvent(files: File[]): React.DragEvent {
	return {
		dataTransfer: { files, types: ["Files"] },
		preventDefault: () => undefined,
		stopPropagation: () => undefined
	} as unknown as React.DragEvent
}

describe("a file dropped on the slide", () => {
	it("is a picture, a video or audio clip, or nothing, by its type or extension", () => {
		expect(droppedFileKind({ name: "photo.png", type: "image/png" })).toBe("picture")
		expect(droppedFileKind({ name: "clip.mp4", type: "video/mp4" })).toBe("video")
		expect(droppedFileKind({ name: "clip.mov", type: "" })).toBe("video")
		expect(droppedFileKind({ name: "song.mp3", type: "audio/mpeg" })).toBe("audio")
		expect(droppedFileKind({ name: "notes.txt", type: "text/plain" })).toBeUndefined()
		expect(droppedFileKind({ name: "deck.pptx", type: "" })).toBeUndefined()
	})

	it("is a picture whenever the picture importer takes it (Office's own EMF, WMF and DIB included)", () => {
		expect(droppedFileKind({ name: "a.emf", type: "" })).toBe("picture")
		expect(droppedFileKind({ name: "a.emf", type: "image/emf" })).toBe("picture")
		expect(droppedFileKind({ name: "a.wmf", type: "" })).toBe("picture")
		expect(droppedFileKind({ name: "a.wmf", type: "image/x-wmf" })).toBe("picture")
		expect(droppedFileKind({ name: "a.dib", type: "" })).toBe("picture")
		expect(droppedFileKind({ name: "a.dib", type: "image/bmp" })).toBe("picture")
		expect(droppedFileKind({ name: "scan", type: "image/x-anything" })).toBe("picture")
	})

	it("goes in as a medium when it is a video, never as a picture", async () => {
		const registerMedia = vi.fn(() => new Promise<never>(() => undefined))
		const { result } = renderHook(() => usePresentationPictureDrop(editorWith(registerMedia)))

		result.current.onDropCapture(dropEvent([new File([new Uint8Array(4)], "clip.mp4", { type: "video/mp4" })]))

		await waitFor(() => {
			expect(registerMedia).toHaveBeenCalledTimes(1)
		})
		expect(toasts.errors).toEqual([])
	})

	it("is refused with a toast when it is neither a picture nor a medium", () => {
		const registerMedia = vi.fn(() => new Promise<never>(() => undefined))
		const { result } = renderHook(() => usePresentationPictureDrop(editorWith(registerMedia)))

		result.current.onDropCapture(dropEvent([new File(["x"], "notes.txt", { type: "text/plain" })]))

		expect(toasts.errors).toEqual(["Only pictures, videos and audio files can be added to a slide."])
		expect(registerMedia).not.toHaveBeenCalled()
	})
})
