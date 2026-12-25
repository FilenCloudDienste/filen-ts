// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render as renderUi, screen, waitFor, within } from "@testing-library/react"
import type { ReactElement } from "react"
import { createTestQueryClient, queryClientWrapper } from "@/tests/testQueryClient"
import type { PresentationEvent, PresentationOpenOptions, PresentationSessionApi, SourceSpec } from "@filen/office/dom/presentation"
import type { PresentationConnection } from "@filen/office/react/presentation"
import "@/lib/i18n"
import { log } from "@/lib/log"
import { linkedFileItem } from "@/tests/fixtures/sdk"
import { presentationVerdict } from "@/features/presentation/lib/fileKind"
import { onlineManager } from "@tanstack/react-query"
import { PreviewDownloadableProvider } from "@/features/preview/lib/accessMode"

// The viewer around an open deck: a rename or a favourite (a new item for the same file) keeps the deck's range
// port; a wrong password is said so in the prompt; arrows in an open menu stay the menu's.

const { sdk, engine } = vi.hoisted(() => ({
	sdk: {
		openRangePort: vi.fn(() => Promise.resolve()),
		openLinkedRangePortAnon: vi.fn(() => Promise.resolve()),
		cancelPreviewDownload: vi.fn(() => Promise.resolve())
	},
	engine: {
		listener: null as ((event: PresentationEvent) => void) | null,
		opens: [] as { source: SourceSpec; options: PresentationOpenOptions }[],
		unlocks: [] as string[],
		// The reason the worker refuses a slide's render with; the renders asked for.
		refused: new Map<number, string>(),
		asked: [] as number[]
	}
}))

vi.mock("comlink", () => ({ transfer: (value: unknown) => value }))
// Slides are not painted here: the tests look at the viewer around them.
vi.mock("@filen/office/react/presentation", async importOriginal => ({
	...(await importOriginal<typeof import("@filen/office/react/presentation")>()),
	paintSlide: (_render: unknown, context: { document: Document }) => ({
		root: context.document.createElement("div"),
		release: () => undefined
	})
}))
vi.mock("@/lib/sdk/client", () => ({ sdkApi: sdk }))
vi.mock("@/features/presentation/lib/presentationEngine", () => ({
	presentationPool: {},
	connectPresentation: (
		_pool: unknown,
		source: SourceSpec,
		listener: (event: PresentationEvent) => void,
		options: PresentationOpenOptions
	): PresentationConnection => {
		engine.listener = listener
		engine.opens.push({ source, options })

		const session = {
			render: ([ref = 0]: number[]) => {
				const reason = engine.refused.get(ref)

				engine.asked.push(ref)

				return reason === undefined
					? new Promise(() => undefined)
					: Promise.reject(Object.assign(new Error("secret.xml"), { reason }))
			},
			thumbnails: () => new Promise(() => undefined),
			image: () => Promise.resolve(null),
			close: () => undefined
		} as unknown as PresentationSessionApi

		return {
			session,
			unlock: password => {
				engine.unlocks.push(password)
			},
			dispose: () => undefined
		}
	}
}))

const { PresentationViewer } = await import("@/features/presentation/components/presentationViewer")
const { registerAllActions } = await import("@/lib/keymap/actions")

// The viewer binds registered actions (Mod+P).
registerAllActions()

function render(ui: ReactElement) {
	return renderUi(ui, { wrapper: queryClientWrapper(createTestQueryClient()) })
}

const UUID = "aaaaaaaa-0000-0000-0000-000000000077"

function deckItem(name = "deck.pptx") {
	return linkedFileItem(name, {
		uuid: UUID,
		mime: { Decrypted: "application/vnd.openxmlformats-officedocument.presentationml.presentation" },
		size: 5000n
	})
}

function emit(event: PresentationEvent): Promise<void> {
	return act(async () => {
		engine.listener?.(event)
		await new Promise(resolve => setTimeout(resolve, 0))
	})
}

const opened: PresentationEvent = {
	type: "opened",
	info: {
		format: "pptx",
		variant: "pptx",
		slides: [
			{ ref: 1, hidden: false },
			{ ref: 2, hidden: false }
		] as never,
		size: { cx: 12_192_000, cy: 6_858_000 },
		notesSize: { cx: 6_858_000, cy: 9_144_000 },
		sections: [],
		customShows: [],
		protection: { writeProtected: false, encrypted: false },
		gate: [],
		editable: true,
		locks: 0,
		packageBytes: 5000,
		source: "range"
	}
}

