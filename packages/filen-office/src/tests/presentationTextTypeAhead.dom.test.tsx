// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, describe, expect, it } from "vitest"
import type { ShapeRef, TextBody } from "../core/presentation/model"
import type { TextSeed } from "../core/presentation/output"
import type { PresentationSessionApi } from "../dom/presentation/protocol"
import { PresentationTextEditor } from "../react/presentation/edit/text/TextEditor"
import { createTextEditing } from "../react/presentation/edit/text/editing"
import { laid, seedOf, SHAPE } from "./presentationTextEditorFixtures.dom"
import { FakeMeasurer } from "./textFixtures"

// Keys typed from the moment a body is asked for until its editor is ready (its seed still on the way) are held and
// then typed into it, in order: none is dropped, whether the body is a slide's text box or notes still being made.

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function frame(): HTMLElement {
	const element = document.createElement("div")

	element.className = "fo-slide-frame"
	element.tabIndex = 0
	document.body.append(element)

	return element
}

function press(key: string, init: KeyboardEventInit = {}): void {
	;(document.activeElement ?? document.body).dispatchEvent(
		new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })
	)
}

function typed(text: string): void {
	for (const char of text) press(char)
}

// A seed answered when `answer` is called: the editor is not ready until then.
function slowSession(text: string): { session: PresentationSessionApi; answer: () => void } {
	let answer: () => void = () => undefined
	const session = {
		textSeed: () =>
			new Promise<TextSeed>(resolve => {
				answer = () => {
					resolve(seedOf(text))
				}
			}),
		layoutText: (_shape: ShapeRef, body: TextBody) => Promise.resolve({ ...laid(body), revision: 2 }),
		command: () => Promise.resolve({ ok: true, revision: 2, dirty: true })
	} as unknown as PresentationSessionApi

	return { session, answer: () => answer() }
}

async function settle(): Promise<void> {
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, 0))
	})
}

