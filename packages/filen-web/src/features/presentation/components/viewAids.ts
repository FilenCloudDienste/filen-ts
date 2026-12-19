import { useSyncExternalStore } from "react"
import type { SlideGuide } from "@filen/office/core/presentation"
import type { OpenInfo } from "@filen/office/dom/presentation"
import type { PresentationStore } from "@filen/office/react/presentation"
import { returnRibbonFocus, takeRibbonOrigin, type RibbonOrigin } from "@/features/presentation/components/ribbon/ribbonDialogs"

// The slide view's aids shown in an open deck (View > Show, as PowerPoint's): the rulers, the gridlines and the
// drawing guides, and whether the Grid and Guides dialog is open. Kept per deck store, gone with it; the guides start
// as the file shows them (OpenInfo.showGuides).

export interface ViewAidsShown {
	readonly ruler: boolean
	readonly gridlines: boolean
	// undefined: as the file shows them.
	readonly guides: boolean | undefined
}

interface DeckViewAidsState {
	shown: ViewAidsShown
	dialogOpen: boolean
	origin: RibbonOrigin | undefined
	readonly listeners: Set<() => void>
}

const HIDDEN: ViewAidsShown = { ruler: false, gridlines: false, guides: undefined }
const states = new WeakMap<PresentationStore, DeckViewAidsState>()

function stateOf(store: PresentationStore): DeckViewAidsState {
	let state = states.get(store)

	if (state === undefined) {
		state = { shown: HIDDEN, dialogOpen: false, origin: undefined, listeners: new Set() }
		states.set(store, state)
	}

	return state
}

function changed(state: DeckViewAidsState): void {
	for (const listener of state.listeners) listener()
}

export function setViewAidsShown(store: PresentationStore, change: Partial<ViewAidsShown>): void {
	const state = stateOf(store)
	const next = { ...state.shown, ...change }

	if (next.ruler === state.shown.ruler && next.gridlines === state.shown.gridlines && next.guides === state.shown.guides) return

	state.shown = next
	changed(state)
}

export function setGridDialogOpen(store: PresentationStore, open: boolean): void {
	const state = stateOf(store)

	if (state.dialogOpen === open) return

	state.dialogOpen = open

	if (open) state.origin = takeRibbonOrigin()

	changed(state)

	if (!open && state.origin !== undefined) {
		returnRibbonFocus(state.origin, () => state.dialogOpen)
		state.origin = undefined
	}
}

function subscribe(store: PresentationStore): (listener: () => void) => () => void {
	return listener => {
		const state = stateOf(store)

		state.listeners.add(listener)

		return () => {
			state.listeners.delete(listener)
		}
	}
}

export function useViewAidsShown(store: PresentationStore): ViewAidsShown {
	return useSyncExternalStore(subscribe(store), () => stateOf(store).shown)
}

export function useGridDialogOpen(store: PresentationStore): boolean {
	return useSyncExternalStore(subscribe(store), () => stateOf(store).dialogOpen)
}

// What the canvas draws: the rulers, the gridlines and the drawing guides shown (none while hidden).
export interface ShownViewAids {
	readonly ruler: boolean
	readonly gridlines: boolean
	readonly guides: readonly SlideGuide[]
}

const NO_GUIDES: readonly SlideGuide[] = []

export function useShownViewAids(store: PresentationStore, info: OpenInfo | undefined): ShownViewAids {
	const shown = useViewAidsShown(store)
	const guidesShown = shown.guides ?? info?.showGuides ?? false

	return { ruler: shown.ruler, gridlines: shown.gridlines, guides: guidesShown ? (info?.guides ?? NO_GUIDES) : NO_GUIDES }
}
