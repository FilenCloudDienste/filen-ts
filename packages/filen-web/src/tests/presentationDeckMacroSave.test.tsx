// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createElement, createRef, useEffect } from "react"
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"

// A macro run's [Keep changes] saves the deck and keeps the prompt (and the autosave pause) unless the file was stored.
// The deck's save adapter takes its outcome from the overlay's save, which ends only once the upload ended: a save whose
// writer finished but whose upload failed, or one whose edits could not be read, is a failed save, never a kept one.

const harness = vi.hoisted(() => ({
	// The overlay's editing side, as the deck editor receives it.
	editing: null as { requestSave: () => Promise<boolean> } | null,
	// The upload's answer.
	upload: Promise.resolve({ status: "error" }) as Promise<unknown>,
	// What the deck's save source does when the overlay asks it for its edits.
	source: (): Promise<unknown> => Promise.reject(new Error("unset")),
	// The deck macro host's dependencies, as the deck hook builds them.
	hostDeps: null as { save: () => Promise<void> } | null,
	toasts: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }
}))

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("sonner", () => ({ toast: harness.toasts }))
vi.mock("@tanstack/react-router", () => ({
	useBlocker: () => ({ status: "idle" }),
	useNavigate: () => vi.fn(),
	useRouterState: () => "/drive"
}))
vi.mock("@/lib/keymap/useAction", () => ({ useAction: vi.fn(), IN_EDITORS: {}, IN_EDITORS_AND_FIELDS: {} }))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => true }))
vi.mock("@/features/preview/lib/previewCache", async () => ({
	...(await vi.importActual<typeof import("@/features/preview/lib/previewCache")>("@/features/preview/lib/previewCache")),
	loadPreviewBytes: () => Promise.resolve()
}))
vi.mock("@/features/drive/lib/previewSave.logic", async () => ({
	...(await vi.importActual<typeof import("@/features/drive/lib/previewSave.logic")>("@/features/drive/lib/previewSave.logic")),
	runPreviewSave: () => harness.upload
}))
vi.mock("@/features/presentation/components/presentationViewer", () => ({
	PresentationViewer: ({
		editing
	}: {
		editing?: { saveRef: { current: unknown }; onDirtyChange: (dirty: boolean) => void; requestSave: () => Promise<boolean> }
	}) => {
		useEffect(() => {
			if (editing === undefined) return

			harness.editing = editing
			editing.saveRef.current = () => harness.source()
			editing.onDirtyChange(true)
		}, [editing])

		return null
	}
}))
vi.mock("@/features/presentation/lib/macroDeck", () => ({
	DeckMacroHost: class {
		readonly adapter = {}

		constructor(deps: { save: () => Promise<void> }) {
			harness.hostDeps = deps
		}
	},
	deckTriggerShape: vi.fn()
}))
vi.mock("@/features/office/macros/useMacroDocument", () => ({
	useMacroDocument: () => ({ enabled: false, notInFile: vi.fn(), trigger: vi.fn() })
}))

import "@/lib/i18n"
import { errorLabel } from "@/lib/i18n/errorLabel"
import type { ErrorDTO } from "@/lib/sdk/errors"
import { registerAllActions } from "@/lib/keymap/actions"
import { usePreviewUnsavedGuardStore } from "@/features/preview/store/usePreviewUnsavedGuard"
import { narrowItem } from "@/features/drive/lib/item"
import { PreviewOverlay } from "@/features/preview/components/previewOverlay"
import { useDeckMacros, type DeckMacrosInput } from "@/features/presentation/hooks/useDeckMacros"

registerAllActions()

const UPLOAD_FAILED: ErrorDTO = {
	species: "sdk",
	kind: "MaxStorageReached",
	message: "MaxStorageReached message",
	label: "MaxStorageReached label"
}

function deck() {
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
				name: "deck.pptm",
				mime: "application/vnd.ms-powerpoint.presentation.macroEnabled.12",
				modified: 1_700_000_000_000n,
				size: 1_024n,
				key: "key",
				version: 2
			}
		}
	})
}

