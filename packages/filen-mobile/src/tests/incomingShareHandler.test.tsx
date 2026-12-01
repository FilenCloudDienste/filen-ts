// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach } from "vitest"
import { render, act, cleanup } from "@testing-library/react"

const { push } = vi.hoisted(() => ({
	push: vi.fn()
}))

vi.mock("@/lib/router", () => ({
	router: {
		push
	}
}))

vi.mock("expo-router", () => ({
	useNavigation: () => ({
		getId: () => undefined
	}),
	usePathname: () => "/tabs/drive"
}))

import IncomingShareHandler from "@/features/incomingShare/incomingShareHandler"
import useIncomingShareStore from "@/features/incomingShare/store/useIncomingShare.store"
import { useSystemPresentationStore, systemPresentation } from "@/lib/systemPresentation"

beforeEach(() => {
	cleanup()
	push.mockClear()
	useIncomingShareStore.setState({ process: false })
	useSystemPresentationStore.setState({ activeCount: 0, lastEndedAt: 0 })
})

describe("IncomingShareHandler", () => {
	it("pushes the incoming share screen when a share arrives", () => {
		render(<IncomingShareHandler />)

		act(() => {
			useIncomingShareStore.getState().setProcess(true)
		})

		expect(push).toHaveBeenCalledTimes(1)
		expect(push).toHaveBeenCalledWith("/incomingShare")
	})

	it("waits for an active native presentation to end before pushing", () => {
		// Sharing to Filen from Filen's own share sheet re-opens the app while that sheet is still up;
		// iOS refuses a modal presented over it, leaving an invisible screen that swallows navigation.
		systemPresentation.begin()

		render(<IncomingShareHandler />)

		act(() => {
			useIncomingShareStore.getState().setProcess(true)
		})

		expect(push).not.toHaveBeenCalled()

		act(() => {
			systemPresentation.end()
		})

		expect(push).toHaveBeenCalledTimes(1)
		expect(push).toHaveBeenCalledWith("/incomingShare")
	})
})
