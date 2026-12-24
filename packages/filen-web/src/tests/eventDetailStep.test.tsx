// @vitest-environment jsdom

import { useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { QueryClientProvider } from "@tanstack/react-query"
import type { Dir, File, UserEvent } from "@filen/sdk-rs"
import "@/lib/i18n"

const sdk = vi.hoisted(() => ({
	getUserEvent: vi.fn<(uuid: string) => Promise<UserEvent>>(),
	getFile: vi.fn<(uuid: string) => Promise<File | undefined>>(),
	getDirectory: vi.fn<(uuid: string) => Promise<Dir | undefined>>()
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: sdk }))
vi.mock("@/queries/client", async () => ({ queryClient: (await import("@/tests/testQueryClient")).createTestQueryClient() }))
vi.mock("@/queries/persist", () => ({
	persister: { persistQuery: vi.fn() },
	noDiskPersister: <T,>(queryFn: (context: unknown) => T, context: unknown) => queryFn(context)
}))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => true }))

import { queryClient } from "@/queries/client"
import { EventDetailDialog } from "@/features/settings/components/events/eventDetailDialog"
import { driveNamesQueryKey } from "@/features/drive/queries/drive"
import { registerAllActions } from "@/lib/keymap/actions"
import { testUuid } from "@/tests/support/uuid"
import type { EventEntry } from "@/features/settings/lib/eventsPagination"

registerAllActions()

const UUIDS = [testUuid("one"), testUuid("two"), testUuid("three")]

function entryAt(index: number): EventEntry {
	const uuid = UUIDS[index] ?? testUuid("none")

	return {
		type: "ok",
		key: uuid,
		timestamp: 1_700_000_000_000n,
		event: {
			type: "ok",
			id: BigInt(index),
			timestamp: 1_700_000_000_000n,
			uuid,
			kind: {
				type: "fileUploaded",
				ip: "203.0.113.7",
				userAgent: "test",
				metadata: {
					type: "decoded",
					data: { name: `report-${String(index)}.pdf`, mime: "application/pdf", modified: 0n, size: 1n, key: "key", version: 2 }
				},
				uuid: testUuid(`file${String(index)}`),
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
			}
		}
	}
}

// Steps through the three events as the events list does. An index in `unloaded` has no entry, as a deep link has none.
function Steps({ unloaded, onStep }: { unloaded: number | undefined; onStep: (direction: 1 | -1) => void }) {
	const [index, setIndex] = useState(0)

	return (
		<EventDetailDialog
			eventUuid={UUIDS[index] ?? null}
			entry={index === unloaded ? null : entryAt(index)}
			waitForList={false}
			onClose={() => undefined}
			onStep={direction => {
				onStep(direction)
				setIndex(prev => Math.min(UUIDS.length - 1, Math.max(0, prev + direction)))
			}}
		/>
	)
}

async function renderSteps(unloaded?: number) {
	const onStep = vi.fn<(direction: 1 | -1) => void>()

	render(
		<QueryClientProvider client={queryClient}>
			<Steps
				unloaded={unloaded}
				onStep={onStep}
			/>
		</QueryClientProvider>
	)

	// The popup takes focus a frame after it opens.
	await waitFor(() => {
		expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true)
	})

	return onStep
}

function pressFocused(key: "ArrowLeft" | "ArrowRight"): void {
	fireEvent.keyDown(document.activeElement ?? document.body, { key, code: key })
	fireEvent.keyUp(document.activeElement ?? document.body, { key, code: key })
}

function shownTitle(): string | null {
	return screen.getByRole("heading", { level: 2 }).textContent
}

function scroller(): Element | null {
	return screen.getByRole("heading", { level: 2 }).closest('[tabindex="-1"]')
}

beforeEach(() => {
	sdk.getUserEvent.mockReset().mockReturnValue(new Promise(() => undefined))
	sdk.getFile.mockReset().mockReturnValue(new Promise(() => undefined))
	sdk.getDirectory.mockReset().mockReturnValue(new Promise(() => undefined))
})

afterEach(() => {
	cleanup()
	queryClient.clear()
})

