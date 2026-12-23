// @vitest-environment happy-dom

import { vi, describe, it, expect, afterEach } from "vitest"
import { cleanup, render } from "@testing-library/react"
import { type AccessibilityProps } from "react-native"
import { type ReactNode } from "react"

type HostProps = AccessibilityProps & { children?: ReactNode }

const { host } = vi.hoisted(() => ({
	host: (name: string) => {
		const Host = ({ children, accessible, accessibilityRole, accessibilityLabel, importantForAccessibility }: HostProps) => (
			<div
				data-host={name}
				data-accessible={String(accessible)}
				data-important={importantForAccessibility}
				role={accessibilityRole}
				aria-label={accessibilityLabel}
			>
				{children}
			</div>
		)

		return Host
	}
}))

vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: () => ({ color: "#000" }) }))
vi.mock("@/components/ui/view", () => ({
	default: host("view"),
	// Drops every prop it doesn't know, like the real one.
	CrossGlassContainerView: ({ children }: { children?: ReactNode }) => <div data-host="glass">{children}</div>
}))
vi.mock("@/components/ui/pressables", () => ({ PressableScale: host("pressable") }))
vi.mock("@expo/vector-icons/Ionicons", () => ({ default: () => <i /> }))

import EllipsisMenuTrigger from "@/components/ui/ellipsisMenuTrigger"

afterEach(() => {
	cleanup()
})

describe("EllipsisMenuTrigger", () => {
	// Android's MenuView makes only its direct child open the menu for TalkBack.
	it("names the outermost element, the one the menu makes clickable", () => {
		const trigger = render(<EllipsisMenuTrigger />).container.firstElementChild

		expect(trigger?.getAttribute("aria-label")).toBe("more_actions")
		expect(trigger?.getAttribute("role")).toBe("button")
		expect(trigger?.getAttribute("data-accessible")).toBe("true")
	})

	it("keeps the pressable inside out of the accessibility tree", () => {
		const { container } = render(<EllipsisMenuTrigger />)
		const pressable = container.querySelector('[data-host="pressable"]')

		expect(pressable?.getAttribute("data-accessible")).toBe("false")
		expect(pressable?.getAttribute("data-important")).toBe("no-hide-descendants")
		expect(container.querySelectorAll("[aria-label]")).toHaveLength(1)
	})
})
