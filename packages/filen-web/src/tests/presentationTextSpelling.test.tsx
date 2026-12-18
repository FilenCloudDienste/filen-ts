// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react"
import { createTextEditing, type TextEditing } from "@filen/office/react/presentation"
import "@/lib/i18n"
import { TextSpellingContextMenu } from "@/features/presentation/components/textSpellingMenu"
import { usePresentationSpelling } from "@/features/presentation/hooks/usePresentationSpelling"

// Spelling in a deck's text bodies: the notes body's menu on a marked word, and the deck's checker and options from
// the Office proofing settings.

interface Settings {
	readonly settled: boolean
	readonly spellCheck: boolean
	readonly proofingLanguage: string | null
	readonly ignoreUppercase: boolean
	readonly ignoreWordsWithNumbers: boolean
	readonly ignoreAddresses: boolean
	readonly flagRepeatedWords: boolean
}

const settings = vi.hoisted((): { value: Settings } => ({
	value: {
		settled: true,
		spellCheck: true,
		proofingLanguage: "de-DE",
		ignoreUppercase: false,
		ignoreWordsWithNumbers: true,
		ignoreAddresses: true,
		flagRepeatedWords: false
	}
}))
const checker = vi.hoisted(() => ({ open: vi.fn<() => () => void>() }))

vi.mock("@/features/office/lib/officeSettings", () => ({ useOfficeSettings: () => settings.value }))
vi.mock("@/features/spellcheck/lib/spellcheck", () => ({
	documentSpellingChecker: checker,
	defaultSpellingLanguage: () => "en-US"
}))

afterEach(() => {
	cleanup()
	checker.open.mockReset()
	settings.value = { ...settings.value, settled: true, spellCheck: true, proofingLanguage: "de-DE" }
})

// A body being edited whose characters 1 to 5 are a marked word (a repeated one with `kind`); its box notes where a
// right click lands, as the editor's own listener does before the menu's.
function editBody(editing: TextEditing, kind: "spelling" | "repeated" = "spelling") {
	const issue = { from: 1, to: 5, kind, word: "word", language: "en-US", dictionary: "en_US" }
	const spelling = {
		spellingAt: (pos: number) => (pos >= issue.from && pos <= issue.to ? issue : undefined),
		suggestions: vi.fn(() => Promise.resolve(["ward", "wore"])),
		replaceWord: vi.fn(() => "tr"),
		ignoreAll: vi.fn(),
		addToDictionary: vi.fn(() => Promise.resolve(true))
	}
	const controller = {
		menuAt: undefined as { readonly event: Event; readonly pos: number; readonly readOnly: boolean } | undefined,
		spelling,
		state: {},
		dispatch: vi.fn(),
		subscribe: () => () => undefined
	}

	render(
		<TextSpellingContextMenu editing={editing}>
			<div
				contentEditable
				data-testid="body"
				onContextMenuCapture={event => {
					controller.menuAt = { event: event.nativeEvent, pos: event.clientX, readOnly: false }
				}}
			/>
		</TextSpellingContextMenu>
	)
	act(() => {
		editing.set(controller as unknown as Parameters<TextEditing["set"]>[0])
	})

	return { spelling, controller }
}

function rightClick(x: number): MouseEvent {
	const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: x, clientY: 10 })

	act(() => {
		screen.getByTestId("body").dispatchEvent(event)
	})

	return event
}

describe("the notes body's spelling menu", () => {
	it("offers a misspelled word's corrections, replacing it with the one chosen", async () => {
		const { spelling, controller } = editBody(createTextEditing())

		expect(rightClick(3).defaultPrevented).toBe(true)
		fireEvent.click(await screen.findByRole("menuitem", { name: "ward" }))
		expect(spelling.replaceWord).toHaveBeenCalledWith(controller.state, 3, "ward")
		expect(controller.dispatch).toHaveBeenCalledWith("tr")
	})

	it("adds a misspelled word to the dictionary", async () => {
		const { spelling } = editBody(createTextEditing())

		rightClick(2)
		fireEvent.click(await screen.findByRole("menuitem", { name: "Add to dictionary" }))
		expect(spelling.addToDictionary).toHaveBeenCalledWith(2)
	})

	it("offers a repeated word's Delete and Ignore", async () => {
		const { spelling } = editBody(createTextEditing(), "repeated")

		rightClick(4)
		fireEvent.click(await screen.findByRole("menuitem", { name: "Ignore" }))
		expect(spelling.ignoreAll).toHaveBeenCalledWith(4)
		expect(spelling.suggestions).not.toHaveBeenCalled()
	})

	it("keeps the browser's menu off a marked word and with no body open", () => {
		const editing = createTextEditing()

		editBody(editing)
		expect(rightClick(9).defaultPrevented).toBe(false)
		expect(screen.queryByRole("menu")).toBeNull()

		act(() => {
			editing.set(undefined)
		})
		expect(rightClick(3).defaultPrevented).toBe(false)
		expect(screen.queryByRole("menu")).toBeNull()
	})
})

describe("the deck's spelling", () => {
	it("carries the proofing settings and opens the checker while it is on", () => {
		const close = vi.fn()

		checker.open.mockReturnValue(close)

		const { result, rerender, unmount } = renderHook(() => usePresentationSpelling())
		const first = result.current

		expect(first?.checker).toBe(checker)
		expect(first?.options).toEqual({
			defaultLanguage: "de-DE",
			ignoreUppercase: false,
			ignoreWordsWithNumbers: true,
			ignoreAddresses: true,
			flagRepeated: false
		})
		expect(checker.open).toHaveBeenCalledTimes(1)

		// One scope for the deck, across renders.
		rerender()
		expect(result.current?.scope).toBe(first?.scope)
		expect(checker.open).toHaveBeenCalledTimes(1)

		unmount()
		expect(close).toHaveBeenCalledTimes(1)
	})

	it("falls back to the browser's language without a proofing language", () => {
		settings.value = { ...settings.value, proofingLanguage: null }

		const { result } = renderHook(() => usePresentationSpelling())

		expect(result.current?.options?.defaultLanguage).toBe("en-US")
	})

	it("is off, with no checker opened, while the settings are unread or spelling is off", () => {
		settings.value = { ...settings.value, settled: false }

		const unread = renderHook(() => usePresentationSpelling())

		expect(unread.result.current).toBeUndefined()

		settings.value = { ...settings.value, settled: true, spellCheck: false }

		const off = renderHook(() => usePresentationSpelling())

		expect(off.result.current).toBeUndefined()
		expect(checker.open).not.toHaveBeenCalled()
	})
})
