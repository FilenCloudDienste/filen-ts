// @vitest-environment happy-dom

// A real Quill built with the options the editor component passes. DOMPurify strips nothing under
// happy-dom, so the assertions look at the live document instead of its sanitized form.

import { describe, it, expect, beforeAll, afterEach } from "vitest"
import Quill from "quill"
import { quillV2ToLegacyV1 } from "@filen/shared/dom"
import { getQuillOptions } from "@/components/textEditor/richText/quillOptions"

const PNG = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "shot.png", { type: "image/png" })

function createEditor(seed: string): Quill {
	const container = document.createElement("div")

	document.body.appendChild(container)

	const quill = new Quill(container, getQuillOptions({}))

	quill.clipboard.dangerouslyPasteHTML(seed, "silent")

	return quill
}

function paste(quill: Quill, { html = "", files = [] }: { html?: string; files?: File[] }): void {
	const event = new Event("paste", { bubbles: true, cancelable: true })

	Object.defineProperty(event, "clipboardData", {
		value: { getData: (type: string) => (type === "text/html" ? html : ""), files }
	})

	quill.root.dispatchEvent(event)
}

// The uploader reads the file with a FileReader before inserting, so give it time to land.
async function settle(): Promise<void> {
	await new Promise(resolve => setTimeout(resolve, 50))
}

function hasEmbed(quill: Quill): boolean {
	return quill.getContents().ops.some(op => typeof op.insert === "object")
}

describe("getQuillOptions", () => {
	// No layout here: Quill measures the selection when a paste focuses the editor.
	beforeAll(() => {
		Range.prototype.getBoundingClientRect = () => new DOMRect()
	})

	afterEach(() => {
		document.body.replaceChildren()
	})

	it("passes the placeholder and read-only state through", () => {
		expect(getQuillOptions({ placeholder: "Write", readOnly: true })).toMatchObject({ placeholder: "Write", readOnly: true })
		expect(getQuillOptions({})).toMatchObject({ readOnly: false, theme: "snow", modules: { toolbar: false } })
	})

	it("inserts nothing for a pasted image file", async () => {
		const quill = createEditor("<p>hello</p>")

		quill.setSelection(5, 0, "silent")
		paste(quill, { files: [PNG] })
		await settle()

		expect(hasEmbed(quill)).toBe(false)
		expect(quill.root.querySelector("img")).toBeNull()
		expect(quill.getText()).toBe("hello\n")
	})

	it("inserts nothing for a dropped image file", async () => {
		const quill = createEditor("<p>hello</p>")
		const text = quill.root.querySelector("p")?.firstChild

		if (!text) {
			throw new Error("seed did not render")
		}

		Object.defineProperty(document, "caretRangeFromPoint", {
			configurable: true,
			value: () => {
				const range = document.createRange()

				range.setStart(text, 2)
				range.setEnd(text, 2)

				return range
			}
		})

		try {
			const drop = new Event("drop", { bubbles: true, cancelable: true })

			Object.defineProperty(drop, "dataTransfer", { value: { files: [PNG] } })
			quill.root.dispatchEvent(drop)
			await settle()
		} finally {
			Reflect.deleteProperty(document, "caretRangeFromPoint")
		}

		expect(hasEmbed(quill)).toBe(false)
		expect(quill.root.querySelector("img")).toBeNull()
	})

	it("keeps only the text of pasted strike, subscript, superscript and image markup", () => {
		const quill = createEditor("")

		quill.setSelection(0, 0, "silent")
		paste(quill, {
			html: '<p><s>struck</s> <sub>low</sub> <sup>high</sup> <strong>bold</strong><img src="data:image/png;base64,iVBORw0KGgo="></p>'
		})

		expect(quill.root.querySelector("img, s, sub, sup")).toBeNull()
		expect(hasEmbed(quill)).toBe(false)
		expect(quillV2ToLegacyV1(quill.root.innerHTML)).toContain("struck low high <strong>bold</strong>")
	})

	it("keeps every supported format of a stored note", () => {
		const quill = createEditor(
			[
				"<h2>Title</h2>",
				'<p><strong>bold</strong> <em>it</em> <u>under</u> <a href="https://filen.io" rel="noopener noreferrer" target="_blank">link</a> <span style="color: rgb(230, 0, 0);">red</span></p>',
				'<p class="ql-align-center">centered</p>',
				"<ol><li>one</li></ol>",
				"<ul><li>bullet</li></ul>",
				'<ul data-checked="true"><li>done</li></ul>',
				'<ul data-checked="false"><li>todo</li></ul>',
				"<blockquote>quote</blockquote>",
				'<pre class="ql-syntax" spellcheck="false">a &lt; b\n</pre>'
			].join("")
		)
		const saved = quillV2ToLegacyV1(quill.root.innerHTML)

		for (const fragment of [
			"<h2>Title</h2>",
			"<strong>bold</strong>",
			"<em>it</em>",
			"<u>under</u>",
			'href="https://filen.io"',
			'<span style="color:',
			'class="ql-align-center"',
			"<ol><li>one</li></ol>",
			"<ul><li>bullet</li></ul>",
			'<ul data-checked="true"><li>done</li></ul>',
			'<ul data-checked="false"><li>todo</li></ul>',
			"<blockquote>quote</blockquote>",
			'<pre class="ql-syntax" spellcheck="false">a &lt; b\n</pre>'
		]) {
			expect(saved).toContain(fragment)
		}
	})
})
