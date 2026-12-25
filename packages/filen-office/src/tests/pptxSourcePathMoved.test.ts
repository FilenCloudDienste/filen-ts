import { describe, expect, it } from "vitest"
import { resolvePath, structuralPath } from "../core/pptx/sourcePath"
import { parseXml, type XmlDocument } from "../core/xml/index"
import { NS, tree } from "./pptxFixtures"

// A shape moved into or out of a group between a document and the one written from it is found again by its cNvPr
// id, the rest of the path taken from it; an id two elements share finds nothing, but in the branches of one
// mc:AlternateContent.

const encoder = new TextEncoder()

const slide = (shapes: string): XmlDocument => parseXml(encoder.encode(`<p:sld ${NS}>${tree(shapes)}</p:sld>`))

const shape = (id: number, name = "sp"): string =>
	`<p:${name}><p:nv${name === "sp" ? "Sp" : "CxnSp"}Pr><p:cNvPr id="${String(id)}" name="S${String(id)}"/><p:cNv${name === "sp" ? "Sp" : "CxnSp"}Pr/><p:nvPr/></p:nv${name === "sp" ? "Sp" : "CxnSp"}Pr><p:spPr><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:${name}>`

const group = (id: number, inner: string): string =>
	`<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${String(id)}" name="G${String(id)}"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${inner}</p:grpSp>`

const alternate = (inner: string): string =>
	`<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:Choice Requires="p14">${inner}</mc:Choice><mc:Fallback>${inner}</mc:Fallback></mc:AlternateContent>`

// The node of the element named `name` holding (or being) the p:cNvPr with this id; the `nth` such one.
function find(document: XmlDocument, name: string, id: number, nth = 0): number {
	let seen = 0

	for (let node = 0; node < document.count; node++) {
		if (document.localName(node) !== "cNvPr" || document.attribute(node, "id") !== String(id)) continue

		const owner = document.parent(document.parent(node))

		if (document.localName(owner) === name && seen++ === nth) return owner
	}

	return -1
}

function child(document: XmlDocument, node: number, name: string): number {
	for (let at = document.firstChildElement(node); at >= 0; at = document.nextSiblingElement(at))
		if (document.localName(at) === name) return at

	return -1
}

describe("finding a shape again after it moved out of or into a group", () => {
	it("finds an ungrouped shape, and an element inside it, by its cNvPr id", () => {
		const before = slide(group(10, shape(12) + shape(13)))
		const after = slide(shape(12) + shape(13))
		const moved = find(before, "sp", 13)

		expect(resolvePath(after, structuralPath(before, moved))).toBe(find(after, "sp", 13))
		expect(resolvePath(after, structuralPath(before, child(before, moved, "spPr")))).toBe(child(after, find(after, "sp", 13), "spPr"))
	})

	it("finds a grouped shape by its cNvPr id", () => {
		const before = slide(shape(12) + shape(13))
		const after = slide(group(20, shape(12) + shape(13)))

		expect(resolvePath(after, structuralPath(before, find(before, "sp", 12)))).toBe(find(after, "sp", 12))
	})

	it("keeps the element name in the match: another kind of shape with the id is not it", () => {
		const before = slide(group(10, shape(12)))
		const after = slide(shape(12, "cxnSp"))

		expect(resolvePath(after, structuralPath(before, find(before, "sp", 12)))).toBeUndefined()
	})

	it("finds nothing where two elements share the id (an mc:AlternateContent's branches)", () => {
		const before = slide(group(10, shape(12)))
		const after = slide(alternate(shape(12)))

		expect(find(after, "sp", 12, 1)).toBeGreaterThan(0)
		expect(resolvePath(after, structuralPath(before, find(before, "sp", 12)))).toBeUndefined()
	})

	it("finds a branch's shape in the same branch", () => {
		const before = slide(alternate(shape(12)))
		const after = slide(group(10, alternate(shape(12))))
		const path = structuralPath(before, find(before, "sp", 12, 1))

		expect(resolvePath(after, path)).toBe(find(after, "sp", 12, 1))
	})

	it("finds a shape of an mc:AlternateContent in the branch it was in", () => {
		const before = slide(shape(11) + alternate(shape(12)))
		const after = slide(group(20, shape(11) + alternate(shape(12))) + alternate(shape(13)))

		for (const branch of [0, 1])
			expect(resolvePath(after, structuralPath(before, find(before, "sp", 12, branch)))).toBe(find(after, "sp", 12, branch))

		// Not where another shape repeats the id.
		const repeated = slide(group(20, alternate(shape(12))) + shape(12))

		expect(resolvePath(repeated, structuralPath(before, find(before, "sp", 12)))).toBeUndefined()
	})

	it("finds nothing for a shape no longer written", () => {
		const before = slide(group(10, shape(12) + shape(13)))
		const after = slide(shape(12))

		expect(resolvePath(after, structuralPath(before, find(before, "sp", 13)))).toBeUndefined()
	})

	it("finds a shape inside an mc:AlternateContent, each branch's, where the wrapper was grouped, reordered or a sibling is gone", () => {
		const before = slide(shape(11) + alternate(shape(12)) + alternate(shape(13)))

		for (const after of [
			slide(shape(11) + group(20, alternate(shape(12)) + alternate(shape(13)))),
			slide(group(20, shape(11) + alternate(shape(13))) + alternate(shape(12))),
			slide(alternate(shape(13)) + shape(11) + alternate(shape(12))),
			slide(alternate(shape(13)))
		])
			for (const nth of [0, 1]) {
				const from = find(before, "sp", 13, nth)
				const to = find(after, "sp", 13, nth)

				expect(to).toBeGreaterThan(0)
				expect(resolvePath(after, structuralPath(before, from))).toBe(to)
				expect(resolvePath(after, structuralPath(before, child(before, from, "spPr")))).toBe(child(after, to, "spPr"))
			}

		expect(resolvePath(slide(shape(11) + alternate(shape(12))), structuralPath(before, find(before, "sp", 13)))).toBeUndefined()
	})

	it("keeps an mc:AlternateContent around time nodes at its position", () => {
		const timed = (id: number): XmlDocument =>
			parseXml(
				encoder.encode(
					`<p:sld ${NS}>${tree(shape(12))}${alternate(`<p:timing><p:tnLst><p:par><p:cTn id="${String(id)}"/></p:par></p:tnLst></p:timing>`)}</p:sld>`
				)
			)
		const wrapper = (document: XmlDocument): number => child(document, document.documentElement(), "AlternateContent")
		const before = timed(1)
		const after = timed(2)

		expect(resolvePath(after, structuralPath(before, wrapper(before)))).toBe(wrapper(after))
	})
})
