// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createElement, useEffect, useSyncExternalStore } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"

// A spreadsheet's session marks a stored save in its worker, so its unsaved bit clears a while after the upload: the
// save settles only then, and what was asked for during it (a save, an autosave, a close) sees the workbook clean.

const harness = vi.hoisted(() => ({
	// The session: the edit it is at, and the edit last marked saved.
	version: 1,
	saved: 0,
	listeners: new Set<() => void>(),
	commitFails: false,
	// The worker's pending answers to commit.
	answers: [] as (() => void)[],
	uploads: [] as (() => void)[],
	uploadCount: 0,
	autosave: undefined as (() => boolean) | undefined,
	actions: new Map<string, (event: KeyboardEvent) => void>()
}))

function changed(): void {
	for (const listener of harness.listeners) {
		listener()
	}
}

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() } }))
vi.mock("@tanstack/react-router", () => ({
	useBlocker: () => ({ status: "idle" }),
	useNavigate: () => vi.fn(),
	useRouterState: () => "/drive"
}))
vi.mock("@/lib/keymap/useAction", () => ({
	useAction: (id: string, handler: (event: KeyboardEvent) => void) => {
		harness.actions.set(id, handler)

		return () => undefined
	},
	IN_EDITORS: {},
	IN_EDITORS_AND_FIELDS: {}
}))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => true }))
vi.mock("@/features/drive/lib/actions", async () => ({
	...(await vi.importActual<typeof import("@/features/drive/lib/actions")>("@/features/drive/lib/actions")),
	currentRootUuid: () => "00000000-0000-0000-0000-0000000000aa"
}))
vi.mock("@/features/drive/lib/previewSave.logic", async () => ({
	...(await vi.importActual<typeof import("@/features/drive/lib/previewSave.logic")>("@/features/drive/lib/previewSave.logic")),
	// Each upload ends when the test says so.
	runPreviewSave: (_deps: unknown, request: { item: unknown }) =>
		new Promise(resolve => {
			harness.uploadCount++
			harness.uploads.push(() => {
				resolve({ status: "success", item: request.item })
			})
		})
}))
vi.mock("@/features/spreadsheet/sheetViewer", () => {
	function subscribe(listener: () => void): () => void {
		harness.listeners.add(listener)

		return () => harness.listeners.delete(listener)
	}

	function SheetViewer({
		saveRef,
		onDirtyChange,
		onAutosave
	}: {
		saveRef: { current: unknown }
		onDirtyChange: (dirty: boolean) => void
		onAutosave?: () => boolean
	}) {
		const dirty = useSyncExternalStore(subscribe, () => harness.version !== harness.saved)

		useEffect(() => {
			saveRef.current = () => {
				const version = harness.version

				return Promise.resolve({
					bytes: new Uint8Array([version]),
					commit: async () => {
						await new Promise<void>(resolve => {
							harness.answers.push(resolve)
						})

						if (harness.commitFails) {
							throw new Error("the session is closed")
						}

						harness.saved = version
						changed()
					}
				})
			}
			harness.autosave = onAutosave
		}, [saveRef, onAutosave])

		useEffect(() => {
			onDirtyChange(dirty)
		}, [dirty, onDirtyChange])

		return null
	}

	return { SheetViewer }
})

import "@/lib/i18n"
import { registerAllActions } from "@/lib/keymap/actions"
import { usePreviewUnsavedGuardStore } from "@/features/preview/store/usePreviewUnsavedGuard"
import { narrowItem } from "@/features/drive/lib/item"
import { PreviewOverlay } from "@/features/preview/components/previewOverlay"
import { withCode } from "@/tests/support/keys"

registerAllActions()

