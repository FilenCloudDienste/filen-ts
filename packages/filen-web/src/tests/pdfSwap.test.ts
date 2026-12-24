import { describe, expect, it, vi } from "vitest"
import type { AnyFile } from "@filen/sdk-rs"
import type { PdfEditState, PdfWidgetSummary } from "@filen/office/core/pdfedit"
import type { PdfEngine } from "@/features/pdf/session/engineWorker"
import { PdfEditSwap } from "@/features/pdf/session/swap"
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
