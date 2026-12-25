// @vitest-environment happy-dom
import { act, useState } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeRef, TextBody } from "../core/presentation/model"
import type { SlideRender, TextSeed } from "../core/presentation/output"
import type { CommandResult, PresentationSessionApi } from "../dom/presentation/protocol"
import { PresentationTextEditor } from "../react/presentation/edit/text/TextEditor"
import { createTextEditing, NEXT_BODY_MS } from "../react/presentation/edit/text/editing"
import type { TextNavigation } from "../react/presentation/edit/text/navigate"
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

// A table of `rows` rows and two columns (id 3) on the slide.
const tableOf = (rows: number): SlideRender =>
	({
		ref: SHAPE.slide,
		index: 0,
		revision: 1,
		hidden: false,
		layers: [
			{
				shape: SHAPE,
				role: "table",
				matrix: [1, 0, 0, 1, 0, 0],
				box: { id: SHAPE.id, body: "table" },
				table: {
					columnEdges: [0, 50, 100],
					rowEdges: Array.from({ length: rows + 1 }, (_, row) => row * 20),
					areas: Int32Array.from(Array.from({ length: rows }, (_, row) => [row, 0, 1, 1, row, 1, 1, 1]).flat())
				}
			}
		],
		notesText: "",
		animated: false
	}) as unknown as SlideRender

const cell = (row: number, col: number): ShapeRef => ({ ...SHAPE, cell: { row, col } })

function textOf(body: TextBody | undefined): string[] {
	return (body?.paragraphs ?? []).map(paragraph => paragraph.runs.map(run => (run.kind === "r" ? run.text : "")).join(""))
}

// The table's cells edited as the app hosts them: an editor per cell, a row added through the session's command. Each
// seed, and the row, is answered when the test says so; the slide keeps showing two rows until show().
async function mountTable(start: ShapeRef, options: { readonly readOnly?: boolean } = {}) {
	const host = frame()
	const canvas = document.createElement("div")
	const layer = document.createElement("div")
	const editing = createTextEditing()
	const measurer = new FakeMeasurer()
	const navigated: TextNavigation[] = []
	const sent = new Map<string, string[]>()
	const seeds: (() => void)[] = []
	const rows: ((result: CommandResult) => void)[] = []
	let show: (rows: number) => void = () => undefined
	const name = (shape: ShapeRef): string => `${String(shape.cell?.row)}:${String(shape.cell?.col)}`
	const session = {
		textSeed: (shape: ShapeRef) =>
			new Promise<TextSeed>(resolve => {
				seeds.push(() => {
					resolve(seedOf(name(shape), { shape }))
				})
			}),
		layoutText: (_shape: ShapeRef, body: TextBody) => Promise.resolve({ ...laid(body), revision: 2 }),
		command: (op: DeckOp) => {
			if (op.family === "table") return new Promise<CommandResult>(resolve => rows.push(resolve))
			if (op.family === "text" && op.kind === "setText") sent.set(name(op.target), textOf(op.body))

			return Promise.resolve({ ok: true, revision: 2, dirty: true })
		}
	} as unknown as PresentationSessionApi

	function Host() {
		const [shape, setShape] = useState<ShapeRef | undefined>(start)
		const [render, setRender] = useState(() => tableOf(2))

		show = rows => {
			setRender(tableOf(rows))
		}

		return shape === undefined ? null : (
			<PresentationTextEditor
				key={name(shape)}
				session={session}
				shape={shape}
				scale={1}
				editing={editing}
				labels={{ editor: "Slide text" }}
				render={render}
				apple={false}
				readOnly={options.readOnly === true}
				measurer={measurer}
				onExit={() => {
					setShape(undefined)
				}}
				onNavigate={to => {
					navigated.push(to)

					if (to.kind === "open") {
						setShape(to.shape)

						return
					}

					setShape(undefined)

					if (to.kind === "addRow")
						void editing
							.command({ family: "table", kind: "insertRows", target: to.table, at: to.at, count: 1 }, session)
							.then(result => {
								if (result.ok) setShape(to.shape)
							})
				}}
				onRefused={() => undefined}
			/>
		)
	}

	const root = createRoot(layer)

	// The slide's shapes, which take focus back from a body.
	canvas.tabIndex = 0
	canvas.setAttribute("data-fo-shape-edit", "")
	host.append(canvas, layer)
	host.focus()
	await act(async () => {
		root.render(<Host />)
	})

	return {
		host,
		canvas,
		editing,
		navigated,
		show: (rows: number) => {
			act(() => {
				show(rows)
			})
		},
		sent,
		// The opening cell's seed answered, and all that follows from it.
		ready: async () => {
			await act(async () => {
				seeds.splice(0).forEach(answer => {
					answer()
				})
				await new Promise(resolve => setTimeout(resolve, 0))
			})
			await settle()
		},
		row: async (result: CommandResult) => {
			await act(async () => {
				rows.shift()?.(result)
				await new Promise(resolve => setTimeout(resolve, 0))
			})
		},
		open: () => {
			const at = editing.active?.shape

			return at === undefined ? undefined : name(at)
		},
		focused: () => host.querySelector("[data-fo-text-editor]")?.contains(document.activeElement) === true,
		unmount: () => {
			act(() => {
				root.unmount()
			})
		}
	}
}

