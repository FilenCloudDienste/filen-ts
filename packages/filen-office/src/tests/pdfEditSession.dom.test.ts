import { describe, expect, it, vi } from "vitest"
import type { PdfCommandResult, PdfEditState } from "../core/pdfedit/state"
import { MupdfPdfDocument, type PdfEditEngine } from "../react/pdfedit/mupdfDocument"
import { PdfEditSessionModel } from "../react/pdfedit/session"
import { TEXT_LAYOUT_STALE, type PdfTextLayout } from "../dom/pdfedit/annotations/textAppearance"
import { PdfEngineError } from "../dom/pdfedit/client"

const STATE = { revision: 1, pageCount: 1, restrictions: { owner: false } } as unknown as PdfEditState

function session(): { model: PdfEditSessionModel; call: ReturnType<typeof vi.fn> } {
	const result: PdfCommandResult = { pages: [0], state: STATE, widgets: [] }
	const call = vi.fn(() => Promise.resolve(result))
	const engine = { call, queued: vi.fn() } as unknown as PdfEditEngine
	const document = MupdfPdfDocument.open(engine, {
		pageCount: 1,
		tileSize: 256,
		facts: { info: null, permissions: null, signatures: null, outline: null }
	})

	return { model: new PdfEditSessionModel(engine, document, STATE), call }
}

describe("PdfEditSessionModel.dispatch", () => {
	it("forwards a transfer list to the engine call", async () => {
		const { model, call } = session()
		const bytes = new Uint8Array(8)

		await model.dispatch("pages.insertImage", { at: 0, bytes }, undefined, [bytes.buffer])

		expect(call).toHaveBeenCalledWith("dispatch", { command: "pages.insertImage", args: { at: 0, bytes } }, [bytes.buffer])
	})

	it("sends no transfer list when none is given", async () => {
		const { model, call } = session()

		await model.dispatch("pages.insertImage", { at: 0, bytes: new Uint8Array(1) })

		expect(call.mock.calls[0]?.[2]).toBeUndefined()
	})
})

describe("PdfEditSessionModel.dispatchText", () => {
	const RESULT: PdfCommandResult = { pages: [0], state: STATE, widgets: [] }
	const ARGS = { page: 0, id: 4, text: "Привет" }

	// An engine answering the layout request with `layouts` in turn, and each dispatch with the next of `dispatches`.
	function textSession(layouts: (PdfTextLayout | null)[], dispatches: (PdfCommandResult | Error)[]) {
		const call = vi.fn((op: string) => {
			const next = op === "annotationTextPrepare" ? layouts.shift() : dispatches.shift()

			return next instanceof Error ? Promise.reject(next) : Promise.resolve(next)
		})
		const engine = { call, queued: vi.fn() } as unknown as PdfEditEngine
		const document = MupdfPdfDocument.open(engine, {
			pageCount: 1,
			tileSize: 256,
			facts: { info: null, permissions: null, signatures: null, outline: null }
		})

		return { model: new PdfEditSessionModel(engine, document, STATE), call }
	}

	const layout = (): PdfTextLayout => ({ bytes: new Uint8Array(4), entries: [{ self: true, key: "k" }] })

	it("lays the text out again once when another change overtook the layout", async () => {
		const first = layout()
		const second = layout()
		const { model, call } = textSession([first, second], [new PdfEngineError("badRequest", TEXT_LAYOUT_STALE), RESULT])

		await expect(model.dispatchText("annotations.text", ARGS)).resolves.toBe(RESULT)
		expect(call.mock.calls.map(([op]) => op)).toEqual(["annotationTextPrepare", "dispatch", "annotationTextPrepare", "dispatch"])
		expect(call).toHaveBeenNthCalledWith(4, "dispatch", { command: "annotations.text", args: { ...ARGS, layout: second } }, [
			second.bytes.buffer
		])
	})

	it("gives up after the second stale layout, and passes other refusals on", async () => {
		const stale = new PdfEngineError("badRequest", TEXT_LAYOUT_STALE)
		const twice = textSession([layout(), layout()], [stale, stale])

		await expect(twice.model.dispatchText("annotations.text", ARGS)).rejects.toBe(stale)
		expect(twice.call).toHaveBeenCalledTimes(4)

		const refused = new PdfEngineError("badRequest", "other")
		const once = textSession([layout()], [refused])

		await expect(once.model.dispatchText("annotations.text", ARGS)).rejects.toBe(refused)
		expect(once.call).toHaveBeenCalledTimes(2)
	})

	it("moves the arguments' buffers only with a command that takes no layout", async () => {
		const xfdf = new Uint8Array(8)
		const { model, call } = textSession([null], [RESULT])

		await model.dispatchText("annotations.importXfdf", { xfdf }, [xfdf.buffer])

		expect(call).toHaveBeenLastCalledWith("dispatch", { command: "annotations.importXfdf", args: { xfdf } }, [xfdf.buffer])
	})
})

describe("the outline of a revision", () => {
	// An engine answering every change, and the edited outline with `title`.
	function outlineSession(): { model: PdfEditSessionModel; call: ReturnType<typeof vi.fn>; viewer: unknown[] } {
		const viewer: unknown[] = [{ title: "From the viewer", dest: null, items: [] }]
		const result: PdfCommandResult = { pages: [], state: STATE, widgets: [] }
		const call = vi.fn((op: string) => Promise.resolve(op === "editOutline" ? [{ title: "Edited", dest: null, items: [] }] : result))
		const engine = { call, queued: vi.fn() } as unknown as PdfEditEngine
		const document = MupdfPdfDocument.open(engine, {
			pageCount: 1,
			tileSize: 256,
			facts: { info: null, permissions: null, signatures: null, outline: viewer }
		})

		return { model: new PdfEditSessionModel(engine, document, STATE), call, viewer }
	}

	const reads = (call: ReturnType<typeof vi.fn>): number => call.mock.calls.filter(([op]) => op === "editOutline").length

	it("is the viewer's until a change can alter it, then read again from the engine once per revision", async () => {
		const { model, call, viewer } = outlineSession()

		await model.dispatch("pages.rotate", { pages: [0], degrees: 90 })
		await model.undo()
		// The same outline read, so the viewer flattens it once.
		expect(await model.getSnapshot().document.getOutline()).toBe(viewer)
		expect(reads(call)).toBe(0)

		await model.dispatch("outline.rename", { path: [0], was: "From the viewer", title: "Edited" })

		const edited = model.getSnapshot().document

		expect(await edited.getOutline()).toEqual([{ title: "Edited", dest: null, items: [] }])
		await edited.getOutline()
		expect(reads(call)).toBe(1)

		// A change that leaves bookmarks alone shares the read; an undo may not.
		await model.dispatch("pages.rotate", { pages: [0], degrees: 90 })
		await model.getSnapshot().document.getOutline()
		expect(reads(call)).toBe(1)
		await model.undo()
		await model.getSnapshot().document.getOutline()
		expect(reads(call)).toBe(2)
	})

	it("reads it again after pages are deleted or inserted from another file", async () => {
		const { model, call } = outlineSession()

		await model.dispatch("pages.delete", { pages: [0] })
		await model.getSnapshot().document.getOutline()
		await model.dispatch("pages.insertFrom", { at: 0, source: 1, pages: [0] })
		await model.getSnapshot().document.getOutline()
		expect(reads(call)).toBe(2)
	})
})
