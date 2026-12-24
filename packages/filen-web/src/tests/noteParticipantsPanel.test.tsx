// @vitest-environment jsdom

// The note participants panel: its rows for the owner and for a participant, each row's actions menu (permission,
// remove and block, the last two with their confirms), one operation at a time, offline gating, and the menu entry
// toggling it beside the note or as a sheet. The writes themselves are stubbed; notesParticipants covers them.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { useState } from "react"
import type { Note } from "@filen/sdk-rs"
import { mockNote, mockNoteParticipant } from "@/tests/fixtures/notes"
import { mockBlockedContact } from "@/tests/support/contactFixtures"
import { testUuid } from "@/tests/support/uuid"
import "@/lib/i18n"

const { viewport, online, account, participants, contacts, block, toast, navigate, router } = vi.hoisted(() => ({
	viewport: { wide: true },
	online: { current: true },
	account: { id: 1n },
	participants: { addNoteParticipants: vi.fn(), removeNoteParticipant: vi.fn(), setNoteParticipantPermission: vi.fn() },
	contacts: { contacts: [] as unknown[], blocked: [] as unknown[] },
	block: { toggleParticipantBlocked: vi.fn() },
	toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), dismiss: vi.fn() }),
	navigate: vi.fn(() => Promise.resolve()),
	router: { state: { location: { pathname: "/notes" } } }
}))

vi.mock("sonner", () => ({ toast }))
vi.mock("@/queries/client", async () => {
	const { QueryClient } = await import("@tanstack/react-query")

	return { queryClient: new QueryClient() }
})
vi.mock("@/features/shell/lib/sidePanelLayout", () => ({
	isSidePanelNarrow: () => !viewport.wide,
	subscribeToSidePanelBreakpoint: () => () => undefined,
	useIsSidePanelNarrow: () => !viewport.wide
}))
vi.mock("@/features/contacts/components/addContactDialog", () => ({ AddContactDialog: () => null }))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => online.current }))
vi.mock("@/queries/account", () => ({ useAccountQuery: () => ({ data: { id: account.id } }) }))
vi.mock("@/features/contacts/queries/contacts", () => ({
	useContactsQuery: () => ({ status: "success", data: contacts })
}))
vi.mock("@/features/notes/lib/participants", () => participants)
vi.mock("@/features/contacts/lib/actions", () => block)
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate, useRouter: () => router, useRouterState: () => "" }))

const { NoteParticipantsHost, NoteParticipantsToggle } = await import("@/features/notes/components/noteParticipantsPanel")
const { noteParticipantsPanel } = await import("@/features/notes/store/useNoteParticipantsPanel")
const { useNoteDialogHost } = await import("@/features/notes/hooks/useNoteDialogHost")
const { SidePanelSlotContext } = await import("@/features/shell/lib/sidePanelSlot")

const ANNA = mockNoteParticipant({ userId: 1n, isOwner: true, nickName: "Anna", email: "anna@x.io", permissionsWrite: true })
const TOM = mockNoteParticipant({ userId: 2n, nickName: "Tom", email: "tom@x.io", permissionsWrite: true })
const JO = mockNoteParticipant({ userId: 3n, nickName: "Jo", email: "jo@x.io", permissionsWrite: false })
const NOTE = mockNote({ ownerId: 1n, participants: [JO, ANNA, TOM] })

// The note header's toggle, the pane's host, a stand-in for the menu's Participants entry, and the shell's side-panel
// slot beside them.
function NotePane({ note }: { note: Note }) {
	const [slot, setSlot] = useState<HTMLDivElement | null>(null)
	const dialogHost = useNoteDialogHost()

	return (
		<SidePanelSlotContext value={slot}>
			<button
				type="button"
				onClick={() => {
					dialogHost.openNoteDialog("participants", note)
				}}
			>
				Menu entry
			</button>
			<NoteParticipantsToggle note={note} />
			<NoteParticipantsHost note={note} />
			<div ref={setSlot} />
		</SidePanelSlotContext>
	)
}

function renderPane(note: Note = NOTE) {
	return render(<NotePane note={note} />)
}

