import { vi, describe, it, expect, beforeEach } from "vitest"
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

const { mockGetContent } = vi.hoisted(() => ({ mockGetContent: vi.fn<() => Promise<string | undefined>>() }))

// NoteType is a NUMERIC enum in the RN uniffi runtime the app actually runs
// (@filen/sdk-rs/src/generated/filen_types.ts: Text=0, Md=1, Code=2, Rich=3, Checklist=4),
// NOT the wasm .d.ts string union. Mirror the numeric ordinals so === comparisons in
// createMenuButtons match the real runtime (matches the sibling notesHeaderMenuBuilders.test.ts).
vi.mock("@filen/sdk-rs", () => {
	const NoteType = {
		Text: 0,
		Md: 1,
		Code: 2,
		Rich: 3,
		Checklist: 4
	}

	return { NoteType }
})

vi.mock("@filen/shared", async () => await import("@/tests/mocks/filenShared"))

vi.mock("@/features/homeScreen/homeScreenShortcuts", () => ({ default: { isSupported: () => true, pin: vi.fn(async () => true) } }))
vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))

vi.mock("@/lib/auth", () => ({
	useStringifiedClient: vi.fn().mockReturnValue(null),
	default: { getSdkClients: vi.fn() }
}))

vi.mock("@/features/notes/store/useNotes.store", () => ({
	default: {
		getState: vi.fn(() => ({
			toggleSelectedNote: vi.fn()
		}))
	}
}))

// notesOffline reaches SQLite; stubbed wholesale so this suite stays free of native modules.
vi.mock("@/features/notes/notesOffline", () => ({
	default: {
		sync: vi.fn(async () => undefined),
		cancel: vi.fn(),
		mark: vi.fn(async () => ({ committed: true })),
		unmark: vi.fn(async () => undefined),
		refreshAfterRemoteEdit: vi.fn(async () => undefined),
		clearForLogout: vi.fn()
	}
}))
vi.mock("@/features/notes/notes", () => ({
	default: { getContent: mockGetContent }
}))

vi.mock("@/lib/prompts", () => ({
	default: { alert: vi.fn(), input: vi.fn() }
}))

vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))

vi.mock("expo-router", () => ({
	router: { push: vi.fn(), back: vi.fn(), canGoBack: vi.fn(() => false) }
}))

vi.mock("@/stores/useApp.store", () => ({
	default: {
		getState: vi.fn(() => ({ pathname: "/" }))
	}
}))

vi.mock("expo-sharing", () => ({
	shareAsync: vi.fn()
}))

vi.mock("expo-clipboard", () => ({
	setStringAsync: vi.fn()
}))

vi.mock("@/components/ui/fullScreenLoadingModal", async () => await import("@/tests/mocks/fullScreenLoadingModal"))

vi.mock("@/lib/decryption", () => ({
	noteDisplayTitle: vi.fn((note: { title?: string }) => note.title ?? "Untitled")
}))

// menu.tsx imports from @/components/ui/menu which transitively imports native-only modules.
// We mock @/components/ui/menu to expose only the MenuButton type (nothing is rendered in tests).
vi.mock("@/components/ui/menu", () => ({
	Menu: () => null
}))

// @/components/ui/view transitively imports native-only modules (react-native-boost,
// expo-glass-effect, react-native-keyboard-controller, react-native-gesture-handler) that contain
// syntax vitest cannot transform. Mock it to avoid the transformation failure.
vi.mock("@/components/ui/view", () => ({
	default: () => null,
	KeyboardAvoidingView: () => null,
	KeyboardAwareScrollView: () => null,
	KeyboardStickyView: () => null,
	SafeAreaView: () => null
}))

import { NoteType } from "@filen/sdk-rs"
import { createMenuButtons, NOTE_TYPE_OPTIONS, NOTE_TYPE_LABEL_KEY } from "@/features/notes/components/note/menu"
import type { Note } from "@/types"
import alerts from "@/lib/alerts"
import * as Clipboard from "expo-clipboard"

