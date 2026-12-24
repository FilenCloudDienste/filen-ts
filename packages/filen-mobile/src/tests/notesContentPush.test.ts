import { vi, describe, it, expect, beforeEach } from "vitest"

const { sdk, patchNote } = vi.hoisted(() => ({
	sdk: {
		setNoteContent: vi.fn(),
		setNoteType: vi.fn()
	},
	patchNote: vi.fn()
}))

vi.mock("@/lib/auth", () => ({
	default: {
		getSdkClients: async () => ({ authedSdkClient: sdk })
	}
}))

vi.mock("@/features/notes/queries/useNotesQuery", () => ({
	notesQueryPatch: patchNote
}))

vi.mock("@/features/notes/queries/useNoteContent.query", () => ({
	noteContentQueryUpdate: vi.fn()
}))

vi.mock("@filen/sdk-rs", () => ({
	NoteType: {
		Text: 0,
		Md: 1,
		Code: 2,
		Rich: 3,
		Checklist: 4
	}
}))

import { NoteType } from "@filen/sdk-rs"
import { setContent, setType } from "@/features/notes/notesContent"
import { makeNote } from "@/tests/fixtures/notes"
import { type Note } from "@/types"

// What the listed row `live` becomes.
function patched(live: Note): Note {
	return patchNote.mock.calls.reduce<Note>((note, [, patch]) => ({ ...note, ...patch(note) }), live)
}

beforeEach(() => {
	vi.clearAllMocks()
	sdk.setNoteContent.mockImplementation(async (note: Note, _content: string, preview: string) => ({
		...note,
		preview,
		editedTimestamp: 20n
	}))
	sdk.setNoteType.mockImplementation(async (note: Note, noteType: NoteType) => ({ ...note, noteType, editedTimestamp: 20n }))
})

describe("setContent with the type the content was written under", () => {
	it.each([
		[NoteType.Text, NoteType.Md],
		[NoteType.Md, NoteType.Code],
		[NoteType.Code, NoteType.Text],
		[NoteType.Rich, NoteType.Rich],
		[NoteType.Checklist, NoteType.Checklist]
	])("content of type %i goes out under the note's type %i, which its editor can show", async (contentType, noteType) => {
		const note = makeNote({ noteType, editedTimestamp: 10n })

		await setContent({ note, content: "typed", contentType })

		expect(sdk.setNoteContent).toHaveBeenCalledExactlyOnceWith(note, "typed", expect.any(String), undefined)
		expect(sdk.setNoteType).not.toHaveBeenCalled()
		expect(patched(note).noteType).toBe(noteType)
	})

	it.each([
		[NoteType.Text, NoteType.Checklist],
		[NoteType.Md, NoteType.Rich],
		[NoteType.Rich, NoteType.Text],
		[NoteType.Checklist, NoteType.Code],
		[NoteType.Checklist, NoteType.Rich]
	])("content of type %i takes its type along to a note of type %i, in one write", async (contentType, noteType) => {
		const note = makeNote({ noteType, editedTimestamp: 10n, preview: "old" })

		await setContent({ note, content: "typed", contentType })

		expect(sdk.setNoteContent).not.toHaveBeenCalled()
		expect(sdk.setNoteType).toHaveBeenCalledExactlyOnceWith(
			{ ...note, preview: patched(note).preview },
			contentType,
			"typed",
			undefined
		)
		expect(patched(note)).toMatchObject({ noteType: contentType, editedTimestamp: 20n })
		expect(patched(note).preview).not.toBe("old")
	})
})

describe("a response that lands after the event of a later write made elsewhere", () => {
	const sent = makeNote({ noteType: NoteType.Text, editedTimestamp: 10n })
	const later = { ...sent, noteType: NoteType.Rich, preview: "theirs", editedTimestamp: 30n }

	it("leaves the row to that write", async () => {
		await setContent({ note: sent, content: "typed" })
		await setType({ note: sent, type: NoteType.Md })

		expect(patched(later)).toEqual(later)
	})

	it("still writes a row its own echo already patched, or one stamped by a clock ahead of the server's", async () => {
		await setType({ note: sent, type: NoteType.Md })

		expect(patched({ ...sent, editedTimestamp: 20n }).noteType).toBe(NoteType.Md)

		patchNote.mockClear()
		await setType({ note: later, type: NoteType.Md })

		expect(patched(later)).toMatchObject({ noteType: NoteType.Md, editedTimestamp: 20n })
	})
})
