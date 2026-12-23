// @vitest-environment happy-dom

// The Contacts screen's selection: it follows the live rows, a row is a press target only while a tap selects, and the
// header is the shared modal one. The query hooks are real, over a seeded cache.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

const mocks = vi.hoisted(() => ({
	selectOptions: null as { id: string; userIdsToExclude?: number[] } | null,
	header: null as SettingsHeaderProps | null,
	rows: new Map<string, ListRowProps>(),
	menus: [] as MenuButton[][]
}))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@/queries/client", async () => await (await import("@/tests/mocks/queryClient")).createQueryClientMock())
vi.mock("@/lib/auth", () => ({ default: { getSdkClients: () => new Promise(() => {}) } }))
vi.mock("@/lib/events", () => ({ default: { emit: vi.fn() } }))
vi.mock("@/lib/router", () => ({ router: { push: vi.fn() }, goBackIfPossible: vi.fn() }))
vi.mock("@/lib/prompts", () => ({ default: { alert: vi.fn() } }))
vi.mock("@/lib/bulkOps", () => ({ runBulk: vi.fn() }))
vi.mock("@/lib/confirmedAction", () => ({ confirmedAction: () => () => {} }))
vi.mock("expo-router", () => ({ useFocusEffect: () => {} }))
vi.mock("@/hooks/useDismissStack", () => ({ default: () => () => {} }))
vi.mock("@/hooks/useIsOnline", () => ({ default: () => true }))
vi.mock("@/hooks/useOnUnmountWithLatest", () => ({ default: () => {} }))
vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: () => ({ color: "#000" }) }))
vi.mock("@/components/ui/view", () => ({ default: ({ children }: { children?: ReactNode }) => children }))
vi.mock("@/components/ui/button", () => ({ default: () => null }))
vi.mock("@/components/ui/avatar", () => ({ default: () => null }))
vi.mock("@/components/ui/pressables", () => ({ PressableScale: () => null }))
vi.mock("@/components/ui/fullScreenLoadingModal", () => ({ runWithLoading: vi.fn() }))
vi.mock("@/components/ui/ellipsisMenuTrigger", () => ({ default: () => null }))
vi.mock("@/components/ui/listEmpty", () => ({ default: () => null, NoResultsEmpty: () => null, LoadErrorEmpty: () => null }))
vi.mock("@expo/vector-icons/Ionicons", () => ({ default: () => null }))
vi.mock("@/components/ui/safeAreaView", () => ({ ScreenBody: ({ children }: { children?: ReactNode }) => children }))
vi.mock("@/components/ui/header", () => ({
	default: () => {
		throw new Error("Contacts uses the shared modal header")
	}
}))
vi.mock("@/components/ui/settingsHeader", () => ({
	default: (props: SettingsHeaderProps) => {
		mocks.header = props

		return null
	}
}))
vi.mock("@/components/ui/menu", () => ({
	default: ({ buttons }: { buttons: MenuButton[] }) => {
		mocks.menus.push(buttons)

		return null
	}
}))
vi.mock("@/components/ui/listRow", () => ({
	default: (props: ListRowProps) => {
		mocks.rows.set(String(props.subtitle), props)

		return props.trailing
	},
	ListRowSectionHeader: () => null
}))
vi.mock("@/components/ui/virtualList", () => ({
	default: ({ data, renderItem }: { data: { data: { uuid?: string; id?: string } }[]; renderItem: (info: unknown) => ReactNode }) =>
		data.map((item, index) => <div key={item.data.uuid ?? item.data.id}>{renderItem({ item, index })}</div>)
}))
vi.mock("@/features/chats/chats", () => ({ default: {} }))
vi.mock("@/features/contacts/contactsSelect", () => ({ useSelectOptions: () => mocks.selectOptions }))

import { type ComponentProps, type ReactNode } from "react"
import { act, cleanup, render } from "@testing-library/react"
import { QueryClientProvider } from "@tanstack/react-query"
import queryClient from "@/queries/client"
import type SettingsHeader from "@/components/ui/settingsHeader"
import { type ListRowProps } from "@/components/ui/listRow"
import { type MenuButton } from "@/components/ui/menu"
import { goBackIfPossible } from "@/lib/router"
import Contacts from "@/features/contacts/screens/contacts"
import useContactsStore, { type ContactListItem } from "@/features/contacts/store/useContacts.store"
import { BASE_QUERY_KEY as CONTACTS_KEY, contactsQueryUpdate } from "@/features/contacts/queries/useContacts.query"
import { BASE_QUERY_KEY as REQUESTS_KEY, contactRequestsQueryUpdate } from "@/features/contacts/queries/useContactRequests.query"

type SettingsHeaderProps = ComponentProps<typeof SettingsHeader>
type ContactsData = Parameters<Extract<Parameters<typeof contactsQueryUpdate>[0]["updater"], (...args: never[]) => unknown>>[0]
type RequestsData = Parameters<Extract<Parameters<typeof contactRequestsQueryUpdate>[0]["updater"], (...args: never[]) => unknown>>[0]

