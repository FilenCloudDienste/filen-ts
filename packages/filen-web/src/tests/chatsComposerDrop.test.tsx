// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import type { Chat } from "@filen/sdk-rs"

// Dropping files on the composer starts an upload, so it answers to the same gate as the attach menu:
// offline, on a free account, or while an attachment is still uploading, the drop is refused with a
// reason instead of uploading a file whose link can only fail (or racing the one in flight). Also the
// edit mode's emptied-input behaviour, the reply banner, the suggestion listbox's keyboard/ARIA wiring, the
// immediate draft delete on send, and the over-limit counter and error tied to the field.

const {
	state,
	preflightAttachments,
	uploadAttachment,
	toastError,
	navigate,
	deleteDraft,
	saveDraftDebounced,
	enqueueChatMessage,
	editMessage,
	signOut
} = vi.hoisted(() => ({
	editMessage: vi.fn<(chat: unknown, message: { uuid: string; message?: string }, text: string) => Promise<{ status: "success" }>>(() =>
		Promise.resolve({ status: "success" })
	),
	enqueueChatMessage: vi.fn(() => Promise.resolve(true)),
	signOut: { held: false },
	navigate: vi.fn(),
	deleteDraft: vi.fn(() => Promise.resolve()),
	saveDraftDebounced: vi.fn(),
	// Pro follows the subscriptions (isProAccount, the backend's isUserPro), never the account's isPremium flag:
	// the default here is a subscriber whose isPremium is false, as it is for every subscription-only account.
	state: { isOnline: true, subs: [{ activated: true }] as { activated: boolean }[], isPremium: false },
	preflightAttachments: vi.fn<(files: File[]) => Promise<File[]>>(files => Promise.resolve(files)),
	uploadAttachment: vi.fn<(file: File) => Promise<{ status: "success"; url: string } | { status: "cancelled" }>>(),
	toastError: vi.fn()
}))

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => state.isOnline }))
vi.mock("@/queries/account", () => ({ useAccountQuery: () => ({ data: { isPremium: state.isPremium, subs: state.subs } }) }))
vi.mock("@/features/chats/lib/attachments", () => ({ preflightAttachments, uploadAttachment }))
vi.mock("@/features/chats/lib/sync", () => ({ enqueueChatMessage }))
vi.mock("@/features/chats/lib/messageActions", () => ({ editMessage }))
vi.mock("@/lib/signOutPending", async importOriginal => ({
	...(await importOriginal<typeof import("@/lib/signOutPending")>()),
	signOutWritesHeld: () => signOut.held
}))
vi.mock("@/features/chats/lib/typing", () => ({ signalTyping: vi.fn(), signalStopped: vi.fn() }))
vi.mock("@/features/chats/lib/drafts", () => ({ loadDraft: () => Promise.resolve(""), saveDraftDebounced, deleteDraft }))
vi.mock("@/features/chats/components/thread/attachDriveDialog", () => ({ AttachDriveDialog: () => null }))
vi.mock("sonner", () => ({ toast: { error: toastError } }))
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }))

import "@/lib/i18n"
import { Composer } from "@/features/chats/components/thread/composer"
import { beginMessageEdit } from "@/features/chats/lib/composerEdit"
import { useChatComposerStore } from "@/features/chats/store/useChatComposer"
import { MAX_CHAT_MESSAGE_LENGTH } from "@/features/chats/lib/composer.logic"
import { registerAllActions } from "@/lib/keymap/actions"
import { mockChatMessage, mockChatParticipant, mockUndecryptableChat } from "@/tests/fixtures/sdk"

// The composer reads its keys from the registry.
registerAllActions()

const CHAT = mockUndecryptableChat({ uuid: "chat-0000-0000-0000-000000000000" })

function renderComposer(): HTMLElement {
	const { container } = render(
		createElement(Composer, { chat: CHAT, messages: [], nonConfirmedUuids: new Set<string>(), onSent: vi.fn() })
	)
	const root = container.firstElementChild

	if (!(root instanceof HTMLElement)) {
		throw new Error("composer not rendered")
	}

	return root
}

