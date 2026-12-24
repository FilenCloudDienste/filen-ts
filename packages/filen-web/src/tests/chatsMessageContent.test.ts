// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest"
import { render, cleanup } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { createElement } from "react"
import type { Chat } from "@filen/sdk-rs"
import "@/lib/i18n"
import { MessageContent } from "@/features/chats/components/thread/messageContent"
import { customEmojiImageForShortcode } from "@/features/chats/lib/emoji"
import { segmentMessage } from "@filen/shared"
import { mockChat as fixtureChat, mockChatParticipant } from "@/tests/fixtures/sdk"

afterEach(() => {
	cleanup()
})

function mockChat(overrides: Partial<Chat> = {}): Chat {
	return fixtureChat({ uuid: "aaaaaaaa-0000-0000-0000-000000000000", ...overrides })
}

// External links read their domain trust through a query.
function content(chat: Chat, text: string, highlight?: string) {
	return createElement(
		QueryClientProvider,
		{ client: new QueryClient() },
		createElement(MessageContent, { participants: chat.participants, segments: segmentMessage(text), highlight })
	)
}

// A custom-pack shortcode renders as its image, and a message that's entirely emoji
// shortcodes renders "jumbo" (larger), mirroring mobile's emojiSize 32/20 split (regexed.logic.ts's
// isEmojiOnly, wired through messageContent.tsx).
describe("MessageContent — custom emoji pack + jumbo sizing", () => {
	it("renders a custom-pack shortcode as its image, at the normal (non-jumbo) size", () => {
		const { container } = render(content(mockChat(), "check this out :kekw: nice"))

		const img = container.querySelector("img")
		expect(img).not.toBeNull()
		expect(img?.getAttribute("src")).toBe(customEmojiImageForShortcode("kekw"))
		expect(img?.className).toContain("size-5")
		expect(img?.className).not.toContain("size-12")
	})

	it("renders a message that is ENTIRELY emoji shortcodes at jumbo size", () => {
		const { container } = render(content(mockChat(), ":kekw::pog:"))

		const imgs = container.querySelectorAll("img")
		expect(imgs).toHaveLength(2)

		for (const img of imgs) {
			expect(img.className).toContain("size-12")
			expect(img.className).not.toContain("size-5")
		}
	})

	it("falls back to literal `:shortcode:` text for a shortcode outside both the standard table and the custom pack", () => {
		const { container } = render(content(mockChat(), "hello :definitely_not_a_real_emoji:"))

		expect(container.textContent).toContain(":definitely_not_a_real_emoji:")
		expect(container.querySelector("img")).toBeNull()
	})

	it("renders an unresolved skin-tone shortcode exactly as it was sent", () => {
		const { container } = render(content(mockChat(), "nice :definitely_not_a_real_emoji::skin-tone-2:"))

		expect(container.textContent).toBe("nice :definitely_not_a_real_emoji::skin-tone-2:")
		expect(container.querySelector("img")).toBeNull()
	})

	// The old web app wrote emoji-mart's ids for every emoji it offered, with emoji-mart's skin tones 2 to 6.
	it("renders the old web app's shortcodes from the full set, skin tone included", () => {
		const { container } = render(content(mockChat(), "nice :thumbsup::skin-tone-2: :flag-de: :woman-kiss-man::skin-tone-6:"))

		expect(container.textContent).toBe("nice 👍🏻 🇩🇪 👩🏿‍❤️‍💋‍👨🏿")
	})

	it("renders a standard unicode shortcode at jumbo text size when the message is emoji-only", () => {
		const { container } = render(content(mockChat(), ":joy:"))

		const jumboSpan = container.querySelector(".text-5xl")
		expect(jumboSpan?.textContent).toBe("😂")
	})

	// "clap" exists in both the standard table (👏) and the custom CDN pack — mobile-parity precedence
	// (emoji.ts's emojiForShortcode) means the custom pack wins, so this renders the image, not the glyph.
	it("renders the custom-pack image, not the standard glyph, for a colliding shortcode like clap", () => {
		const { container } = render(content(mockChat(), ":clap:"))

		const img = container.querySelector("img")
		expect(img).not.toBeNull()
		expect(img?.getAttribute("src")).toBe(customEmojiImageForShortcode("clap"))
		expect(container.textContent).not.toContain("👏")
	})

	it("loads a custom-pack emoji image lazily", () => {
		const { container } = render(content(mockChat(), ":kekw:"))

		expect(container.querySelector("img")?.getAttribute("loading")).toBe("lazy")
	})
})

describe("MessageContent — mentions", () => {
	it("renders a current participant's mention as their display name", () => {
		const chat = mockChat({
			participants: [mockChatParticipant({ userId: 2n, email: "alice@example.com", nickName: "Alice" })]
		})

		const { container } = render(content(chat, "hey @alice@example.com nice"))

		expect(container.textContent).toContain("@Alice")
	})

	// A mention of a user who since left the chat (no participant match) must keep the email from the
	// mention text itself — "unknown" would strip the only attribution the message still carries.
	it("renders a mention of a departed (non-participant) user as the email itself, not 'unknown'", () => {
		const { container } = render(content(mockChat(), "hey @gone@example.com nice"))

		expect(container.textContent).toContain("@gone@example.com")
		expect(container.textContent).not.toContain("unknown")
	})
})

describe("MessageContent — inline code", () => {
	it("renders single-backtick text as code in the line of the text", () => {
		const { container } = render(content(mockChat(), "run `npm test` now"))
		const code = container.querySelector("code")

		expect(container.textContent).toBe("run npm test now")
		expect(code?.textContent).toBe("npm test")
		expect(code?.classList.contains("block")).toBe(false)
	})

	it("renders a link inside it as plain text", () => {
		const { container } = render(content(mockChat(), "see `https://example.com`"))

		expect(container.querySelector("code")?.textContent).toBe("https://example.com")
		expect(container.querySelector("a")).toBeNull()
	})

	it("marks the thread search's match in it", () => {
		const { container } = render(content(mockChat(), "run `npm test` now", "test"))

		expect(container.querySelector("code mark")?.textContent).toBe("test")
	})
})

// Every message sits on the pane (own rows only add a faint tint), so links and code blocks take one
// treatment whoever sent them.
describe("MessageContent — colours", () => {
	it("keeps the message text a text node of its own, with no colour of its own", () => {
		const { container } = render(content(mockChat(), "hello"))
		const span = container.firstElementChild

		expect(span?.textContent).toBe("hello")
		expect(span?.className).not.toMatch(/text-(foreground|primary)/)
	})

	it("underlines links in the link blue", () => {
		const { getByRole } = render(content(mockChat(), "see https://example.com/a"))

		expect(getByRole("link").className).toContain("text-chat-link")
	})

	it("fills code blocks with the neutral chat surface", () => {
		const { container } = render(content(mockChat(), "```\nconst a = 1\n```"))

		expect(container.querySelector("code")?.className).toContain("bg-chat-other")
	})
})