afterEach(() => {
	cleanup()
	vi.clearAllMocks()
	engine.listener = null
	engine.opens = []
	engine.unlocks = []
	engine.refused = new Map()
	engine.asked = []
})

describe("presentation viewer session", () => {
	it("goes to the command bar with F6 pressed outside the viewer", async () => {
		render(
			<PresentationViewer
				item={deckItem()}
				alt="deck.pptx"
			/>
		)
		await waitFor(() => {
			expect(engine.opens).toHaveLength(1)
		})
		await emit(opened)
		await waitFor(() => {
			expect(document.querySelector("[data-office-ribbon]")).not.toBeNull()
		})

		// Focus outside the viewer, as on the preview overlay itself after a click in Safari and macOS Firefox.
		fireEvent.keyDown(document.body, { key: "F6" })
		expect(document.activeElement?.closest("[data-office-ribbon]")).not.toBeNull()
	})

	it("keeps the deck's range port when the item is renamed or favourited", async () => {
		const view = render(
			<PresentationViewer
				item={deckItem()}
				alt="deck.pptx"
			/>
		)

		await waitFor(() => {
			expect(engine.opens).toHaveLength(1)
		})
		await emit(opened)

		view.rerender(
			<PresentationViewer
				item={deckItem("renamed.pptx")}
				alt="renamed.pptx"
			/>
		)
		await act(async () => {
			await new Promise(resolve => setTimeout(resolve, 0))
		})

		expect(sdk.cancelPreviewDownload).not.toHaveBeenCalled()
		expect(sdk.openRangePort).toHaveBeenCalledTimes(1)
		expect(engine.opens).toHaveLength(1)
	})

	it("says a password was wrong, in the prompt that stayed up while it was checked", async () => {
		render(
			<PresentationViewer
				item={deckItem()}
				alt="deck.pptx"
			/>
		)

		await waitFor(() => {
			expect(engine.opens).toHaveLength(1)
		})
		await emit({ type: "error", reason: "needsPassword", message: "" })

		const field = await screen.findByLabelText("Password")

		fireEvent.change(field, { target: { value: "nope" } })
		fireEvent.click(screen.getByRole("button", { name: "Open" }))

		await waitFor(() => {
			expect(engine.unlocks).toEqual(["nope"])
		})
		expect(screen.getByLabelText("Password")).toBeTruthy()

		await emit({ type: "error", reason: "wrongPassword", message: "" })

		expect(await screen.findByText("That password isn't right. Try again.")).toBeTruthy()
	})

	it("says a deck with no slides has none: a zero counter, a message on the stage, no notes or show", async () => {
		render(
			<PresentationViewer
				item={deckItem()}
				alt="deck.pptx"
			/>
		)

		await waitFor(() => {
			expect(engine.opens).toHaveLength(1)
		})
		await emit({ ...opened, info: { ...opened.info, slides: [] } })

		expect(screen.getByText("This presentation has no slides.")).toBeDefined()
		expect(screen.getByLabelText<HTMLInputElement>("Page number").value).toBe("0")
		expect(screen.queryByRole("img", { name: /Slide/u })).toBeNull()
		expect(screen.getByRole("button", { name: "Present" }).hasAttribute("disabled")).toBe(true)
	})

	it("shows and hides the notes by one flag: the pane's chevron and the ribbon's notes button", async () => {
		render(
			<PresentationViewer
				item={deckItem()}
				alt="deck.pptx"
			/>
		)
		await waitFor(() => {
			expect(engine.opens).toHaveLength(1)
		})
		await emit(opened)

		const ribbon = (): HTMLElement => {
			const element = document.querySelector<HTMLElement>("[data-office-ribbon]")

			if (element === null) throw new Error("no ribbon")

			return element
		}
		const pane = (): HTMLElement => {
			const element = document.querySelector<HTMLElement>("section.fo-notes")

			if (element === null) throw new Error("no notes pane")

			return element
		}

		await waitFor(() => {
			expect(within(ribbon()).getByRole("button", { name: "Hide notes" })).toBeTruthy()
		})
		expect(within(ribbon()).getByRole("button", { name: "Hide notes" }).className).toContain("bg-accent")

		// The pane's chevron collapses the notes: the ribbon's button is no longer drawn pressed and offers to show them.
		fireEvent.click(within(pane()).getByRole("button", { name: "Hide notes" }))

		const show = within(ribbon()).getByRole("button", { name: "Show notes" })

		expect(show.className).not.toContain("bg-accent")
		expect(within(pane()).getByRole("button", { name: "Show notes" }).getAttribute("aria-expanded")).toBe("false")

		// The ribbon's button shows them expanded, not an empty strip.
		fireEvent.click(show)

		expect(within(pane()).getByRole("button", { name: "Hide notes" }).getAttribute("aria-expanded")).toBe("true")
		expect(within(pane()).getByRole("separator", { name: "Resize notes" })).toBeTruthy()
		expect(within(ribbon()).getByRole("button", { name: "Hide notes" }).className).toContain("bg-accent")

		// And hides them as a collapsed strip the chevron opens again.
		fireEvent.click(within(ribbon()).getByRole("button", { name: "Hide notes" }))
		expect(within(pane()).getByRole("button", { name: "Show notes" }).getAttribute("aria-expanded")).toBe("false")
		expect(within(ribbon()).getByRole("button", { name: "Show notes" })).toBeTruthy()
	})

	it("starts with the notes collapsed at a phone's width", async () => {
		vi.stubGlobal(
			"matchMedia",
			vi.fn((query: string) => ({
				matches: query === "(max-width: 39.99rem)",
				addEventListener: () => undefined,
				removeEventListener: () => undefined
			}))
		)

		try {
			render(
				<PresentationViewer
					item={deckItem()}
					alt="deck.pptx"
				/>
			)
			await waitFor(() => {
				expect(engine.opens).toHaveLength(1)
			})
			await emit(opened)

			const chevron = await waitFor(() => {
				const pane = document.querySelector<HTMLElement>("section.fo-notes")

				if (pane === null) throw new Error("no notes pane")

				return within(pane).getByRole("button", { name: "Show notes" })
			})

			expect(chevron.getAttribute("aria-expanded")).toBe("false")
		} finally {
			vi.unstubAllGlobals()
		}
	})

	it("leaves arrow keys to an open menu", async () => {
		render(
			<PresentationViewer
				item={deckItem()}
				alt="deck.pptx"
			/>
		)

		await waitFor(() => {
			expect(engine.opens).toHaveLength(1)
		})
		await emit(opened)

		const region = screen.getByRole("region", { name: "deck.pptx" })
		const menu = document.createElement("div")

		menu.setAttribute("role", "menu")
		menu.setAttribute("data-open", "")
		region.append(menu)
		fireEvent.keyDown(menu, { key: "ArrowRight" })

		expect(screen.getByRole("group", { name: "Slide 1 of 2" })).toBeTruthy()

		menu.remove()
		fireEvent.keyDown(region, { key: "ArrowRight" })

		expect(screen.getByRole("group", { name: "Slide 2 of 2" })).toBeTruthy()
	})
})

