// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { cleanup, render } from "@testing-library/react"
import type { ComponentProps, ReactNode } from "react"
import type { PreviewType } from "@/lib/previewType"

const h = vi.hoisted(() => ({
	platform: { OS: "ios" as "ios" | "android" },
	previewType: "image" as PreviewType,
	needsSniff: false,
	menuProps: vi.fn(),
	store: {
		currentItem: null as unknown,
		drivePath: null,
		contentScrolled: false,
		setHeaderHeight: () => {}
	}
}))

type A11yProps = {
	children?: ReactNode
	className?: string
	accessible?: boolean
	accessibilityRole?: string
	accessibilityLabel?: string
}

// Host stand-in exposing what the screen readers get.
const Host = vi.hoisted(() => ({
	create: (testId?: string) =>
		function HostStub({ children, className, accessible, accessibilityRole, accessibilityLabel }: A11yProps) {
			return (
				<div
					data-testid={testId}
					className={className}
					role={accessibilityRole}
					aria-label={accessibilityLabel}
					data-accessible={accessible}
				>
					{children}
				</div>
			)
		}
}))

vi.mock("react-native", () => ({ Platform: h.platform, StyleSheet: { absoluteFill: {} } }))
vi.mock("react-native-svg", () => ({
	default: () => null,
	Defs: () => null,
	LinearGradient: () => null,
	Rect: () => null,
	Stop: () => null
}))
vi.mock("react-native-reanimated", () => ({ useAnimatedStyle: () => ({}), withTiming: (v: unknown) => v }))
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0 }) }))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("zustand/shallow", async () => await import("@/tests/mocks/zustandShallow"))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@expo/vector-icons/Ionicons", () => ({
	default: ({ name, color }: { name: string; color: string }) => (
		<i
			data-testid={`icon-${name}`}
			data-color={color}
		/>
	)
}))
vi.mock("@/components/ui/view", () => ({ default: Host.create(), CrossGlassContainerView: Host.create() }))
vi.mock("@/components/ui/animated", () => ({ AnimatedView: Host.create() }))
vi.mock("@/components/ui/safeAreaView", () => ({ default: Host.create() }))
vi.mock("@/components/ui/text", () => ({ default: Host.create("title") }))
vi.mock("@/components/ui/pressables", () => ({ PressableScale: Host.create("close") }))
vi.mock("@/components/ui/menu", () => ({ default: Host.create("menu") }))
vi.mock("@/features/drive/components/item/menu", () => {
	const Menu = Host.create("menu")

	return {
		default: (props: { children?: ReactNode }) => {
			h.menuProps(props)

			return <Menu>{props.children}</Menu>
		}
	}
})
vi.mock("@/features/offline/hooks/useIsItemStoredOffline", () => ({ default: () => false }))
vi.mock("@/hooks/useResolveClassNames", () => ({
	useResolveClassNames: (className: string) => ({ color: className, backgroundColor: className })
}))
vi.mock("@/hooks/useOpenExternalLink", () => ({ default: () => async () => {} }))
vi.mock("@/hooks/useViewLayout", () => ({ default: () => ({ onLayout: () => {}, layout: { height: 44 } }) }))
vi.mock("@/lib/decryption", () => ({ driveItemDisplayName: () => "notes.txt" }))
vi.mock("@/components/drivePreview/galleryRenderName", () => ({
	galleryItemPreviewType: () => h.previewType,
	galleryItemNeedsSniff: () => h.needsSniff
}))
vi.mock("@/stores/useDrivePreview.store", () => ({
	default: Object.assign((selector: (state: typeof h.store) => unknown) => selector(h.store), { getState: () => h.store })
}))

import GalleryHeader from "@/components/drivePreview/header"

function renderHeader() {
	return render(
		<GalleryHeader
			animatedStyle={{} as ComponentProps<typeof GalleryHeader>["animatedStyle"]}
			goBack={() => {}}
		/>
	)
}

beforeEach(() => {
	h.platform.OS = "ios"
	h.previewType = "image"
	h.needsSniff = false
	h.store.currentItem = { type: "drive", data: { data: { uuid: "a" } } }
})

afterEach(() => {
	cleanup()
})

describe("the preview header's screen reader names", () => {
	it.each([
		["drive item", { type: "drive", data: { data: { uuid: "a" } } }],
		["external link", { type: "external", data: { name: "a.jpg", url: "https://example.com/a.jpg" } }]
	])("names the close button and the menu trigger of a %s", (_name, item) => {
		h.store.currentItem = item

		const { getByTestId } = renderHeader()
		const close = getByTestId("close")
		// Android's menu view makes only its direct child activatable.
		const trigger = getByTestId("menu").firstElementChild

		expect(close.getAttribute("role")).toBe("button")
		expect(close.getAttribute("aria-label")).toBe("close")
		expect(close.querySelector("[data-accessible]")).toBeNull()
		expect(trigger?.getAttribute("role")).toBe("button")
		expect(trigger?.getAttribute("aria-label")).toBe("more_actions")
		expect(trigger?.getAttribute("data-accessible")).toBe("true")
	})
})

describe("the preview header's colors", () => {
	it("uses the foreground color over an iOS text page", () => {
		h.previewType = "text"

		const { getByTestId } = renderHeader()

		expect(getByTestId("title").className).toContain("text-foreground")
		expect(getByTestId("icon-close-outline").getAttribute("data-color")).toBe("text-foreground")
		expect(getByTestId("icon-ellipsis-horizontal").getAttribute("data-color")).toBe("text-foreground")
	})

	it("uses white over the black backdrop", () => {
		const { getByTestId } = renderHeader()

		expect(getByTestId("title").className).toContain("text-white")
		expect(getByTestId("icon-close-outline").getAttribute("data-color")).toBe("white")
	})

	it("uses white while a code page waits for its content read", () => {
		h.previewType = "code"
		h.needsSniff = true

		expect(renderHeader().getByTestId("title").className).toContain("text-white")
	})
})

describe("the preview header's item menu", () => {
	const drivePage = { type: "drive", data: { data: { uuid: "a" } } }

	it.each<[string, PreviewType, object, boolean]>([
		["a file no viewer takes", "unknown", drivePage, true],
		["the same file shown as text", "text", { ...drivePage, asText: true }, false],
		["an image", "image", drivePage, false],
		["a stream the platform does not play", "unknown", { ...drivePage, unplayable: true }, false]
	])("tells the menu whether %s is on the no-preview page", (_name, previewType, item, expected) => {
		h.previewType = previewType
		h.store.currentItem = item

		renderHeader()

		expect(h.menuProps).toHaveBeenLastCalledWith(expect.objectContaining({ isPreview: true, isNoPreviewPage: expected }))
	})
})
