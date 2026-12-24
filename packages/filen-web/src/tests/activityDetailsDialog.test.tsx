// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import "@/lib/i18n"
import { ActivityDetailsDialog } from "@/lib/activity/activityDetailsDialog"
import { useActivityStore } from "@/lib/activity/activityStore"

// The list of a run's failures, opened from its result toast.

function open(title: string, ...names: string[]): void {
	act(() => {
		useActivityStore.setState({ details: { title, failures: names.map(name => ({ name, error: new Error("nope") })) } })
	})
}

beforeEach(() => {
	useActivityStore.setState({ details: null })
})

afterEach(() => {
	cleanup()
	Reflect.deleteProperty(Element.prototype, "getAnimations")
})

describe("ActivityDetailsDialog", () => {
	it("keeps its title and failures through the exit animation, and shows a later run's at once", async () => {
		// An exit animation that never ends holds the closing dialog on screen.
		const never = new Promise<never>(() => undefined)

		Object.defineProperty(Element.prototype, "getAnimations", {
			configurable: true,
			value: () => [{ finished: never, pending: false, playState: "running" }]
		})
		render(<ActivityDetailsDialog />)
		open("2 of 5 failed", "a.txt", "b.txt")
		fireEvent.click(await screen.findByRole("button", { name: "Close" }))

		expect(useActivityStore.getState().details).toBeNull()
		expect(screen.getByText("2 of 5 failed")).toBeTruthy()
		expect(screen.getByText("a.txt")).toBeTruthy()
		expect(screen.getByText("b.txt")).toBeTruthy()

		open("3 of 3 failed", "c.txt")

		expect(screen.getByText("3 of 3 failed")).toBeTruthy()
		expect(screen.queryByText("a.txt")).toBeNull()
	})

	it("is gone once closed", async () => {
		render(<ActivityDetailsDialog />)
		open("2 of 5 failed", "a.txt", "b.txt")
		fireEvent.click(await screen.findByRole("button", { name: "Close" }))

		await waitFor(() => {
			expect(screen.queryByRole("dialog")).toBeNull()
		})
	})
})