describe("presentation viewer zoom keys", () => {
	it("takes the editor's zoom keys on the slide, so the browser never zooms the page in their place", async () => {
		render(
			<PresentationViewer
				item={deckItem()}
				alt="deck.pptx"
			/>
		)
		await waitFor(() => {
			expect(engine.opens).toHaveLength(1)
		})
		await emit(opened)

		const region = screen.getByRole("region", { name: "deck.pptx" })
		const press = (init: KeyboardEventInit): boolean => {
			const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })

			act(() => {
				region.dispatchEvent(event)
			})

			return event.defaultPrevented
		}

		expect(press({ key: "=", code: "Equal", ctrlKey: true })).toBe(true)
		expect(press({ key: "-", code: "Minus", ctrlKey: true })).toBe(true)
		expect(press({ key: "o", code: "KeyO", ctrlKey: true, altKey: true })).toBe(true)
		expect(press({ key: "k", code: "KeyK", ctrlKey: true })).toBe(false)
	})
})

describe("presentation viewer zoom strip", () => {
	it("offers out, the zoom menu, in and Fit at the command bar's end, its steps waiting for the slide's size", async () => {
		render(
			<PresentationViewer
				item={deckItem()}
				alt="deck.pptx"
			/>
		)
		await waitFor(() => {
			expect(engine.opens).toHaveLength(1)
		})
		await emit(opened)

		const strip = screen.getByRole("group", { name: "Zoom" })
		const fit = within(strip).getByRole("button", { name: "Fit to Window" })

		expect(within(strip).getByRole("button", { name: /^Zoom level/u })).toBeDefined()
		expect(fit.getAttribute("aria-pressed")).toBe("true")
		expect(fit.textContent).toBe("Fit")
		// The test DOM lays no slide out, so there is no zoom yet to step from.
		expect(within(strip).getByRole("button", { name: "Zoom in" }).hasAttribute("disabled")).toBe(true)
		expect(within(strip).getByRole("button", { name: "Zoom out" }).hasAttribute("disabled")).toBe(true)
	})

	it("is left out of a deck with no slides", async () => {
		render(
			<PresentationViewer
				item={deckItem()}
				alt="deck.pptx"
			/>
		)
		await waitFor(() => {
			expect(engine.opens).toHaveLength(1)
		})
		await emit({ ...opened, info: { ...opened.info, slides: [] } })

		expect(screen.queryByRole("group", { name: "Zoom" })).toBeNull()
	})
})