function openPanel(): HTMLElement {
	fireEvent.click(screen.getByRole("button", { name: "Menu entry" }))

	return screen.getByRole("complementary", { name: "Participants (3)" })
}

function rowOf(panel: HTMLElement, name: string): HTMLElement {
	const row = within(panel)
		.getAllByRole("listitem")
		.find(item => item.textContent.includes(name))

	if (row === undefined) {
		throw new Error(`no row for ${name}`)
	}

	return row
}

function menuTrigger(panel: HTMLElement, name: string): HTMLElement {
	return within(rowOf(panel, name)).getByRole("button", { name: `Actions for ${name}` })
}

async function openRowMenu(panel: HTMLElement, name: string): Promise<HTMLElement> {
	fireEvent.click(menuTrigger(panel, name))

	return await screen.findByRole("menu")
}

// The row's second line: the permission (or Owner) before the email.
function secondLine(panel: HTMLElement, name: string): string | undefined {
	return rowOf(panel, name).querySelectorAll("p")[1]?.textContent
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
	let resolve: (value: T) => void = () => undefined
	const promise = new Promise<T>(settle => {
		resolve = settle
	})

	return { promise, resolve }
}

beforeEach(() => {
	vi.clearAllMocks()
	viewport.wide = true
	online.current = true
	account.id = 1n
	contacts.blocked = []
	router.state.location.pathname = `/notes/${NOTE.uuid}`
	noteParticipantsPanel.useStore.setState({ panelOpen: false, drawerKey: null, focusRequestedFor: null })
})

afterEach(() => {
	cleanup()
})

