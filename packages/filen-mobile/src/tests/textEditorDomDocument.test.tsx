// @vitest-environment happy-dom

// The editor page with the real CodeMirror: what it holds after typing, undo and the markdown preview, what
// it reports to the native side, and what a save streams back.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { useLayoutEffect, useState } from "react"
import { act, cleanup, render, waitFor } from "@testing-library/react"

const h = vi.hoisted(() => ({
	posted: [] as { type: string; data?: unknown }[],
	send: null as ((message: unknown) => void) | null
}))

vi.mock("@uiw/react-md-editor/markdown-editor.css", () => ({}))

vi.mock("@uiw/react-markdown-preview/markdown.css", () => ({}))

vi.mock("expo/dom", () => ({
	useDOMImperativeHandle: (_ref: unknown, create: () => { postMessage: (message: unknown) => void }) => {
		h.send = create().postMessage
	}
}))

vi.mock("@uiw/react-md-editor", () => ({
	default: {
		Markdown: ({ source }: { source: string }) => (
			<article>
				<pre>{source}</pre>
				<a
					href="other.md"
					data-testid="relative"
				>
					relative
				</a>
				<a
					href="#heading"
					data-testid="fragment"
				>
					fragment
				</a>
				<a
					href="#"
					data-external-url="https://filen.io/"
					data-testid="external"
				>
					<svg data-testid="icon" />
				</a>
			</article>
		)
	}
}))

vi.mock("@/hooks/useDomEvents/useDomDomEvents", () => {
	const postMessage = (message: { type: string; data?: unknown }) => {
		h.posted.push(message)
	}

	return {
		default: (onMessage: (message: unknown, post: typeof postMessage) => void) => ({
			onNativeMessage: (message: unknown) => onMessage(message, postMessage),
			postMessage
		})
	}
})

vi.mock("@/hooks/useDomEvents/domConsoleProxy", () => ({
	installDomConsoleProxy: () => {}
}))

import { EditorView, ExternalChange } from "@uiw/react-codemirror"
import TextEditorDOM from "@/components/textEditor/dom"
import { encodeEditorInitialValue } from "@/components/textEditor/initialValueCodec"
import { base64ToBytes, bytesToBase64 } from "@/lib/rangeTransfer"
import { FLUSH_COMPOSITION_COMMIT_MS } from "@/components/textEditor/domTiming"

const base = { ref: null, darkMode: false, platform: "android" as const, type: "markdown" as const }

function editor(): EditorView {
	const content = document.querySelector<HTMLElement>(".cm-content")
	const view = content === null ? null : EditorView.findFromDOM(content)

	if (view === null) {
		throw new Error("no editor is mounted")
	}

	return view
}

function text(): string {
	return editor().state.doc.toString()
}

function type(inserted: string, view = editor()): void {
	view.dispatch({ changes: { from: view.state.doc.length, insert: inserted }, userEvent: "input.type" })
}

function undo(): void {
	editor().contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }))
}

async function wait(ms: number): Promise<void> {
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, ms))
	})
}

function postedTypes(): string[] {
	return h.posted.map(message => message.type)
}

function fileProps(bytes: Uint8Array) {
	const written: Uint8Array[] = []

	return {
		written: () => Uint8Array.from(written.flatMap(chunk => [...chunk])),
		props: {
			...base,
			fileSize: bytes.byteLength,
			readRange: async (offset: number, length: number) => bytesToBase64(bytes.subarray(offset, offset + length)),
			writeChunk: async (chunk: string) => {
				written.push(base64ToBytes(chunk))
			}
		}
	}
}

async function openFile(bytes: Uint8Array) {
	const file = fileProps(bytes)
	const { rerender } = render(<TextEditorDOM {...file.props} />)

	await waitFor(() => expect(postedTypes()).toContain("documentLoaded"))
	await wait(0)

	return {
		written: file.written,
		setPreview: (markdownPreviewActive: boolean) =>
			rerender(
				<TextEditorDOM
					{...file.props}
					markdownPreviewActive={markdownPreviewActive}
				/>
			)
	}
}

async function save(): Promise<void> {
	h.send?.({ type: "writeDocument", data: { requestId: "1" } })

	await waitFor(() => expect(postedTypes().some(posted => posted.startsWith("documentWrit"))).toBe(true))
}

function utf8(value: string): Uint8Array {
	return new TextEncoder().encode(value)
}

beforeEach(() => {
	h.posted = []
	h.send = null
})

afterEach(cleanup)

describe("typing", () => {
	it("keeps a keystroke that lands between a commit and its effects", async () => {
		let pending: string | null = null

		function Host() {
			const [, setChanges] = useState(0)

			// Runs in the same commit as the editor's own update, before any passive effect.
			useLayoutEffect(() => {
				if (pending !== null) {
					const inserted = pending

					pending = null
					type(inserted)
				}
			})

			return (
				<TextEditorDOM
					{...base}
					initialValue={encodeEditorInitialValue("saved")}
					onValueChange={() => setChanges(count => count + 1)}
				/>
			)
		}

		render(<Host />)

		act(() => {
			pending = "e"
			type(" her")
		})

		expect(text()).toBe("saved here")

		// Past the wrapper's typing pause, when it would write an older value back.
		await wait(600)

		expect(text()).toBe("saved here")
	})

	it("keeps edits across the rendered markdown preview", async () => {
		const file = await openFile(utf8("one"))

		act(() => type(" two"))
		file.setPreview(true)

		expect(document.querySelector("pre")?.textContent).toBe("one two")

		file.setPreview(false)

		expect(text()).toBe("one two")
	})
})

