// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://app.filen.io/"}

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { createTestQueryClient, queryClientWrapper } from "@/tests/testQueryClient"
import "@/lib/i18n"

const { kvStore } = vi.hoisted(() => ({ kvStore: new Map<string, unknown>() }))

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: (key: string) => Promise.resolve(kvStore.get(key) ?? null),
	kvSetJson: (key: string, value: unknown) => {
		kvStore.set(key, value)

		return Promise.resolve()
	}
}))

import { RichReader } from "@/features/notes/components/reader/richReader"

const CONTENT = '<p><a href="https://example.com/a">web</a> <a href="mailto:a@example.com">mail</a></p>'

async function renderReader(content = CONTENT): Promise<void> {
	const client = createTestQueryClient()

	render(<RichReader content={content} />, { wrapper: queryClientWrapper(client) })

	await waitFor(() => {
		expect(client.getQueryState(["trustedLinks", "domains"])?.status).toBe("success")
	})
}

function click(name: string, button = 0): MouseEvent {
	const event = new MouseEvent(button === 0 ? "click" : "auxclick", { bubbles: true, cancelable: true, button })

	screen.getByText(name).dispatchEvent(event)

	return event
}

beforeEach(() => {
	kvStore.clear()
})

afterEach(() => {
	cleanup()
	vi.restoreAllMocks()
})

describe("RichReader links", () => {
	it("asks before a click or middle-click opens a domain not trusted yet", async () => {
		await renderReader()

		expect(screen.getByText("web").getAttribute("target")).toBe("_blank")
		expect(click("web", 2).defaultPrevented).toBe(false)
		expect(click("web", 1).defaultPrevented).toBe(true)

		const dialog = await screen.findByRole("alertdialog", { name: "Open external link?" })

		expect(dialog.textContent).toContain("example.com")
	})

	it("opens a trusted domain and a mailto: link at once", async () => {
		kvStore.set("chats.trustedLinkDomains.v1", ["example.com"])
		await renderReader()

		expect(click("web").defaultPrevented).toBe(false)
		expect(click("mail").defaultPrevented).toBe(false)
		expect(screen.queryByRole("alertdialog")).toBeNull()
	})

	// Addresses the link policy refuses as written, which a browser still resolves to another site.
	const ELSEWHERE = [
		["//evil.example/x", "https://evil.example/x"],
		["/\\evil.example/x", "https://evil.example/x"],
		["https:\\\\evil.example/x", "https://evil.example/x"],
		["http:/evil.example/x", "http://evil.example/x"],
		["https://evil.example/a b", "https://evil.example/a%20b"]
	] as const

	it.each(ELSEWHERE)("asks about the site %s leads to and opens the resolved address", async (href, resolved) => {
		const open = vi.spyOn(window, "open").mockReturnValue(null)

		await renderReader(`<p><a href="${href}">odd</a></p>`)

		expect(click("odd").defaultPrevented).toBe(true)
		expect((await screen.findByRole("alertdialog")).textContent).toContain("evil.example")

		fireEvent.click(screen.getByRole("button", { name: "Cancel" }))

		await waitFor(() => {
			expect(screen.queryByRole("alertdialog")).toBeNull()
		})

		expect(click("odd", 1).defaultPrevented).toBe(true)

		fireEvent.click(await screen.findByRole("button", { name: "Open link" }))

		expect(open.mock.calls).toEqual([[resolved, "_blank", "noopener,noreferrer"]])

		await waitFor(() => {
			expect(kvStore.get("chats.trustedLinkDomains.v1")).toEqual(["evil.example"])
		})
	})

	it.each(ELSEWHERE)("opens %s at once when its domain is trusted", async href => {
		kvStore.set("chats.trustedLinkDomains.v1", ["evil.example"])
		await renderReader(`<p><a href="${href}">odd</a></p>`)

		expect(click("odd").defaultPrevented).toBe(false)
		expect(screen.queryByRole("alertdialog")).toBeNull()
	})

	it.each(["tel:+49 30 123456", "sms:+49 30 123456", "mailto:a@example.com?subject=Hello World"])(
		"leaves %s to the program that handles it",
		async href => {
			await renderReader(`<p><a href="${href}">contact</a></p>`)

			expect(screen.getByText("contact").getAttribute("href")).toBe(href)
			expect(click("contact").defaultPrevented).toBe(false)
			expect(click("contact", 1).defaultPrevented).toBe(false)
			expect(screen.queryByRole("alertdialog")).toBeNull()
		}
	)

	it.each(["example.com", "/drive", "#part", "https:evil.example", "//app.filen.io/drive", "ftp://evil.example/x"])(
		"neither opens nor asks about %s",
		async href => {
			await renderReader(`<p><a href="${href}">inert</a></p>`)

			expect(screen.getByText("inert").getAttribute("href")).toBe(href)
			expect(click("inert").defaultPrevented).toBe(true)
			expect(click("inert", 1).defaultPrevented).toBe(true)
			expect(screen.queryByRole("alertdialog")).toBeNull()
		}
	)
})
