// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { cleanup, render } from "@testing-library/react"
import { type ReactNode } from "react"

type BoxProps = { children?: ReactNode; className?: string }

const m = vi.hoisted(() => ({
	platform: { OS: "ios" },
	interaction: { hasCheckbox: false }
}))

vi.mock("@filen/shared", () => ({ cn: (...classes: unknown[]) => classes.filter(c => typeof c === "string").join(" ") }))
vi.mock("react-native", () => ({ Platform: m.platform }))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@shopify/flash-list", () => ({ useRecyclingState: (initial: unknown) => [initial, () => {}] }))
vi.mock("@expo/vector-icons/Ionicons", () => ({ default: () => null }))
vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: () => ({ color: "#000" }) }))
vi.mock("@/lib/decryption", () => ({ driveItemDisplayName: () => "report.pdf" }))
vi.mock("@/components/ui/view", () => ({
	default: ({ children, className }: BoxProps) => <div className={className}>{children}</div>
}))
vi.mock("@/components/ui/text", () => ({ default: ({ children }: BoxProps) => <span>{children}</span> }))
vi.mock("@/components/ui/checkbox", () => ({ Checkbox: () => <input type="checkbox" /> }))
vi.mock("@/components/ui/pressables", () => ({
	PressableScale: ({ children, className }: BoxProps) => (
		<div
			data-testid="pressable"
			className={className}
		>
			{children}
		</div>
	)
}))
vi.mock("@/features/drive/components/item/menu", () => ({
	default: ({ children, className }: BoxProps) => (
		<div
			data-testid="menu"
			className={className}
		>
			{children}
		</div>
	)
}))
vi.mock("@/features/drive/components/item/highlightOverlay", () => ({ default: () => null }))
vi.mock("@/features/drive/components/item/size", () => ({ default: () => null }))
vi.mock("@/features/drive/components/item/date", () => ({ default: () => null }))
vi.mock("@/features/drive/components/item/shareEmail", () => ({ default: () => null }))
vi.mock("@/features/drive/components/item/thumbnail", () => ({ default: () => null }))
vi.mock("@/features/drive/components/item/indicators", () => ({ IndicatorBadge: () => null }))
vi.mock("@/features/drive/hooks/useDriveItemInteraction", () => ({
	default: () => ({
		onPress: () => {},
		isSelected: false,
		disabled: false,
		navigateOnly: false,
		checkbox: { value: false, onValueChange: undefined, color: undefined },
		verdict: null,
		...m.interaction
	})
}))
vi.mock("@/features/drive/hooks/useDriveItemIndicators", () => ({
	default: () => ({ showFavorited: false, showOffline: false, isStoredOffline: false, hasSyncError: false })
}))
vi.mock("@/features/drive/store/useDriveClipboard.store", () => ({ useIsDriveItemCut: () => false }))

import Item from "@/features/drive/components/item"
import type { ListRenderItemInfo } from "@/components/ui/virtualList"
import type { DrivePath } from "@/hooks/useDrivePath"
import type { DriveItem } from "@/types"

const PICKER = {
	type: "drive",
	uuid: null,
	selectOptions: { type: "single", files: true, directories: true, intention: "select", items: [], itemUuids: new Set(), id: "picker" }
} as DrivePath

function renderRow(drivePath: DrivePath = { type: "drive", uuid: null }) {
	const info = { item: { type: "file", data: { uuid: "f1" } }, index: 0, target: "Cell" } as unknown as ListRenderItemInfo<DriveItem>

	return render(
		<Item
			info={info}
			drivePath={drivePath}
			getListItems={() => []}
		/>
	)
}

beforeEach(() => {
	m.platform.OS = "ios"
	m.interaction = { hasCheckbox: false }
})

afterEach(() => {
	cleanup()
})

// React Native never shrinks a `w-full` child, so beside the checkbox it runs past the screen edge.
describe("drive list row width", () => {
	it.each(["ios", "android"])("fills only the space the checkbox leaves (%s)", os => {
		m.platform.OS = os
		m.interaction = { hasCheckbox: true }

		const { getByRole, getByTestId } = renderRow()
		const pressable = getByTestId("pressable")

		expect(getByRole("checkbox")).toBeTruthy()
		expect(pressable.classList.contains("w-full")).toBe(false)
		expect(pressable.classList.contains("flex-1")).toBe(true)
		expect(pressable.classList.contains("min-w-0")).toBe(true)
	})

	// The menu of iOS puts an unstyled view around the row: as wide as its content in a row or when centered, which for a
	// flex-1 child is nothing.
	it("stretches what is in the menu to the row's width", () => {
		const { classList } = renderRow().getByTestId("menu")

		expect(classList.contains("w-full")).toBe(true)
		expect(classList.contains("flex-row")).toBe(false)
		expect(classList.contains("items-center")).toBe(false)
	})

	it("adds no padding for the checkbox of a picker, which the pressable already makes room for", () => {
		const plain = renderRow().getByTestId("pressable").parentElement?.className

		cleanup()

		m.interaction = { hasCheckbox: true }

		expect(renderRow(PICKER).getByTestId("pressable").parentElement?.className).toBe(plain)
	})
})
