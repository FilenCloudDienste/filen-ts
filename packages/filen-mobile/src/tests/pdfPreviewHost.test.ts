// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { createElement, type ReactNode } from "react"
import { render, act, cleanup } from "@testing-library/react"

type DomProps = {
	saveRequest: unknown
	dom: {
		onMessage: (event: { nativeEvent: { data: string } }) => void
		onContentProcessDidTerminate: () => void
		onRenderProcessGone: () => void
	}
}

const { domState, target } = vi.hoisted(() => ({
	domState: { props: null as unknown },
	target: { writeChunk: vi.fn(), begin: vi.fn(), finish: vi.fn(), discard: vi.fn() }
}))

vi.mock("@/components/pdfPreview/dom", () => ({
	default: (props: unknown) => {
		domState.props = props

		return null
	}
}))

vi.mock("@/components/domKeyboardHost", async () => {
	const { createElement: h } = await import("react")

	return {
		default: ({ children }: { children?: ReactNode }) => h("div", null, children),
		DOM_HOST_WEBVIEW_PROPS: {},
		DOM_HOST_BOOT_TIMEOUT_MS: 20000
	}
})

vi.mock("react-native", async () => {
	const actual = await import("@/tests/mocks/reactNative")
	const { createElement: h } = await import("react")

	return {
		...actual,
		ActivityIndicator: ({ color }: { color?: string }) => h("div", { "data-testid": "activity", "data-color": color })
	}
})

vi.mock("@/components/ui/view", async () => {
	const { createElement: h } = await import("react")

	return { default: ({ children }: { children?: ReactNode }) => h("div", null, children) }
})

vi.mock("@/components/ui/text", () => ({ default: () => null }))
vi.mock("@/components/ui/pressables", () => ({ PressableScale: () => null }))

vi.mock("@/components/drivePreview/previewStatus", async () => {
	const { createElement: h } = await import("react")

	return { PreviewStatusMessage: ({ text }: { text: string }) => h("p", null, text) }
})

vi.mock("@/hooks/useChunkedWriteTarget", () => ({ default: () => target }))
vi.mock("@/hooks/useOpenExternalLink", () => ({ default: () => async () => {} }))
vi.mock("@/hooks/useResolveClassNames", () => ({
	useResolveClassNames: (className: string) =>
		className.startsWith("bg-") ? { backgroundColor: `background:${className}` } : { color: `color:${className}` }
}))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@/lib/prompts", () => ({ default: {} }))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

import PdfPreview from "@/components/pdfPreview"
import { PDF_EVENT_KEY } from "@/components/pdfPreview/protocol"

type SaveHandle = { current: (() => Promise<unknown>) | null }

function domProps(): DomProps {
	return domState.props as DomProps
}

function viewerEvent(event: string) {
	act(() => {
		domProps().dom.onMessage({ nativeEvent: { data: JSON.stringify({ [PDF_EVENT_KEY]: { event } }) } })
	})
}

function renderHost() {
	const saveHandleRef: SaveHandle = { current: null }
	const onEditedChange = vi.fn()
	const { container } = render(
		createElement(PdfPreview, {
			readRange: vi.fn(),
			fileSize: 10,
			readOnly: false,
			onEditedChange,
			saveHandleRef: saveHandleRef as never
		})
	)

	return { container, saveHandleRef, onEditedChange }
}

async function startSave(saveHandleRef: SaveHandle) {
	const settled = vi.fn()

	await act(async () => {
		saveHandleRef.current?.().then(settled)
	})

	return settled
}

beforeEach(() => {
	vi.useFakeTimers()

	domState.props = null

	for (const fn of Object.values(target)) {
		fn.mockReset()
	}
})

afterEach(() => {
	cleanup()
	vi.useRealTimers()
})

describe("PdfPreview — loading overlay", () => {
	it("colours the spinner for the themed background it sits on", () => {
		const { container } = renderHost()

		expect(container.querySelector("[data-testid='activity']")?.getAttribute("data-color")).toBe("color:text-foreground")
	})
})

describe("PdfPreview — renderer death", () => {
	it.each(["onContentProcessDidTerminate", "onRenderProcessGone"] as const)(
		"%s: a save started afterwards fails at once and the lost edits are no longer offered",
		async handler => {
			const { container, saveHandleRef, onEditedChange } = renderHost()

			viewerEvent("ready")
			viewerEvent("firstPagePainted")
			viewerEvent("edited")

			expect(onEditedChange).toHaveBeenLastCalledWith(true)

			act(() => {
				domProps().dom[handler]()
			})

			expect(container.textContent).toBe("unable_to_load_pdf")
			expect(onEditedChange).toHaveBeenLastCalledWith(false)

			const settled = await startSave(saveHandleRef)

			expect(settled).toHaveBeenCalledExactlyOnceWith(null)
			expect(target.begin).not.toHaveBeenCalled()
			expect(domProps().saveRequest).toBeNull()
		}
	)

	it("settles a save already in flight", async () => {
		const { saveHandleRef } = renderHost()

		viewerEvent("firstPagePainted")

		const settled = await startSave(saveHandleRef)

		expect(target.begin).toHaveBeenCalledTimes(1)
		expect(settled).not.toHaveBeenCalled()

		await act(async () => {
			domProps().dom.onRenderProcessGone()
		})

		expect(settled).toHaveBeenCalledExactlyOnceWith(null)
	})
})
