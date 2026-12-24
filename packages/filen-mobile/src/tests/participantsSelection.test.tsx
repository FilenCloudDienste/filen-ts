// @vitest-environment happy-dom

// The chat and note participant screens: the selection follows the live participants, and a row is a press target only
// while a tap selects.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

const mocks = vi.hoisted(() => ({
	chats: undefined as unknown,
	note: undefined as unknown,
	row: null as ListRowProps | null,
	list: null as ParticipantListProps<unknown> | null,
	counts: [] as (number | undefined)[],
	runBulk: vi.fn(),
	setParticipantPermission: vi.fn(),
	removeParticipant: vi.fn()
}))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@/lib/auth", () => ({ useStringifiedClient: () => ({ userId: 1n }) }))
vi.mock("@/lib/bulkOps", () => ({ runBulk: mocks.runBulk }))
vi.mock("@/lib/promptFlow", () => ({ confirmPrompt: vi.fn() }))
vi.mock("@/lib/confirmedAction", () => ({ confirmedAction: () => () => {} }))
vi.mock("expo-router", () => ({ useLocalSearchParams: () => ({ uuid: "u1" }) }))
vi.mock("@/hooks/useClearSelectionOnFocusChange", () => ({ default: () => {} }))
vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: () => ({ color: "#000" }) }))
vi.mock("@/components/dismissStack", () => ({ default: () => null }))
vi.mock("@/components/ui/view", () => ({ default: () => null }))
vi.mock("@/components/ui/avatar", () => ({ default: () => null }))
vi.mock("@/components/ui/menu", () => ({ default: () => null }))
vi.mock("@/components/ui/ellipsisMenuTrigger", () => ({ default: () => null }))
vi.mock("@/components/ui/fullScreenLoadingModal", () => ({ runWithLoading: vi.fn() }))
vi.mock("@expo/vector-icons/Ionicons", () => ({ default: () => null }))
vi.mock("@/components/ui/listRow", () => ({
	default: (props: ListRowProps) => {
		mocks.row = props

		return null
	}
}))
vi.mock("@/components/participants/participantList", () => ({
	default: (props: ParticipantListProps<unknown>) => {
		mocks.list = props
		mocks.counts.push(props.owner?.selectedCount)

		return null
	}
}))
vi.mock("@/features/chats/queries/useChats.query", () => ({ default: () => ({ data: mocks.chats }) }))
vi.mock("@/features/chats/chats", () => ({ default: {} }))
vi.mock("@/features/chats/chatsActions", () => ({ addChatParticipantsFlow: vi.fn() }))
vi.mock("@/features/notes/queries/useNotesQuery", () => ({
	useCachedNote: () => mocks.note,
	notesQueryGet: () => (mocks.note ? [mocks.note] : undefined)
}))
vi.mock("@/features/notes/notes", () => ({
	default: {
		setParticipantPermission: mocks.setParticipantPermission,
		removeParticipant: mocks.removeParticipant
	}
}))
vi.mock("@/features/contacts/contactsSelect", () => ({ selectContacts: vi.fn() }))
vi.mock("@/features/contacts/contactsActions", () => ({ buildBlockToggleMenuAction: () => ({}) }))
vi.mock("@/features/contacts/hooks/useBlockedUsers", () => ({ default: () => ({ userIds: new Set() }) }))

import { act, cleanup, render } from "@testing-library/react"
import { type ChatParticipant } from "@filen/sdk-rs"
import { type NoteParticipant } from "@/types"
import { type ListRowProps } from "@/components/ui/listRow"
import { type MenuButton } from "@/components/ui/menu"
import { type BulkActionParams } from "@/lib/bulkOps"
import { type ParticipantListProps } from "@/components/participants/participantList"
import ParticipantRow from "@/components/participants/participantRow"
import ChatParticipants from "@/features/chats/screens/chatParticipants"
import NoteParticipants from "@/features/notes/screens/noteParticipants"
import useChatParticipantsStore from "@/features/chats/store/useChatParticipants.store"
import useNoteParticipantsStore from "@/features/notes/store/useNoteParticipants.store"

const person = (userId: bigint) => ({ userId, email: `${userId}@example.com` })
const people = (...userIds: bigint[]) => userIds.map(person)

const screens = [
	{
		name: "chat",
		Screen: ChatParticipants,
		setParticipants: (participants: unknown[]) => {
			mocks.chats = [{ uuid: "u1", ownerId: 1n, participants }]
		},
		select: (participants: unknown[]) =>
			useChatParticipantsStore.getState().selectAllChatParticipants(participants as ChatParticipant[]),
		selected: () => useChatParticipantsStore.getState().selectedChatParticipants.map(p => p.userId)
	},
	{
		name: "note",
		Screen: NoteParticipants,
		setParticipants: (participants: unknown[]) => {
			mocks.note = { uuid: "u1", ownerId: 1n, participants }
		},
		select: (participants: unknown[]) =>
			useNoteParticipantsStore.getState().selectAllNoteParticipants(participants as NoteParticipant[]),
		selected: () => useNoteParticipantsStore.getState().selectedNoteParticipants.map(p => p.userId)
	}
]

