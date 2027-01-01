// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import type { ComponentProps, ReactNode } from "react"
import { slideRef, type DeckOp, type NotesParagraph, type SlideRef, type SlideRender } from "@filen/office/core/presentation"
import type { CommandResult, PresentationSessionApi } from "@filen/office/dom/presentation"
import {
	DEFAULT_SHOW_BINDINGS,
	DEFAULT_SHOW_OPTIONS,
	IDLE_PRESENTATION,
	unavailableShowController,
	type PresentationDocument,
	type ShowController,
	type ShowEvent,
	type ShowOptions
} from "@filen/office/react/presentation"
import { PRESENTER_START, presenterNext, presenterReduce } from "@/features/presentation/components/presenter/presenter.logic"
import { usePresenter, type PresenterSession } from "@/features/presentation/components/presenter/usePresenter"
import { PRESENTATION_SHOW_ACTIONS, presentationShowBindings } from "@/features/presentation/lib/keymap/show"
import { toast } from "sonner"
import { useWindowLayer } from "@/lib/useWindowLayer"
import { formatClockTime } from "@/lib/formatDate"
import { i18n } from "@/lib/i18n"

// The presenter side of the slideshow: its key table, where the show is from the controller's events, the
// presenter view in its popup or (blocked) in this window, keys from either window, and "Keep ink annotations?".

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))

vi.mock("@/lib/useWindowLayer", () => ({ useWindowLayer: vi.fn() }))

const slides = [
	{ ref: slideRef(10), hidden: false },
	{ ref: slideRef(11), hidden: true },
	{ ref: slideRef(12), hidden: false }
]

afterEach(() => {
	cleanup()
	vi.restoreAllMocks()
	vi.mocked(useWindowLayer).mockClear()
})

describe("show key table", () => {
	it("registers the show's own defaults (the office package's) for every command", () => {
		expect(presentationShowBindings({})).toEqual(DEFAULT_SHOW_BINDINGS)
	})

	it("lists every show command once with PowerPoint's keys, in the editor scope", () => {
		expect(PRESENTATION_SHOW_ACTIONS.map(action => action.id)).toEqual(
			Object.keys(DEFAULT_SHOW_BINDINGS).map(command => `presentation.show.${command}`)
		)
		expect(PRESENTATION_SHOW_ACTIONS.find(action => action.id === "presentation.show.next")?.defaultCombo).toBe(
			"arrowright,arrowdown,pagedown,space,enter,n"
		)
		expect(new Set(PRESENTATION_SHOW_ACTIONS.map(action => action.scope))).toEqual(new Set(["editor"]))
	})

	it("applies the user's overrides to the show's bindings", () => {
		const bindings = presentationShowBindings({ "presentation.show.black": "mod+shift+b" })

		expect(bindings.black).toBe("mod+shift+b")
		expect(bindings.white).toBe(DEFAULT_SHOW_BINDINGS.white)
	})
})

describe("presenter position", () => {
	it("follows the controller's events", () => {
		const events: ShowEvent[] = [
			{ type: "slide", index: 2, slide: slideRef(12), step: 0, steps: 2 },
			{ type: "step", index: 2, step: 1 },
			{ type: "screen", screen: "black" },
			{ type: "ended" }
		]
		const position = events.reduce(presenterReduce, PRESENTER_START)

		expect(position).toMatchObject({ index: 2, step: 1, steps: 2, screen: "black", ended: true })
	})

	it("shows the next animation, then the next visible slide, then the end", () => {
		const at = (index: number, step: number, steps: number) => ({ ...PRESENTER_START, index, step, steps })

		expect(presenterNext(at(0, 0, 1), slides)).toEqual({ kind: "step" })
		expect(presenterNext(at(0, 1, 1), slides)).toEqual({ kind: "slide", index: 2 })
		expect(presenterNext(at(2, 0, 0), slides)).toEqual({ kind: "end" })
		// A custom show's order.
		expect(presenterNext(at(2, 0, 0), slides, [2, 0])).toEqual({ kind: "slide", index: 0 })
	})

	it("the next preview follows the show's next slide when the player tells it", () => {
		const told = presenterReduce(PRESENTER_START, {
			type: "slide",
			index: 0,
			slide: slideRef(10),
			step: 0,
			steps: 0,
			next: 1
		})
		const last = presenterReduce(PRESENTER_START, {
			type: "slide",
			index: 0,
			slide: slideRef(10),
			step: 0,
			steps: 0,
			next: null
		})

		expect(presenterNext(told, slides)).toEqual({ kind: "slide", index: 1 })
		expect(presenterNext(last, slides)).toEqual({ kind: "end" })
	})
})

