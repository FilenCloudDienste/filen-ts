// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { activeLibraryOverrides, emptyLibraryConfig, newSeriesId, type CorrectionOriginal } from "@filen/shared/videos"
import type { ConfigEdit } from "@/features/videos/lib/corrections.logic"
import type { SetAsSource } from "@/features/videos/lib/setAs.logic"
import "@/lib/i18n"

// Which show Set as › Show… offers and starts with: a new one only when a selected title can start it.

const { editLibraryConfig, catalog } = vi.hoisted(
	(): {
		editLibraryConfig: Mock<(edit: unknown) => Promise<unknown>>
		catalog: { series: { id: string; title: string }[] | undefined }
	} => ({
		editLibraryConfig: vi.fn<(edit: unknown) => Promise<unknown>>(),
		catalog: { series: undefined }
	})
)

vi.mock("@/features/videos/queries/library", () => ({
	editLibraryConfig,
	useLibraryConfigQuery: () => ({ data: undefined }),
	useVideoTitleDetailQuery: () => ({ data: undefined })
}))
vi.mock("@/features/videos/queries/catalog", () => ({ useCatalogSeriesQuery: () => ({ data: catalog.series }) }))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => true }))

const { SetAsShowDialog } = await import("@/features/videos/components/setAsShowDialog")

function source(id: string, fileName: string, original: Pick<CorrectionOriginal, "kind"> & Partial<CorrectionOriginal>): SetAsSource {
	return {
		id,
		title: id,
		fileName,
		subject: {
			key: `s:${id}`,
			original: { title: id, year: 0, season: 0, episode: 0, episodeEnd: 0, seriesKey: "", ...original },
			seriesId: "",
			mergeKey: "",
			autoMergedRoots: 1
		}
	}
}

const MOVIE = source("clip", "Clip.mkv", { kind: "movie" })
// Read as an episode of Andor, shown as a movie by hand.
const EPISODE = source("ep", "Rogue S01E02.mkv", { kind: "episode", season: 1, episode: 2, episodeEnd: 2, seriesKey: "d:andor" })

const ANDOR = { id: "andor", title: "Andor" }
const LOST = { id: "lost", title: "Lost" }

function renderDialog(...sources: SetAsSource[]) {
	const onClose = vi.fn()
	const onSaved = vi.fn()
	const dialog = (
		<SetAsShowDialog
			sources={sources}
			onClose={onClose}
			onSaved={onSaved}
		/>
	)
	const { rerender } = render(dialog)

	return {
		onSaved,
		rerender: () => {
			rerender(
				<SetAsShowDialog
					sources={sources}
					onClose={onClose}
					onSaved={onSaved}
				/>
			)
		}
	}
}

const seriesSelect = () => screen.getByRole("combobox", { name: "Series" })
const nameField = () => screen.queryByRole("textbox", { name: "Show name" })
const saveButton = () => screen.getByRole<HTMLButtonElement>("button", { name: "Set as episodes" })

async function options(): Promise<string[]> {
	fireEvent.click(seriesSelect())

	return (await screen.findAllByRole("option")).map(option => option.textContent)
}

// Picks a select's option as a mouse does.
function choose(option: HTMLElement): void {
	fireEvent.pointerDown(option, { pointerType: "mouse", button: 0 })
	fireEvent.mouseDown(option, { button: 0 })
	fireEvent.pointerUp(option, { pointerType: "mouse", button: 0 })
	fireEvent.mouseUp(option, { button: 0 })
	fireEvent.click(option)
}

function savedOverrides() {
	const edit = editLibraryConfig.mock.calls[0]?.[0] as ConfigEdit

	return activeLibraryOverrides(edit(emptyLibraryConfig(), { t: 1, d: "w" }))
}

beforeEach(() => {
	editLibraryConfig.mockReset()
	editLibraryConfig.mockResolvedValue({})
	catalog.series = [ANDOR, LOST]
})

afterEach(cleanup)

describe("SetAsShowDialog", () => {
	it("offers a new show, started by the first title that can, for a selection with one", async () => {
		const { onSaved } = renderDialog(EPISODE, MOVIE)

		expect(nameField()).not.toBeNull()
		fireEvent.click(saveButton())

		await waitFor(() => {
			expect(onSaved).toHaveBeenCalledExactlyOnceWith(newSeriesId("clip"))
		})
		expect(savedOverrides()).toMatchObject({ "s:ep": { mergeInto: `d:${newSeriesId("clip")}` } })
		expect(savedOverrides()["s:clip"]).not.toHaveProperty("mergeInto")
	})

	it("offers no new show for titles that all came from one, and starts on that one", async () => {
		const { onSaved } = renderDialog(EPISODE)

		expect(seriesSelect().textContent).toContain("Andor")
		expect(nameField()).toBeNull()
		expect(await options()).toEqual(["Andor", "Lost"])
		choose(screen.getByRole("option", { name: "Lost" }))
		await waitFor(() => {
			expect(seriesSelect().textContent).toContain("Lost")
		})
		fireEvent.click(saveButton())

		await waitFor(() => {
			expect(onSaved).toHaveBeenCalledExactlyOnceWith("lost")
		})
		expect(savedOverrides()).toEqual({ "s:ep": { mergeInto: "d:lost" } })
	})

	it("starts on the show of the guessed name rather than the original one", () => {
		catalog.series = [ANDOR, { id: "rogue", title: "rogue" }]
		renderDialog(EPISODE)

		expect(seriesSelect().textContent).toContain("rogue")
	})

	it("asks for a show, with nothing to save, when the original one isn't listed", async () => {
		catalog.series = [LOST]
		renderDialog(EPISODE)

		expect(seriesSelect().textContent).toContain("Choose a series")
		expect(saveButton().disabled).toBe(true)
		expect(await options()).toEqual(["Choose a series", "Lost"])
		choose(screen.getByRole("option", { name: "Lost" }))
		await waitFor(() => {
			expect(saveButton().disabled).toBe(false)
		})
	})

	it("can't be saved while the shows load or when there are none", () => {
		catalog.series = undefined

		const { rerender } = renderDialog(EPISODE)

		expect(seriesSelect().textContent).toContain("Choose a series")
		expect(saveButton().disabled).toBe(true)

		const form = document.querySelector("form")

		if (form !== null) {
			fireEvent.submit(form)
		}

		expect(editLibraryConfig).not.toHaveBeenCalled()

		catalog.series = []
		rerender()
		expect(saveButton().disabled).toBe(true)

		catalog.series = [ANDOR]
		rerender()
		expect(seriesSelect().textContent).toContain("Andor")
		expect(saveButton().disabled).toBe(false)
	})
})