// The edits a deck session hands the overlay, its writer having written the whole file.
function writtenEdits() {
	return Promise.resolve({
		kind: "port",
		port: { close: vi.fn() },
		announced: Promise.resolve(true),
		result: Promise.resolve({ kind: "written" }),
		commit: () => Promise.resolve({ dirty: false }),
		abandon: () => Promise.resolve()
	})
}

beforeEach(() => {
	harness.editing = null
	harness.hostDeps = null
	harness.upload = Promise.resolve({ status: "error", dto: UPLOAD_FAILED })
	harness.source = () => Promise.reject(new Error("unset"))
	usePreviewUnsavedGuardStore.setState({ dirty: false, logoutRequest: null })
	vi.clearAllMocks()
})

afterEach(() => {
	cleanup()
	usePreviewUnsavedGuardStore.setState({ dirty: false, logoutRequest: null })
})

async function overlaySave(): Promise<() => Promise<boolean>> {
	render(
		createElement(PreviewOverlay, {
			variant: "drive" as const,
			items: [deck()],
			index: 0,
			onStep: vi.fn(),
			onClose: vi.fn(),
			onItemRemoved: vi.fn()
		})
	)

	await waitFor(() => {
		expect(harness.editing).not.toBeNull()
	})

	const editing = harness.editing

	if (editing === null) throw new Error("no editing side")

	return editing.requestSave
}

function deckSave(
	requestSave: () => Promise<boolean>,
	unsaved: { dirty: boolean; pending: boolean; drafted?: boolean } = { dirty: true, pending: false }
): () => Promise<void> {
	const input = {
		deck: { info: undefined, session: undefined },
		editor: { store: { getSnapshot: () => ({ dirty: unsaved.dirty }) }, drafted: unsaved.drafted === true },
		text: { pending: unsaved.pending },
		item: deck(),
		fileName: "deck.pptm",
		anon: false,
		rootRef: createRef<HTMLElement>(),
		requestSave
	} as unknown as DeckMacrosInput

	renderHook(() => useDeckMacros(input))

	const deps = harness.hostDeps

	if (deps === null) throw new Error("no host")

	return deps.save
}

describe("a macro run's save of the deck", () => {
	it("fails when the upload fails after the writer reported the file written", async () => {
		harness.source = writtenEdits

		const save = deckSave(await overlaySave())

		await act(async () => {
			await expect(save()).rejects.toThrow()
		})
		expect(harness.toasts.error).toHaveBeenCalledWith(errorLabel(UPLOAD_FAILED))
	})

	it("fails, and can be asked again, when the deck's edits could not be read", async () => {
		harness.source = () => Promise.reject(new Error("the draft did not flush"))

		const save = deckSave(await overlaySave())

		await act(async () => {
			await expect(save()).rejects.toThrow()
		})
		expect(harness.toasts.error).toHaveBeenCalledWith("This file couldn't be saved.")

		// The next [Keep changes] starts its own save and is answered by it.
		harness.source = writtenEdits

		await act(async () => {
			await expect(save()).rejects.toThrow()
		})
		expect(harness.toasts.error).toHaveBeenLastCalledWith(errorLabel(UPLOAD_FAILED))
	})

	it("is kept once the overlay stored the file, and fails when no save started", async () => {
		const stored = deckSave(() => Promise.resolve(true))

		await expect(stored()).resolves.toBeUndefined()

		const none = deckSave(() => Promise.resolve(false))

		await expect(none()).rejects.toThrow()
	})

	it("is kept without a save when nothing is unsaved (the user saved the run's changes already)", async () => {
		const requestSave = vi.fn(() => Promise.resolve(false))
		const clean = deckSave(requestSave, { dirty: false, pending: false })

		await expect(clean()).resolves.toBeUndefined()
		expect(requestSave).not.toHaveBeenCalled()

		// Typing the worker has not answered yet is unsaved: that still goes through the save.
		const typing = deckSave(requestSave, { dirty: false, pending: true })

		await expect(typing()).rejects.toThrow()
		expect(requestSave).toHaveBeenCalledTimes(1)

		// So is an Outline view field's text not sent yet.
		const drafted = deckSave(requestSave, { dirty: false, pending: false, drafted: true })

		await expect(drafted()).rejects.toThrow()
		expect(requestSave).toHaveBeenCalledTimes(2)
	})
})
