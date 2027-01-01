// @vitest-environment happy-dom

import { act, cleanup, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { type ReactNode } from "react"

vi.mock("@/components/ui/view", () => ({
	default: ({ children, importantForAccessibility }: { children: ReactNode; importantForAccessibility: string }) => (
		<div data-accessibility={importantForAccessibility}>{children}</div>
	)
}))

import UnlockedContent from "@/components/unlockedContent"
import useAppStore from "@/stores/useApp.store"

afterEach(() => {
	cleanup()
	useAppStore.getState().setBiometricUnlocked(null)
})

describe("UnlockedContent", () => {
	it("hides the content from screen readers exactly while the app is locked, without rendering it again", () => {
		const rendered = vi.fn()
		const Content = () => {
			rendered()

			return <p>files</p>
		}
		const accessibility = () => screen.getByText("files").parentElement?.dataset["accessibility"]

		render(
			<UnlockedContent>
				<Content />
			</UnlockedContent>
		)
		expect(accessibility()).toBe("auto")

		act(() => useAppStore.getState().setBiometricUnlocked(false))
		expect(accessibility()).toBe("no-hide-descendants")

		act(() => useAppStore.getState().setBiometricUnlocked(true))
		expect(accessibility()).toBe("auto")
		expect(rendered).toHaveBeenCalledTimes(1)
	})
})