function budget() {
	return narrowItem({
		uuid: "11111111-1111-1111-1111-111111111111",
		stableUUID: undefined,
		parent: "22222222-2222-2222-2222-222222222222",
		size: 1_024n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 1_700_000_000_000n,
		chunks: 1n,
		canMakeThumbnail: false,
		meta: {
			type: "decoded",
			data: {
				name: "budget.xlsx",
				mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
				modified: 1_700_000_000_000n,
				size: 1_024n,
				key: "key",
				version: 2
			}
		}
	})
}

beforeEach(() => {
	harness.version = 1
	harness.saved = 0
	harness.listeners.clear()
	harness.commitFails = false
	harness.answers = []
	harness.uploads = []
	harness.uploadCount = 0
	harness.autosave = undefined
	usePreviewUnsavedGuardStore.setState({ dirty: false, logoutRequest: null })
})

afterEach(() => {
	cleanup()
	usePreviewUnsavedGuardStore.setState({ dirty: false, logoutRequest: null })
})

function pressSave(): void {
	const handler = harness.actions.get("preview.save")

	if (handler === undefined) throw new Error("no save action")

	handler(new KeyboardEvent("keydown", { key: "s", ctrlKey: true }))
}

// The workbook open with an edit, its first save uploading.
async function uploading(): Promise<() => void> {
	const onClose = vi.fn()

	render(
		createElement(PreviewOverlay, {
			variant: "drive" as const,
			items: [budget()],
			index: 0,
			onStep: vi.fn(),
			onClose,
			onItemRemoved: vi.fn()
		})
	)

	await screen.findByRole("button", { name: "Save" })
	await waitFor(() => {
		expect(usePreviewUnsavedGuardStore.getState().dirty).toBe(true)
	})
	act(pressSave)
	await waitFor(() => {
		expect(harness.uploads).toHaveLength(1)
	})

	return onClose
}

async function settle(steps: (() => void)[]): Promise<void> {
	await act(async () => {
		steps.shift()?.()
		await new Promise(resolve => setTimeout(resolve, 0))
	})
}

// The upload ends, and once the overlay rendered that, the worker answers its commit.
async function finishUpload(): Promise<void> {
	await settle(harness.uploads)
	await settle(harness.answers)
}

describe("PreviewOverlay — a spreadsheet's save and its session's own mark", () => {
	it("uploads once for a second Save during the first", async () => {
		await uploading()
		act(pressSave)
		await finishUpload()

		expect(harness.uploadCount).toBe(1)
		expect(usePreviewUnsavedGuardStore.getState().dirty).toBe(false)
	})

	it("uploads once for an idle autosave meeting a save", async () => {
		await uploading()

		let started: boolean | undefined

		act(() => {
			started = harness.autosave?.()
		})
		expect(started).toBe(false)
		await finishUpload()

		expect(harness.uploadCount).toBe(1)
	})

	it("closes once the save settled, for an Escape during it", async () => {
		const onClose = await uploading()

		fireEvent.keyDown(document.activeElement ?? document.body, withCode({ key: "Escape" }))
		expect(onClose).not.toHaveBeenCalled()
		await finishUpload()

		expect(onClose).toHaveBeenCalledTimes(1)
	})

	it("saves again for a Save asked for over an edit made during the upload", async () => {
		await uploading()
		act(() => {
			harness.version++
			changed()
		})
		act(pressSave)
		await finishUpload()
		expect(harness.uploadCount).toBe(2)

		await finishUpload()
		expect(harness.uploadCount).toBe(2)
		expect(usePreviewUnsavedGuardStore.getState().dirty).toBe(false)
	})

	it("ends the save when the session cannot mark it, its edits still unsaved", async () => {
		harness.commitFails = true
		await uploading()
		await finishUpload()

		expect(usePreviewUnsavedGuardStore.getState().dirty).toBe(true)
		harness.commitFails = false
		act(pressSave)
		await waitFor(() => {
			expect(harness.uploadCount).toBe(2)
		})
		await finishUpload()
		expect(usePreviewUnsavedGuardStore.getState().dirty).toBe(false)
	})
})
