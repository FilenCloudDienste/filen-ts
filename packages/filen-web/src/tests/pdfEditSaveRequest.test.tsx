// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { StrictMode, useEffect } from "react"
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react"
import "@/lib/i18n"
import type { PdfEditSessionModel } from "@filen/office/react/pdfedit"
import type { PdfEditPhase } from "@/features/pdf/session/swap"
import type { PdfEngine } from "@/features/pdf/session/engineWorker"
import type { PdfToolSaveOutcome } from "@/features/pdf/tools/registry"
import type { PdfSigningRequest } from "@/features/pdf/signing/signDocument"
import type { DriveItem } from "@/features/drive/lib/item"
import type { PresentationSaveEdits } from "@/features/drive/lib/previewSave.logic"
import { linkedFileItem, ownedFileItem } from "@/tests/fixtures/sdk"
import { testUuid } from "@/tests/support/uuid"
import { toast } from "sonner"

// The viewer's editing hook as a tool's save request goes through it: the overlay's Save refused before the save
// itself (a flatten that fails, a hold taken during a tool's step) still ends the request, a signing save skips the
// flatten, and the viewer going away releases the second PDFs held for inserting after the editor closed. Changes the
// document does not hold yet count as unsaved, a flatten the document refuses is no part of a save, and a signing the
// document has no memory for opens the editor again on the saved file. Deleting the earlier versions a save offers moves
// the editor off the version it still reads first, and holds changes until the offer is answered.

vi.mock("@/features/pdf/save/remoteChange", () => ({
	checkRemoteHead: vi.fn(() => Promise.reject(new Error("offline")))
}))

vi.mock("@/features/pdf/session/engineWorker", { spy: true })
vi.mock("@/features/pdf/save/pdfSave", { spy: true })
vi.mock("@/features/pdf/save/earlierVersions", () => ({ deleteEarlierVersions: vi.fn(() => Promise.resolve(true)) }))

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
const { PdfEditSwap } = await import("@/features/pdf/session/swap")
const { formOverlaySession } = await import("@/features/pdf/session/fieldOverlay.logic")
const { PdfPagesController } = await import("@/features/pdf/pages/pagesController")
const { checkRemoteHead } = await import("@/features/pdf/save/remoteChange")
const { savePdfVersion } = await import("@/features/pdf/save/pdfSave")
const { openPdfEngine } = await import("@/features/pdf/session/engineWorker")
const { deleteEarlierVersions } = await import("@/features/pdf/save/earlierVersions")

const STATE = {
	revision: 1,
	pageCount: 1,
	dirty: true,
	canUndo: true,
	canRedo: false,
	undoLabel: null,
	redoLabel: null,
	changes: [],
	versions: 1,
	signatures: { fields: [] },
	restrictions: { owner: true, edit: true, annotate: true, form: true, assemble: true, print: true },
	tools: { content: null },
	encryption: { method: "None", access: "owner" },
	security: { pending: null },
	form: { fields: 0, scripts: false, xfa: "none" },
	redacting: false,
	tagged: false,
	ownFile: false,
	fileBehind: false
}

// An editor session whose commands are recorded; `flatten` decides how annotations.flatten ends.
function fakeSession(
	flatten: () => Promise<unknown> = () => Promise.resolve({}),
	state: Partial<Record<keyof typeof STATE, unknown>> = {}
) {
	const dispatched: string[] = []
	const snapshot = { state: { ...STATE, ...state }, pending: 0, document: { facts: { signatures: null } } }
	const session = {
		subscribe: () => () => undefined,
		getSnapshot: () => snapshot,
		dispatch: (command: string) => {
			dispatched.push(command)

			return command === "annotations.flatten" ? flatten() : Promise.resolve({ pages: [], state: STATE, widgets: [] })
		},
		discardSignature: () => Promise.resolve({}),
		engine: { call: () => Promise.resolve(null) }
	} as unknown as PdfEditSessionModel

	return { session, dispatched }
}

function editing(swap: InstanceType<typeof PdfEditSwap>, session: PdfEditSessionModel): void {
	const engine = { close: () => Promise.resolve({ heapBytes: 0 }), client: { call: () => Promise.resolve(null) } } as unknown as PdfEngine
	const phase: PdfEditPhase = { kind: "editing", engine, session, startedMs: 0, respawned: false, saving: false }

	act(() => {
		;(swap as unknown as { set: (phase: PdfEditPhase) => void }).set(phase)
	})
}

