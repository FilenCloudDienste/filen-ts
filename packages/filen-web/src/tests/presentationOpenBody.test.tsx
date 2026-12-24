// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { createElement, createRef } from "react"
import { createTestQueryClient, queryClientWrapper } from "@/tests/testQueryClient"
import type { DeckOp, ShapeRef, TextBody } from "@filen/office/core/presentation"
import { FIND_IN_TABLE, type OpenInfo, type PresentationSessionApi, type SlideRender } from "@filen/office/dom/presentation"
import type { PresentationConnection, PresentationTextEditorProps, ShapeSelection, TextEditing } from "@filen/office/react/presentation"
import { FakeMeasurer, laid, seedOf } from "@filen/office/testing/presentationText"
import "@/lib/i18n"
import { assistant } from "@/locales/en/assistant"
import { useAssistantStore } from "@/features/assistant/store/useAssistantStore"
import { registerAllActions } from "@/lib/keymap/actions"
import { ownedFileItem } from "@/tests/fixtures/sdk"

// The body open on the slide, with the real selection layer and text editor: another object or another slide ends it,
// and what opens one (a click, a table's cells, the placeholder key, Find) keeps the one it opened.

const EMU = 9525

const engine = vi.hoisted(() => ({
	listener: null as ((event: unknown) => void) | null,
	commands: [] as unknown[],
	// Slides whose render is held back until their entry runs.
	held: new Map<number, () => void>(),
	onCommand: undefined as ((op: { family: string; kind: string }) => void) | undefined,
	find: (): Promise<Int32Array> => Promise.resolve(new Int32Array(0)),
	review: (_slide: number): Promise<unknown> => new Promise(() => undefined),
	retracted: [] as number[],
	// Their text as the notes draft reads it: a layer without it has none.
	slideText: false,
	selection: null as unknown,
	text: null as unknown
}))

vi.mock("comlink", () => ({ transfer: (value: unknown) => value }))
vi.mock("sonner", () => ({ toast: { error: vi.fn(), warning: vi.fn(), info: vi.fn(), success: vi.fn() } }))
vi.mock("@/lib/useElementSize", () => ({ useElementSize: () => ({ width: 4000, height: 40 }) }))
vi.mock("@/features/office/lib/officeSettings", () => ({
	loadOfficeSettings: () => Promise.resolve(),
	useOfficeSettings: () => ({ loaded: true, autosave: true, authorName: null }),
	saveOfficeAutosave: () => Promise.resolve()
}))
vi.mock("@/lib/sdk/client", () => ({ sdkApi: { cancelPreviewDownload: () => Promise.resolve(), openRangePort: () => Promise.resolve() } }))
vi.mock("@filen/office/react/presentation", async importOriginal => {
	const actual = await importOriginal<typeof import("@filen/office/react/presentation")>()
	const measurer = new FakeMeasurer()
	const painter = (_render: unknown, context: { document: Document }) => ({
		root: context.document.createElement("div"),
		release: () => undefined
	})

	return {
		...actual,
		createShapeSelection: () => (engine.selection = actual.createShapeSelection()),
		createTextEditing: () => (engine.text = actual.createTextEditing()),
		// No canvas measures text here.
		PresentationTextEditor: (props: PresentationTextEditorProps) =>
			createElement(actual.PresentationTextEditor, { ...props, measurer, apple: false }),
		paintSlide: painter,
		paintEditorSlide: painter
	}
})
vi.mock("@/features/presentation/lib/presentationEngine", () => ({
	presentationPool: {},
	connectPresentation: (_pool: unknown, _source: unknown, listener: (event: unknown) => void): PresentationConnection => {
		engine.listener = listener

		const session = {
			render: (refs: number[]) => {
				const held = refs.find(ref => engine.held.has(ref))

				if (held === undefined) return Promise.resolve(refs.map(slideRender))

				return new Promise(resolve => {
					engine.held.set(held, () => {
						resolve(refs.map(slideRender))
					})
				})
			},
			thumbnails: () => new Promise(() => undefined),
			image: () => Promise.resolve(null),
			review: (slide: number) => engine.review(slide),
			retract: (revision: number) => {
				engine.retracted.push(revision)

				return Promise.resolve({ ok: true })
			},
			text: () => new Promise(() => undefined),
			textSeed: (shape: ShapeRef) => Promise.resolve(seedOf("Hello", { shape })),
			layoutText: (_shape: ShapeRef, body: TextBody) => Promise.resolve({ ...laid(body), revision: 2 }),
			find: () => engine.find(),
			command: (op: DeckOp) => {
				engine.commands.push(op)
				engine.onCommand?.(op)

				return Promise.resolve({ ok: true, revision: 1, dirty: true })
			},
			close: () => undefined
		} as unknown as PresentationSessionApi

		return { session, unlock: () => undefined, dispose: () => undefined }
	}
}))