async function dropFile(target: HTMLElement): Promise<boolean> {
	const file = new File(["x"], "clip.mp4", { type: "video/mp4" })
	let notPrevented = true

	await act(async () => {
		notPrevented = fireEvent.drop(target, { dataTransfer: { files: [file] } })
		await Promise.resolve()
	})

	return notPrevented
}

beforeEach(() => {
	state.isOnline = true
	state.subs = [{ activated: true }]
	state.isPremium = false
})

describe("Composer — dropping files", () => {
	it("refuses the drop offline, without uploading, and keeps the browser from opening the file", async () => {
		state.isOnline = false

		const notPrevented = await dropFile(renderComposer())

		expect(notPrevented).toBe(false)
		expect(preflightAttachments).not.toHaveBeenCalled()
		expect(uploadAttachment).not.toHaveBeenCalled()
		expect(toastError).toHaveBeenCalledWith("Unavailable while offline")
	})

	it("refuses the drop on a free account, without uploading", async () => {
		state.subs = []

		await dropFile(renderComposer())

		expect(uploadAttachment).not.toHaveBeenCalled()
		expect(toastError.mock.calls[0]?.[0]).toBe("Attachments require a Pro subscription")
		expect(toastError.mock.calls[0]?.[1]).toHaveProperty("action")

		// The toast's Upgrade opens the plans.
		const options = toastError.mock.calls[0]?.[1] as { action: { label: string; onClick: () => void } }

		expect(options.action.label).toBe("Upgrade")
		options.action.onClick()
		expect(navigate).toHaveBeenCalledWith({ to: "/settings/plans" })
	})

	it("refuses the drop when only the one-off isPremium flag is set and no subscription is active", async () => {
		state.subs = [{ activated: false }]
		state.isPremium = true

		await dropFile(renderComposer())

		expect(uploadAttachment).not.toHaveBeenCalled()
		expect(toastError.mock.calls[0]?.[0]).toBe("Attachments require a Pro subscription")
		expect(toastError.mock.calls[0]?.[1]).toHaveProperty("action")
	})

	it("refuses a second drop while an attachment is still uploading", async () => {
		uploadAttachment.mockImplementationOnce(() => new Promise(() => undefined))

		const root = renderComposer()

		await dropFile(root)
		await dropFile(root)

		expect(uploadAttachment).toHaveBeenCalledTimes(1)
		expect(toastError).toHaveBeenCalledWith("Wait for the current attachment to finish uploading")
	})

	it("accepts the next drop once an upload has settled, and appends its link to the draft", async () => {
		uploadAttachment.mockImplementation(() => Promise.resolve({ status: "success", url: "https://filen.io/d/link" }))

		const root = renderComposer()

		await dropFile(root)
		await dropFile(root)

		expect(uploadAttachment).toHaveBeenCalledTimes(2)
		expect(toastError).not.toHaveBeenCalled()
		expect(useChatComposerStore.getState().entries[CHAT.uuid]?.draft).toContain("https://filen.io/d/link")
	})

	it("refuses a second drop while the first one's quota pre-flight is still reading", async () => {
		preflightAttachments.mockImplementationOnce(() => new Promise(() => undefined))

		const root = renderComposer()

		await dropFile(root)
		await dropFile(root)

		expect(preflightAttachments).toHaveBeenCalledTimes(1)
		expect(toastError).toHaveBeenCalledWith("Wait for the current attachment to finish uploading")
	})

	it("names the file whose upload failed", async () => {
		uploadAttachment.mockImplementationOnce(() =>
			Promise.resolve({ status: "error", dto: { species: "plain", label: "Network error", message: "Network error" } } as never)
		)

		await dropFile(renderComposer())

		expect(toastError).toHaveBeenCalledWith("Couldn't attach clip.mp4", { description: "Network error" })
	})

	it("says nothing about an upload the user cancelled, and leaves the draft alone", async () => {
		uploadAttachment.mockImplementationOnce(() => Promise.resolve({ status: "cancelled" }))

		const root = renderComposer()

		act(() => {
			useChatComposerStore.getState().setDraft(CHAT.uuid, "typed")
		})
		await dropFile(root)

		expect(uploadAttachment).toHaveBeenCalledTimes(1)
		expect(toastError).not.toHaveBeenCalled()
		expect(useChatComposerStore.getState().entries[CHAT.uuid]?.draft).toBe("typed")
	})
})

