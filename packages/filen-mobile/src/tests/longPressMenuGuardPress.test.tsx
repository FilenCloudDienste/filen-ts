import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { type ReactNode } from "react"

type Handler = (options: unknown) => void

type PressableHandlers = {
	onPress?: Handler
	onPressIn?: Handler
	onPressOut?: Handler
}

type MenuHandlers = {
	onOpenMenu?: () => void
	onMenuWillShow?: () => void
	children: ReactNode
}

const native = vi.hoisted(() => ({
	os: "android",
	pressable: {} as PressableHandlers,
	menu: {} as Partial<MenuHandlers>
}))

vi.mock("react-native", () => ({
	Platform: {
		get OS() {
			return native.os
		}
	}
}))

vi.mock("uniwind", () => ({ withUniwind: (component: unknown) => component }))

vi.mock("pressto", () => {
	const Pressable = (props: PressableHandlers) => {
		native.pressable = props

		return null
	}

	return { PressableOpacity: Pressable, PressableScale: Pressable }
})

vi.mock("@react-native-menu/menu", () => ({
	MenuView: (props: MenuHandlers) => {
		native.menu = props

		return props.children
	}
}))

vi.mock("react-native-ios-context-menu", () => {
	const NativeMenu = (props: MenuHandlers) => {
		native.menu = props

		return props.children
	}

	return { ContextMenuView: NativeMenu, ContextMenuButton: NativeMenu }
})

vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: () => ({}) }))
vi.mock("@/hooks/useIsOnline", () => ({ default: () => true }))
vi.mock("@/components/ui/menuIcons", () => ({ iconToSwiftUiIcon: (icon: string) => icon }))

import Menu from "@/components/ui/menu"
import { PressableOpacity, PressableScale } from "@/components/ui/pressables"

// The package has no type declarations for react-dom.
const { renderToString } = await vi.importActual<{ renderToString: (element: ReactNode) => string }>("react-dom/server")

const options = { isPressed: true, isToggled: false, isSelected: false }

const pressIn = () => native.pressable.onPressIn?.(options)
const pressOut = () => native.pressable.onPressOut?.(options)

// react-native-gesture-handler delivers the press before the press-out of the same release.
const release = () => {
	native.pressable.onPress?.(options)
	pressOut()
}

const openMenu = () => (native.os === "ios" ? native.menu.onMenuWillShow : native.menu.onOpenMenu)?.()

const at = (ms: number) => vi.setSystemTime(ms)

beforeEach(() => {
	vi.useFakeTimers({ now: 0 })
	vi.spyOn(performance, "now").mockImplementation(() => Date.now())

	native.os = "android"
	native.pressable = {}
	native.menu = {}
})

afterEach(() => {
	vi.restoreAllMocks()
	vi.useRealTimers()
})

describe.each([
	["PressableScale", PressableScale],
	["PressableOpacity", PressableOpacity]
])("%s inside a context menu", (_, Pressable) => {
	function mountRow(type: "context" | "dropdown" = "context") {
		const handlers = { onPress: vi.fn(), onPressIn: vi.fn(), onPressOut: vi.fn(), onOpenMenu: vi.fn() }

		// One render is enough: the handlers it hands to the native components are the ones driven here.
		renderToString(
			<Menu
				type={type}
				buttons={[{ id: "open", title: "Open" }]}
				onOpenMenu={handlers.onOpenMenu}
			>
				<Pressable
					onPress={handlers.onPress}
					onPressIn={handlers.onPressIn}
					onPressOut={handlers.onPressOut}
				/>
			</Menu>
		)

		return handlers
	}

	it("measures the hold from the first press-in when the activation reports a second one", () => {
		const { onPress, onPressIn, onPressOut } = mountRow()

		pressIn()
		at(120)
		pressIn()
		at(550)
		release()

		expect(onPress).not.toHaveBeenCalled()
		expect(onPressIn).toHaveBeenCalledTimes(2)
		expect(onPressOut).toHaveBeenCalledTimes(1)
	})

	it.each(["android", "ios"])("drops a press released right after the menu opened (%s)", os => {
		native.os = os

		const { onPress, onOpenMenu } = mountRow()

		pressIn()
		at(400)
		openMenu()
		at(450)
		release()

		expect(onPress).not.toHaveBeenCalled()
		expect(onOpenMenu).toHaveBeenCalledTimes(1)
	})

	it("drops it when the activation arrives after the menu opened", () => {
		const { onPress } = mountRow()

		pressIn()
		at(400)
		openMenu()
		pressIn()
		at(410)
		release()

		expect(onPress).not.toHaveBeenCalled()
	})

	it("fires a tap", () => {
		const { onPress } = mountRow()

		pressIn()
		at(120)
		pressIn()
		at(200)
		release()

		expect(onPress).toHaveBeenCalledTimes(1)
	})

	it("fires the tap after a cancelled press", () => {
		const { onPress } = mountRow()

		pressIn()
		at(100)
		pressOut()
		at(2000)
		pressIn()
		at(2100)
		release()

		expect(onPress).toHaveBeenCalledTimes(1)
	})

	it("fires the tap after a press that opened the menu", () => {
		const { onPress } = mountRow()

		pressIn()
		at(400)
		openMenu()
		at(450)
		release()
		at(2000)
		pressIn()
		at(2100)
		release()

		expect(onPress).toHaveBeenCalledTimes(1)
	})

	it("fires an activation that reports no press-in", () => {
		const { onPress } = mountRow()

		openMenu()
		at(5000)
		release()

		expect(onPress).toHaveBeenCalledTimes(1)
	})

	it("leaves a held press alone inside a dropdown menu", () => {
		const { onPress } = mountRow("dropdown")

		pressIn()
		at(5000)
		openMenu()
		release()

		expect(onPress).toHaveBeenCalledTimes(1)
	})
})