const { PresentationViewer } = await import("@/features/presentation/components/presentationViewer")

registerAllActions()

function layer(slide: number, id: number, body: string, x: number, y: number, more: object = {}) {
	return {
		shape: { slide, id },
		role: body === "table" ? "table" : body === "placeholder" ? "placeholder" : "shape",
		drawing: { width: 300, height: 100 },
		matrix: [1, 0, 0, 1, x, y],
		box: {
			id,
			body,
			xfrm: { x: x * EMU, y: y * EMU, cx: 300 * EMU, cy: 100 * EMU, rot: 0, flipH: false, flipV: false }
		},
		...more
	}
}

const TABLE = {
	columnEdges: [0, 150, 300],
	rowEdges: [0, 100],
	areas: Int32Array.from([0, 0, 1, 1, 0, 1, 1, 1]),
	textBoxes: new Float64Array(8),
	margins: new Float64Array(8),
	cellText: new Uint8Array(2),
	flags: {}
}

// Each slide: a title placeholder (4), a rectangle (5) and a body placeholder (6); slide 1 a table (8) of two cells too.
function slideRender(ref: number): SlideRender {
	return {
		ref,
		index: ref - 1,
		revision: 0,
		hidden: false,
		layout: 900,
		background: { width: 960, height: 540, itemCount: 0 },
		layers: [
			layer(ref, 4, "placeholder", 40, 50, engine.slideText ? { text: {} } : {}),
			layer(ref, 5, "shape", 500, 50),
			layer(ref, 6, "placeholder", 40, 250),
			...(ref === 1 ? [layer(ref, 8, "table", 500, 250, { table: TABLE })] : [])
		],
		notesText: "",
		animated: false
	} as unknown as SlideRender
}

const INFO = {
	format: "pptx",
	variant: "pptx",
	slides: [1, 2, 3].map(ref => ({ ref, hidden: false })),
	layouts: [{ ref: 900, master: 800, type: "title", name: "Title Slide" }],
	size: { cx: 1280 * EMU, cy: 720 * EMU },
	notesSize: { cx: 6_858_000, cy: 9_144_000 },
	sections: [],
	customShows: [],
	protection: { writeProtected: false, encrypted: false },
	gate: [],
	editable: true,
	locks: 0,
	packageBytes: 5000,
	source: "range"
} as unknown as OpenInfo

// A slide with notes, their body 77.
function notesReview(slide: number): Promise<unknown> {
	return Promise.resolve({
		slide,
		notes: { slide, id: 77 },
		notesBox: { x: 0, y: 0, width: 600, height: 200 },
		notesText: "Hello",
		threads: [],
		comments: []
	})
}

async function settle(ms = 20): Promise<void> {
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, ms))
	})
}

async function openEditor(): Promise<void> {
	render(
		<PresentationViewer
			item={ownedFileItem("deck.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation", {
				uuid: "aaaaaaaa-0000-0000-0000-000000000079",
				size: 5000n
			})}
			alt="deck.pptx"
			variant="drive"
			editing={{
				writable: true,
				renamed: false,
				onDirtyChange: vi.fn(),
				saveRef: createRef(),
				onSave: () => true,
				requestSave: () => Promise.resolve(true),
				onAutosave: () => true
			}}
		/>,
		{ wrapper: queryClientWrapper(createTestQueryClient()) }
	)
	await waitFor(() => {
		expect(engine.listener).not.toBeNull()
	})
	await act(async () => {
		engine.listener?.({ type: "opened", info: INFO })
		await new Promise(resolve => setTimeout(resolve, 0))
		// The open window's renders, as the worker streams them.
		engine.listener?.({ type: "slides", renders: [1, 2, 3].map(slideRender), final: true })
	})
	await settle()
}

