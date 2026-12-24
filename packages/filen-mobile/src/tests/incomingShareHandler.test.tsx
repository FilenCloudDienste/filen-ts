// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach } from "vitest"
import { render, act, cleanup } from "@testing-library/react"

const { push, route } = vi.hoisted(() => ({
	push: vi.fn(),
	route: { pathname: "/tabs/drive" }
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
	usePathname: () => route.pathname
}))

import { useEffect } from "react"
import IncomingShareHandler from "@/features/incomingShare/incomingShareHandler"
import useIncomingShareStore from "@/features/incomingShare/store/useIncomingShare.store"
import { useSystemPresentationStore, systemPresentation } from "@/lib/systemPresentation"

// What the real screen does to the store: mounted for its lifetime, the share taken on focus and on blur.
const ShareScreen = ({ focused }: { focused: boolean }) => {
	useEffect(() => {
		useIncomingShareStore.getState().setScreenMounted(true)

		return () => {
			useIncomingShareStore.getState().setScreenMounted(false)
		}
	}, [])

	useEffect(() => {
		if (!focused) {
			return
		}

		useIncomingShareStore.getState().setProcess(false)

		return () => {
			useIncomingShareStore.getState().setProcess(false)
		}
	}, [focused])

	return null
}

// The pathname, the screen's focus and its unmount change in one commit, as the router does it.
const App = ({ pathname, share }: { pathname: string; share: "closed" | "focused" | "covered" }) => {
	route.pathname = pathname

	return (
		<>
			{share !== "closed" && <ShareScreen focused={share === "focused"} />}
			<IncomingShareHandler key="handler" />
		</>
	)
}

const receiveShare = () =>
	act(() => {
		useIncomingShareStore.getState().setProcess(true)
	})

beforeEach(() => {
	cleanup()
	push.mockClear()
	route.pathname = "/tabs/drive"
	useIncomingShareStore.setState({ process: false, screenMounted: false })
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
	it("leaves a share that arrives on the open share screen to it, and pushes nothing when it closes", () => {
		const { rerender } = render(
			<App
				pathname="/incomingShare"
				share="focused"
			/>
		)

		receiveShare()

		expect(useIncomingShareStore.getState().process).toBe(false)

		rerender(
			<App
				pathname="/tabs/drive"
				share="closed"
			/>
		)

		expect(push).not.toHaveBeenCalled()
	})

	it("pushes nothing over the directory picker opened after a second share", () => {
		const { rerender } = render(
			<App
				pathname="/incomingShare"
				share="focused"
			/>
		)

		receiveShare()
		rerender(
			<App
				pathname="/driveSelect/root"
				share="covered"
			/>
		)

		expect(push).not.toHaveBeenCalled()
	})

	it("leaves a share that arrives while the picker covers the share screen to that screen", () => {
		const { rerender } = render(
			<App
				pathname="/driveSelect/root"
				share="covered"
			/>
		)

		receiveShare()
		rerender(
			<App
				pathname="/incomingShare"
				share="focused"
			/>
		)
		rerender(
			<App
				pathname="/tabs/drive"
				share="closed"
			/>
		)

		expect(push).not.toHaveBeenCalled()
	})

	it("pushes the screen again for a share that arrives after it closed", () => {
		const { rerender } = render(
			<App
				pathname="/incomingShare"
				share="focused"
			/>
		)

		receiveShare()
		rerender(
			<App
				pathname="/tabs/drive"
				share="closed"
			/>
		)
		receiveShare()

		expect(push).toHaveBeenCalledExactlyOnceWith("/incomingShare")
	})
})
