// @vitest-environment jsdom

// A second Message on a contact whose first is still running does nothing, from the row button or the shortcut.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import type { Contact } from "@filen/sdk-rs"
import type { VoidActionOutcome } from "@/lib/actions/outcome"

const { messageContact, actions, data } = vi.hoisted(() => ({
	messageContact: vi.fn<(contact: { uuid: string }) => Promise<VoidActionOutcome>>(),
	actions: new Map<string, (event: { preventDefault: () => void }) => void>(),
	data: {
		contacts: ["a", "b"].map((name, index) => ({
			uuid: `contact-${name}`,
			userId: BigInt(index + 1),
			email: `${name}@example.com`,
			nickName: "",
			avatar: undefined,
			lastActive: 0n,
			timestamp: 0n
		}))
	}
}))

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn(), dismiss: vi.fn() }) }))
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn(), useRouterState: () => "/contacts" }))
vi.mock("@/lib/keymap/useAction", () => ({
	useAction: (id: string, handler: (event: { preventDefault: () => void }) => void) => {
		actions.set(id, handler)
	},
	OUTSIDE_OVERLAYS: {}
}))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => true }))
vi.mock("@/features/contacts/lib/actions", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/contacts/lib/actions")>()),
	messageContact
}))
vi.mock("@/features/contacts/queries/contacts", () => ({
	useContactsQuery: () => ({ status: "success", data: { contacts: data.contacts as unknown as Contact[], blocked: [] } }),
	useContactRequestsQuery: () => ({ status: "success", data: { incoming: [], outgoing: [] } })
}))

import "@/lib/i18n"
import { stubElementSize } from "@/tests/stubElementSize"
import { ContactsList } from "@/features/contacts/components/contactsList"

let restoreSize: () => void = () => undefined

beforeAll(() => {
	restoreSize = stubElementSize({ clientHeight: 600, clientWidth: 600 })
})

afterAll(() => {
	restoreSize()
})

beforeEach(() => {
	messageContact.mockReset()
})

afterEach(cleanup)

function messageButton(index: number): HTMLElement {
	const button = screen.getAllByRole("button", { name: "Message" })[index]

	if (button === undefined) {
		throw new Error("no Message button")
	}

	return button
}

describe("ContactsList Message", () => {
	it.each<VoidActionOutcome>([{ status: "success" }, { status: "error", dto: { species: "plain", message: "nope", label: "nope" } }])(
		"holds the contact until its run ends with $status, and no other contact",
		async outcome => {
			let settle: (outcome: VoidActionOutcome) => void = () => undefined

			messageContact.mockImplementation(
				() =>
					new Promise(resolve => {
						settle = resolve
					})
			)

			render(createElement(ContactsList, { section: "contacts" }))

			const [first] = screen.getAllByRole("option")

			if (first === undefined) {
				throw new Error("no rows")
			}

			// Selected, so the shortcut targets it.
			fireEvent.click(first)
			fireEvent.click(messageButton(0))
			fireEvent.click(messageButton(0))
			act(() => {
				actions.get("contacts.message")?.({ preventDefault: () => undefined })
			})

			expect(messageContact.mock.calls.map(([contact]) => contact.uuid)).toEqual(["contact-a"])

			await act(async () => {
				settle(outcome)
				await Promise.resolve()
			})

			fireEvent.click(messageButton(0))
			fireEvent.click(messageButton(1))

			expect(messageContact.mock.calls.map(([contact]) => contact.uuid)).toEqual(["contact-a", "contact-a", "contact-b"])
		}
	)
})