function canvas(): HTMLElement {
	const element = document.querySelector<HTMLElement>("[data-fo-shape-edit]")

	if (element === null) throw new Error("no selection layer")

	return element
}

// A press and release at a slide point (the slide is shown at 100 %, the layer reaching past it by its margin).
async function press(x: number, y: number, init: PointerEventInit = {}): Promise<void> {
	const element = canvas()
	const margin = Number.parseFloat(element.querySelector("svg")?.style.left ?? "")
	const at = { button: 0, pointerId: 1, pointerType: "mouse", isPrimary: true, clientX: x + margin, clientY: y + margin, ...init }

	element.setPointerCapture = () => undefined
	element.hasPointerCapture = () => false
	fireEvent.pointerDown(element, at)
	fireEvent.pointerUp(element, at)
	await settle()
}

const TITLE = [100, 80] as const
const RECTANGLE = [600, 80] as const
const BODY = [100, 280] as const
const CELL = [550, 280] as const
const NOWHERE = [1100, 650] as const

function openBody(): ShapeRef | undefined {
	return (engine.text as TextEditing).active?.shape
}

function editors(): number {
	return document.querySelectorAll("[data-fo-text-editor]").length
}

function rail(): HTMLElement {
	return screen.getByRole("listbox", { name: "Slides" })
}

function key(name: string, init: KeyboardEventInit = {}): void {
	fireEvent.keyDown(document.activeElement ?? document.body, { key: name, code: name, ...init })
}

beforeEach(() => {
	for (const [name, size] of [
		["clientWidth", 1280],
		["clientHeight", 720]
	] as const)
		vi.spyOn(HTMLElement.prototype, name, "get").mockImplementation(function (this: HTMLElement) {
			return this.hasAttribute("data-fo-slide-view") ? size : 0
		})
})

afterEach(() => {
	cleanup()
	vi.restoreAllMocks()
	engine.listener = null
	engine.commands = []
	engine.held = new Map()
	engine.onCommand = undefined
	engine.find = () => Promise.resolve(new Int32Array(0))
	engine.review = () => new Promise(() => undefined)
	engine.retracted = []
	engine.slideText = false
})

describe("the open body and the selection", () => {
	it("ends when another object is selected, so the ribbon formats that one, and leaves focus on the slide", async () => {
		await openEditor()
		await press(...TITLE)
		expect(openBody()).toMatchObject({ slide: 1, id: 4 })

		await press(...RECTANGLE)
		expect(editors()).toBe(0)
		expect(openBody()).toBeUndefined()
		expect(document.activeElement).toBe(canvas())

		fireEvent.click(within(screen.getByRole("toolbar", { name: "Commands" })).getAllByRole("button", { name: /^Bold/u })[0] ?? rail())
		await waitFor(() => {
			expect(engine.commands).toHaveLength(1)
		})
		expect(engine.commands[0]).toMatchObject({ kind: "setText", target: { slide: 1, id: 5 } })
	})

	it("ends on a press on the empty slide, and when a second shape joins its own in the selection", async () => {
		await openEditor()
		await press(...TITLE)
		await press(...NOWHERE)
		expect(editors()).toBe(0)

		await press(...TITLE)
		expect(openBody()?.id).toBe(4)
		await press(...RECTANGLE, { shiftKey: true })
		expect((engine.selection as ShapeSelection).getSnapshot().ids).toEqual([4, 5])
		expect(editors()).toBe(0)
	})

	it("keeps its typed text when it ends", async () => {
		await openEditor()
		await press(...TITLE)
		act(() => {
			const active = (engine.text as TextEditing).active

			active?.dispatch(active.state.tr.insertText("!"), true)
		})
		await press(...RECTANGLE)
		expect(engine.commands).toHaveLength(1)
		expect(JSON.stringify(engine.commands[0])).toContain("Hello!")
	})

	it("stays ended when its slide comes back into view, the slide list keeping focus", async () => {
		await openEditor()
		await press(...TITLE)
		act(() => {
			rail().focus()
		})
		fireEvent.click(screen.getByRole("option", { name: "Slide 2 of 3" }))
		await settle()
		expect(editors()).toBe(0)

		act(() => {
			rail().focus()
		})
		key("ArrowUp")
		await settle()
		expect(screen.getByRole("option", { name: "Slide 1 of 3" }).getAttribute("aria-current")).toBe("true")
		expect(editors()).toBe(0)
		expect(document.activeElement).toBe(rail())
	})

	it("gives the slide's shapes focus when a command selects what it added while the body had it", async () => {
		await openEditor()
		await press(...TITLE)
		expect(document.activeElement?.closest("[data-fo-text-editor]")).not.toBeNull()

		act(() => {
			;(engine.selection as ShapeSelection).set([5])
		})
		await settle()
		expect(editors()).toBe(0)
		expect(document.activeElement).toBe(canvas())
	})
})