// A controller that records calls and lets the test emit events.
function testController() {
	const listeners = new Map<string, Set<(event: ShowEvent) => void>>()
	const calls: string[] = []
	const controller: ShowController = {
		...unavailableShowController(),
		next: () => {
			calls.push("next")
		},
		prev: () => {
			calls.push("prev")
		},
		end: () => {
			calls.push("end")
		},
		on: (type, listener) => {
			const set = listeners.get(type) ?? new Set()

			listeners.set(type, set)
			set.add(listener as (event: ShowEvent) => void)

			return () => set.delete(listener as (event: ShowEvent) => void)
		}
	}
	const emit = (event: ShowEvent) => {
		for (const listener of listeners.get(event.type) ?? []) listener(event)
	}

	return { controller, calls, emit }
}

function fakeSession(commands: DeckOp[]): PresentationSessionApi {
	return {
		command: (op: DeckOp): Promise<CommandResult> => {
			commands.push(op)

			return Promise.resolve({ ok: true, revision: 1, dirty: true })
		}
	} as unknown as PresentationSessionApi
}

function deckOf(session?: PresentationSessionApi): PresentationDocument {
	return { ...IDLE_PRESENTATION, status: "ready", slides, ...(session === undefined ? {} : { session }) }
}

function Host({
	deck,
	options = DEFAULT_SHOW_OPTIONS,
	fullscreen = () => Promise.resolve(false),
	fullscreenActive = false,
	canFullscreen,
	onSession,
	children
}: {
	deck: PresentationDocument
	options?: ShowOptions
	fullscreen?: () => Promise<boolean>
	fullscreenActive?: boolean
	canFullscreen?: boolean
	onSession: (session: PresenterSession) => void
	children?: ReactNode
}) {
	const presenter = usePresenter({
		deck,
		options,
		editable: true,
		fullscreen,
		fullscreenActive,
		...(canFullscreen === undefined ? {} : { canFullscreen })
	})

	onSession(presenter)

	return (
		<>
			<div
				data-testid="stage"
				data-fo-show-stage=""
				tabIndex={-1}
				onKeyDown={event => presenter.stageProps.onKey(event)}
			>
				{presenter.stageOverlay}
			</div>
			{presenter.layer}
			{children}
		</>
	)
}