describe("presentation refused actions", () => {
	it("says so for a moment when a refused action is clicked", async () => {
		render(
			<PresentationViewer
				item={deckItem()}
				alt="deck.pptx"
			/>
		)

		await waitFor(() => {
			expect(engine.opens).toHaveLength(1)
		})
		await emit(opened)
		await emit({
			type: "slides",
			final: true,
			renders: [
				{
					ref: 1,
					index: 0,
					revision: 0,
					hidden: false,
					background: { width: 960, height: 540, itemCount: 0 },
					layers: [
						{
							shape: { slide: 1, id: 2 },
							drawing: { width: 100, height: 50, itemCount: 0 },
							matrix: [1, 0, 0, 1, 10, 10],
							role: "shape",
							alt: "Run",
							actions: { click: { kind: "refused", what: "program" } }
						},
						{
							shape: { slide: 1, id: 3 },
							drawing: { width: 100, height: 50, itemCount: 0 },
							matrix: [1, 0, 0, 1, 200, 10],
							role: "shape",
							actions: { click: { kind: "media" } }
						}
					],
					notesText: "",
					animated: false
				} as never
			]
		})

		expect(screen.queryByText("This action can't run here.")).toBeNull()
		// Hotspots are named by the shape's alt text and what the action does, never by a bare shape id.
		expect(screen.getByRole("button", { name: "Play media" })).toBeTruthy()
		expect(screen.queryByRole("button", { name: "3" })).toBeNull()
		fireEvent.click(await screen.findByRole("button", { name: "Run, an action that can't run here" }))
		// Its own status (the slide rail keeps an empty live region of its own beside it).
		expect(screen.getAllByRole("status").map(status => status.textContent)).toContain("This action can't run here.")
	})
})

describe("presentation slide failure", () => {
	const FAILED = "This slide couldn't be shown."
	const slide = (ref: number): PresentationEvent => ({
		type: "slides",
		final: true,
		renders: [
			{
				ref,
				index: ref - 1,
				revision: 0,
				hidden: false,
				background: { width: 960, height: 540, itemCount: 0 },
				layers: [],
				notesText: "",
				animated: false
			} as never
		]
	})
	const openDeck = async (): Promise<HTMLElement> => {
		render(
			<PresentationViewer
				item={deckItem()}
				alt="deck.pptx"
			/>
		)
		await waitFor(() => {
			expect(engine.opens).toHaveLength(1)
		})
		await emit(opened)

		const canvas = document.querySelector(".fo-slide-view")?.closest<HTMLElement>("[data-preview-surface]") ?? null

		if (canvas === null) throw new Error("no canvas")

		return canvas
	}

	it("says a slide couldn't be shown, asks again with Try again, and keeps the slide's focus", async () => {
		engine.refused.set(1, "failed")

		const canvas = await openDeck()

		// The stream left the slide out: it is asked for by itself.
		await emit(slide(2))
		expect(screen.getByText(FAILED)).toBeTruthy()
		expect(screen.getByRole("group", { name: "Slide 1 of 2" })).toBeTruthy()
		expect(vi.mocked(log.warn).mock.calls).toEqual([["presentation", "a slide could not be shown", { reason: "failed" }]])

		const asked = engine.asked.length
		const retry = screen.getByRole("button", { name: "Try again" })

		retry.focus()
		engine.refused.clear()
		fireEvent.click(retry)
		expect(engine.asked.slice(asked)).toEqual([1])
		expect(screen.queryByText(FAILED)).toBeNull()
		expect(document.activeElement).toBe(canvas)
	})

	it("offers no second try for a damaged slide, and still pages to the next one", async () => {
		engine.refused.set(1, "malformed")

		const canvas = await openDeck()

		await emit(slide(2))
		expect(screen.getByText(FAILED)).toBeTruthy()
		expect(screen.queryByRole("button", { name: "Try again" })).toBeNull()
		expect(document.activeElement).toBe(canvas)

		fireEvent.keyDown(canvas, { key: "ArrowRight" })
		await act(() => new Promise(resolve => setTimeout(resolve, 0)))
		expect(screen.getByRole("group", { name: "Slide 2 of 2" })).toBeTruthy()
		expect(screen.queryByText(FAILED)).toBeNull()
	})

	it("keeps paging the slides from a focused Try again", async () => {
		engine.refused.set(1, "failed")

		const canvas = await openDeck()

		await emit(slide(2))

		const retry = screen.getByRole("button", { name: "Try again" })

		retry.focus()
		fireEvent.keyDown(retry, { key: "ArrowRight" })
		await act(() => new Promise(resolve => setTimeout(resolve, 0)))
		expect(screen.getByRole("group", { name: "Slide 2 of 2" })).toBeTruthy()
		expect(document.activeElement).toBe(canvas)
	})

	it("keeps showing a slide whose next render is refused", async () => {
		await openDeck()
		await emit(slide(1))
		engine.refused.set(1, "failed")
		await emit({ type: "changed", revision: 1, dirty: true, slides: [1] } as never)

		expect(engine.asked).toContain(1)
		expect(screen.queryByText(FAILED)).toBeNull()
	})
})

