// @vitest-environment happy-dom
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { drawingDataOf } from "../core/drawingml/data"
import { DrawingList, IDENTITY, ItemKind, rgba, type Paint, type Stroke } from "../core/drawingml/displayList"
import { paintDrawing } from "../react/docx/paint/drawing"

// Which painted paths the show recolours while a shape's fill or line colour animates: what the shape has, and nothing
// that only builds its paint (mask copies, pattern tiles).
const css = readFileSync(join(import.meta.dirname, "..", "css", "presentation.css"), "utf8")

const SOLID: Paint = { kind: "solid", color: rgba("0A141E", 0.5) }
const HATCH: Paint = { kind: "pattern", pattern: "ltHorz", foreground: rgba("000000"), background: rgba("FFFFFF") }

// A layer's DOM paint of one rectangle with both colours animating, and the paths each colour goes on.
function recolored(fill: Paint | undefined, line: { readonly paint: Paint; readonly compound: Stroke["compound"] } | undefined) {
	const list = new DrawingList()

	list.width = 100
	list.height = 50

	const paint = fill === undefined ? -1 : list.paint(fill)
	const stroke =
		line === undefined
			? -1
			: list.stroke({
					width: 6,
					paint: list.paint(line.paint),
					dash: "solid",
					customDash: null,
					cap: "flat",
					join: "miter",
					miterLimit: 8,
					compound: line.compound,
					inset: true
				})

	list.moveTo(0, 0)
	list.lineTo(100, 0)
	list.lineTo(100, 50)
	list.lineTo(0, 50)
	list.close()
	list.addItem(ItemKind.PATH, IDENTITY, 0, 0, 100, 50, 0, 0, paint, stroke, -1, -1, 0, 0)

	const host = document.createElement("div")

	host.className = "fo-show-dom"
	host.dataset["foFill"] = ""
	host.dataset["foStroke"] = ""
	host.appendChild(paintDrawing(drawingDataOf(list), { document, idPrefix: "d", imageUrl: () => undefined }))
	document.body.replaceChildren(host)

	// happy-dom matches only compound selectors inside :not(), so the one descendant selector is applied here.
	const on = (property: "fill" | "stroke"): Element[] => {
		const rule = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)].find(([, , body]) =>
			body?.includes(`${property}: var(--fo-show-${property})`)
		)
		const selector = rule?.[1]?.replaceAll(/\/\*.*?\*\//gsu, "").trim() ?? ""
		const matched = [...document.querySelectorAll(selector.replace(", defs path)", ")"))]

		return selector.includes(", defs path)") ? matched.filter(path => path.closest("defs") === null) : matched
	}

	return { host, fill: on("fill"), stroke: on("stroke") }
}

describe("colours of a shape's DOM paint in the show", () => {
	it("gives a filled shape without a line no outline", () => {
		const { host, fill, stroke } = recolored(SOLID, undefined)

		expect(fill).toEqual([...host.querySelectorAll("path")])
		expect(fill).toHaveLength(1)
		expect(stroke).toEqual([])
	})

	it("puts the line colour on the outline alone when the shape has no fill", () => {
		const { host, fill, stroke } = recolored(undefined, { paint: SOLID, compound: "sng" })

		expect(fill).toEqual([])
		expect(stroke).toEqual([...host.querySelectorAll("svg > path")])
		expect(stroke).toHaveLength(1)
	})

	it("leaves the mask of a compound line and the tiles of a pattern as they are", () => {
		const { host, fill, stroke } = recolored(HATCH, { paint: HATCH, compound: "dbl" })
		const painted = [...host.querySelectorAll("path")].filter(path => path.closest("defs") === null)

		expect(host.querySelectorAll("mask path[stroke]").length).toBeGreaterThan(0)
		expect(host.querySelectorAll('mask path[fill="#000"]').length).toBeGreaterThan(0)
		expect(host.querySelectorAll("pattern path").length).toBeGreaterThan(0)
		expect(painted).toHaveLength(2)
		expect(fill).toEqual([painted[0]])
		expect(stroke).toEqual([painted[1]])
	})
})

describe("clicks on a layer's paint in the show", () => {
	it("goes through every kind of paint to the targets under it", () => {
		const through = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)]
			.filter(([, , body]) => body?.includes("pointer-events: none"))
			.flatMap(([, selector]) => selector?.replaceAll(/\/\*.*?\*\//gsu, "").split(",") ?? [])
			.map(selector => selector.trim())

		// docx.css gives text and all in it the pointer.
		expect(through).toEqual(
			expect.arrayContaining([
				".fo-show-bitmap",
				".fo-show-tint",
				".fo-show-dom",
				".fo-show-dom .fo-docx-text",
				".fo-show-dom .fo-docx-text *"
			])
		)
	})
})