describe("undo", () => {
	it.each(["first\nsecond", "first\r\nsecond"])("stops at the loaded file: %j", async content => {
		await openFile(utf8(content))

		act(undo)

		expect(text()).toBe("first\nsecond")

		act(() => type("!"))
		act(undo)
		act(undo)

		expect(text()).toBe("first\nsecond")
	})

	it("opens an empty file in an editor", async () => {
		await openFile(new Uint8Array(0))

		expect(text()).toBe("")
	})
})

describe("flushing unreported content", () => {
	async function flush(): Promise<void> {
		h.send?.({ type: "flushContent", data: { commitComposition: false } })

		await wait(FLUSH_COMPOSITION_COMMIT_MS + 20)
	}

	it.each(["a\r\nb\r\n", "a\rb"])("reports nothing for an untouched file, whatever its line endings: %j", async content => {
		await openFile(utf8(content))
		await flush()

		expect(postedTypes()).not.toContain("contentEdited")
	})

	it("reports nothing for an untouched CRLF note", async () => {
		const onValueChange = vi.fn()

		render(
			<TextEditorDOM
				{...base}
				initialValue={encodeEditorInitialValue("a\r\nb")}
				onValueChange={onValueChange}
			/>
		)
		await flush()

		expect(onValueChange).not.toHaveBeenCalled()
	})

	it("still reports text no change event was fired for", async () => {
		const onValueChange = vi.fn()

		render(
			<TextEditorDOM
				{...base}
				initialValue={encodeEditorInitialValue("a\r\nb")}
				onValueChange={onValueChange}
			/>
		)
		// The wrapper reports no change it marked as its own.
		act(() => editor().dispatch({ changes: { from: 3, insert: "c" }, annotations: ExternalChange.of(true) }))
		expect(onValueChange).not.toHaveBeenCalled()

		await flush()

		expect(onValueChange).toHaveBeenCalledWith("a\nbc")
	})
})

describe("saving", () => {
	it("changes only the edited part of a CRLF file with a byte order mark", async () => {
		const file = await openFile(utf8("\ufeffone\r\ntwo\r\n"))

		act(() => type("three\n"))
		await save()

		expect(postedTypes()).toContain("documentWritten")
		expect(file.written()).toEqual(utf8("\ufeffone\r\ntwo\r\nthree\r\n"))
	})

	it("does so from the rendered markdown preview too", async () => {
		const file = await openFile(utf8("one\r\ntwo"))

		act(() => type("!"))
		file.setPreview(true)
		await save()

		expect(file.written()).toEqual(utf8("one\r\ntwo!"))
	})

	it("writes a legacy file in its own encoding", async () => {
		const bytes = Uint8Array.from("Gr\u00f6\u00dfe und Stra\u00dfe", char => char.charCodeAt(0))
		const file = await openFile(bytes)

		expect(h.posted).toContainEqual({ type: "documentLoaded", data: { editable: true } })

		act(() => type("n"))
		await save()

		expect(file.written()).toEqual(Uint8Array.of(...bytes, 0x6e))
	})

	it("refuses a character the file's encoding cannot hold, and keeps it in the editor", async () => {
		const file = await openFile(Uint8Array.from("Gr\u00f6\u00dfe", char => char.charCodeAt(0)))

		act(() => type(" \u4e2d"))
		await save()

		expect(h.posted).toContainEqual({
			type: "documentWriteFailed",
			data: { requestId: "1", unencodable: { line: 1, column: 7, char: "\u4e2d" } }
		})
		expect(file.written()).toHaveLength(0)
		expect(text()).toBe("Gr\u00f6\u00dfe \u4e2d")
	})
})

describe("a file that cannot be written back as it was", () => {
	it("is read-only from its first frame", async () => {
		await openFile(Uint8Array.of(...utf8("Gr\u00f6\u00dfe Stra\u00dfe f\u00fcr"), 0xff))

		expect(h.posted).toContainEqual({ type: "documentLoaded", data: { editable: false } })
		expect(editor().state.readOnly).toBe(true)
	})
})

describe("links in the rendered markdown preview", () => {
	function click(testId: string): boolean {
		const event = new MouseEvent("click", { bubbles: true, cancelable: true })

		document.querySelector(`[data-testid="${testId}"]`)?.dispatchEvent(event)

		return event.defaultPrevented
	}

	it("lets only a fragment through, and hands an external URL to the native side", async () => {
		const file = await openFile(utf8("# doc"))

		file.setPreview(true)

		expect(click("relative")).toBe(true)
		expect(click("fragment")).toBe(false)
		expect(postedTypes()).not.toContain("externalLinkClicked")

		expect(click("icon")).toBe(true)
		expect(h.posted).toContainEqual({ type: "externalLinkClicked", data: "https://filen.io/" })
	})
})