describe("Tab pressed while a body opens", () => {
	afterEach(() => {
		vi.useRealTimers()
		document.body.replaceChildren()
	})

	it("goes on to the next cell, what was typed around it in the cell it was typed for", async () => {
		const table = await mountTable(cell(0, 0))

		await table.ready()
		press("Tab")
		await settle()

		// Cell 0:1 is opening.
		const tab = new KeyboardEvent("keydown", { key: "Tab", code: "Tab", bubbles: true, cancelable: true })

		typed("a")
		;(document.activeElement ?? document.body).dispatchEvent(tab)
		expect(tab.defaultPrevented).toBe(true)
		typed("bX")
		press("Backspace")
		press("Enter")
		typed("c")
		press("Tab", { shiftKey: true })
		typed("d")

		await table.ready()
		// Typed while the next cell opens in turn.
		expect(table.navigated).toHaveLength(2)
		expect(table.open()).toBeUndefined()
		press("e")
		await table.ready()
		await table.ready()

		expect(table.navigated).toEqual([
			{ kind: "open", shape: cell(0, 1) },
			{ kind: "open", shape: cell(1, 0) },
			{ kind: "open", shape: cell(0, 1) }
		])
		expect(table.sent.get("0:1")).toEqual(["0:1a"])
		expect(table.sent.get("1:0")).toEqual(["1:0b", "c"])
		expect(table.open()).toBe("0:1")
		expect(textOf(table.editing.active?.body)).toEqual(["0:1de"])
		expect(table.focused()).toBe(true)

		table.unmount()
	})

	it("keeps what is typed before the cell it leaves has closed for the next one", async () => {
		const table = await mountTable(cell(0, 0))

		await table.ready()
		typed("ignored")
		press("Tab")
		typed("x")
		press("Tab")
		typed("y")
		await settle()
		await table.ready()
		await table.ready()

		expect(table.navigated).toHaveLength(2)
		expect(table.sent.get("0:1")).toEqual(["0:1x"])
		expect(textOf(table.editing.active?.body)).toEqual(["1:0y"])

		table.unmount()
	})

	it("in the last cell adds one row, and keeps what is typed until that row's cell opens", async () => {
		const table = await mountTable(cell(1, 1))

		await table.ready()
		press("Tab")
		await settle()
		expect(document.activeElement).toBe(document.body)
		typed("new")
		await table.row({ ok: true, revision: 3, dirty: true })
		typed(" row")
		await table.ready()

		expect(table.navigated).toHaveLength(1)
		expect(table.open()).toBe("2:0")
		expect(textOf(table.editing.active?.body)).toEqual(["2:0new row"])
		expect(table.focused()).toBe(true)

		table.unmount()
	})

	it("drops what was typed for a row that was refused", async () => {
		const table = await mountTable(cell(1, 1))

		await table.ready()
		press("Tab")
		await settle()
		typed("gone")
		await table.row({ ok: false, refusal: "locked" })

		const letter = new KeyboardEvent("keydown", { key: "x", bubbles: true, cancelable: true })

		document.body.dispatchEvent(letter)
		expect(letter.defaultPrevented).toBe(false)
		expect([...table.editing.take()]).toEqual([])

		table.unmount()
	})

	it("drops what was typed when no body opens in time", async () => {
		const table = await mountTable(cell(1, 1))

		await table.ready()
		vi.useFakeTimers()
		press("Tab")
		typed("gone")
		await act(async () => {
			await vi.advanceTimersByTimeAsync(NEXT_BODY_MS)
		})

		const letter = new KeyboardEvent("keydown", { key: "x", bubbles: true, cancelable: true })

		document.body.dispatchEvent(letter)
		expect(letter.defaultPrevented).toBe(false)

		table.unmount()
	})

	it("leaves the keys of a control focused while the row is added to that control", async () => {
		const table = await mountTable(cell(1, 1))
		const button = document.createElement("button")

		document.body.append(button)
		await table.ready()
		press("Tab")
		await settle()
		typed("gone")
		button.focus()

		const space = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true })

		button.dispatchEvent(space)
		expect(space.defaultPrevented).toBe(false)
		await table.row({ ok: true, revision: 3, dirty: true })
		await table.ready()

		expect(textOf(table.editing.active?.body)).toEqual(["2:0"])

		table.unmount()
	})

	it("Escape before the next cell is ready ends the editing", async () => {
		const table = await mountTable(cell(0, 0))

		await table.ready()
		press("Tab")
		typed("x")
		press("Escape")
		await settle()
		await table.ready()

		expect(table.host.querySelector("[data-fo-text-editor]")).toBeNull()

		table.unmount()
	})

	it("Escape while the row is added leaves focus on the slide, and the row's cell closed", async () => {
		const table = await mountTable(cell(1, 1))

		await table.ready()
		press("Tab")
		await settle()
		typed("gone")
		press("Escape")
		expect(document.activeElement).toBe(table.canvas)
		await table.row({ ok: true, revision: 3, dirty: true })
		await table.ready()

		expect(table.navigated).toHaveLength(1)
		expect(table.host.querySelector("[data-fo-text-editor]")).toBeNull()
		expect(document.activeElement).toBe(table.canvas)

		table.unmount()
	})

	it("Escape gives up only the body that was coming, once", () => {
		const editing = createTextEditing()
		const given: string[] = []
		const open = (shape: ShapeRef): void => {
			editing.expect({
				shape,
				onCancel: () => {
					given.push(name(shape))
				}
			})
			editing.drop()
		}
		const name = (shape: ShapeRef): string => `${String(shape.cell?.row)}:${String(shape.cell?.col)}`

		vi.useFakeTimers()
		editing.giveUp(shape => shape.cell?.row === 2)
		editing.expect({ shape: cell(0, 0), onCancel: () => given.push("0:0") })
		editing.take()
		open(cell(2, 0))
		open(cell(2, 0))
		expect(given).toEqual(["2:0"])

		// Nothing came of the command in time.
		editing.giveUp(() => true)
		vi.advanceTimersByTime(NEXT_BODY_MS)
		open(cell(2, 1))
		expect(given).toEqual(["2:0"])
	})

	it("waits in an added row's cell until the slide shows the row", async () => {
		const table = await mountTable(cell(1, 1))

		await table.ready()
		press("Tab")
		await settle()
		typed("a")
		press("Tab")
		typed("b")
		await table.row({ ok: true, revision: 3, dirty: true })
		await table.ready()

		// The slide still shows two rows: the cell is open, and the keys wait.
		expect(table.open()).toBe("2:0")
		expect(table.navigated).toHaveLength(1)
		typed("c")
		expect(textOf(table.editing.active?.body)).toEqual(["2:0a"])

		table.show(3)
		await settle()
		await table.ready()

		expect(table.navigated).toHaveLength(2)
		expect(table.sent.get("2:0")).toEqual(["2:0a"])
		expect(table.open()).toBe("2:1")
		expect(textOf(table.editing.active?.body)).toEqual(["2:1bc"])
		expect(table.focused()).toBe(true)

		table.unmount()
	})

	it("Tab pressed in an added row's ready cell waits for the slide too, and Escape ends it", async () => {
		const table = await mountTable(cell(2, 0))
		const held = new KeyboardEvent("keydown", { key: "x", bubbles: true, cancelable: true })

		await table.ready()
		press("Tab")
		;(document.activeElement ?? document.body).dispatchEvent(held)
		expect(held.defaultPrevented).toBe(true)
		press("Escape")
		await settle()

		expect(table.navigated).toEqual([])
		expect(table.host.querySelector("[data-fo-text-editor]")).toBeNull()
		expect(document.activeElement).toBe(table.canvas)

		const letter = new KeyboardEvent("keydown", { key: "y", bubbles: true, cancelable: true })

		table.canvas.dispatchEvent(letter)
		expect(letter.defaultPrevented).toBe(false)

		table.unmount()
	})

	it("a Tab kept down goes on as fast as cells open, one cell at most after it is let go", async () => {
		const table = await mountTable(cell(0, 0))
		const repeat = (): void => {
			for (let n = 0; n < 10; n++) press("Tab", { repeat: true })
		}

		await table.ready()
		press("Tab")
		repeat()
		await settle()
		repeat()
		await table.ready()
		expect(table.navigated).toHaveLength(2)

		// Let go while cell 1:0 opens.
		await table.ready()
		await table.ready()
		expect(table.navigated).toHaveLength(2)
		expect(table.open()).toBe("1:0")

		table.unmount()
	})

	it("holds one of the repeats of a key that leaves the body, and every press of its own", () => {
		const host = frame()
		const editing = createTextEditing()

		host.focus()
		editing.expect({ keys: { apple: false } })
		press("Tab")
		press("Tab")
		press("Tab", { repeat: true })
		typed("a")
		press("Enter", { code: "Enter", ctrlKey: true })
		press("Enter", { code: "Enter", ctrlKey: true, repeat: true })
		press("Backspace")
		press("Backspace", { repeat: true })

		expect([...editing.take()]).toEqual([
			{ kind: "tab", back: false },
			{ kind: "tab", back: false },
			{ kind: "text", text: "a" },
			{ kind: "command", command: "nextPlaceholder" },
			{ kind: "backspace" },
			{ kind: "backspace" }
		])
	})

	it.each(["is closed", "sees its row come"])("leaves the keys held for another body when the one whose Tab waited %s", async then => {
		const table = await mountTable(cell(2, 0))
		const notes = document.createElement("div")

		notes.tabIndex = 0
		document.body.append(notes)
		await table.ready()
		press("Tab")
		typed("gone")
		// The notes asked for: focus there ends the wait, and what is typed is theirs.
		notes.focus()
		table.editing.expect({ anchor: notes })
		typed("notes")

		if (then === "is closed") table.unmount()
		else {
			table.show(3)
			await settle()
			expect(table.navigated).toEqual([])
			expect(textOf(table.editing.active?.body)).toEqual(["2:0"])
		}

		expect([...table.editing.take()]).toEqual([{ kind: "text", text: "notes" }])

		if (then !== "is closed") table.unmount()
	})

	it("moves through the cells of a view-only deck", async () => {
		const table = await mountTable(cell(0, 0), { readOnly: true })

		table.editing.expect()
		typed("x")
		press("Tab")
		await table.ready()
		await table.ready()

		expect(table.navigated).toEqual([{ kind: "open", shape: cell(0, 1) }])
		expect(textOf(table.editing.active?.body)).toEqual(["0:1"])

		table.unmount()
	})

	it("changes the level outside a table, and leaves Ctrl+Tab and Alt+Tab alone", async () => {
		const host = frame()
		const editing = createTextEditing()
		const { session, answer } = slowSession("")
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
					onExit={() => undefined}
					onRefused={() => undefined}
				/>
			)
		})

		for (const init of [{ ctrlKey: true }, { altKey: true }]) {
			const event = new KeyboardEvent("keydown", { key: "Tab", code: "Tab", bubbles: true, cancelable: true, ...init })

			host.dispatchEvent(event)
			expect(event.defaultPrevented).toBe(false)
		}

		press("Tab")
		press("Tab")
		press("Tab", { shiftKey: true })
		typed("hi")
		await act(async () => {
			answer()
			await Promise.resolve()
		})
		await settle()

		expect(textOf(editing.active?.body)).toEqual(["hi"])
		expect(editing.active?.body.paragraphs[0]?.pPr.lvl).toBe(1)

		act(() => {
			root.unmount()
		})
	})
})
