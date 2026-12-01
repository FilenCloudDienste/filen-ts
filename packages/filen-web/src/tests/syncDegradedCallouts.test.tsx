// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
import "@/lib/i18n"
import { DegradedCallouts } from "@/features/sync/components/degradedCallouts"

afterEach(() => {
	cleanup()
})

describe("DegradedCallouts", () => {
	it("shows each watcher's reason under its notice", () => {
		render(<DegradedCallouts degraded={{ local: "C:\\Work\\deep: watch limit reached", remote: "socket not connected" }} />)

		expect(screen.getByText("Filen missed a change in this directory once, so it also checks it every few minutes.")).toBeTruthy()
		expect(screen.getByText("C:\\Work\\deep: watch limit reached").className).toContain("select-text")
		expect(screen.getByText(/^Filen can't follow changes in the cloud directory live/)).toBeTruthy()
		expect(screen.getByText("socket not connected")).toBeTruthy()
	})

	it("shows nothing while both watchers hear every change", () => {
		const { container } = render(<DegradedCallouts degraded={{ local: null, remote: null }} />)

		expect(container.childElementCount).toBe(0)
	})
})