describe("the open body and what opens the next one", () => {
	it("moves between a table's cells and on to a placeholder", async () => {
		await openEditor()
		await press(...CELL)
		expect(openBody()).toMatchObject({ id: 8, cell: { row: 0, col: 0 } })

		key("Tab")
		await settle()
		expect(openBody()).toMatchObject({ id: 8, cell: { row: 0, col: 1 } })

		await press(...TITLE)
		key("Enter", { ctrlKey: true })
		await settle()
		expect(openBody()).toMatchObject({ slide: 1, id: 6 })
		expect((engine.selection as ShapeSelection).getSnapshot()).toMatchObject({ slide: 1, ids: [6] })
	})

	it("reopens the first cell of a row Tab added", async () => {
		await openEditor()
		await press(700, 280)
		expect(openBody()).toMatchObject({ id: 8, cell: { row: 0, col: 1 } })

		key("Tab")
		await settle()
		expect(engine.commands).toContainEqual(expect.objectContaining({ family: "table", kind: "insertRows" }))
		expect(openBody()).toMatchObject({ id: 8, cell: { row: 1, col: 0 } })
	})

	it("opens the first placeholder of a slide the placeholder key added, and selects it", async () => {
		await openEditor()
		await press(...BODY)
		engine.held.set(4, () => undefined)
		engine.onCommand = op => {
			if (op.family !== "slide" || op.kind !== "add") return

			engine.listener?.({
				type: "changed",
				revision: 2,
				dirty: true,
				canUndo: true,
				canRedo: false,
				slides: [4],
				info: { slides: [1, 4, 2, 3].map(ref => ({ ref, hidden: false })) }
			})
		}

		key("Enter", { ctrlKey: true })
		await settle()
		act(() => {
			engine.held.get(4)?.()
		})
		await settle()
		expect(openBody()).toMatchObject({ slide: 4, id: 4 })
		expect((engine.selection as ShapeSelection).getSnapshot()).toMatchObject({ slide: 4, ids: [4] })
	})
})

describe("the open body and the speaker notes", () => {
	const notesView = (): HTMLElement => {
		const view = document.querySelector<HTMLElement>("[data-fo-notes-view]")

		if (view === null) throw new Error("no notes view")

		return view
	}

	it("ends the notes' editor for good: they stay closed, without focus, once the body ends", async () => {
		engine.review = notesReview
		await openEditor()

		for (const [x, y] of [RECTANGLE, NOWHERE]) {
			fireEvent.click(notesView())
			await settle()
			expect(openBody()).toMatchObject({ slide: 1, id: 77 })

			await press(...TITLE)
			expect(openBody()).toMatchObject({ slide: 1, id: 4 })
			expect(document.activeElement?.closest("[data-fo-text-editor]")).not.toBeNull()

			await press(x, y)
			expect(openBody()).toBeUndefined()
			expect(document.activeElement).toBe(canvas())
		}
	})

	it("takes back notes started and left for a body on the slide before they opened", async () => {
		await openEditor()
		fireEvent.click(notesView())
		await settle()
		expect(engine.commands).toMatchObject([{ family: "notes", kind: "setNotes" }])

		await press(...TITLE)
		expect(openBody()).toMatchObject({ slide: 1, id: 4 })
		expect(engine.retracted).toEqual([1])
	})

	it("offers no draft in the slide's menu while one is shown", async () => {
		engine.slideText = true
		useAssistantStore.setState({ modelState: { kind: "ready", model: { id: "m", name: "Model", sizeBytes: 1 } } })
		await openEditor()

		const menu = async (): Promise<HTMLElement | null> => {
			fireEvent.contextMenu(canvas(), { clientX: 1100, clientY: 650, button: 2 })
			fireEvent.click(await screen.findByRole("menuitem", { name: assistant.assistantMenuAssistant }))
			await settle(100)

			return screen.queryByRole("menuitem", { name: assistant.assistantMenuDraftNotes })
		}
		const draft = await menu()

		if (draft === null) throw new Error("no draft offered")

		fireEvent.click(draft)
		await screen.findByRole("group", { name: assistant.assistantNotesDraftLabel })
		await waitFor(() => {
			expect(screen.queryByRole("menu")).toBeNull()
		})
		expect(await menu()).toBeNull()
	})
})

