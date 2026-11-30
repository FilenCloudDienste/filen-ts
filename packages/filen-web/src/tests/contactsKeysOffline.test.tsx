// @vitest-environment jsdom

// The contacts write keys are off offline, so the palette offers none of them, and on again once online.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { act, cleanup, render } from "@testing-library/react"
import { QueryClient, onlineManager } from "@tanstack/react-query"
import type { Contact, ContactRequestIn } from "@filen/sdk-rs"

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn(), dismiss: vi.fn() }) }))
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn(), useRouterState: () => "/contacts" }))

const { data } = vi.hoisted(() => ({
	data: {
		contacts: [
			{ uuid: "contact-1", userId: 1n, email: "user1@example.com", nickName: "", avatar: undefined, lastActive: 0n, timestamp: 0n }
		],
		incoming: [{ uuid: "request-1", userId: 2n, email: "request1@example.com", nickName: "", avatar: undefined, timestamp: 0n }]
	}
}))

vi.mock("@/features/contacts/queries/contacts", () => ({
	useContactsQuery: () => ({ status: "success", data: { contacts: data.contacts as unknown as Contact[], blocked: [] } }),
	useContactRequestsQuery: () => ({ status: "success", data: { incoming: data.incoming as unknown as ContactRequestIn[], outgoing: [] } })
}))

import "@/lib/i18n"
import { stubElementSize } from "@/tests/stubElementSize"
import { registerAllActions } from "@/lib/keymap/actions"
import { liveActionIds } from "@/lib/keymap/liveActions"
import { ContactsList } from "@/features/contacts/components/contactsList"

registerAllActions()

const WRITE_KEYS = ["contacts.message", "contacts.remove", "contacts.block", "contacts.accept", "contacts.deny"]

let restoreSize: () => void = () => undefined

beforeAll(() => {
	restoreSize = stubElementSize({ clientHeight: 600, clientWidth: 600 })
})

afterAll(() => {
	restoreSize()
})

afterEach(() => {
	cleanup()
	onlineManager.setOnline(true)
})

describe("ContactsList keys offline", () => {
	it("are not offered by the palette while offline, and are again once online", () => {
		render(createElement(ContactsList, { section: "all" }))

		for (const id of WRITE_KEYS) {
			expect(liveActionIds(null)).toContain(id)
		}

		act(() => {
			onlineManager.setOnline(false)
		})

		for (const id of WRITE_KEYS) {
			expect(liveActionIds(null)).not.toContain(id)
		}

		expect(liveActionIds(null)).toContain("contacts.search")

		act(() => {
			onlineManager.setOnline(true)
		})

		for (const id of WRITE_KEYS) {
			expect(liveActionIds(null)).toContain(id)
		}
	})
})
