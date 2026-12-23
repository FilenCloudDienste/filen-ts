// @vitest-environment happy-dom

// A real Quill built with the options the editor component passes, driven the way the native toolbar's
// link actions drive it.

import { describe, it, expect, afterEach } from "vitest"
import Quill from "quill"
import { formatQuillLink } from "@filen/shared/dom"
import { getQuillOptions } from "@/components/textEditor/richText/quillOptions"

const A = "https://a.com"
const B = "https://b.com"
const EDITED = "https://edited.com"

function createEditor(seed: string): { quill: Quill; userChanges: () => number } {
	const container = document.createElement("div")

	document.body.appendChild(container)

	const quill = new Quill(container, getQuillOptions({}))
	let userChanges = 0

	quill.clipboard.dangerouslyPasteHTML(seed, "silent")
	quill.on("text-change", (_delta, _oldDelta, source) => {
		if (source === "user") {
			userChanges++
		}
	})

	return { quill, userChanges: () => userChanges }
}

// [text, href] of every op that carries a link.
function links(quill: Quill): [unknown, unknown][] {
	return quill.getContents().ops.flatMap(op => (op.attributes?.["link"] ? [[op.insert, op.attributes["link"]] as [unknown, unknown]] : []))
}

describe("formatQuillLink", () => {
	afterEach(() => {
		document.body.replaceChildren()
	})

	// "see link x": the link covers 4..8.
	it.each([
		["in the middle of", 6],
		["at the end of", 8]
	])("removes and edits the whole link with the caret %s it", (_where, index) => {
		const removed = createEditor(`<p>see <a href="${A}">link</a> x</p>`)

		removed.quill.setSelection(index, 0, "silent")
		formatQuillLink(removed.quill, false)

		expect(links(removed.quill)).toEqual([])
		expect(removed.quill.getText()).toBe("see link x\n")
		expect(removed.quill.getSelection()).toMatchObject({ index, length: 0 })
		expect(removed.userChanges()).toBe(1)

		const edited = createEditor(`<p>see <a href="${A}">link</a> x</p>`)

		edited.quill.setSelection(index, 0, "silent")
		formatQuillLink(edited.quill, B)

		expect(links(edited.quill)).toEqual([["link", B]])
		expect(edited.userChanges()).toBe(1)
	})

	it("leaves the link alone with the caret at its start mid-line, where the toolbar offers none", () => {
		const { quill, userChanges } = createEditor(`<p>see <a href="${A}">link</a> x</p>`)

		quill.setSelection(4, 0, "silent")
		formatQuillLink(quill, B)

		expect(links(quill)).toEqual([["link", A]])
		expect(userChanges()).toBe(0)
	})

	// At the start of a line no text precedes the caret, so getFormat reports the link that follows it.
	it.each([
		["the first line", `<p><a href="${A}">link</a> x</p>`, 0],
		["a later line", `<p>y</p><p><a href="${A}">link</a></p>`, 2],
		["a list item", `<ul><li><a href="${A}">link</a></li></ul>`, 0],
		["a half-bold link's line", `<p><a href="${A}">li<strong>nk</strong></a></p>`, 0]
	])("removes and edits a link with the caret at the start of %s", (_where, seed, index) => {
		const { quill, userChanges } = createEditor(seed)
		const linkedTo = (href: string) =>
			links(quill)
				.filter(([, linkHref]) => linkHref === href)
				.map(([text]) => text)
				.join("")

		quill.setSelection(index, 0, "silent")

		expect(quill.getFormat(index, 0)["link"]).toBe(A)

		formatQuillLink(quill, EDITED)

		expect(linkedTo(A)).toBe("")
		expect(linkedTo(EDITED)).toBe("link")
		expect(userChanges()).toBe(1)

		formatQuillLink(quill, false)

		expect(linkedTo(EDITED)).toBe("")
		expect(userChanges()).toBe(2)
	})

	it.each([6, 7, 8])("covers every part of a half-bold link (caret %i)", index => {
		const { quill, userChanges } = createEditor(`<p>see <a href="${A}">li<strong>nk</strong></a> x</p>`)

		quill.setSelection(index, 0, "silent")
		formatQuillLink(quill, B)

		expect(links(quill)).toEqual([
			["li", B],
			["nk", B]
		])

		formatQuillLink(quill, false)

		expect(links(quill)).toEqual([])
		expect(userChanges()).toBe(2)
	})

	it("changes only the link the caret belongs to when two links touch", () => {
		const seed = `<p><a href="${A}">one</a><a href="${B}">two</a></p>`
		const boundary = createEditor(seed)

		boundary.quill.setSelection(3, 0, "silent")
		formatQuillLink(boundary.quill, false)

		expect(links(boundary.quill)).toEqual([["two", B]])

		const second = createEditor(seed)

		second.quill.setSelection(4, 0, "silent")
		formatQuillLink(second.quill, false)

		expect(links(second.quill)).toEqual([["one", A]])
	})

	it("stays on the caret's line when the next line links to the same address", () => {
		const { quill } = createEditor(`<p>x</p><p><a href="${A}">one</a></p><p><a href="${A}">two</a></p>`)

		quill.setSelection(5, 0, "silent")
		formatQuillLink(quill, false)

		expect(links(quill)).toEqual([["two", A]])

		const lineStart = createEditor(`<p><a href="${A}">one</a></p><p><a href="${A}">two</a></p>`)

		lineStart.quill.setSelection(4, 0, "silent")
		formatQuillLink(lineStart.quill, false)

		expect(links(lineStart.quill)).toEqual([["one", A]])
	})

	it("formats exactly the selection when there is one", () => {
		const { quill, userChanges } = createEditor(`<p>see <a href="${A}">link</a> x</p>`)

		quill.setSelection(4, 2, "silent")
		formatQuillLink(quill, false)

		expect(links(quill)).toEqual([["nk", A]])

		quill.setSelection(0, 3, "silent")
		formatQuillLink(quill, B)

		expect(links(quill)).toEqual([
			["see", B],
			["nk", A]
		])
		expect(userChanges()).toBe(2)
	})
})
