// @vitest-environment happy-dom

// What each list says when it has no rows: a read that failed with nothing cached must offer a retry, while a
// list known to be empty keeps its own empty state. The query hooks are real, over a spied SDK boundary.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

const mocks = vi.hoisted(() => ({
	sdk: {
		listNotes: vi.fn(),
		listNoteTags: vi.fn(),
		getContacts: vi.fn(),
		getBlockedContacts: vi.fn(),
		listIncomingContactRequests: vi.fn(),
		listOutgoingContactRequests: vi.fn(),
		getUserEvents: vi.fn(),
		listFileVersions: vi.fn()
	},
	listPhotos: vi.fn(),
	params: {} as Record<string, string>,
	viewMode: "notes",
	setSearchQuery: null as ((query: string) => void) | null
}))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@filen/sdk-rs", async () => ({
	...(await import("@/tests/mocks/sdkRs")),
	UserEventResult_Tags: { Ok: "Ok", Err: "Err" }
}))
vi.mock("@/queries/client", async () => await (await import("@/tests/mocks/queryClient")).createQueryClientMock({ trackServerReads: true }))
vi.mock("@/lib/auth", () => ({
	default: { getSdkClients: async () => ({ authedSdkClient: mocks.sdk }), isSessionActive: () => true },
	useStringifiedClient: () => ({ userId: 1n })
}))
vi.mock("@/lib/cache", () => ({ default: { fileUuidToNormalFile: new Map([["f1", {}]]) } }))
vi.mock("@/lib/serializer", () => ({
	serializeRouteParam: JSON.stringify,
	deserializeRouteParam: (param?: string) => (param ? JSON.parse(param) : null)
}))
vi.mock("@/lib/router", () => ({ router: { push: vi.fn() } }))
vi.mock("@/lib/time", () => ({ formatRelativeTime: () => "", simpleDate: () => "" }))
vi.mock("@/lib/confirmedAction", () => ({ confirmedAction: () => () => {} }))
vi.mock("@/lib/bulkOps", () => ({ runBulk: vi.fn() }))
vi.mock("@/lib/sort", () => ({
	notesSorter: { group: (notes: { uuid: string }[]) => notes.map(note => ({ type: "note", ...note })) },
	itemSorter: { sortItems: (items: unknown[]) => items },
	captureTimestamp: () => 0
}))
vi.mock("react-native", async () => ({ ...(await import("@/tests/mocks/reactNative")), ActivityIndicator: () => null }))
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }))
vi.mock("expo-router", () => ({ useLocalSearchParams: () => mocks.params, useFocusEffect: () => {}, useIsFocused: () => true }))

vi.mock("@/hooks/useDismissStack", () => ({ default: () => () => {} }))
vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: () => ({ color: "#000" }) }))
vi.mock("@/hooks/useIsOnline", () => ({ default: () => true }))
vi.mock("@/hooks/useClearSelectionOnFocusChange", () => ({ default: () => {} }))
vi.mock("@/hooks/useRefetchAfterSocketGap", () => ({ default: () => {} }))
vi.mock("@/hooks/useOnUnmountWithLatest", () => ({ default: () => {} }))
vi.mock("@/hooks/useViewLayout", () => ({ default: () => ({ layout: { width: 100 }, onLayout: () => {} }) }))
vi.mock("@/hooks/useDrivePath", () => ({ default: () => ({ type: "photos", uuid: null }) }))
vi.mock("@/hooks/useFileKindVerdict", () => ({ useFileKindVerdicts: () => new Map() }))