// Pasting files into the message field attaches them through the drop's gate; a paste with text stays a text paste.
describe("Composer — pasting files", () => {
	function paste(files: File[], text = ""): boolean {
		const field = screen.getByRole("textbox")
		let notPrevented = true

		act(() => {
			notPrevented = fireEvent.paste(field, {
				clipboardData: { files, getData: (type: string) => (type === "text/plain" ? text : "") }
			})
		})

		return notPrevented
	}

	const IMAGE = new File(["x"], "image.png", { type: "image/png" })

	it("attaches a pasted image and keeps it out of the field", async () => {
		uploadAttachment.mockImplementation(() => Promise.resolve({ status: "success", url: "https://filen.io/d/pasted" }))
		renderComposer()

		expect(paste([IMAGE])).toBe(false)

		await act(async () => {
			await Promise.resolve()
		})

		expect(preflightAttachments).toHaveBeenCalledWith([IMAGE])
		expect(uploadAttachment).toHaveBeenCalledWith(IMAGE)
	})

	it("leaves a paste carrying text to the field, even with a picture of it beside", () => {
		renderComposer()

		expect(paste([IMAGE], "copied cells")).toBe(true)
		expect(paste([], "plain text")).toBe(true)
		expect(preflightAttachments).not.toHaveBeenCalled()
	})

	it("refuses a pasted file offline with the reason", () => {
		state.isOnline = false
		renderComposer()

		expect(paste([IMAGE])).toBe(false)
		expect(uploadAttachment).not.toHaveBeenCalled()
		expect(toastError).toHaveBeenCalledWith("Unavailable while offline")
	})

	it("refuses a pasted file on a free account", () => {
		state.subs = []
		renderComposer()

		paste([IMAGE])

		expect(uploadAttachment).not.toHaveBeenCalled()
		expect(toastError.mock.calls[0]?.[0]).toBe("Attachments require a Pro subscription")
	})
})

const EDITED = mockChatMessage({
	uuid: "edit-0000-0000-0000-000000000000",
	chat: CHAT.uuid,
	senderEmail: "me@filen.io",
	message: "old text"
})

describe("Composer — an upload that finishes around an edit", () => {
	function deferredUploads(): ((url: string) => Promise<void>)[] {
		const settle: ((url: string) => Promise<void>)[] = []

		uploadAttachment.mockImplementation(
			() =>
				new Promise(resolve => {
					settle.push(async url => {
						await act(async () => {
							resolve({ status: "success", url })
							await Promise.resolve()
						})
					})
				})
		)

		return settle
	}

	function current() {
		return useChatComposerStore.getState().entries[CHAT.uuid]
	}

	function typeDraft(text: string): void {
		act(() => {
			useChatComposerStore.getState().reset(CHAT.uuid)
			useChatComposerStore.getState().setDraft(CHAT.uuid, text)
		})
	}

	function startEdit(): void {
		act(() => {
			beginMessageEdit(CHAT.uuid, EDITED)
		})
	}

	function cancelEdit(): void {
		fireEvent.click(screen.getByRole("button", { name: "Cancel edit" }))
	}

	it("adds the links to the draft put aside for the edit, not to the edited message", async () => {
		const settle = deferredUploads()
		const root = renderComposer()

		typeDraft("look at this")
		await act(async () => {
			fireEvent.drop(root, { dataTransfer: { files: [new File(["x"], "a.mp4"), new File(["y"], "b.mp4")] } })
			await Promise.resolve()
		})
		startEdit()
		saveDraftDebounced.mockClear()
		await settle[1]?.("https://filen.io/d/b")
		await settle[0]?.("https://filen.io/d/a")

		expect(current()?.draft).toBe("old text")
		// The disk mirror skips an edit, so the put-aside draft is written with its links right away.
		expect(saveDraftDebounced).toHaveBeenLastCalledWith(CHAT.uuid, "look at this https://filen.io/d/b https://filen.io/d/a")

		cancelEdit()

		expect(current()?.mode.kind).toBe("new")
		expect(current()?.draft).toBe("look at this https://filen.io/d/b https://filen.io/d/a")
	})

	it("counts an edit begun during the quota pre-flight as begun after the upload", async () => {
		let passPreflight: (files: File[]) => void = () => undefined

		preflightAttachments.mockImplementationOnce(
			() =>
				new Promise(resolve => {
					passPreflight = resolve
				})
		)

		const settle = deferredUploads()
		const root = renderComposer()

		typeDraft("")
		await dropFile(root)
		startEdit()
		await act(async () => {
			passPreflight([new File(["x"], "clip.mp4")])
			await Promise.resolve()
		})
		await settle[0]?.("https://filen.io/d/a")

		expect(current()?.draft).toBe("old text")

		cancelEdit()

		expect(current()?.draft).toBe("https://filen.io/d/a")
	})

	it("adds the link to the edit the attachment was started in, but not to a later edit of the same message", async () => {
		const settle = deferredUploads()
		const root = renderComposer()

		typeDraft("")
		startEdit()
		await dropFile(root)
		await settle[0]?.("https://filen.io/d/a")

		expect(current()?.draft).toBe("old text https://filen.io/d/a")

		await dropFile(root)
		cancelEdit()
		startEdit()
		await settle[1]?.("https://filen.io/d/b")

		expect(current()?.draft).toBe("old text")

		cancelEdit()

		expect(current()?.draft).toBe("https://filen.io/d/b")
	})
})

