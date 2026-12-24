// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createElement, StrictMode, useEffect } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import type { File as SdkFile } from "@filen/sdk-rs"
import type { DriveItem } from "@/features/drive/lib/item"
import type { VideoEditRecipe } from "@/features/preview/videoEdit/types"
import type { VideoEditorProps } from "@/features/preview/videoEdit/components/videoEditor"
import { FAKE_INFO } from "@/tests/support/fakeVideoEditClient"

// The video editor inside the preview overlay: Edit video opens it with the overlay's header gone, a source with no
// picture this browser shows is refused (and Edit is not offered again), an in-place save shows the new version, a copy
// is noted beside the file, Cancel over unsaved edits asks first, and Escape never leaves while an export runs.

const mocks = vi.hoisted(() => ({
	useAction: vi.fn<(id: string, handler: () => void, options?: unknown) => void>()
}))
const harness = vi.hoisted(() => ({
	props: null as VideoEditorProps | null,
	route: "/drive",
	previewable: true,
	// While `hold`, a source read settles only through `releaseSource`.
	hold: false,
	releaseSource: null as (() => void) | null,
	disposed: 0,
	exporting: false,
	openSave: vi.fn(),
	toastError: vi.fn(),
	splices: [] as unknown[],
	// Files (stable uuid, else uuid) with a save of an edit running.
	running: new Set<string>(),
	runningListeners: new Set<() => void>()
}))

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("sonner", () => ({
	toast: Object.assign(vi.fn(), { success: vi.fn(), error: harness.toastError, warning: vi.fn(), info: vi.fn() })
}))
vi.mock("@tanstack/react-router", () => ({
	useBlocker: () => ({ status: "idle" }),
	useNavigate: () => vi.fn(),
	useRouterState: () => harness.route
}))
vi.mock("@/lib/keymap/useAction", () => ({ useAction: mocks.useAction, IN_EDITORS: {}, IN_EDITORS_AND_FIELDS: {} }))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => true }))
vi.mock("@/features/drive/lib/actions", async () => ({
	...(await vi.importActual<typeof import("@/features/drive/lib/actions")>("@/features/drive/lib/actions")),
	currentRootUuid: () => "00000000-0000-0000-0000-0000000000aa"
}))
vi.mock("@/features/photos/queries/photos", () => ({
	splicePhotoSave: (...args: unknown[]) => {
		harness.splices.push(args)
	}
}))
vi.mock("@/features/preview/components/mediaViewer", () => ({ MediaViewer: () => createElement("div", { "data-testid": "player" }) }))
vi.mock("@/features/preview/videoEdit/client", () => ({
	createVideoEditClient: (params: { recipe?: VideoEditRecipe }) => ({
		initialRecipe: params.recipe,
		loadSource: () => {
			const info = { ...FAKE_INFO, previewable: harness.previewable }

			if (!harness.hold) {
				return Promise.resolve(info)
			}

			return new Promise(resolve => {
				harness.releaseSource = () => {
					resolve(info)
				}
			})
		},
		dispose: () => {
			harness.disposed++
		}
	})
}))
vi.mock("@/features/preview/videoEdit/save", async () => ({
	...(await vi.importActual<typeof import("@/features/preview/videoEdit/save")>("@/features/preview/videoEdit/save")),
	isVideoExportRunning: (file: string) => harness.running.has(file),
	subscribeVideoExports: (listener: () => void) => {
		harness.runningListeners.add(listener)

		return () => {
			harness.runningListeners.delete(listener)
		}
	}
}))
vi.mock("@/features/preview/videoEdit/components/videoEditor", () => ({
	VideoEditor: (props: VideoEditorProps) => {
		const { commandsRef, onDirtyChange } = props

		harness.props = props

		useEffect(() => {
			commandsRef.current = { openSave: harness.openSave, saveCopy: vi.fn(), exporting: () => harness.exporting }
			onDirtyChange(true)
		}, [commandsRef, onDirtyChange])

		return createElement("div", { "data-testid": "video-editor" }, props.title)
	}
}))

import "@/lib/i18n"
import { toast } from "sonner"
import { emitPreviewFileRevised } from "@/features/preview/lib/previewReconcile"
import { registerAllActions } from "@/lib/keymap/actions"
import { usePreviewUnsavedGuardStore } from "@/features/preview/store/usePreviewUnsavedGuard"
import { narrowItem } from "@/features/drive/lib/item"
import { PreviewOverlay } from "@/features/preview/components/previewOverlay"
import { VideoReopenHost } from "@/features/preview/videoEdit/components/videoReopenHost"
import { identityVideoRecipe } from "@/features/preview/videoEdit/lib/recipe"
import { requestVideoReopen } from "@/features/preview/videoEdit/reopen"
import { withCode } from "@/tests/support/keys"