describe("presenter view", () => {
	it("starts the ink with the show's pen and laser colours", () => {
		vi.spyOn(window, "open").mockReturnValue(null)

		const { controller } = testController()
		let session: PresenterSession | undefined

		render(
			<Host
				deck={deckOf()}
				options={{ ...DEFAULT_SHOW_OPTIONS, penColor: "0070C0", laserColor: "00B050" }}
				onSession={value => {
					session = value
				}}
			/>
		)
		act(() => {
			session?.openPresenter()
			session?.attach(controller)
		})

		expect(session?.ink.getSnapshot()).toMatchObject({ color: "0070C0", laser: "00B050" })
	})

	it("falls back to this window when the popup is blocked, and its keys drive the show", () => {
		vi.spyOn(window, "open").mockReturnValue(null)

		const { controller, calls, emit } = testController()
		let session: PresenterSession | undefined

		render(
			<Host
				deck={deckOf()}
				onSession={value => {
					session = value
				}}
			/>
		)
		act(() => {
			expect(session?.openPresenter()).toBe("sameWindow")
			session?.attach(controller)
			emit({ type: "slide", index: 0, slide: slideRef(10), step: 0, steps: 0 })
		})

		const view = screen.getByRole("region", { name: "Presenter view" })

		// Its notes are a landmark of their own, apart from the editor's notes under it.
		expect(screen.getByRole("region", { name: "Speaker notes" })).toBeTruthy()
		// The preview of what comes next is named apart from the Next button.
		expect(screen.getByRole("region", { name: "Next slide" })).toBeTruthy()
		expect(screen.getByRole("button", { name: "Next" })).toBeTruthy()
		expect(screen.getByText("Slide 1 of 3")).toBeTruthy()
		expect(screen.getByText(/blocked the presenter window/u)).toBeTruthy()
		fireEvent.keyDown(view, { key: "ArrowRight", code: "ArrowRight" })
		fireEvent.click(screen.getByRole("button", { name: "Previous" }))
		expect(calls).toEqual(["next", "prev"])

		// The stage's keys too.
		fireEvent.keyDown(screen.getByTestId("stage"), { key: "PageDown", code: "PageDown" })
		expect(calls).toEqual(["next", "prev", "next"])

		act(() => {
			emit({ type: "slide", index: 2, slide: slideRef(12), step: 0, steps: 0 })
		})
		expect(screen.getByText("Slide 3 of 3")).toBeTruthy()
		expect(screen.getByText("End of slide show")).toBeTruthy()

		fireEvent.click(screen.getByRole("button", { name: "Show slide show" }))
		expect(screen.queryByRole("region", { name: "Presenter view" })).toBeNull()
	})

	it("portals into the popup and closes it when the show ends", () => {
		const popupDocument = document.implementation.createHTMLDocument("")
		const close = vi.fn()
		const popup = {
			document: popupDocument,
			closed: false,
			focus: vi.fn(),
			close,
			addEventListener: vi.fn(),
			removeEventListener: vi.fn()
		}

		vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window)

		const { controller, emit } = testController()
		let session: PresenterSession | undefined

		render(
			<Host
				deck={deckOf()}
				onSession={value => {
					session = value
				}}
			/>
		)
		act(() => {
			expect(session?.openPresenter()).toBe("window")
			session?.attach(controller)
			emit({ type: "slide", index: 0, slide: slideRef(10), step: 0, steps: 1 })
		})
		expect(popupDocument.title).toBe("Presenter view")
		expect(popupDocument.body.textContent).toContain("Next animation on this slide")
		// The audience window waits for its own click to go full screen.
		expect(screen.getByRole("button", { name: "Start slide show" })).toBeTruthy()
		act(() => {
			emit({ type: "ended" })
		})
		expect(close).toHaveBeenCalled()
	})

	// The bar holding the clocks and the slide count.
	function presenterBarClasses(root: ParentNode): string[] {
		const bar = root.querySelector('[data-slot="presenter-bar"]')

		expect(bar).not.toBeNull()

		return bar?.className.split(" ") ?? []
	}

	it("the same-window presenter bar clears the window buttons and drags", () => {
		vi.spyOn(window, "open").mockReturnValue(null)

		const { controller, emit } = testController()
		let session: PresenterSession | undefined

		render(
			<Host
				deck={deckOf()}
				onSession={value => {
					session = value
				}}
			/>
		)
		act(() => {
			session?.openPresenter()
			session?.attach(controller)
			emit({ type: "slide", index: 0, slide: slideRef(10), step: 0, steps: 0 })
		})

		expect(presenterBarClasses(document)).toEqual(
			expect.arrayContaining(["min-h-14", "pl-(--layer-inset-left)", "pr-(--layer-inset-right)", "app-region-chrome"])
		)
		expect(useWindowLayer).toHaveBeenCalledWith({ background: "--background", dark: false })
	})

	it("the separate-window presenter bar keeps its compact padding", () => {
		const popupDocument = document.implementation.createHTMLDocument("")
		const popup = {
			document: popupDocument,
			closed: false,
			focus: vi.fn(),
			close: vi.fn(),
			addEventListener: vi.fn(),
			removeEventListener: vi.fn()
		}

		vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window)

		const { controller, emit } = testController()
		let session: PresenterSession | undefined

		render(
			<Host
				deck={deckOf()}
				onSession={value => {
					session = value
				}}
			/>
		)
		act(() => {
			session?.openPresenter()
			session?.attach(controller)
			emit({ type: "slide", index: 0, slide: slideRef(10), step: 0, steps: 0 })
		})

		const classes = presenterBarClasses(popupDocument)

		expect(classes).toContain("px-3")
		expect(classes).not.toContain("app-region-chrome")
		expect(useWindowLayer).not.toHaveBeenCalled()
	})

	it("asks to keep ink after the show and adds it as one op per slide", async () => {
		const commands: DeckOp[] = []
		const { controller, emit } = testController()
		let session: PresenterSession | undefined

		render(
			<Host
				deck={deckOf(fakeSession(commands))}
				onSession={value => {
					session = value
				}}
			/>
		)
		act(() => {
			session?.attach(controller)
			emit({ type: "slide", index: 0, slide: slideRef(10), step: 0, steps: 0 })
			session?.ink.setTool("pen")
			session?.ink.begin(slideRef(10), 0, 0)
			session?.ink.extend([1000, 1000])
			session?.ink.end()
			emit({ type: "ended" })
		})
		expect(await screen.findByText("Keep ink annotations?")).toBeTruthy()
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Keep" }))
			await Promise.resolve()
		})
		expect(commands).toHaveLength(1)
		expect(commands[0]).toMatchObject({ family: "ink", kind: "add", slide: slideRef(10), name: "Ink annotations" })
		expect(session?.ink.getSnapshot().inked).toBe(false)
	})

	it("keeps the ink of a slide the deck refused, adds the others', and says so", async () => {
		const commands: DeckOp[] = []
		const refusing = {
			command: (op: DeckOp): Promise<CommandResult> => {
				commands.push(op)

				return Promise.resolve(
					op.family === "ink" && op.slide === slideRef(10)
						? ({ ok: false, refusal: { kind: "refused", reason: "tooLarge" } } as unknown as CommandResult)
						: { ok: true, revision: 1, dirty: true }
				)
			}
		} as unknown as PresentationSessionApi
		const { controller, emit } = testController()
		const error = vi.spyOn(toast, "error")
		let session: PresenterSession | undefined

		render(
			<Host
				deck={deckOf(refusing)}
				onSession={value => {
					session = value
				}}
			/>
		)
		act(() => {
			session?.attach(controller)
			session?.ink.setTool("pen")

			for (const slide of [slideRef(10), slideRef(12)]) {
				session?.ink.begin(slide, 0, 0)
				session?.ink.extend([1000, 1000])
				session?.ink.end()
			}

			emit({ type: "ended" })
		})
		await act(async () => {
			fireEvent.click(await screen.findByRole("button", { name: "Keep" }))

			for (let k = 0; k < 5; k++) await Promise.resolve()
		})
		expect(error).toHaveBeenCalledWith("The ink on 1 slide could not be added. It stays for the next slide show.")
		// Both slides tried, in order; the refused one's ink stays for the next show.
		expect(commands.map(op => (op.family === "ink" ? op.slide : undefined))).toEqual([slideRef(10), slideRef(12)])
		expect(session?.ink.strokes(slideRef(10))).toHaveLength(1)
		expect(session?.ink.strokes(slideRef(12))).toHaveLength(0)
	})

	// Enter and Space on the view's own buttons press them; the show takes neither as its next.
	it("leaves Enter and Space on its own buttons to the buttons", () => {
		vi.spyOn(window, "open").mockReturnValue(null)

		const { controller, calls, emit } = testController()
		let session: PresenterSession | undefined

		render(
			<Host
				deck={deckOf()}
				onSession={value => {
					session = value
				}}
			/>
		)
		act(() => {
			session?.openPresenter()
			session?.attach(controller)
			emit({ type: "slide", index: 0, slide: slideRef(10), step: 0, steps: 0 })
		})

		const previous = screen.getByRole("button", { name: "Previous" })

		fireEvent.keyDown(previous, { key: "Enter", code: "Enter" })
		fireEvent.keyDown(previous, { key: " ", code: "Space" })
		expect(calls).toEqual([])

		// On the view itself they are the show's.
		fireEvent.keyDown(screen.getByRole("region", { name: "Presenter view" }), { key: "Enter", code: "Enter" })
		expect(calls).toEqual(["next"])
	})

	// A button that still held the focus would keep Space and Enter from the show.
	it("lets go of the focus when a press turns its own button off", () => {
		vi.spyOn(window, "open").mockReturnValue(null)

		const { controller, emit } = testController()
		let session: PresenterSession | undefined

		render(
			<Host
				deck={deckOf()}
				onSession={value => {
					session = value
				}}
			/>
		)
		act(() => {
			session?.openPresenter()
			session?.attach(controller)
			emit({ type: "slide", index: 0, slide: slideRef(10), step: 0, steps: 0 })
			session?.ink.setTool("pen")
			session?.ink.begin(slideRef(10), 0, 0)
			session?.ink.extend([1000, 1000])
			session?.ink.end()
		})

		const view = within(screen.getByRole("region", { name: "Presenter view" }))

		for (const name of ["Erase all ink on slide", "Smaller notes text", "Larger notes text"]) {
			const button = view.getByRole<HTMLButtonElement>("button", { name })

			expect(button.disabled, name).toBe(false)

			// Up to the limit of the text sizes.
			for (let k = 0; k < 20 && button.getAttribute("aria-disabled") !== "true" && !button.disabled; k++) fireEvent.click(button)

			expect(button.disabled, name).toBe(true)
		}
	})

	it("keeps a key pressed in the presenter view from the page under it", () => {
		vi.spyOn(window, "open").mockReturnValue(null)

		const { controller, emit } = testController()
		const page = vi.fn()
		let session: PresenterSession | undefined

		render(
			<div onKeyDown={page}>
				<Host
					deck={deckOf()}
					onSession={value => {
						session = value
					}}
				/>
			</div>
		)
		act(() => {
			session?.openPresenter()
			session?.attach(controller)
			emit({ type: "slide", index: 0, slide: slideRef(10), step: 0, steps: 0 })
		})

		const view = screen.getByRole("region", { name: "Presenter view" })

		for (const [key, code] of [
			["m", "KeyM"],
			["d", "KeyD"],
			["ArrowRight", "ArrowRight"]
		] as const)
			fireEvent.keyDown(view, { key, code, ctrlKey: key !== "ArrowRight" })

		expect(page).not.toHaveBeenCalled()
	})

	it("hands a key that lands on the popup's body to the presenter view", () => {
		const popupDocument = document.implementation.createHTMLDocument("")
		const popup = {
			document: popupDocument,
			closed: false,
			focus: vi.fn(),
			close: vi.fn(),
			addEventListener: vi.fn(),
			removeEventListener: vi.fn()
		}

		vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window)

		const { controller, calls, emit } = testController()
		let session: PresenterSession | undefined

		render(
			<Host
				deck={deckOf()}
				onSession={value => {
					session = value
				}}
			/>
		)
		act(() => {
			session?.openPresenter()
			session?.attach(controller)
			emit({ type: "slide", index: 0, slide: slideRef(10), step: 0, steps: 0 })
		})
		act(() => {
			popupDocument.body.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", code: "ArrowRight", bubbles: true }))
		})
		expect(calls).toEqual(["next"])
	})

	it("gives the keys back to the stage when the presenter's popup is closed during the show", () => {
		const gone: (() => void)[] = []
		const popup = {
			document: document.implementation.createHTMLDocument(""),
			closed: false,
			focus: vi.fn(),
			close: vi.fn(),
			addEventListener: (type: string, listener: () => void) => {
				if (type === "pagehide") gone.push(listener)
			},
			removeEventListener: vi.fn()
		}

		vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window)

		const { controller, emit } = testController()
		let session: PresenterSession | undefined

		render(
			<Host
				deck={deckOf()}
				onSession={value => {
					session = value
				}}
			/>
		)
		act(() => {
			session?.openPresenter()
			session?.attach(controller)
			emit({ type: "slide", index: 0, slide: slideRef(10), step: 0, steps: 0 })
		})
		act(() => {
			popup.closed = true

			for (const listener of gone) listener()
		})
		expect(document.activeElement).toBe(screen.getByTestId("stage"))
	})
})