function makeNote(overrides: Partial<Note> = {}): Note {
	return {
		uuid: "note-1",
		ownerId: 1n,
		lastEditorId: 1n,
		favorite: false,
		pinned: false,
		tags: [],
		noteType: NoteType.Text,
		trash: false,
		archive: false,
		undecryptable: false,
		createdTimestamp: 1000n,
		editedTimestamp: 1000n,
		participants: [],
		...overrides
	} as Note
}

describe("offline availability entry", () => {
	function offlineEntry(overrides: Parameters<typeof createMenuButtons>[0]) {
		return createMenuButtons(overrides).find(button => button.id === "makeAvailableOffline" || button.id === "removeOffline")
	}

	it("offers marking, gated on connectivity — the body has to be fetched first", () => {
		const entry = offlineEntry({ note: makeNote(), writeAccess: true, origin: "notes", isOwner: true })

		expect(entry?.id).toBe("makeAvailableOffline")
		expect(entry?.requiresOnline).toBe(true)
	})

	// Un-marking is purely local, so it must stay usable offline — which is exactly when a user is
	// most likely to be pruning what they keep on the device.
	it("offers removal ungated once the note is marked", () => {
		const entry = offlineEntry({ note: makeNote(), writeAccess: true, origin: "notes", isOwner: true, isAvailableOffline: true })

		expect(entry?.id).toBe("removeOffline")
		expect(entry?.requiresOnline).toBe(false)
	})

	// A note we hold no key for can only ever yield an undecryptable body, so promising to keep it
	// on the device would be a promise we cannot fulfil.
	it("is absent for an undecryptable note", () => {
		expect(
			offlineEntry({ note: { ...makeNote(), undecryptable: true }, writeAccess: false, origin: "notes", isOwner: true })
		).toBeUndefined()
	})

	// Keeping a copy is a read, so a read-only share is a legitimate thing to keep offline.
	it("is offered on a note shared to us without write access", () => {
		expect(offlineEntry({ note: makeNote(), writeAccess: false, origin: "notes", isOwner: false })?.id).toBe("makeAvailableOffline")
	})

	it("is offered from inside the editor too", () => {
		expect(offlineEntry({ note: makeNote(), writeAccess: true, origin: "content", isOwner: true })?.id).toBe("makeAvailableOffline")
	})
})

describe("add to home screen entry", () => {
	it.each([
		["a note", {}, true],
		["a trashed note", { trash: true }, false],
		["an undecryptable note", { undecryptable: true }, false]
	])("%s", (_, overrides, offered) => {
		for (const origin of ["notes", "content"] as const) {
			const ids = createMenuButtons({ note: makeNote(overrides), writeAccess: true, origin, isOwner: true }).map(b => b.id)

			expect(ids.includes("addToHomeScreen")).toBe(offered)
		}
	})
})

