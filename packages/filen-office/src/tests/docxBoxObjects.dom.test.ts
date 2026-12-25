// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import { Layer } from "../core/docx/layout/output"
import type { DocxPageData } from "../dom/docx/protocol"
import { paintPage, patchPage, type PaintedPage } from "../react/docx/paint/page"
import { FIXTURE_TABLES, fixturePage, objectFragment, paragraph, text } from "./docxPageFixture"

// Inline objects in a text box in front of the text stack with the box, over its fill; a box among them under its own
// text; the next front box over all of it.

const context = { document, tables: FIXTURE_TABLES }

interface Inline {
	readonly id: number
	// The source whose line it stands on.
	readonly source: number
}

// Sources: 0 the body, 1 in box 10, 2 in object 20, 3 in object 21, 4 in box 11. Boxes 10 and 11 are on `layer`.
function page(inline: readonly Inline[], layer: number, sources = 5): DocxPageData {
	const box = { x: 96, y: 96, width: 200, height: 100 }
	const data = fixturePage({
		sources: ["body", "outer", "inner", "third", "next"].slice(0, sources),
		lines: Array.from({ length: sources }, (_, source) => paragraph(100 + 20 * source, source, 5, [text(0, 4), objectFragment(4, 0)])),
		objects: [
			{ ...box, id: 10, layer },
			{ ...box, id: 11, layer },
			...inline.map(object => ({ ...box, id: object.id, layer: Layer.TEXT }))
		]
	})

	return {
		...data,
		objectInts: Int32Array.from([10, layer, 0, 11, layer, 0, ...inline.flatMap(object => [object.id, Layer.TEXT, object.source])]),
		sourceOwners: Int32Array.from([-1, 10, 20, 21, 11].slice(0, sources))
	}
}

// What paints over what, lowest first: the page's boxes, objects and lines by z-index, then document order.
function painted(result: PaintedPage): string[] {
	const names = new Map<Element, string>()

	for (const object of result.objects) names.set(object.element, `object ${String(object.id)}`)

	result.lines.forEach((line, index) => names.set(line.text, `line ${String(index)}`))

	const found = [...result.root.querySelectorAll<HTMLElement>("*")].filter(element => names.has(element))

	return found
		.map((element, at) => ({ name: names.get(element) ?? "", z: Number(element.style.zIndex || 0), at }))
		.sort((a, b) => a.z - b.z || a.at - b.at)
		.map(entry => entry.name)
}

describe("inline objects of text boxes on the page", () => {
	const nested: readonly Inline[] = [
		{ id: 30, source: 0 },
		{ id: 20, source: 1 },
		{ id: 21, source: 2 },
		{ id: 31, source: 3 }
	]
	const stacked = [
		"line 0",
		"object 30",
		"object 10",
		"line 1",
		"object 20",
		"line 2",
		"object 21",
		"line 3",
		"object 31",
		"object 11",
		"line 4"
	]

	it("paints them over a box in front of the text and under the next one, at any depth", () => {
		expect(painted(paintPage(page(nested, Layer.FRONT), context))).toEqual(stacked)
	})

	it("stacks them the same when the page is patched", () => {
		const before = paintPage(
			page(
				[
					{ id: 30, source: 0 },
					{ id: 20, source: 0 }
				],
				Layer.BEHIND
			),
			context
		)

		expect(painted(patchPage(before, page(nested, Layer.FRONT), context).painted)).toEqual(stacked)
	})

	it("leaves the objects of the body, of inline boxes and of boxes behind the text in document order", () => {
		const result = paintPage(page(nested, Layer.BEHIND), context)

		expect(result.objects.filter(object => object.id >= 20).map(object => object.element.style.zIndex)).toEqual(["", "", "", ""])
	})
})
