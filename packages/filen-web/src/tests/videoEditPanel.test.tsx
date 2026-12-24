// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@testing-library/react"
import { i18n } from "@/lib/i18n"
import { VideoEditPanel, type VideoEditTab } from "@/features/preview/videoEdit/components/videoEditPanel"
import type { TimeRange } from "@/features/preview/videoEdit/types"
import { recipeFor, sourceInfo } from "@/tests/support/videoEditRecipe"

// The panel's numbers and track languages follow the UI language: the speed chips and the gain read as the locale
// writes them, and a track's ISO code is named. Typed selection times stay inside the video.

const noop = vi.fn()

function renderPanel(tab: VideoEditTab, selection: TimeRange | null = null, onSelection: (range: TimeRange | null) => void = noop) {
	render(
		<VideoEditPanel
			idBase="panel"
			tab={tab}
			recipe={recipeFor(60, { audio: { mute: false, gainDb: 3.5, keepTracks: "first" } })}
			info={sourceInfo({
				audio: [
					{ number: 1, codec: "mp4a.40.2", channels: 2, language: "deu" },
					{ number: 2, codec: "mp4a.40.2", channels: 2, language: "zzz" }
				]
			})}
			unavailable={new Set()}
			hdrNote={false}
			selection={selection}
			aspect="free"
			selectedText={null}
			thumbnails={null}
			onTab={noop}
			onChange={noop}
			onTrim={noop}
			onSelection={onSelection}
			onRemoveSelection={noop}
			onRestore={noop}
			onAspect={noop}
			onTurn={noop}
			onFlip={noop}
			onResetCrop={noop}
			onAddText={noop}
			onSelectText={noop}
		/>
	)
}

afterEach(async () => {
	await act(() => i18n.changeLanguage("en"))
})

describe("VideoEditPanel in German", () => {
	it("writes the speed chips with the locale's decimal separator", async () => {
		await act(() => i18n.changeLanguage("de"))
		renderPanel("speed")

		expect(screen.getByText("0,25×")).toBeTruthy()
		expect(screen.queryByText("0.25×")).toBeNull()
	})

	it("writes the gain signed with one decimal, and names a track's language", async () => {
		await act(() => i18n.changeLanguage("de"))
		renderPanel("audio")

		expect(screen.getAllByText("+3,5 dB").length).toBeGreaterThan(0)
		expect(screen.getByText(/1 · Deutsch$/)).toBeTruthy()
		// A code nothing names stays as it was.
		expect(screen.getByText(/2 · zzz$/)).toBeTruthy()
	})
})

describe("VideoEditPanel's selection fields", () => {
	function commit(label: string, value: string): TimeRange | null | undefined {
		const onSelection = vi.fn<(range: TimeRange | null) => void>()

		renderPanel("trim", { start: 10, end: 20 }, onSelection)

		const field = screen.getByLabelText(label)

		fireEvent.change(field, { target: { value } })
		fireEvent.keyDown(field, { key: "Enter" })

		expect(onSelection).toHaveBeenCalledTimes(1)

		return onSelection.mock.calls[0]?.[0]
	}

	it("stops an In time short of the Out time", () => {
		const range = commit(i18n.t("previewVideoEditSelectionIn", { ns: "preview" }), "00:25")

		expect(range?.start).toBeCloseTo(19.9)
		expect(range?.end).toBe(20)
	})

	it("stops an Out time at the end of the video", () => {
		expect(commit(i18n.t("previewVideoEditSelectionOut", { ns: "preview" }), "99:00")).toEqual({ start: 10, end: 60 })
	})
})