vi.mock("@/components/ui/view", () => ({ default: ({ children }: { children?: ReactNode }) => children }))
vi.mock("@/components/ui/text", () => ({ default: ({ children }: { children?: ReactNode }) => createElement("span", null, children) }))
vi.mock("@/components/ui/button", () => ({
	default: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) =>
		createElement("button", { onClick: onPress }, children)
}))
vi.mock("@expo/vector-icons/Ionicons", () => ({ default: () => null }))
vi.mock("@/components/ui/safeAreaView", () => ({
	default: ({ children }: { children?: ReactNode }) => children,
	ScreenBody: ({ children }: { children?: ReactNode }) => children
}))
vi.mock("@/components/lazyWrapper", () => ({ LazyWrapper: ({ children }: { children?: ReactNode }) => children }))
vi.mock("@/components/dismissStack", () => ({ default: () => null }))
vi.mock("@/components/ui/settingsHeader", () => ({ default: () => null }))
vi.mock("@/components/ui/listRow", () => ({ default: () => null, ListRowSectionHeader: () => null }))
vi.mock("@/components/ui/menu", () => ({ default: () => null }))
vi.mock("@/components/ui/selectAllMenuButton", () => ({ selectAllMenuButton: () => ({}) }))
vi.mock("@/components/ui/ellipsisMenuTrigger", () => ({ default: () => null }))
vi.mock("@/components/ui/virtualList", () => ({
	default: ({ data, loading, keyExtractor, emptyComponent }: VirtualListProps) => {
		if (loading) {
			return "spinner"
		}

		return data.length > 0 ? data.map(item => `[${keyExtractor(item)}]`).join("") : emptyComponent()
	}
}))

vi.mock("@/features/notes/notesViewModePreference", () => ({ useNotesViewMode: () => [mocks.viewMode] }))
vi.mock("@/features/notes/notesTagsSortPreference", () => ({ useNotesTagsSortBy: () => ["nameAsc"] }))
vi.mock("@/features/notes/notesOffline", () => ({ default: { sync: vi.fn() } }))
vi.mock("@/features/notes/store/useNotesOffline.store", () => ({
	default: (selector: (state: unknown) => unknown) => selector({ marked: {} })
}))
vi.mock("@/features/notes/components/notesActions", () => ({ createNoteFlow: vi.fn(), createTagFlow: vi.fn() }))
vi.mock("@/features/notes/components/note", () => ({ default: () => null }))
vi.mock("@/features/notes/components/tag", () => ({ default: () => null }))
vi.mock("@/features/notes/components/header", () => ({ default: SearchHeader }))
vi.mock("@/features/contacts/hooks/useBlockedUsers", () => ({
	default: () => EMPTY_BLOCKED_USERS
}))
vi.mock("@/features/contacts/contactsActions", () => ({ addContactFlow: vi.fn() }))
vi.mock("@/features/contacts/contactsSelect", () => ({
	useSelectOptions: () => (mocks.params["selectOptions"] ? { id: "pick" } : null)
}))
vi.mock("@/features/contacts/components/contactsHeader", () => ({ default: SearchHeader }))
vi.mock("@/features/contacts/components/contactRow", () => ({ default: () => null }))
vi.mock("@/features/events/eventDetails", () => ({ eventKindToReadable: () => "" }))
vi.mock("@/features/drive/drive", () => ({ default: {} }))
vi.mock("@/features/drive/hooks/useDriveListingGapRefetch", () => ({ default: () => {} }))
vi.mock("@/features/drive/queries/useDriveItems.query", () => ({
	default: () => useQuery({ queryKey: ["photos"], queryFn: () => mocks.listPhotos() })
}))
vi.mock("@/features/cameraUpload/cameraUpload", () => ({
	default: { sync: vi.fn() },
	useCameraUploadConfig: () => ({ config: { enabled: true, remoteDir: {}, onlyWhileCharging: false } })
}))
vi.mock("@/features/cameraUpload/remoteListing", () => ({ remoteListingPosition: () => 0 }))
vi.mock("@/features/cameraUpload/queries/useCameraUploadDestination.query", () => ({
	useCameraUploadDestination: () => ({ usable: true, loading: false })
}))
vi.mock("@/features/photos/photosGridTiles", () => ({ usePhotosGridTiles: () => [3], clampPhotosGridTiles: (tiles: number) => tiles }))
vi.mock("@/features/photos/utils", () => ({ holdsAnyOf: () => false, isPhotoGridItem: () => true }))
vi.mock("@/features/photos/components/photosHeader", () => ({ default: () => null }))
vi.mock("@/features/photos/components/photoItem", () => ({ default: () => null }))
vi.mock("@/features/photos/components/dateRange", () => ({ default: () => null }))
vi.mock("@/features/photos/components/waitingForPower", () => ({ default: () => null }))