describe("presentation worker failure", () => {
	it("says an open deck stopped working, not that it couldn't be opened", async () => {
		render(
			<PresentationViewer
				item={deckItem()}
				alt="deck.pptx"
			/>
		)

		await waitFor(() => {
			expect(engine.opens).toHaveLength(1)
		})
		await emit(opened)
		await emit({ type: "error", reason: "failed", message: "The presentation worker failed" })

		expect(screen.getByText("This presentation stopped working. Try opening it again.")).toBeTruthy()
		expect(screen.queryByText("This presentation couldn't be opened.")).toBeNull()
	})

	it("still says a deck that never opened couldn't be opened", async () => {
		render(
			<PresentationViewer
				item={deckItem()}
				alt="deck.pptx"
			/>
		)

		await waitFor(() => {
			expect(engine.opens).toHaveLength(1)
		})
		await emit({ type: "error", reason: "failed", message: "The presentation worker failed" })

		expect(screen.getByText("This presentation couldn't be opened.")).toBeTruthy()
	})
})

describe("presentation .pot verdict", () => {
	it("records no verdict for a zip deck, so it opens as a deck again", () => {
		expect(presentationVerdict("pptx")).toBeUndefined()
		expect(presentationVerdict("odp")).toBeUndefined()
		expect(presentationVerdict("ppt")).toBe("presentationBinary")
		expect(presentationVerdict("text")).toBe("notPresentationBinary")
	})
})

// The read-only deck's File ▸ Download is the host's: offline it is disabled where that download needs the network
// (an archive entry's deck), and stays enabled where it runs offline (the drive overlay).
describe("presentation viewer Download offline", () => {
	afterEach(() => {
		onlineManager.setOnline(true)
	})

	async function downloadEntry(runsOffline: boolean | undefined): Promise<HTMLElement> {
		render(
			<PreviewDownloadableProvider
				downloadable
				onDownload={vi.fn()}
				runsOffline={runsOffline}
			>
				<PresentationViewer
					item={deckItem()}
					alt="deck.pptx"
				/>
			</PreviewDownloadableProvider>
		)
		await waitFor(() => {
			expect(engine.opens).toHaveLength(1)
		})
		await emit(opened)
		fireEvent.click(await screen.findByRole("button", { name: "File" }))

		return screen.findByRole("menuitem", { name: "Download" })
	}

	it("is disabled offline, with the reason, where the host's download needs the network", async () => {
		onlineManager.setOnline(false)

		const entry = await downloadEntry(undefined)

		expect(entry.getAttribute("aria-disabled")).toBe("true")
		expect(entry.getAttribute("title")).toBe("Unavailable while offline")
	})

	it("stays enabled offline where the host's download runs offline", async () => {
		onlineManager.setOnline(false)

		expect((await downloadEntry(true)).getAttribute("aria-disabled")).not.toBe("true")
	})
})