describe("note participants panel — owner view", () => {
	it("lists everyone with the viewer first, an explanatory line, and labelled header buttons", () => {
		renderPane()

		const panel = openPanel()

		expect(document.activeElement).toBe(panel)
		expect(within(panel).getByText("People who can open this note")).toBeTruthy()
		expect(within(panel).getByRole("button", { name: "Add participants" })).toBeTruthy()
		expect(within(panel).getByRole("button", { name: "Close" })).toBeTruthy()

		const rows = within(panel).getAllByRole("listitem")

		expect(rows.map(row => row.querySelector("p")?.textContent)).toEqual(["Anna (you)", "Jo", "Tom"])
		expect(within(rows[0] ?? panel).getByText("Owner")).toBeTruthy()
		expect(within(rows[0] ?? panel).queryByRole("button")).toBeNull()
	})

	it("leaves the row to the person: one actions menu, the permission on the second line, full values as titles", () => {
		renderPane()

		const panel = openPanel()

		for (const name of ["Tom", "Jo"]) {
			expect(within(rowOf(panel, name)).getAllByRole("button")).toEqual([menuTrigger(panel, name)])
		}

		expect(secondLine(panel, "Anna")).toBe("Owner · anna@x.io")
		expect(secondLine(panel, "Tom")).toBe("Can edit · tom@x.io")
		expect(secondLine(panel, "Jo")).toBe("Can view · jo@x.io")
		expect(within(rowOf(panel, "Tom")).getByTitle("Tom")).toBeTruthy()
		expect(within(rowOf(panel, "Tom")).getByTitle("tom@x.io")).toBeTruthy()
	})

	it("offers the permission as a radio choice, then remove and block", async () => {
		renderPane()

		const menu = await openRowMenu(openPanel(), "Jo")
		const permission = within(menu).getByRole("group", { name: "Permission for Jo" })

		expect(
			within(permission)
				.getAllByRole("menuitemradio")
				.map(item => [item.textContent, item.getAttribute("aria-checked")])
		).toEqual([
			["Can edit", "false"],
			["Can view", "true"]
		])
		expect(
			within(menu)
				.getAllByRole("menuitem")
				.map(item => item.textContent)
		).toEqual(["Remove", "Block"])
	})

	it("changes the permission from the menu, showing the new value until the write settles", async () => {
		const write = deferred<{ status: "success" }>()

		participants.setNoteParticipantPermission.mockReturnValue(write.promise)
		renderPane()

		const panel = openPanel()

		fireEvent.click(within(await openRowMenu(panel, "Tom")).getByRole("menuitemradio", { name: "Can view" }))

		expect(participants.setNoteParticipantPermission).toHaveBeenCalledExactlyOnceWith(NOTE, TOM, false)
		expect(secondLine(panel, "Tom")).toBe("Can view · tom@x.io")
		expect(within(menuTrigger(panel, "Tom")).getByRole("status")).toBeTruthy()
		await vi.waitFor(() => {
			expect(screen.queryByRole("menu")).toBeNull()
		})
		// Disabled for the write, the trigger still takes focus back from its menu.
		expect(document.activeElement).toBe(menuTrigger(panel, "Tom"))

		await act(async () => {
			write.resolve({ status: "success" })
			await write.promise
		})

		// The stubbed write patched no cache, so the row shows the note's own value again.
		expect(secondLine(panel, "Tom")).toBe("Can edit · tom@x.io")
	})

	it("writes nothing when the current permission is chosen again", async () => {
		renderPane()

		fireEvent.click(within(await openRowMenu(openPanel(), "Tom")).getByRole("menuitemradio", { name: "Can edit" }))

		expect(participants.setNoteParticipantPermission).not.toHaveBeenCalled()
	})

	it("reverts the permission and reports a failed change", async () => {
		participants.setNoteParticipantPermission.mockResolvedValue({ status: "error", dto: { kind: "plain", message: "nope" } })
		renderPane()

		const panel = openPanel()
		const menu = await openRowMenu(panel, "Jo")

		await act(async () => {
			fireEvent.click(within(menu).getByRole("menuitemradio", { name: "Can edit" }))
			await Promise.resolve()
		})

		expect(participants.setNoteParticipantPermission).toHaveBeenCalledExactlyOnceWith(NOTE, JO, true)
		expect(toast.error).toHaveBeenCalledTimes(1)
		expect(secondLine(panel, "Jo")).toBe("Can view · jo@x.io")
	})

	it("removes a participant only once the confirm is accepted", async () => {
		participants.removeNoteParticipant.mockResolvedValue({ status: "success" })
		renderPane()

		fireEvent.click(within(await openRowMenu(openPanel(), "Tom")).getByRole("menuitem", { name: "Remove" }))

		const confirm = await screen.findByRole("alertdialog")

		expect(participants.removeNoteParticipant).not.toHaveBeenCalled()

		await act(async () => {
			fireEvent.click(within(confirm).getByRole("button", { name: "Remove" }))
			await Promise.resolve()
		})

		expect(participants.removeNoteParticipant).toHaveBeenCalledExactlyOnceWith(NOTE, TOM)
	})

	it("locks every row's menu while one participant's change is in flight", async () => {
		const write = deferred<{ status: "success" }>()

		participants.setNoteParticipantPermission.mockReturnValue(write.promise)
		renderPane()

		const panel = openPanel()

		fireEvent.click(within(await openRowMenu(panel, "Tom")).getByRole("menuitemradio", { name: "Can view" }))
		await vi.waitFor(() => {
			expect(screen.queryByRole("menu")).toBeNull()
		})

		const other = menuTrigger(panel, "Jo")

		expect(other.getAttribute("aria-disabled")).toBe("true")
		// Only the row being written shows the spinner.
		expect(within(other).queryByRole("status")).toBeNull()

		fireEvent.click(other)

		expect(screen.queryByRole("menu")).toBeNull()

		await act(async () => {
			write.resolve({ status: "success" })
			await write.promise
		})

		expect(other.getAttribute("aria-disabled")).not.toBe("true")
		expect(await openRowMenu(panel, "Jo")).toBeTruthy()
	})

	it("opens a block confirm and blocks nothing until it is confirmed; cancel blocks nothing", async () => {
		block.toggleParticipantBlocked.mockReturnValue(Promise.resolve({ status: "success" }))
		renderPane()

		const panel = openPanel()

		fireEvent.click(within(await openRowMenu(panel, "Tom")).getByRole("menuitem", { name: "Block" }))

		expect(await screen.findByText("Block contact?")).toBeTruthy()

		fireEvent.click(screen.getByRole("button", { name: "Cancel" }))

		await vi.waitFor(() => {
			expect(screen.queryByText("Block contact?")).toBeNull()
		})
		expect(block.toggleParticipantBlocked).not.toHaveBeenCalled()

		fireEvent.click(within(await openRowMenu(panel, "Tom")).getByRole("menuitem", { name: "Block" }))

		const confirm = await screen.findByRole("alertdialog")

		await act(async () => {
			fireEvent.click(within(confirm).getByRole("button", { name: "Block" }))
			await Promise.resolve()
		})

		expect(block.toggleParticipantBlocked).toHaveBeenCalledExactlyOnceWith(TOM, [], false)
	})

	it("marks a blocked participant and unblocks at once, with no confirm", async () => {
		const record = mockBlockedContact({ userId: TOM.userId, email: TOM.email })

		contacts.blocked = [record]
		block.toggleParticipantBlocked.mockReturnValue(Promise.resolve({ status: "success" }))
		renderPane()

		const panel = openPanel()

		expect(rowOf(panel, "Tom").querySelector("p")?.textContent).toBe("Tom · Blocked")
		// A long name is cut before the marker, never the marker with it.
		expect(within(panel).getByText("Tom").classList.contains("truncate")).toBe(true)
		expect(
			within(panel)
				.getByText(/Blocked/)
				.closest(".truncate")
		).toBeNull()

		const menu = await openRowMenu(panel, "Tom")

		await act(async () => {
			fireEvent.click(within(menu).getByRole("menuitem", { name: "Unblock" }))
			await Promise.resolve()
		})

		expect(block.toggleParticipantBlocked).toHaveBeenCalledExactlyOnceWith(TOM, [record], true)
		expect(screen.queryByRole("alertdialog")).toBeNull()
	})

	it("keeps the panel open when Escape closes a row's menu", async () => {
		renderPane()

		fireEvent.keyDown(await openRowMenu(openPanel(), "Tom"), { key: "Escape" })

		await vi.waitFor(() => {
			expect(screen.queryByRole("menu")).toBeNull()
		})
		expect(screen.getByRole("complementary", { name: "Participants (3)" })).toBeTruthy()
	})

	it("disables every write offline, with the reason on each row's menu", () => {
		online.current = false
		renderPane()

		const panel = openPanel()

		for (const button of within(panel).getAllByRole("button")) {
			if (button.getAttribute("aria-label") !== "Close") {
				expect(button.hasAttribute("disabled") || button.getAttribute("aria-disabled") === "true").toBe(true)
			}
		}

		const trigger = menuTrigger(panel, "Tom")

		expect(document.getElementById(trigger.getAttribute("aria-describedby") ?? "")?.textContent).toBe("Unavailable while offline")

		fireEvent.click(trigger)

		expect(screen.queryByRole("menu")).toBeNull()
	})

	it("switches to the contacts picker and back", () => {
		renderPane()

		const panel = openPanel()

		fireEvent.click(within(panel).getByRole("button", { name: "Add participants" }))

		expect(within(panel).getByText("Choose one or more contacts to add to this note.")).toBeTruthy()
		expect(
			within(panel)
				.queryAllByRole("listitem")
				.filter(item => item.textContent.includes("Tom"))
		).toEqual([])

		fireEvent.click(within(panel).getByRole("button", { name: "Cancel" }))

		expect(document.activeElement).toBe(within(panel).getByRole("button", { name: "Add participants" }))
	})
})

