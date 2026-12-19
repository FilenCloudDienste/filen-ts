// @vitest-environment happy-dom

import "@/tests/support/officeKeys"
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import i18n from "i18next"
import { slideRef, type DeckOp } from "@filen/office/core/presentation"
import type { CommandResult, OpenInfo } from "@filen/office/dom/presentation"
import type { PresentationDocument, PresentationStore } from "@filen/office/react/presentation"
import { OfficeRibbon } from "@/features/office/components/ribbon/officeRibbon"
import { slideShowGroups } from "@/features/presentation/components/ribbon/slideShow"
import {
	addShow,
	draftChanged,
	draftOf,
	draftProblem,
	draftShows,
	freeName,
	moveSlides,
	removeShow,
	updateShow
} from "@/features/presentation/components/slideshow/customShows.logic"
import { CustomShowsHost } from "@/features/presentation/components/slideshow/customShowsHost"
import { PresentationEditorContext, type PresentationEditorScope } from "@/features/presentation/hooks/usePresentationSession"
import "@/lib/i18n"

// Custom shows edited from the Slide Show tab (the draft's rules, and the dialog keeping them as one setCustomShows
// change), and Rehearse Timings offered in an editable deck.

vi.mock("@/lib/useElementSize", () => ({ useElementSize: () => ({ width: 2000, height: 40 }) }))
vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))

const SLIDES = [0, 1, 2, 3].map(n => ({ ref: slideRef(256 + n), hidden: n === 3 }))
const [ONE, TWO, THREE, FOUR] = SLIDES.map(slide => slide.ref) as [
	ReturnType<typeof slideRef>,
	ReturnType<typeof slideRef>,
	ReturnType<typeof slideRef>,
	ReturnType<typeof slideRef>
]

afterEach(() => {
	cleanup()
	vi.restoreAllMocks()
})

describe("custom shows draft", () => {
	it("adds, copies, renames and removes shows, a new one taking an id no show had", () => {
		let draft = draftOf([{ id: 7, name: "Short", slides: [TWO] }])
		const name = (number: number): string => `Custom show ${String(number)}`

		expect(freeName(draft, name)).toBe("Custom show 1")

		draft = addShow(draft, freeName(draft, name))
		draft = updateShow(draft, draft.selected ?? -1, { slides: [ONE, THREE, ONE] })
		draft = addShow(draft, "Copy of Short", draft.shows[0])
		draft = removeShow(draft, 0)

		expect(draftShows(draft)).toEqual([
			{ id: 8, name: "Custom show 1", slides: [ONE, THREE, ONE] },
			{ id: 9, name: "Copy of Short", slides: [TWO] }
		])
		expect(draftChanged(draftOf([{ id: 7, name: "Short", slides: [TWO] }]), [{ id: 7, name: "Short", slides: [TWO] }])).toBe(false)
	})

	it("names what keeps a draft from being saved", () => {
		const draft = draftOf([
			{ id: 0, name: "A", slides: [ONE] },
			{ id: 1, name: "B", slides: [ONE] }
		])

		expect(draftProblem(draft)).toBeUndefined()
		expect(draftProblem(updateShow(draft, 1, { name: " a " }))).toEqual({ key: 1, problem: "duplicate" })
		expect(draftProblem(updateShow(draft, 1, { name: "  " }))).toEqual({ key: 1, problem: "name" })
		expect(draftProblem(updateShow(draft, 0, { slides: [] }))).toEqual({ key: 0, problem: "empty" })
	})

	it("moves selected slides as a block that stops at either end", () => {
		const show = { key: 0, id: 0, name: "A", slides: [ONE, TWO, THREE, FOUR] }

		expect(moveSlides(show, new Set([1, 2]), -1)).toEqual({ slides: [TWO, THREE, ONE, FOUR], positions: new Set([0, 1]) })
		expect(moveSlides(show, new Set([0, 1]), -1).slides).toEqual(show.slides)
		expect(moveSlides(show, new Set([2]), 1)).toEqual({ slides: [ONE, TWO, FOUR, THREE], positions: new Set([3]) })
	})
})

