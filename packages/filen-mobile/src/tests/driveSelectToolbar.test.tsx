// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach } from "vitest"
import { act, cleanup, render, screen } from "@testing-library/react"
import { createElement } from "react"

const h = vi.hoisted(() => ({
	dismiss: vi.fn(),
	planMove: vi.fn(async (_params: { items: unknown[] }): Promise<unknown[] | null> => null),
	runPlannedMove: vi.fn(async () => {}),
	drivePath: {
		type: "drive",
		uuid: null,
		selectOptions: { id: "s", intention: "move", items: [{ data: { uuid: "f1" } }, { data: { uuid: "f2" } }] }
	}
}))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))
vi.mock("@filen/sdk-rs", async () => await import("@/tests/mocks/sdkRs"))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }))
vi.mock("@expo/vector-icons/MaterialCommunityIcons", () => ({ default: () => null }))
vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: () => ({}) }))
vi.mock("@/hooks/useDrivePath", () => ({ default: () => h.drivePath }))
vi.mock("@/hooks/useDismissStack", () => ({ default: () => h.dismiss }))
vi.mock("@/hooks/useIsOnline", () => ({ default: () => true }))
vi.mock("@/components/ui/view", () => ({ CrossGlassContainerView: () => null }))
vi.mock("@/components/ui/pressables", () => ({ PressableScale: () => null }))
vi.mock("@/components/ui/floatingActionPill", () => ({
	default: ({ testID, onPress }: { testID?: string; onPress: () => void }) =>
		createElement("button", { "data-testid": testID, onClick: onPress })
}))
vi.mock("@/components/ui/fullScreenLoadingModal", async () => await import("@/tests/mocks/fullScreenLoadingModal"))
vi.mock("@/features/drive/components/driveCreateMenu", () => ({ promptAndCreateDirectory: vi.fn() }))
vi.mock("@/features/drive/driveSelectors", () => ({ everyItemAlreadyIn: () => false }))
vi.mock("@/features/drive/dotFilenGuard", () => ({ confirmDotFilenOperation: vi.fn(async () => true) }))
vi.mock("@/features/drive/nameConflicts", () => ({ planMove: h.planMove, runPlannedMove: h.runPlannedMove }))
vi.mock("@/lib/auth", () => ({ useSdkClients: () => ({ authedSdkClient: { root: () => ({ uuid: "root" }) } }) }))
vi.mock("@/lib/cache", () => ({ default: { directoryUuidToAnyNormalDir: new Map() } }))
vi.mock("@/lib/sdkUnwrap", () => ({ normalParentUuidOf: () => null }))

import DriveSelectToolbar from "@/components/driveSelectToolbar"
import alerts from "@/lib/alerts"
import { runWithLoading } from "@/components/ui/fullScreenLoadingModal"

async function moveHere(): Promise<void> {
	await act(async () => {
		screen.getByTestId("drive-select-move-here").click()
	})
}

beforeEach(() => {
	cleanup()
	vi.clearAllMocks()
	render(<DriveSelectToolbar />)
})

describe("DriveSelectToolbar move", () => {
	it("runs the planned moves and closes the picker", async () => {
		const items = h.drivePath.selectOptions.items

		h.planMove.mockResolvedValueOnce([{ item: items[0] }, { item: items[1], newName: "b (1)" }])

		await moveHere()

		expect(h.planMove).toHaveBeenCalledExactlyOnceWith({ items, newParent: expect.objectContaining({ tag: "Root" }) })
		expect(h.runPlannedMove).toHaveBeenCalledTimes(2)
		expect(h.dismiss).toHaveBeenCalledTimes(1)
	})

	it("a dismissed prompt changes nothing, keeps the picker open and lets the user try again", async () => {
		await moveHere()

		expect(runWithLoading).not.toHaveBeenCalled()
		expect(h.dismiss).not.toHaveBeenCalled()

		await moveHere()

		expect(h.planMove).toHaveBeenCalledTimes(2)
	})

	it("shows a failure only once every move has settled, and keeps the picker open", async () => {
		const items = h.drivePath.selectOptions.items
		const error = new Error("move failed")
		let settle = (): void => {}

		h.planMove.mockResolvedValueOnce(items.map(item => ({ item })))
		h.runPlannedMove.mockRejectedValueOnce(error).mockImplementationOnce(() => new Promise<void>(resolve => (settle = resolve)))

		await moveHere()

		expect(alerts.error).not.toHaveBeenCalled()

		await act(async () => {
			settle()
		})

		expect(alerts.error).toHaveBeenCalledExactlyOnceWith(error)
		expect(h.dismiss).not.toHaveBeenCalled()
	})

	it("skipping every item moves nothing and closes the picker", async () => {
		h.planMove.mockResolvedValueOnce([])

		await moveHere()

		expect(h.runPlannedMove).not.toHaveBeenCalled()
		expect(h.dismiss).toHaveBeenCalledTimes(1)
	})
})
