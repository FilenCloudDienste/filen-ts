import { describe, expect, it, vi } from "vitest"
import type { PdfCommandResult, PdfEditState, PdfWidgetSummary } from "../core/pdfedit/state"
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

		expect(call).toHaveBeenCalledWith("dispatch", { command: "pages.insertImage", args: { at: 0, bytes }, pages: [] }, [bytes.buffer])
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
	function textSession(layouts: (PdfTextLayout | null)[], dispatches: (PdfCommandResult | Error)[], onMissingGlyphs?: () => void) {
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

		return { model: new PdfEditSessionModel(engine, document, STATE, onMissingGlyphs), call }
	}

	const layout = (): PdfTextLayout => ({ bytes: new Uint8Array(4), entries: [{ self: true, key: "k" }] })

	it("lays the text out again once when another change overtook the layout", async () => {
		const first = layout()
		const second = layout()
		const { model, call } = textSession([first, second], [new PdfEngineError("badRequest", TEXT_LAYOUT_STALE), RESULT])

		await expect(model.dispatchText("annotations.text", ARGS)).resolves.toBe(RESULT)
		expect(call.mock.calls.map(([op]) => op)).toEqual(["annotationTextPrepare", "dispatch", "annotationTextPrepare", "dispatch"])
		expect(call).toHaveBeenNthCalledWith(4, "dispatch", { command: "annotations.text", args: { ...ARGS, layout: second }, pages: [] }, [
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

		expect(call).toHaveBeenLastCalledWith("dispatch", { command: "annotations.importXfdf", args: { xfdf }, pages: [] }, [xfdf.buffer])
	})
})

describe("characters no font draws", () => {
	const RESULT: PdfCommandResult = { pages: [0], state: STATE, widgets: [] }

	function told(missing: boolean, dispatches: (PdfCommandResult | Error)[] = [RESULT]) {
		const onMissingGlyphs = vi.fn()
		const call = vi.fn((op: string) => {
			if (op === "annotationTextPrepare")
				return Promise.resolve({ bytes: new Uint8Array(4), entries: [{ self: true, key: "k" }], missing })

			const next = dispatches.shift()

			return next instanceof Error ? Promise.reject(next) : Promise.resolve(next)
		})
		const engine = { call, queued: vi.fn() } as unknown as PdfEditEngine
		const document = MupdfPdfDocument.open(engine, {
			pageCount: 1,
			tileSize: 256,
			facts: { info: null, permissions: null, signatures: null, outline: null }
		})

		return { model: new PdfEditSessionModel(engine, document, STATE, onMissingGlyphs), call, onMissingGlyphs }
	}

	it("are told once new text went in, and stay out of the command", async () => {
		const { model, call, onMissingGlyphs } = told(true, [new PdfEngineError("badRequest", TEXT_LAYOUT_STALE), RESULT])

		await model.dispatchText("annotations.text", { page: 0, id: 4, text: "👍" })

		expect(onMissingGlyphs).toHaveBeenCalledTimes(1)
		expect(call).toHaveBeenLastCalledWith(
			"dispatch",
			expect.objectContaining({
				args: { page: 0, id: 4, text: "👍", layout: { bytes: expect.any(Uint8Array), entries: expect.any(Array) } }
			}),
			expect.any(Array)
		)
	})

	it("are not told for text every font draws, a refused change, or one that leaves the text as it was", async () => {
		const shown = told(false)
		const refused = told(true, [new PdfEngineError("badRequest", "other")])
		const kept = told(true, [RESULT, RESULT])

		await shown.model.dispatchText("annotations.text", { page: 0, id: 4, text: "a" })
		await expect(refused.model.dispatchText("annotations.text", { page: 0, id: 4, text: "👍" })).rejects.toThrow()
		await kept.model.dispatchText("annotations.resize", { page: 0, id: 4, rect: [0, 0, 9, 9] })
		await kept.model.dispatchText("annotations.style", { page: 0, id: 4, style: { size: 9 } })

		for (const { onMissingGlyphs } of [shown, refused, kept]) expect(onMissingGlyphs).not.toHaveBeenCalled()
	})
})