function mount(editable: boolean): { readonly commands: DeckOp[]; readonly rehearsals: number[] } {
	const commands: DeckOp[] = []
	const rehearsals: number[] = []
	const store = {} as PresentationStore
	const info = {
		slides: SLIDES,
		size: { cx: 9144000, cy: 6858000 },
		customShows: [{ id: 3, name: "Short", slides: [TWO] }],
		editable
	} as unknown as OpenInfo
	const command = (op: DeckOp): Promise<CommandResult> => {
		commands.push(op)

		return Promise.resolve({ ok: true, revision: 1, dirty: true })
	}
	const scope = {
		editor: { store, current: 0, editable, command, document: { slides: SLIDES, info } },
		view: { startShowFrom: () => undefined, startRehearsal: () => rehearsals.push(1) }
	} as unknown as PresentationEditorScope

	render(
		<PresentationEditorContext value={scope}>
			<OfficeRibbon
				label="Ribbon"
				commandsLabel="Commands"
				tabs={[{ id: "slideShow", label: "Slide Show" }]}
				tab="slideShow"
				onTab={() => undefined}
				file={null}
				groups={slideShowGroups({ editable, phone: false, selection: new Set(), t: i18n.t.bind(i18n) })}
			/>
			<CustomShowsHost
				store={store}
				deck={{ slides: SLIDES, info } as unknown as PresentationDocument}
			/>
		</PresentationEditorContext>
	)

	return { commands, rehearsals }
}

function toolbar(): HTMLElement {
	return screen.getByRole("toolbar", { name: "Commands" })
}

function pick(select: HTMLElement, values: readonly string[]): void {
	for (const option of (select as HTMLSelectElement).options) option.selected = values.includes(option.value)

	fireEvent.change(select)
}

describe("custom shows and rehearsal from the Slide Show tab", () => {
	it("defines a new show from the deck's slides and keeps the shows as one change", async () => {
		const { commands } = mount(true)

		fireEvent.click(within(toolbar()).getByRole("button", { name: "Custom slide show" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Edit custom shows…" }))

		const dialog = await screen.findByRole("dialog", { name: "Custom shows" })

		fireEvent.click(within(dialog).getByRole("button", { name: "New" }))
		expect(within(dialog).getByLabelText<HTMLInputElement>("Show name").value).toBe("Custom show 1")
		expect(within(dialog).getByText("Add at least one slide to each custom show.")).toBeTruthy()

		const deckList = within(dialog).getByLabelText("Slides in presentation")

		expect([...(deckList as HTMLSelectElement).options].map(option => option.text)).toEqual([
			"Slide 1",
			"Slide 2",
			"Slide 3",
			"Slide 4 (hidden)"
		])

		pick(deckList, ["3", "0"])
		fireEvent.click(within(dialog).getByRole("button", { name: /^Add/u }))
		pick(within(dialog).getByLabelText("Slides in custom show"), ["1"])
		fireEvent.click(within(dialog).getByRole("button", { name: "Move up" }))
		fireEvent.change(within(dialog).getByLabelText("Show name"), { target: { value: "  Closing  " } })
		fireEvent.click(within(dialog).getByRole("button", { name: "Save" }))

		await waitFor(() => {
			expect(commands).toEqual([
				{
					family: "presentation",
					kind: "setCustomShows",
					shows: [
						{ id: 3, name: "Short", slides: [TWO] },
						{ id: 4, name: "Closing", slides: [FOUR, ONE] }
					]
				}
			])
		})
	})

	it("offers Rehearse timings and custom show editing only in an editable deck", async () => {
		const editable = mount(true)

		fireEvent.click(within(toolbar()).getByRole("button", { name: "Rehearse timings" }))
		expect(editable.rehearsals).toEqual([1])
		cleanup()

		mount(false)

		expect(within(toolbar()).queryByRole("button", { name: "Rehearse timings" })).toBeNull()
		fireEvent.click(within(toolbar()).getByRole("button", { name: "Custom slide show" }))
		expect(await screen.findByRole("menuitem", { name: "Short" })).toBeTruthy()
		expect(screen.queryByRole("menuitem", { name: "Edit custom shows…" })).toBeNull()
	})
})
