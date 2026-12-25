import { describe, expect, it } from "vitest"
import { heldBytesOf, type Touch } from "../core/presentation/edit/apply"
import { digestOf, sameDigest } from "../core/presentation/edit/changes"
import {
	DeckHistory,
	opBytesOf,
	touchKey,
	UNKNOWN_FINGERPRINT,
	type Fingerprint,
	type HistoryLimits,
	type HistoryStep
} from "../core/presentation/edit/history"
import type { DeckOp } from "../core/presentation/edit/ops"
import { slideRef, type SlideRef } from "../core/presentation/model"
import { sessionEdits } from "../dom/presentation/engine/edit"
import { review } from "../dom/presentation/engine/review"
import { odpBytes, page } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { body, buildPptx, para, sp } from "./pptxFixtures"
import { editDeckOptions } from "./presentationEditFixtures"
import { budget, cpuMs } from "./timing"

// The deck history over a toy model (a map of key → value): each step sets keys, its inverse sets them back.

const SLIDE = slideRef(1)

function touch(id: number): Touch {
	return { kind: "shape", slide: SLIDE, shape: id, dirt: { kind: "xfrm" } }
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

	// Sets shape `id`'s value (undefined removes it) as one step, coalescing into `burst`; the inverse is kept as the
	// prior value.
	set(id: number, value: string | undefined, options: { burst?: string; bytes?: number } = {}): void {
		const key = touchKey(touch(id))
		const before = new Map([[key, this.fingerprint(key)]])
		const prior = this.values.get(key)

		if (value === undefined) this.values.delete(key)
		else this.values.set(key, value)
		this.history.push({
			op: {
				family: "shape",
				kind: "setAlt",
				target: { slide: SLIDE, id },
				alt: value === undefined ? undefined : { descr: value }
			} as DeckOp,
			inverse: {
				ops: [
					{
						family: "shape",
						kind: "setAlt",
						target: { slide: SLIDE, id },
						alt: prior === undefined ? undefined : { descr: prior }
					}
				],
				bytes: options.bytes ?? 0
			},
			touches: [touch(id)],
			before,
			after: new Map([[key, this.fingerprint(key)]]),
			bytes: options.bytes ?? 10,
			burst: options.burst
		})
	}

	private replay(op: DeckOp | undefined): void {
		if (op?.family !== "shape" || op.kind !== "setAlt") return

		const key = touchKey(touch(op.target.id))

		if (op.alt?.descr === undefined) this.values.delete(key)
		else this.values.set(key, op.alt.descr)
	}

	undo(): void {
		const step = this.history.peekUndo()

		for (const op of step?.inverse.ops ?? []) this.replay(op)

		this.history.undone()
	}

	redo(): void {
		this.replay(this.history.peekRedo()?.op)
		this.history.redone()
	}
}