// The hook with an overlay whose Save runs the hook's save source, as the preview overlay does.
function mount(file: Partial<{ size: bigint }> = {}) {
	const saves: Promise<unknown>[] = []
	const dirty = vi.fn()
	const view: { current: ReturnType<typeof usePdfEdit> | null } = { current: null }
	const host = {
		writable: true,
		onDirtyChange: dirty,
		saveRef: { current: null },
		onSave: () => {
			const source = view.current?.saveSource ?? null

			if (source === null) return false

			saves.push(source({ auto: false }).catch(() => undefined))

			return true
		}
	}
	const base = linkedFileItem("contract.pdf")
	const item = { ...base, data: { ...base.data, ...file } } as DriveItem
	const rendered = renderHook(() => {
		const current = usePdfEdit(item, "authed", host)

		view.current = current

		return current
	})

	return { rendered, saves, dirty }
}

afterEach(() => {
	vi.useRealTimers()
	vi.restoreAllMocks()
	vi.mocked(openPdfEngine).mockClear()
})

describe("a tool's save request", () => {
	it("ends as failed when the flatten before the save fails, and the next Save is not the tool's", async () => {
		const { rendered } = mount()
		const { session, dispatched } = fakeSession(() => Promise.reject(new Error("flatten refused")))

		editing(rendered.result.current.swap, session)
		act(() => {
			rendered.result.current.history?.flatten?.toggle()
		})

		const outcome = await act(() => rendered.result.current.toolContext.host.save({ kind: "version" }))

		expect(outcome.status).toBe("failed")
		expect(dispatched).toEqual(["annotations.flatten"])

		// A later plain Save takes no request: a second tool save asks and ends on its own.
		const second = await act(() => rendered.result.current.toolContext.host.save({ kind: "version" }))

		expect(second.status).toBe("failed")
		expect(dispatched).toEqual(["annotations.flatten", "annotations.flatten"])
		rendered.unmount()
	})

	it("waits for a hold taken during a tool's step instead of handing the save to a source that refuses it", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		const { rendered, saves } = mount()
		const { session } = fakeSession()

		editing(rendered.result.current.swap, session)

		let release: () => void = () => undefined

		act(() => {
			release = rendered.result.current.swap.hold()
		})

		let outcome: PdfToolSaveOutcome | null = null

		void rendered.result.current.toolContext.host.save({ kind: "version" }).then(ended => {
			outcome = ended
		})
		// Far past the 20 tries of a save that cannot start: the hold is waited for, the overlay never asked.
		await act(() => vi.advanceTimersByTimeAsync(5_000))
		expect(saves).toHaveLength(0)
		expect(outcome).toBeNull()

		act(() => {
			release()
		})
		await act(() => vi.advanceTimersByTimeAsync(100))
		vi.useRealTimers()
		await waitFor(() => {
			expect(outcome).not.toBeNull()
		})
		expect(saves).toHaveLength(1)
		// The save ran (and failed on the remote check): it was the tool's, not refused for the hold.
		expect(outcome).toMatchObject({ status: "failed" })
		rendered.unmount()
	})

	it("stops waiting on a hold once a Save during it ended the request", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		const { rendered, saves } = mount()
		const { session } = fakeSession()

		editing(rendered.result.current.swap, session)

		let release: () => void = () => undefined

		act(() => {
			release = rendered.result.current.swap.hold()
		})

		let outcome: PdfToolSaveOutcome | null = null

		void rendered.result.current.toolContext.host.save({ kind: "version" }).then(ended => {
			outcome = ended
		})
		await act(() => vi.advanceTimersByTimeAsync(200))
		expect(saves).toHaveLength(0)

		// The overlay's Save run directly while the hold is on (as a click would): refused, the request ends.
		const source = rendered.result.current.saveSource

		expect(source).not.toBeNull()
		await act(async () => {
			saves.push(source?.({ auto: false }).catch(() => undefined) ?? Promise.resolve())
			// The waiting poll sees the request ended on its next tick.
			await vi.advanceTimersByTimeAsync(100)
		})
		expect(outcome).toEqual({ status: "cancelled" })

		// The hold ends: the abandoned request does not hand the overlay a save.
		act(() => {
			release()
		})
		await act(() => vi.advanceTimersByTimeAsync(500))
		expect(saves).toHaveLength(1)
		rendered.unmount()
	})

	it("ends as cancelled when the save source refuses because another save holds the document", async () => {
		const { rendered } = mount()
		const { session } = fakeSession()

		editing(rendered.result.current.swap, session)
		act(() => {
			rendered.result.current.swap.hold()
		})

		// The overlay's Save run directly while the hold is on (as a click would): the parked request ends.
		let outcome: PdfToolSaveOutcome | null = null
		const swap = rendered.result.current.swap
		const snapshot = vi.spyOn(swap, "getSnapshot")

		// requestSave reads the phase as unheld once, as it would just before the hold was taken.
		snapshot.mockImplementationOnce(() => ({ kind: "view" }))
		void rendered.result.current.toolContext.host.save({ kind: "version" }).then(ended => {
			outcome = ended
		})
		await waitFor(() => {
			expect(outcome).toEqual({ status: "cancelled" })
		})
		rendered.unmount()
	})

	it("skips the flatten for a signing save", async () => {
		const { rendered } = mount()
		const { session, dispatched } = fakeSession()

		editing(rendered.result.current.swap, session)
		act(() => {
			rendered.result.current.history?.flatten?.toggle()
		})

		const terminate = vi.fn()
		const signed = await act(() =>
			rendered.result.current.toolContext.sign({
				signer: { terminate } as never,
				summary: { digest: "SHA-256", capacity: 4000 } as never,
				field: {
					placement: { kind: "rect", page: 0, rect: [0, 0, 100, 40] },
					visual: null,
					lines: [],
					name: null,
					reason: null,
					location: null,
					certify: null
				}
			})
		)

		expect(signed).toBe(false)
		expect(dispatched).toEqual(["sign.addField"])
		expect(terminate).toHaveBeenCalledTimes(1)
		rendered.unmount()
	})
})