import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react"
import { QueryClientProvider, useQuery } from "@tanstack/react-query"
import { createElement, type ComponentType, type ReactNode } from "react"
import { EMPTY_BLOCKED_USERS } from "@filen/shared"
import queryClient from "@/queries/client"
import { BASE_QUERY_KEY as NOTES_KEY } from "@/features/notes/queries/useNotesQuery"
import { BASE_QUERY_KEY as TAGS_KEY } from "@/features/notes/queries/useNotesTags.query"
import { BASE_QUERY_KEY as CONTACTS_KEY } from "@/features/contacts/queries/useContacts.query"
import { BASE_QUERY_KEY as REQUESTS_KEY } from "@/features/contacts/queries/useContactRequests.query"
import { BASE_QUERY_KEY as EVENTS_KEY } from "@/features/events/queries/useEvents.query"
import { BASE_QUERY_KEY as VERSIONS_KEY } from "@/features/drive/queries/useDriveItemVersions.query"
import Notes from "@/features/notes/components"
import Contacts from "@/features/contacts/screens/contacts"
import Events from "@/features/events/screens/events"
import Photos from "@/features/photos/screens/photos"
import FileVersions from "@/features/drive/screens/fileVersions"

type VirtualListProps = {
	data: unknown[]
	loading: boolean
	keyExtractor: (item: unknown) => string
	emptyComponent: () => ReactNode
}

function SearchHeader({ setSearchQuery }: { setSearchQuery: (query: string) => void }) {
	mocks.setSearchQuery = setSearchQuery

	return null
}

function mount(Screen: ComponentType): HTMLElement {
	return render(createElement(QueryClientProvider, { client: queryClient }, createElement(Screen))).container
}

// Resolves once every read of the mounted screen has settled.
async function shown(container: HTMLElement): Promise<string> {
	await waitFor(() => {
		expect(queryClient.isFetching()).toBe(0)
		expect(container.textContent).not.toContain("spinner")
	})

	return container.textContent ?? ""
}

function retry(container: HTMLElement): void {
	const button = [...container.querySelectorAll("button")].find(candidate => candidate.textContent === "try_again")

	if (!button) {
		throw new Error("no retry button")
	}

	fireEvent.click(button)
}

function failEveryRead(): void {
	for (const read of [...Object.values(mocks.sdk), mocks.listPhotos]) {
		read.mockRejectedValue(new Error("unreachable"))
	}
}

beforeEach(() => {
	queryClient.clear()

	for (const read of [...Object.values(mocks.sdk), mocks.listPhotos]) {
		read.mockReset()
		read.mockResolvedValue([])
	}

	mocks.params = {}
	mocks.viewMode = "notes"
})

// No vitest globals, so testing-library's auto-cleanup never runs: unmount observers explicitly.
afterEach(() => {
	cleanup()
})

const FILE_PARAMS = { item: JSON.stringify({ type: "file", data: { uuid: "f1" } }) }

