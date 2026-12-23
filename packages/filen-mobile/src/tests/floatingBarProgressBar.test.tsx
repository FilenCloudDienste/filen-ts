// @vitest-environment happy-dom
import { vi, describe, it, expect, afterEach } from "vitest"
import { cleanup, render } from "@testing-library/react"
import { createElement, type ReactNode } from "react"
import type { SharedValue } from "react-native-reanimated"

vi.mock("react-native-reanimated", () => ({
	default: { View: () => createElement("div", { "data-testid": "fill" }) },
	Easing: { linear: undefined },
	useAnimatedStyle: () => ({}),
	useSharedValue: (value: number) => ({ value }),
	withTiming: (value: number) => value
}))
// As uniwind resolves them: a bg-* class declares backgroundColor only, a text-* class color only.
vi.mock("@/hooks/useResolveClassNames", () => ({
	useResolveClassNames: (className: string) => (className.startsWith("bg-") ? { backgroundColor: "#e5e5ea" } : { color: "#3b82f6" })
}))
vi.mock("@/components/ui/view", () => ({
	default: ({ children, className, style }: { children?: ReactNode; className?: string; style?: Record<string, unknown> }) =>
		createElement("div", { "data-testid": "track", "data-class": className, "data-style-keys": Object.keys(style ?? {}).join(" ") }, children)
}))

import ProgressBar from "@/components/floatingBar/progressBar"

afterEach(() => {
	cleanup()
})

describe("ProgressBar", () => {
	it("draws the unfilled track", () => {
		const { getByTestId } = render(<ProgressBar progress={{ value: 0 } as SharedValue<number>} />)
		const track = getByTestId("track")

		expect(track.getAttribute("data-class")).toContain("bg-background-tertiary")
		// An inline backgroundColor wins over the class, and an undefined one clears it.
		expect(track.getAttribute("data-style-keys")).not.toContain("backgroundColor")
	})
})
