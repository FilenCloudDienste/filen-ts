// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi, type Mock } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { activeLibraryOverrides, emptyLibraryConfig, newSeriesId, withLibraryOverride, type LibraryConfigDoc } from "@filen/shared/videos"
import type { ConfigEdit } from "@/features/videos/lib/corrections.logic"
import "@/lib/i18n"

// The corrections dialog's own logic: what blocks a save and how it says so, a save that changes nothing writing
// nothing, a failed save keeping the dialog open, and the page following an item shown as another title now.

const { editLibraryConfig, toastError, config } = vi.hoisted(
	(): {
		editLibraryConfig: Mock<(edit: unknown) => Promise<unknown>>
		toastError: Mock
		config: { doc: LibraryConfigDoc | null }
	} => ({
		editLibraryConfig: vi.fn<(edit: unknown) => Promise<unknown>>(),
		toastError: vi.fn(),
		config: { doc: null }
	})
)

vi.mock("@/features/videos/queries/library", () => ({
	editLibraryConfig,
	useLibraryConfigQuery: () => ({ data: { account: "root", doc: config.doc ?? emptyLibraryConfig(), dirUuid: null } })
}))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => true }))
vi.mock("sonner", () => ({ toast: { error: toastError } }))

const { CorrectionsDialog } = await import("@/features/videos/components/detail/correctionsDialog")

type Subject = Parameters<typeof CorrectionsDialog>[0]["subject"]

const MOVIE: Subject = {
	key: "d:dir",
	original: { kind: "movie", title: "Heat", year: 1995, season: 0, episode: 0, episodeEnd: 0, seriesKey: "" },
	seriesId: "",
	mergeKey: "",
	autoMergedRoots: 1
}

const EPISODE: Subject = {
	...MOVIE,
	key: "s:ep",
	original: { ...MOVIE.original, kind: "episode", title: "Pilot", year: 0, season: 1, episode: 1, episodeEnd: 1, seriesKey: "d:own" }
}

type DialogProps = Partial<Pick<Parameters<typeof CorrectionsDialog>[0], "series" | "pageSeries">>

function renderDialog(subject: Subject = MOVIE, props: DialogProps = {}) {
	const onClose = vi.fn()
	const onMoved = vi.fn()

	render(
		<CorrectionsDialog
			subject={subject}
			series={[{ id: "show", title: "Show" }]}
			onClose={onClose}
			onMoved={onMoved}
			{...props}
		/>
	)

	return { onClose, onMoved }
}

function field(name: string): HTMLInputElement {
	return screen.getByRole<HTMLInputElement>("textbox", { name })
}

function type(name: string, value: string): void {
	fireEvent.change(field(name), { target: { value } })
}

// Picks a select's option as a mouse does.
function choose(option: HTMLElement): void {
	fireEvent.pointerDown(option, { pointerType: "mouse", button: 0 })
	fireEvent.mouseDown(option, { button: 0 })
	fireEvent.pointerUp(option, { pointerType: "mouse", button: 0 })
	fireEvent.mouseUp(option, { button: 0 })
	fireEvent.click(option)
}

async function showAs(kind: string): Promise<void> {
	fireEvent.click(screen.getByRole("combobox", { name: "Show as" }))
	choose(await screen.findByRole("option", { name: kind }))
	await waitFor(() => {
		expect(screen.getByRole("combobox", { name: "Show as" }).textContent).toContain(kind)
	})
}

function save(): void {
	fireEvent.click(screen.getByRole("button", { name: "Save" }))
}

afterEach(() => {
	cleanup()
	config.doc = null
})

