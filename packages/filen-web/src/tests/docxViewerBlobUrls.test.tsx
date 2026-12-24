// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { render as renderUi, screen, waitFor } from "@testing-library/react"
import type { ReactElement } from "react"
import { createTestQueryClient, queryClientWrapper } from "@/tests/testQueryClient"
import "@/lib/i18n"
import { barePackage } from "@/tests/fixtures/docxPackage"

// Links open through the trusted-domain query (useTrustedLinkGate).
function render(ui: ReactElement) {
	return renderUi(ui, { wrapper: queryClientWrapper(createTestQueryClient()) })
}

// docx-preview (now only the fallback when the own engine fails) mints an object URL per embedded image
// and font and never revokes one; the fallback owns that, once the render it belongs to is gone.

const { renderAsync } = vi.hoisted(() => ({
	renderAsync: vi.fn<(bytes: Uint8Array, host: HTMLElement) => Promise<void>>()
}))

vi.mock("@/features/preview/lib/docxPreviewRender", () => ({ renderDocxPreview: renderAsync }))

const { DocxPreviewFallback } = await import("@/features/preview/components/docxPreviewFallback")

const bytes = barePackage()

// The host docx-preview last rendered into: it sits in a shadow root, which testing-library does not search.
function renderedHost(): HTMLElement | undefined {
	return renderAsync.mock.lastCall?.[1]
}

async function renderedLink(text: string): Promise<HTMLAnchorElement> {
	return waitFor(() => {
		const anchor = renderedHost()?.querySelector("a[target]")

		if (!(anchor instanceof HTMLAnchorElement) || anchor.textContent !== text) {
			throw new Error(`no link ${text}`)
		}

		return anchor
	})
}

const revokeObjectURL = vi.fn<(url: string) => void>()

beforeEach(() => {
	URL.revokeObjectURL = revokeObjectURL
})

afterEach(() => {
	revokeObjectURL.mockReset()
	renderAsync.mockReset()
})

function paint(host: HTMLElement): void {
	host.innerHTML = `<style>@font-face { src: url(blob:https://app/font) }</style><img src="blob:https://app/img">`
}

describe("DocxPreviewFallback object URLs", () => {
	it("keeps them while the document is shown and revokes them on unmount", async () => {
		renderAsync.mockImplementation((_bytes, host) => {
			paint(host)

			return Promise.resolve()
		})

		const view = render(
			<DocxPreviewFallback
				bytes={bytes}
				alt="doc.docx"
			/>
		)

		await waitFor(() => {
			expect(renderedHost()?.querySelector("img")).toBeInstanceOf(HTMLImageElement)
			expect(renderedHost()?.isConnected).toBe(true)
		})

		expect(revokeObjectURL).not.toHaveBeenCalled()

		view.unmount()

		expect(revokeObjectURL.mock.calls.map(([url]) => url).sort()).toEqual(["blob:https://app/font", "blob:https://app/img"])
	})

	it("revokes right away the URLs of a render that finishes after unmount", async () => {
		let finish: () => void = () => undefined
		renderAsync.mockImplementation(
			(_bytes, host) =>
				new Promise<void>(resolve => {
					finish = () => {
						paint(host)
						resolve()
					}
				})
		)

		const view = render(
			<DocxPreviewFallback
				bytes={bytes}
				alt="doc.docx"
			/>
		)

		await waitFor(() => {
			expect(renderAsync).toHaveBeenCalled()
		})

		view.unmount()
		finish()

		await waitFor(() => {
			expect(revokeObjectURL).toHaveBeenCalledTimes(2)
		})
	})
})

describe("DocxPreviewFallback links", () => {
	it("asks before a web link opens a domain not trusted yet", async () => {
		renderAsync.mockImplementation((_bytes, host) => {
			host.innerHTML = `<p><a href="https://example.com/x">Web</a></p>`

			return Promise.resolve()
		})

		const view = render(
			<DocxPreviewFallback
				bytes={bytes}
				alt="doc.docx"
			/>
		)
		const anchor = await renderedLink("Web")
		const click = new MouseEvent("click", { bubbles: true, cancelable: true, composed: true })

		anchor.dispatchEvent(click)

		expect(click.defaultPrevented).toBe(true)
		expect(await screen.findByRole("alertdialog", { name: "Open external link?" })).toBeTruthy()
		view.unmount()
	})

	// A browser that walks past a link without an address opens the one around it.
	it("asks for the link around one whose address was refused", async () => {
		renderAsync.mockImplementation((_bytes, host) => {
			const outer = document.createElement("a")
			const inner = document.createElement("a")

			outer.href = "https://example.com/x"
			inner.setAttribute("href", "javascript:void(0)")
			inner.textContent = "Inner"
			outer.appendChild(inner)
			host.replaceChildren(outer)

			return Promise.resolve()
		})

		const view = render(
			<DocxPreviewFallback
				bytes={bytes}
				alt="doc.docx"
			/>
		)
		const inner = (await renderedLink("Inner")).querySelector("a")

		expect(inner?.hasAttribute("href")).toBe(false)

		for (const [type, button] of [
			["click", 0],
			["auxclick", 1]
		] as const) {
			const click = new MouseEvent(type, { bubbles: true, cancelable: true, composed: true, button })

			inner?.dispatchEvent(click)
			expect(click.defaultPrevented).toBe(true)
		}

		expect(await screen.findByRole("alertdialog", { name: "Open external link?" })).toBeTruthy()
		view.unmount()
	})

	it("asks before a middle-click opens it too, and leaves other buttons alone", async () => {
		renderAsync.mockImplementation((_bytes, host) => {
			host.innerHTML = `<p><a href="https://example.com/x">Web</a></p>`

			return Promise.resolve()
		})

		const view = render(
			<DocxPreviewFallback
				bytes={bytes}
				alt="doc.docx"
			/>
		)
		const anchor = await renderedLink("Web")
		const right = new MouseEvent("auxclick", { bubbles: true, cancelable: true, composed: true, button: 2 })

		anchor.dispatchEvent(right)
		expect(right.defaultPrevented).toBe(false)
		expect(screen.queryByRole("alertdialog")).toBeNull()

		const middle = new MouseEvent("auxclick", { bubbles: true, cancelable: true, composed: true, button: 1 })

		anchor.dispatchEvent(middle)
		expect(middle.defaultPrevented).toBe(true)
		expect(await screen.findByRole("alertdialog", { name: "Open external link?" })).toBeTruthy()
		view.unmount()
	})
})
