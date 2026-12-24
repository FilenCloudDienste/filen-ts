import { describe, expect, it, vi } from "vitest"
import type { AnyFile } from "@filen/sdk-rs"
import type { PdfEditState, PdfWidgetSummary } from "@filen/office/core/pdfedit"
import type { PdfDomDocument } from "@filen/office/react/pdf"
import type { PdfEngine } from "@/features/pdf/session/engineWorker"
import type { PdfEditSessionModel } from "@filen/office/react/pdfedit"
import { PdfEditSwap } from "@/features/pdf/session/swap"
import { changesSettled } from "@/features/pdf/session/changesSettled"
import type { PdfDraft, PdfPagesController, PdfPagesView } from "@/features/pdf/pages/pagesController"
import { engineFields, fieldChecked, pdfjsFields } from "@/features/pdf/session/fieldOverlay.logic"

vi.mock("@/features/pdf/session/engineModule", () => ({ prefetchPdfEngine: () => undefined, prefetchPdfEngineIdle: () => undefined }))

const STATE = { revision: 0, pageCount: 2, dirty: false, restrictions: { owner: false } } as unknown as PdfEditState

function fakeEngine(calls: string[]): PdfEngine {
	const call = (op: string): Promise<unknown> => {
		calls.push(op)

		return Promise.resolve(
			op === "state" ? STATE : { pages: [0], state: { ...STATE, revision: calls.length, dirty: true }, widgets: [] }
		)
	}

	return {
		client: { call, queued: (op: string) => ({ promise: call(op), cancel: () => undefined }) } as unknown as PdfEngine["client"],
		opened: { status: "open", access: "none", document: { encryption: "None" } as never },
		close: () => Promise.resolve({ heapBytes: 0 })
	}
}

function viewerDocument(): PdfDomDocument {
	return {
		getMetadata: () => Promise.resolve({ info: null }),
		getOutline: () => Promise.resolve(null)
	} as unknown as PdfDomDocument
}

const FILE = { uuid: "f" } as unknown as AnyFile

