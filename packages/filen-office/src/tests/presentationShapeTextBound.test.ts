import { describe, expect, it } from "vitest"
import type { TextLayoutRequest } from "../core/presentation/render/services"
import { askedShapeText, holdShapeText, SHAPE_TEXTS_KEPT } from "../dom/presentation/engine/view"

// The shapeText answers a session keeps: one revision per slide, at most SHAPE_TEXTS_KEPT, the least recently asked
// let go of first.

const request = {} as TextLayoutRequest

describe("shapeText answers held", () => {
	it("lets go of a slide's answers read at another revision, keeping other slides'", () => {
		const shapes = new Map<string, { revision: number; request: TextLayoutRequest }>()

		holdShapeText(shapes, "1:", "1:2", { revision: 1, request })
		holdShapeText(shapes, "1:", "1:3:0:1", { revision: 1, request })
		holdShapeText(shapes, "11:", "11:2", { revision: 1, request })
		holdShapeText(shapes, "1:", "1:4", { revision: 2, request })

		expect([...shapes.keys()]).toEqual(["11:2", "1:4"])
	})

	it("keeps at most SHAPE_TEXTS_KEPT answers, the oldest going first", () => {
		const shapes = new Map<string, { revision: number; request: TextLayoutRequest }>()

		for (let slide = 0; slide < SHAPE_TEXTS_KEPT + 5; slide++) {
			holdShapeText(shapes, `${String(slide)}:`, `${String(slide)}:1`, { revision: 1, request })
		}

		expect(shapes.size).toBe(SHAPE_TEXTS_KEPT)
		expect(shapes.has("0:1")).toBe(false)
		expect(shapes.has(`${String(SHAPE_TEXTS_KEPT + 4)}:1`)).toBe(true)
	})

	it("keeps an old answer asked for again, letting go of the least recently asked instead", () => {
		const shapes = new Map<string, { revision: number; request: TextLayoutRequest }>()

		for (let slide = 0; slide < SHAPE_TEXTS_KEPT; slide++) {
			holdShapeText(shapes, `${String(slide)}:`, `${String(slide)}:1`, { revision: 1, request })
		}

		// The oldest, asked for again before the bound is reached, moves last.
		const oldest = shapes.get("0:1")

		expect(oldest).toBeDefined()
		if (oldest !== undefined) askedShapeText(shapes, "0:1", oldest)
		expect([...shapes.keys()].at(-1)).toBe("0:1")

		holdShapeText(shapes, `${String(SHAPE_TEXTS_KEPT)}:`, `${String(SHAPE_TEXTS_KEPT)}:1`, { revision: 1, request })

		expect(shapes.size).toBe(SHAPE_TEXTS_KEPT)
		expect(shapes.has("0:1")).toBe(true)
		expect(shapes.has("1:1")).toBe(false)
		expect(shapes.has(`${String(SHAPE_TEXTS_KEPT)}:1`)).toBe(true)
	})
})
