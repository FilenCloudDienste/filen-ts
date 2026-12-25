import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import {
	presentationActions,
	showKeyCommand,
	showOptionsOf,
	type PresentationActionActivator,
	type PresentationActionPolicy,
	type PresentationDocument,
	type PresentationJump,
	type PresentationMacroRequest,
	type PresentationStore,
	type ShowFrom
} from "@filen/office/react/presentation"
import { usePresenter } from "@/features/presentation/components/presenter/usePresenter"
import { DeckSlideShow } from "@/features/presentation/components/slideshow/deckSlideShow"
import { ShowWindowLayer } from "@/features/presentation/components/slideshow/showWindowLayer"
import { useTrustedLinkGate } from "@/lib/trustedLinks/useTrustedLinkGate"
import { isSafeAbsoluteHref } from "@/lib/safeUrl"
import { fullscreenSupported } from "@/lib/media/fullscreen"
import { MENU_ESCAPE_MS } from "@/lib/media/menuEscape"
import { log } from "@/lib/log"
import { useLatestRef } from "@/lib/useLatestRef"
import { SetUpShowHost } from "@/features/presentation/components/slideshow/setUpHost"
import { CustomShowsHost } from "@/features/presentation/components/slideshow/customShowsHost"
import { openNarration, useRehearsal } from "@/features/presentation/components/slideshow/rehearsal"
import { useChosenShowOptions } from "@/features/presentation/components/slideshow/showSettings"
import {
	focusByRibbonRule,
	ribbonFocusTarget,
	takeRibbonOrigin,
	type RibbonOrigin
} from "@/features/presentation/components/ribbon/ribbonDialogs"
import { usePresentationShowBindings } from "@/features/presentation/lib/keymap/show"
import { isMacPlatform } from "@/lib/keymap/kbd.logic"

// The deck's links, jumps and slide show, as the presentation viewer and editor share them: links on the slide are
// judged when clicked, a refused action says so for a moment, and the show runs over the whole page (in full screen
// where the browser allows it), with the presenter view when it is asked for. A show browsed by an individual runs in
// this window with its status bar instead, full screen only from its menu.

// How long the note about a refused action stays.
const REFUSED_NOTE_MS = 4000

// The ribbon command a show is started from (undefined: none, as for a key).
function showOrigin(): RibbonOrigin | undefined {
	const origin = takeRibbonOrigin()

	return origin.control === null && origin.popup === null ? undefined : origin
}

// Where focus goes when the show ends: the ribbon command that started it by the ribbon's rule, else the slide.
function endFocus(origin: RefObject<RibbonOrigin | undefined>, slide: RefObject<HTMLElement | null>): HTMLElement | null {
	return (origin.current === undefined ? null : ribbonFocusTarget(origin.current)) ?? slide.current
}

// The full-page show covers the deck and the preview around it: while it runs, all of that leaves the tab order and
// the accessibility tree. That is what comes before the show in the deck's root, and the siblings of every ancestor up
// to the dialog it opened in (a page without one keeps the rest of its body). What follows the show in the root (the
// presenter's same-window view) stays live. Elements already inert are left as they are.
function coverUnderShow(layer: HTMLElement | null): (() => void) | undefined {
	if (layer === null) return undefined

	const marked: Element[] = []
	const mark = (element: Element): void => {
		if (element.hasAttribute("inert")) return

		element.setAttribute("inert", "")
		marked.push(element)
	}

	for (let sibling = layer.previousElementSibling; sibling !== null; sibling = sibling.previousElementSibling) mark(sibling)

	for (
		let node = layer.parentElement;
		node?.parentElement != null && node.parentElement !== document.body && node.getAttribute("role") !== "dialog";
		node = node.parentElement
	) {
		for (const sibling of node.parentElement.children) if (sibling !== node) mark(sibling)
	}

	return () => {
		for (const element of marked) element.removeAttribute("inert")
	}
}

// A key the deck takes: React's from the deck's root, or the page's for one pressed elsewhere in the editor's layer.
export interface DeckKeyEvent {
	readonly key: string
	readonly code: string
	readonly shiftKey: boolean
	readonly ctrlKey: boolean
	readonly metaKey: boolean
	readonly altKey: boolean
	readonly repeat: boolean
	preventDefault(): void
	stopPropagation(): void
}