// A slide as the worker drew it, with nothing on it.
function drawnSlide(id: number): SlideRender {
	return {
		ref: slideRef(id),
		index: 0,
		revision: 1,
		hidden: false,
		background: {
			width: 0,
			height: 0,
			commands: new Uint8Array(0),
			coords: new Float32Array(0),
			itemCount: 0,
			itemFloats: new Float32Array(0),
			itemInts: new Int32Array(0),
			paints: [],
			strokes: [],
			images: [],
			texts: [],
			shadows: []
		},
		layers: [],
		notesText: "",
		animated: false
	}
}

describe("presenter notes", () => {
	it("shows the speaker notes with their formatting, bullets and numbers", () => {
		vi.spyOn(window, "open").mockReturnValue(null)

		const { controller, emit } = testController()
		const notes: NotesParagraph[] = [
			{ level: 0, start: 0, first: 0, runs: [{ text: "Say " }, { text: "this", b: true }, { text: " now", i: true, u: true }] },
			{
				level: 1,
				align: "ctr",
				start: 3,
				first: -1.5,
				marker: "1.",
				runs: [{ text: "H" }, { text: "2", script: "sub" }, { text: "O" }]
			}
		]
		const render10: SlideRender = { ...drawnSlide(10), notesText: "Say this now\nH2O", notes }
		let session: PresenterSession | undefined

		render(
			<Host
				deck={{ ...deckOf(), renders: new Map([[slideRef(10), render10]]) }}
				onSession={value => {
					session = value
				}}
			/>
		)
		act(() => {
			expect(session?.openPresenter()).toBe("sameWindow")
			session?.attach(controller)
			emit({ type: "slide", index: 0, slide: slideRef(10), step: 0, steps: 0 })
		})

		const region = screen.getByRole("region", { name: "Speaker notes" })
		const bold = Array.from(region.querySelectorAll("span")).find(span => span.textContent === "this")

		expect(bold?.style.fontWeight).toBe("700")
		expect(Array.from(region.querySelectorAll("span")).find(span => span.textContent === " now")?.style.textDecorationLine).toBe(
			"underline"
		)
		expect(region.querySelector("sub")?.textContent).toBe("2")

		const numbered = region.querySelectorAll("p")[1]

		expect(numbered?.textContent).toBe("1.H2O")
		expect(numbered?.style.textAlign).toBe("center")
		expect(numbered?.style.paddingInlineStart).toBe("3em")
		expect(numbered?.style.textIndent).toBe("-1.5em")
	})

	// Notes typed since the slide was drawn never draw it again, so its render still has the notes from before.
	it("shows an editable deck's notes as they are now, asked for once per slide", async () => {
		vi.spyOn(window, "open").mockReturnValue(null)

		const { controller, emit } = testController()
		const review = vi.fn((slide: SlideRef) =>
			Promise.resolve({
				slide,
				notesText: slide === slideRef(10) ? "Typed just now" : "",
				...(slide === slideRef(10)
					? { notesParagraphs: [{ level: 0, start: 0, first: 0, runs: [{ text: "Typed just now", b: true }] }] }
					: {})
			})
		)
		const drawn = (id: number) => ({ ...drawnSlide(id), notesText: "From before" })
		let session: PresenterSession | undefined

		render(
			<Host
				deck={{
					...deckOf({ review } as unknown as PresentationSessionApi),
					renders: new Map([
						[slideRef(10), drawn(10)],
						[slideRef(12), drawn(12)]
					])
				}}
				onSession={value => {
					session = value
				}}
			/>
		)
		await act(async () => {
			session?.openPresenter()
			session?.attach(controller)
			emit({ type: "slide", index: 0, slide: slideRef(10), step: 0, steps: 0 })
			await Promise.resolve()
		})

		const region = screen.getByRole("region", { name: "Speaker notes" })

		await vi.waitFor(() => {
			expect(region.textContent).toContain("Typed just now")
		})
		expect(region.textContent).not.toContain("From before")
		expect(review.mock.calls.filter(([slide]) => slide === slideRef(10))).toEqual([[slideRef(10), { comments: false }]])

		// Notes taken away since are gone here too.
		act(() => {
			emit({ type: "slide", index: 2, slide: slideRef(12), step: 0, steps: 0 })
		})
		await vi.waitFor(() => {
			expect(region.textContent).toContain("No notes for this slide")
		})
	})
})

