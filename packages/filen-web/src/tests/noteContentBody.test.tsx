// @vitest-environment jsdom

// The note body between a failed read and a note that cannot be rendered: neither takes the rest of the app with it,
// and both offer a way to try again.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { ReactNode } from "react"
import type { Note } from "@filen/sdk-rs"
import type { NoteEditorController } from "@/features/notes/hooks/useNoteEditor"
import { plainErrorDTO } from "@/lib/sdk/errors"
import "@/lib/i18n"

const { state, refetchQueries } = vi.hoisted(() => ({
	state: { throws: false } as { controller?: unknown; throws: boolean },
	refetchQueries: vi.fn(() => Promise.resolve())
}))

vi.mock("@/lib/log", () => ({ log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock("@/queries/client", () => ({ queryClient: { refetchQueries } }))
vi.mock("@/features/notes/hooks/useNoteEditor", () => ({ useNoteEditor: () => state.controller }))
vi.mock("@/features/notes/queries/noteContent", () => ({ noteContentQueryKey: (uuid: string) => ["notes", "content", { uuid }] }))
vi.mock("@/features/notes/components/markdownSplitPane", () => ({
	MarkdownSplitPane: ({ left, right }: { left: ReactNode; right: ReactNode }) => (
		<>
			{left}
			{right}
		</>
	)
}))
vi.mock("@/features/notes/components/noteTextCodeEditor", () => ({ NoteTextCodeEditor: () => <p data-testid="text-editor" /> }))
vi.mock("@/features/notes/components/noteMarkdownEditor", () => ({ NoteMarkdownEditor: () => null }))
vi.mock("@/features/notes/components/editor/richTextEditor", () => ({ RichTextEditor: () => <Rendered text="" /> }))
vi.mock("@/features/notes/components/editor/checklistEditor", () => ({ ChecklistEditor: () => null }))
vi.mock("@/features/notes/components/reader/checklistReader", () => ({ ChecklistReader: () => null }))
vi.mock("@/features/preview/components/codeMirrorSource", () => ({
	CodeMirrorSource: ({ text }: { text: string }) => <pre data-testid="source">{text}</pre>
}))

function Rendered({ text }: { text: string }) {
	if (state.throws) {
		throw new RangeError("Maximum call stack size exceeded")
	}

	return <p data-testid="rendered">{text}</p>
}

vi.mock("@/features/preview/components/markdownRenderer", () => ({ MarkdownRenderer: Rendered }))
vi.mock("@/features/notes/components/reader/richReader", () => ({
	RichReader: ({ content }: { content: string }) => <Rendered text={content} />
}))

const { NoteContentBody } = await import("@/features/notes/components/noteContentBody")

const UUID = "11111111-1111-1111-1111-111111111111"

function note(noteType: Note["noteType"]): Note {
	return { uuid: UUID, noteType, title: "shared", participants: [] } as unknown as Note
}

function controller(overrides: Partial<NoteEditorController>): NoteEditorController {
	return {
		status: "ready",
		fetchStatus: "idle",
		errorDto: undefined,
		seed: "text",
		remountKey: "key-1",
		readOnly: true,
		sizeReached: false,
		onChange: vi.fn(),
		...overrides
	}
}

function app(noteType: Note["noteType"]) {
	return (
		<>
			<nav>sidebar</nav>
			<NoteContentBody
				note={note(noteType)}
				currentUserId={1n}
			/>
		</>
	)
}

beforeEach(() => {
	state.throws = false
	vi.spyOn(console, "error").mockImplementation(() => undefined)
})

afterEach(cleanup)

describe("NoteContentBody with a note that cannot be rendered", () => {
	it("keeps the app and the source of a markdown note, and renders again on Try again", () => {
		state.controller = controller({})
		state.throws = true
		render(app("md"))

		expect(screen.getByText("sidebar")).toBeTruthy()
		expect(screen.getByTestId("source").textContent).toBe("text")
		expect(screen.getByRole("alert").textContent).toContain("This note couldn't be displayed.")

		state.throws = false
		fireEvent.click(screen.getByRole("button", { name: "Try again" }))

		expect(screen.queryByRole("alert")).toBeNull()
		expect(screen.getByTestId("rendered").textContent).toBe("text")
	})

	it("contains any other type too, until the note's content changes", () => {
		state.controller = controller({})
		state.throws = true

		const { rerender } = render(app("rich"))

		expect(screen.getByText("sidebar")).toBeTruthy()
		expect(screen.getByRole("alert")).toBeTruthy()

		state.throws = false
		state.controller = controller({ seed: "corrected", remountKey: "key-2" })
		rerender(app("rich"))

		expect(screen.queryByRole("alert")).toBeNull()
		expect(screen.getByTestId("rendered").textContent).toBe("corrected")
	})
})

describe("NoteContentBody with a note that another type can render", () => {
	it("renders it once the type is changed", () => {
		state.controller = controller({ readOnly: false })
		state.throws = true

		const { rerender } = render(app("rich"))

		expect(screen.getByRole("alert")).toBeTruthy()

		rerender(app("text"))

		expect(screen.queryByRole("alert")).toBeNull()
		expect(screen.getByTestId("text-editor")).toBeTruthy()
	})
})

describe("NoteContentBody with a note changed between text and code", () => {
	it("keeps the editor both types share, with what was typed in it", () => {
		state.controller = controller({ readOnly: false })

		const { rerender } = render(app("text"))
		const editor = screen.getByTestId("text-editor")

		rerender(app("code"))

		expect(screen.getByTestId("text-editor")).toBe(editor)

		rerender(app("rich"))

		expect(screen.queryByTestId("text-editor")).toBeNull()
	})
})

describe("NoteContentBody with a failed read", () => {
	it("says why and reads this note again on Try again", () => {
		state.controller = controller({ status: "error", errorDto: plainErrorDTO("Gateway down") })
		render(app("md"))

		expect(screen.getByRole("alert").textContent).toContain("Couldn't load note content")

		act(() => {
			screen.getByRole("button", { name: "Try again" }).click()
		})

		expect(refetchQueries).toHaveBeenCalledExactlyOnceWith({ queryKey: ["notes", "content", { uuid: UUID }], exact: true })
	})

	it("disables Try again while a read runs", () => {
		state.controller = controller({ status: "error", fetchStatus: "fetching" })
		render(app("md"))

		expect(screen.getByRole<HTMLButtonElement>("button", { name: "Try again" }).disabled).toBe(true)
	})

	it("offers no Try again for a note that cannot be decrypted", () => {
		state.controller = controller({ status: "undecryptable" })
		render(app("md"))

		expect(screen.queryByRole("button", { name: "Try again" })).toBeNull()
	})
})
