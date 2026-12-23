// @vitest-environment happy-dom

// Writes made while a contacts read is under way, against a real QueryClient with the SDK boundary spied. The
// read's lists were taken before the write, and it lands after it.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

const sdk = vi.hoisted(() => ({
	getContacts: vi.fn(),
	getBlockedContacts: vi.fn(),
	unblockContact: vi.fn(),
	blockContact: vi.fn(),
	deleteContact: vi.fn()
}))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/auth", () => ({ default: { getSdkClients: async () => ({ authedSdkClient: sdk }) } }))
vi.mock("@/queries/client", async () => await (await import("@/tests/mocks/queryClient")).createQueryClientMock())

import { type ReactNode } from "react"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { QueryClientProvider } from "@tanstack/react-query"
import queryClient from "@/queries/client"
import contacts from "@/features/contacts/contacts"
import useContactsQuery, { contactsQueryGet, contactsQueryUpdate } from "@/features/contacts/queries/useContacts.query"

type ContactsData = NonNullable<ReturnType<typeof contactsQueryGet>>

const person = (uuid: string) => ({ uuid, userId: 1n, email: `${uuid}@example.com`, avatar: undefined, nickName: "", timestamp: 0n })
const uuids = (list: "contacts" | "blocked") => contactsQueryGet()?.[list].map(entry => entry.uuid)

// Opens the screen's query over cached lists and leaves its read pending; the returned function lands it.
async function openWithPendingRead(cached: { contacts: string[]; blocked: string[] }) {
	const { promise, resolve } = Promise.withResolvers<unknown[]>()

	contactsQueryUpdate({
		updater: { contacts: cached.contacts.map(person), blocked: cached.blocked.map(person) } as unknown as ContactsData
	})
	sdk.getContacts.mockResolvedValueOnce(cached.contacts.map(person))
	sdk.getBlockedContacts.mockReturnValueOnce(promise)

	const { result } = renderHook(() => useContactsQuery(), {
		wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
	})

	await waitFor(() => expect(sdk.getBlockedContacts).toHaveBeenCalledOnce())

	return async () => {
		await act(async () => resolve(cached.blocked.map(person)))
		await waitFor(() => expect(result.current.isFetching).toBe(false))
	}
}

beforeEach(() => {
	vi.resetAllMocks()
	queryClient.clear()
})

afterEach(() => {
	cleanup()
})

describe("a full contacts read that lands after a write made meanwhile", () => {
	it("does not bring an unblocked person back", async () => {
		const landRead = await openWithPendingRead({ contacts: ["a"], blocked: ["x"] })

		sdk.getContacts.mockResolvedValueOnce([person("a"), person("x")])

		await act(async () => contacts.unblock({ uuid: "x" }))
		await landRead()

		expect(uuids("blocked")).toEqual([])
		expect(uuids("contacts")).toEqual(["a", "x"])
		expect(sdk.getBlockedContacts).toHaveBeenCalledOnce()
	})

	it("keeps a person blocked", async () => {
		const landRead = await openWithPendingRead({ contacts: ["a", "b"], blocked: [] })

		sdk.blockContact.mockResolvedValueOnce("block-record")

		await act(async () => contacts.block(person("b")))
		await landRead()

		expect(uuids("contacts")).toEqual(["a"])
		expect(uuids("blocked")).toEqual(["block-record"])
	})

	it("does not bring a removed contact back", async () => {
		const landRead = await openWithPendingRead({ contacts: ["a", "b"], blocked: [] })

		await act(async () => contacts.delete({ uuid: "b" }))
		await landRead()

		expect(uuids("contacts")).toEqual(["a"])
	})
})

describe("a contacts reread that lands after a write made meanwhile", () => {
	// Starts the reread that follows an accept or unblock and leaves it pending; the returned function lands it.
	async function startPendingReread() {
		const { promise, resolve } = Promise.withResolvers<unknown[]>()

		contactsQueryUpdate({
			updater: { contacts: ["a", "b"].map(person), blocked: [] } as unknown as ContactsData
		})
		sdk.getContacts.mockReturnValueOnce(promise)

		const reread = contacts.refreshContacts()

		await vi.waitFor(() => expect(sdk.getContacts).toHaveBeenCalledOnce())

		return async () => {
			resolve(["a", "b", "c"].map(person))
			await reread
		}
	}

	it("keeps a person blocked", async () => {
		const landReread = await startPendingReread()

		sdk.blockContact.mockResolvedValueOnce("block-record")

		await contacts.block(person("b"))
		await landReread()

		expect(uuids("contacts")).toEqual(["a", "c"])
		expect(uuids("blocked")).toEqual(["block-record"])
		expect(sdk.getContacts).toHaveBeenCalledOnce()
	})

	it("does not bring a removed contact back", async () => {
		const landReread = await startPendingReread()

		await contacts.delete({ uuid: "b" })
		await landReread()

		expect(uuids("contacts")).toEqual(["a", "c"])
		expect(sdk.getContacts).toHaveBeenCalledOnce()
	})

	it("shows a person blocked and unblocked again meanwhile", async () => {
		const landReread = await startPendingReread()

		sdk.blockContact.mockResolvedValueOnce("block-record")
		sdk.getContacts.mockResolvedValueOnce(["a", "b", "c"].map(person))

		await contacts.block(person("b"))

		const unblocked = contacts.unblock({ uuid: "block-record" })

		await vi.waitFor(() => expect(uuids("blocked")).toEqual([]))
		await landReread()
		await unblocked

		expect(uuids("contacts")).toEqual(["a", "b", "c"])
		expect(sdk.getContacts).toHaveBeenCalledTimes(2)
	})
})