describe("Composer — attach menu on a free account", () => {
	it("opens with the reason and an Upgrade to the plans instead of the attach entries", async () => {
		state.subs = []
		renderComposer()

		const trigger = screen.getByRole<HTMLButtonElement>("button", { name: "Attach" })

		expect(trigger.disabled).toBe(false)

		await act(async () => {
			trigger.focus()
			fireEvent.keyDown(trigger, { key: "ArrowDown" })
			await Promise.resolve()
		})

		expect(screen.queryByRole("menuitem", { name: "Upload a file" })).toBeNull()
		expect(screen.getByText("Attachments require a Pro subscription")).toBeDefined()

		await act(async () => {
			fireEvent.click(screen.getByRole("menuitem", { name: "Upgrade" }))
			await Promise.resolve()
		})

		expect(navigate).toHaveBeenCalledWith({ to: "/settings/plans" })
	})

	it("stays off offline", () => {
		state.subs = []
		state.isOnline = false
		renderComposer()

		const trigger = screen.getByRole<HTMLButtonElement>("button", { name: "Attach" })

		// Off but hoverable, so its tooltip and description say why.
		expect(trigger.getAttribute("aria-disabled")).toBe("true")
		expect(document.getElementById(trigger.getAttribute("aria-describedby") ?? "")?.textContent).toBe("Unavailable while offline")

		fireEvent.click(trigger)

		expect(screen.queryByRole("menuitem", { name: "Upload a file" })).toBeNull()
	})
})

describe("Composer — editing", () => {
	it("keeps an edit open when its input is emptied, instead of putting the pre-edit draft back under the cursor", () => {
		useChatComposerStore.getState().setDraft(CHAT.uuid, "a reply in progress")
		beginMessageEdit(CHAT.uuid, EDITED)

		renderComposer()

		const input = screen.getByRole("textbox", { name: "Message" })

		fireEvent.change(input, { target: { value: "" } })

		expect(useChatComposerStore.getState().entries[CHAT.uuid]?.mode.kind).toBe("edit")
		expect(input).toHaveProperty("value", "")

		fireEvent.click(screen.getByRole("button", { name: "Cancel edit" }))

		expect(useChatComposerStore.getState().entries[CHAT.uuid]?.draft).toBe("a reply in progress")
	})
})