// The presenter's popup, as window.open gives it.
function popupWindow(): Document {
	const popupDocument = document.implementation.createHTMLDocument("")

	vi.spyOn(window, "open").mockReturnValue({
		document: popupDocument,
		closed: false,
		focus: vi.fn(),
		close: vi.fn(),
		addEventListener: vi.fn(),
		removeEventListener: vi.fn()
	} as unknown as Window)

	return popupDocument
}

// A running show with the presenter view asked for, inside a focusable dialog as the preview's.
function startPresenting(props: Partial<ComponentProps<typeof Host>> = {}) {
	const { controller, emit } = testController()
	let session: PresenterSession | undefined
	const page = (extra: Partial<ComponentProps<typeof Host>>): ReactNode => (
		<div
			role="dialog"
			tabIndex={-1}
		>
			<Host
				deck={deckOf()}
				{...props}
				{...extra}
				onSession={value => {
					session = value
				}}
			/>
		</div>
	)
	const { rerender } = render(page({}))

	act(() => {
		session?.openPresenter()
		session?.attach(controller)
		emit({ type: "slide", index: 0, slide: slideRef(10), step: 0, steps: 0 })
	})

	return {
		emit,
		session: (): PresenterSession => {
			if (session === undefined) throw new Error("no session")

			return session
		},
		update: (extra: Partial<ComponentProps<typeof Host>>) => {
			rerender(page(extra))
		}
	}
}

