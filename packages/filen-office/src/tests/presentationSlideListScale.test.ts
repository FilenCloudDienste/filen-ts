import { describe, expect, it } from "vitest"
import type { DeckOp } from "../core/presentation/edit/ops"
import { applySlide, type SlideSourceReading } from "../core/presentation/edit/apply/slide"
import type { PartReference } from "../core/presentation/edit/integrity"
import { slideRef, type Deck, type SlideNode, type SlideRef } from "../core/presentation/model"
import { budget, cpuMs } from "./timing"

// Many-slide delete, move and their undo at the deck's slide budget: each stays linear in the deck (one index of it,
// never a scan of it per slide), and the undo puts every slide back where it was.

const SLIDES = 10_000
const CPU_MS = 400

function partName(n: number): string {
	return `/ppt/slides/slide${String(n)}.xml`
}

function node(ref: SlideRef, n: number): SlideNode {
	return { ref, kind: "slide", part: partName(n), showMasterShapes: true, hidden: false, shapes: [], comments: [], revision: 0 }
}

// A deck of `count` parsed slides, each owning a notes slide; slide 1 jumps to slide 3.
function bigDeck(count: number): { deck: Deck; context: SlideSourceReading } {
	const refs = Array.from({ length: count }, (_, k) => slideRef(k + 1))
	const references = new Map<string, PartReference[]>()

	for (let n = 1; n <= count; n++)
		references.set(partName(n), [{ kind: "notesSlide", part: `/ppt/notesSlides/notesSlide${String(n)}.xml` }])

	references.get(partName(1))?.push({ kind: "slide", part: partName(3) })

	const deck = {
		slides: [...refs],
		masters: [],
		layouts: [],
		nodes: new Map(refs.map((ref, k) => [ref, node(ref, k + 1)])),
		sections: [],
		customShows: [],
		gate: []
	} as unknown as Deck
	const unused = (): never => {
		throw new Error("not reached")
	}
	const context: SlideSourceReading = {
		facts: { references: part => references.get(part), parts: () => references.keys() },
		partOf: ref => deck.nodes.get(ref)?.part,
		rawParts: () => [],
		readSlides: unused,
		newPart: unused,
		sourceBytes: unused,
		newShapeId: unused,
		newSlideRef: unused,
		readShape: unused,
		movable: unused
	}

	return { deck, context }
}

function apply(deck: Deck, op: DeckOp, context: SlideSourceReading): readonly DeckOp[] {
	if (op.family !== "slide") throw new Error(`not a slide op: ${op.family}`)

	const result = applySlide.apply(deck, op, context)

	if (result.kind !== "applied") throw new Error(`refused: ${result.reason}`)

	return result.inverse.ops
}

function timed(run: () => void): number {
	const start = cpuMs()

	run()

	return cpuMs() - start
}