const LISTS: {
	name: string
	Screen: ComponentType
	read: () => ReturnType<typeof vi.fn>
	cached: [unknown[], unknown][]
	error: string
	empty: string
	params?: Record<string, string>
	viewMode?: string
}[] = [
	{
		name: "notes",
		Screen: Notes,
		read: () => mocks.sdk.listNotes,
		cached: [
			[[NOTES_KEY], []],
			[[TAGS_KEY], []]
		],
		error: "could_not_load_notes",
		empty: "no_notes"
	},
	{
		name: "note tags view",
		Screen: Notes,
		read: () => mocks.sdk.listNoteTags,
		cached: [
			[[NOTES_KEY], []],
			[[TAGS_KEY], []]
		],
		error: "note_tags_error",
		empty: "no_tags",
		viewMode: "tags"
	},
	{
		name: "contacts",
		Screen: Contacts,
		read: () => mocks.sdk.getContacts,
		cached: [
			[[CONTACTS_KEY], { contacts: [], blocked: [] }],
			[[REQUESTS_KEY], { incoming: [], outgoing: [] }]
		],
		error: "could_not_load_contacts",
		empty: "no_contacts"
	},
	{
		name: "events",
		Screen: Events,
		read: () => mocks.sdk.getUserEvents,
		cached: [[[EVENTS_KEY], []]],
		error: "could_not_load_events",
		empty: "no_events"
	},
	{
		name: "photos",
		Screen: Photos,
		read: () => mocks.listPhotos,
		cached: [[["photos"], []]],
		error: "could_not_load_photos",
		empty: "no_photos"
	},
	{
		name: "file versions",
		Screen: FileVersions,
		read: () => mocks.sdk.listFileVersions,
		cached: [[[VERSIONS_KEY, { uuid: "f1" }], []]],
		error: "could_not_load_file_versions",
		empty: "no_file_versions",
		params: FILE_PARAMS
	}
]

describe.each(LISTS)("$name", ({ Screen, read, cached, error, empty, params, viewMode }) => {
	beforeEach(() => {
		mocks.params = params ?? {}
		mocks.viewMode = viewMode ?? "notes"
	})

	it("offers a retry when the first read failed, and shows the list once it succeeds", async () => {
		failEveryRead()

		const container = mount(Screen)
		const text = await shown(container)

		expect(text).toContain(error)
		expect(text).not.toContain(empty)

		for (const failed of [...Object.values(mocks.sdk), mocks.listPhotos]) {
			failed.mockClear()
			failed.mockResolvedValue([])
		}

		retry(container)

		await waitFor(() => expect(container.textContent).toContain(empty))
		expect(read()).toHaveBeenCalledTimes(1)
		expect(container.textContent).not.toContain(error)
	})

	it("says the list is empty when the read answered with nothing", async () => {
		const text = await shown(mount(Screen))

		expect(text).toContain(empty)
		expect(text).not.toContain(error)
	})

	it("keeps saying a cached list is empty when only its refresh failed", async () => {
		for (const [queryKey, data] of cached) {
			queryClient.setQueryData(queryKey, data)
		}

		failEveryRead()

		const container = mount(Screen)

		await waitFor(() => expect(read()).toHaveBeenCalled())

		const text = await shown(container)

		expect(text).toContain(empty)
		expect(text).not.toContain(error)
	})
})

describe("search over a list that never loaded", () => {
	it.each([
		{ name: "notes", Screen: Notes, viewMode: "notes", error: "could_not_load_notes" },
		{ name: "note tags", Screen: Notes, viewMode: "tags", error: "note_tags_error" },
		{ name: "contacts", Screen: Contacts, viewMode: "notes", error: "could_not_load_contacts" }
	])("$name reports the failed read, not that nothing matched", async ({ Screen, viewMode, error }) => {
		mocks.viewMode = viewMode
		failEveryRead()

		const container = mount(Screen)

		act(() => mocks.setSearchQuery?.("abc"))

		const text = await shown(container)

		expect(text).toContain(error)
		expect(text).not.toContain("no_results")
	})
})

describe("notes and tags come from two reads", () => {
	it("a failed tags read leaves the notes list alone", async () => {
		mocks.sdk.listNoteTags.mockRejectedValue(new Error("unreachable"))

		expect(await shown(mount(Notes))).toContain("no_notes")
	})

	it("a failed notes read leaves the tags view alone", async () => {
		mocks.viewMode = "tags"
		mocks.sdk.listNotes.mockRejectedValue(new Error("unreachable"))

		expect(await shown(mount(Notes))).toContain("no_tags")
	})

	it("retrying reloads both when both failed", async () => {
		failEveryRead()

		const container = mount(Notes)

		await shown(container)
		mocks.sdk.listNotes.mockClear()
		mocks.sdk.listNoteTags.mockClear()
		retry(container)

		await waitFor(() => expect(mocks.sdk.listNotes).toHaveBeenCalledTimes(1))
		expect(mocks.sdk.listNoteTags).toHaveBeenCalledTimes(1)
	})
})