describe("the swap to the editor", () => {
	it("starts on the first change and runs the changes made meanwhile in order", async () => {
		const calls: string[] = []
		let opened = 0
		const swap = new PdfEditSwap({
			open: () => {
				opened++

				return Promise.resolve(fakeEngine(calls))
			},
			mobile: false,
			onChangeFailed: () => undefined
		})

		swap.setFile(FILE)
		swap.edit(session => session.dispatch("forms.reset", {}))
		swap.edit(session => session.undo())
		expect(swap.getSnapshot().kind).toBe("starting")

		await vi.waitFor(() => {
			expect(calls).toEqual(["state", "dispatch", "undo"])
		})
		expect(swap.getSnapshot().kind).toBe("editing")
		expect(opened).toBe(1)
	})

	it("says the editor is unavailable when it does not start, and tries again", async () => {
		const calls: string[] = []
		let fail = true
		const swap = new PdfEditSwap({
			open: () => (fail ? Promise.reject(new Error("offline")) : Promise.resolve(fakeEngine(calls))),
			mobile: false,
			onChangeFailed: () => undefined
		})

		swap.setFile(FILE)
		swap.edit(session => session.dispatch("forms.reset", {}))
		await vi.waitFor(() => {
			expect(swap.getSnapshot().kind).toBe("failed")
		})

		fail = false
		swap.retry()
		await vi.waitFor(() => {
			expect(swap.getSnapshot().kind).toBe("editing")
		})
		// The change asked for before the failure is dropped, never replayed later.
		expect(calls).toEqual(["state"])
	})

	it("hands a save asked for while starting the session once it is ready, or nothing when it never is", async () => {
		const calls: string[] = []
		let fail = false
		const swap = new PdfEditSwap({
			open: () => (fail ? Promise.reject(new Error("offline")) : Promise.resolve(fakeEngine(calls))),
			mobile: false,
			onChangeFailed: () => undefined
		})

		swap.setFile(FILE)
		swap.warm()
		expect(swap.getSnapshot().kind).toBe("starting")

		const ready = await swap.started()
		const phase = swap.getSnapshot()

		expect(phase.kind).toBe("editing")
		expect(ready).toBe(phase.kind === "editing" ? phase.session : undefined)
		// Already editing: at once.
		await expect(swap.started()).resolves.toBe(ready)

		swap.close()
		await expect(swap.started()).resolves.toBeNull()

		fail = true
		swap.warm()
		await expect(swap.started()).resolves.toBeNull()
		expect(swap.getSnapshot().kind).toBe("failed")
	})

	it("keeps the password the viewer accepted while the editor has the document and pdf.js is gone", async () => {
		const swap = new PdfEditSwap({
			open: () => Promise.resolve(fakeEngine([])),
			mobile: false,
			onChangeFailed: () => undefined
		})

		swap.setFile(FILE)
		swap.setViewer(viewerDocument(), "secret")
		swap.warm()
		await swap.started()
		swap.setViewer(null, null)
		expect(swap.password()).toBe("secret")

		// A retry of an engine that did not open on the saved file needs it too.
		await swap.respawn(() => Promise.reject(new Error("offline")))
		expect(swap.getSnapshot().kind).toBe("reopenFailed")
		swap.setViewer(null, null)
		expect(swap.password()).toBe("secret")

		swap.close()
		swap.setViewer(null, null)
		expect(swap.password()).toBeUndefined()
	})

	it("marks an engine opened on a file a save wrote, whose signatures pdf.js never read", async () => {
		const calls: string[] = []
		const swap = new PdfEditSwap({ open: () => Promise.resolve(fakeEngine(calls)), mobile: false, onChangeFailed: () => undefined })

		swap.setFile(FILE)
		swap.edit(() => Promise.resolve())
		await vi.waitFor(() => {
			expect(swap.getSnapshot()).toMatchObject({ kind: "editing", respawned: false })
		})

		await swap.respawn(() => Promise.resolve(fakeEngine(calls)))
		expect(swap.getSnapshot()).toMatchObject({ kind: "editing", respawned: true })
	})

	it("reads the bookmarks of a saved file from the engine, and the viewer's until then", async () => {
		const calls: string[] = []
		let bookmarks = [{ title: "Old" }]
		const engine = (): PdfEngine => {
			const fake = fakeEngine(calls)
			const call = (op: string): Promise<unknown> => {
				if (op !== "editOutline") return fake.client.call(op as "state", {})

				calls.push(op)

				return Promise.resolve(bookmarks)
			}

			return { ...fake, client: { call } as unknown as PdfEngine["client"] }
		}
		const outline = async (): Promise<unknown> => {
			const phase = swap.getSnapshot()

			return phase.kind === "editing" ? phase.session.getSnapshot().document.getOutline() : undefined
		}
		const swap = new PdfEditSwap({ open: () => Promise.resolve(engine()), mobile: false, onChangeFailed: () => undefined })

		swap.setFile(FILE)
		swap.setViewer(viewerDocument(), null)
		swap.warm()
		await swap.started()
		// None, as the viewer read them: the engine is not asked.
		expect(await outline()).toBeNull()
		expect(calls).toEqual(["state"])

		bookmarks = [{ title: "Old" }, { title: "Added" }]
		swap.edit(session => session.dispatch("outline.add", { title: "Added", page: 0 } as never))
		await swap.settled()
		await swap.respawn(() => Promise.resolve(engine()))
		// Asked for once a view wants them.
		expect(calls.filter(op => op === "editOutline")).toEqual([])
		expect(await outline()).toEqual(bookmarks)

		// The same when only a retry opens the saved file.
		let offline = true

		await swap.respawn(() => (offline ? Promise.reject(new Error("offline")) : Promise.resolve(engine())))
		expect(swap.getSnapshot().kind).toBe("reopenFailed")
		offline = false
		bookmarks = [{ title: "Retried" }]
		swap.retry()
		await swap.started()
		expect(await outline()).toEqual(bookmarks)
	})

	it("reads the bookmarks of a document no viewer showed from the engine", async () => {
		const fake = fakeEngine([])
		const call = (op: string): Promise<unknown> =>
			op === "editOutline" ? Promise.resolve([{ title: "Copied" }]) : fake.client.call(op as "state", {})
		const swap = new PdfEditSwap({
			open: () => Promise.resolve({ ...fake, client: { call } as unknown as PdfEngine["client"] }),
			mobile: false,
			onChangeFailed: () => undefined
		})

		swap.setFile(FILE)
		swap.warm()

		expect(await (await swap.started())?.getSnapshot().document.getOutline()).toEqual([{ title: "Copied" }])
	})

	it("drops a change made once the viewer is gone, without starting the editor, until the viewer is back", async () => {
		const open = vi.fn(() => Promise.resolve(fakeEngine([])))
		const swap = new PdfEditSwap({ open, mobile: false, onChangeFailed: () => undefined })
		const dropped = vi.fn()

		swap.setFile(FILE)
		swap.dispose()
		swap.edit(() => Promise.resolve(), dropped)
		expect(dropped).toHaveBeenCalledTimes(1)
		expect(swap.getSnapshot().kind).toBe("view")

		swap.attach()
		swap.edit(() => Promise.resolve())
		await vi.waitFor(() => {
			expect(swap.getSnapshot().kind).toBe("editing")
		})
		expect(open).toHaveBeenCalledTimes(1)

		// Discard is no goodbye: the next change starts the editor again.
		swap.close()
		swap.edit(() => Promise.resolve())
		await vi.waitFor(() => {
			expect(swap.getSnapshot().kind).toBe("editing")
		})
		expect(open).toHaveBeenCalledTimes(2)
	})

	it("goes back to the viewer when the engine is poisoned", async () => {
		let poison: (message: string) => void = () => undefined
		const swap = new PdfEditSwap({
			open: (_file, _password, onPoisoned) => {
				poison = onPoisoned

				return Promise.resolve(fakeEngine([]))
			},
			mobile: false,
			onChangeFailed: () => undefined
		})

		swap.setFile(FILE)
		swap.warm()
		await vi.waitFor(() => {
			expect(swap.getSnapshot().kind).toBe("editing")
		})
		poison("out of memory")
		expect(swap.getSnapshot().kind).toBe("poisoned")
	})
})