function focusAndClick(button: HTMLElement): void {
	button.focus()
	expect(document.activeElement).toBe(button)
	fireEvent.click(button)
}

describe("presenter clock", () => {
	it("shows the time of day as the browser's region writes it, whatever the app's language", async () => {
		const at = new Date(2026, 0, 5, 15, 5).getTime()
		const other = ["de", "en"].find(
			language => new Intl.DateTimeFormat(language, { timeStyle: "short" }).format(at) !== formatClockTime(at)
		)

		if (other === undefined) throw new Error("no language with another clock")

		vi.spyOn(window, "open").mockReturnValue(null)
		vi.spyOn(Date, "now").mockReturnValue(at)
		await i18n.changeLanguage(other)

		try {
			startPresenting()
			expect(screen.getByLabelText(i18n.t("previewPptxPresenterClock", { ns: "preview" })).textContent).toBe(formatClockTime(at))
		} finally {
			await i18n.changeLanguage("en")
		}
	})
})

describe("Start slide show on the stage", () => {
	const startButton = () => screen.queryByRole("button", { name: "Start slide show" })

	it("goes once its own click could not put the stage in full screen, and comes back for the next show", async () => {
		const popupDocument = popupWindow()
		const show = startPresenting()

		expect(popupDocument.body.textContent).toContain("Start slide show")
		await act(async () => {
			focusAndClick(screen.getByRole("button", { name: "Start slide show" }))
			await Promise.resolve()
		})
		expect(startButton()).toBeNull()
		expect(popupDocument.body.textContent).not.toContain("Start slide show")
		// The show runs in the page with the keys on the stage.
		expect(document.activeElement).toBe(screen.getByTestId("stage"))

		act(() => {
			show.session().openPresenter()
		})
		expect(startButton()).not.toBeNull()
	})

	it("stays when only the presenter's own Start was refused, whose hint points at it", async () => {
		const popupDocument = popupWindow()

		startPresenting()

		const start = Array.from(popupDocument.querySelectorAll("button")).find(button => button.textContent === "Start slide show")

		await act(async () => {
			start?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
			await Promise.resolve()
		})
		expect(popupDocument.querySelector("p[role='status']")).not.toBeNull()
		expect(startButton()).not.toBeNull()
	})

	it("comes back when full screen it reached is left while the show goes on", async () => {
		popupWindow()

		const show = startPresenting({ fullscreen: () => Promise.resolve(true) })

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Start slide show" }))
			await Promise.resolve()
		})
		show.update({ fullscreenActive: true })
		expect(startButton()).toBeNull()
		show.update({ fullscreenActive: false })
		expect(startButton()).not.toBeNull()
	})

	it("is offered nowhere where the browser has no full screen", () => {
		const popupDocument = popupWindow()

		startPresenting({ canFullscreen: false })
		expect(startButton()).toBeNull()
		expect(popupDocument.body.textContent).not.toContain("Start slide show")
	})
})