describe("Composer — while an edit is saving", () => {
	const OTHER_CHAT: Chat = { ...CHAT, uuid: "chat-3333-3333-3333-333333333333" }

	function composerOf(chat: Chat) {
		return createElement(Composer, { chat, messages: [], nonConfirmedUuids: new Set<string>(), onSent: vi.fn() })
	}

	function field(): HTMLElement {
		return screen.getByRole("textbox", { name: "Message" })
	}

	function type(value: string): void {
		fireEvent.change(field(), { target: { value } })
	}

	async function pressEnter(): Promise<void> {
		await act(async () => {
			fireEvent.keyDown(field(), { key: "Enter", code: "Enter" })
			await Promise.resolve()
		})
	}

	function deferredEdits(): (() => Promise<void>)[] {
		const settle: (() => Promise<void>)[] = []

		editMessage.mockImplementation(
			() =>
				new Promise(resolve => {
					settle.push(async () => {
						await act(async () => {
							resolve({ status: "success" })
							await Promise.resolve()
						})
					})
				})
		)

		return settle
	}

	function current() {
		return useChatComposerStore.getState().entries[CHAT.uuid]
	}

	beforeEach(() => {
		useChatComposerStore.setState({ entries: {} })
	})

	afterEach(() => {
		useChatComposerStore.setState({ entries: {} })
	})

	it("still sends in the same and in another conversation", async () => {
		deferredEdits()
		beginMessageEdit(CHAT.uuid, EDITED)

		const { rerender } = render(composerOf(CHAT))

		type("new text")
		await pressEnter()
		expect(editMessage).toHaveBeenCalledTimes(1)

		fireEvent.keyDown(field(), { key: "Escape", code: "Escape" })
		type("hello")
		await pressEnter()
		expect(enqueueChatMessage).toHaveBeenCalledWith(expect.objectContaining({ chat: CHAT, content: "hello" }))

		rerender(composerOf(OTHER_CHAT))
		type("hello there")
		await pressEnter()
		expect(enqueueChatMessage).toHaveBeenCalledWith(expect.objectContaining({ chat: OTHER_CHAT, content: "hello there" }))
	})

	it("saves a message once per save, without holding up the edit of another", async () => {
		const settle = deferredEdits()
		const second = { ...EDITED, uuid: "edit-1111-1111-1111-111111111111" as const, message: "second" }

		beginMessageEdit(CHAT.uuid, EDITED)
		render(composerOf(CHAT))
		type("new text")
		await pressEnter()
		await pressEnter()
		expect(editMessage).toHaveBeenCalledTimes(1)

		act(() => {
			beginMessageEdit(CHAT.uuid, second)
		})
		type("second changed")
		await pressEnter()
		expect(editMessage).toHaveBeenCalledTimes(2)

		// The first save landing must neither end the second edit nor release its guard.
		await settle[0]?.()
		expect(current()?.draft).toBe("second changed")
		await pressEnter()
		expect(editMessage).toHaveBeenCalledTimes(2)

		await settle[1]?.()
		expect(current()?.mode.kind).toBe("new")
	})

	it("keeps what was typed after the save began, now editing the saved text", async () => {
		const settle = deferredEdits()

		beginMessageEdit(CHAT.uuid, EDITED)
		render(composerOf(CHAT))
		type("new text")
		await pressEnter()
		type("new text and more")

		const nonce = current()?.focusNonce

		await settle[0]?.()

		expect(current()?.draft).toBe("new text and more")
		expect(current()?.mode).toMatchObject({ kind: "edit", message: { uuid: EDITED.uuid, message: "new text" } })
		// No refocus: it would move the caret to the end.
		expect(current()?.focusNonce).toBe(nonce)

		// Back to the original wording is a change against the saved text.
		type("old text")
		await pressEnter()
		expect(editMessage).toHaveBeenCalledTimes(2)
		expect(editMessage.mock.calls[1]?.[1]).toMatchObject({ message: "new text" })
		await settle[1]?.()

		expect(current()?.mode.kind).toBe("new")
		expect(current()?.draft).toBe("")
	})

	it("adds an attachment started in the edit to it after a save kept the edit open", async () => {
		const settle = deferredEdits()
		let finishUpload: (outcome: { status: "success"; url: string }) => void = () => undefined

		uploadAttachment.mockImplementationOnce(
			() =>
				new Promise(resolve => {
					finishUpload = resolve
				})
		)
		beginMessageEdit(CHAT.uuid, EDITED)

		const { container } = render(composerOf(CHAT))

		await dropFile(container.firstElementChild as HTMLElement)
		type("new text")
		await pressEnter()
		type("new text and more")
		await settle[0]?.()
		await act(async () => {
			finishUpload({ status: "success", url: "https://filen.io/d/a" })
			await Promise.resolve()
		})

		expect(current()?.draft).toBe("new text and more https://filen.io/d/a")
	})

	it("keeps the same message's edit open when it was cancelled and opened again, now editing the saved text", async () => {
		const settle = deferredEdits()

		beginMessageEdit(CHAT.uuid, EDITED)
		render(composerOf(CHAT))
		type("new text")
		await pressEnter()
		fireEvent.keyDown(field(), { key: "Escape", code: "Escape" })
		act(() => {
			beginMessageEdit(CHAT.uuid, EDITED)
		})
		await settle[0]?.()

		expect(current()?.draft).toBe("old text")
		expect(current()?.mode).toMatchObject({ kind: "edit", message: { uuid: EDITED.uuid, message: "new text" } })

		// The text it opened with is a change against the saved one.
		await pressEnter()
		expect(editMessage).toHaveBeenCalledTimes(2)
		expect(editMessage.mock.calls[1]?.[1]).toMatchObject({ message: "new text" })
		expect(editMessage.mock.calls[1]?.[2]).toBe("old text")
	})
})