describe("the open body and Find", () => {
	// "Hello" in the title of slide 2 and the body of slide 3.
	const MATCHES = Int32Array.from([1, 4, 0, 0, 5, 0, 2, 6, 0, 0, 5, 0])

	async function search(matches = MATCHES): Promise<HTMLElement> {
		engine.find = () => Promise.resolve(matches)
		act(() => {
			canvas().focus()
		})
		key("f", { code: "KeyF", ctrlKey: true, metaKey: true })

		const field = await screen.findByRole("searchbox", { name: "Find" })

		fireEvent.change(field, { target: { value: "Hello" } })
		await settle(250)

		return field
	}

	it("shows the first match of a new search and keeps focus in the field, whatever was selected or open", async () => {
		await openEditor()
		await press(...RECTANGLE)

		const field = await search()

		expect(openBody()).toMatchObject({ slide: 2, id: 4 })
		expect((engine.text as TextEditing).active?.state.selection).toMatchObject({ from: 1, to: 6 })
		expect(document.activeElement).toBe(field)
	})

	it("steps from the bar's Next button without taking its focus or its keys", async () => {
		await openEditor()
		await search()

		const next = screen.getByRole("button", { name: /^Next match/u })

		act(() => {
			next.focus()
		})
		fireEvent.click(next)
		await settle()
		expect(openBody()).toMatchObject({ slide: 3, id: 6 })
		expect(document.activeElement).toBe(next)
		expect(engine.commands).toEqual([])

		// Opened by hand after Find showed it: the body takes focus as ever.
		await press(...RECTANGLE)
		await press(...BODY)
		expect(openBody()).toMatchObject({ slide: 3, id: 6 })
		expect(document.activeElement?.closest("[data-fo-text-editor]")).not.toBeNull()
	})

	it("keeps the bar's focus and the notes closed when it steps on to a table's match", async () => {
		engine.review = notesReview
		await openEditor()
		fireEvent.click(document.querySelector("[data-fo-notes-view]") ?? document.body)
		await settle()
		expect(openBody()?.id).toBe(77)

		// The title's match, then the table's.
		await search(Int32Array.from([0, 4, 0, 0, 5, 0, 0, 8, 0, 0, 5, FIND_IN_TABLE]))
		expect(openBody()).toMatchObject({ slide: 1, id: 4 })

		const next = screen.getByRole("button", { name: /^Next match/u })

		act(() => {
			next.focus()
		})
		fireEvent.click(next)
		await settle()
		expect(openBody()).toBeUndefined()
		expect(document.activeElement).toBe(next)
	})

	it("leaves the Slide Master view to show a match, the slide's shapes selectable again", async () => {
		await openEditor()
		fireEvent.click(screen.getByRole("tab", { name: "View" }))
		fireEvent.click(await screen.findByRole("button", { name: "Slide Master" }))
		act(() => {
			engine.listener?.({ type: "slides", renders: [slideRender(900)], final: true })
		})
		await settle()
		expect(screen.queryByRole("listbox", { name: "Slides" })).toBeNull()
		await press(...RECTANGLE)
		expect((engine.selection as ShapeSelection).getSnapshot()).toMatchObject({ slide: 900, ids: [5] })

		const field = await search()

		expect(screen.getByRole("option", { name: "Slide 2 of 3" }).getAttribute("aria-current")).toBe("true")
		expect(openBody()).toMatchObject({ slide: 2, id: 4 })
		expect(document.activeElement).toBe(field)

		await press(...RECTANGLE)
		expect((engine.selection as ShapeSelection).getSnapshot()).toMatchObject({ slide: 2, ids: [5] })
	})
})
