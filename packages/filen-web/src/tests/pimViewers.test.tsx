// @vitest-environment jsdom

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { File, UuidStr } from "@filen/sdk-rs"
import { i18n } from "@/lib/i18n"
import { readCalendar } from "@filen/shared/calendarFile"
import { readContacts } from "@filen/shared/contactFile"
import { narrowItem } from "@/features/drive/lib/item"
import { registerAllActions } from "@/lib/keymap/actions"
import { createTestQueryClient, queryClientWrapper } from "@/tests/testQueryClient"

// A calendar opens on its agenda (rows expand to their details) and a contact file on its cards (a list beside the
// selected card when there are several); both read in the worker from the text the page decoded, source a toggle away.

const { text } = vi.hoisted(() => ({ text: { current: "" } }))

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))
vi.mock("@/features/preview/hooks/usePreviewBytes", () => ({
	usePreviewBytes: () => ({ status: "success", bytes: new TextEncoder().encode(text.current), refetch: vi.fn() })
}))
vi.mock("@/features/preview/lib/textFamilyClient", () => ({
	// A file read only as far as the line cap, as the worker reports one.
	readCalendarFile: (value: string) =>
		Promise.resolve(
			value === "TRUNCATED"
				? { ...readCalendar("BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:One\r\nEND:VEVENT"), entriesOmitted: 3, truncated: true }
				: readCalendar(value)
		),
	readContactFile: (value: string) => Promise.resolve(readContacts(value))
}))

const { CalendarViewer } = await import("@/features/preview/components/calendarViewer")
const { ContactViewer } = await import("@/features/preview/components/contactViewer")

registerAllActions()

// The virtualizers size their viewport off its height; without one they render no rows.
const STUBBED = ["offsetHeight", "clientHeight"] as const
const originals = STUBBED.map(name => Object.getOwnPropertyDescriptor(HTMLElement.prototype, name))

beforeAll(() => {
	for (const name of STUBBED) {
		Object.defineProperty(HTMLElement.prototype, name, {
			configurable: true,
			get(this: HTMLElement) {
				return this.classList.contains("overflow-y-auto") ? 600 : 0
			}
		})
	}
})

afterAll(() => {
	STUBBED.forEach((name, index) => {
		const original = originals[index]

		if (original === undefined) {
			Reflect.deleteProperty(HTMLElement.prototype, name)
		} else {
			Object.defineProperty(HTMLElement.prototype, name, original)
		}
	})
})

afterEach(() => {
	cleanup()
})

function itemNamed(name: string) {
	return narrowItem({
		uuid: "file-0000-0000-0000-000000000000",
		stableUUID: undefined,
		parent: "parent-0000-0000-0000-000000000000" as UuidStr,
		size: 100n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 0n,
		chunks: 1n,
		canMakeThumbnail: false,
		meta: { type: "decoded", data: { name, mime: "text/plain", modified: 0n, size: 100n, key: "k", version: 2 } }
	} satisfies File)
}

const wrapper = queryClientWrapper(createTestQueryClient())