describe("deck history", () => {
	it("undo back to the saved state is clean; redo is dirty again", () => {
		const toy = new Toy()

		toy.set(1, "a")
		toy.set(2, "b")
		expect(toy.history.dirty).toBe(true)
		toy.undo()
		toy.undo()
		expect(toy.history.dirty).toBe(false)
		expect(toy.history.atSaved).toBe(true)
		toy.redo()
		expect(toy.history.dirty).toBe(true)
	})

	it("an op followed by the op of its inverse cancels out though both are new steps", () => {
		const toy = new Toy()

		toy.set(1, "a")
		toy.set(2, "b")
		toy.set(1, undefined)
		expect([...toy.history.dirtyTouchKeys()]).toEqual(["s:1:2:x"])
		toy.set(2, undefined)
		expect(toy.history.dirty).toBe(false)
		expect(toy.history.atSaved).toBe(false)
	})

	it("a discarded redo branch that held the saved state never looks saved at the same position", () => {
		const toy = new Toy()

		toy.set(1, "a")

		const point = toy.history.savePoint()

		toy.history.commit(point)
		expect(toy.history.dirty).toBe(false)
		toy.undo()
		expect(toy.history.dirty).toBe(true)
		// A new step at the position the saved state had, with another value.
		toy.set(1, "z")
		expect(toy.history.atSaved).toBe(false)
		expect(toy.history.dirty).toBe(true)
		// Writing the saved value again is clean by fingerprint, though no step is the saved one.
		toy.set(1, "a")
		expect(toy.history.dirty).toBe(false)
		expect(toy.history.atSaved).toBe(false)
	})

	it("a save point committed after more steps makes exactly its state the saved one", () => {
		const toy = new Toy()

		toy.set(1, "a")

		const point = toy.history.savePoint()

		toy.set(1, "b")
		toy.history.commit(point)
		expect(toy.history.dirty).toBe(true)
		toy.undo()
		expect(toy.history.dirty).toBe(false)
	})

	it("a typing burst coalesces into one step, undone at once", () => {
		const toy = new Toy()

		toy.set(1, "h", { burst: "b1" })
		toy.set(1, "he", { burst: "b1" })
		toy.set(1, "hey", { burst: "b1" })
		expect(toy.history.size.steps).toBe(1)
		toy.undo()
		expect(toy.values.size).toBe(0)
		expect(toy.history.dirty).toBe(false)
	})

	it("a burst does not coalesce into the saved state's step", () => {
		const toy = new Toy()

		toy.set(1, "h", { burst: "b1" })
		toy.history.commit(toy.history.savePoint())
		toy.set(1, "he", { burst: "b1" })
		expect(toy.history.size.steps).toBe(2)
		toy.undo()
		expect(toy.history.dirty).toBe(false)
	})

	it("is held to its step and byte limits, and a trimmed saved state still reads dirty", () => {
		const toy = new Toy({ maxSteps: 5, maxBytes: 1000 })

		for (let index = 0; index < 20; index++) toy.set(index % 3, `v${String(index)}`)

		expect(toy.history.size.steps).toBe(5)
		expect(toy.history.dirty).toBe(true)

		for (let index = 0; index < 5; index++) toy.undo()

		expect(toy.history.canUndo).toBe(false)
		// The saved state (nothing set) is gone from the timeline: its fingerprints are kept, so this is dirty.
		expect(toy.history.dirty).toBe(true)

		const big = new Toy({ maxSteps: 500, maxBytes: 100 })

		for (let index = 0; index < 50; index++) big.set(index, "x", { bytes: 30 })

		expect(big.history.size.bytes).toBeLessThanOrEqual(100)
	})

	it("keeps the last step past the byte limit, undoable and redoable, until the next one replaces it", () => {
		const toy = new Toy({ maxSteps: 500, maxBytes: 100 })

		toy.set(1, "a")
		toy.set(2, "b", { bytes: 300 })
		expect(toy.history.size).toEqual({ steps: 1, bytes: 300 })
		toy.undo()
		expect(toy.values.has(touchKey(touch(2)))).toBe(false)
		toy.redo()
		expect(toy.values.get(touchKey(touch(2)))).toBe("b")
		expect(toy.history.depth).toEqual({ undo: 1, redo: 0 })
		toy.set(3, "c")
		expect(toy.history.size).toEqual({ steps: 1, bytes: 10 })
	})

	it("a redone step whose inverse grew stays, the furthest redo steps let go of before the oldest undo steps", () => {
		// The second of three steps redone with an inverse of `bytes`.
		const redone = (bytes: number): Toy => {
			const toy = new Toy({ maxSteps: 500, maxBytes: 100 })

			toy.set(1, "a", { bytes: 10 })
			toy.set(2, "b", { bytes: 30 })
			toy.set(3, "c", { bytes: 30 })
			toy.undo()
			toy.undo()

			const step = toy.history.peekRedo() as HistoryStep

			toy.history.replaceInverse(step, { ops: step.inverse.ops, bytes })
			toy.redo()

			return toy
		}

		const near = redone(80)

		expect(near.history.depth).toEqual({ undo: 2, redo: 0 })
		expect(near.history.size.bytes).toBe(90)

		const over = redone(200)

		expect(over.history.depth).toEqual({ undo: 1, redo: 0 })
		over.undo()
		expect([...over.values.values()]).toEqual(["a"])
		expect(over.history.dirty).toBe(true)
	})

	it("trims a step at the limit in time independent of what the saved state's baseline already holds", () => {
		const toy = new Toy({ maxSteps: 50, maxBytes: 64 * 1024 * 1024 })

		// Each trimmed step puts a new key in the saved state's baseline: 20,000 of them.
		for (let id = 0; id < 20_050; id++) toy.set(id, "v")

		const start = cpuMs()

		for (let id = 20_050; id < 21_050; id++) toy.set(id, "v")

		// A copy of the baseline per push (to take that push back) costs seconds here.
		expect(cpuMs() - start).toBeLessThan(budget(50))
		expect(toy.history.size.steps).toBe(50)
		expect(toy.history.dirty).toBe(true)
	})
})

describe("sameDigest", () => {
	it("answers as digestOf(a) === digestOf(b) over model-like values", () => {
		const values: unknown[] = [
			undefined,
			null,
			0,
			Number.NaN,
			1,
			"",
			"1",
			true,
			[],
			[undefined],
			[1, 2],
			[2, 1],
			{},
			{ a: undefined },
			{ src: { part: "x" } },
			{ revision: 3, lock: "gate" },
			{ a: 1 },
			{ a: 1, b: undefined },
			{ b: 2, a: 1 },
			{ a: 1, b: 2 },
			{ a: [1, { c: "x" }] },
			{ a: [1, { c: "y" }] },
			new Map([[1, "x"]]),
			[[1, "x"]],
			new Set([1, 2]),
			new Uint8Array([1, 2, 3]),
			new Uint8Array([1, 2, 4]),
			new Int8Array([1, 2, 3]),
			{ bytes: new Uint8Array([1, 2]), src: 1 },
			{ bytes: new Uint8Array([1, 2]) }
		]

		for (const a of values) for (const b of values) expect([a, b, sameDigest(a, b)]).toEqual([a, b, digestOf(a) === digestOf(b)])
	})
})

