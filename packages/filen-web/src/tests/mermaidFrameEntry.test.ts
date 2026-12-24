// @vitest-environment jsdom

import { expect, it, vi } from "vitest"

// The diagram frame's script answering a job, mermaid itself faked: the reply must load as an SVG document (XML), while
// mermaid's own answer is HTML-serialised.

const HTML_SERIALISED = '<svg viewBox="0 0 10 20"><text>a&nbsp;b &amp;nbsp; c</text></svg>'

vi.mock("mermaid", () => ({ default: { initialize: () => undefined, render: () => Promise.resolve({ svg: HTML_SERIALISED }) } }))

it("answers with an SVG an XML parser reads, non-breaking spaces kept", async () => {
	const post = vi.spyOn(window, "postMessage").mockImplementation(() => undefined)

	await import("@/mermaidFrame/entry")

	window.dispatchEvent(new MessageEvent("message", { source: window, data: { id: 1, source: "pie", theme: "dark" } }))
	await vi.waitFor(() => {
		expect(post).toHaveBeenCalledTimes(2)
	})

	const { svg } = post.mock.calls[1]?.[0] as { svg: string }
	const parsed = new DOMParser().parseFromString(svg.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"'), "image/svg+xml")

	expect(parsed.querySelector("parsererror")).toBeNull()
	expect(parsed.documentElement.textContent).toBe("a\u00a0b &nbsp; c")
})