describe("CalendarViewer", () => {
	it("lists entries with their recurrence in words and expands one to its details", async () => {
		text.current = [
			"BEGIN:VCALENDAR",
			"X-WR-CALNAME:Team",
			"BEGIN:VEVENT",
			"SUMMARY:Planning",
			"LOCATION:Room 4",
			"DTSTART:20240304",
			"RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;COUNT=10",
			"URL:https://example.com/meet",
			"END:VEVENT",
			"END:VCALENDAR"
		].join("\r\n")

		render(
			<CalendarViewer
				item={itemNamed("team.ics")}
				alt="team.ics"
			/>,
			{ wrapper }
		)

		expect(await screen.findByText(/1 entry/)).toBeTruthy()
		expect(screen.getByRole("button", { name: "Agenda" }).getAttribute("aria-pressed")).toBe("true")
		expect(screen.getAllByText("Every 2 weeks on Monday and Wednesday, 10 times")).toHaveLength(1)

		const row = screen.getByRole("button", { expanded: false })

		fireEvent.click(row)

		expect(row.getAttribute("aria-expanded")).toBe("true")
		expect(screen.getByText("https://example.com/meet")).toBeTruthy()
		expect(screen.getByRole("button", { name: "Copy Link" })).toBeTruthy()
	})

	it("words a recurrence's weekdays and list in the app language, not the browser's", async () => {
		i18n.addResourceBundle(
			"de",
			"preview",
			{
				previewCalendarEveryWeek_other: "Alle {{count}} Wochen",
				previewCalendarOnDays: "am {{days}}",
				previewCalendarTimes_other: "{{count}}-mal"
			},
			true,
			true
		)
		text.current = [
			"BEGIN:VCALENDAR",
			"BEGIN:VEVENT",
			"SUMMARY:Planning",
			"DTSTART:20240304",
			"RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;COUNT=10",
			"END:VEVENT",
			"END:VCALENDAR"
		].join("\r\n")

		try {
			await act(() => i18n.changeLanguage("de"))

			render(
				<CalendarViewer
					item={itemNamed("team.ics")}
					alt="team.ics"
				/>,
				{ wrapper }
			)

			expect(await screen.findByText("Alle 2 Wochen am Montag und Mittwoch, 10-mal")).toBeTruthy()
		} finally {
			await act(() => i18n.changeLanguage("en"))
		}
	})

	it("gives a count past the cap as a lower bound when reading stopped before the file's end", async () => {
		text.current = "TRUNCATED"

		render(
			<CalendarViewer
				item={itemNamed("long.ics")}
				alt="long.ics"
			/>,
			{ wrapper }
		)

		expect(await screen.findByText(/1 entry · at least 3 more not shown/u)).toBeTruthy()
	})

	it("calls a rule with parts it does not describe a custom rule", async () => {
		text.current = [
			"BEGIN:VCALENDAR",
			"BEGIN:VEVENT",
			"SUMMARY:Close the books",
			"DTSTART:20240131",
			"RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=12",
			"END:VEVENT",
			"END:VCALENDAR"
		].join("\r\n")

		render(
			<CalendarViewer
				item={itemNamed("books.ics")}
				alt="books.ics"
			/>,
			{ wrapper }
		)

		expect(await screen.findByText("Every month, custom rule, 12 times")).toBeTruthy()
	})

	it.each([
		["FREQ=MONTHLY;BYMONTHDAY=-1", "Every month on the last day of the month"],
		["FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-1;COUNT=3", "Every year on the last day of the month in February, 3 times"],
		["FREQ=MONTHLY;BYMONTHDAY=-3", "Every month, custom rule"],
		["FREQ=MONTHLY;BYMONTHDAY=15,-1;COUNT=4", "Every month, custom rule, 4 times"],
		["FREQ=MONTHLY;BYMONTHDAY=15", "Every month on day 15"]
	])("words the month days of %s", async (rule, words) => {
		text.current = [
			"BEGIN:VCALENDAR",
			"BEGIN:VEVENT",
			"SUMMARY:Rent",
			"DTSTART:20240131",
			`RRULE:${rule}`,
			"END:VEVENT",
			"END:VCALENDAR"
		].join("\r\n")

		render(
			<CalendarViewer
				item={itemNamed("rent.ics")}
				alt="rent.ics"
			/>,
			{ wrapper }
		)

		expect(await screen.findByText(words)).toBeTruthy()
	})

	it("gives a recurrence's UTC end as a day in the event's own zone, in the row and in the details", async () => {
		text.current = [
			"BEGIN:VCALENDAR",
			"BEGIN:VEVENT",
			"SUMMARY:Standup",
			"DTSTART;TZID=America/New_York:20241202T090000",
			"RRULE:FREQ=WEEKLY;UNTIL=20250101T045959Z",
			"END:VEVENT",
			"END:VCALENDAR"
		].join("\r\n")

		render(
			<CalendarViewer
				item={itemNamed("standup.ics")}
				alt="standup.ics"
			/>,
			{ wrapper }
		)

		const last = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" }).format(Date.UTC(2024, 11, 31))
		const words = `Every week, until ${last}`

		expect(await screen.findByText(words)).toBeTruthy()

		fireEvent.click(screen.getByRole("button", { expanded: false }))

		expect(screen.getAllByText(words)).toHaveLength(2)
	})

	it("says when the calendar has no events", async () => {
		text.current = "BEGIN:VCALENDAR\r\nEND:VCALENDAR"

		render(
			<CalendarViewer
				item={itemNamed("empty.ics")}
				alt="empty.ics"
			/>,
			{ wrapper }
		)

		expect(await screen.findByText("This calendar has no events.")).toBeTruthy()
	})
})