describe("the show's keys once a control goes away", () => {
	it("go back to the stage from Start slide show once in full screen", () => {
		popupWindow()

		const show = startPresenting({ fullscreen: () => Promise.resolve(true) })

		focusAndClick(screen.getByRole("button", { name: "Start slide show" }))
		show.update({ fullscreenActive: true })
		expect(document.activeElement).toBe(screen.getByTestId("stage"))
	})

	it("go back to the stage from Show slide show, and to the presenter view from its button", () => {
		vi.spyOn(window, "open").mockReturnValue(null)
		startPresenting()

		focusAndClick(screen.getByRole("button", { name: "Show slide show" }))
		expect(document.activeElement).toBe(screen.getByTestId("stage"))

		focusAndClick(screen.getByRole("button", { name: "Show presenter view" }))
		expect(document.activeElement).toBe(screen.getByRole("region", { name: "Presenter view" }))
	})

	const ink = (session: PresenterSession): void => {
		act(() => {
			session.ink.setTool("pen")
			session.ink.begin(slideRef(10), 0, 0)
			session.ink.extend([1000, 1000])
			session.ink.end()
		})
	}

	it("go back to the stage from a pen colour once the pen is put down, and from Erase all", () => {
		const { controller, emit } = testController()
		let session: PresenterSession | undefined

		render(
			<Host
				deck={deckOf()}
				onSession={value => {
					session = value
				}}
			/>
		)
		act(() => {
			session?.attach(controller)
			emit({ type: "slide", index: 0, slide: slideRef(10), step: 0, steps: 0 })
		})

		if (session === undefined) throw new Error("no session")

		const { ink: pen } = session

		ink(session)
		focusAndClick(screen.getByRole("button", { name: "Blue" }))
		act(() => {
			pen.setTool("none")
		})
		expect(document.activeElement).toBe(screen.getByTestId("stage"))

		focusAndClick(screen.getByRole("button", { name: "Erase all ink on slide" }))
		expect(document.activeElement).toBe(screen.getByTestId("stage"))
	})

	it("go back to the presenter view while it covers the stage", () => {
		vi.spyOn(window, "open").mockReturnValue(null)

		const show = startPresenting()
		const view = screen.getByRole("region", { name: "Presenter view" })

		ink(show.session())
		focusAndClick(within(view).getByRole("button", { name: "Blue" }))
		act(() => {
			show.session().ink.setTool("none")
		})
		expect(document.activeElement).toBe(view)

		focusAndClick(within(view).getByRole("button", { name: "Erase all ink on slide" }))
		expect(document.activeElement).toBe(view)

		// The notes' size buttons disable themselves at either end.
		const smaller = within(view).getByRole("button", { name: "Smaller notes text" })

		smaller.focus()

		for (let k = 0; k < 10; k++) fireEvent.click(smaller)

		expect(document.activeElement).toBe(view)
	})

	it("stay with a menu or a confirmation open over the show", () => {
		popupWindow()

		const show = startPresenting({ children: <button type="button">Elsewhere</button> })
		const elsewhere = screen.getByRole("button", { name: "Elsewhere" })

		elsewhere.focus()
		show.update({ fullscreenActive: true, children: <button type="button">Elsewhere</button> })
		ink(show.session())
		expect(document.activeElement).toBe(elsewhere)
	})
})

describe("controls over the stage", () => {
	it("keep their own size however small the slide is shown, the toolbar inside the slide", () => {
		vi.spyOn(window, "open").mockReturnValue(null)
		startPresenting()
		fireEvent.click(screen.getByRole("button", { name: "Show slide show" }))

		const counterScale = "scale-[calc(1/min(1,var(--fo-show-scale,1)))]"
		const toolbar = within(screen.getByTestId("stage")).getByRole("toolbar").className.split(" ")
		const presenter = screen.getByRole("button", { name: "Show presenter view" }).className.split(" ")

		expect(toolbar).toEqual(
			expect.arrayContaining([counterScale, "origin-bottom-left", "max-w-[calc((100%-1rem)*min(1,var(--fo-show-scale,1)))]"])
		)
		expect(presenter).toEqual(expect.arrayContaining([counterScale, "origin-top-right"]))
	})
})