describe("EventDetailDialog stepping", () => {
	it("steps on each arrow key pressed, forward and back", async () => {
		const onStep = await renderSteps()

		expect(shownTitle()).toContain("report-0.pdf")

		pressFocused("ArrowRight")
		expect(shownTitle()).toContain("report-1.pdf")

		pressFocused("ArrowRight")
		expect(shownTitle()).toContain("report-2.pdf")

		pressFocused("ArrowLeft")
		expect(shownTitle()).toContain("report-1.pdf")
		expect(onStep.mock.calls).toEqual([[1], [1], [-1]])
	})

	it("focuses the new event's details when the step removed the focused element", async () => {
		await renderSteps()

		act(() => {
			screen.getByRole("button", { name: "Copy details" }).focus()
		})
		pressFocused("ArrowRight")

		expect(scroller()).not.toBeNull()
		expect(document.activeElement).toBe(scroller())
	})

	it("leaves focus on an element that outlives the step", async () => {
		await renderSteps()

		const close = screen.getByRole("button", { name: "Close" })

		act(() => {
			close.focus()
		})
		pressFocused("ArrowRight")

		expect(shownTitle()).toContain("report-1.pdf")
		expect(document.activeElement).toBe(close)
	})

	it("focuses the popup for an event still being read, so the next key steps on", async () => {
		await renderSteps(1)

		pressFocused("ArrowRight")
		expect(document.activeElement).toBe(screen.getByRole("dialog"))

		pressFocused("ArrowRight")
		expect(shownTitle()).toContain("report-2.pdf")
		expect(document.activeElement).toBe(scroller())
	})

	// A browser drops the focus of a natively disabled button to the page, where the dialog's keys end; jsdom keeps it.
	it("keeps Show in Cloud Drive focusable while it looks the item up and once the item is gone", async () => {
		const lookup = Promise.withResolvers<File | undefined>()

		sdk.getFile.mockReturnValue(lookup.promise)
		await renderSteps()

		const show = screen.getByRole<HTMLButtonElement>("button", { name: "Show in Cloud Drive" })

		act(() => {
			show.focus()
		})
		fireEvent.click(show)

		expect(show.getAttribute("aria-disabled")).toBe("true")
		expect(show.disabled).toBe(false)

		await act(async () => {
			lookup.resolve(undefined)
			await lookup.promise
		})

		await screen.findByRole("status")
		expect(show.getAttribute("aria-disabled")).toBe("true")
		expect(show.disabled).toBe(false)
		expect(document.activeElement).toBe(show)

		fireEvent.click(show)
		expect(sdk.getFile).toHaveBeenCalledTimes(1)

		pressFocused("ArrowRight")
		expect(shownTitle()).toContain("report-1.pdf")
		expect(document.activeElement).toBe(scroller())
	})

	it("keeps Open location focusable while it looks the directory up", async () => {
		queryClient.setQueryData(driveNamesQueryKey("drive", testUuid("docs")), "Documents")
		await renderSteps()

		const open = screen.getByRole<HTMLButtonElement>("button", { name: "Open location" })

		act(() => {
			open.focus()
		})
		fireEvent.click(open)

		expect(open.getAttribute("aria-disabled")).toBe("true")
		expect(open.disabled).toBe(false)
		expect(document.activeElement).toBe(open)

		pressFocused("ArrowRight")
		expect(shownTitle()).toContain("report-1.pdf")
	})

	it("steps on after a retry, which replaces the focused Try again button", async () => {
		sdk.getUserEvent.mockRejectedValueOnce({ species: "sdk", kind: "Reqwest", label: "reset", message: "reset" })
		await renderSteps(1)

		pressFocused("ArrowRight")

		const retry = await screen.findByRole("button", { name: "Try again" })

		act(() => {
			retry.focus()
		})
		fireEvent.click(retry)

		await waitFor(() => {
			expect(retry.isConnected).toBe(false)
		})
		expect(document.activeElement).toBe(screen.getByRole("dialog"))

		pressFocused("ArrowRight")
		expect(shownTitle()).toContain("report-2.pdf")
	})

	// The list brings the entry of a deep-linked event later, which replaces the body for the same event.
	function deepLinked(entry: EventEntry | null, waitForList: boolean) {
		return (
			<QueryClientProvider client={queryClient}>
				<EventDetailDialog
					eventUuid={UUIDS[0] ?? null}
					entry={entry}
					waitForList={waitForList}
					onClose={() => undefined}
					onStep={() => undefined}
				/>
			</QueryClientProvider>
		)
	}

	it("moves focus from the popup to the details once the list brings a deep-linked event", async () => {
		const { rerender } = render(deepLinked(null, true))
		const dialog = await screen.findByRole("dialog")

		await waitFor(() => {
			expect(dialog.contains(document.activeElement)).toBe(true)
		})
		act(() => {
			dialog.focus()
		})
		rerender(deepLinked(entryAt(0), false))

		expect(scroller()).not.toBeNull()
		expect(document.activeElement).toBe(scroller())
	})

	it("focuses the new details when the list replaces those of an event read alone", async () => {
		const entry = entryAt(0)

		if (entry.type !== "ok") {
			throw new Error("expected a decoded entry")
		}

		sdk.getUserEvent.mockResolvedValue(entry.event)

		const { rerender } = render(deepLinked(null, false))
		const copy = await screen.findByRole("button", { name: "Copy details" })

		await waitFor(() => {
			expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true)
		})
		act(() => {
			copy.focus()
		})
		rerender(deepLinked(entry, false))

		expect(copy.isConnected).toBe(false)
		expect(document.activeElement).toBe(scroller())
	})
})