describe("changes the document does not hold yet", () => {
	it("are reported unsaved while the editor starts, unlike a read, but offer no save in the ribbon", () => {
		const { rendered, dirty } = mount()
		const { toolContext } = rendered.result.current

		act(() => {
			toolContext.edit(() => Promise.resolve(), undefined, "read")
		})
		expect(rendered.result.current.phase.kind).toBe("starting")
		expect(dirty).not.toHaveBeenCalledWith(true)

		act(() => {
			toolContext.edit(() => Promise.resolve())
		})
		expect(dirty).toHaveBeenLastCalledWith(true)
		expect(rendered.result.current.history).toBeNull()

		act(() => {
			rendered.result.current.swap.close()
		})
		expect(dirty).toHaveBeenLastCalledWith(false)
		rendered.unmount()
	})

	it("stay reported from a save's hold until they ran, and leave the ribbon's own state to the document", async () => {
		const { rendered, dirty } = mount()
		const { session } = fakeSession(undefined, { dirty: false })
		let finish: () => void = () => undefined

		editing(rendered.result.current.swap, session)
		expect(dirty).toHaveBeenLastCalledWith(false)

		let release: () => void = () => undefined

		act(() => {
			release = rendered.result.current.swap.hold()
			rendered.result.current.toolContext.edit(
				() =>
					new Promise<void>(resolve => {
						finish = resolve
					})
			)
		})
		expect(dirty).toHaveBeenLastCalledWith(true)
		expect(rendered.result.current.history).toMatchObject({ dirty: false, canSave: false })
		await act(async () => {
			release()
			await Promise.resolve()
		})
		expect(dirty).toHaveBeenLastCalledWith(true)
		await act(async () => {
			finish()
			await new Promise(resolve => setTimeout(resolve, 5))
		})
		expect(dirty).toHaveBeenLastCalledWith(false)
		rendered.unmount()
	})

	it("cannot be saved while the saved file did not open again: said, and a tool's request ends", async () => {
		const { rendered } = mount()
		const { session } = fakeSession()

		editing(rendered.result.current.swap, session)
		await act(async () => {
			const release = rendered.result.current.swap.hold()

			rendered.result.current.toolContext.edit(() => Promise.resolve())
			await rendered.result.current.swap.respawn(() => Promise.reject(new Error("offline")))
			release()
		})
		expect(rendered.result.current.phase.kind).toBe("reopenFailed")

		const source = rendered.result.current.saveSource

		await expect(source?.({ auto: true })).resolves.toBeNull()
		await expect(source?.({ auto: false })).rejects.toMatchObject({ messageKey: "previewPdfEditorUnavailable", silent: false })

		const outcome = await act(() => rendered.result.current.toolContext.host.save({ kind: "version" }))

		expect(outcome.status).toBe("failed")
		rendered.unmount()
	})

	it("take the text typed into the fields with them when discarded, not when the editor closes for a tool", () => {
		const { rendered } = mount()
		const { swap } = rendered.result.current
		const form = formOverlaySession(swap)

		editing(swap, fakeSession().session)
		act(() => {
			form.setDraft(7, { page: 0, text: "Ada" })
			rendered.result.current.toolContext.host.close()
		})
		expect(form.drafted()).toBe(true)

		editing(swap, fakeSession().session)
		act(() => {
			rendered.result.current.history?.discard()
		})
		expect(form.drafted()).toBe(false)
		expect(rendered.result.current.phase.kind).toBe("view")
		rendered.unmount()
	})
})

