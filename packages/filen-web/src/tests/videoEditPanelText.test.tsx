// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest"
import { useState } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import "@/lib/i18n"
import { VideoEditPanel } from "@/features/preview/videoEdit/components/videoEditPanel"
import type { TextOverlay } from "@/features/preview/videoEdit/types"
import { recipeFor, sourceInfo } from "@/tests/support/videoEditRecipe"

// The Text tab: a box whose text was cleared still has a name, and an added text is typed over at once.

const noop = vi.fn()

function box(id: string, text: string): TextOverlay {
	return { id, text, startSec: 0, endSec: 1, x: 0.5, y: 0.5, size: 0.1, color: "#fff", background: false }
}

describe("VideoEditPanel text chips", () => {
	it("names a blank box and keeps the text of the others", () => {
		render(
			<VideoEditPanel
				idBase="panel"
				tab="text"
				recipe={recipeFor(60, { text: [box("a", "  "), box("b", "Hello")] })}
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

		expect(screen.getByRole("button", { name: "Empty text" })).toBeTruthy()
		expect(screen.getByRole("button", { name: "Hello" })).toBeTruthy()
	})
})

describe("VideoEditPanel added text", () => {
	function TextTab() {
		const [texts, setTexts] = useState([box("a", "First")])
		const [selected, setSelected] = useState<string | null>("a")

		return (
			<VideoEditPanel
				idBase="panel"
				tab="text"
				recipe={recipeFor(60, { text: texts })}
				info={sourceInfo()}
				unavailable={new Set()}
				hdrNote={false}
				selection={null}
				aspect="free"
				selectedText={selected}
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
				onAddText={() => {
					setTexts([...texts, box("b", "Text")])
					setSelected("b")
				}}
				onSelectText={setSelected}
			/>
		)
	}

	// Left on the button, what is typed next would run the editor's single-letter keys.
	it("gives its field the focus, its text selected", () => {
		render(<TextTab />)
		fireEvent.click(screen.getByRole("button", { name: "Add text" }))

		const field = document.activeElement

		expect(field).toBeInstanceOf(HTMLInputElement)
		expect((field as HTMLInputElement).value).toBe("Text")
		expect((field as HTMLInputElement).selectionStart).toBe(0)
		expect((field as HTMLInputElement).selectionEnd).toBe(4)
	})

	it("leaves the focus on a chip that selects a text", () => {
		render(<TextTab />)
		fireEvent.click(screen.getByRole("button", { name: "Add text" }))

		const chip = screen.getByRole("button", { name: "First" })

		chip.focus()
		fireEvent.click(chip)

		expect(document.activeElement).toBe(chip)
	})
})
