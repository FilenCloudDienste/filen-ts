import { describe, expect, it, vi } from "vitest"
import { emitPptx } from "../core/pptx/write/emit"
import type { HistoryLimits } from "../core/presentation/edit/history"
import type { DeckOp } from "../core/presentation/edit/ops"
import { refused, type Xfrm } from "../core/presentation/model"
import { createEditCapability, sessionEdits } from "../dom/presentation/engine/edit"
import { editDeck, editHarness, shapeById } from "./presentationEditFixtures"

// A grouped command over the history budget whose take-back is refused: the op stays applied as a step of its own,
// outside the group, so the history matches the deck, and the command is refused "failed", not as an overflow. A save
// committed while an op is taken back leaves the page told the deck's dirty state as it is again.

const failing = vi.hoisted(() => ({ next: false, before: undefined as (() => void) | undefined }))

vi.mock("../core/presentation/edit/apply", async importOriginal => {
	const original = await importOriginal<typeof import("../core/presentation/edit/apply")>()

	return {
		...original,
		applyAll: (...args: Parameters<typeof original.applyAll>) => {
			const before = failing.before

			failing.before = undefined
			before?.()

			if (!failing.next) return original.applyAll(...args)

			failing.next = false

			return refused("failed", "take-back refused")
		}
	}
})

const EDIT = { emit: emitPptx } as never

describe("a grouped command whose take-back is refused", () => {
	it("keeps the op as a step of its own under a different refusal", async () => {
		const h = await editHarness(editDeck(), EDIT)
		const edit = createEditCapability(EDIT)
		const slide = await h.slide(0)
		const history = sessionEdits(h.session).history
		const a = structuredClone(shapeById(slide.shapes, 3)?.xfrm) as Xfrm
		const b = structuredClone(shapeById(slide.shapes, 4)?.xfrm) as Xfrm
		const move = (id: number, xfrm: Xfrm): DeckOp => ({ family: "shape", kind: "setXfrm", target: { slide: slide.ref, id }, xfrm })
		const first = await edit.command(h.context, move(3, { ...a, x: a.x + 1000 }), undefined, "run")

		expect(first).toMatchObject({ ok: true })
		;(history as unknown as { limits: HistoryLimits }).limits = { maxSteps: 500, maxBytes: history.size.bytes + 1 }
		failing.next = true

		const answer = await edit.command(h.context, move(4, { ...b, y: b.y + 2000 }), undefined, "run")

		expect(answer).toMatchObject({ ok: false, refusal: "failed" })
		// The history moved past the group's last accepted revision: no single undo takes the group back.
		expect(answer.ok ? undefined : answer.revision).not.toBe(first.ok ? first.revision : undefined)
		expect(shapeById(slide.shapes, 4)?.xfrm).toEqual({ ...b, y: b.y + 2000 })
		// The op's step is held on its own; the budget trimmed the group's step under it, the oldest.
		expect(history.depth).toEqual({ undo: 1, redo: 0 })
		expect(history.peekUndo()?.group).toBeUndefined()
		expect(await h.undo()).toMatchObject({ ok: true })
		expect(shapeById(slide.shapes, 4)?.xfrm).toEqual(b)
		expect(shapeById(slide.shapes, 3)?.xfrm).toEqual({ ...a, x: a.x + 1000 })
		expect(history.canUndo).toBe(false)
		h.close()
	})

	it("tells the page the dirty state again when a save committed while the op was taken back", async () => {
		const h = await editHarness(editDeck(), EDIT)
		const edit = createEditCapability(EDIT)
		const slide = await h.slide(0)
		const history = sessionEdits(h.session).history
		const a = structuredClone(shapeById(slide.shapes, 3)?.xfrm) as Xfrm
		const move = (id: number, xfrm: Xfrm): DeckOp => ({ family: "shape", kind: "setXfrm", target: { slide: slide.ref, id }, xfrm })

		// A save of the deck as opened, in flight.
		const point = history.savePoint()

		expect(await edit.command(h.context, move(3, { ...a, x: a.x + 1000 }), undefined, "run")).toMatchObject({ ok: true })
		;(history as unknown as { limits: HistoryLimits }).limits = { maxSteps: 500, maxBytes: history.size.bytes + 1 }
		// It commits as the take-back runs: the keys it reads have the op applied (the shape back where it was saved),
		// and the page is told the deck matches the file.
		failing.before = () => {
			history.commit(point)
			h.session.package = { ...h.session.package }
			h.session.emit({ type: "changed", revision: history.revision, dirty: history.dirty, slides: [] })
		}

		const at = h.events.length
		const answer = await edit.command(h.context, move(3, a), undefined, "run")
		const told = h.events.slice(at).flatMap(event => (event.type === "changed" ? [event.dirty] : []))

		// Taken back, the deck differs from the file again, and the page is told so.
		expect(answer).toMatchObject({ ok: false, refusal: "tooLarge" })
		expect(told).toEqual([false, true])
		expect(history.dirty).toBe(true)
		expect(shapeById(slide.shapes, 3)?.xfrm).toEqual({ ...a, x: a.x + 1000 })
		h.close()
	})
})