describe("flattening the annotations as a save's first step", () => {
	it("is off, and skipped, on a document that stopped allowing it", async () => {
		const { rendered } = mount()

		editing(rendered.result.current.swap, fakeSession().session)
		act(() => {
			rendered.result.current.history?.flatten?.toggle()
		})
		expect(rendered.result.current.history?.flatten).toMatchObject({ on: true, enabled: true })

		// Signed: the session goes on on the signed file.
		const { session, dispatched } = fakeSession(undefined, { tools: { content: "signed" } })

		editing(rendered.result.current.swap, session)
		expect(rendered.result.current.history?.flatten).toMatchObject({ on: false, enabled: false })

		// The save itself runs (and fails on the remote check).
		await expect(rendered.result.current.saveSource?.({ auto: false })).rejects.toThrow("offline")
		expect(dispatched).toEqual([])
		rendered.unmount()
	})

	it("is no part of a save refused for a change that takes as long as an upload", async () => {
		const { rendered } = mount()
		const { session, dispatched } = fakeSession()
		let finish: () => void = () => undefined

		editing(rendered.result.current.swap, session)
		act(() => {
			rendered.result.current.history?.flatten?.toggle()
		})

		// Files are being made of the pages while a change waits behind them.
		const snapshot = rendered.result.current.pages.getSnapshot()

		vi.spyOn(rendered.result.current.pages, "getSnapshot").mockReturnValue({ ...snapshot, progress: { done: 0, count: 3 } })
		act(() => {
			rendered.result.current.toolContext.edit(
				() =>
					new Promise<void>(resolve => {
						finish = resolve
					})
			)
		})
		await expect(rendered.result.current.saveSource?.({ auto: false })).rejects.toMatchObject({ messageKey: "previewPdfSaveFailed" })
		expect(dispatched).toEqual([])
		await act(async () => {
			finish()
			await Promise.resolve()
		})
		rendered.unmount()
	})

	it("tells a Save as copy whose flatten failed", async () => {
		const error = vi.spyOn(toast, "error").mockReturnValue("id")
		const { rendered } = mount()

		editing(rendered.result.current.swap, fakeSession(() => Promise.reject(new Error("refused"))).session)
		act(() => {
			rendered.result.current.history?.flatten?.toggle()
		})
		await act(async () => {
			rendered.result.current.history?.saveAsCopy()
			await new Promise(resolve => setTimeout(resolve, 5))
		})
		expect(error).toHaveBeenCalledTimes(1)
		rendered.unmount()
	})
})

