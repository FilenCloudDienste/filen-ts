// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { guardStrayDrops } from "@/lib/dropGuard"

let release: () => void = () => undefined

beforeEach(() => {
	release = guardStrayDrops()
	document.body.innerHTML = `
		<div id="plain"></div>
		<input id="text" />
		<input id="file" type="file" />
		<textarea id="area"></textarea>
		<div id="rich" contenteditable="true"><p id="paragraph"></p></div>
		<div class="cm-editor">
			<div id="gutter"></div>
			<div contenteditable="true"><div id="code"></div></div>
			<input id="panel" />
		</div>
		<div class="cm-editor"><div contenteditable="false"><div id="viewed"></div></div></div>
	`
})

afterEach(() => {
	release()
	document.body.innerHTML = ""
})

// jsdom has no DragEvent: a plain event carrying what the guard reads.
function drag(id: string, type: "dragover" | "drop", types: string[]): { prevented: boolean; dropEffect: string } {
	const event = new Event(type, { bubbles: true, cancelable: true })
	const dataTransfer = { types, dropEffect: "copy" }

	Object.defineProperty(event, "dataTransfer", { value: dataTransfer })
	document.getElementById(id)?.dispatchEvent(event)

	return { prevented: event.defaultPrevented, dropEffect: dataTransfer.dropEffect }
}

const FILES = ["Files"]
const TEXT = ["text/plain"]
const LINK = ["text/uri-list", "text/plain"]

describe("guardStrayDrops", () => {
	it("cancels files and links dropped where nothing takes them", () => {
		for (const types of [FILES, LINK]) {
			expect(drag("plain", "dragover", types)).toEqual({ prevented: true, dropEffect: "none" })
			expect(drag("plain", "drop", types).prevented).toBe(true)
		}
	})

	it.each(["text", "area", "panel"])("cancels files over a text field, which takes none (%s)", id => {
		expect(drag(id, "dragover", FILES)).toEqual({ prevented: true, dropEffect: "none" })
		expect(drag(id, "drop", FILES).prevented).toBe(true)
	})

	// A dragover left alone over a part that is not editable makes the browser open what is dropped, with no drop to cancel.
	it.each(["gutter", "viewed"])("cancels files and links over a code editor's line numbers and a read-only one (%s)", id => {
		for (const types of [FILES, LINK]) {
			expect(drag(id, "dragover", types)).toEqual({ prevented: true, dropEffect: "none" })
			expect(drag(id, "drop", types).prevented).toBe(true)
		}
	})

	it.each(["text", "area", "panel", "paragraph", "code"])("leaves text and links over a field or editor to the browser (%s)", id => {
		for (const types of [TEXT, LINK]) {
			expect(drag(id, "dragover", types)).toEqual({ prevented: false, dropEffect: "copy" })
			expect(drag(id, "drop", types).prevented).toBe(false)
		}
	})

	it("leaves files over a file input to the browser", () => {
		expect(drag("file", "dragover", FILES)).toEqual({ prevented: false, dropEffect: "copy" })
		expect(drag("file", "drop", FILES).prevented).toBe(false)
	})

	it.each(["paragraph", "code"])("lets files reach an editor, and cancels the drop it did not take (%s)", id => {
		expect(drag(id, "dragover", FILES)).toEqual({ prevented: false, dropEffect: "copy" })
		expect(drag(id, "drop", FILES).prevented).toBe(true)
	})

	it("leaves a drag another handler took alone", () => {
		document.getElementById("area")?.addEventListener("dragover", event => {
			event.preventDefault()
		})

		expect(drag("area", "dragover", FILES)).toEqual({ prevented: true, dropEffect: "copy" })
	})
})