const person = (uuid: string, userId = 1n) => ({ uuid, userId, email: `${uuid}@example.com`, lastActive: 0n, timestamp: 0n })
const item = (type: ContactListItem["type"], uuid: string) => ({ type, data: person(uuid) }) as unknown as ContactListItem

const seedContacts = (contacts: unknown[], blocked: unknown[] = []) =>
	contactsQueryUpdate({ updater: { contacts, blocked } as unknown as ContactsData })
const seedRequests = (incoming: unknown[], outgoing: unknown[] = []) =>
	contactRequestsQueryUpdate({ updater: { incoming, outgoing } as unknown as RequestsData })

const select = (...items: ContactListItem[]) => useContactsStore.setState({ selectedContacts: items, bulkMode: true })
const selectedUuids = () => useContactsStore.getState().selectedContacts.map(selected => selected.data.uuid)

const mount = () =>
	render(
		<QueryClientProvider client={queryClient}>
			<Contacts />
		</QueryClientProvider>
	)

// react-query notifies its observers on a timer.
const update = (write: () => void) =>
	act(async () => {
		write()

		await new Promise(resolve => setTimeout(resolve, 0))
	})

beforeEach(() => {
	mocks.selectOptions = null
	mocks.header = null
	mocks.rows.clear()
	mocks.menus.length = 0
	useContactsStore.setState({ selectedContacts: [], bulkMode: false })
	queryClient.clear()
	seedContacts([person("a"), person("b")])
	seedRequests([])
})

afterEach(() => {
	cleanup()
})

describe("contacts that leave the list", () => {
	it("leave the selection, and the last one ends bulk mode", async () => {
		mount()
		await update(() => select(item("contact", "a"), item("contact", "b")))

		await update(() => seedContacts([person("b")]))

		expect(selectedUuids()).toEqual(["b"])
		expect(useContactsStore.getState().bulkMode).toBe(true)

		await update(() => seedContacts([]))

		expect(selectedUuids()).toEqual([])
		expect(useContactsStore.getState().bulkMode).toBe(false)
	})

	it("are matched by type, so a contact that was blocked is no longer selected", async () => {
		mount()
		await update(() => select(item("contact", "a")))
		await update(() => seedContacts([person("b")], [person("a")]))

		expect(selectedUuids()).toEqual([])
	})

	it("covers answered requests", async () => {
		seedRequests([person("in")], [person("out")])
		mount()
		await update(() => select(item("incomingRequest", "in"), item("outgoingRequest", "out")))
		await update(() => seedRequests([], [person("out")]))

		expect(selectedUuids()).toEqual(["out"])
	})

	it("drops a contact that was selected through a menu opened before it left", async () => {
		mount()
		await update(() => select(item("contact", "gone")))

		expect(selectedUuids()).toEqual([])
	})

	it("keeps the selection while a list holds no data", async () => {
		mount()
		await update(() => select(item("contact", "a")))
		await update(() => queryClient.removeQueries({ queryKey: [CONTACTS_KEY] }))
		cleanup()
		mount()
		await update(() => {})

		expect(queryClient.getQueryData([CONTACTS_KEY])).toBeUndefined()
		expect(selectedUuids()).toEqual(["a"])
	})

	it("still follows the contacts when the requests could not be read", async () => {
		queryClient.removeQueries({ queryKey: [REQUESTS_KEY] })
		mount()
		await update(() => select(item("contact", "a"), item("contact", "b")))
		await update(() => seedContacts([person("a")]))

		expect(selectedUuids()).toEqual(["a"])
	})
})

describe("contact row", () => {
	const row = (uuid: string) => mocks.rows.get(`${uuid}@example.com`)

	it("takes a press only in selection mode", async () => {
		mount()
		await update(() => {})

		expect(row("a")?.pressEnabled).toBe(false)

		await update(() => select(item("contact", "b")))

		expect(row("a")?.pressEnabled).toBe(true)

		await update(() => row("a")?.onPress?.())

		expect(selectedUuids()).toEqual(["b", "a"])
	})

	it("takes no press in the picker when the contact is excluded", async () => {
		mocks.selectOptions = { id: "pick", userIdsToExclude: [1] }
		seedContacts([person("a", 1n), person("b", 2n)])
		mount()
		await update(() => {})

		expect(row("a")?.pressEnabled).toBe(false)
		expect(row("b")?.pressEnabled).toBe(true)
	})

	it("names the menu entry that withdraws a sent request", async () => {
		seedContacts([])
		seedRequests([], [person("out")])
		mount()
		await update(() => {})

		expect(mocks.menus.at(-1)?.find(button => button.id === "cancel")?.title).toBe("cancel_request")
	})
})

describe("contacts header", () => {
	it("leaves the dismiss control to the shared header outside of bulk mode", async () => {
		mount()
		await update(() => {})

		expect(mocks.header?.leftItems).toBeUndefined()
		expect(mocks.header?.onDismiss).toBe(goBackIfPossible)
	})

	it("offers to clear the selection in bulk mode", async () => {
		mount()
		await update(() => select(item("contact", "a")))

		expect(mocks.header?.leftItems).toMatchObject([{ type: "clearSelection" }])
	})
})