export interface DeckPresentation {
	readonly actions: PresentationActionActivator
	readonly showing: boolean
	// From the slide in view.
	readonly startShow: () => void
	// From a slide, or as a custom show (the Slide Show tab); the show's first slide without one.
	readonly startShowFrom: (from?: ShowFrom) => void
	// With the presenter view (its popup, or this window when the popup is blocked).
	readonly startPresenter: (from: ShowFrom) => void
	// Rehearse Timings: from the show's first slide, each slide timed, the timings offered to be kept when it ends (an
	// editable deck).
	readonly startRehearsal: () => void
	// Record Slide Show: a rehearsal that records narration slide by slide too, kept with the timings (a PresentationML
	// deck that can be edited; undefined otherwise).
	readonly startRecording: (() => void) | undefined
	// The note about a refused action, over the canvas or the show.
	readonly refusedNote: (over: "canvas" | "show") => ReactNode
	// The full-page show while it runs, the presenter's view and prompts, and the link gate's dialog.
	readonly layer: ReactNode
	// First on the deck's root keydown; true: the key was the show's and the page does nothing more with it. While the
	// show runs every key is (the show's layers take them; one that reaches the root goes no further); otherwise
	// F5 and Shift+F5 start it, from the first slide and from the slide in view, and never reload the page.
	readonly onKey: (event: DeckKeyEvent) => boolean
}

