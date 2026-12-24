// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import type { ReactNode } from "react"
import "@/lib/i18n"
import type { PdfEditSessionModel } from "@filen/office/react/pdfedit"
import type { PdfEditPhase } from "@/features/pdf/session/swap"
import type { PdfEngine } from "@/features/pdf/session/engineWorker"
import type { PdfSaveActionDeps } from "@/features/pdf/session/pdfEditActions"
import { PreviewReplaceContext, type PreviewReplaceMake } from "@/features/preview/lib/previewReplace"
import type { DriveItem } from "@/features/drive/lib/item"
import { linkedFileItem } from "@/tests/fixtures/sdk"

// Open on a saved copy's toast: the PDF it was made from stays unsaved, so in a preview overlay the copy takes its place
// through the overlay's own question, and never once the PDF is no longer on screen.

const { copy, toasts } = vi.hoisted(() => ({
	copy: { item: null as DriveItem | null },
	toasts: [] as { readonly action?: { readonly label: string; readonly onClick: () => void } }[]
}))

vi.mock("sonner", () => ({
	toast: {
		success: (_title: string, options: (typeof toasts)[number] = {}) => {
			toasts.push(options)
		},
		error: () => undefined,
		info: () => undefined,
		warning: () => undefined
	}
}))

vi.mock("@/features/pdf/session/pdfEditActions", () => ({
	pdfEditActions: (deps: () => PdfSaveActionDeps | null) => ({
		saveCopy: () => {
			deps()?.onCopied("contract copy.pdf", copy.item ?? undefined)

			return Promise.resolve()
		},
		saveCopyAs: () => Promise.resolve({ status: "cancelled" }),
		saveVersion: () => Promise.reject(new Error("not saved here"))
	})
}))

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvKeys: () => Promise.resolve([]),
	kvDelete: () => Promise.resolve(),
	kvGet: () => Promise.resolve(null),
	kvHas: () => Promise.resolve(false),
	kvEntriesJson: () => Promise.resolve([]),
	kvEntriesJsonInSlices: () => Promise.resolve([]),
	kvDeletePrefix: () => Promise.resolve(),
	kvDeleteIfAt: () => Promise.resolve([]),
	isMissingStorageMethod: () => false
}))

const { usePdfEdit } = await import("@/features/pdf/session/usePdfEdit")

const HOST = { writable: true, onDirtyChange: () => undefined, saveRef: { current: null }, onSave: () => false }

const SNAPSHOT = {
	state: {
		revision: 1,
		pageCount: 1,
		dirty: true,
		canUndo: true,
		canRedo: false,
		signatures: { fields: [] },
		restrictions: { owner: true, edit: true, annotate: true, form: true, assemble: true, print: true },
		tools: { content: null },
		encryption: { method: "None", access: "owner" },
		security: { pending: null },
		ownFile: false
	},
	pending: 0,
	document: { facts: { signatures: null } }
}

// The edited PDF, a copy of it saved: the toast's Open.
async function savedCopy(replace: ((make: PreviewReplaceMake) => void) | undefined, onOpenFile: (item: DriveItem) => void) {
	const item = linkedFileItem("contract.pdf")
	const rendered = renderHook(() => usePdfEdit(item, "authed", HOST, { onOpenFile }), {
		wrapper: ({ children }: { children: ReactNode }) => <PreviewReplaceContext value={replace}>{children}</PreviewReplaceContext>
	})
	const session = {
		subscribe: () => () => undefined,
		getSnapshot: () => SNAPSHOT,
		dispatch: () => Promise.resolve({}),
		engine: { call: () => Promise.resolve(null) }
	} as unknown as PdfEditSessionModel
	const engine = { close: () => Promise.resolve({ heapBytes: 0 }), client: { call: () => Promise.resolve(null) } } as unknown as PdfEngine
	const phase: PdfEditPhase = { kind: "editing", engine, session, startedMs: 0, respawned: false, saving: false }

	act(() => {
		;(rendered.result.current.swap as unknown as { set: (phase: PdfEditPhase) => void }).set(phase)
	})
	await act(async () => {
		rendered.result.current.history?.saveAsCopy()
		await Promise.resolve()
	})

	const open = toasts.at(-1)?.action?.onClick

	if (open === undefined) throw new Error("no Open on the toast")

	return { open, unmount: rendered.unmount }
}

beforeEach(() => {
	toasts.length = 0
	copy.item = linkedFileItem("contract copy.pdf", { uuid: "cccccccc-0000-0000-0000-000000000001" })
})

describe("Open on a saved copy's toast", () => {
	it("asks the overlay to put the copy in the PDF's place", async () => {
		const onOpenFile = vi.fn()
		const replace = vi.fn<(make: PreviewReplaceMake) => void>()
		const { open } = await savedCopy(replace, onOpenFile)

		open()

		expect(onOpenFile).not.toHaveBeenCalled()
		expect(replace).toHaveBeenCalledTimes(1)

		// Allowed: the copy opens at once.
		const calls: unknown[] = []

		replace.mock.calls[0]?.[0](
			item => calls.push(item),
			() => calls.push("settled")
		)
		expect(calls).toEqual([copy.item, "settled"])
	})

	it("opens the copy directly outside an overlay", async () => {
		const onOpenFile = vi.fn()
		const { open } = await savedCopy(undefined, onOpenFile)

		open()

		expect(onOpenFile).toHaveBeenCalledExactlyOnceWith(copy.item)
	})

	it("does nothing once the PDF is no longer on screen", async () => {
		const onOpenFile = vi.fn()
		const replace = vi.fn()

		for (const context of [replace, undefined]) {
			const { open, unmount } = await savedCopy(context, onOpenFile)

			unmount()
			open()
		}

		expect(replace).not.toHaveBeenCalled()
		expect(onOpenFile).not.toHaveBeenCalled()
	})
})
