// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement, type ReactNode } from "react"

vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: () => ({ color: "#000" }) }))
vi.mock("@/components/ui/view", () => ({
	default: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
	CrossGlassContainerView: ({ children, className }: { children?: ReactNode; className?: string }) =>
		createElement("div", { "data-testid": "glass", "data-class": className }, children)
}))
vi.mock("@/components/ui/pressables", () => ({
	PressableScale: ({
		children,
		onPress,
		enabled,
		accessibilityRole,
		accessibilityLabel,
		accessibilityState
	}: {
		children?: ReactNode
		onPress?: () => void
		enabled?: boolean
		accessibilityRole?: string
		accessibilityLabel?: string
		accessibilityState?: { disabled?: boolean }
	}) =>
		createElement(
			"div",
			{
				role: accessibilityRole,
				"aria-label": accessibilityLabel,
				"aria-disabled": accessibilityState?.disabled,
				onClick: enabled ? onPress : undefined
			},
			children
		)
}))
vi.mock("@expo/vector-icons/Ionicons", () => ({ default: () => null }))

import PreviewSaveButton from "@/components/drivePreview/previewSaveButton"

function mount(enabled: boolean) {
	const onPress = vi.fn()

	render(
		<PreviewSaveButton
			onPress={onPress}
			enabled={enabled}
			top={0}
			insetRight={0}
		/>
	)

	return onPress
}

afterEach(() => {
	cleanup()
})

describe("PreviewSaveButton", () => {
	it("is a button named by the save label", () => {
		const onPress = mount(true)
		const button = screen.getByRole("button", { name: "save" })

		fireEvent.click(button)

		expect(onPress).toHaveBeenCalledTimes(1)
		expect(button.getAttribute("aria-disabled")).toBe("false")
		expect(screen.getByTestId("glass").getAttribute("data-class")).not.toContain("opacity-50")
	})

	it("shows and reports that it is disabled", () => {
		mount(false)

		expect(screen.getByRole("button", { name: "save" }).getAttribute("aria-disabled")).toBe("true")
		expect(screen.getByTestId("glass").getAttribute("data-class")).toContain("opacity-50")
	})
})