describe("ContactViewer", () => {
	it("shows one contact as a card, its phone and email with Copy", async () => {
		text.current =
			"BEGIN:VCARD\r\nFN:Ada Lovelace\r\nORG:Engines\r\nTEL;TYPE=cell:+44 7700 900123\r\nEMAIL:ada@example.com\r\nEND:VCARD"

		render(
			<ContactViewer
				item={itemNamed("ada.vcf")}
				alt="ada.vcf"
			/>,
			{ wrapper }
		)

		expect(await screen.findByText("Ada Lovelace")).toBeTruthy()
		expect(screen.getByText("Engines")).toBeTruthy()
		expect(screen.getByRole("button", { name: "Copy Phone (cell)" })).toBeTruthy()
		expect(screen.getByRole("button", { name: "Copy Email" })).toBeTruthy()
		expect(screen.queryByRole("listbox")).toBeNull()
	})

	it("lists several contacts beside the selected card", async () => {
		text.current = ["Ada", "Charles"].map(name => `BEGIN:VCARD\r\nFN:${name}\r\nNOTE:About ${name}\r\nEND:VCARD`).join("\r\n")

		render(
			<ContactViewer
				item={itemNamed("people.vcf")}
				alt="people.vcf"
			/>,
			{ wrapper }
		)

		expect(await screen.findByRole("listbox", { name: "2 contacts" })).toBeTruthy()
		expect(screen.getByText("About Ada")).toBeTruthy()
	})

	it("starts another contact's card at its top", async () => {
		text.current = ["Ada", "Charles"].map(name => `BEGIN:VCARD\r\nFN:${name}\r\nNOTE:About ${name}\r\nEND:VCARD`).join("\r\n")

		render(
			<ContactViewer
				item={itemNamed("people.vcf")}
				alt="people.vcf"
			/>,
			{ wrapper }
		)

		const pane = (note: string) => screen.getByText(note).closest(".overflow-y-auto")

		await screen.findByRole("listbox", { name: "2 contacts" })

		const first = pane("About Ada")

		if (first === null) throw new Error("no scroll pane")

		first.scrollTop = 120
		fireEvent.click(screen.getByRole("option", { name: "Charles" }))

		// Queried again: a replaced pane would leave the first one with its old offset.
		expect(pane("About Charles")?.scrollTop).toBe(0)
	})

	it("moves the selection and the one tab stop with the arrow, Home and End keys", async () => {
		text.current = ["Ada", "Charles", "Grace"].map(name => `BEGIN:VCARD\r\nFN:${name}\r\nNOTE:About ${name}\r\nEND:VCARD`).join("\r\n")

		render(
			<ContactViewer
				item={itemNamed("people.vcf")}
				alt="people.vcf"
			/>,
			{ wrapper }
		)

		const listbox = await screen.findByRole("listbox", { name: "3 contacts" })
		const option = (name: string) => screen.getByRole("option", { name })
		const tabStops = () => screen.getAllByRole("option").filter(element => element.tabIndex === 0)

		expect(tabStops()).toEqual([option("Ada")])
		expect(option("Charles").getAttribute("aria-posinset")).toBe("2")
		expect(option("Charles").getAttribute("aria-setsize")).toBe("3")

		fireEvent.keyDown(listbox, { key: "ArrowDown" })

		expect(screen.getByText("About Charles")).toBeTruthy()
		expect(document.activeElement).toBe(option("Charles"))
		expect(tabStops()).toEqual([option("Charles")])

		fireEvent.keyDown(listbox, { key: "End" })

		expect(screen.getByText("About Grace")).toBeTruthy()
		expect(document.activeElement).toBe(option("Grace"))

		fireEvent.keyDown(listbox, { key: "ArrowDown" })

		expect(document.activeElement).toBe(option("Grace"))

		fireEvent.keyDown(listbox, { key: "Home" })

		expect(screen.getByText("About Ada")).toBeTruthy()
		expect(document.activeElement).toBe(option("Ada"))
		expect(tabStops()).toEqual([option("Ada")])
	})

	it("leaves the focus where the user moved it after a key that keeps the selection", async () => {
		text.current = ["Ada", "Charles"].map(name => `BEGIN:VCARD\r\nFN:${name}\r\nNOTE:About ${name}\r\nEND:VCARD`).join("\r\n")

		render(
			<ContactViewer
				item={itemNamed("people.vcf")}
				alt="people.vcf"
			/>,
			{ wrapper }
		)

		const listbox = await screen.findByRole("listbox", { name: "2 contacts" })

		fireEvent.keyDown(listbox, { key: "ArrowUp" })
		expect(document.activeElement).toBe(screen.getByRole("option", { name: "Ada" }))

		const outside = document.createElement("button")

		document.body.append(outside)

		try {
			outside.focus()

			// Any later render of the list: a language switch re-renders it through useTranslation.
			await act(() => i18n.changeLanguage("de"))

			expect(document.activeElement).toBe(outside)
		} finally {
			await act(() => i18n.changeLanguage("en"))
			outside.remove()
		}
	})

	it("keeps a card selected when a new reading has fewer cards", async () => {
		text.current = ["Ada", "Charles", "Grace"].map(name => `BEGIN:VCARD\r\nFN:${name}\r\nNOTE:About ${name}\r\nEND:VCARD`).join("\r\n")

		const view = render(
			<ContactViewer
				item={itemNamed("people.vcf")}
				alt="people.vcf"
			/>,
			{ wrapper }
		)

		fireEvent.click(await screen.findByRole("option", { name: /Grace/u }))
		expect(screen.getByText("About Grace")).toBeTruthy()

		text.current = ["Ada", "Charles"].map(name => `BEGIN:VCARD\r\nFN:${name}\r\nNOTE:About ${name}\r\nEND:VCARD`).join("\r\n")
		view.rerender(
			<ContactViewer
				item={itemNamed("people.vcf")}
				alt="people.vcf"
			/>
		)

		expect(await screen.findByText("About Charles")).toBeTruthy()
		expect(screen.queryByText("This file has no contacts.")).toBeNull()
	})
})