// An engine opened when the test says so, whose dispatches wait for the test's answer.
function heldEngine() {
	const calls: string[] = []
	const answers: { resolve: () => void; reject: (error: Error) => void }[] = []
	const fake = fakeEngine(calls)
	const call = (op: string): Promise<unknown> =>
		op === "dispatch"
			? new Promise((resolve, reject) => {
					calls.push(op)
					answers.push({
						resolve: () => {
							resolve({ pages: [], state: STATE, widgets: [] })
						},
						reject
					})
				})
			: fake.client.call(op as "state", {})

	return { calls, answers, engine: { ...fake, client: { call } as unknown as PdfEngine["client"] } }
}

describe("changes not in the document yet", () => {
	const change = (session: PdfEditSessionModel) => session.dispatch("forms.reset", {})

	async function until(condition: () => boolean): Promise<void> {
		await vi.waitFor(() => {
			expect(condition()).toBe(true)
		})
	}

	it("count from the moment they are asked for until each one ended, told once each way", async () => {
		const held = heldEngine()
		const failed = vi.fn()
		const swap = new PdfEditSwap({ open: () => Promise.resolve(held.engine), mobile: false, onChangeFailed: failed })
		const seen: boolean[] = []

		swap.setFile(FILE)
		swap.subscribe(() => {
			if (seen.at(-1) !== swap.waiting()) seen.push(swap.waiting())
		})
		expect(swap.waiting()).toBe(false)
		swap.edit(change)
		swap.edit(change)
		expect(swap.waiting()).toBe(true)
		await until(() => held.answers.length === 1)
		// Taken out of the queue, not answered.
		expect(swap.waiting()).toBe(true)
		held.answers[0]?.resolve()
		await until(() => held.answers.length === 2)
		expect(swap.waiting()).toBe(true)
		held.answers[1]?.reject(new Error("refused"))
		await until(() => !swap.waiting())
		expect(failed).toHaveBeenCalledTimes(1)
		expect(seen).toEqual([true, false])
	})

	it("do not count a read", async () => {
		const held = heldEngine()
		const swap = new PdfEditSwap({ open: () => Promise.resolve(held.engine), mobile: false, onChangeFailed: () => undefined })

		swap.setFile(FILE)
		swap.edit(change, undefined, "read")
		expect(swap.waiting()).toBe(false)
		await until(() => held.answers.length === 1)
		expect(swap.waiting()).toBe(false)
		// A save does not wait for it either.
		await swap.settled()
	})

	it("still count while the saved file did not open again, and no more once the editor is closed", async () => {
		const swap = new PdfEditSwap({ open: () => Promise.resolve(heldEngine().engine), mobile: false, onChangeFailed: () => undefined })

		swap.setFile(FILE)
		swap.warm()
		await swap.started()

		const release = swap.hold()

		swap.edit(change)
		expect(swap.waiting()).toBe(true)
		await swap.respawn(() => Promise.reject(new Error("offline")))
		release()
		expect(swap.getSnapshot().kind).toBe("reopenFailed")
		expect(swap.waiting()).toBe(true)
		swap.close()
		expect(swap.waiting()).toBe(false)
	})

	it("are gone when the editor does not start, or stops while they run", async () => {
		let poison: (message: string) => void = () => undefined
		let fail = true
		const held = heldEngine()
		const swap = new PdfEditSwap({
			open: (_file, _password, onPoisoned) => {
				poison = onPoisoned

				return fail ? Promise.reject(new Error("offline")) : Promise.resolve(held.engine)
			},
			mobile: false,
			onChangeFailed: () => undefined
		})

		swap.setFile(FILE)
		swap.edit(change)
		await until(() => swap.getSnapshot().kind === "failed")
		expect(swap.waiting()).toBe(false)

		fail = false
		swap.edit(change)
		await until(() => held.answers.length === 1)
		poison("out of memory")
		expect(swap.waiting()).toBe(false)
	})

	it("follow their pages, except the page operations' own and reads", () => {
		const followed: unknown[] = []
		const swap = new PdfEditSwap({
			open: () => new Promise(() => undefined),
			mobile: false,
			onChangeFailed: () => undefined,
			follow: followedChange => {
				followed.push(followedChange)

				return followedChange
			}
		})
		const own = () => Promise.resolve()

		swap.setFile(FILE)
		swap.edit(change)
		swap.editPages(own)
		swap.edit(own, undefined, "read")
		expect(followed).toEqual([change])
	})

	it("are waited for by a save, unless one takes as long as the user or an upload does", async () => {
		const held = heldEngine()
		const swap = new PdfEditSwap({ open: () => Promise.resolve(held.engine), mobile: false, onChangeFailed: () => undefined })
		const listeners = new Set<() => void>()
		let view: Partial<PdfPagesView> = { draft: null, password: null, progress: undefined }
		const pages = {
			getSnapshot: () => view,
			subscribe: (listener: () => void) => {
				listeners.add(listener)

				return () => listeners.delete(listener)
			}
		} as unknown as PdfPagesController

		swap.setFile(FILE)
		await expect(changesSettled(swap, pages)).resolves.toBe(true)

		swap.edit(change)
		await until(() => held.answers.length === 1)

		const settled = changesSettled(swap, pages)

		await expect(Promise.race([settled, Promise.resolve("waiting")])).resolves.toBe("waiting")
		held.answers[0]?.resolve()
		await expect(settled).resolves.toBe(true)
		expect(listeners.size).toBe(0)

		swap.edit(change)

		// A second PDF comes to ask for its password while the save waits.
		const asked = changesSettled(swap, pages)

		view = { ...view, password: { attempt: "initial" } }
		for (const listener of listeners) listener()

		await expect(asked).resolves.toBe(false)
		expect(listeners.size).toBe(0)

		for (const long of [{ progress: { done: 0, count: 2 } }, { draft: {} as PdfDraft }]) {
			view = { draft: null, password: null, progress: undefined, ...long }
			await expect(changesSettled(swap, pages)).resolves.toBe(false)
		}
	})
})

