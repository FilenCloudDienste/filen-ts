// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createElement, useEffect } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import type { File as SdkFile } from "@filen/sdk-rs"
import type { DriveItem } from "@/features/drive/lib/item"
import type { VideoEditorProps } from "@/features/preview/videoEdit/components/videoEditor"
import { FAKE_INFO } from "@/tests/support/fakeVideoEditClient"

// A version of the video saved elsewhere while an export of it runs: an export to a copy makes no version of the
// video, so the newer one is shown (or asked about) at once; an in-place export holds it until it ends.

const harness = vi.hoisted(() => ({ props: null as VideoEditorProps | null }))

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }) }))
vi.mock("@tanstack/react-router", () => ({
	useBlocker: () => ({ status: "idle" }),
	useNavigate: () => vi.fn(),
	useRouterState: () => "/drive"
}))
vi.mock("@/lib/keymap/useAction", () => ({ useAction: vi.fn(), IN_EDITORS: {}, IN_EDITORS_AND_FIELDS: {} }))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => true }))
vi.mock("@/features/drive/lib/actions", async () => ({
	...(await vi.importActual<typeof import("@/features/drive/lib/actions")>("@/features/drive/lib/actions")),
	currentRootUuid: () => "00000000-0000-0000-0000-0000000000aa"
}))
vi.mock("@/features/photos/queries/photos", () => ({ splicePhotoSave: vi.fn() }))
vi.mock("@/features/preview/components/mediaViewer", () => ({ MediaViewer: () => createElement("div", { "data-testid": "player" }) }))
vi.mock("@/features/preview/videoEdit/client", () => ({
	createVideoEditClient: () => ({ loadSource: () => Promise.resolve({ ...FAKE_INFO, previewable: true }), dispose: vi.fn() })
}))
vi.mock("@/features/preview/videoEdit/components/videoEditor", () => ({
	VideoEditor: (props: VideoEditorProps) => {
		const { onDirtyChange } = props

		harness.props = props

		useEffect(() => {
			onDirtyChange(true)
		}, [onDirtyChange])

		return createElement("div", { "data-testid": "video-editor" }, props.title)
	}
}))

import "@/lib/i18n"
import { registerAllActions } from "@/lib/keymap/actions"
import { usePreviewUnsavedGuardStore } from "@/features/preview/store/usePreviewUnsavedGuard"
import { emitPreviewFileRevised, emitPreviewItemRemoved } from "@/features/preview/lib/previewReconcile"
import { narrowItem } from "@/features/drive/lib/item"
import { PreviewOverlay } from "@/features/preview/components/previewOverlay"

registerAllActions()

const UUID: SdkFile["uuid"] = "11111111-1111-1111-1111-111111111111"
const LINEAGE: SdkFile["uuid"] = "99999999-9999-9999-9999-999999999999"
const ASKED = "This file changed elsewhere"
const DELETED = "This file was deleted elsewhere"

