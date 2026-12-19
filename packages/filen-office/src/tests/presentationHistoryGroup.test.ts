import { describe, expect, it } from "vitest"
import { emitPptx } from "../core/pptx/write/emit"
import type { Touch } from "../core/presentation/edit/apply"
import { DeckHistory, opBytesOf, touchKey, type Fingerprint, type HistoryLimits } from "../core/presentation/edit/history"
import type { DeckOp } from "../core/presentation/edit/ops"
import { slideRef, type Xfrm } from "../core/presentation/model"
import { createEditCapability, sessionEdits } from "../dom/presentation/engine/edit"
import { editDeck, editHarness, shapeById } from "./presentationEditFixtures"
import { saveEdits } from "./pptxWriteFixtures"

// A history group: steps of one group join into one step (a batch of their ops), undone and redone as one; a group's
// step never outgrows the byte budget; typing bursts coalesce as before.

const SLIDE = slideRef(1)

function touch(id: number): Touch {
	return { kind: "shape", slide: SLIDE, shape: id, dirt: { kind: "xfrm" } }
}

function setAlt(id: number, value: string | undefined): DeckOp {
	return {
		family: "shape",
		kind: "setAlt",
		target: { slide: SLIDE, id },
		alt: value === undefined ? undefined : { descr: value }
	} as DeckOp
}

class Toy {
	readonly values = new Map<string, string>()
	readonly history: DeckHistory

	constructor(limits?: HistoryLimits) {
		this.history = new DeckHistory(key => this.fingerprint(key), limits)
	}

	fingerprint(key: string): Fingerprint {
		const value = this.values.get(key)

		return value === undefined ? { digest: "", exists: false } : { digest: value, exists: true }
	}

	set(id: number, value: string | undefined, options: { burst?: string; group?: string; bytes?: number } = {}): void {
		const key = touchKey(touch(id))
		const before = new Map([[key, this.fingerprint(key)]])
		const prior = this.values.get(key)

		if (value === undefined) this.values.delete(key)
		else this.values.set(key, value)

		this.history.push({
			op: setAlt(id, value),
			inverse: { ops: [setAlt(id, prior)], bytes: 0 },
			touches: [touch(id)],
			before,
			after: new Map([[key, this.fingerprint(key)]]),
			bytes: options.bytes ?? 10,
			burst: options.burst,
			...(options.group === undefined ? {} : { group: options.group })
		})
	}

	private replay(op: DeckOp | undefined): void {
		if (op?.family === "batch") {
			for (const each of op.ops) this.replay(each)

			return
		}

		if (op?.family !== "shape" || op.kind !== "setAlt") return

		const key = touchKey(touch(op.target.id))

		if (op.alt?.descr === undefined) this.values.delete(key)
		else this.values.set(key, op.alt.descr)
	}

	undo(): void {
		for (const op of this.history.peekUndo()?.inverse.ops ?? []) this.replay(op)

		this.history.undone()
	}

	redo(): void {
		this.replay(this.history.peekRedo()?.op)
		this.history.redone()
	}

	snapshot(): Record<string, string> {
		return Object.fromEntries(this.values)
	}
}