const PARTICIPANT_CHAT: Chat = {
	...CHAT,
	uuid: "chat-1111-1111-1111-111111111111",
	participants: [
		mockChatParticipant({ userId: 2n, email: "alice@filen.io" }),
		mockChatParticipant({ userId: 3n, email: "alfred@filen.io" })
	]
}

describe("Composer — reply banner", () => {
	it("shows who is being replied to, and cancelling keeps the typed text", () => {
		const chatUuid = "chat-2222-2222-2222-222222222222"

		useChatComposerStore.getState().setDraft(chatUuid, "typed")
		useChatComposerStore
			.getState()
			.setMode(chatUuid, { kind: "reply", message: { ...EDITED, chat: chatUuid, message: "the quoted text" } })

		render(
			createElement(Composer, {
				chat: { ...CHAT, uuid: chatUuid },
				messages: [],
				nonConfirmedUuids: new Set<string>(),
				onSent: vi.fn()
			})
		)

		expect(screen.getByText(/Replying to/)).toBeTruthy()
		expect(screen.getByText("the quoted text")).toBeTruthy()

		fireEvent.click(screen.getByRole("button", { name: "Cancel reply" }))

		expect(useChatComposerStore.getState().entries[chatUuid]?.mode.kind).toBe("new")
		expect(useChatComposerStore.getState().entries[chatUuid]?.draft).toBe("typed")
		expect(screen.queryByText(/Replying to/)).toBeNull()
	})
})