describe("createMenuButtons", () => {
	describe("undecryptable + trashed note", () => {
		it("returns only restore and delete buttons", () => {
			const note = makeNote({ undecryptable: true, trash: true })
			const buttons = createMenuButtons({ note, writeAccess: false, origin: "notes", isOwner: true })
			const ids = buttons.map(b => b.id)

			expect(ids).toEqual(["restore", "delete"])
		})
	})

	describe("undecryptable + trashed note of someone else", () => {
		it("returns only leave — the server lets no one but the owner restore or delete", () => {
			const note = makeNote({ undecryptable: true, trash: true })
			const ids = createMenuButtons({ note, writeAccess: false, origin: "notes", isOwner: false }).map(b => b.id)

			expect(ids).toEqual(["leave"])
		})

		it("keeps the offline removal first", () => {
			const note = makeNote({ undecryptable: true, trash: true })
			const ids = createMenuButtons({ note, writeAccess: false, origin: "notes", isOwner: false, isAvailableOffline: true }).map(
				b => b.id
			)

			expect(ids).toEqual(["removeOffline", "leave"])
		})
	})

	describe("undecryptable, not trashed, owner", () => {
		it("returns only trash button", () => {
			const note = makeNote({ undecryptable: true, trash: false })
			const buttons = createMenuButtons({ note, writeAccess: false, origin: "notes", isOwner: true })
			const ids = buttons.map(b => b.id)

			expect(ids).toEqual(["trash"])
		})
	})

	describe("undecryptable, not trashed, not owner", () => {
		it("returns only leave button", () => {
			const note = makeNote({ undecryptable: true, trash: false })
			const buttons = createMenuButtons({ note, writeAccess: false, origin: "notes", isOwner: false })
			const ids = buttons.map(b => b.id)

			expect(ids).toEqual(["leave"])
		})
	})

	describe("origin='notes' select/deselect", () => {
		it("select button is first in the list for origin='notes'", () => {
			const note = makeNote()
			const buttons = createMenuButtons({ note, writeAccess: true, origin: "notes", isOwner: true })

			expect(buttons[0]?.id).toBe("select")
		})

		it("deselect button is first when note is already selected", () => {
			const note = makeNote()
			const buttons = createMenuButtons({ note, isSelected: true, writeAccess: true, origin: "notes", isOwner: true })

			expect(buttons[0]?.id).toBe("deselect")
		})
	})

	describe("origin='content'", () => {
		it("no select/deselect button present", () => {
			const note = makeNote()
			const buttons = createMenuButtons({ note, writeAccess: true, origin: "content", isOwner: true })
			const ids = buttons.map(b => b.id)

			expect(ids).not.toContain("select")
			expect(ids).not.toContain("deselect")
		})
	})

	describe("writeAccess=false", () => {
		it("type, rename, and history buttons are absent", () => {
			const note = makeNote()
			const buttons = createMenuButtons({ note, writeAccess: false, origin: "notes", isOwner: true })
			const ids = buttons.map(b => b.id)

			expect(ids).not.toContain("type")
			expect(ids).not.toContain("rename")
			expect(ids).not.toContain("history")
		})
	})

	describe("writeAccess=true", () => {
		it("type, rename, and history buttons are all present", () => {
			const note = makeNote()
			const buttons = createMenuButtons({ note, writeAccess: true, origin: "notes", isOwner: true })
			const ids = buttons.map(b => b.id)

			expect(ids).toContain("type")
			expect(ids).toContain("rename")
			expect(ids).toContain("history")
		})
	})

	describe("isOwner=true, active note (not archive, not trash)", () => {
		it("archive and trash present, restore absent", () => {
			const note = makeNote({ archive: false, trash: false })
			const buttons = createMenuButtons({ note, writeAccess: true, origin: "notes", isOwner: true })
			const ids = buttons.map(b => b.id)

			expect(ids).toContain("archive")
			expect(ids).toContain("trash")
			expect(ids).not.toContain("restore")
		})
	})

	describe("isOwner=true, archived note", () => {
		it("restore present, archive absent", () => {
			const note = makeNote({ archive: true, trash: false })
			const buttons = createMenuButtons({ note, writeAccess: true, origin: "notes", isOwner: true })
			const ids = buttons.map(b => b.id)

			expect(ids).toContain("restore")
			expect(ids).not.toContain("archive")
		})
	})

	describe("isOwner=true, trashed note", () => {
		it("restore and delete present, trash absent", () => {
			const note = makeNote({ archive: false, trash: true })
			const buttons = createMenuButtons({ note, writeAccess: true, origin: "notes", isOwner: true })
			const ids = buttons.map(b => b.id)

			expect(ids).toContain("restore")
			expect(ids).toContain("delete")
			expect(ids).not.toContain("trash")
		})
	})

	describe("isOwner=false (shared participant)", () => {
		it("leave button present, no archive/trash/delete buttons", () => {
			const note = makeNote()
			const buttons = createMenuButtons({ note, writeAccess: false, origin: "notes", isOwner: false })
			const ids = buttons.map(b => b.id)

			expect(ids).toContain("leave")
			expect(ids).not.toContain("archive")
			expect(ids).not.toContain("trash")
			expect(ids).not.toContain("delete")
		})
	})

	describe("copy_content", () => {
		beforeEach(() => {
			mockGetContent.mockReset()
			vi.mocked(Clipboard.setStringAsync).mockReset().mockResolvedValue(true)
			vi.mocked(alerts.error).mockClear()
			vi.mocked(alerts.normal).mockClear()
		})

		async function copyContent() {
			await createMenuButtons({ note: makeNote(), writeAccess: true, origin: "notes", isOwner: true })
				.find(b => b.id === "copy_content")
				?.onPress?.()
		}

		it("leaves the clipboard alone and reports an error when the content could not be decrypted", async () => {
			mockGetContent.mockResolvedValue(undefined)

			await copyContent()

			expect(Clipboard.setStringAsync).not.toHaveBeenCalled()
			expect(alerts.error).toHaveBeenCalledWith("cannot_decrypt_toast")
			expect(alerts.normal).not.toHaveBeenCalled()
		})

		it.each(["", "hello"])("copies the content %j and confirms it", async content => {
			mockGetContent.mockResolvedValue(content)

			await copyContent()

			expect(Clipboard.setStringAsync).toHaveBeenCalledWith(content)
			expect(alerts.normal).toHaveBeenCalledWith("copied_to_clipboard")
			expect(alerts.error).not.toHaveBeenCalled()
		})

		it("reports a failed clipboard write instead of a success", async () => {
			const error = new Error("clipboard unavailable")

			mockGetContent.mockResolvedValue("hello")
			vi.mocked(Clipboard.setStringAsync).mockRejectedValue(error)

			await copyContent()

			expect(alerts.error).toHaveBeenCalledWith(error)
			expect(alerts.normal).not.toHaveBeenCalled()
		})

		it("is present for every note type, including richtext", () => {
			for (const noteType of [NoteType.Text, NoteType.Md, NoteType.Code, NoteType.Rich, NoteType.Checklist]) {
				const note = makeNote({ noteType })
				const buttons = createMenuButtons({ note, writeAccess: true, origin: "notes", isOwner: true })
				const ids = buttons.map(b => b.id)

				expect(ids, `copy_content should be present for noteType ${String(noteType)}`).toContain("copy_content")
			}
		})

		it("requires online", () => {
			const note = makeNote()
			const buttons = createMenuButtons({ note, writeAccess: true, origin: "notes", isOwner: true })
			const copyButton = buttons.find(b => b.id === "copy_content")

			expect(copyButton?.requiresOnline).toBe(true)
		})
	})
})