function video(uuid: SdkFile["uuid"], name: string, stableUUID: SdkFile["stableUUID"]): DriveItem {
	const file: SdkFile = {
		uuid,
		stableUUID,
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

const theirs = video("33333333-3333-3333-3333-333333333333", "theirs.mp4", LINEAGE)
const copy = video("55555555-5555-5555-5555-555555555555", "clip (edited).mp4", "66666666-6666-6666-6666-666666666666")

function props(): VideoEditorProps {
	if (harness.props === null) {
		throw new Error("the editor never opened")
	}

	return harness.props
}

const onItemRemoved = vi.fn()

async function openEditor(): Promise<void> {
	render(
		createElement(PreviewOverlay, {
			variant: "drive" as const,
			items: [video(UUID, "clip.mp4", LINEAGE)],
			index: 0,
			onStep: vi.fn(),
			onClose: vi.fn(),
			onItemRemoved
		})
	)

	fireEvent.click(await screen.findByRole("button", { name: "Edit video" }))
	await screen.findByTestId("video-editor")
	await waitFor(() => {
		expect(usePreviewUnsavedGuardStore.getState().dirty).toBe(true)
	})
}

// The editor's Continue in background.
async function leaveEditor(): Promise<void> {
	act(() => {
		props().onDirtyChange(false)
		props().onExit()
	})
	await screen.findByTestId("player")
}

function reviseElsewhere(): void {
	act(() => {
		emitPreviewFileRevised({ item: theirs })
	})
}

beforeEach(() => {
	harness.props = null
	onItemRemoved.mockClear()
	usePreviewUnsavedGuardStore.setState({ dirty: false, logoutRequest: null })
})

afterEach(() => {
	cleanup()
	usePreviewUnsavedGuardStore.setState({ dirty: false, logoutRequest: null })
})

describe("PreviewOverlay: a video changed elsewhere during its export", () => {
	it("shows the newer version at once while a copy is exported in the background", async () => {
		await openEditor()

		const settled = props().onSaveStarted("copy")

		await leaveEditor()
		reviseElsewhere()

		expect(screen.getByRole("dialog", { name: "theirs.mp4" })).toBeDefined()

		act(() => {
			settled(copy)
		})

		expect(screen.getByRole("dialog", { name: "theirs.mp4" })).toBeDefined()
	})

	it("asks at once over the edits while a copy is exported in the editor", async () => {
		await openEditor()

		const settled = props().onSaveStarted("copy")

		reviseElsewhere()

		expect(screen.getByText(ASKED)).toBeDefined()

		act(() => {
			settled(null)
		})

		expect(screen.getByText(ASKED)).toBeDefined()
	})

	it("shows the newer version instead of asking once the copy exported in the editor landed", async () => {
		await openEditor()

		const settled = props().onSaveStarted("copy")

		reviseElsewhere()

		expect(screen.getByText(ASKED)).toBeDefined()

		// As the editor ends a finished export.
		act(() => {
			settled(copy)
			props().onDirtyChange(false)
			props().onExit()
		})

		expect(screen.queryByText(ASKED)).toBeNull()
		expect(screen.getByRole("dialog", { name: "theirs.mp4" })).toBeDefined()
		expect(screen.getByTestId("player")).toBeDefined()
	})

	it("drops the video trashed elsewhere instead of asking on once the copy exported in the editor landed", async () => {
		await openEditor()

		const settled = props().onSaveStarted("copy")

		act(() => {
			emitPreviewItemRemoved(UUID)
		})

		expect(screen.getByText(DELETED)).toBeDefined()

		act(() => {
			settled(copy)
			props().onDirtyChange(false)
			props().onExit()
		})

		expect(screen.queryByText(DELETED)).toBeNull()
		expect(onItemRemoved).toHaveBeenCalledWith(UUID)
	})

	it.each([
		["shows the newer version", reviseElsewhere, "Save mine as copy", "theirs.mp4", 0],
		[
			"drops the video trashed elsewhere",
			() => {
				act(() => {
					emitPreviewItemRemoved(UUID)
				})
			},
			"Save as new file",
			"clip.mp4",
			1
		]
	])("%s once the copy exported in answer to the question landed", async (_, change, answer, shown, removals) => {
		await openEditor()

		const saveCopy = vi.fn()

		props().commandsRef.current = { exporting: () => false, openSave: vi.fn(), saveCopy }
		change()
		fireEvent.click(screen.getByRole("button", { name: answer }))

		expect(saveCopy).toHaveBeenCalledOnce()
		expect(onItemRemoved).not.toHaveBeenCalled()
		expect(screen.getByRole("dialog", { name: "clip.mp4" })).toBeDefined()

		const settled = props().onSaveStarted("copy")

		act(() => {
			settled(copy)
			props().onDirtyChange(false)
			props().onExit()
		})

		expect(screen.getByRole("dialog", { name: shown })).toBeDefined()
		expect(onItemRemoved).toHaveBeenCalledTimes(removals)
	})

	it("holds the newer version until an in-place export ends", async () => {
		await openEditor()

		const settled = props().onSaveStarted("inPlace")

		await leaveEditor()
		reviseElsewhere()

		expect(screen.getByRole("dialog", { name: "clip.mp4" })).toBeDefined()

		act(() => {
			settled(null)
		})

		expect(screen.getByRole("dialog", { name: "theirs.mp4" })).toBeDefined()
	})
})
