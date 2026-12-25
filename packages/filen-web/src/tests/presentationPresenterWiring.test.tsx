// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { useImperativeHandle, useRef, useState, type Ref } from "react"
import { slideRef } from "@filen/office/core/presentation"
import {
	DEFAULT_SHOW_OPTIONS,
	IDLE_PRESENTATION,
	type PresentationDocument,
	type PresentationStore,
	type ShowController,
	type ShowEvent
} from "@filen/office/react/presentation"
import "@/lib/i18n"

// The presenter side wired to the stage through DeckSlideShow, as the deck's show layer does it: a player
// whose ref handle is a new one on every render, the stage going away without an "ended" event (full screen left), and
// the stage out of reach while the presenter view covers it.

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))
vi.mock("@/lib/trustedLinks/trustedDomainsQuery", () => ({
	useTrustedDomainsQuery: () => ({ data: new Set<string>(), refetch: () => Promise.resolve() })
}))
vi.mock("@/features/presentation/components/slideshow/setUpHost", () => ({ SetUpShowHost: () => null }))
vi.mock("@/features/presentation/components/slideshow/customShowsHost", () => ({ CustomShowsHost: () => null }))

const listeners = vi.hoisted(() => new Map<string, Set<(event: unknown) => void>>())
// The stage copies the player made for the presenter's current slide, and those still held.
const mirrors = vi.hoisted(() => ({ made: [] as HTMLElement[], live: 0 }))

vi.mock("@filen/office/react/presentation", async importOriginal => {
	const actual = await importOriginal<typeof import("@filen/office/react/presentation")>()
	const controller: ShowController = {
		...actual.unavailableShowController(),
		on: (type, listener) => {
			const set = listeners.get(type) ?? new Set()

			listeners.set(type, set)
			set.add(listener as (event: unknown) => void)

			return () => set.delete(listener as (event: unknown) => void)
		},
		mirror: target => {
			mirrors.made.push(target)
			mirrors.live++

			return {
				resize: () => undefined,
				release: () => {
					mirrors.live--
				}
			}
		}
	}

	return {
		...actual,
		// A new handle on every render, as a player whose handle has no deps gives.
		SlideShow: ({ ref }: { ref?: Ref<ShowController> }) => {
			useImperativeHandle(ref, () => ({ ...controller }))

			return (
				<div
					data-fo-show-stage=""
					data-testid="stage"
					tabIndex={-1}
				/>
			)
		}
	}
})

const { usePresenter } = await import("@/features/presentation/components/presenter/usePresenter")
const { DeckSlideShow } = await import("@/features/presentation/components/slideshow/deckSlideShow")

const { useDeckPresentation } = await import("@/features/presentation/hooks/useDeckPresentation")
type DeckPresentation = ReturnType<typeof useDeckPresentation>

const deck: PresentationDocument = {
	...IDLE_PRESENTATION,
	status: "ready",
	slides: [
		{ ref: slideRef(10), hidden: false },
		{ ref: slideRef(11), hidden: false }
	]
}
const store = {} as PresentationStore

interface Handles {
	readonly rerender: () => void
	readonly setShowing: (on: boolean) => void
	readonly presenter: ReturnType<typeof usePresenter>
}

function Host({ onRender }: { onRender: (handles: Handles) => void }) {
	const [, setTick] = useState(0)
	const [showing, setShowing] = useState(true)
	const presenter = usePresenter({
		deck,
		options: DEFAULT_SHOW_OPTIONS,
		editable: true,
		fullscreen: () => Promise.resolve(true),
		fullscreenActive: true
	})

	onRender({
		rerender: () => {
			setTick(tick => tick + 1)
		},
		setShowing,
		presenter
	})

	return (
		<>
			{showing ? (
				<DeckSlideShow
					store={store}
					deck={deck}
					from={{ index: 0 }}
					policy={{ link: { allow: () => true, open: () => undefined } }}
					onSlide={() => undefined}
					onEnd={() => undefined}
					controllerRef={presenter.attach}
					overlay={presenter.stageOverlay}
					onKey={presenter.stageProps.onKey}
					onPointer={presenter.stageProps.onPointer}
				/>
			) : null}
			{presenter.layer}
		</>
	)
}

afterEach(() => {
	cleanup()
	listeners.clear()
	mirrors.made = []
	mirrors.live = 0
	vi.restoreAllMocks()
})

function emitSlide(): void {
	const event: ShowEvent = { type: "slide", index: 0, slide: slideRef(10), step: 0, steps: 0 }

	for (const listener of listeners.get("slide") ?? []) listener(event)
}