registerAllActions()

const UUID: SdkFile["uuid"] = "11111111-1111-1111-1111-111111111111"
const RUNNING = "This video is still being saved. Edit it again once that save finishes."

function video(uuid: SdkFile["uuid"] = UUID, name = "clip.mp4"): DriveItem {
	const file: SdkFile = {
		uuid,
		stableUUID: undefined,
		parent: "22222222-2222-2222-2222-222222222222",
		size: 1_024n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 1_700_000_000_000n,
		chunks: 1n,
		canMakeThumbnail: true,
		meta: {
			type: "decoded",
			data: {
				name,
				mime: "video/mp4",
				created: 1_500_000_000_000n,
				modified: 1_700_000_000_000n,
				size: 1_024n,
				key: "key",
				version: 2
			}
		}
	}

	return narrowItem(file)
}

function props(): VideoEditorProps {
	if (harness.props === null) {
		throw new Error("the editor never opened")
	}

	return harness.props
}

async function openEditor(): Promise<void> {
	render(
		createElement(PreviewOverlay, {
			variant: "drive" as const,
			items: [video()],
			index: 0,
			onStep: vi.fn(),
			onClose: vi.fn(),
			onItemRemoved: vi.fn()
		})
	)

	fireEvent.click(await screen.findByRole("button", { name: "Edit video" }))
	await screen.findByTestId("video-editor")
	await waitFor(() => {
		expect(usePreviewUnsavedGuardStore.getState().dirty).toBe(true)
	})
}

beforeEach(() => {
	harness.props = null
	harness.route = "/drive"
	harness.previewable = true
	harness.hold = false
	harness.releaseSource = null
	harness.disposed = 0
	harness.exporting = false
	harness.splices = []
	harness.running.clear()
	harness.runningListeners.clear()
	mocks.useAction.mockClear()
	harness.openSave.mockClear()
	harness.toastError.mockClear()
	vi.mocked(toast).mockClear()
	usePreviewUnsavedGuardStore.setState({ dirty: false, logoutRequest: null })
})

afterEach(() => {
	cleanup()
	usePreviewUnsavedGuardStore.setState({ dirty: false, logoutRequest: null })
})