describe("keys typed while a body opens", () => {
	afterEach(() => {
		document.body.replaceChildren()
	})

	it("a slide's text box: what is typed before its editor is ready lands in order, Backspace and Enter included", async () => {
		const host = frame()
		const editing = createTextEditing()
		const { session, answer } = slowSession("Hi")
		const root = createRoot(host)

		host.focus()
		await act(async () => {
			root.render(
				<PresentationTextEditor
					session={session}
					shape={SHAPE}
					scale={1}
					editing={editing}
					labels={{ editor: "Slide text" }}
					apple={false}
					measurer={new FakeMeasurer()}
					onExit={() => undefined}
					onRefused={() => undefined}
				/>
			)
		})

		// Typed fast, before the seed comes: the end of the text, a typo taken back, a new paragraph.
		typed(" thereX")
		press("Backspace")
		press("Enter")
		typed("next")

		await act(async () => {
			answer()
			await Promise.resolve()
		})
		await settle()

		const body = editing.active?.body

		expect(body?.paragraphs.map(paragraph => paragraph.runs.map(run => (run.kind === "r" ? run.text : "")).join(""))).toEqual([
			"Hi there",
			"next"
		])

		act(() => {
			root.unmount()
		})
	})

	it("notes still being made: keys typed from the moment they are asked for land in the body once it opens", async () => {
		const host = frame()
		const editing = createTextEditing()
		const { session, answer } = slowSession("")

		host.focus()
		// The notes pane asks for the body (notes.setNotes in flight): the editor is not mounted yet.
		editing.expect()
		typed("Speak slowly")

		const root = createRoot(host)

		await act(async () => {
			root.render(
				<PresentationTextEditor
					session={session}
					shape={SHAPE}
					scale={1}
					editing={editing}
					labels={{ editor: "Speaker notes" }}
					apple={false}
					measurer={new FakeMeasurer()}
					onExit={() => undefined}
					onRefused={() => undefined}
				/>
			)
		})
		typed(" now")
		await act(async () => {
			answer()
			await Promise.resolve()
		})
		await settle()

		const body = editing.active?.body

		expect(body?.paragraphs.map(paragraph => paragraph.runs.map(run => (run.kind === "r" ? run.text : "")).join(""))).toEqual([
			"Speak slowly now"
		])

		act(() => {
			root.unmount()
		})
	})

	it("keys are held only while a body is asked for: once taken back, typing goes where it would", () => {
		const editing = createTextEditing()
		const host = frame()
		const seen: string[] = []

		host.addEventListener("keydown", event => {
			seen.push(event.key)
		})
		host.focus()
		editing.expect()
		typed("ab")
		editing.drop()
		typed("cd")

		expect(seen).toEqual(["c", "d"])
	})
	it("focus moved elsewhere while the body opens (a ribbon tab): its keys stay its own, and the editor leaves focus there", async () => {
		const host = frame()
		const tab = document.createElement("button")
		const seen: string[] = []

		tab.addEventListener("keydown", event => {
			seen.push(event.key)
		})
		document.body.append(tab)

		const editing = createTextEditing()
		const { session, answer } = slowSession("Hi")
		const root = createRoot(host)

		host.focus()
		await act(async () => {
			root.render(
				<PresentationTextEditor
					session={session}
					shape={SHAPE}
					scale={1}
					editing={editing}
					labels={{ editor: "Slide text" }}
					apple={false}
					measurer={new FakeMeasurer()}
					onExit={() => undefined}
					onRefused={() => undefined}
				/>
			)
		})
		typed("a")
		tab.focus()
		press(" ")
		press("Enter")

		await act(async () => {
			answer()
			await Promise.resolve()
		})
		await settle()

		expect(seen).toEqual([" ", "Enter"])
		expect(document.activeElement).toBe(tab)
		expect(
			editing.active?.body.paragraphs.map(paragraph => paragraph.runs.map(run => (run.kind === "r" ? run.text : "")).join(""))
		).toEqual(["Hi"])

		act(() => {
			root.unmount()
		})
	})

	it("Escape while a slide's text box opens gives the open up: nothing typed after it is held for the body", async () => {
		const host = frame()
		const editing = createTextEditing()
		const { session } = slowSession("Hi")
		const root = createRoot(host)
		const seen: string[] = []
		let exits = 0

		host.addEventListener("keydown", event => {
			seen.push(event.key)
		})
		host.focus()
		await act(async () => {
			root.render(
				<PresentationTextEditor
					session={session}
					shape={SHAPE}
					scale={1}
					editing={editing}
					labels={{ editor: "Slide text" }}
					apple={false}
					measurer={new FakeMeasurer()}
					onExit={() => {
						exits++
					}}
					onRefused={() => undefined}
				/>
			)
		})
		press("Escape")
		typed("xyz")

		expect(exits).toBe(1)
		expect(seen).toEqual(["x", "y", "z"])

		act(() => {
			root.unmount()
		})
	})
	it("an open asked with focus on the page (a mouse click that focuses no button): keys are held there, and a move to the find field drops them", () => {
		const overlay = frame()
		const opener = document.createElement("div")
		const find = document.createElement("input")
		const seen: string[] = []

		opener.tabIndex = 0
		overlay.append(opener, find)
		find.addEventListener("keydown", event => {
			seen.push(event.key)
		})

		const editing = createTextEditing()

		// The click left focus on the overlay, not on the notes area it asked from.
		overlay.focus()
		editing.expect({ anchor: opener })
		typed("ab")
		// Mod+F: the find field takes focus, and what follows is its own.
		find.focus()
		typed("qz")

		const held = editing.take()

		expect([...held]).toEqual([])
		expect(held.focusMoved).toBe(true)
		expect(seen).toEqual(["q", "z"])
	})

	it("an open asked with focus on the page holds what is typed while focus stays there", () => {
		const overlay = frame()
		const opener = document.createElement("div")

		overlay.append(opener)

		const editing = createTextEditing()

		overlay.focus()
		editing.expect({ anchor: opener })
		typed("ab")

		const held = editing.take()

		expect([...held]).toEqual([{ kind: "text", text: "ab" }])
		expect(held.focusMoved).toBe(false)
	})
	it("a body gone before its editor is ready (an undo took the notes away) closes the editor with nothing refused", async () => {
		const host = frame()
		const editing = createTextEditing()
		const refused: string[] = []
		let exits = 0
		const session = {
			// As the worker's answer reaches the page: an error carrying the refusal's reason.
			textSeed: () => Promise.reject(Object.assign(new Error("No node 9"), { reason: "notFound" }))
		} as unknown as PresentationSessionApi
		const root = createRoot(host)

		host.focus()
		await act(async () => {
			root.render(
				<PresentationTextEditor
					session={session}
					shape={SHAPE}
					scale={1}
					editing={editing}
					labels={{ editor: "Speaker notes" }}
					apple={false}
					measurer={new FakeMeasurer()}
					onExit={() => {
						exits++
					}}
					onRefused={reason => {
						refused.push(reason)
					}}
				/>
			)
		})
		await settle()

		expect(refused).toEqual([])
		expect(exits).toBe(1)

		act(() => {
			root.unmount()
		})
	})
	it("a shortcut pressed while the body opens (Mod+S, Mod+Z) goes to the page, and what is typed after it is still held for the body", () => {
		const overlay = frame()
		const opener = document.createElement("div")
		const seen: string[] = []

		overlay.append(opener)
		overlay.addEventListener("keydown", event => {
			seen.push(event.key)
		})

		const editing = createTextEditing()

		overlay.focus()
		editing.expect({ anchor: opener })
		typed("a")
		press("s", { ctrlKey: true })
		typed("q")
		press("z", { ctrlKey: true })
		typed("z")

		const held = editing.take()

		expect([...held]).toEqual([{ kind: "text", text: "aqz" }])
		// Focus is still where the open was asked: the editor takes it.
		expect(held.focusMoved).toBe(false)
		expect(seen).toEqual(["s", "z"])
	})

	it("a shortcut that opens another control (Mod+F, the find field) leaves focus there", () => {
		const overlay = frame()
		const opener = document.createElement("div")
		const find = document.createElement("input")

		overlay.append(opener)
		overlay.addEventListener("keydown", event => {
			if (event.key === "f" && event.ctrlKey) find.focus()
		})
		document.body.append(find)

		const editing = createTextEditing()

		overlay.focus()
		editing.expect({ anchor: opener })
		typed("a")
		press("f", { ctrlKey: true })
		typed("qz")

		const held = editing.take()

		expect([...held]).toEqual([])
		expect(held.focusMoved).toBe(true)
		expect(document.activeElement).toBe(find)
	})

	it("a formatting key pressed while notes open (Mod+B) applies to what is typed in them, and the editor keeps focus", async () => {
		const host = frame()
		const editing = createTextEditing()
		const { session, answer } = slowSession("")
		const seen: string[] = []

		host.addEventListener("keydown", event => {
			seen.push(event.key)
		})
		host.focus()
		editing.expect({ anchor: host, keys: { apple: false } })
		press("b", { code: "KeyB", ctrlKey: true })
		typed("hi")

		const root = createRoot(host)

		await act(async () => {
			root.render(
				<PresentationTextEditor
					session={session}
					shape={SHAPE}
					scale={1}
					editing={editing}
					labels={{ editor: "Speaker notes" }}
					apple={false}
					measurer={new FakeMeasurer()}
					onExit={() => undefined}
					onRefused={() => undefined}
				/>
			)
		})
		await act(async () => {
			answer()
			await Promise.resolve()
		})
		await settle()

		const runs = editing.active?.body.paragraphs.flatMap(paragraph => paragraph.runs) ?? []

		expect(runs.map(run => (run.kind === "r" ? run.text : "")).join("")).toBe("hi")
		expect(runs.every(run => run.kind === "r" && run.rPr.b === true)).toBe(true)
		// The key was the body's, not the page's.
		expect(seen).toEqual([])
		expect(host.querySelector("[data-fo-text-editor]")?.contains(document.activeElement)).toBe(true)

		act(() => {
			root.unmount()
		})
	})

	it("a body opened from a field (find showing a match) leaves focus and keys in the field", async () => {
		const host = frame()
		const find = document.createElement("input")

		document.body.append(find)

		const editing = createTextEditing()
		const { session, answer } = slowSession("Hi")
		const root = createRoot(host)

		find.focus()
		await act(async () => {
			root.render(
				<PresentationTextEditor
					session={session}
					shape={SHAPE}
					scale={1}
					editing={editing}
					labels={{ editor: "Slide text" }}
					apple={false}
					measurer={new FakeMeasurer()}
					onExit={() => undefined}
					onRefused={() => undefined}
				/>
			)
		})

		// Enter in the field while the body opens: the field's own (find next), never held for the body.
		const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })

		find.dispatchEvent(enter)
		expect(enter.defaultPrevented).toBe(false)

		await act(async () => {
			answer()
			await Promise.resolve()
		})
		await settle()

		expect(document.activeElement).toBe(find)
		expect(editing.active?.body.paragraphs).toHaveLength(1)

		act(() => {
			root.unmount()
		})
	})

	// Find's Next button, and the page around the slide where a click focuses no button (Safari's).
	it.each(["button", "page"] as const)(
		"a body opened to show a match leaves focus and keys where they are (focus on the %s)",
		async from => {
			const host = frame()
			const next = document.createElement("button")

			document.body.append(next)

			const editing = createTextEditing()
			const { session, answer } = slowSession("Hi")
			const root = createRoot(host)

			if (from === "button") next.focus()

			const focused = document.activeElement

			await act(async () => {
				root.render(
					<PresentationTextEditor
						session={session}
						shape={SHAPE}
						scale={1}
						editing={editing}
						labels={{ editor: "Slide text" }}
						apple={false}
						measurer={new FakeMeasurer()}
						leaveFocus
						onExit={() => undefined}
						onRefused={() => undefined}
					/>
				)
			})

			const enter = (): KeyboardEvent => {
				const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })

				focused?.dispatchEvent(event)

				return event
			}

			expect(enter().defaultPrevented).toBe(false)

			await act(async () => {
				answer()
				await Promise.resolve()
			})
			await settle()

			expect(document.activeElement).toBe(focused)
			expect(enter().defaultPrevented).toBe(false)
			expect(editing.active?.body.paragraphs).toHaveLength(1)

			act(() => {
				root.unmount()
			})
		}
	)

	it("drops what an earlier open held when a body is opened to show a match", () => {
		const host = frame()
		const editing = createTextEditing()

		host.focus()
		editing.expect({ typed: "a" })
		editing.expect({ leaveFocus: true })
		typed("b")

		const held = editing.take()

		expect([...held]).toEqual([])
		expect(held.focusMoved).toBe(true)
	})

	it("a character typed with AltGr (Ctrl+Alt) is text, held like any other", () => {
		const host = frame()
		const editing = createTextEditing()

		host.focus()
		editing.expect()
		press("@", { ctrlKey: true, altKey: true })

		expect([...editing.take()]).toEqual([{ kind: "text", text: "@" }])
	})
})