describe("note participants panel — participant view", () => {
	it("shows read-only rows: permissions as text, a menu with block alone, no add", async () => {
		account.id = 3n
		renderPane()

		const panel = openPanel()

		expect(within(panel).queryByRole("button", { name: "Add participants" })).toBeNull()

		const rows = within(panel).getAllByRole("listitem")

		expect(rows.map(row => row.querySelector("p")?.textContent)).toEqual(["Jo (you)", "Anna", "Tom"])
		expect(secondLine(panel, "Jo")).toBe("Can view · jo@x.io")
		expect(within(rows[0] ?? panel).queryByRole("button")).toBeNull()
		expect(secondLine(panel, "Anna")).toBe("Owner · anna@x.io")
		expect(secondLine(panel, "Tom")).toBe("Can edit · tom@x.io")

		for (const name of ["Anna", "Tom"]) {
			expect(within(rowOf(panel, name)).getAllByRole("button")).toEqual([menuTrigger(panel, name)])
		}

		const menu = await openRowMenu(panel, "Tom")

		expect(within(menu).queryByRole("menuitemradio")).toBeNull()
		expect(
			within(menu)
				.getAllByRole("menuitem")
				.map(item => item.textContent)
		).toEqual(["Block"])
	})
})

describe("note participants panel — toggling", () => {
	it("the menu entry toggles the panel, and closing hands focus back", () => {
		renderPane()

		const entry = screen.getByRole("button", { name: "Menu entry" })

		entry.focus()
		openPanel()
		fireEvent.click(entry)

		expect(screen.queryByRole("complementary")).toBeNull()
		expect(noteParticipantsPanel.useStore.getState().panelOpen).toBe(false)
	})

	it("closes from its close button and on Escape from inside, handing focus to the header toggle", () => {
		renderPane()

		fireEvent.click(within(openPanel()).getByRole("button", { name: "Close" }))

		expect(screen.queryByRole("complementary")).toBeNull()
		expect(document.activeElement).toBe(screen.getByRole("button", { name: "Participants" }))

		const panel = openPanel()

		fireEvent.keyDown(within(panel).getByRole("button", { name: "Close" }), { key: "Escape" })

		expect(screen.queryByRole("complementary")).toBeNull()
		expect(document.activeElement).toBe(screen.getByRole("button", { name: "Participants" }))
	})

	it("stays open for the next note in the session", () => {
		const { rerender } = renderPane()

		openPanel()
		rerender(<NotePane note={mockNote({ uuid: testUuid("other"), ownerId: 1n, participants: [ANNA] })} />)

		expect(screen.getByRole("complementary", { name: "Participants (1)" })).toBeTruthy()
	})

	it("opens another note first when the entry came from that note's row", () => {
		router.state.location.pathname = "/notes/elsewhere"
		renderPane()
		openPanel()

		expect(navigate).toHaveBeenCalledExactlyOnceWith({ to: "/notes/$uuid", params: { uuid: NOTE.uuid } })
	})

	it("opens as a sheet below the breakpoint", async () => {
		viewport.wide = false
		renderPane()

		fireEvent.click(screen.getByRole("button", { name: "Menu entry" }))

		expect(await screen.findByRole("dialog", { name: "Participants" })).toBeTruthy()
		expect(noteParticipantsPanel.useStore.getState().drawerKey).toBe(NOTE.uuid)
	})
})

