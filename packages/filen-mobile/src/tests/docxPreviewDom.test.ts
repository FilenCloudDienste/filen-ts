// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { createElement } from "react"
import { render, waitFor, cleanup } from "@testing-library/react"

const { mockRenderAsync } = vi.hoisted(() => ({
	mockRenderAsync: vi.fn()
}))

vi.mock("docx-preview", () => ({ renderAsync: mockRenderAsync }))
vi.mock("@/hooks/useDomEvents/domConsoleProxy", () => ({ installDomConsoleProxy: () => {} }))
vi.mock("@/lib/domViewport", () => ({ installDomViewportReset: () => {} }))

import Dom from "@/components/docxPreview/dom"
import { parseDocxStatusMessage } from "@/components/docxPreview/protocol"

const posted: unknown[] = []

function statuses() {
	return posted.map(message => parseDocxStatusMessage(message)).filter(status => status !== null)
}

function renderDom() {
	return render(createElement(Dom, { readRange: async () => btoa("PK"), fileSize: 2 }))
}

beforeEach(() => {
	posted.length = 0
	mockRenderAsync.mockReset().mockResolvedValue(undefined)
	vi.spyOn(console, "error").mockImplementation(() => {})
	vi.stubGlobal("ReactNativeWebView", { postMessage: (message: string) => posted.push(JSON.parse(message)) })
})

afterEach(() => {
	cleanup()
	vi.unstubAllGlobals()
	vi.restoreAllMocks()
})

describe("docx page — status reports", () => {
	it("reports ready only once the rendered document is hardened", async () => {
		let hrefWhenReady: string | null | undefined

		mockRenderAsync.mockImplementation(async (_bytes: unknown, container: HTMLElement) => {
			container.innerHTML = `<a href="javascript:alert(1)">x</a>`
		})

		vi.stubGlobal("ReactNativeWebView", {
			postMessage: (message: string) => {
				posted.push(JSON.parse(message))

				if (statuses().at(-1) === "ready") {
					hrefWhenReady = document.querySelector("a")?.getAttribute("href")
				}
			}
		})

		renderDom()

		expect(statuses()).toEqual(["booted"])

		await waitFor(() => expect(statuses()).toEqual(["booted", "ready"]))

		expect(hrefWhenReady).toBeNull()
	})

	it("reports ready only once symbol-font bullets show", async () => {
		mockRenderAsync.mockImplementation(async (_bytes: unknown, container: HTMLElement) => {
			container.innerHTML = `<style>p:before { content: "\uf0b7\\9"; font-family: Symbol }</style><p>Item</p>`
		})

		const { container } = renderDom()

		await waitFor(() => expect(statuses()).toEqual(["booted", "ready"]))

		expect(container.querySelector("style")?.sheet?.cssRules[0]?.cssText).toContain("\u2022")
	})

	it("reports a document that cannot be rendered and shows no text of its own", async () => {
		mockRenderAsync.mockRejectedValue(new Error("Corrupted zip"))

		const { container } = renderDom()

		await waitFor(() => expect(statuses()).toEqual(["booted", "failed"]))

		expect(container.textContent).toBe("")
	})

	it.each([
		["resolves", () => Promise.resolve()],
		["rejects", () => Promise.reject(new Error("gone"))]
	])("reports nothing when the render %s after the page was torn down", async (_name, settle) => {
		let finish = () => {}

		mockRenderAsync.mockImplementation(async () => {
			await new Promise<void>(resolve => {
				finish = resolve
			})

			await settle()
		})

		const { unmount } = renderDom()

		await waitFor(() => expect(mockRenderAsync).toHaveBeenCalled())

		unmount()
		finish()

		await new Promise(resolve => setTimeout(resolve, 0))

		expect(statuses()).toEqual(["booted"])
	})
})
