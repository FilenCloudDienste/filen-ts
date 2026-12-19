import type { CustomShow, SlideRef } from "@filen/office/core/presentation"

// The Custom Shows dialog's draft: the deck's custom shows as edited (named subsets of its slides, in their own order,
// a slide possibly more than once), written back as one change. A new show takes an id no show had when the dialog
// opened, so a link to a removed show never reaches the new one.

export interface DraftShow {
	// Stable for the dialog's lists; a show from the deck keeps its id.
	readonly key: number
	readonly id: number | undefined
	readonly name: string
	readonly slides: readonly SlideRef[]
}

export interface CustomShowsDraft {
	readonly shows: readonly DraftShow[]
	readonly selected: number | undefined
	// The ids the deck's shows had when the dialog opened.
	readonly taken: readonly number[]
	readonly nextKey: number
}

export function draftOf(shows: readonly CustomShow[]): CustomShowsDraft {
	return {
		shows: shows.map((show, index) => ({ key: index, id: show.id, name: show.name, slides: show.slides })),
		selected: shows.length === 0 ? undefined : 0,
		taken: shows.map(show => show.id),
		nextKey: shows.length
	}
}

export function selectedShow(draft: CustomShowsDraft): DraftShow | undefined {
	return draft.shows.find(show => show.key === draft.selected)
}

// The first "<base> n" no show is named (case aside).
export function freeName(draft: CustomShowsDraft, base: (number: number) => string): string {
	const names = new Set(draft.shows.map(show => show.name.trim().toLowerCase()))

	for (let number = 1; ; number++) {
		const name = base(number)

		if (!names.has(name.toLowerCase())) return name
	}
}

// A new show (empty, or a copy of `from`'s slides) after the others, selected.
export function addShow(draft: CustomShowsDraft, name: string, from?: DraftShow): CustomShowsDraft {
	const key = draft.nextKey

	return {
		...draft,
		shows: [...draft.shows, { key, id: undefined, name, slides: from?.slides ?? [] }],
		selected: key,
		nextKey: key + 1
	}
}

export function removeShow(draft: CustomShowsDraft, key: number): CustomShowsDraft {
	const index = draft.shows.findIndex(show => show.key === key)
	const shows = draft.shows.filter(show => show.key !== key)

	return { ...draft, shows, selected: shows[Math.min(index, shows.length - 1)]?.key }
}

export function updateShow(draft: CustomShowsDraft, key: number, patch: Partial<Pick<DraftShow, "name" | "slides">>): CustomShowsDraft {
	return { ...draft, shows: draft.shows.map(show => (show.key === key ? { ...show, ...patch } : show)) }
}

// `slides` (deck order) added after the show's slides.
export function addSlides(show: DraftShow, slides: readonly SlideRef[]): readonly SlideRef[] {
	return [...show.slides, ...slides]
}

// The show's slides without those at `positions`.
export function removeSlides(show: DraftShow, positions: ReadonlySet<number>): readonly SlideRef[] {
	return show.slides.filter((_, index) => !positions.has(index))
}

// The slides at `positions` moved one place up (-1) or down (1), as a block that stops at either end; the positions
// they are at after.
export function moveSlides(
	show: DraftShow,
	positions: ReadonlySet<number>,
	by: -1 | 1
): { readonly slides: readonly SlideRef[]; readonly positions: ReadonlySet<number> } {
	const slides = [...show.slides]
	const sorted = [...positions].filter(index => index >= 0 && index < slides.length).sort((a, b) => (by < 0 ? a - b : b - a))

	if (sorted.length === 0 || (by < 0 ? sorted[0] === 0 : sorted[0] === slides.length - 1)) return { slides: show.slides, positions }

	const moved = new Set<number>()

	for (const index of sorted) {
		const target = index + by
		const here = slides[index]
		const there = slides[target]

		if (here === undefined || there === undefined) continue

		slides[target] = here
		slides[index] = there
		moved.add(target)
	}

	return { slides, positions: moved }
}

export type DraftProblem = "name" | "duplicate" | "empty"

// Why the draft cannot be kept: a show without a name, two by one name (case aside), or a show without slides.
export function draftProblem(draft: CustomShowsDraft): { readonly key: number; readonly problem: DraftProblem } | undefined {
	const names = new Set<string>()

	for (const show of draft.shows) {
		const name = show.name.trim().toLowerCase()

		if (name === "") return { key: show.key, problem: "name" }
		if (names.has(name)) return { key: show.key, problem: "duplicate" }
		if (show.slides.length === 0) return { key: show.key, problem: "empty" }

		names.add(name)
	}

	return undefined
}

// The shows to keep: names trimmed, a new show given an id after every one the deck had and the draft holds.
export function draftShows(draft: CustomShowsDraft): CustomShow[] {
	let next = Math.max(-1, ...draft.taken, ...draft.shows.map(show => show.id ?? -1)) + 1

	return draft.shows.map(show => ({ name: show.name.trim(), id: show.id ?? next++, slides: [...show.slides] }))
}

// Whether keeping the draft changes the deck's shows.
export function draftChanged(draft: CustomShowsDraft, shows: readonly CustomShow[]): boolean {
	const kept = draftShows(draft)

	return (
		kept.length !== shows.length ||
		kept.some((show, index) => {
			const before = shows[index]

			return (
				before === undefined ||
				before.id !== show.id ||
				before.name !== show.name ||
				before.slides.length !== show.slides.length ||
				before.slides.some((ref, at) => show.slides[at] !== ref)
			)
		})
	)
}
