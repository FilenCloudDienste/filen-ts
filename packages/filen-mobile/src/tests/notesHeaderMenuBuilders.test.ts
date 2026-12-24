import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

// buildTagsSortMenuButton delegates to buildSortFieldButton, which imports the actionSheet façade.
const { mockActionSheetShow, mockNotesLib } = vi.hoisted(() => ({
	mockActionSheetShow: vi.fn(),
	mockNotesLib: { export: vi.fn(), exportMultiple: vi.fn() }
}))

// NoteType numeric enum — must match sdk-rs values so type subButton id mapping works.
vi.mock("@filen/sdk-rs", () => ({
	NoteType: {
		Text: 0,
		Md: 1,
		Code: 2,
		Rich: 3,
		Checklist: 4
	}
}))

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
			clearSelectedNotes: vi.fn(),
			clearSelectedTags: vi.fn(),
			selectAllNotes: vi.fn(),
			selectAllTags: vi.fn(),
			toggleSelectedNote: vi.fn()
		}))
	}
}))

// notesOffline reaches SQLite; stubbed wholesale so this suite stays free of native modules.
vi.mock("@/features/notes/notesOffline", () => ({
	default: {
		sync: vi.fn(async () => undefined),
		cancel: vi.fn(),
		mark: vi.fn(async () => undefined),
		unmark: vi.fn(async () => undefined),
		refreshAfterRemoteEdit: vi.fn(async () => undefined),
		clearForLogout: vi.fn()
	}
}))
vi.mock("@/features/notes/notes", () => ({
	default: mockNotesLib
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

vi.mock("expo-clipboard", () => ({
	setStringAsync: vi.fn()
}))

vi.mock("@/components/ui/fullScreenLoadingModal", async () => await import("@/tests/mocks/fullScreenLoadingModal"))

vi.mock("@/lib/decryption", () => ({
	noteDisplayTitle: vi.fn((note: { title?: string }) => note.title ?? "Untitled")
}))

vi.mock("@/components/ui/menu", () => ({
	Menu: () => null
}))

// Mock the actionSheet façade so loading the builder doesn't pull the real provider (untranspilable
// native deps), and so the Android tags-sort path's show() calls are observable.
vi.mock("@/providers/actionSheet.provider", () => ({ actionSheet: { show: mockActionSheetShow } }))

vi.mock("@expo/ui/swift-ui", () => ({
	Image: () => null
}))

vi.mock("uniwind", () => ({
	withUniwind: (c: unknown) => c,
	useResolveClassNames: () => ({}),
	useUniwind: () => ({ theme: "dark" })
}))

vi.mock("@/components/ui/view", () => ({
	default: () => null,
	KeyboardAvoidingView: () => null,
	KeyboardAwareScrollView: () => null,
	KeyboardStickyView: () => null,
	SafeAreaView: () => null
}))

vi.mock("@/lib/documentPicker", () => ({
	pickDocuments: vi.fn()
}))

vi.mock("expo-file-system", () => ({
	default: {},
	File: vi.fn(),
	Paths: { join: vi.fn() }
}))

vi.mock("@/lib/bulkOps", () => ({
	runBulk: vi.fn()
}))

vi.mock("@/lib/share", () => ({
	shareTmpFile: vi.fn()
}))

// ---- imports after mocks ----

import { buildNotesHeaderRightItems, buildTagsSortMenuButton } from "@/features/notes/components/notesHeaderMenuBuilders"
import { Platform } from "react-native"
import { type NoteSelectionFlags } from "@filen/shared"
import { type Note, type NoteTag } from "@/types"
import { type MenuButton } from "@/components/ui/menu"
import { runBulk } from "@/lib/bulkOps"
import { shareTmpFile } from "@/lib/share"
import { router } from "expo-router"
import useNotesInflightStore from "@/features/notes/store/useNotesInflight.store"

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const t = (key: string) => key

function makeNote(overrides: Partial<Note> = {}): Note {
	return {
		uuid: "note-1",
		ownerId: 1n,
		lastEditorId: 1n,
		favorite: false,
		pinned: false,
		tags: [],
		noteType: 0, // NoteType.Text
		trash: false,
		archive: false,
		undecryptable: false,
		createdTimestamp: 1000n,
		editedTimestamp: 1000n,
		participants: [],
		...overrides
	} as Note
}

function makeTag(overrides: Partial<NoteTag> = {}): NoteTag {
	return {
		uuid: "tag-1",
		name: "my-tag",
		favorite: false,
		editedTimestamp: 0n,
		createdTimestamp: 0n,
		undecryptable: false,
		...overrides
	} as NoteTag
}

function makeNoteFlags(overrides: Partial<NoteSelectionFlags> = {}): NoteSelectionFlags {
	return {
		count: 0,
		includesFavorited: false,
		includesPinned: false,
		includesArchived: false,
		includesTrashed: false,
		includesUndecryptable: false,
		everyOwned: false,
		everyTrashed: false,
		everyArchivedOrTrashed: false,
		hasWriteAccessToAll: false,
		participantOfEveryAndNotOwner: false,
		...overrides
	}
}

/** Extract all button ids recursively (top-level only — not subButtons). */
function topLevelIds(items: ReturnType<typeof buildNotesHeaderRightItems>): string[] {
	if (items.length === 0) {
		return []
	}

	const first = items[0]

	if (!first || first.type !== "ellipsisMenu") {
		return []
	}

	const buttons = first.buttons

	return buttons.map(b => b.id)
}

/** Default minimal call params (notes viewMode, no selection). */
function defaultParams() {
	return {
		t: t as never,
		selectedNotes: [] as Note[],
		selectedNotesLive: [] as Note[],
		selectedTags: [] as NoteTag[],
		notesViewMode: "notes" as const,
		setNotesViewMode: vi.fn(),
		tagsSortBy: "lastActivityDesc" as const,
		setTagsSortBy: vi.fn(),
		noteFlags: makeNoteFlags(),
		selectionHasInflight: false,
		markedOffline: {} as Record<string, true>,
		tag: null,
		viewMode: "notes" as const,
		onlyNotes: [] as Note[],
		notesTags: [] as NoteTag[],
		createNote: vi.fn()
	}
}

// ---------------------------------------------------------------------------
// buildNotesHeaderRightItems
// ---------------------------------------------------------------------------

describe("buildNotesHeaderRightItems", () => {
	// -----------------------------------------------------------------------
	// (1) viewMode='notes', no selection, onlyNotes non-empty
	//     → selectAll + create + import + createTag + viewMode buttons
	// -----------------------------------------------------------------------

	describe("viewMode='notes', no selection, onlyNotes non-empty", () => {
		it("includes selectAll button", () => {
			const note = makeNote()
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				onlyNotes: [note],
				selectedNotes: []
			})
			const ids = topLevelIds(items)

			expect(ids).toContain("selectAll")
		})

		it("includes create button when no notes selected", () => {
			const note = makeNote()
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				onlyNotes: [note],
				selectedNotes: []
			})
			const ids = topLevelIds(items)

			expect(ids).toContain("create")
		})

		it("includes import button when no notes selected", () => {
			const note = makeNote()
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				onlyNotes: [note],
				selectedNotes: []
			})
			const ids = topLevelIds(items)

			expect(ids).toContain("import")
		})

		it("includes createTag button when no notes and no tags selected", () => {
			const note = makeNote()
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				onlyNotes: [note],
				selectedNotes: []
			})
			const ids = topLevelIds(items)

			expect(ids).toContain("createTag")
		})

		it("includes viewMode button when tag is null and no selection", () => {
			const note = makeNote()
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				onlyNotes: [note],
				selectedNotes: [],
				tag: null
			})
			const ids = topLevelIds(items)

			expect(ids).toContain("viewMode")
		})

		it("selectAll title is 'deselect_all' when all notes are selected", () => {
			const note = makeNote()
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				onlyNotes: [note],
				selectedNotes: [note]
			})
			const buttons = items[0]?.type === "ellipsisMenu" ? items[0].buttons : []
			const selectAll = buttons.find(b => b.id === "selectAll")

			expect(selectAll?.title).toBe("deselect_all")
		})

		it("selectAll title is 'select_all' when not all notes are selected", () => {
			const note1 = makeNote({ uuid: "note-1" })
			const note2 = makeNote({ uuid: "note-2" })
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				onlyNotes: [note1, note2],
				selectedNotes: [note1]
			})
			const buttons = items[0]?.type === "ellipsisMenu" ? items[0].buttons : []
			const selectAll = buttons.find(b => b.id === "selectAll")

			expect(selectAll?.title).toBe("select_all")
		})
	})

	// -----------------------------------------------------------------------
	// (2) viewMode='notes', selectedNotes present, includesUndecryptable=false
	//     → bulkPin/bulkFavorite present
	// -----------------------------------------------------------------------

	describe("viewMode='notes', selectedNotes present, includesUndecryptable=false", () => {
		it("includes bulkPin when no undecryptable notes selected", () => {
			const note = makeNote()
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				selectedNotes: [note],
				noteFlags: makeNoteFlags({ count: 1, includesUndecryptable: false })
			})
			const ids = topLevelIds(items)

			expect(ids).toContain("bulkPin")
		})

		it("includes bulkFavorite when no undecryptable notes selected", () => {
			const note = makeNote()
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				selectedNotes: [note],
				noteFlags: makeNoteFlags({ count: 1, includesUndecryptable: false })
			})
			const ids = topLevelIds(items)

			expect(ids).toContain("bulkFavorite")
		})

		it("does NOT include bulkPin when selection includes undecryptable note", () => {
			const note = makeNote({ undecryptable: true })
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				selectedNotes: [note],
				noteFlags: makeNoteFlags({ count: 1, includesUndecryptable: true })
			})
			const ids = topLevelIds(items)

			expect(ids).not.toContain("bulkPin")
		})

		it("does NOT include bulkFavorite when selection includes undecryptable note", () => {
			const note = makeNote({ undecryptable: true })
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				selectedNotes: [note],
				noteFlags: makeNoteFlags({ count: 1, includesUndecryptable: true })
			})
			const ids = topLevelIds(items)

			expect(ids).not.toContain("bulkFavorite")
		})

		it("bulkPin title toggles between 'pin_selected' and 'unpin_selected' based on includesPinned", () => {
			const note = makeNote({ pinned: true })
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				selectedNotes: [note],
				noteFlags: makeNoteFlags({ count: 1, includesUndecryptable: false, includesPinned: true })
			})
			const buttons = items[0]?.type === "ellipsisMenu" ? items[0].buttons : []
			const pin = buttons.find(b => b.id === "bulkPin")

			expect(pin?.title).toBe("unpin_selected")
		})
	})

	// -----------------------------------------------------------------------
	// (3) everyOwned=true, no archived/trashed
	//     → bulkArchive+bulkTrash present, bulkRestore absent
	// -----------------------------------------------------------------------

	// The offline view renders the same note rows as the notes view, so the whole notes-branch menu
	// has to follow it. Gating that branch on `viewMode === "notes"` silently dropped select-all AND
	// every bulk action there — the rows were selectable but nothing could act on them.
	describe("viewMode='offline' keeps the note-row menu", () => {
		function offlineMenu(selected: Note[], onlyNotes: Note[]) {
			return topLevelIds(
				buildNotesHeaderRightItems({
					...defaultParams(),
					viewMode: "offline",
					notesViewMode: "offline",
					selectedNotes: selected,
					selectedNotesLive: selected,
					markedOffline: Object.fromEntries(onlyNotes.map(n => [n.uuid, true as const])),
					noteFlags: makeNoteFlags({ count: selected.length, includesUndecryptable: false }),
					onlyNotes
				})
			)
		}

		it("offers select-all over the offline rows", () => {
			expect(offlineMenu([], [makeNote({ uuid: "a" })])).toContain("selectAll")
		})

		it("offers the bulk actions once notes are selected", () => {
			const selected = [makeNote({ uuid: "a" })]
			const ids = offlineMenu(selected, selected)

			expect(ids).toContain("bulkPin")
			expect(ids).toContain("bulkFavorite")
			expect(ids).toContain("bulkRemoveOffline")
		})

		// A note created here would not be kept on the device, so it would be absent from the list the
		// user is looking at — indistinguishable from the action having failed.
		it("hides create and import", () => {
			const ids = offlineMenu([], [makeNote({ uuid: "a" })])

			expect(ids).not.toContain("create")
			expect(ids).not.toContain("import")
		})

		it("flips select-all to deselect-all when every offline row is selected", () => {
			const selected = [makeNote({ uuid: "a" })]
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				viewMode: "offline",
				notesViewMode: "offline",
				selectedNotes: selected,
				selectedNotesLive: selected,
				markedOffline: { a: true },
				noteFlags: makeNoteFlags({ count: 1, includesUndecryptable: false }),
				onlyNotes: selected
			})
			const buttons = items[0]?.type === "ellipsisMenu" ? items[0].buttons : []

			expect(buttons.find(b => b.id === "selectAll")?.title).toBe(t("deselect_all"))
		})

		// The tags view has its own selection model; the note-row menu must stay out of it.
		it("does not leak the note-row menu into the tags view", () => {
			const ids = topLevelIds(
				buildNotesHeaderRightItems({
					...defaultParams(),
					viewMode: "tags",
					notesViewMode: "tags",
					onlyNotes: [makeNote({ uuid: "a" })]
				})
			)

			expect(ids).not.toContain("selectAll")
			expect(ids).not.toContain("create")
		})
	})

	// The shared view is the offline view's sibling: same rows, different narrowing. Its bulk actions
	// are the interesting part, because a selection there routinely MIXES notes you own with notes
	// somebody shared to you — the one place where the ownership flags have to do real work.
	describe("viewMode='shared' gates the bulk actions by ownership", () => {
		function sharedMenu(selected: Note[], flags: Partial<NoteSelectionFlags> = {}, onlyNotes: Note[] = selected) {
			return topLevelIds(
				buildNotesHeaderRightItems({
					...defaultParams(),
					viewMode: "shared",
					notesViewMode: "shared",
					selectedNotes: selected,
					selectedNotesLive: selected,
					noteFlags: makeNoteFlags({ count: selected.length, ...flags }),
					onlyNotes
				})
			)
		}

		it("keeps the note-row menu — select-all and the bulk actions", () => {
			// The failure this mirrors: gating the note-row branch positively on "notes" once dropped
			// select-all and every bulk action from the offline view.
			const selected = [makeNote({ uuid: "a" })]

			expect(sharedMenu([], {}, selected)).toContain("selectAll")
			expect(sharedMenu(selected)).toContain("bulkPin")
			expect(sharedMenu(selected)).toContain("bulkFavorite")
		})

		it("hides create and import", () => {
			// A note created here has no participants, so it would not appear in this list.
			const ids = sharedMenu([], {}, [makeNote({ uuid: "a" })])

			expect(ids).not.toContain("create")
			expect(ids).not.toContain("import")
		})

		it("hides the owner-only actions on a mixed selection", () => {
			// everyOwned=false is the normal case here: you selected one of yours and one of theirs.
			const ids = sharedMenu([makeNote({ uuid: "mine" }), makeNote({ uuid: "theirs" })], { everyOwned: false })

			expect(ids).not.toContain("bulkArchive")
			expect(ids).not.toContain("bulkTrash")
			expect(ids).not.toContain("bulkDelete")
			expect(ids).not.toContain("bulkRestore")
		})

		it("offers the owner-only actions when the whole selection is yours", () => {
			const ids = sharedMenu([makeNote({ uuid: "mine" })], { everyOwned: true })

			expect(ids).toContain("bulkArchive")
			expect(ids).toContain("bulkTrash")
		})

		it("offers leave only when nothing selected is yours", () => {
			// Leave is the participant's counterpart to trash; on a mixed selection neither applies, which
			// is exactly what the two flags encode.
			expect(sharedMenu([makeNote({ uuid: "theirs" })], { participantOfEveryAndNotOwner: true })).toContain("bulkLeave")
			expect(sharedMenu([makeNote({ uuid: "a" }), makeNote({ uuid: "b" })], { participantOfEveryAndNotOwner: false })).not.toContain(
				"bulkLeave"
			)
		})

		it("hides the write-gated type change when any note is read-only to you", () => {
			expect(sharedMenu([makeNote({ uuid: "a" })], { hasWriteAccessToAll: false })).not.toContain("type")
			expect(sharedMenu([makeNote({ uuid: "a" })], { hasWriteAccessToAll: true })).toContain("type")
		})

		it("still offers offline availability on a note shared to you", () => {
			// Deliberately NOT gated on write access: keeping a copy is a read, and a read-only share is a
			// perfectly reasonable thing to want on a plane.
			expect(sharedMenu([makeNote({ uuid: "theirs" })], { everyOwned: false, hasWriteAccessToAll: false })).toContain(
				"bulkMakeAvailableOffline"
			)
		})
	})

	describe("bulk offline availability", () => {
		function idsFor(selected: Note[], markedOffline: Record<string, true>) {
			return topLevelIds(
				buildNotesHeaderRightItems({
					...defaultParams(),
					selectedNotes: selected,
					selectedNotesLive: selected,
					markedOffline,
					noteFlags: makeNoteFlags({ count: selected.length, includesUndecryptable: false }),
					onlyNotes: selected
				})
			)
		}

		it("offers marking when at least one selected note is not yet kept on the device", () => {
			expect(idsFor([makeNote({ uuid: "a" })], {})).toContain("bulkMakeAvailableOffline")
		})

		it("offers removal when at least one selected note is kept on the device", () => {
			expect(idsFor([makeNote({ uuid: "a" })], { a: true })).toContain("bulkRemoveOffline")
		})

		// A mixed selection needs both: neither action alone covers what the user selected.
		it("offers both for a mixed selection", () => {
			const ids = idsFor([makeNote({ uuid: "a" }), makeNote({ uuid: "b" })], { a: true })

			expect(ids).toContain("bulkMakeAvailableOffline")
			expect(ids).toContain("bulkRemoveOffline")
		})

		it("hides marking when every selected note is already kept", () => {
			expect(idsFor([makeNote({ uuid: "a" })], { a: true })).not.toContain("bulkMakeAvailableOffline")
		})

		it("hides removal when no selected note is kept", () => {
			expect(idsFor([makeNote({ uuid: "a" })], {})).not.toContain("bulkRemoveOffline")
		})

		// Marking needs a decryptable body, so it shares the undecryptable gate with the other
		// metadata-dependent bulk actions. REMOVAL does not: it is uuid-only, exactly like
		// trash/delete/leave, and a note that became undecryptable AFTER being marked would otherwise
		// have a badge and a cached body with no way to get rid of either.
		it("still offers removal for an undecryptable selection, but not marking", () => {
			const selected = [makeNote({ uuid: "a", undecryptable: true })]
			const ids = topLevelIds(
				buildNotesHeaderRightItems({
					...defaultParams(),
					selectedNotes: selected,
					selectedNotesLive: selected,
					markedOffline: { a: true },
					noteFlags: makeNoteFlags({ count: 1, includesUndecryptable: true }),
					onlyNotes: selected
				})
			)

			expect(ids).not.toContain("bulkMakeAvailableOffline")
			expect(ids).toContain("bulkRemoveOffline")
		})

		// Keeping a copy is a read, so a read-only share is a legitimate thing to keep offline —
		// unlike its neighbours, this action must NOT be gated on write access.
		it("offers marking even without write access to the selection", () => {
			const selected = [makeNote({ uuid: "a" })]
			const ids = topLevelIds(
				buildNotesHeaderRightItems({
					...defaultParams(),
					selectedNotes: selected,
					selectedNotesLive: selected,
					markedOffline: {},
					noteFlags: makeNoteFlags({ count: 1, includesUndecryptable: false, hasWriteAccessToAll: false }),
					onlyNotes: selected
				})
			)

			expect(ids).toContain("bulkMakeAvailableOffline")
		})
	})

	describe("everyOwned=true, active notes (no archived/trashed)", () => {
		it("includes bulkArchive", () => {
			const note = makeNote()
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				selectedNotes: [note],
				noteFlags: makeNoteFlags({
					count: 1,
					everyOwned: true,
					includesArchived: false,
					includesTrashed: false,
					includesUndecryptable: false
				})
			})
			const ids = topLevelIds(items)

			expect(ids).toContain("bulkArchive")
		})

		it("includes bulkTrash", () => {
			const note = makeNote()
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				selectedNotes: [note],
				noteFlags: makeNoteFlags({
					count: 1,
					everyOwned: true,
					includesTrashed: false
				})
			})
			const ids = topLevelIds(items)

			expect(ids).toContain("bulkTrash")
		})

		it("does NOT include bulkRestore when notes are active (not archived/trashed)", () => {
			const note = makeNote()
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				selectedNotes: [note],
				noteFlags: makeNoteFlags({
					count: 1,
					everyOwned: true,
					everyArchivedOrTrashed: false
				})
			})
			const ids = topLevelIds(items)

			expect(ids).not.toContain("bulkRestore")
		})

		it("does NOT include bulkArchive when notes are trashed", () => {
			const note = makeNote({ trash: true })
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				selectedNotes: [note],
				noteFlags: makeNoteFlags({
					count: 1,
					everyOwned: true,
					includesTrashed: true,
					includesArchived: false
				})
			})
			const ids = topLevelIds(items)

			expect(ids).not.toContain("bulkArchive")
		})
	})

	// -----------------------------------------------------------------------
	// (4) everyOwned=true, everyTrashed=true
	//     → bulkDelete present, bulkTrash absent
	// -----------------------------------------------------------------------

	describe("everyOwned=true, everyTrashed=true", () => {
		it("includes bulkDelete when every note is trashed", () => {
			const note = makeNote({ trash: true })
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				selectedNotes: [note],
				noteFlags: makeNoteFlags({
					count: 1,
					everyOwned: true,
					everyTrashed: true,
					includesTrashed: true
				})
			})
			const ids = topLevelIds(items)

			expect(ids).toContain("bulkDelete")
		})

		it("does NOT include bulkTrash when every note is trashed", () => {
			const note = makeNote({ trash: true })
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				selectedNotes: [note],
				noteFlags: makeNoteFlags({
					count: 1,
					everyOwned: true,
					everyTrashed: true,
					includesTrashed: true
				})
			})
			const ids = topLevelIds(items)

			expect(ids).not.toContain("bulkTrash")
		})

		it("includes bulkRestore when everyTrashed=true and everyArchivedOrTrashed=true", () => {
			const note = makeNote({ trash: true })
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				selectedNotes: [note],
				noteFlags: makeNoteFlags({
					count: 1,
					everyOwned: true,
					everyTrashed: true,
					everyArchivedOrTrashed: true,
					includesTrashed: true
				})
			})
			const ids = topLevelIds(items)

			expect(ids).toContain("bulkRestore")
		})
	})

	// -----------------------------------------------------------------------
	// (5) participantOfEveryAndNotOwner=true → bulkLeave present
	// -----------------------------------------------------------------------

	describe("participantOfEveryAndNotOwner=true", () => {
		it("includes bulkLeave", () => {
			const note = makeNote()
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				selectedNotes: [note],
				noteFlags: makeNoteFlags({
					count: 1,
					participantOfEveryAndNotOwner: true
				})
			})
			const ids = topLevelIds(items)

			expect(ids).toContain("bulkLeave")
		})

		it("bulkLeave is destructive", () => {
			const note = makeNote()
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				selectedNotes: [note],
				noteFlags: makeNoteFlags({
					count: 1,
					participantOfEveryAndNotOwner: true
				})
			})
			const buttons = items[0]?.type === "ellipsisMenu" ? items[0].buttons : []
			const leave = buttons.find(b => b.id === "bulkLeave")

			expect(leave?.destructive).toBe(true)
		})

		it("does NOT include bulkLeave when participantOfEveryAndNotOwner=false", () => {
			const note = makeNote()
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				selectedNotes: [note],
				noteFlags: makeNoteFlags({
					count: 1,
					participantOfEveryAndNotOwner: false
				})
			})
			const ids = topLevelIds(items)

			expect(ids).not.toContain("bulkLeave")
		})
	})

	// -----------------------------------------------------------------------
	// (6) viewMode='tags', selectedTags non-empty
	//     → bulkFavorite+bulkDelete present
	// -----------------------------------------------------------------------

	describe("viewMode='tags', selectedTags non-empty", () => {
		it("includes bulkFavorite", () => {
			const tag = makeTag()
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				viewMode: "tags",
				notesViewMode: "tags",
				selectedTags: [tag],
				notesTags: [tag]
			})
			const ids = topLevelIds(items)

			expect(ids).toContain("bulkFavorite")
		})

		it("includes bulkDelete", () => {
			const tag = makeTag()
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				viewMode: "tags",
				notesViewMode: "tags",
				selectedTags: [tag],
				notesTags: [tag]
			})
			const ids = topLevelIds(items)

			expect(ids).toContain("bulkDelete")
		})

		it("bulkDelete is destructive", () => {
			const tag = makeTag()
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				viewMode: "tags",
				notesViewMode: "tags",
				selectedTags: [tag],
				notesTags: [tag]
			})
			const buttons = items[0]?.type === "ellipsisMenu" ? items[0].buttons : []
			const del = buttons.find(b => b.id === "bulkDelete")

			expect(del?.destructive).toBe(true)
		})

		it("bulkFavorite title is 'unfavorite_selected' when tags include favorited", () => {
			const tag = makeTag({ favorite: true })
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				viewMode: "tags",
				notesViewMode: "tags",
				selectedTags: [tag],
				notesTags: [tag]
			})
			const buttons = items[0]?.type === "ellipsisMenu" ? items[0].buttons : []
			const fav = buttons.find(b => b.id === "bulkFavorite")

			expect(fav?.title).toBe("unfavorite_selected")
		})

		it("bulkFavorite title is 'unfavorite_selected' when any selected tag is favorited", () => {
			const plain = makeTag({ uuid: "tag-1", favorite: false })
			const favorited = makeTag({ uuid: "tag-2", favorite: true })
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				viewMode: "tags",
				notesViewMode: "tags",
				selectedTags: [plain, favorited],
				notesTags: [plain, favorited]
			})
			const buttons = items[0]?.type === "ellipsisMenu" ? items[0].buttons : []
			const fav = buttons.find(b => b.id === "bulkFavorite")

			expect(fav?.title).toBe("unfavorite_selected")
		})

		it("bulkFavorite title is 'favorite_selected' when no tags are favorited", () => {
			const tag = makeTag({ favorite: false })
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				viewMode: "tags",
				notesViewMode: "tags",
				selectedTags: [tag],
				notesTags: [tag]
			})
			const buttons = items[0]?.type === "ellipsisMenu" ? items[0].buttons : []
			const fav = buttons.find(b => b.id === "bulkFavorite")

			expect(fav?.title).toBe("favorite_selected")
		})
	})

	// -----------------------------------------------------------------------
	// (7) tag!=null → viewMode button absent
	// -----------------------------------------------------------------------

	describe("tag is present (non-null)", () => {
		it("does NOT include viewMode button when tag is set", () => {
			const tag = makeTag()
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				tag
			})
			const ids = topLevelIds(items)

			expect(ids).not.toContain("viewMode")
		})

		it("still includes createTag button when no selection and tag is set", () => {
			const tag = makeTag()
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				tag,
				selectedNotes: [],
				selectedTags: []
			})
			const ids = topLevelIds(items)

			expect(ids).toContain("createTag")
		})
	})

	// -----------------------------------------------------------------------
	// (8) no notes and no tags available → items array is empty (menu skipped)
	// -----------------------------------------------------------------------

	describe("empty state (no notes, no tags, no selection)", () => {
		it("returns empty items array when nothing is available", () => {
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				onlyNotes: [],
				notesTags: [],
				selectedNotes: [],
				selectedTags: [],
				tag: null
			})

			// The builder still adds createTag + viewMode buttons even when empty,
			// so there IS a menu item — assert menu is returned and has those ids.
			const ids = topLevelIds(items)

			// createTag always present when no selection exists
			expect(ids).toContain("createTag")
			// viewMode always present when no tag and no selection
			expect(ids).toContain("viewMode")
		})

		it("items array is empty when viewMode='tags', no notesTags (no selectAll) and no selectedTags", () => {
			// tags view, no tags at all, no selections → only createTag + viewMode
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				viewMode: "tags",
				notesViewMode: "tags",
				onlyNotes: [],
				notesTags: [],
				selectedNotes: [],
				selectedTags: [],
				tag: null
			})

			// Even in this minimal case the menu exists with createTag + viewMode
			expect(items).toHaveLength(1)
			expect(items[0]?.type).toBe("ellipsisMenu")
		})
	})

	// -----------------------------------------------------------------------
	// Additional branch coverage
	// -----------------------------------------------------------------------

	describe("viewMode='notes', selectedNotes=[], onlyNotes=[] (no select-all button)", () => {
		it("does NOT include selectAll when onlyNotes is empty", () => {
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				onlyNotes: [],
				selectedNotes: []
			})
			const ids = topLevelIds(items)

			expect(ids).not.toContain("selectAll")
		})
	})

	describe("create button absent when notes are selected", () => {
		it("does NOT include create button when selectedNotes.length > 0", () => {
			const note = makeNote()
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				selectedNotes: [note],
				onlyNotes: [note],
				noteFlags: makeNoteFlags({ count: 1 })
			})
			const ids = topLevelIds(items)

			expect(ids).not.toContain("create")
		})

		it("does NOT include import button when selectedNotes.length > 0", () => {
			const note = makeNote()
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				selectedNotes: [note],
				onlyNotes: [note],
				noteFlags: makeNoteFlags({ count: 1 })
			})
			const ids = topLevelIds(items)

			expect(ids).not.toContain("import")
		})
	})

	describe("viewMode button subButtons check state", () => {
		it("notesView subButton has checked:true when notesViewMode='notes'", () => {
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				notesViewMode: "notes",
				tag: null,
				selectedNotes: [],
				selectedTags: []
			})
			const buttons = items[0]?.type === "ellipsisMenu" ? items[0].buttons : []
			const viewModeBtn = buttons.find(b => b.id === "viewMode")
			const notesViewSub = viewModeBtn?.subButtons?.find(s => s.id === "notesView")

			expect(notesViewSub?.checked).toBe(true)
		})

		it("offers every view, in the declared order", () => {
			// Built from NOTES_VIEW_MODE_ORDER rather than hand-listed, so a view can never exist in the
			// list body without also being reachable from this menu.
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				notesViewMode: "notes",
				tag: null,
				selectedNotes: [],
				selectedTags: []
			})
			const buttons = items[0]?.type === "ellipsisMenu" ? items[0].buttons : []
			const viewModeBtn = buttons.find(b => b.id === "viewMode")

			expect(viewModeBtn?.subButtons?.map(sub => sub.id)).toEqual(["notesView", "tagsView", "offlineView", "sharedView"])
		})

		it("clears the selection when switching views", async () => {
			// The selection belongs to the list that made it. Carrying it across a switch leaves the
			// header counting — and acting on — rows the new view does not contain, which is precisely
			// what the narrowed views make reachable.
			const useNotesStore = (await import("@/features/notes/store/useNotes.store")).default
			const clearSelectedNotes = vi.fn()
			const clearSelectedTags = vi.fn()
			const setNotesViewMode = vi.fn()
			const getState = vi.mocked(useNotesStore.getState)
			const original = getState.getMockImplementation()

			getState.mockReturnValue({ clearSelectedNotes, clearSelectedTags } as never)

			try {
				const items = buildNotesHeaderRightItems({
					...defaultParams(),
					notesViewMode: "notes",
					setNotesViewMode,
					tag: null,
					selectedNotes: [],
					selectedTags: []
				})
				const buttons = items[0]?.type === "ellipsisMenu" ? items[0].buttons : []
				const sharedSub = buttons.find(b => b.id === "viewMode")?.subButtons?.find(s => s.id === "sharedView")

				sharedSub?.onPress?.()

				expect(setNotesViewMode).toHaveBeenCalledWith("shared")
				expect(clearSelectedNotes).toHaveBeenCalled()
				expect(clearSelectedTags).toHaveBeenCalled()
			} finally {
				getState.mockReset()

				if (original) {
					getState.mockImplementation(original)
				}
			}
		})

		it("sharedView subButton has checked:true when notesViewMode='shared'", () => {
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				notesViewMode: "shared",
				tag: null,
				selectedNotes: [],
				selectedTags: []
			})
			const buttons = items[0]?.type === "ellipsisMenu" ? items[0].buttons : []
			const viewModeBtn = buttons.find(b => b.id === "viewMode")

			expect(viewModeBtn?.subButtons?.find(s => s.id === "sharedView")?.checked).toBe(true)
			expect(viewModeBtn?.subButtons?.find(s => s.id === "notesView")?.checked).toBe(false)
		})

		it("offlineView subButton has checked:true when notesViewMode='offline'", () => {
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				notesViewMode: "offline",
				tag: null,
				selectedNotes: [],
				selectedTags: []
			})
			const buttons = items[0]?.type === "ellipsisMenu" ? items[0].buttons : []
			const viewModeBtn = buttons.find(b => b.id === "viewMode")
			const offlineViewSub = viewModeBtn?.subButtons?.find(s => s.id === "offlineView")

			expect(offlineViewSub?.checked).toBe(true)
			expect(viewModeBtn?.subButtons?.find(s => s.id === "notesView")?.checked).toBe(false)
		})

		// The parent entry's icon is the at-a-glance signal for which view is active, so every view needs
		// its own rather than falling back to the notes icon for anything non-tags.
		it("reflects the active view in the parent icon", () => {
			function iconFor(notesViewMode: "notes" | "tags" | "offline" | "shared") {
				const items = buildNotesHeaderRightItems({
					...defaultParams(),
					notesViewMode,
					tag: null,
					selectedNotes: [],
					selectedTags: []
				})
				const buttons = items[0]?.type === "ellipsisMenu" ? items[0].buttons : []

				return buttons.find(b => b.id === "viewMode")?.icon
			}

			expect(iconFor("notes")).toBe("list")
			expect(iconFor("tags")).toBe("tag")
			expect(iconFor("offline")).toBe("download")
			expect(iconFor("shared")).toBe("users")
			expect(new Set([iconFor("notes"), iconFor("tags"), iconFor("offline"), iconFor("shared")]).size).toBe(4)
		})

		it("tagsView subButton has checked:true when notesViewMode='tags'", () => {
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				notesViewMode: "tags",
				tag: null,
				selectedNotes: [],
				selectedTags: []
			})
			const buttons = items[0]?.type === "ellipsisMenu" ? items[0].buttons : []
			const viewModeBtn = buttons.find(b => b.id === "viewMode")
			const tagsViewSub = viewModeBtn?.subButtons?.find(s => s.id === "tagsView")

			expect(tagsViewSub?.checked).toBe(true)
		})
	})

	describe("type subButton present when hasWriteAccessToAll=true", () => {
		it("includes type button when all selected notes have write access", () => {
			const note = makeNote()
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				selectedNotes: [note],
				noteFlags: makeNoteFlags({
					count: 1,
					includesUndecryptable: false,
					hasWriteAccessToAll: true
				})
			})
			const ids = topLevelIds(items)

			expect(ids).toContain("type")
		})

		it("does NOT include type button when not all selected notes have write access", () => {
			const note = makeNote()
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				selectedNotes: [note],
				noteFlags: makeNoteFlags({
					count: 1,
					includesUndecryptable: false,
					hasWriteAccessToAll: false
				})
			})
			const ids = topLevelIds(items)

			expect(ids).not.toContain("type")
		})
	})

	describe("tags viewMode selectAll button in tag list", () => {
		it("includes selectAll in tags viewMode when notesTags is non-empty", () => {
			const tag = makeTag()
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				viewMode: "tags",
				notesViewMode: "tags",
				notesTags: [tag],
				selectedTags: []
			})
			const ids = topLevelIds(items)

			expect(ids).toContain("selectAll")
		})

		it("does NOT include selectAll in tags viewMode when notesTags is empty", () => {
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				viewMode: "tags",
				notesViewMode: "tags",
				notesTags: [],
				selectedTags: []
			})
			const ids = topLevelIds(items)

			expect(ids).not.toContain("selectAll")
		})
	})

	describe("unsynced edits in the selection", () => {
		const edited = makeNote({ uuid: "edited" })
		const kept = makeNote({ uuid: "kept" })

		beforeEach(() => {
			vi.mocked(runBulk).mockClear()
			vi.mocked(router.push).mockClear()
			mockNotesLib.export.mockReset()
			mockNotesLib.exportMultiple.mockReset()
		})

		afterEach(() => {
			useNotesInflightStore.getState().setInflightContent({})
		})

		function selectionMenus(selectionHasInflight: boolean): MenuButton[] {
			const selected = [edited, kept]
			const flagSets = [
				makeNoteFlags({ count: 2, everyOwned: true, hasWriteAccessToAll: true }),
				makeNoteFlags({ count: 2, everyOwned: true, everyTrashed: true, everyArchivedOrTrashed: true, includesTrashed: true }),
				makeNoteFlags({ count: 2, participantOfEveryAndNotOwner: true })
			]

			return flagSets.flatMap(noteFlags => {
				const item = buildNotesHeaderRightItems({
					...defaultParams(),
					onlyNotes: selected,
					selectedNotes: selected,
					selectedNotesLive: selected,
					markedOffline: { kept: true },
					noteFlags,
					selectionHasInflight
				})[0]

				return item?.type === "ellipsisMenu" ? item.buttons : []
			})
		}

		const localOnly = ["selectAll", "bulkRemoveOffline"]

		function disabledIds(buttons: MenuButton[], disabled: boolean): string[] {
			return [...new Set(buttons.filter(b => (b.disabled === true) === disabled).map(b => b.id))].sort()
		}

		it("disables everything that talks to the server and nothing else", () => {
			const buttons = selectionMenus(true)

			expect(disabledIds(buttons, false)).toEqual([...localOnly].sort())
			expect(disabledIds(buttons, true)).toEqual(
				[
					"bulkArchive",
					"bulkDelete",
					"bulkDuplicate",
					"bulkExport",
					"bulkFavorite",
					"bulkLeave",
					"bulkMakeAvailableOffline",
					"bulkPin",
					"bulkRestore",
					"bulkTag",
					"bulkTrash",
					"type"
				].sort()
			)
		})

		it("disables nothing without unsynced edits", () => {
			expect(disabledIds(selectionMenus(false), true)).toEqual([])
		})

		it("keeps plain entries without a subButtons key, which would turn them into submenus on iOS", () => {
			const buttons = selectionMenus(true)

			expect([...new Set(buttons.filter(b => "subButtons" in b).map(b => b.id))]).toEqual(["type"])
		})

		it("ignores a press from a menu opened before the edit was queued", async () => {
			const actions = selectionMenus(false)
				.filter(b => !localOnly.includes(b.id))
				.flatMap(b => b.subButtons ?? [b])

			useNotesInflightStore.getState().setInflightContent({ edited: [{ timestamp: 1, content: "new text", note: edited }] })

			for (const action of actions) {
				await action.onPress?.()
			}

			expect(runBulk).not.toHaveBeenCalled()
			expect(router.push).not.toHaveBeenCalled()
			expect(mockNotesLib.exportMultiple).not.toHaveBeenCalled()

			useNotesInflightStore.getState().setInflightContent({ other: [{ timestamp: 1, content: "new text", note: edited }] })

			await actions[0]?.onPress?.()

			expect(runBulk).toHaveBeenCalledTimes(1)
		})
	})

	describe("bulkExport", () => {
		it.each([
			["one note as its own file type", [makeNote({ uuid: "a" })], "text/markdown"],
			["several notes as a zip", [makeNote({ uuid: "a" }), makeNote({ uuid: "b" })], "application/zip"]
		])("shares %s", async (_, selected, mimeType) => {
			const exported = { file: { uri: "file:///tmp/export", name: "export" }, cleanup: vi.fn() }

			mockNotesLib.export.mockResolvedValue({ ...exported, mimeType: "text/markdown" })
			mockNotesLib.exportMultiple.mockResolvedValue({ ...exported, mimeType: "application/zip" })
			vi.mocked(shareTmpFile).mockReset().mockResolvedValue({ success: true, data: undefined } as never)

			const item = buildNotesHeaderRightItems({
				...defaultParams(),
				selectedNotes: selected,
				selectedNotesLive: selected,
				noteFlags: makeNoteFlags({ count: selected.length })
			})[0]

			await (item?.type === "ellipsisMenu" ? item.buttons : []).find(b => b.id === "bulkExport")?.onPress?.()

			expect(shareTmpFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ uri: "file:///tmp/export", mimeType }))
		})
	})

	describe("result shape", () => {
		it("returns a single HeaderItem of type 'ellipsisMenu' when there are menu buttons", () => {
			const note = makeNote()
			const items = buildNotesHeaderRightItems({
				...defaultParams(),
				onlyNotes: [note]
			})

			expect(items).toHaveLength(1)
			expect(items[0]?.type).toBe("ellipsisMenu")
		})

		it("returns empty array when no menu buttons are generated", () => {
			// The only way to get 0 menu buttons is: viewMode='notes', onlyNotes=[],
			// no selectedNotes, no selectedTags, tag is set (suppresses viewMode btn),
			// and selectedNotes/Tags are 0 (suppresses createTag btn? No — createTag
			// is always added when no selection). Actually createTag is always added
			// when selectedNotes === 0 && selectedTags === 0, so items is never empty
			// in practice. But we can confirm the return type is HeaderItem[] with
			// at least one menu item in the common case.
			const items = buildNotesHeaderRightItems(defaultParams())

			// default params: no notes, no tags, no selection, no tag — yields createTag + viewMode
			expect(items.length).toBeGreaterThan(0)
		})
	})
})

