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
	// The show as the deck had it when the dialog opened; absent for a new show.
	readonly original?: CustomShow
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
		shows: shows.map((show, index) => ({ key: index, id: show.id, name: show.name, slides: show.slides, original: show })),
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

function nameEdited(show: DraftShow): boolean {
	return show.original === undefined || show.name !== show.original.name
}

function slidesEdited(show: DraftShow): boolean {
	const before = show.original?.slides

	return before === undefined || before.length !== show.slides.length || before.some((ref, index) => show.slides[index] !== ref)
}

// The name kept: a show's own name from the file as it is until edited, an edited or new one trimmed.
function keptName(show: DraftShow): string {
	return nameEdited(show) ? show.name.trim() : show.name
}

export type DraftProblem = "name" | "duplicate" | "empty"

export interface DraftProblemAt {
	readonly key: number
	readonly name: string
	readonly problem: DraftProblem
}

// Why the draft cannot be kept, the selected show's problem first: a show without a name, a name edited into another
// show's (case aside), or slides edited down to none. What a show from the file holds untouched (no slides, a name
// another differs from only by case) is the file's own and stays as it is.
export function draftProblem(draft: CustomShowsDraft): DraftProblemAt | undefined {
	const counts = new Map<string, number>()

	for (const show of draft.shows) {
		const name = show.name.trim().toLowerCase()

		counts.set(name, (counts.get(name) ?? 0) + 1)
	}

	const problemOf = (show: DraftShow): DraftProblemAt | undefined => {
		const name = keptName(show)
		const folded = name.trim().toLowerCase()
		const problem: DraftProblem | undefined =
			folded === ""
				? "name"
				: nameEdited(show) && (counts.get(folded) ?? 0) > 1
					? "duplicate"
					: show.slides.length === 0 && slidesEdited(show)
						? "empty"
						: undefined

		return problem === undefined ? undefined : { key: show.key, name, problem }
	}
	const selected = selectedShow(draft)
	const first = selected === undefined ? undefined : problemOf(selected)

	if (first !== undefined) return first

	for (const show of draft.shows) {
		const problem = show === selected ? undefined : problemOf(show)

		if (problem !== undefined) return problem
	}

	return undefined
}

// The shows to keep: edited and new names trimmed, a new show given an id after every one the deck had and the draft
// holds.
export function draftShows(draft: CustomShowsDraft): CustomShow[] {
	let next = Math.max(-1, ...draft.taken, ...draft.shows.map(show => show.id ?? -1)) + 1

	return draft.shows.map(show => ({ name: keptName(show), id: show.id ?? next++, slides: [...show.slides] }))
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