describe("contacts and requests come from two reads", () => {
	const contact = { uuid: "c1", email: "amy@example.com" }

	function failRequests(): void {
		mocks.sdk.listIncomingContactRequests.mockRejectedValue(new Error("unreachable"))
	}

	it("shows the contacts when only the requests failed", async () => {
		mocks.sdk.getContacts.mockResolvedValue([contact])
		failRequests()

		expect(await shown(mount(Contacts))).toBe("[header-contacts][contact-c1]")
	})

	it("waits for the requests before showing the contacts", async () => {
		let answer: (requests: unknown[]) => void = () => {}

		mocks.sdk.getContacts.mockResolvedValue([contact])
		mocks.sdk.listIncomingContactRequests.mockReturnValue(
			new Promise(resolve => {
				answer = resolve
			})
		)

		const container = mount(Contacts)

		await waitFor(() => expect(queryClient.getQueryData([CONTACTS_KEY])).toBeDefined())
		expect(container.textContent).toBe("spinner")

		answer([{ uuid: "i1", email: "bob@example.com" }])

		expect(await shown(container)).toBe("[header-requests][incomingRequest-i1][header-contacts][contact-c1]")
	})

	it("reports the failure when there are no contacts and the requests failed, and retries both", async () => {
		failRequests()

		const container = mount(Contacts)

		expect(await shown(container)).toContain("could_not_load_contacts")

		mocks.sdk.getContacts.mockClear()
		mocks.sdk.listIncomingContactRequests.mockClear()
		retry(container)

		await waitFor(() => expect(mocks.sdk.getContacts).toHaveBeenCalledTimes(1))
		expect(mocks.sdk.listIncomingContactRequests).toHaveBeenCalledTimes(1)
	})

	it("keeps the contacts on screen while the failed requests are read again", async () => {
		mocks.sdk.getContacts.mockResolvedValue([contact])
		failRequests()

		const container = mount(Contacts)

		await shown(container)

		let answer: (requests: unknown[]) => void = () => {}

		mocks.sdk.listIncomingContactRequests.mockReturnValue(
			new Promise(resolve => {
				answer = resolve
			})
		)

		await act(async () => {
			void queryClient.refetchQueries({ queryKey: [REQUESTS_KEY] })
		})

		await waitFor(() => expect(queryClient.getQueryState([REQUESTS_KEY])?.status).toBe("pending"))
		expect(container.textContent).toBe("[header-contacts][contact-c1]")

		answer([{ uuid: "i1", email: "bob@example.com" }])

		expect(await shown(container)).toBe("[header-requests][incomingRequest-i1][header-contacts][contact-c1]")
	})

	it("shows that it is loading while a retry with nothing to list is under way", async () => {
		failRequests()

		const container = mount(Contacts)

		await shown(container)
		mocks.sdk.listIncomingContactRequests.mockReturnValue(new Promise(() => {}))
		retry(container)

		await waitFor(() => expect(container.textContent).toBe("spinner"))
	})

	it("the picker does not wait for the requests it never lists", async () => {
		mocks.params = { selectOptions: "pick" }
		mocks.sdk.getContacts.mockResolvedValue([contact])
		mocks.sdk.listIncomingContactRequests.mockReturnValue(new Promise(() => {}))

		const container = mount(Contacts)

		await waitFor(() => expect(container.textContent).toBe("[header-contacts][contact-c1]"))
	})

	it("a search that matches none of the loaded contacts still finds nothing", async () => {
		mocks.sdk.getContacts.mockResolvedValue([contact])
		failRequests()

		const container = mount(Contacts)

		await shown(container)
		act(() => mocks.setSearchQuery?.("zzz"))

		expect(container.textContent).toContain("no_results")
	})

	it("the picker lists no requests, so their failure does not matter to it", async () => {
		mocks.params = { selectOptions: "pick" }
		failRequests()

		expect(await shown(mount(Contacts))).toContain("no_contacts")
	})
})