// The deck's links, jumps and slide show around the slide at `index`; `go` shows another slide (a negative index
// goes nowhere), `focusSlide` puts focus back on the slide when the show ends; `editable`: ink drawn in the show may
// be kept. `macro`: a click action that names a macro, where the host runs macros (in the editor and its show); false:
// the host did not take it (macros are not enabled), and it is a refused action; `macroLayer`: what a macro
// run shows over the show while one runs (its overlay and prompt); `macroEscape`: an Escape that left full screen, true
// when a macro run or its confirm took it.
export function useDeckPresentation({
	store,
	deck,
	index,
	go,
	focusSlide,
	editable = false,
	macro,
	macroLayer,
	macroEscape
}: {
	store: PresentationStore
	deck: PresentationDocument
	index: number
	go: (index: number) => void
	focusSlide: RefObject<HTMLElement | null>
	editable?: boolean
	macro?: (request: PresentationMacroRequest) => Promise<boolean>
	macroLayer?: ReactNode
	macroEscape?: () => boolean
}): DeckPresentation {
	const { t } = useTranslation("preview")
	const linkGate = useTrustedLinkGate()
	// The gate as of the last render, for the full-screen listener.
	const gate = useRef(linkGate)

	useEffect(() => {
		gate.current = linkGate
	})

	const takeMacroEscape = useLatestRef(macroEscape)
	// Where the running show started (`from` undefined: its first slide; undefined: none runs); `browse`: browsed by an
	// individual, in this window with its status bar (full screen only when asked from its menu).
	const [showing, setShowing] = useState<{ readonly from: ShowFrom | undefined; readonly browse: boolean } | undefined>(undefined)
	// The running show is browsed, for the full-screen listener: leaving full screen goes back to its window.
	const browsing = useRef(false)
	const chosen = useChosenShowOptions(store)
	const bindings = usePresentationShowBindings()
	const [fullscreenActive, setFullscreenActive] = useState(false)
	// Counts refused actions while their note is up (0: none shown).
	const [refusedAt, setRefusedAt] = useState(0)
	const enteredFullscreen = useRef(false)
	// The show menu is open, or when Escape last closed it.
	const showMenu = useRef<{ open: boolean; escapedAt: number }>({ open: false, escapedAt: -Infinity })
	const count = deck.slides.length

	// The slide shown before this one, for "last viewed" jumps.
	const [viewed, setViewed] = useState({ shown: index, last: 0 })

	if (viewed.shown !== index) {
		setViewed({ shown: index, last: viewed.shown })
	}

	const jump = (target: PresentationJump): void => {
		switch (target.kind) {
			case "internal":
				switch (target.jump) {
					case "next":
						go(index + 1)
						return
					case "previous":
						go(index - 1)
						return
					case "first":
						go(0)
						return
					case "last":
						go(count - 1)
						return
					case "lastViewed":
						go(viewed.last)
						return
					// Ending the show means nothing outside it.
					case "end":
						return
				}

				return
			case "slide": {
				const at = deck.slides.findIndex(slide => slide.ref === target.slide)

				// A deleted slide, still named by a locked shape of a layout or by an ODP master: the next one, as for the jumps a delete rewrites.
				go(at < 0 ? index + 1 : at)
				return
			}
			case "customShow": {
				const first = deck.info?.customShows.find(show => show.id === target.id)?.slides[0]

				if (first !== undefined) go(deck.slides.findIndex(slide => slide.ref === first))
			}
		}
	}

	// A refused action (a program, a macro, a local file) says so for a moment, in the viewer and in the show.
	useEffect(() => {
		if (refusedAt === 0) return

		const timer = setTimeout(() => {
			setRefusedAt(0)
		}, REFUSED_NOTE_MS)

		return () => {
			clearTimeout(timer)
		}
	}, [refusedAt])

	// The page's link policy; in the viewer and editor jumps move the slide in view, in the show the show moves.
	const policy: PresentationActionPolicy = {
		link: {
			allow: isSafeAbsoluteHref,
			open: href => {
				if (!linkGate.intercept(href)) window.open(href, "_blank", "noopener,noreferrer")
			}
		},
		refused: () => {
			setRefusedAt(at => at + 1)
		},
		...(macro === undefined
			? {}
			: {
					macro: (request: PresentationMacroRequest) => {
						void macro(request).then(taken => {
							if (!taken) setRefusedAt(at => at + 1)
						})
					}
				})
	}
	const actions = presentationActions({ ...policy, navigate: jump })

	// In the show it sits over the stage, which stacks itself at the top (presentation.css --fo-show-z).
	const refusedNote = (over: "canvas" | "show"): ReactNode =>
		refusedAt === 0 ? null : (
			<div
				role="status"
				className={`pointer-events-none absolute bottom-3 left-1/2 max-w-[90%] -translate-x-1/2 rounded-md bg-popover px-3 py-1.5 text-center text-xs text-popover-foreground shadow-md ${over === "show" ? "z-[2147483647]" : "z-10"}`}
			>
				{t("previewPptxRefusedAction")}
			</div>
		)

	// The whole page in full screen (inside a click's activation; menus and dialogs portal to the body); resolves
	// whether it is.
	const fullscreen = async (options?: FullscreenOptions): Promise<boolean> => {
		if (!fullscreenSupported() || document.fullscreenElement !== null) return document.fullscreenElement !== null

		enteredFullscreen.current = true

		try {
			await document.documentElement.requestFullscreen(options)

			return true
		} catch (error) {
			enteredFullscreen.current = false
			log.warn("presentation", "full screen refused", { error })

			return false
		}
	}

	// Ending the show closes the link confirmation it opened; a rehearsal offers its timings.
	const endShow = (): void => {
		setShowing(undefined)
		rehearsal.finish()
		browsing.current = false
		linkGate.cancel()

		if (enteredFullscreen.current && document.fullscreenElement !== null) void document.exitFullscreen().catch(() => undefined)

		enteredFullscreen.current = false
	}

	// The ribbon command that started the show (none for a key). When the show ends focus goes back to it by the
	// ribbon's rule, else to the slide.
	const origin = useRef<RibbonOrigin | undefined>(undefined)

	const presenter = usePresenter({
		deck,
		options: chosen ?? showOptionsOf(deck.info?.show),
		editable,
		fullscreen,
		fullscreenActive,
		canFullscreen: fullscreenSupported(),
		returnFocus: () => endFocus(origin, focusSlide)
	})
	// The presenter view previews the show's next slide, which a custom show, a loop or hidden slides may take from
	// outside the render window (asked for while the slide still has animations, to be there when they end).
	const upcoming = presenter.active && typeof presenter.position.next === "number" ? deck.slides[presenter.position.next]?.ref : undefined

	useEffect(() => {
		if (upcoming === undefined) return

		store.setPinned(upcoming)

		return () => {
			store.setPinned(undefined)
		}
	}, [store, upcoming])

	const rehearsal = useRehearsal({ deck, editable, returnFocus: () => endFocus(origin, focusSlide) })
	// The rehearsal as of the last render, for the full-screen listener.
	const finishRehearsal = useRef(rehearsal.finish)

	useEffect(() => {
		finishRehearsal.current = rehearsal.finish
	})

	// Counts Record clicks and show starts: a microphone answer arriving after a later one (or after the deck closed)
	// is stale, and its stream is released instead of recorded.
	const recordTicket = useRef(0)

	useEffect(
		() => () => {
			recordTicket.current++
		},
		[]
	)

	const startShowFrom = (from?: ShowFrom): void => {
		recordTicket.current++
		origin.current = showOrigin()
		// A menu left open by the last show (it ended under it) says nothing about this one.
		showMenu.current = { open: false, escapedAt: -Infinity }

		const browse = (chosen ?? showOptionsOf(deck.info?.show)).browse === true

		browsing.current = browse
		setShowing({ from, browse })

		if (!browse) void fullscreen()
	}

	// A rehearsal runs full screen whatever the show type, from the show's first slide.
	const startRehearsal = (): void => {
		recordTicket.current++
		origin.current = showOrigin()
		showMenu.current = { open: false, escapedAt: -Infinity }
		browsing.current = false
		rehearsal.begin()
		setShowing({ from: undefined, browse: false })
		void fullscreen()
	}

	// The microphone is asked for first (its prompt would end a full-screen show), then the rehearsal starts as
	// startRehearsal does; full screen is refused when the answer took longer than the click's activation lasts, and the
	// show then runs in the page.
	const startRecording = async (): Promise<void> => {
		const ticket = ++recordTicket.current
		const opened = await openNarration(() => {
			rehearsal.microphoneLost()
			toast.error(t("previewPptxShowRecordDenied"))
		})

		if (ticket !== recordTicket.current) {
			if (typeof opened !== "string") opened.discard()

			return
		}

		if (opened === "unsupported" || opened === "denied") {
			toast.error(t(opened === "unsupported" ? "previewPptxShowRecordUnsupported" : "previewPptxShowRecordDenied"))

			return
		}

		origin.current = showOrigin()
		showMenu.current = { open: false, escapedAt: -Infinity }
		browsing.current = false
		rehearsal.begin(opened)
		setShowing({ from: undefined, browse: false })
		void fullscreen()
	}

	// The browsed show's Full screen: in, or back to its window.
	const toggleFullscreen = (): void => {
		if (document.fullscreenElement === null) void fullscreen()
		else void document.exitFullscreen().catch(() => undefined)
	}

	const startPresenter = (from: ShowFrom): void => {
		recordTicket.current++
		// The popup spends the click's activation: the stage then offers Start slideshow, whose click goes full screen.
		origin.current = showOrigin()
		showMenu.current = { open: false, escapedAt: -Infinity }

		const where = presenter.openPresenter()

		// The presenter view runs the audience's show full screen, whatever the show type.
		browsing.current = false
		setShowing({ from, browse: false })

		if (where === "sameWindow") void fullscreen()
	}

	// Focus goes back once the show and the presenter view are gone and the slide is shown again (however
	// the show ended), unless the keep-ink prompt took it, which gives it back the same way. Without a ribbon command
	// it goes to the slide only from nowhere.
	const running = showing !== undefined || presenter.active
	const wasRunning = useRef(false)

	useEffect(() => {
		const ended = wasRunning.current && !running

		wasRunning.current = running

		if (!ended) return

		const settle = (): void => {
			const active = document.activeElement
			const from = origin.current
			const nowhere = active === null || active === document.body

			if (active?.closest('[role="alertdialog"]') != null) return

			if (from !== undefined && (nowhere || ribbonFocusTarget(from) !== null)) focusByRibbonRule(from, () => focusSlide.current)
			else if (nowhere) focusSlide.current?.focus({ preventScroll: true })
		}

		if (origin.current === undefined) {
			settle()

			return undefined
		}

		// A ribbon command started it: once full screen is left and the ribbon has fit the page again (two frames), as
		// it may have rendered its controls anew meanwhile.
		let frame = 0
		const later = (): void => {
			frame = requestAnimationFrame(() => {
				frame = requestAnimationFrame(settle)
			})
		}

		if (document.fullscreenElement === null) later()
		else document.addEventListener("fullscreenchange", later, { once: true })

		return () => {
			cancelAnimationFrame(frame)
			document.removeEventListener("fullscreenchange", later)
		}
	}, [running, focusSlide])

	// Escape in full screen is the browser's (Firefox and Safari never pass it on): leaving the full screen the show
	// entered ends the show too, unless a link confirmation, a macro run or its confirm, or the show menu was open over it:
	// that Escape closes the confirmation, the macro's message or the menu and the show goes on (the next Escape is the
	// stage's).
	useEffect(() => {
		const onChange = (): void => {
			setFullscreenActive(document.fullscreenElement !== null)

			if (document.fullscreenElement !== null) return

			if (!enteredFullscreen.current) return

			enteredFullscreen.current = false

			const menu = showMenu.current

			// A browsed show goes back to its window.
			if (gate.current.pending) gate.current.cancel()
			else if (takeMacroEscape.current?.() === true) return
			else if (!browsing.current && !menu.open && performance.now() - menu.escapedAt >= MENU_ESCAPE_MS) {
				setShowing(undefined)
				finishRehearsal.current()
			}
		}

		document.addEventListener("fullscreenchange", onChange)

		return () => {
			document.removeEventListener("fullscreenchange", onChange)
		}
	}, [takeMacroEscape])

	const onKey = (event: DeckKeyEvent): boolean => {
		if (showing !== undefined) {
			if (event.key !== "Tab") event.stopPropagation()

			return true
		}

		if (count === 0) return false

		const command = showKeyCommand(event, bindings, isMacPlatform())

		if (command !== "start" && command !== "startCurrent" && command !== "presenterView") return false

		// A held F5 starts the show once and never reloads the page on its repeats.
		event.preventDefault()
		event.stopPropagation()

		if (event.repeat) return true

		if (command === "presenterView") startPresenter({ index })
		else startShowFrom(command === "start" ? undefined : { index })

		return true
	}

	return {
		actions,
		showing: showing !== undefined,
		onKey,
		startShow: () => {
			startShowFrom({ index })
		},
		startShowFrom,
		startPresenter,
		startRehearsal,
		startRecording:
			editable && deck.info?.format === "pptx"
				? () => {
						void startRecording()
					}
				: undefined,
		refusedNote,
		layer: (
			<>
				{showing === undefined ? null : (
					<div
						ref={coverUnderShow}
						data-preview-surface
						data-macro-run-host
						inert={presenter.covering}
						className="fixed inset-0 z-50 bg-black"
						onClickCapture={presenter.stageProps.onClickCapture}
					>
						<ShowWindowLayer />
						<DeckSlideShow
							store={store}
							deck={deck}
							{...(showing.from === undefined ? {} : { from: showing.from })}
							policy={policy}
							onSlide={slide => {
								go(slide)
								store.setWindow(slide)
							}}
							onEnd={endShow}
							controllerRef={controller => {
								const detach = presenter.attach(controller)
								const off = controller === null ? undefined : rehearsal.attach(controller)

								return () => {
									off?.()
									detach?.()
								}
							}}
							rehearsing={rehearsal.rehearsing}
							overlay={presenter.stageOverlay}
							onKey={presenter.stageProps.onKey}
							onPointer={presenter.stageProps.onPointer}
							ink={presenter.ink}
							onMenu={state => {
								showMenu.current = {
									open: state === "open",
									escapedAt: state === "escaped" ? performance.now() : showMenu.current.escapedAt
								}
							}}
							{...(showing.browse
								? {
										browse: {
											fullscreen: fullscreenSupported() ? fullscreenActive : undefined,
											onFullscreen: toggleFullscreen
										}
									}
								: {})}
						/>
						{refusedNote("show")}
						{rehearsal.bar}
						{macroLayer}
					</div>
				)}
				{presenter.layer}
				{rehearsal.prompt}
				<SetUpShowHost
					store={store}
					deck={deck}
				/>
				<CustomShowsHost
					store={store}
					deck={deck}
				/>
				{linkGate.dialog}
			</>
		)
	}
}