describe("CorrectionsDialog", () => {
	it("says why an empty title can't be saved, tied to the field, and writes nothing", () => {
		const { onClose } = renderDialog()

		type("Title", "  ")
		save()

		const error = screen.getByText("Enter a title.")

		expect(field("Title").getAttribute("aria-invalid")).toBe("true")
		expect(field("Title").getAttribute("aria-describedby")).toBe(error.id)
		expect(error.id).not.toBe("")
		expect(editLibraryConfig).not.toHaveBeenCalled()
		expect(onClose).not.toHaveBeenCalled()
	})

	it("closes without a write when nothing changed", () => {
		const { onClose, onMoved } = renderDialog()

		save()

		expect(onClose).toHaveBeenCalledOnce()
		expect(onMoved).not.toHaveBeenCalled()
		expect(editLibraryConfig).not.toHaveBeenCalled()
	})

	it("stays open with the save available again when the save fails", async () => {
		editLibraryConfig.mockRejectedValueOnce(new Error("offline"))

		const { onClose } = renderDialog()

		type("Title", "Heat!")
		save()

		await waitFor(() => {
			expect(toastError).toHaveBeenCalledOnce()
		})
		await waitFor(() => {
			expect(screen.getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(false)
		})
		expect(editLibraryConfig).toHaveBeenCalledOnce()
		expect(onClose).not.toHaveBeenCalled()
	})

	it("ties the missing season and episode error to all three number fields", async () => {
		renderDialog()

		await showAs("Episode")
		save()

		const error = screen.getByText("An episode needs its season and episode number.")

		expect(error.id).not.toBe("")

		for (const name of ["Season", "Episode", "Last episode (optional, for a multi-episode file)"]) {
			expect(field(name).getAttribute("aria-describedby")).toBe(error.id)
		}

		expect(editLibraryConfig).not.toHaveBeenCalled()
	})

	it("follows a movie turned into an episode of a new series, a hidden bad year not blocking it", async () => {
		editLibraryConfig.mockResolvedValueOnce({})

		const { onClose, onMoved } = renderDialog()

		type("Year", "19")
		await showAs("Episode")
		expect(screen.queryByRole("textbox", { name: "Year" })).toBeNull()
		type("Season", "1")
		type("Episode", "2")
		save()

		await waitFor(() => {
			expect(onMoved).toHaveBeenCalledExactlyOnceWith(newSeriesId("dir"))
		})
		expect(editLibraryConfig).toHaveBeenCalledOnce()
		expect(onClose).toHaveBeenCalledOnce()
	})

	it("merges a show made of season packs under every pack's key", async () => {
		editLibraryConfig.mockReset()
		editLibraryConfig.mockResolvedValueOnce({})
		renderDialog({
			...MOVIE,
			key: "d:p1",
			keys: ["d:p1", "d:p2"],
			original: { ...MOVIE.original, kind: "series" },
			seriesId: "p1"
		})

		fireEvent.click(screen.getByRole("combobox", { name: "Merge into another series" }))
		choose(await screen.findByRole("option", { name: "Show" }))
		fireEvent.click(await screen.findByRole("button", { name: "Merge" }))

		await waitFor(() => {
			expect(editLibraryConfig).toHaveBeenCalledOnce()
		})

		const edit = editLibraryConfig.mock.calls[0]?.[0] as ConfigEdit

		expect(activeLibraryOverrides(edit(emptyLibraryConfig(), { t: 1, d: "w" }))).toEqual({
			"d:p1": { mergeInto: "d:show" },
			"d:p2": { mergeInto: "d:show" }
		})
	})

	it("names the series an episode is shown in when its own was merged into it, and stores nothing for picking it", async () => {
		editLibraryConfig.mockReset()

		const { onClose } = renderDialog(EPISODE, {
			series: [
				{ id: "show", title: "Show" },
				{ id: "other", title: "Other" }
			],
			pageSeries: { id: "show", title: "Show" }
		})
		const combobox = () => screen.getByRole("combobox", { name: "Series" })

		expect(combobox().textContent).toContain("Show")
		fireEvent.click(combobox())
		expect((await screen.findAllByRole("option")).map(option => option.textContent)).toEqual(["Show", "Other"])
		choose(screen.getByRole("option", { name: "Other" }))
		await waitFor(() => {
			expect(combobox().textContent).toContain("Other")
		})
		fireEvent.click(combobox())
		choose(await screen.findByRole("option", { name: "Show" }))
		await waitFor(() => {
			expect(combobox().textContent).toContain("Show")
		})
		save()

		expect(onClose).toHaveBeenCalledOnce()
		expect(editLibraryConfig).not.toHaveBeenCalled()
	})

	it("names a hidden show for its episode, listed once", async () => {
		renderDialog(EPISODE, { pageSeries: { id: "own", title: "Own" } })

		const combobox = screen.getByRole("combobox", { name: "Series" })

		expect(combobox.textContent).toContain("Own")
		fireEvent.click(combobox)
		expect((await screen.findAllByRole("option")).map(option => option.textContent)).toEqual(["Own", "Show"])
	})

	it("asks for the series of an episode shown as a movie whose own isn't listed, once the list is there", async () => {
		config.doc = withLibraryOverride({
			doc: emptyLibraryConfig(),
			key: "s:ep",
			override: { kind: "movie" },
			stamp: { t: 1, d: "w" },
			at: 1
		})
		renderDialog(EPISODE)
		await showAs("Episode")
		expect(screen.getByRole("combobox", { name: "Series" }).textContent).toContain("Choose a series")
		cleanup()

		renderDialog(EPISODE, { series: null })
		await showAs("Episode")
		expect(screen.getByRole("combobox", { name: "Series" }).textContent).not.toContain("Choose a series")
	})

	it("follows a reset title to the id it has now, and an episode to its series", async () => {
		const stored = (key: string) =>
			withLibraryOverride({ doc: emptyLibraryConfig(), key, override: { title: "Fixed" }, stamp: { t: 1, d: "w" }, at: 1 })

		editLibraryConfig.mockResolvedValue({})
		config.doc = stored("s:old")

		const title = renderDialog({ ...MOVIE, key: "s:old", original: { ...MOVIE.original, id: "new" } })

		fireEvent.click(screen.getByRole("button", { name: "Reset corrections" }))
		await waitFor(() => {
			expect(title.onMoved).toHaveBeenCalledExactlyOnceWith("new")
		})
		cleanup()
		config.doc = stored("s:ep")

		const episode = renderDialog({
			...MOVIE,
			key: "s:ep",
			original: { ...MOVIE.original, kind: "episode", year: 0, season: 1, episode: 1, episodeEnd: 1, seriesKey: "d:show" }
		})

		fireEvent.click(screen.getByRole("button", { name: "Reset corrections" }))
		await waitFor(() => {
			expect(episode.onMoved).toHaveBeenCalledExactlyOnceWith("show")
		})
	})
})