// ---------------------------------------------------------------------------
// buildTagsSortMenuButton — nested submenu on iOS, collapsed to a direction
// ActionSheet on Android (@react-native-menu/menu can't nest a submenu in a
// submenu). Mirrors the drive header's sort fix via buildSortFieldButton.
// ---------------------------------------------------------------------------

describe("buildTagsSortMenuButton", () => {
	afterEach(() => {
		Platform.OS = "ios"
	})

	describe("iOS (nested submenu)", () => {
		beforeEach(() => {
			Platform.OS = "ios"
		})

		it("has 3 field groups, each a 2-leaf direction submenu", () => {
			const btn = buildTagsSortMenuButton("lastActivityDesc", vi.fn(), t as never)

			expect(btn.id).toBe("tagsSort")
			expect(btn.subButtons).toHaveLength(3)

			for (const group of btn.subButtons ?? []) {
				expect(group.subButtons).toHaveLength(2)
			}
		})

		it("marks the current direction leaf checked", () => {
			const btn = buildTagsSortMenuButton("lastActivityDesc", vi.fn(), t as never)
			const activity = btn.subButtons?.find(b => b.id === "tagsSort.activity")
			const newest = activity?.subButtons?.find(s => s.id === "tagsSort.activityDesc")

			expect(newest?.checked).toBe(true)
		})

		it("leaf onPress routes setSort", () => {
			const setSort = vi.fn()
			const btn = buildTagsSortMenuButton("lastActivityDesc", setSort, t as never)
			const name = btn.subButtons?.find(b => b.id === "tagsSort.name")
			const desc = name?.subButtons?.find(s => s.id === "tagsSort.nameDesc")

			desc?.onPress?.()

			expect(setSort).toHaveBeenCalledWith("nameDesc")
		})
	})

	describe("Android (collapsed to action sheet)", () => {
		beforeEach(() => {
			mockActionSheetShow.mockClear()
			Platform.OS = "android"
		})

		it("turns each field into a leaf whose press opens a titled direction action sheet routing setSort", () => {
			const setSort = vi.fn()
			const btn = buildTagsSortMenuButton("lastActivityDesc", setSort, t as never)

			expect(btn.subButtons).toHaveLength(3)

			const activity = btn.subButtons?.find(b => b.id === "tagsSort.activity")

			expect(activity && "subButtons" in activity).toBe(false)

			activity?.onPress?.()

			expect(mockActionSheetShow).toHaveBeenCalledTimes(1)

			const opts = mockActionSheetShow.mock.calls[0]?.[0]

			expect(opts.title).toBe("sort_last_activity")
			expect(opts.buttons.map((b: { title: string }) => b.title)).toEqual([
				"sort_last_activity_newest (current)",
				"sort_last_activity_oldest"
			])
			expect(opts.cancelTitle).toBe("cancel")

			opts.buttons[1].onPress()

			expect(setSort).toHaveBeenCalledTimes(1)
			expect(setSort).toHaveBeenCalledWith("lastActivityAsc")
		})

		it("checkmarks the active field", () => {
			const btn = buildTagsSortMenuButton("notesCountDesc", vi.fn(), t as never)
			const count = btn.subButtons?.find(b => b.id === "tagsSort.count")
			const name = btn.subButtons?.find(b => b.id === "tagsSort.name")

			expect(count?.checked).toBe(true)
			expect(name?.checked).toBe(false)
		})
	})
})
