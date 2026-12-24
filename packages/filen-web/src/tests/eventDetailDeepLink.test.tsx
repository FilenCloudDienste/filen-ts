// @vitest-environment jsdom

import type { ComponentProps } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { QueryClientProvider } from "@tanstack/react-query"
import type { UserEvent } from "@filen/sdk-rs"
import "@/lib/i18n"

const { getUserEvent, online } = vi.hoisted(() => ({
	getUserEvent: vi.fn<(uuid: string) => Promise<UserEvent>>(),
	online: { value: true }
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { getUserEvent } }))
vi.mock("@/queries/client", async () => ({ queryClient: (await import("@/tests/testQueryClient")).createTestQueryClient() }))
vi.mock("@/queries/persist", () => ({
	persister: { persistQuery: vi.fn() },
	noDiskPersister: <T,>(queryFn: (context: unknown) => T, context: unknown) => queryFn(context)
}))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => online.value }))

import { queryClient } from "@/queries/client"
import { EventDetailDialog } from "@/features/settings/components/events/eventDetailDialog"
import { testUuid } from "@/tests/support/uuid"
import { registerAllActions } from "@/lib/keymap/actions"
import { liveActionIds } from "@/lib/keymap/liveActions"
import { EventDetailRowView } from "@/features/settings/components/events/eventDetailRows"
import type { EventEntry } from "@/features/settings/lib/eventsPagination"

// The dialog binds the event keys.
registerAllActions()

const UUID = testUuid("evt")

function renderDeepLink(waitForList = false) {
	const view = (wait: boolean) => (
		<QueryClientProvider client={queryClient}>
			<EventDetailDialog
				eventUuid={UUID}
				entry={null}
				waitForList={wait}
				onClose={() => undefined}
				onStep={() => undefined}
			/>
		</QueryClientProvider>
	)
	const result = render(view(waitForList))

	return {
		rerender: (wait: boolean) => {
			result.rerender(view(wait))
		}
	}
}

afterEach(() => {
	cleanup()
	queryClient.clear()
	getUserEvent.mockReset()
	online.value = true
})

describe("EventDetailDialog deep link", () => {
	it("waits for the list's first page before reading the event alone", async () => {
		getUserEvent.mockReturnValue(new Promise(() => undefined))

		const { rerender } = renderDeepLink(true)

		expect(getUserEvent).not.toHaveBeenCalled()

		rerender(false)

		await waitFor(() => {
			expect(getUserEvent).toHaveBeenCalledTimes(1)
		})
	})

	it("offers a retry when the read failed, rather than calling the event gone", async () => {
		getUserEvent.mockRejectedValue({ species: "sdk", kind: "Reqwest", label: "connection reset", message: "connection reset" })
		renderDeepLink()

		const retry = await screen.findByRole("button", { name: "Try again" })

		expect(screen.getByText("Couldn't load this event")).toBeTruthy()

		fireEvent.click(retry)

		await waitFor(() => {
			expect(getUserEvent).toHaveBeenCalledTimes(2)
		})
	})

	it("says the event is gone when the server has none", async () => {
		getUserEvent.mockRejectedValue({ species: "sdk", kind: "Server", label: "not found", message: "not found" })
		renderDeepLink()

		expect(await screen.findByText("This event couldn't be found. Events are kept for 30 days.")).toBeTruthy()
		expect(screen.queryByRole("button", { name: "Try again" })).toBeNull()
	})

	it("says it is offline instead of spinning", () => {
		online.value = false
		renderDeepLink()

		expect(screen.getByText("You're offline. This event loads once you're back online.")).toBeTruthy()
	})
})

// An uploaded file's event, which offers Show in Cloud Drive.
function uploadedEntry(): EventEntry {
	const kind = {
		type: "fileUploaded",
		ip: "203.0.113.7",
		userAgent: "test",
		metadata: {
			type: "decoded",
			data: { name: "report.pdf", mime: "application/pdf", modified: 0n, size: 1n, key: "key", version: 2 }
		},
		uuid: testUuid("file"),
		stableUuid: undefined,
		newUuid: undefined,
		parent: testUuid("docs"),
		bucket: undefined,
		region: undefined,
		rm: undefined,
		chunks: 1n,
		version: 2,
		favorited: undefined,
		timestamp: 0n,
		currentUuid: undefined,
		versioned: undefined
	} as const

	return {
		type: "ok",
		key: "1",
		timestamp: 1_700_000_000_000n,
		event: { type: "ok", id: 1n, timestamp: 1_700_000_000_000n, uuid: UUID, kind }
	}
}

describe("EventDetailDialog offline", () => {
	it("settings.showEventInDrive is not offered by the palette while offline, and is again once online", () => {
		const view = () => (
			<QueryClientProvider client={queryClient}>
				<EventDetailDialog
					eventUuid={UUID}
					entry={uploadedEntry()}
					waitForList={false}
					onClose={() => undefined}
					onStep={() => undefined}
				/>
			</QueryClientProvider>
		)
		const { rerender } = render(view())

		expect(liveActionIds(null)).toContain("settings.showEventInDrive")

		online.value = false
		rerender(view())
		expect(liveActionIds(null)).not.toContain("settings.showEventInDrive")
		expect(screen.getByRole("button", { name: "Show in Cloud Drive" }).getAttribute("aria-disabled")).toBe("true")

		online.value = true
		rerender(view())
		expect(liveActionIds(null)).toContain("settings.showEventInDrive")
	})
})

describe("EventDetailRowView offline", () => {
	it("disables Open location offline, which reads the directory from the server", () => {
		const row = { key: "location", label: "Location", value: "Documents", location: testUuid("docs") }
		const view = (onOpenLocation: (uuid: string) => void) => (
			<EventDetailRowView
				row={row}
				locationPending={false}
				onOpenLocation={onOpenLocation}
			/>
		)
		const { rerender } = render(view(() => undefined))

		expect(screen.getByRole("button", { name: "Open location" }).getAttribute("aria-disabled")).not.toBe("true")

		online.value = false
		rerender(view(() => undefined))
		expect(screen.getByRole("button", { name: "Open location" }).getAttribute("aria-disabled")).toBe("true")
	})
})

// jsdom has no layout: only `anywhere` lets a long unbroken name lower the row's min-content width.
describe("EventDetailRowView long names", () => {
	function renderRow(row: ComponentProps<typeof EventDetailRowView>["row"]) {
		render(
			<EventDetailRowView
				row={row}
				locationPending={false}
				onOpenLocation={() => undefined}
			/>
		)
	}

	it("wraps a long directory name inside the Location row", () => {
		const name = "Quarterly_report_".repeat(5)

		renderRow({ key: "location", label: "Location", value: name, location: testUuid("docs") })

		expect(screen.getByText(name).classList).toContain("wrap-anywhere")
	})

	it("keeps a long contact name within its row, so it truncates", () => {
		const name = "Alexandria_".repeat(8)

		renderRow({ key: "contact", label: "Contact", value: "a@example.com", contact: { name, email: "a@example.com" } })

		expect(screen.getByText(name).parentElement?.parentElement?.classList).toContain("max-w-full")
	})
})