describe("slide list ops at scale", () => {
	it("deletes half of a 10,000-slide deck, and its undo puts each back, within budget", () => {
		const { deck, context } = bigDeck(SLIDES)
		const before = [...deck.slides]
		// Every other slide, named last first: the op deletes them in deck order.
		const gone = before.filter((_, k) => k % 2 === 0).reverse()
		let back: readonly DeckOp[] = []
		const cpu = timed(() => {
			back = apply(deck, { family: "slide", kind: "delete", slides: gone }, context)
		})

		expect(deck.slides).toEqual(before.filter((_, k) => k % 2 === 1))
		expect(deck.nodes.size).toBe(SLIDES / 2)

		const restore = back[0]

		if (restore?.family !== "slide" || restore.kind !== "restore") throw new Error("no restore")

		expect(restore.slides.map(entry => entry.ref)).toEqual([...gone].reverse())
		expect(restore.slides.map(entry => entry.at)).toEqual(gone.map((_, k) => 2 * k))

		const undo = timed(() => {
			for (const op of back) apply(deck, op, context)
		})

		expect(deck.slides).toEqual(before)
		expect(deck.nodes.size).toBe(SLIDES)
		expect(cpu).toBeLessThanOrEqual(budget(CPU_MS))
		expect(undo).toBeLessThanOrEqual(budget(CPU_MS))
	})

	it("refuses a restore whose indices are not a delete's, leaving the deck as it was", () => {
		const { deck, context } = bigDeck(4)
		const before = [...deck.slides]
		const entry = (ref: number, at: number): { ref: SlideRef; at: number; parts: [] } => ({ ref: slideRef(ref), at, parts: [] })

		for (const slides of [[entry(10, -1)], [entry(10, 1.5)], [entry(10, 1), entry(11, 1)]]) {
			const result = applySlide.apply(deck, { family: "slide", kind: "restore", slides }, context)

			expect(result.kind).toBe("refused")
			expect(deck.slides).toEqual(before)
		}
	})

	it("puts restored slides past the deck's end at its end, in order", () => {
		const { deck, context } = bigDeck(2)
		const parked = (ref: number): SlideNode => node(slideRef(ref), ref)
		const slides = [
			{ ref: slideRef(7), at: 1, parts: [], nodes: [parked(7)] },
			{ ref: slideRef(8), at: 9, parts: [], nodes: [parked(8)] },
			{ ref: slideRef(9), at: 12, parts: [], nodes: [parked(9)] }
		]

		apply(deck, { family: "slide", kind: "restore", slides }, context)

		expect(deck.slides).toEqual([1, 7, 2, 8, 9].map(slideRef))
	})

	it("moves half of a 10,000-slide deck, and its undo puts each back, within budget", () => {
		const { deck, context } = bigDeck(SLIDES)
		const before = [...deck.slides]
		const moving = before.filter((_, k) => k % 2 === 1)
		let back: readonly DeckOp[] = []
		const cpu = timed(() => {
			back = apply(deck, { family: "slide", kind: "move", slides: moving, to: 0 }, context)
		})

		expect(deck.slides).toEqual([...moving, ...before.filter((_, k) => k % 2 === 0)])

		expect(back.length).toBe(1)

		let redo: readonly DeckOp[] = []
		const undoCpu = timed(() => {
			for (const op of back) redo = apply(deck, op, context)
		})

		expect(deck.slides).toEqual(before)

		const redoCpu = timed(() => {
			for (const op of redo) apply(deck, op, context)
		})

		expect(deck.slides).toEqual([...moving, ...before.filter((_, k) => k % 2 === 0)])
		expect(cpu).toBeLessThanOrEqual(budget(CPU_MS))
		expect(undoCpu).toBeLessThanOrEqual(budget(CPU_MS))
		expect(redoCpu).toBeLessThanOrEqual(budget(CPU_MS))
	})

	it("refuses a placing move with a repeated slide, a missing index or indices out of order", () => {
		for (const [slides, at] of [
			[
				[1, 1],
				[0, 1]
			],
			[[1, 2], [0]],
			[
				[1, 2],
				[1, 0]
			],
			[
				[1, 2],
				[0, 0]
			],
			[
				[1, 2],
				[-1, 0]
			],
			[
				[1, 2],
				[0, 0.5]
			],
			[
				[1, 2],
				[0, 9]
			]
		] as const) {
			const { deck, context } = bigDeck(5)
			const result = applySlide.apply(deck, { family: "slide", kind: "move", slides: slides.map(slideRef), at }, context)

			expect(result.kind).toBe("refused")
		}
	})

	it("refuses a list op naming a slide not in the deck, either side of the scan threshold", () => {
		for (const count of [3, 40]) {
			const { deck, context } = bigDeck(count)
			const slides = [...deck.slides.slice(0, count - 1), slideRef(count + 100)]
			const result = applySlide.apply(deck, { family: "slide", kind: "hide", slides, hidden: true }, context)

			expect(result.kind).toBe("refused")
		}
	})
})