describe("signing a saved document whose editor is still on the file before that save", () => {
	const REQUEST = {
		signer: { terminate: () => undefined },
		summary: { digest: "SHA-256", capacity: 4000 },
		field: {
			placement: { kind: "rect", page: 0, rect: [0, 0, 100, 40] },
			visual: null,
			lines: [],
			name: null,
			reason: null,
			location: null,
			certify: null
		}
	} as unknown as PdfSigningRequest

	it("opens the editor again under a hold and says once that the history starts again", async () => {
		const { rendered } = mount({ size: 200n * 1024n * 1024n })
		const { swap } = rendered.result.current
		const before = fakeSession(undefined, { dirty: false, fileBehind: true })
		const after = fakeSession(undefined, { dirty: false })
		const info = vi.spyOn(toast, "info").mockReturnValue("id")
		const held: boolean[] = []

		vi.spyOn(toast, "error").mockReturnValue("id")
		editing(swap, before.session)
		vi.spyOn(swap, "respawn").mockImplementation(() => {
			const phase = swap.getSnapshot()

			held.push(phase.kind === "editing" && phase.saving)
			editing(swap, after.session)

			return Promise.resolve(true)
		})

		await act(() => rendered.result.current.toolContext.sign(REQUEST))
		expect(held).toEqual([true])
		expect(before.dispatched).toEqual([])
		expect(after.dispatched).toEqual(["sign.addField"])
		expect(info).toHaveBeenCalledTimes(1)
		rendered.unmount()
	})

	it("opens the file the save wrote for a signature placed during that save, before the viewer shows that file", async () => {
		const { rendered } = mount({ size: 1024n })
		const { swap } = rendered.result.current
		const { session, dispatched } = fakeSession(undefined, { dirty: true })
		const uuid = "5a5ed000-0000-4000-8000-000000000001"
		const saved = linkedFileItem("contract.pdf", { uuid, size: 200n * 1024n * 1024n })
		const error = vi.spyOn(toast, "error").mockReturnValue("id")

		editing(swap, session)
		vi.mocked(checkRemoteHead).mockResolvedValueOnce({ kind: "current" })
		vi.mocked(savePdfVersion).mockImplementationOnce(deps => {
			const release = deps.hold()

			return Promise.resolve({
				commit: () => {
					Object.assign(session.getSnapshot().state, { dirty: false, fileBehind: true })
					release()

					return Promise.resolve({ dirty: false })
				}
			} as unknown as PresentationSaveEdits)
		})
		vi.mocked(openPdfEngine).mockRejectedValueOnce(new Error("offline"))

		await act(async () => {
			const edits = await rendered.result.current.saveSource?.({ auto: false })
			const signed = rendered.result.current.toolContext.sign(REQUEST)

			await edits?.commit(saved)
			await signed
		})
		expect(vi.mocked(openPdfEngine).mock.calls.map(([options]) => (options.file as { uuid: string }).uuid)).toEqual([uuid])
		expect(dispatched).toEqual([])
		expect(error).toHaveBeenCalledTimes(1)
		rendered.unmount()
	})

	it("places nothing when the saved file does not open", async () => {
		const { rendered } = mount({ size: 200n * 1024n * 1024n })
		const { swap } = rendered.result.current
		const { session, dispatched } = fakeSession(undefined, { dirty: false, fileBehind: true })
		const error = vi.spyOn(toast, "error").mockReturnValue("id")

		editing(swap, session)
		vi.spyOn(swap, "respawn").mockResolvedValue(false)

		expect(await act(() => rendered.result.current.toolContext.sign(REQUEST))).toBe(false)
		expect(dispatched).toEqual([])
		expect(error).toHaveBeenCalledTimes(1)
		rendered.unmount()
	})
})