describe("form fields over the page", () => {
	it("reads pdf.js widgets by their object number", () => {
		const fields = pdfjsFields([
			{ subtype: "Widget", id: "12R", fieldType: "Tx", rect: [72, 680, 300, 700], fieldValue: "Ada", maxLen: 20 },
			{ subtype: "Widget", id: "14R", fieldType: "Btn", checkBox: true, rect: [1, 2, 3, 4], fieldValue: "Yes", exportValue: "Yes" },
			{ subtype: "Widget", id: "15R", fieldType: "Btn", pushButton: true, rect: [1, 2, 3, 4] },
			{ subtype: "Widget", id: "16R", fieldType: "Sig", rect: [1, 2, 3, 4] },
			{ subtype: "Link", id: "17R", rect: [1, 2, 3, 4] },
			{ subtype: "Widget", id: "18R", fieldType: "Tx", hidden: true, rect: [1, 2, 3, 4] }
		])

		expect(fields.map(field => [field.id, field.kind, field.value])).toEqual([
			[12, "text", "Ada"],
			[14, "checkbox", "Yes"]
		])
		expect(fields[0]?.maxLength).toBe(20)
		expect(fields[1] === undefined ? false : fieldChecked(fields[1])).toBe(true)
	})

	it("reads the editor's widgets, locked fields as read-only", () => {
		const widget: PdfWidgetSummary = {
			id: 9,
			page: 0,
			rect: [0, 0, 10, 10],
			type: "radio",
			field: "choice",
			label: "Choice",
			tooltip: "",
			value: "Off",
			selected: [],
			onState: "A",
			exportValue: "A",
			options: [],
			maxLength: 0,
			readOnly: false,
			required: false,
			multiline: false,
			password: false,
			comb: false,
			multiSelect: false,
			editable: false,
			hidden: false,
			locked: true
		}
		const [field] = engineFields([widget, { ...widget, id: 10, type: "signature" }])

		expect(field).toMatchObject({ id: 9, kind: "radio", readOnly: true })
		expect(field === undefined ? true : fieldChecked(field)).toBe(false)
	})

	it("leaves out the editor's hidden widgets, as the viewer's are", () => {
		const widget: PdfWidgetSummary = {
			id: 9,
			page: 0,
			rect: [0, 0, 100, 20],
			type: "text",
			field: "name",
			label: "Name",
			tooltip: "",
			value: "",
			selected: [],
			onState: null,
			exportValue: null,
			options: [],
			maxLength: 0,
			readOnly: false,
			required: false,
			multiline: false,
			password: false,
			comb: false,
			multiSelect: false,
			editable: false,
			hidden: false,
			locked: false
		}

		expect(engineFields([widget, { ...widget, id: 10, field: "trap", hidden: true }]).map(field => field.id)).toEqual([9])
		expect(pdfjsFields([{ subtype: "Widget", id: "10R", rect: [0, 0, 100, 20], fieldType: "Tx", hidden: true }])).toEqual([])
	})
})
