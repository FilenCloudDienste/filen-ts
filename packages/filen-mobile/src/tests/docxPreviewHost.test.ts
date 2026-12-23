// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { createElement, type ReactNode } from "react"
import { render, act, cleanup, fireEvent } from "@testing-library/react"

type DomProps = {
	dom: {
		onMessage: (event: { nativeEvent: { data: string } }) => void
		onContentProcessDidTerminate: () => void
		onRenderProcessGone: () => void
	}
}

const { domState, mockUseFileUriQuery, mockUseRangeSource } = vi.hoisted(() => ({
	domState: { props: null as unknown, mounted: false },
	mockUseFileUriQuery: vi.fn(),
	mockUseRangeSource: vi.fn()
}))

vi.mock("@/components/docxPreview/dom", async () => {
	const { createElement: h, useEffect } = await import("react")

	return {
		default: (props: unknown) => {
			domState.props = props

			useEffect(() => {
				domState.mounted = true

				return () => {
					domState.mounted = false
				}
			}, [])

			return h("div", { "data-testid": "webview" })
		}
	}
})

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

	return {
		default: ({ children, className }: { children?: ReactNode; className?: string }) => h("div", { className }, children)
	}
})

vi.mock("@/components/drivePreview/previewStatus", async () => {
	const { createElement: h } = await import("react")

	return {
		PreviewSpinner: () => h("div", { "data-testid": "gate-spinner" }),
		PreviewMessage: ({ text, onRetry }: { text: string; onRetry?: () => void }) =>
			h("div", { "data-testid": "message" }, text, onRetry ? h("button", { onClick: onRetry }, "retry") : null)
	}
})

vi.mock("@/components/drivePreview/unavailableOfflineNotice", () => ({ default: () => null }))
vi.mock("@/components/drivePreview/previewLoadFailedNotice", () => ({ default: () => null }))
vi.mock("@/components/drivePreview/gallery", () => ({ galleryItemKey: () => "item" }))
vi.mock("@/queries/useFileUri.query", () => ({ default: mockUseFileUriQuery }))
vi.mock("@/hooks/useRangeSource", () => ({ default: mockUseRangeSource }))
vi.mock("@/hooks/useIsOnline", () => ({ default: () => true }))
vi.mock("@/hooks/useOpenExternalLink", () => ({ default: () => async () => {} }))
vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: (className: string) => ({ color: `color:${className}` }) }))
vi.mock("@/stores/useDrivePreview.store", () => ({
	default: (selector: (state: Record<string, unknown>) => unknown) => selector({ headerHeight: 0 })
}))
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("zustand/shallow", async () => await import("@/tests/mocks/zustandShallow"))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

import DocxPreview from "@/components/docxPreview"
import PreviewDocx from "@/components/drivePreview/previewDocx"
import { DOCX_STATUS_KEY } from "@/components/docxPreview/protocol"

function dom(): DomProps["dom"] {
	return (domState.props as DomProps).dom
}

function send(message: unknown) {
	act(() => {
		dom().onMessage({ nativeEvent: { data: JSON.stringify(message) } })
	})
}

function status(value: unknown) {
	send({ [DOCX_STATUS_KEY]: value })
}

function elapse(ms: number) {
	act(() => {
		vi.advanceTimersByTime(ms)
	})
}

function renderHost(onRetry = vi.fn()) {
	const { container } = render(createElement(DocxPreview, { readRange: vi.fn(), fileSize: 10, onRetry }))

	return {
		onRetry,
		spinner: () => container.querySelector("[data-testid='activity']"),
		message: () => container.querySelector("[data-testid='message']"),
		retry: () => container.querySelector("button"),
		overlay: () => container.querySelector(".absolute")
	}
}

beforeEach(() => {
	vi.useFakeTimers()

	domState.props = null
	domState.mounted = false
})

afterEach(() => {
	cleanup()
	vi.useRealTimers()
})

describe("DocxPreview — load status", () => {
	it("covers the mounted page with a themed spinner until the document is ready", () => {
		const host = renderHost()

		expect(host.spinner()?.getAttribute("data-color")).toBe("color:text-foreground")
		expect(host.overlay()?.className).toContain("bg-background")
		expect(domState.mounted).toBe(true)

		status("booted")

		expect(host.spinner()).not.toBeNull()

		status("ready")

		expect(host.overlay()).toBeNull()
		expect(domState.mounted).toBe(true)
	})

	it("shows the translated message, without Retry, when the document cannot be rendered", () => {
		const host = renderHost()

		status("booted")
		status("failed")

		expect(host.message()?.textContent).toBe("preview_load_failed")
		expect(host.spinner()).toBeNull()
		expect(host.retry()).toBeNull()
	})

	it("fails a page that never boots", () => {
		const host = renderHost()

		elapse(19999)

		expect(host.message()).toBeNull()

		elapse(1)

		expect(host.message()?.textContent).toBe("preview_load_failed")
	})

	it("never times out a booted page that is still rendering", () => {
		const host = renderHost()

		status("booted")
		elapse(600000)

		expect(host.message()).toBeNull()
		expect(host.spinner()).not.toBeNull()
	})

	it("keeps a rendered document on screen when a failure or the timeout comes later", () => {
		const host = renderHost()

		status("ready")
		status("failed")
		elapse(600000)

		expect(host.overlay()).toBeNull()
	})

	it.each([["done"], [null], [{ status: "ready" }], [["ready"]], ["toString"]])("ignores the unknown status %j", value => {
		const host = renderHost()

		status(value)

		expect(host.spinner()).not.toBeNull()
	})
})

describe("DocxPreview — renderer death", () => {
	it.each(["onContentProcessDidTerminate", "onRenderProcessGone"] as const)(
		"%s: drops the page and offers Retry, whatever was on screen",
		handler => {
			for (const before of ["booted", "ready", "failed"]) {
				const host = renderHost()

				status(before)
				act(() => {
					dom()[handler]()
				})

				expect(domState.mounted).toBe(false)
				expect(host.message()?.textContent).toContain("preview_load_failed")

				fireEvent.click(host.retry() as HTMLButtonElement)

				expect(host.onRetry).toHaveBeenCalledTimes(1)

				cleanup()
			}
		}
	)

	it("reopens the range source on Retry, which renews its read budget", async () => {
		const { useState } = await import("react")
		let opened = 0

		mockUseFileUriQuery.mockReturnValue({ status: "success", fetchStatus: "idle", data: { uri: "file:///cache/f" } })
		mockUseRangeSource.mockImplementation(() => {
			const [source] = useState(() => {
				opened++

				return { status: "ready", size: 10, readRange: vi.fn() }
			})

			return source
		})

		const { container } = render(
			createElement(PreviewDocx, {
				item: { type: "external", data: { url: "", name: "a.docx" } } as never
			})
		)

		status("ready")

		expect(opened).toBe(1)

		act(() => {
			dom().onRenderProcessGone()
		})

		fireEvent.click(container.querySelector("button") as HTMLButtonElement)

		expect(opened).toBe(2)
		expect(domState.mounted).toBe(true)
		expect(container.querySelector("[data-testid='activity']")).not.toBeNull()
	})
})