describe("PdfEditSessionModel gestures", () => {
	const PAGES = 40
	const text = (page: number, value: string) => ({ page, widgets: [{ id: page, value } as unknown as PdfWidgetSummary] })
	const state = (revision: number, dirty: boolean) => ({ ...STATE, pageCount: PAGES, revision, dirty }) as PdfEditState

	// An engine whose steps touch their page and the last one, until one is refused and all of them are taken back.
	function gestureSession() {
		const refused = new PdfEngineError("badRequest", "forms.invalidValue")
		let revision = 1
		let gone = false
		const call = vi.fn((op: string, args: { readonly args?: { readonly value?: string }; readonly pages?: readonly number[] }) => {
			if (op === "state") return gone ? Promise.reject(new Error("closed")) : Promise.resolve(state(revision, false))
			if (op === "widgets") return Promise.resolve((args.pages ?? []).map(page => text(page, "")))

			revision++

			if (args.args?.value === "bad") return Promise.reject(refused)

			return Promise.resolve({ pages: [0, 39], state: state(revision, true), widgets: [text(0, "Ada"), text(39, "Sum")] })
		})
		const engine = { call, queued: vi.fn() } as unknown as PdfEditEngine
		const document = MupdfPdfDocument.open(engine, {
			pageCount: PAGES,
			tileSize: 256,
			facts: { info: null, permissions: null, signatures: null, outline: null }
		})
		const model = new PdfEditSessionModel(engine, document, state(1, false))
		const step = (value: string, final: boolean, id = "fill") =>
			model.dispatch("forms.setField", { page: 0, widget: 0, value } as never, { id, final })

		return {
			model,
			step,
			refused,
			ops: () => call.mock.calls.map(([op]) => op),
			lastPages: () => call.mock.lastCall?.[1].pages,
			close: () => {
				gone = true
			}
		}
	}

	it("shows the document as it was when a later step of a gesture is refused", async () => {
		const { model, step, refused, ops, lastPages } = gestureSession()

		model.want([0, 5])
		await new Promise(resolve => setTimeout(resolve, 0))
		await step("Ada", false)
		expect(model.getSnapshot()).toMatchObject({ state: { dirty: true }, pending: 0 })

		const shown = model.getSnapshot().document
		const pending: number[] = []

		model.subscribe(() => {
			pending.push(model.getSnapshot().pending)
		})

		await expect(step("bad", true)).rejects.toBe(refused)
		expect(ops()).toEqual(["widgets", "dispatch", "dispatch", "state", "widgets"])
		expect(lastPages()).toEqual([0, 39])

		const after = model.getSnapshot()

		expect(after).toMatchObject({ state: { dirty: false, revision: 3 }, pending: 0, touched: [0, 39] })
		expect(after.document).not.toBe(shown)
		expect(after.widgets.get(0)).toEqual(text(0, "").widgets)
		expect(after.widgets.get(39)).toEqual(text(39, "").widgets)
		// Pending until the page shows it.
		expect(pending).toEqual([1, 0])
	})

	it("reads nothing more for a refusal that took nothing back", async () => {
		const { model, step, refused, ops } = gestureSession()

		await expect(step("bad", false)).rejects.toBe(refused)
		await step("Ada", true)
		// A new gesture, and a single command.
		await expect(step("bad", true)).rejects.toBe(refused)
		await step("Ada", false)
		await expect(step("bad", true, "other")).rejects.toBe(refused)
		await expect(model.dispatch("forms.setField", { value: "bad" } as never)).rejects.toBe(refused)
		expect(new Set(ops())).toEqual(new Set(["dispatch"]))
		expect(model.getSnapshot().pending).toBe(0)
	})

	it("passes the refusal on when the engine no longer answers", async () => {
		const { model, step, refused, close } = gestureSession()

		await step("Ada", false)
		close()
		await expect(step("bad", true)).rejects.toBe(refused)
		expect(model.getSnapshot().pending).toBe(0)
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