describe("deck history groups", () => {
	it("joins the steps of one group, whatever they touch, into one step undone and redone at once", () => {
		const toy = new Toy()

		toy.set(1, "a", { group: "run" })
		toy.set(2, "b", { group: "run" })
		toy.set(1, "c", { group: "run" })
		toy.set(3, "d", { group: "run" })

		const done = toy.snapshot()
		const step = toy.history.peekUndo()

		expect(toy.history.size.steps).toBe(1)
		expect(step?.op).toEqual({ family: "batch", kind: "batch", ops: [setAlt(1, "a"), setAlt(2, "b"), setAlt(1, "c"), setAlt(3, "d")] })
		// The last step's inverse first.
		expect(step?.inverse.ops).toEqual([setAlt(3, undefined), setAlt(1, "a"), setAlt(2, undefined), setAlt(1, undefined)])
		expect(step?.touches.map(touchKey)).toEqual([touch(1), touch(2), touch(3)].map(touchKey))
		expect(toy.history.dirty).toBe(true)

		toy.undo()
		expect(toy.values.size).toBe(0)
		expect(toy.history.dirty).toBe(false)
		expect(toy.history.canUndo).toBe(false)

		toy.redo()
		expect(toy.snapshot()).toEqual(done)
		expect(toy.history.dirty).toBe(true)
	})

	it("keeps steps before and after the group, and another group, as steps of their own", () => {
		const toy = new Toy()

		toy.set(1, "user")
		toy.set(2, "a", { group: "one" })
		toy.set(3, "b", { group: "one" })
		toy.set(4, "c", { group: "two" })
		toy.set(5, "after")
		toy.set(6, "d", { group: "two" })

		expect(toy.history.depth.undo).toBe(5)
		toy.undo()
		toy.undo()
		toy.undo()
		expect(toy.snapshot()).toEqual({ [touchKey(touch(1))]: "user", [touchKey(touch(2))]: "a", [touchKey(touch(3))]: "b" })
		toy.undo()
		expect(toy.snapshot()).toEqual({ [touchKey(touch(1))]: "user" })
	})

	it("adds up the bytes of the steps it joins", () => {
		const toy = new Toy()

		toy.set(1, "a", { group: "run", bytes: 100 })
		toy.set(2, "b", { group: "run", bytes: 50 })
		expect(toy.history.size).toEqual({ steps: 1, bytes: 150 })
	})

	it("does not join across a saved state", () => {
		const toy = new Toy()

		toy.set(1, "a", { group: "run" })
		toy.history.commit(toy.history.savePoint())
		toy.set(2, "b", { group: "run" })
		expect(toy.history.size.steps).toBe(2)
		toy.undo()
		expect(toy.history.dirty).toBe(false)
	})

	it("answers a join before the push as the push decides it, with the saved state or a save in flight on an undone step", () => {
		for (const anchor of ["saved", "inFlight"] as const) {
			const toy = new Toy({ maxSteps: 100, maxBytes: 1000 })

			toy.set(1, "a", { group: "run", bytes: 600 })
			toy.set(2, "user")

			if (anchor === "saved") toy.history.commit(toy.history.savePoint())
			else toy.history.beginSave()

			toy.undo()

			// The push discards the redo branch, moving the anchor onto the group's step: it starts a step of its own.
			expect(toy.history.joinsTop({ group: "run" })).toBe(false)
			expect(toy.history.groupFits({ group: "run", bytes: 1000 })).toBe(true)
			toy.set(3, "b", { group: "run", bytes: 400 })
			expect(toy.history.depth).toEqual({ undo: 2, redo: 0 })
		}
	})

	it("joins the group's step again once an unanchored edit on top of it is undone", () => {
		const toy = new Toy()

		toy.set(1, "a", { group: "run" })
		toy.set(2, "user")
		toy.undo()
		expect(toy.history.joinsTop({ group: "run" })).toBe(true)
		toy.set(3, "b", { group: "run" })
		expect(toy.history.depth).toEqual({ undo: 1, redo: 0 })
	})

	it("tells when a step would take its group past the byte budget", () => {
		const toy = new Toy({ maxSteps: 100, maxBytes: 1000 })

		toy.set(9, "before", { bytes: 900 })
		toy.set(1, "a", { group: "run", bytes: 600 })
		// Trimming the older step made room; the group's step stays.
		expect(toy.history.size).toEqual({ steps: 1, bytes: 600 })
		expect(toy.history.groupFits({ group: "run", bytes: 400 })).toBe(true)
		expect(toy.history.groupFits({ group: "run", bytes: 401 })).toBe(false)
		// Another group, or none, starts a step of its own.
		expect(toy.history.groupFits({ group: "other", bytes: 1000 })).toBe(true)
		expect(toy.history.groupFits({ group: "other", bytes: 1001 })).toBe(false)
		expect(toy.history.groupFits({ bytes: 5000 })).toBe(true)
	})

	it("joins a long run in place, its inverse the last step's first and its count exact", () => {
		const toy = new Toy()
		const run = 3000

		toy.set(0, "user")

		for (let index = 1; index <= run; index++) toy.set(index % 700, `v${String(index)}`, { group: "run" })

		const step = toy.history.peekUndo()

		expect(toy.history.size.steps).toBe(2)
		expect(step?.op.family === "batch" ? step.op.ops.length : 0).toBe(run)
		expect(step?.inverse.ops.length).toBe(run)
		expect(step?.inverse.ops[0]).toEqual(setAlt(run % 700, `v${String(run - 700)}`))
		expect(step?.inverse.ops.at(-1)).toEqual(setAlt(1, undefined))
		expect(step?.touches.length).toBe(700)
		expect(step?.before.get(touchKey(touch(0)))).toEqual({ digest: "user", exists: true })
		// The running count matches the joined step counted whole.
		expect(toy.history.dirtyBytes).toBe(opBytesOf(setAlt(0, "user")) + opBytesOf(step?.op as DeckOp) + (step?.inverse.bytes ?? 0))

		toy.undo()
		expect(toy.snapshot()).toEqual({ [touchKey(touch(0))]: "user" })
		expect(toy.history.dirtyBytes).toBe(opBytesOf(setAlt(0, "user")))
		toy.undo()
		expect(toy.history.dirty).toBe(false)
		expect(toy.history.dirtyBytes).toBe(0)
	})

	it("joins a step to a group's step undone and redone as a fresh copy", () => {
		const toy = new Toy()

		toy.set(1, "a", { group: "run" })
		toy.set(2, "b", { group: "run" })
		toy.undo()
		toy.redo()
		toy.set(3, "c", { group: "run" })

		expect(toy.history.size.steps).toBe(1)
		expect(toy.history.peekUndo()?.inverse.ops).toEqual([setAlt(3, undefined), setAlt(2, undefined), setAlt(1, undefined)])
		toy.undo()
		expect(toy.values.size).toBe(0)
		expect(toy.history.dirty).toBe(false)
	})

	it("counts a joined key another step in range touched as that step's too", () => {
		const toy = new Toy()

		toy.set(5, "user")
		toy.set(1, "a", { group: "run" })
		toy.set(2, "b", { group: "run" })
		toy.set(5, "run", { group: "run" })
		toy.set(5, "user", { group: "run" })
		// Key 5 is as the first step left it, both steps name it: undoing the group leaves it the first step's alone.
		expect([...toy.history.dirtyTouchKeys()].sort()).toEqual([touch(1), touch(2), touch(5)].map(touchKey).sort())
		toy.undo()
		expect([...toy.history.dirtyTouchKeys()]).toEqual([touchKey(touch(5))])
		expect(toy.history.dirtyBytes).toBe(opBytesOf(setAlt(5, "user")))
	})

	it("leaves typing bursts as they were", () => {
		const toy = new Toy()

		toy.set(1, "h", { burst: "b1" })
		toy.set(1, "he", { burst: "b1" })
		toy.set(1, "hey", { burst: "b1" })
		expect(toy.history.size.steps).toBe(1)
		expect(toy.history.peekUndo()?.op).toEqual(setAlt(1, "hey"))
		toy.undo()
		expect(toy.values.size).toBe(0)
		expect(toy.history.dirty).toBe(false)
	})

	it("never coalesces a burst into a group's step, or a group's step into a burst", () => {
		const toy = new Toy()

		toy.set(1, "h", { burst: "b1" })
		toy.set(1, "he", { burst: "b1", group: "run" })
		toy.set(1, "hey", { burst: "b1" })
		expect(toy.history.size.steps).toBe(3)
		toy.undo()
		expect(toy.snapshot()).toEqual({ [touchKey(touch(1))]: "he" })
		toy.undo()
		expect(toy.snapshot()).toEqual({ [touchKey(touch(1))]: "h" })
	})
})