// What a step holds off its ops (an ODP design step's copied pages, a comment restore's comments) counts toward the
// history's byte limit with what its ops hold, and is counted once.
describe("a step's held bytes", () => {
	type Drive = Awaited<ReturnType<typeof driveSession>>

	const lastStep = (d: Drive): HistoryStep => sessionEdits(d.session).history.steps().at(-1) as HistoryStep
	const sum = (step: HistoryStep, of: (op: DeckOp) => number): number => step.inverse.ops.reduce((total, op) => total + of(op), 0)

	// The step in a history whose byte limit it passes only by what it holds off its ops: trimmed by the next step.
	function trimmedByHeld(step: HistoryStep, held: number): void {
		const history = new DeckHistory(() => UNKNOWN_FINGERPRINT, { maxBytes: step.bytes - Math.ceil(held / 2), maxSteps: 500 })
		const { id: _id, ...rest } = step

		history.push(rest)
		history.push({ ...rest, bytes: 0 })
		expect(history.size).toEqual({ steps: 1, bytes: 0 })
	}

	it("counts an ODP size change's held pages, trimmed by them, the same after an undo and a redo", async () => {
		const box = (name: string): string =>
			`<draw:frame draw:name="${name}" svg:x="1cm" svg:y="1cm" svg:width="8cm" svg:height="2cm"><draw:text-box><text:p>${name}</text:p></draw:text-box></draw:frame>`
		const d = await driveSession(odpBytes({ body: page(box("One")) + page(box("Two")) + page(box("Three")) }))

		for (const slide of d.session.deck.slides) await review(d.context, slide)

		const size = d.session.deck.size

		expect(
			(await d.command({ family: "design", kind: "setSize", scale: "ensureFit", cx: size.cx / 2, cy: size.cy / 2 } as DeckOp)).ok
		).toBe(true)

		const step = lastStep(d)
		const held = sum(step, heldBytesOf)

		expect(held).toBeGreaterThan(0)
		expect(step.inverse.bytes).toBe(sum(step, opBytesOf) + held)
		trimmedByHeld(step, held)

		const total = sessionEdits(d.session).history.size.bytes

		expect((await d.undo()).ok).toBe(true)
		expect((await d.redo()).ok).toBe(true)
		expect(sessionEdits(d.session).history.size.bytes).toBe(total)
	})

	it("counts a comment restore's held comments", async () => {
		const d = await driveSession(buildPptx(editDeckOptions()), "pptx")
		const slide = d.session.deck.slides[0] as SlideRef
		const id = "{66666666-6666-4666-8666-666666666666}"

		expect(
			(
				await d.command({
					family: "comment",
					kind: "add",
					slide,
					comment: { id, author: "{22222222-2222-4222-8222-222222222222}", text: "First", created: "2026-10-28T08:00:00.000Z" },
					authorName: "Cy Doe"
				})
			).ok
		).toBe(true)
		expect((await d.command({ family: "comment", kind: "edit", slide, id, text: "Second ".repeat(200) })).ok).toBe(true)

		const step = lastStep(d)
		const held = sum(step, heldBytesOf)

		expect(held).toBeGreaterThan(0)
		expect(step.inverse.bytes).toBe(sum(step, opBytesOf) + held)
		trimmedByHeld(step, held)
	})

	it("counts a slide delete's held parts once, on its ops", async () => {
		const d = await driveSession(buildPptx(editDeckOptions()), "pptx")

		expect((await d.command({ family: "slide", kind: "delete", slides: [d.session.deck.slides[1] as SlideRef] })).ok).toBe(true)

		const step = lastStep(d)

		expect(sum(step, heldBytesOf)).toBe(0)
		expect(step.inverse.bytes).toBe(sum(step, opBytesOf))
	})
})

describe("a step past the byte limit", () => {
	it("a delete of most of a deck is undone and redone whole", async () => {
		const shapes = sp(2, "One", undefined, "", body(para("One"))) + sp(3, "Two", undefined, "", body(para("Two")))
		const d = await driveSession(buildPptx({ slides: Array.from({ length: 12 }, () => ({ shapes })) }), "pptx")
		const history = sessionEdits(d.session).history
		const slides = [...d.session.deck.slides]
		const first = slides[0] as SlideRef

		Object.assign(history, { limits: { maxBytes: 16 * 1024, maxSteps: 500 } })
		expect((await d.command({ family: "shape", kind: "setAlt", target: { slide: first, id: 2 }, alt: { descr: "One" } })).ok).toBe(true)
		expect((await d.command({ family: "slide", kind: "delete", slides: slides.slice(1) })).ok).toBe(true)
		expect(history.size.bytes).toBeGreaterThan(history.limits.maxBytes)
		expect(history.depth).toEqual({ undo: 1, redo: 0 })

		expect((await d.undo()).ok).toBe(true)
		expect(d.session.deck.slides).toEqual(slides)
		expect((await d.redo()).ok).toBe(true)
		expect(d.session.deck.slides).toEqual([first])
		expect((await d.undo()).ok).toBe(true)
		expect(d.session.deck.slides).toEqual(slides)
	})
})