describe("Composer — mention suggestions", () => {
	function openMentions(): HTMLElement {
		render(createElement(Composer, { chat: PARTICIPANT_CHAT, messages: [], nonConfirmedUuids: new Set<string>(), onSent: vi.fn() }))

		const input = screen.getByRole("textbox", { name: "Message" })

		fireEvent.change(input, { target: { value: "hi @al" } })

		return input
	}

	it("announces how many suggestions opened", () => {
		openMentions()

		expect(screen.getByText("2 suggestions available")).toBeTruthy()
	})

	it("exposes the popover as a listbox the input controls, tracking the active option", () => {
		const input = openMentions()
		const listbox = screen.getByRole("listbox")
		const options = screen.getAllByRole("option")

		expect(options).toHaveLength(2)
		expect(input.getAttribute("aria-expanded")).toBe("true")
		expect(input.getAttribute("aria-controls")).toBe(listbox.id)
		expect(input.getAttribute("aria-activedescendant")).toBe(options[0]?.id)
		expect(options[0]?.getAttribute("aria-selected")).toBe("true")

		fireEvent.keyDown(input, { key: "ArrowDown" })

		expect(input.getAttribute("aria-activedescendant")).toBe(options[1]?.id)
		expect(options[1]?.getAttribute("aria-selected")).toBe("true")
	})

	it("completes the active option on Enter and closes the listbox", () => {
		const input = openMentions()
		const second = screen.getAllByRole("option")[1]?.textContent ?? ""

		fireEvent.keyDown(input, { key: "ArrowDown" })
		fireEvent.keyDown(input, { key: "Enter" })

		const draft = useChatComposerStore.getState().entries[PARTICIPANT_CHAT.uuid]?.draft ?? ""

		expect(second).toContain(draft.slice(4).trim())
		expect(draft).toMatch(/^hi @\S+@filen\.io $/)
		expect(screen.queryByRole("listbox")).toBeNull()
		expect(input.getAttribute("aria-expanded")).toBe("false")
		expect(input.hasAttribute("aria-activedescendant")).toBe(false)
	})

	it("closes on Escape without touching the draft", () => {
		const input = openMentions()

		fireEvent.keyDown(input, { key: "Escape" })

		expect(screen.queryByRole("listbox")).toBeNull()
		expect(useChatComposerStore.getState().entries[PARTICIPANT_CHAT.uuid]?.draft).toBe("hi @al")
	})

	function activeOption(input: HTMLElement): number {
		return screen.getAllByRole("option").findIndex(option => option.id === input.getAttribute("aria-activedescendant"))
	}

	it("starts every new token on its first option", () => {
		const input = openMentions()

		fireEvent.keyDown(input, { key: "ArrowDown" })
		fireEvent.keyDown(input, { key: "Enter" })
		expect(screen.queryByRole("listbox")).toBeNull()

		fireEvent.change(input, { target: { value: "hi @alfred@filen.io @al" } })
		expect(activeOption(input)).toBe(0)

		// The very same token again, as after a send: the earlier choice must not come back with it.
		fireEvent.change(input, { target: { value: "hi @al" } })
		expect(activeOption(input)).toBe(0)

		fireEvent.keyDown(input, { key: "ArrowDown" })
		fireEvent.change(input, { target: { value: ":smi" } })
		expect(activeOption(input)).toBe(0)
	})

	it("starts on the first option of another conversation's open token", () => {
		const other: Chat = { ...PARTICIPANT_CHAT, uuid: "chat-4444-4444-4444-444444444444" }

		useChatComposerStore.getState().setDraft(other.uuid, "hi @al")

		const props = { messages: [], nonConfirmedUuids: new Set<string>(), onSent: vi.fn() }
		const { rerender } = render(createElement(Composer, { ...props, chat: PARTICIPANT_CHAT }))
		const input = screen.getByRole("textbox", { name: "Message" })

		fireEvent.change(input, { target: { value: "hi @al" } })
		fireEvent.keyDown(input, { key: "ArrowDown" })
		expect(activeOption(input)).toBe(1)

		rerender(createElement(Composer, { ...props, chat: other }))
		expect(activeOption(input)).toBe(0)
	})

	it("steps from the highlighted row after the list for one token got shorter", () => {
		const participants = ["ala", "alb", "alc", "ald"].map((name, index) =>
			mockChatParticipant({ userId: BigInt(index + 2), email: `${name}@filen.io` })
		)
		const props = { messages: [], nonConfirmedUuids: new Set<string>(), onSent: vi.fn() }
		const { rerender } = render(createElement(Composer, { ...props, chat: { ...PARTICIPANT_CHAT, participants } }))
		const input = screen.getByRole("textbox", { name: "Message" })

		fireEvent.change(input, { target: { value: "@al" } })
		fireEvent.keyDown(input, { key: "ArrowUp" })
		expect(activeOption(input)).toBe(3)

		rerender(createElement(Composer, { ...props, chat: { ...PARTICIPANT_CHAT, participants: participants.slice(0, 3) } }))
		expect(activeOption(input)).toBe(2)

		fireEvent.keyDown(input, { key: "ArrowDown" })
		expect(activeOption(input)).toBe(0)
	})

	it("closes while the field is unfocused and opens again with it, unless Escape closed it", () => {
		const input = openMentions()

		act(() => {
			input.blur()
		})
		expect(screen.queryByRole("listbox")).toBeNull()
		expect(input.getAttribute("aria-expanded")).toBe("false")

		act(() => {
			input.focus()
		})
		expect(screen.getAllByRole("option")).toHaveLength(2)

		fireEvent.keyDown(input, { key: "Escape" })
		act(() => {
			input.blur()
			input.focus()
		})
		expect(screen.queryByRole("listbox")).toBeNull()
	})

	it("keeps the field focused on a press on the list's own edge", () => {
		openMentions()

		expect(fireEvent.mouseDown(screen.getByRole("listbox"))).toBe(false)
	})

	it("completes an option picked with the pointer", () => {
		openMentions()

		const option = screen.getAllByRole("option")[0]

		if (option === undefined) {
			throw new Error("no option")
		}

		fireEvent.mouseDown(option)

		expect(useChatComposerStore.getState().entries[PARTICIPANT_CHAT.uuid]?.draft).toMatch(/^hi @\S+@filen\.io $/)
	})
})