describe("deleting the earlier versions a save offers", () => {
	const SAVED = ownedFileItem("contract.pdf", "application/pdf", { uuid: testUuid("saved") })

	// The viewer with its dialogs, after a save that removed content and offers deleting the earlier versions; a change
	// was made during that save. `order`: engines opened on a file, versions deleted, and what ran on which engine.
	async function offered(readsReplaced: boolean) {
		const order: string[] = []
		const view: { current: ReturnType<typeof usePdfEdit> | null } = { current: null }
		const onSave = vi.fn(() => false)
		const host = { writable: true, onDirtyChange: () => undefined, saveRef: { current: null }, onSave }
		const item = ownedFileItem("contract.pdf", "application/pdf")

		// Under the viewer, as what binds its save source for the overlay is.
		function Binding({ current }: { current: ReturnType<typeof usePdfEdit> }) {
			useEffect(() => {
				view.current = current
			})

			return null
		}

		function Viewer() {
			const current = usePdfEdit(item, "authed", host)

			return (
				<>
					<Binding current={current} />
					{current.dialogs}
				</>
			)
		}

		const rendered = render(<Viewer />)
		const now = () => {
			if (view.current === null) throw new Error("no viewer")

			return view.current
		}
		const engine = {
			client: {
				call: (op: string) => Promise.resolve(op === "state" ? { ...STATE, dirty: false } : null),
				queued: () => ({ promise: Promise.resolve(null), cancel: () => undefined })
			},
			opened: { status: "open", access: "none", document: { encryption: "None" } },
			close: () => Promise.resolve({ heapBytes: 0 })
		} as unknown as PdfEngine

		vi.mocked(openPdfEngine).mockImplementation(({ file }) => {
			order.push(`open ${(file as { uuid: string }).uuid}`)

			return Promise.resolve(engine)
		})
		vi.mocked(deleteEarlierVersions).mockImplementation(file => {
			order.push(`delete ${file.data.uuid}`)

			return Promise.resolve(true)
		})

		const old = fakeSession(undefined, { dirty: false }).session

		editing(now().swap, old)
		vi.mocked(checkRemoteHead).mockResolvedValueOnce({ kind: "current" })
		vi.mocked(savePdfVersion).mockImplementationOnce(deps => {
			const release = deps.hold()

			return Promise.resolve({
				commit: (saved: DriveItem) => {
					deps.onEarlierVersions?.(saved, readsReplaced)
					release()

					return Promise.resolve({ dirty: false })
				}
			} as unknown as PresentationSaveEdits)
		})
		await act(async () => {
			const edits = await now().saveSource?.({ auto: false })

			now().toolContext.edit(session => {
				order.push(session === old ? "change on the old file" : "change on the saved file")

				return Promise.resolve()
			})
			await edits?.commit(SAVED)
		})

		return { order, now, rendered, onSave }
	}

	const press = (name: string): Promise<void> =>
		act(async () => {
			// The topmost dialog's button.
			const button = screen.getAllByRole("button", { name }).at(-1)

			if (button === undefined) throw new Error(`no ${name} button`)

			fireEvent.click(button)
			await new Promise(resolve => setTimeout(resolve, 5))
		})
	const confirm = async (): Promise<void> => {
		await press("Delete earlier versions")
		await press("Delete earlier versions")
	}

	it("opens the editor on the saved version first, once, and keeps a change made during the save", async () => {
		const info = vi.spyOn(toast, "info").mockReturnValue("id")
		const { order, now, rendered } = await offered(true)

		// Held, though the save itself ended.
		expect(order).toEqual([])
		expect(now().phase).toMatchObject({ kind: "editing", saving: true })
		expect(now().history).toMatchObject({ saving: false, canSave: false, canUndo: false })
		await confirm()
		expect(order).toEqual([`open ${SAVED.data.uuid}`, `delete ${SAVED.data.uuid}`, "change on the saved file"])
		expect(info).toHaveBeenCalledTimes(1)
		expect(now().phase).toMatchObject({ kind: "editing", saving: false, respawned: true })
		rendered.unmount()
	})

	it("leaves the editor and its history as they are when the offer is closed", async () => {
		const { order, now, rendered } = await offered(true)

		await press("Close")
		expect(order).toEqual(["change on the old file"])
		expect(now().phase).toMatchObject({ kind: "editing", saving: false, respawned: false })
		rendered.unmount()
	})

	it("opens nothing again when the save already moved the editor", async () => {
		const { order, rendered } = await offered(false)

		expect(order).toEqual(["change on the old file"])
		await confirm()
		expect(order).toEqual(["change on the old file", `delete ${SAVED.data.uuid}`])
		rendered.unmount()
	})

	it("deletes nothing while the saved version does not open, keeps the change, and tries again when asked again", async () => {
		const error = vi.spyOn(toast, "error").mockReturnValue("id")

		vi.spyOn(toast, "info").mockReturnValue("id")

		const { order, now, rendered } = await offered(true)

		vi.mocked(openPdfEngine).mockRejectedValueOnce(new Error("offline"))
		await confirm()
		expect(order).toEqual([])
		expect(error).toHaveBeenCalledTimes(1)
		expect(now().phase.kind).toBe("reopenFailed")

		await confirm()
		expect(order).toEqual([`open ${SAVED.data.uuid}`, `delete ${SAVED.data.uuid}`, "change on the saved file"])
		rendered.unmount()
	})

	it("does not open the saved version a second time when the versions could not be read at first", async () => {
		vi.spyOn(toast, "info").mockReturnValue("id")

		const { order, rendered } = await offered(true)

		vi.mocked(deleteEarlierVersions).mockResolvedValueOnce(false)
		await confirm()
		expect(order).toEqual([`open ${SAVED.data.uuid}`])
		await confirm()
		expect(order).toEqual([`open ${SAVED.data.uuid}`, `delete ${SAVED.data.uuid}`, "change on the saved file"])
		rendered.unmount()
	})

	it("deletes once confirmed while the editor already opens the saved version again", async () => {
		const info = vi.spyOn(toast, "info").mockReturnValue("id")

		vi.spyOn(toast, "error").mockReturnValue("id")

		const { order, now, rendered } = await offered(true)

		vi.mocked(openPdfEngine).mockRejectedValueOnce(new Error("offline"))
		await confirm()
		expect(now().phase.kind).toBe("reopenFailed")

		// A tool's view asks for the session: the editor tries again by itself.
		const open = vi.mocked(openPdfEngine).getMockImplementation()
		let start: () => void = () => undefined

		vi.mocked(openPdfEngine).mockImplementationOnce(
			options =>
				new Promise((resolve, reject) => {
					start = () => {
						open?.(options).then(resolve, reject)
					}
				})
		)
		act(() => {
			now().toolContext.edit(() => Promise.resolve(), undefined, "read")
		})
		expect(now().phase.kind).toBe("starting")

		await confirm()
		expect(order).toEqual([])
		await act(async () => {
			start()
			await new Promise(resolve => setTimeout(resolve, 5))
		})
		expect(order).toEqual([`open ${SAVED.data.uuid}`, `delete ${SAVED.data.uuid}`, "change on the saved file"])
		expect(info).toHaveBeenCalledTimes(1)
		rendered.unmount()
	})

	it("opens nothing again when a tool already had the saved version opened after a failure", async () => {
		vi.spyOn(toast, "info").mockReturnValue("id")
		vi.spyOn(toast, "error").mockReturnValue("id")

		const { order, now, rendered } = await offered(true)

		vi.mocked(openPdfEngine).mockRejectedValueOnce(new Error("offline"))
		await confirm()
		await act(async () => {
			now().toolContext.edit(() => Promise.resolve(), undefined, "read")
			await new Promise(resolve => setTimeout(resolve, 5))
		})
		expect(now().phase).toMatchObject({ kind: "editing", saving: true })
		await confirm()
		expect(order).toEqual([`open ${SAVED.data.uuid}`, `delete ${SAVED.data.uuid}`, "change on the saved file"])
		rendered.unmount()
	})

	// A Save asked for while the offer is open, and the overlay's Save running the viewer's save source again.
	async function savedMeanwhile(auto: boolean) {
		const mounted = await offered(true)

		mounted.onSave.mockImplementation(() => {
			void mounted
				.now()
				.saveSource?.({ auto: false })
				.catch(() => undefined)

			return true
		})
		vi.mocked(checkRemoteHead).mockResolvedValue({ kind: "current" })
		vi.mocked(savePdfVersion).mockImplementation(() => {
			mounted.order.push("save")

			return Promise.reject(new Error("offline"))
		})

		const source = mounted.now().saveSource

		if (auto) await expect(source?.({ auto })).resolves.toBeNull()
		else await expect(source?.({ auto })).rejects.toMatchObject({ silent: true })

		expect(mounted.onSave).not.toHaveBeenCalled()

		return mounted
	}

	it("runs a Save asked for while the offer is open once it was answered, on the saved version", async () => {
		vi.spyOn(toast, "info").mockReturnValue("id")

		const { order, rendered, onSave } = await savedMeanwhile(false)

		await confirm()
		expect(order).toEqual([`open ${SAVED.data.uuid}`, `delete ${SAVED.data.uuid}`, "change on the saved file", "save"])
		expect(onSave).toHaveBeenCalledTimes(1)
		rendered.unmount()
	})

	it("runs that Save once when the offer is closed instead, and never one nobody asked for", async () => {
		const asked = await savedMeanwhile(false)

		await press("Close")
		expect(asked.order).toEqual(["change on the old file", "save"])
		expect(asked.onSave).toHaveBeenCalledTimes(1)
		asked.rendered.unmount()

		const auto = await savedMeanwhile(true)

		await press("Close")
		expect(auto.order).toEqual(["change on the old file"])
		expect(auto.onSave).not.toHaveBeenCalled()
		auto.rendered.unmount()
	})

	// The confirmed deletion with the saved version still opening; `opened` ends the opening.
	async function opening() {
		const mounted = await offered(true)
		let opened: (engine: PdfEngine) => void = () => undefined
		let poison: () => void = () => undefined

		vi.mocked(openPdfEngine).mockImplementationOnce(({ onPoisoned }) => {
			poison = () => {
				onPoisoned?.("trap")
			}

			return new Promise(resolve => {
				opened = resolve
			})
		})
		await confirm()
		expect(mounted.order).toEqual([])

		const close = vi.fn(() => Promise.resolve({ heapBytes: 0 }))

		return {
			...mounted,
			close,
			poison: () => {
				poison()
			},
			opened: () =>
				act(async () => {
					opened({ close } as unknown as PdfEngine)
					await new Promise(resolve => setTimeout(resolve, 5))
				})
		}
	}

	it("still deletes once confirmed when the viewer closes while the saved version opens", async () => {
		const error = vi.spyOn(toast, "error").mockReturnValue("id")
		const { order, rendered, opened, close } = await opening()

		rendered.unmount()
		await opened()
		expect(close).toHaveBeenCalledTimes(1)
		expect(order).toEqual([`delete ${SAVED.data.uuid}`])
		expect(error).not.toHaveBeenCalled()
	})

	it("still deletes once confirmed when the engine is poisoned while the saved version opens", async () => {
		const { order, now, rendered, opened, poison } = await opening()

		act(poison)
		await opened()
		expect(now().phase.kind).toBe("poisoned")
		expect(order).toEqual([`delete ${SAVED.data.uuid}`])
		rendered.unmount()
	})

	it("ends its hold with the viewer, nothing deleted", async () => {
		const { order, now, rendered } = await offered(true)
		const { swap } = now()

		rendered.unmount()
		expect(swap.getSnapshot().kind).toBe("view")
		expect(swap.waiting()).toBe(false)
		expect(order).toEqual([])
	})
})