describe("PreviewOverlay — video editing", () => {
	it("opens the editor in place of the viewer, with its own header and the dialog's title", async () => {
		await openEditor()

		expect(screen.queryByTestId("player")).toBeNull()
		expect(screen.queryByRole("button", { name: "Close" })).toBeNull()
		expect(screen.getByRole("dialog").className).toContain("dark")
		expect(screen.getByRole("heading").textContent).toContain("clip")
	})

	it("refuses a video with no picture this browser shows, and offers no Edit for it again", async () => {
		harness.previewable = false

		render(
			createElement(PreviewOverlay, {
				variant: "drive" as const,
				items: [video("44444444-4444-4444-4444-444444444444")],
				index: 0,
				onStep: vi.fn(),
				onClose: vi.fn(),
				onItemRemoved: vi.fn()
			})
		)

		fireEvent.click(await screen.findByRole("button", { name: "Edit video" }))

		await waitFor(() => {
			expect(harness.toastError).toHaveBeenCalledWith("This video can't be edited in this browser.")
		})
		expect(screen.queryByTestId("video-editor")).toBeNull()
		expect(harness.disposed).toBe(1)
	})

	it("stops opening the editor when another video comes on screen", async () => {
		const items = [
			video("66666666-6666-6666-6666-666666666666", "first.mp4"),
			video("77777777-7777-7777-7777-777777777777", "second.mp4")
		]
		const overlay = (index: number) =>
			createElement(PreviewOverlay, {
				variant: "drive" as const,
				items,
				index,
				onStep: vi.fn(),
				onClose: vi.fn(),
				onItemRemoved: vi.fn()
			})

		harness.previewable = false
		harness.hold = true

		const view = render(overlay(0))

		fireEvent.click(await screen.findByRole("button", { name: "Edit video" }))
		await waitFor(() => {
			expect(screen.getByRole("button", { name: "Edit video" }).hasAttribute("disabled")).toBe(true)
		})
		expect(harness.disposed).toBe(0)

		view.rerender(overlay(1))

		await waitFor(() => {
			expect(screen.getByRole("button", { name: "Edit video" }).hasAttribute("disabled")).toBe(false)
		})
		expect(harness.disposed).toBe(1)

		await act(async () => {
			harness.releaseSource?.()
			await Promise.resolve()
		})

		expect(harness.toastError).not.toHaveBeenCalled()
		expect(harness.disposed).toBe(1)
	})

	it("disables Edit video while a save of the same video runs, saying why, and enables it once that save ends", async () => {
		harness.running.add(UUID)

		render(
			createElement(PreviewOverlay, {
				variant: "drive" as const,
				items: [video()],
				index: 0,
				onStep: vi.fn(),
				onClose: vi.fn(),
				onItemRemoved: vi.fn()
			})
		)

		const edit = await screen.findByRole("button", { name: "Edit video" })

		expect(edit.getAttribute("aria-disabled")).toBe("true")
		expect(edit.getAttribute("title")).toBeNull()
		expect(document.getElementById(edit.getAttribute("aria-describedby") ?? "")?.textContent).toBe(RUNNING)

		act(() => {
			harness.running.delete(UUID)

			for (const listener of harness.runningListeners) {
				listener()
			}
		})

		expect(edit.hasAttribute("disabled")).toBe(false)
		expect(edit.getAttribute("aria-disabled")).toBeNull()
		expect(edit.getAttribute("aria-describedby")).toBeNull()
	})

	it("refuses the Edit video key while a save of the same video runs, saying why", async () => {
		harness.running.add(UUID)

		render(
			createElement(PreviewOverlay, {
				variant: "drive" as const,
				items: [video()],
				index: 0,
				onStep: vi.fn(),
				onClose: vi.fn(),
				onItemRemoved: vi.fn()
			})
		)

		await screen.findByRole("button", { name: "Edit video" })

		const handler = mocks.useAction.mock.calls.findLast(([id]) => id === "preview.editVideo")?.[1]

		expect(handler).toBeTypeOf("function")

		act(() => {
			handler?.()
		})

		expect(harness.toastError).toHaveBeenCalledWith(RUNNING)
		expect(screen.queryByTestId("video-editor")).toBeNull()
		expect(harness.disposed).toBe(0)
	})

	it("shows the new version once an in-place save lands, and leaves edit mode", async () => {
		await openEditor()

		const settled = props().onSaveStarted("inPlace")
		const saved = video("33333333-3333-3333-3333-333333333333")

		act(() => {
			settled(saved)
			props().onDirtyChange(false)
			props().onExit()
		})

		await waitFor(() => {
			expect(screen.queryByTestId("video-editor")).toBeNull()
		})
		expect(harness.splices).toEqual([[UUID, saved, "replace"]])
		expect(harness.disposed).toBe(1)
		expect(usePreviewUnsavedGuardStore.getState().dirty).toBe(false)
	})

	it("shows a save run again after the editor closed as the user's own, its echo arriving first", async () => {
		await openEditor()

		const { onSaveStarted, onDirtyChange, onExit } = props()

		act(() => {
			onSaveStarted("inPlace")(null)
			onDirtyChange(false)
			onExit()
		})
		await screen.findByTestId("player")

		const settled = onSaveStarted("inPlace")
		const saved = video("33333333-3333-3333-3333-333333333333")

		act(() => {
			emitPreviewFileRevised({ item: saved, previousUuid: UUID })
		})
		expect(toast).not.toHaveBeenCalled()

		act(() => {
			settled(saved)
		})
		expect(harness.splices).toEqual([[UUID, saved, "replace"]])
		expect(toast).not.toHaveBeenCalled()
	})

	it("notes a copy beside the file without showing it in the slot", async () => {
		await openEditor()

		const settled = props().onSaveStarted("copy")
		const copy = video("55555555-5555-5555-5555-555555555555", "clip (edited).mp4")

		act(() => {
			settled(copy)
		})

		expect(harness.splices).toEqual([[UUID, copy, "beside"]])
		expect(screen.getByTestId("video-editor")).toBeDefined()
	})

	it("asks before Cancel drops unsaved edits, and leaves edit mode on Discard", async () => {
		await openEditor()

		act(() => {
			props().onCancel()
		})

		expect(await screen.findByRole("alertdialog")).toBeDefined()

		fireEvent.click(screen.getByRole("button", { name: "Discard" }))

		await waitFor(() => {
			expect(screen.queryByTestId("video-editor")).toBeNull()
		})
		expect(harness.disposed).toBe(1)
		expect(usePreviewUnsavedGuardStore.getState().dirty).toBe(false)
	})

	it("never leaves by Escape while an export runs in the editor", async () => {
		await openEditor()

		harness.exporting = true
		fireEvent.keyDown(screen.getByTestId("video-editor"), withCode({ key: "Escape" }))

		await act(async () => {
			await Promise.resolve()
		})

		expect(screen.queryByRole("alertdialog")).toBeNull()
		expect(screen.getByTestId("video-editor")).toBeDefined()

		harness.exporting = false
		fireEvent.keyDown(screen.getByTestId("video-editor"), withCode({ key: "Escape" }))

		expect(await screen.findByRole("alertdialog")).toBeDefined()
	})

	it("offers no Edit for a video outside the drive", async () => {
		render(
			createElement(PreviewOverlay, {
				variant: "sharedIn" as const,
				items: [video()],
				index: 0,
				onStep: vi.fn(),
				onClose: vi.fn(),
				onItemRemoved: vi.fn()
			})
		)

		await act(async () => {
			await Promise.resolve()
		})

		expect(screen.queryByRole("button", { name: "Edit video" })).toBeNull()
	})
})