describe("note participants panel — header toggle", () => {
	it("shows the participant count and toggles the panel, reporting itself expanded", () => {
		renderPane()

		const toggle = screen.getByRole("button", { name: "Participants" })

		expect(toggle.textContent).toBe("3")
		expect(toggle.getAttribute("aria-expanded")).toBe("false")

		fireEvent.click(toggle)

		const panel = screen.getByRole("complementary", { name: "Participants (3)" })

		expect(document.activeElement).toBe(panel)
		expect(toggle.getAttribute("aria-expanded")).toBe("true")
		expect(toggle.getAttribute("aria-controls")).toBe(panel.id)

		fireEvent.click(toggle)

		expect(screen.queryByRole("complementary")).toBeNull()
		expect(toggle.getAttribute("aria-expanded")).toBe("false")
	})

	it("opens the read-only panel for a participant who does not own the note", async () => {
		account.id = 2n
		renderPane()

		fireEvent.click(screen.getByRole("button", { name: "Participants" }))

		const panel = screen.getByRole("complementary", { name: "Participants (3)" })

		expect(within(panel).queryByRole("button", { name: "Add participants" })).toBeNull()
		expect(within(await openRowMenu(panel, "Jo")).queryByRole("menuitemradio")).toBeNull()
	})

	it("opens the sheet below the breakpoint", async () => {
		viewport.wide = false
		renderPane()

		fireEvent.click(screen.getByRole("button", { name: "Participants" }))

		expect(await screen.findByRole("dialog", { name: "Participants" })).toBeTruthy()
	})
})
