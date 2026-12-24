// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, screen } from "@testing-library/react"
import { UNBOUND_COMBO } from "@filen/shared/keymap"
import "@/lib/i18n"
import { recipeFor, sourceInfo } from "@/tests/support/videoEditRecipe"

// The Trim tab's hint names the keys that mark a selection as the user has them.

vi.mock("@/lib/storage/adapter", () => ({ kvGetJson: () => Promise.resolve(null), kvSetJson: () => Promise.resolve() }))

const { registerAllActions } = await import("@/lib/keymap/actions")
const { keymapOverridesLoaded, updateOverrides } = await import("@/lib/keymap/registry")
const { VideoEditPanel } = await import("@/features/preview/videoEdit/components/videoEditPanel")

registerAllActions()
await keymapOverridesLoaded()

const noop = vi.fn()
const NO_KEYS = "Drag across the timeline to select a section."

function renderTrim(): void {
	render(
		<VideoEditPanel
			idBase="panel"
			tab="trim"
			recipe={recipeFor(60)}
			info={sourceInfo()}
			unavailable={new Set()}
			hdrNote={false}
			selection={null}
			aspect="free"
			selectedText={null}
			thumbnails={null}
			onTab={noop}
			onChange={noop}
			onTrim={noop}
			onSelection={noop}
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
	cleanup()
	await updateOverrides({ "preview.videoSetIn": null, "preview.videoSetOut": null }, true)
})

describe("the video editor's selection hint", () => {
	it("names the keys in effect", async () => {
		renderTrim()
		expect(screen.getByText("Drag across the timeline, or mark the start and end with I and O, to select a section.")).toBeTruthy()

		await act(() => updateOverrides({ "preview.videoSetIn": "b", "preview.videoSetOut": "n" }))
		expect(screen.getByText("Drag across the timeline, or mark the start and end with B and N, to select a section.")).toBeTruthy()
	})

	it("names none while single keys are off or either action has no key", async () => {
		await updateOverrides({}, false)
		renderTrim()
		expect(screen.getByText(NO_KEYS)).toBeTruthy()

		await act(() => updateOverrides({ "preview.videoSetOut": UNBOUND_COMBO }, true))
		expect(screen.getByText(NO_KEYS)).toBeTruthy()
	})
})