describe("Composer — sending", () => {
	it("deletes the persisted draft at once instead of through the debounce", () => {
		deleteDraft.mockClear()
		saveDraftDebounced.mockClear()
		renderComposer()

		const input = screen.getByRole("textbox", { name: "Message" })

		fireEvent.change(input, { target: { value: "hello" } })
		saveDraftDebounced.mockClear()
		fireEvent.keyDown(input, { key: "Enter", code: "Enter" })

		expect(deleteDraft).toHaveBeenCalledWith(CHAT.uuid)
		expect(saveDraftDebounced).not.toHaveBeenCalledWith(CHAT.uuid, "hello")
	})
})

describe("Composer — a message that could not be saved to this device", () => {
	it.each([
		{ held: false, toasts: [["Message couldn't be saved to this device"]] },
		{ held: true, toasts: [] }
	])("is told unless another tab is signing out ($held)", async ({ held, toasts }) => {
		signOut.held = held
		toastError.mockClear()
		enqueueChatMessage.mockResolvedValueOnce(false)
		renderComposer()

		const input = screen.getByRole("textbox", { name: "Message" })

		fireEvent.change(input, { target: { value: "hello" } })
		await act(async () => {
			fireEvent.keyDown(input, { key: "Enter", code: "Enter" })
			await Promise.resolve()
		})
		signOut.held = false

		expect(enqueueChatMessage).toHaveBeenCalled()
		expect(toastError.mock.calls).toEqual(toasts)
	})
})

describe("Composer — length limit", () => {
	// The description as assistive tech reads it: aria-hidden descendants of a referenced node are left out.
	function describedText(input: HTMLElement): string {
		return (input.getAttribute("aria-describedby") ?? "")
			.split(" ")
			.map(id => {
				const clone = document.getElementById(id)?.cloneNode(true)

				if (!(clone instanceof HTMLElement)) {
					return ""
				}

				for (const hidden of clone.querySelectorAll("[aria-hidden='true']")) {
					hidden.remove()
				}

				return clone.textContent
			})
			.join(" ")
	}

	it("ties the counter and the error to the field while over the limit", () => {
		renderComposer()

		const input = screen.getByRole("textbox", { name: "Message" })

		fireEvent.change(input, { target: { value: "a".repeat(MAX_CHAT_MESSAGE_LENGTH + 3) } })

		const errorId = input.getAttribute("aria-errormessage")
		const error = errorId !== null ? document.getElementById(errorId) : null

		expect(input.getAttribute("aria-invalid")).toBe("true")
		expect(error?.textContent).toMatch(/^Message is too long/)
		expect(error?.getAttribute("role")).toBe("alert")
		expect(describedText(input)).toContain("3 characters over the limit")
		expect(describedText(input)).toContain("Message is too long")
	})

	it("names the counter near the limit without marking the field invalid", () => {
		renderComposer()

		const input = screen.getByRole("textbox", { name: "Message" })

		fireEvent.change(input, { target: { value: "a".repeat(MAX_CHAT_MESSAGE_LENGTH - 1) } })

		expect(describedText(input)).toBe("1 character remaining")
		expect(input.hasAttribute("aria-errormessage")).toBe(false)
	})

	it("sets neither reference well under the limit", () => {
		renderComposer()

		const input = screen.getByRole("textbox", { name: "Message" })

		fireEvent.change(input, { target: { value: "short" } })

		expect(input.hasAttribute("aria-describedby")).toBe(false)
		expect(input.hasAttribute("aria-errormessage")).toBe(false)
	})
})
