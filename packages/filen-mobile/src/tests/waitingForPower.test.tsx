// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { cleanup, render } from "@testing-library/react"
import { createElement, type ReactNode } from "react"

const mocks = vi.hoisted(() => ({
	platform: {
		OS: "ios" as "ios" | "android",
		select<T>(specifics: { ios?: T; android?: T; default?: T }): T | undefined {
			return specifics[mocks.platform.OS] ?? specifics.default
		}
	},
	announce: vi.fn()
}))

vi.mock("react-native", () => ({
	Platform: mocks.platform,
	AccessibilityInfo: { announceForAccessibility: mocks.announce }
}))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("expo-crypto", async () => await import("@/tests/mocks/expoCrypto"))
vi.mock("expo-router/react-navigation", () => ({ useHeaderHeight: () => 0 }))
// Props that matter for layout and accessibility surface as data attributes.
vi.mock("@/components/ui/view", () => {
	const View = ({ children, accessibilityLiveRegion, style }: { children?: ReactNode; accessibilityLiveRegion?: string; style?: { maxWidth?: string } }) =>
		createElement("div", { "data-live-region": accessibilityLiveRegion, "data-max-width": style?.maxWidth }, children)
	const Box = ({ children }: { children?: ReactNode }) => createElement("div", null, children)

	return { default: View, CrossGlassContainerView: Box }
})
vi.mock("@/components/ui/text", () => ({
	default: ({ children, numberOfLines }: { children?: ReactNode; numberOfLines?: number }) =>
		createElement("span", { "data-lines": numberOfLines }, children)
}))

import useCameraUploadStore from "@/features/cameraUpload/store/useCameraUpload.store"
import WaitingForPower from "@/features/photos/components/waitingForPower"

const TEXT = "camera_upload_waiting_for_power"

beforeEach(() => {
	mocks.announce.mockClear()
	mocks.platform.OS = "ios"
	useCameraUploadStore.setState({ waitingForPower: false })
})

afterEach(() => {
	cleanup()
})

describe("waitingForPower store flag", () => {
	it("sets and clears, and notifies only on a change", () => {
		const changes: boolean[] = []
		const unsubscribe = useCameraUploadStore.subscribe(state => {
			changes.push(state.waitingForPower)
		})

		useCameraUploadStore.getState().setWaitingForPower(true)
		useCameraUploadStore.getState().setWaitingForPower(true)
		useCameraUploadStore.getState().setWaitingForPower(false)
		useCameraUploadStore.getState().setWaitingForPower(false)

		unsubscribe()

		expect(changes).toEqual([true, false])
	})
})

describe("Photos waiting-for-power line", () => {
	it("shows only while waiting for power with the setting active", () => {
		const { container, rerender } = render(createElement(WaitingForPower, { active: true }))

		expect(container.textContent).not.toContain(TEXT)

		useCameraUploadStore.getState().setWaitingForPower(true)
		rerender(createElement(WaitingForPower, { active: true }))

		expect(container.textContent).toContain(TEXT)

		rerender(createElement(WaitingForPower, { active: false }))

		expect(container.textContent).not.toContain(TEXT)
	})

	it("hides once the flag clears", async () => {
		useCameraUploadStore.getState().setWaitingForPower(true)

		const { container, findByText } = render(createElement(WaitingForPower, { active: true }))

		await findByText(TEXT)

		useCameraUploadStore.getState().setWaitingForPower(false)

		await vi.waitFor(() => expect(container.textContent).not.toContain(TEXT))
	})

	it("stays one bounded line in a polite live region", () => {
		useCameraUploadStore.getState().setWaitingForPower(true)

		const { container } = render(createElement(WaitingForPower, { active: true }))

		expect(container.querySelector("[data-lines]")?.getAttribute("data-lines")).toBe("1")
		expect(container.querySelector("[data-live-region]")?.getAttribute("data-live-region")).toBe("polite")
		expect(container.querySelector("[data-max-width]")?.getAttribute("data-max-width")).toBeTruthy()
	})

	it("announces once per appearance on iOS, and not on Android", () => {
		useCameraUploadStore.getState().setWaitingForPower(true)

		const { rerender } = render(createElement(WaitingForPower, { active: true }))

		rerender(createElement(WaitingForPower, { active: true }))

		expect(mocks.announce).toHaveBeenCalledTimes(1)
		expect(mocks.announce).toHaveBeenCalledWith(TEXT)

		rerender(createElement(WaitingForPower, { active: false }))
		rerender(createElement(WaitingForPower, { active: true }))

		expect(mocks.announce).toHaveBeenCalledTimes(2)

		cleanup()
		mocks.announce.mockClear()
		mocks.platform.OS = "android"

		render(createElement(WaitingForPower, { active: true }))

		expect(mocks.announce).not.toHaveBeenCalled()
	})
})