describe("NOTE_TYPE_OPTIONS", () => {
	it("covers all 5 NoteType variants", () => {
		expect(NOTE_TYPE_OPTIONS).toHaveLength(5)

		const types = NOTE_TYPE_OPTIONS.map(o => o.type)

		expect(types).toContain(NoteType.Text)
		expect(types).toContain(NoteType.Md)
		expect(types).toContain(NoteType.Code)
		expect(types).toContain(NoteType.Rich)
		expect(types).toContain(NoteType.Checklist)
	})

	it("all 5 typeString values are distinct", () => {
		const typeStrings = NOTE_TYPE_OPTIONS.map(o => o.typeString)
		const unique = new Set(typeStrings)

		expect(unique.size).toBe(5)
	})
})

describe("NOTE_TYPE_LABEL_KEY", () => {
	it("maps every NoteTypeString to a distinct i18n key", () => {
		const keys = Object.values(NOTE_TYPE_LABEL_KEY)
		const unique = new Set(keys)

		expect(unique.size).toBe(keys.length)
	})

	it("each NoteTypeString maps to its exact i18n key", () => {
		expect(NOTE_TYPE_LABEL_KEY["text"]).toBe("note_type_text")
		expect(NOTE_TYPE_LABEL_KEY["md"]).toBe("note_type_markdown")
		expect(NOTE_TYPE_LABEL_KEY["code"]).toBe("note_type_code")
		expect(NOTE_TYPE_LABEL_KEY["rich"]).toBe("note_type_richtext")
		expect(NOTE_TYPE_LABEL_KEY["checklist"]).toBe("note_type_checklist")
	})
})