beforeEach(() => {
	mocks.chats = undefined
	mocks.note = undefined
	mocks.row = null
	mocks.list = null
	mocks.counts = []
	mocks.runBulk.mockReset()
	mocks.setParticipantPermission.mockReset()
	mocks.removeParticipant.mockReset()
	useChatParticipantsStore.getState().clearSelectedChatParticipants()
	useNoteParticipantsStore.getState().clearSelectedNoteParticipants()
})

afterEach(() => {
	cleanup()
})

describe.each(screens)("$name participants that leave", ({ Screen, setParticipants, select, selected }) => {
	it("leave the selection", () => {
		setParticipants(people(1n, 2n, 3n))

		const { rerender } = render(<Screen key="screen" />)

		act(() => select(people(2n, 3n)))

		expect(selected()).toEqual([2n, 3n])

		setParticipants(people(1n, 3n))
		rerender(<Screen key="screen" />)

		expect(selected()).toEqual([3n])
	})

	it("cannot be selected through a menu opened before they left", () => {
		setParticipants(people(1n, 3n))
		render(<Screen />)
		act(() => select(people(2n, 3n)))

		expect(selected()).toEqual([3n])
	})
})

describe("note bulk actions", () => {
	const noteOf = (...participants: unknown[]) => {
		mocks.note = { uuid: "u1", ownerId: 1n, participants: [person(1n), ...participants] }
	}
	const withPermission = (userId: bigint, permissionsWrite: boolean) => ({ ...person(userId), permissionsWrite })
	const bulkButtons = () => mocks.list?.owner?.bulkButtons ?? []
	const press = async (buttons: MenuButton[], id: string) =>
		await buttons
			.flatMap(button => [button, ...(button.subButtons ?? [])])
			.find(button => button.id === id)
			?.onPress?.()

	beforeEach(() => {
		mocks.runBulk.mockImplementation(async ({ items, op }: BulkActionParams<unknown>) => {
			await Promise.all(items.map(op))
		})
	})

	it.each([
		{ name: "in the menu built after the change", stale: false },
		{ name: "in a menu opened before the change", stale: true }
	])("act on a permission changed after the selection, $name", async ({ stale }) => {
		noteOf(withPermission(2n, false), withPermission(3n, true))

		const { rerender } = render(<NoteParticipants key="screen" />)

		act(() =>
			useNoteParticipantsStore
				.getState()
				.selectAllNoteParticipants([withPermission(2n, false), withPermission(3n, true)] as NoteParticipant[])
		)

		const openedBefore = bulkButtons()

		noteOf(withPermission(2n, true), withPermission(3n, true))
		rerender(<NoteParticipants key="screen" />)

		await press(stale ? openedBefore : bulkButtons(), "bulkPermissionRead")

		expect(mocks.setParticipantPermission.mock.calls.map(([params]) => params)).toEqual([
			expect.objectContaining({ participant: withPermission(2n, true), permissionsWrite: false }),
			expect.objectContaining({ participant: withPermission(3n, true), permissionsWrite: false })
		])
	})

	it("skip a participant who left while the menu was open", async () => {
		noteOf(withPermission(2n, false), withPermission(3n, false))
		render(<NoteParticipants />)
		act(() =>
			useNoteParticipantsStore
				.getState()
				.selectAllNoteParticipants([withPermission(2n, false), withPermission(3n, false)] as NoteParticipant[])
		)

		noteOf(withPermission(3n, false))

		await press(bulkButtons(), "bulkRemove")

		expect(mocks.removeParticipant.mock.calls.map(([params]) => params.participantUserId)).toEqual([3n])
	})

	it("count only the participants still on the note", () => {
		noteOf(withPermission(2n, false), withPermission(3n, false))

		const { rerender } = render(<NoteParticipants key="screen" />)

		act(() =>
			useNoteParticipantsStore
				.getState()
				.selectAllNoteParticipants([withPermission(2n, false), withPermission(3n, false)] as NoteParticipant[])
		)

		expect(mocks.counts.at(-1)).toBe(2)

		mocks.counts = []
		noteOf(withPermission(3n, false))
		rerender(<NoteParticipants key="screen" />)

		expect(new Set(mocks.counts)).toEqual(new Set([1]))
	})
})

describe("ParticipantRow press target", () => {
	const onToggleSelect = vi.fn()
	const mountRow = (areOthersSelected?: boolean) =>
		render(
			<ParticipantRow
				email="a@example.com"
				displayName="A"
				ownerActions={
					areOthersSelected === undefined ? undefined : { isSelected: false, areOthersSelected, onToggleSelect, menuActions: [] }
				}
			/>
		)

	it("does not exist for someone who cannot select", () => {
		mountRow()

		expect(mocks.row?.onPress).toBeUndefined()
	})

	it("takes a press only while others are selected", () => {
		mountRow(false)

		expect(mocks.row?.pressEnabled).toBe(false)

		cleanup()
		mountRow(true)

		expect(mocks.row?.pressEnabled).toBe(true)

		mocks.row?.onPress?.()

		expect(onToggleSelect).toHaveBeenCalledTimes(1)
	})
})
