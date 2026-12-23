// @vitest-environment happy-dom

import { vi, describe, it, expect } from "vitest"
import { createElement, type ReactElement } from "react"
import { render, fireEvent } from "@testing-library/react"

vi.mock("react-native", async () => {
	const actual = await import("@/tests/mocks/reactNative")
	const { createElement: h } = await import("react")

	return {
		...actual,
		ActivityIndicator: (props: { color?: string }) => h("div", { "data-testid": "activity", "data-color": props.color })
	}
})

vi.mock("react-native-reanimated", () => ({ FadeOut: { duration: () => undefined } }))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("uniwind", () => ({ useResolveClassNames: (className: string) => ({ color: `resolved:${className}` }) }))

vi.mock("@filen/shared", () => ({
	cn: (...parts: (string | undefined)[]) => parts.filter(Boolean).join(" ")
}))

function box(tag: string) {
	return async () => {
		const { createElement: h } = await import("react")
		const Box = (props: { children?: unknown; className?: string; pointerEvents?: string }) =>
			h(tag, { className: props.className, "data-pointer-events": props.pointerEvents }, props.children as never)

		return { default: Box, AnimatedView: Box }
	}
}

vi.mock("@/components/ui/view", box("div"))
vi.mock("@/components/ui/animated", box("section"))
vi.mock("@/components/ui/text", box("span"))
vi.mock("@/components/ui/button", box("div"))

vi.mock("@/components/ui/pressables", async () => {
	const { createElement: h } = await import("react")

	return {
		PressableScale: (props: { onPress: () => void; children?: unknown }) =>
			h("button", { onClick: props.onPress }, props.children as never)
	}
})

vi.mock("@expo/vector-icons/Ionicons", async () => {
	const { createElement: h } = await import("react")

	return {
		default: (props: { name: string; color?: string }) => h("i", { "data-icon": props.name, "data-color": props.color })
	}
})

import { PreviewMessage, PreviewSpinner, PreviewStatusMessage } from "@/components/drivePreview/previewStatus"
import PreviewLoadingOverlay from "@/components/drivePreview/previewLoadingOverlay"
import PreviewLoadFailedNotice from "@/components/drivePreview/previewLoadFailedNotice"
import UnavailableOfflineNotice from "@/components/drivePreview/unavailableOfflineNotice"
import ListEmpty from "@/components/ui/listEmpty"

function textClasses(element: ReactElement): string[] {
	return [...render(element).container.querySelectorAll("span")].map(span => span.getAttribute("class") ?? "")
}

const themed = expect.stringContaining("text-muted-foreground")
const light = expect.stringContaining("text-white/70")
const status = { icon: "warning-outline", text: "text" } as const

describe("preview status colours follow the surface", () => {
	it.each([
		["PreviewStatusMessage", createElement(PreviewStatusMessage, status), themed],
		["PreviewStatusMessage onBlack", createElement(PreviewStatusMessage, { ...status, onBlack: true }), light],
		["PreviewMessage", createElement(PreviewMessage, status), themed],
		["PreviewMessage onBlack", createElement(PreviewMessage, { ...status, onBlack: true }), light],
		["UnavailableOfflineNotice", createElement(UnavailableOfflineNotice), light],
		["UnavailableOfflineNotice on a themed page", createElement(UnavailableOfflineNotice, { onBlack: false }), themed],
		["PreviewLoadFailedNotice", createElement(PreviewLoadFailedNotice, { onRetry: vi.fn() }), light],
		["PreviewLoadFailedNotice on a themed page", createElement(PreviewLoadFailedNotice, { onRetry: vi.fn(), onBlack: false }), themed],
		["PreviewLoadingOverlay", createElement(PreviewLoadingOverlay, { status: "error" }), light]
	])("%s", (_name, element, expected) => {
		expect(textClasses(element)[0]).toEqual(expected)
	})

	it("PreviewSpinner is white unless its page passes a colour", () => {
		const color = (element: ReactElement) =>
			render(element).container.querySelector("[data-testid='activity']")?.getAttribute("data-color")

		expect(color(createElement(PreviewSpinner, {}))).toBe("white")
		expect(color(createElement(PreviewSpinner, { color: "#000" }))).toBe("#000")
	})

	it("ListEmpty follows the theme, and turns light in icon, title and description on black", () => {
		const empty = { icon: "eye-off-outline", title: "title", description: "description" } as const
		const onTheme = render(createElement(ListEmpty, empty)).container
		const onBlack = render(createElement(ListEmpty, { ...empty, onBlack: true })).container
		const classes = (container: Element) => [...container.querySelectorAll("span")].map(span => span.getAttribute("class"))

		expect(onTheme.querySelector("i")?.getAttribute("data-color")).toBe("resolved:text-muted-foreground")
		expect(classes(onTheme)).toEqual([expect.stringContaining("text-foreground"), themed])
		expect(onBlack.querySelector("i")?.getAttribute("data-color")).toBe("resolved:text-white/70")
		expect(classes(onBlack)).toEqual([expect.stringMatching(/text-white(?!\/)/), light])
	})
})

describe("PreviewLoadingOverlay", () => {
	it("lets every touch through while loading, and offers no Retry", () => {
		const { container } = render(createElement(PreviewLoadingOverlay, { status: "loading", onRetry: vi.fn() }))

		expect(container.querySelector("section")?.getAttribute("data-pointer-events")).toBe("none")
		expect(container.querySelector("button")).toBeNull()
	})

	it("takes touches on the Retry button alone after a failure", () => {
		const onRetry = vi.fn()
		const { container } = render(createElement(PreviewLoadingOverlay, { status: "error", onRetry }))

		expect(container.querySelector("section")?.getAttribute("data-pointer-events")).toBe("box-none")
		expect(container.querySelector("i")?.closest("div[data-pointer-events='none']")).not.toBeNull()
		expect(container.querySelector("button")?.closest("div[data-pointer-events='none']")).toBeNull()

		fireEvent.click(container.querySelector("button") as Element)

		expect(onRetry).toHaveBeenCalledTimes(1)
	})

	it("shows no button for a failure a retry cannot change", () => {
		const { container } = render(createElement(PreviewLoadingOverlay, { status: "error" }))

		expect(container.textContent).toBe("preview_load_failed")
		expect(container.querySelector("button")).toBeNull()
	})
})