describe("opening a kept video save again", () => {
	const RECIPE: VideoEditRecipe = { ...identityVideoRecipe(100), keep: [{ start: 10, end: 20 }] }

	function reopen(item = video()) {
		const settled = vi.fn()
		let opening = false

		act(() => {
			opening = requestVideoReopen({
				request: { item, name: "clip.mp4", recipe: RECIPE, info: FAKE_INFO, target: "inPlace" },
				settled
			})
		})

		return { opening, settled }
	}

	function overlay(items = [video()]) {
		return createElement(PreviewOverlay, {
			variant: "drive" as const,
			items,
			index: 0,
			onStep: vi.fn(),
			onClose: vi.fn(),
			onItemRemoved: vi.fn()
		})
	}

	it("opens the shell's preview in the editor with the edits, and closes it with its route", async () => {
		const host = createElement(StrictMode, null, createElement(VideoReopenHost))
		const view = render(host)
		const { opening, settled } = reopen()

		expect(opening).toBe(true)
		await screen.findByTestId("video-editor")
		expect(props().client.initialRecipe).toBe(RECIPE)
		expect(settled).toHaveBeenCalledExactlyOnceWith("ready")
		// Only one preview may hold unsaved edits.
		expect(reopen(video("33333333-3333-3333-3333-333333333333")).opening).toBe(false)

		harness.route = "/settings"
		view.rerender(createElement(StrictMode, null, createElement(VideoReopenHost)))
		expect(screen.queryByRole("dialog")).toBeNull()
	})

	it("gives the request back when the shell's preview closes before the editor opened", async () => {
		harness.hold = true
		render(createElement(VideoReopenHost))

		const { settled } = reopen()

		await waitFor(() => {
			expect(harness.releaseSource).not.toBeNull()
		})
		fireEvent.click(await screen.findByRole("button", { name: "Close" }))
		await act(async () => {
			harness.releaseSource?.()
			await Promise.resolve()
		})

		expect(settled).toHaveBeenCalledExactlyOnceWith("superseded")
	})

	it("opens in the preview already on the video", async () => {
		render(createElement("div", null, overlay(), createElement(VideoReopenHost)))
		await screen.findByTestId("player")

		const { opening, settled } = reopen()

		expect(opening).toBe(true)
		await screen.findByTestId("video-editor")
		expect(props().client.initialRecipe).toBe(RECIPE)
		expect(settled).toHaveBeenCalledExactlyOnceWith("ready")
		expect(screen.getAllByRole("dialog")).toHaveLength(1)
		// The edits there now are never replaced.
		expect(reopen().opening).toBe(false)
	})

	it("does not open over a preview of another file", async () => {
		render(
			createElement(
				"div",
				null,
				overlay([video("33333333-3333-3333-3333-333333333333", "other.mp4")]),
				createElement(VideoReopenHost)
			)
		)
		await screen.findByTestId("player")

		const { opening, settled } = reopen()

		expect(opening).toBe(false)
		expect(settled).not.toHaveBeenCalled()
		expect(screen.queryByTestId("video-editor")).toBeNull()
	})
})