const EDIT = { emit: emitPptx } as never

describe("grouped deck commands", () => {
	it("are one undo step, redone as one, and save", async () => {
		const h = await editHarness(editDeck(), EDIT)
		const edit = createEditCapability(EDIT)
		const slide = await h.slide(0)
		const a = structuredClone(shapeById(slide.shapes, 3)?.xfrm) as Xfrm
		const b = structuredClone(shapeById(slide.shapes, 4)?.xfrm) as Xfrm
		const move = (id: number, xfrm: Xfrm): DeckOp => ({ family: "shape", kind: "setXfrm", target: { slide: slide.ref, id }, xfrm })

		expect(await edit.command(h.context, move(3, { ...a, x: a.x + 1000 }), undefined, "run")).toMatchObject({ ok: true })
		expect(await edit.command(h.context, move(4, { ...b, y: b.y + 2000 }), undefined, "run")).toMatchObject({ ok: true })
		expect(await edit.command(h.context, move(3, { ...a, x: a.x + 3000 }), undefined, "run")).toMatchObject({ ok: true })
		expect(sessionEdits(h.session).history.depth).toEqual({ undo: 1, redo: 0 })

		expect(await h.undo()).toMatchObject({ ok: true, dirty: false })
		expect(shapeById(slide.shapes, 3)?.xfrm).toEqual(a)
		expect(shapeById(slide.shapes, 4)?.xfrm).toEqual(b)

		expect(await h.redo()).toMatchObject({ ok: true, dirty: true })
		expect(shapeById(slide.shapes, 3)?.xfrm).toEqual({ ...a, x: a.x + 3000 })
		expect(shapeById(slide.shapes, 4)?.xfrm).toEqual({ ...b, y: b.y + 2000 })

		expect(await h.undo()).toMatchObject({ ok: true, dirty: false })
		expect(await h.redo()).toMatchObject({ ok: true })
		await expect(saveEdits(h, sessionEdits(h.session).history.revision)).resolves.toBeInstanceOf(Uint8Array)
		h.close()
	})

	it("refuse a command that would take the group past the history budget, taking it back", async () => {
		const h = await editHarness(editDeck(), EDIT)
		const edit = createEditCapability(EDIT)
		const slide = await h.slide(0)
		const history = sessionEdits(h.session).history
		const a = structuredClone(shapeById(slide.shapes, 3)?.xfrm) as Xfrm
		const b = structuredClone(shapeById(slide.shapes, 4)?.xfrm) as Xfrm
		const move = (id: number, xfrm: Xfrm): DeckOp => ({ family: "shape", kind: "setXfrm", target: { slide: slide.ref, id }, xfrm })

		expect(await edit.command(h.context, move(3, { ...a, x: a.x + 1000 }), undefined, "run")).toMatchObject({ ok: true })

		const one = history.size.bytes
		const revision = history.revision

		// Room for the first step only.
		;(history as unknown as { limits: HistoryLimits }).limits = { maxSteps: 500, maxBytes: one + 1 }

		// The refusal names the revision the group's last accepted command answered: its step is on top.
		expect(await edit.command(h.context, move(4, { ...b, y: b.y + 2000 }), undefined, "run")).toEqual({
			ok: false,
			refusal: "tooLarge",
			revision
		})
		expect(shapeById(slide.shapes, 4)?.xfrm).toEqual(b)
		expect(history.revision).toBe(revision)
		expect(history.size.bytes).toBe(one)

		// The group so far is still one step on top: undoing it rolls the run back.
		expect(await h.undo()).toMatchObject({ ok: true, dirty: false })
		expect(shapeById(slide.shapes, 3)?.xfrm).toEqual(a)
		h.close()
	})

	it("refuse a group's first command over the budget with the revision of the unrelated step on top", async () => {
		const h = await editHarness(editDeck(), EDIT)
		const edit = createEditCapability(EDIT)
		const slide = await h.slide(0)
		const history = sessionEdits(h.session).history
		const a = structuredClone(shapeById(slide.shapes, 3)?.xfrm) as Xfrm
		const b = structuredClone(shapeById(slide.shapes, 4)?.xfrm) as Xfrm
		const move = (id: number, xfrm: Xfrm): DeckOp => ({ family: "shape", kind: "setXfrm", target: { slide: slide.ref, id }, xfrm })
		const user = await edit.command(h.context, move(3, { ...a, x: a.x + 1000 }))

		expect(user).toMatchObject({ ok: true })
		;(history as unknown as { limits: HistoryLimits }).limits = { maxSteps: 500, maxBytes: 1 }

		// No command of the group was accepted, so no revision it answered matches: nothing of the group to undo.
		expect(await edit.command(h.context, move(4, { ...b, y: b.y + 2000 }), undefined, "run")).toEqual({
			ok: false,
			refusal: "tooLarge",
			revision: user.ok ? user.revision : -1
		})
		expect(shapeById(slide.shapes, 4)?.xfrm).toEqual(b)
		expect(history.depth).toEqual({ undo: 1, redo: 0 })
		expect(shapeById(slide.shapes, 3)?.xfrm).toEqual({ ...a, x: a.x + 1000 })
		h.close()
	})

	it("answer whether each step joined the group's step on top or started one, across a save or an edit", async () => {
		const h = await editHarness(editDeck(), EDIT)
		const edit = createEditCapability(EDIT)
		const slide = await h.slide(0)
		const history = sessionEdits(h.session).history
		const a = structuredClone(shapeById(slide.shapes, 3)?.xfrm) as Xfrm
		const b = structuredClone(shapeById(slide.shapes, 4)?.xfrm) as Xfrm
		const move = (id: number, xfrm: Xfrm): DeckOp => ({ family: "shape", kind: "setXfrm", target: { slide: slide.ref, id }, xfrm })

		expect(await edit.command(h.context, move(3, { ...a, x: a.x + 1000 }), undefined, "run")).toMatchObject({
			ok: true,
			group: "started"
		})
		expect(await edit.command(h.context, move(4, { ...b, y: b.y + 1000 }), undefined, "run")).toMatchObject({
			ok: true,
			group: "joined"
		})

		// A save commit keeps the revision, yet the next step starts one of its own.
		const revision = history.revision

		history.commit(history.savePoint())
		expect(history.revision).toBe(revision)
		expect(await edit.command(h.context, move(3, { ...a, x: a.x + 2000 }), undefined, "run")).toMatchObject({
			ok: true,
			group: "started"
		})
		expect(history.depth).toEqual({ undo: 2, redo: 0 })

		// An edit in between does too.
		expect(await edit.command(h.context, move(4, { ...b, y: b.y + 3000 }))).not.toHaveProperty("group")
		expect(await edit.command(h.context, move(3, { ...a, x: a.x + 4000 }), undefined, "run")).toMatchObject({
			ok: true,
			group: "started"
		})
		expect(history.depth).toEqual({ undo: 4, redo: 0 })
		h.close()
	})
})