describe("the viewer going away", () => {
	it("closes the editor, then releases the second PDFs held for inserting", () => {
		const order: string[] = []

		vi.spyOn(PdfEditSwap.prototype, "close").mockImplementation(() => {
			order.push("close")
		})
		vi.spyOn(PdfPagesController.prototype, "dispose").mockImplementation(() => {
			order.push("dispose")
		})

		const { rendered } = mount()

		rendered.unmount()
		expect(order).toEqual(["close", "dispose"])
	})

	it("drops a change its views make on the way out, and starts no editor", () => {
		const dropped = vi.fn()

		// A view under the hook, as a page's overlay is: its cleanup runs after the hook's.
		function Leaving({ swap }: { swap: InstanceType<typeof PdfEditSwap> }) {
			useEffect(
				() => () => {
					swap.edit(() => Promise.resolve(), dropped)
				},
				[swap]
			)

			return null
		}

		let swap: InstanceType<typeof PdfEditSwap> | null = null

		function Viewer() {
			const view = usePdfEdit(linkedFileItem("contract.pdf"), "authed", undefined)

			useEffect(() => {
				swap = view.swap
			}, [view.swap])

			return <Leaving swap={view.swap} />
		}

		const rendered = render(<Viewer />)

		rendered.unmount()
		expect(dropped).toHaveBeenCalledTimes(1)
		expect((swap as InstanceType<typeof PdfEditSwap> | null)?.getSnapshot().kind).toBe("view")
	})

	it("takes changes after its effects ran twice", () => {
		const { result, unmount } = renderHook(() => usePdfEdit(linkedFileItem("contract.pdf"), "authed", undefined), {
			wrapper: StrictMode
		})
		const dropped = vi.fn()

		act(() => {
			result.current.swap.edit(() => Promise.resolve(), dropped)
		})
		expect(dropped).not.toHaveBeenCalled()
		expect(result.current.swap.getSnapshot().kind).toBe("starting")
		unmount()
	})
})

describe("ending a tool", () => {
	it("by its id ends it only while it is the active one", () => {
		const { rendered } = mount()

		act(() => {
			rendered.result.current.setActiveTool("links.edit")
		})
		act(() => {
			rendered.result.current.toolContext.finish("sign.certificate")
		})
		expect(rendered.result.current.activeTool).toBe("links.edit")
		act(() => {
			rendered.result.current.toolContext.finish("links.edit")
		})
		expect(rendered.result.current.activeTool).toBeNull()
		rendered.unmount()
	})
})
