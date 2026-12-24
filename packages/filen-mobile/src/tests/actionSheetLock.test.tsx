// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { cleanup, render } from "@testing-library/react"

const { mockShowActionSheetWithOptions } = vi.hoisted(() => ({
	mockShowActionSheetWithOptions: vi.fn<(options: { options: string[] }, callback: (selectedIndex?: number) => void) => void>()
}))

vi.mock("@expo/react-native-action-sheet", () => ({
	ActionSheetProvider: ({ children }: { children: React.ReactNode }) => children,
	useActionSheet: () => ({ showActionSheetWithOptions: mockShowActionSheetWithOptions })
}))
vi.mock("react-native", () => ({
	BackHandler: { addEventListener: () => ({ remove: () => {} }) },
	Platform: { OS: "android" },
	useWindowDimensions: () => ({ width: 400, height: 800 })
}))
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }))
vi.mock("uniwind", () => ({ useUniwind: () => ({ theme: "light" }) }))
vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: () => ({}) }))
vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))
vi.mock("@filen/shared", async () => await import("@/tests/mocks/filenShared"))

import ActionSheetProvider, { actionSheet } from "@/providers/actionSheet.provider"
import useAppStore from "@/stores/useApp.store"

// Shows a one-option sheet and returns its onPress together with the library's selection callback.
function showSheet(): { onPress: () => void; select: (selectedIndex?: number) => void } {
	const onPress = vi.fn<() => void>()

	actionSheet.show({ buttons: [{ title: "Option", onPress }] })

	const select = mockShowActionSheetWithOptions.mock.lastCall?.[1]

	if (!select) {
		throw new Error("The sheet was not shown")
	}

	return { onPress, select }
}

describe("action sheet selection under the app lock", () => {
	beforeEach(() => {
		mockShowActionSheetWithOptions.mockReset()
		useAppStore.setState({ biometricUnlocked: true })
		render(<ActionSheetProvider>{null}</ActionSheetProvider>)
	})

	afterEach(() => {
		cleanup()
	})

	it("ignores a selection made after the app locked over an open sheet", () => {
		const { onPress, select } = showSheet()

		useAppStore.setState({ biometricUnlocked: false })
		select(0)

		expect(onPress).not.toHaveBeenCalled()
	})

	it("runs the selection when the app is unlocked again before it is made", () => {
		const { onPress, select } = showSheet()

		useAppStore.setState({ biometricUnlocked: false })
		useAppStore.setState({ biometricUnlocked: true })
		select(0)

		expect(onPress).toHaveBeenCalledOnce()
	})

	it("runs the selection while the lock state is unknown (signed out)", () => {
		useAppStore.setState({ biometricUnlocked: null })

		const { onPress, select } = showSheet()

		select(0)

		expect(onPress).toHaveBeenCalledOnce()
	})
})