describe("presenter wiring through the deck's stage", () => {
	it("keeps one set of show listeners however often the stage renders", () => {
		let handles: Handles | undefined

		render(
			<Host
				onRender={value => {
					handles = value
				}}
			/>
		)

		for (let k = 0; k < 20; k++)
			act(() => {
				handles?.rerender()
			})

		expect(listeners.get("slide")?.size ?? 0).toBe(1)
	})

	it("shows the audience's stage live in the presenter's current slide, one copy at a time, let go when the view closes", async () => {
		vi.spyOn(window, "open").mockReturnValue(null)
		let handles: Handles | undefined

		render(
			<Host
				onRender={value => {
					handles = value
				}}
			/>
		)
		expect(mirrors.made).toHaveLength(0)
		act(() => {
			handles?.presenter.openPresenter()
		})
		act(() => {
			emitSlide()
		})

		const pane = document.querySelector<HTMLElement>("[data-fo-show-mirror]")

		expect(pane?.getAttribute("role")).toBe("img")
		expect(pane?.getAttribute("aria-label")).toBe("Current slide")
		expect(mirrors.live).toBe(1)
		expect(pane?.contains(mirrors.made.at(-1) ?? null)).toBe(true)
		expect(mirrors.made.at(-1)?.hasAttribute("inert")).toBe(true)

		for (let k = 0; k < 5; k++)
			act(() => {
				handles?.rerender()
			})

		expect(mirrors.live).toBe(1)

		act(() => {
			handles?.setShowing(false)
		})
		await act(async () => {
			await Promise.resolve()
			await Promise.resolve()
		})
		expect(mirrors.live).toBe(0)
	})

	it("ends the presenter side when the stage goes away without an ended event", async () => {
		const close = vi.fn()

		vi.spyOn(window, "open").mockReturnValue({
			document: document.implementation.createHTMLDocument(""),
			closed: false,
			focus: vi.fn(),
			close,
			addEventListener: vi.fn(),
			removeEventListener: vi.fn()
		} as unknown as Window)
		let handles: Handles | undefined

		render(
			<Host
				onRender={value => {
					handles = value
				}}
			/>
		)
		act(() => {
			handles?.presenter.openPresenter()
		})
		act(() => {
			emitSlide()
		})
		act(() => {
			handles?.setShowing(false)
		})
		await act(async () => {
			await Promise.resolve()
			await Promise.resolve()
		})
		expect(close).toHaveBeenCalled()
		expect(listeners.get("slide")?.size ?? 0).toBe(0)
	})
})

describe("the presenter's next slide in the store", () => {
	const slides = Array.from({ length: 60 }, (_, index) => ({ ref: slideRef(100 + index), hidden: false }))
	const setPinned = vi.fn<(ref: unknown) => void>()

	function Page({ onShow }: { onShow: (show: DeckPresentation) => void }) {
		const focusSlide = useRef<HTMLElement | null>(null)
		const show = useDeckPresentation({
			store: { setWindow: () => undefined, setPinned } as unknown as PresentationStore,
			deck: { ...IDLE_PRESENTATION, status: "ready", slides },
			index: 0,
			go: () => undefined,
			focusSlide
		})

		onShow(show)

		return <>{show.layer}</>
	}

	function emit(event: ShowEvent): void {
		act(() => {
			for (const listener of [...(listeners.get(event.type) ?? [])]) listener(event)
		})
	}

	function mountShow(): () => DeckPresentation {
		let show: DeckPresentation | undefined

		setPinned.mockClear()
		render(
			<Page
				onShow={value => {
					show = value
				}}
			/>
		)

		return () => {
			if (show === undefined) throw new Error("no show")

			return show
		}
	}

	const slideEvent = (index: number, next: number | null, steps = 0): ShowEvent => ({
		type: "slide",
		index,
		slide: slideRef(100 + index),
		step: 0,
		steps,
		next
	})

	it("is kept while the presenter view shows, also while the slide still has animations, and let go when the show ends", () => {
		vi.spyOn(window, "open").mockReturnValue(null)

		const show = mountShow()

		act(() => {
			show().startPresenter({ index: 0 })
		})
		expect(setPinned).not.toHaveBeenCalled()
		emit(slideEvent(0, 39, 2))
		expect(setPinned).toHaveBeenLastCalledWith(slideRef(139))
		emit(slideEvent(39, 4))
		expect(setPinned).toHaveBeenLastCalledWith(slideRef(104))
		emit(slideEvent(4, null))
		expect(setPinned).toHaveBeenLastCalledWith(undefined)
		emit(slideEvent(39, 4))
		expect(setPinned).toHaveBeenLastCalledWith(slideRef(104))
		emit({ type: "ended" })
		expect(setPinned).toHaveBeenLastCalledWith(undefined)
	})

	it("is not asked for by a show without the presenter view", () => {
		const show = mountShow()

		act(() => {
			show().startShow()
		})
		emit(slideEvent(0, 39))
		expect(setPinned).not.toHaveBeenCalled()
	})
})

describe("the stage under the presenter view", () => {
	function Page({ onShow }: { onShow: (show: DeckPresentation) => void }) {
		const focusSlide = useRef<HTMLElement | null>(null)
		const show = useDeckPresentation({
			store: { setWindow: () => undefined, setPinned: () => undefined } as unknown as PresentationStore,
			deck,
			index: 0,
			go: () => undefined,
			focusSlide
		})

		onShow(show)

		return <>{show.layer}</>
	}

	function present(): void {
		let show: DeckPresentation | undefined

		render(
			<Page
				onShow={value => {
					show = value
				}}
			/>
		)
		act(() => {
			show?.startPresenter({ index: 0 })
		})
		act(() => {
			emitSlide()
		})
	}

	const stage = () => screen.getByTestId("stage")

	it("is inert while the view covers it in this window, and takes the keys once it is shown", () => {
		vi.spyOn(window, "open").mockReturnValue(null)
		present()

		expect(stage().closest("[inert]")).not.toBeNull()
		expect(screen.getByRole("region", { name: "Presenter view" }).closest("[inert]")).toBeNull()

		// The stage is focused only once it can take focus.
		const reachable: boolean[] = []

		stage().addEventListener("focus", () => {
			reachable.push(stage().closest("[inert]") === null)
		})

		const audience = screen.getByRole("button", { name: "Show slide show" })

		audience.focus()
		fireEvent.click(audience)
		expect(stage().closest("[inert]")).toBeNull()
		expect(document.activeElement).toBe(stage())
		expect(reachable).toEqual([true])
	})

	it("stays live beside a presenter window of its own", () => {
		vi.spyOn(window, "open").mockReturnValue({
			document: document.implementation.createHTMLDocument(""),
			closed: false,
			focus: vi.fn(),
			close: vi.fn(),
			addEventListener: vi.fn(),
			removeEventListener: vi.fn()
		} as unknown as Window)
		present()
		expect(stage().closest("[inert]")).toBeNull()
	})
})
