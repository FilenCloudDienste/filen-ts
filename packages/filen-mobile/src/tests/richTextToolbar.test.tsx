// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { createElement, type ReactNode } from "react"
import type { AccessibilityProps } from "react-native"
import type { MenuButton } from "@/components/ui/menu"
import type { QuillFormats } from "@/components/textEditor/richText/dom"

type HostProps = AccessibilityProps & { children?: ReactNode; onPress?: () => void; enabled?: boolean }

const mocks = vi.hoisted(() => ({
	host:
		(name: string) =>
		({ children, onPress, enabled, ...props }: HostProps) => (
			<div
				data-host={name}
				data-enabled={String(enabled !== false)}
				data-accessible={String(props.accessible)}
				data-important={props.importantForAccessibility}
				role={props.accessibilityRole}
				aria-label={props.accessibilityLabel}
				aria-selected={props.accessibilityState?.selected}
				onClick={onPress}
			>
				{children}
			</div>
		),
	input: vi.fn(),
	alertError: vi.fn(),
	openExternalLink: vi.fn(async () => {})
}))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/alerts", () => ({ default: { error: mocks.alertError } }))
vi.mock("@/lib/prompts", () => ({ default: { input: mocks.input } }))
vi.mock("@/hooks/useOpenExternalLink", () => ({ default: () => mocks.openExternalLink }))
vi.mock("react-i18next", () => ({
	useTranslation: () => ({ t: (key: string, options?: Record<string, unknown>) => (options ? `${key}:${JSON.stringify(options)}` : key) })
}))
vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: () => ({ color: "#000" }) }))
vi.mock("@/components/ui/view", () => {
	const Box = ({ children }: { children?: ReactNode }) => createElement("div", null, children)

	return { default: mocks.host("view"), GestureHandlerScrollView: Box, CrossGlassContainerView: Box }
})
vi.mock("@/components/ui/text", () => ({ default: ({ children }: { children?: ReactNode }) => createElement("span", null, children) }))
vi.mock("@/components/ui/menu", () => ({
	default: ({ children, buttons }: { children?: ReactNode; buttons?: MenuButton[] }) =>
		createElement(
			"div",
			{ "data-host": "menu" },
			children,
			buttons?.map(button => createElement("button", { key: button.id, "data-menu": button.id, onClick: button.onPress }))
		)
}))
vi.mock("@/components/ui/pressables", () => ({ PressableOpacity: mocks.host("pressable") }))
vi.mock("@expo/vector-icons/FontAwesome6", () => ({
	default: ({ name }: { name: string }) => createElement("i", { "data-icon": name })
}))

import RichTextHeaderToolbar from "@/components/textEditor/richText/toolbar"
import useRichtextStore from "@/stores/useRichtext.store"

function setup(formats: QuillFormats) {
	useRichtextStore.getState().setFormats(formats)

	const dispatch = vi.fn()
	const { container } = render(<RichTextHeaderToolbar dispatch={dispatch} />)
	const toolbarButton = (icon: string) => container.querySelector<HTMLElement>(`i[data-icon="${icon}"]`)?.parentElement ?? null
	const menu = (icon: string) => toolbarButton(icon)?.closest<HTMLElement>('[data-host="menu"]') ?? null
	const menuItem = (icon: string, id: string) => menu(icon)?.querySelector<HTMLElement>(`button[data-menu="${id}"]`) ?? null
	// Android's MenuView makes only its direct child open the menu for TalkBack.
	const spoken = (icon: string) => menu(icon)?.firstElementChild ?? null

	return { dispatch, toolbarButton, menuItem, spoken }
}

async function press(element: HTMLElement | null): Promise<void> {
	if (!element) {
		throw new Error("missing control")
	}

	await act(async () => {
		fireEvent.click(element)
	})
}

beforeEach(() => {
	vi.clearAllMocks()
	mocks.input.mockResolvedValue({ cancelled: true })
})

afterEach(() => {
	cleanup()
})

describe("link address", () => {
	it("completes a typed host before it is stored, for insert and edit", async () => {
		mocks.input.mockResolvedValue({ cancelled: false, value: " www.example.com " })

		const inserting = setup({})

		await press(inserting.toolbarButton("link"))

		expect(inserting.dispatch).toHaveBeenCalledWith({ type: "quillAddLink", data: "https://www.example.com" })
		cleanup()

		const editing = setup({ link: "https://a.com" })

		await press(editing.menuItem("link", "edit"))

		expect(mocks.input).toHaveBeenLastCalledWith(expect.objectContaining({ defaultValue: "https://a.com" }))
		expect(editing.dispatch).toHaveBeenCalledWith({ type: "quillAddLink", data: "https://www.example.com" })
		expect(mocks.alertError).not.toHaveBeenCalled()
	})

	it("reports an address it cannot store instead of dispatching it", async () => {
		mocks.input.mockResolvedValue({ cancelled: false, value: "javascript:alert(1)" })

		const { dispatch, toolbarButton } = setup({})

		await press(toolbarButton("link"))

		expect(dispatch).not.toHaveBeenCalled()
		expect(mocks.alertError).toHaveBeenCalledWith("cannot_open_link")
	})

	it("does nothing for a cancelled or empty prompt", async () => {
		mocks.input.mockResolvedValue({ cancelled: false, value: "  " })

		const { dispatch, toolbarButton } = setup({})

		await press(toolbarButton("link"))

		expect(dispatch).not.toHaveBeenCalled()
		expect(mocks.alertError).not.toHaveBeenCalled()
	})
})

describe("a selection with several values for one format", () => {
	it("offers Edit without a default and Remove, but not Open, for several links", async () => {
		const { dispatch, menuItem } = setup({ link: ["https://a.com", "https://b.com"] })

		expect(menuItem("link", "open")).toBeNull()

		await press(menuItem("link", "edit"))

		expect(mocks.input).toHaveBeenCalledTimes(1)
		expect(mocks.input.mock.calls[0]?.[0]?.defaultValue).toBeUndefined()

		await press(menuItem("link", "remove"))

		expect(dispatch).toHaveBeenCalledWith({ type: "quillRemoveLink" })
	})

	it("shows the level badge only for a single level", () => {
		expect(setup({ header: 2 }).toolbarButton("heading")?.textContent).toBe("2")
		cleanup()

		const mixed = setup({ header: [1, 2] })

		expect(mixed.toolbarButton("heading")?.textContent).toBe("")
		expect(mixed.spoken("heading")?.getAttribute("aria-selected")).toBe("true")
	})

	it("shows a half-checked checklist as a checklist and keeps Remove for any mix", () => {
		expect(setup({ list: ["checked", "unchecked"] }).menuItem("list-check", "remove")).not.toBeNull()
		cleanup()
		expect(setup({ list: ["ordered", "checked"] }).menuItem("list", "remove")).not.toBeNull()
	})
})

describe("accessibility", () => {
	it("names every button and marks none as disabled", () => {
		setup({ link: "https://a.com" })

		const buttons = [...document.querySelectorAll('[role="button"]')]

		expect(buttons.map(button => button.getAttribute("aria-label"))).toEqual([
			"format_heading",
			"format_bold",
			"format_italic",
			"format_underline",
			"format_code_block",
			"format_link",
			"format_quote",
			"format_list"
		])
		expect(buttons.map(button => button.getAttribute("aria-selected"))).toEqual([
			"false",
			"false",
			"false",
			"false",
			"false",
			"true",
			"false",
			"false"
		])
		expect(buttons.every(button => button.getAttribute("data-enabled") === "true")).toBe(true)
	})

	it("names the active heading level and list kind", () => {
		const { spoken } = setup({ header: 2, list: "bullet" })

		expect(spoken("heading")?.getAttribute("aria-label")).toBe('format_heading_level:{"level":2}')
		expect(spoken("list-ul")?.getAttribute("aria-label")).toBe("bullet_list")
		expect(spoken("list-ul")?.getAttribute("aria-selected")).toBe("true")
		cleanup()
		expect(
			setup({ list: ["checked", "unchecked"] })
				.spoken("list-check")
				?.getAttribute("aria-label")
		).toBe("checklist")
	})

	it("names the element the menu makes clickable and hides the pressable inside it", () => {
		const { spoken, toolbarButton } = setup({ link: "https://a.com" })

		for (const icon of ["heading", "link", "list"]) {
			expect(spoken(icon)?.getAttribute("data-host")).toBe("view")
			expect(spoken(icon)?.getAttribute("data-accessible")).toBe("true")
			expect(spoken(icon)?.getAttribute("role")).toBe("button")

			const pressable = toolbarButton(icon)

			expect(pressable?.getAttribute("data-host")).toBe("pressable")
			expect(pressable?.getAttribute("data-accessible")).toBe("false")
			expect(pressable?.getAttribute("data-important")).toBe("no-hide-descendants")
			expect(pressable?.hasAttribute("aria-label")).toBe(false)
		}
	})

	it("keeps the name on the pressable of a button without a menu", () => {
		const { spoken } = setup({})

		for (const icon of ["bold", "link"]) {
			expect(spoken(icon)?.getAttribute("data-host")).toBe("pressable")
			expect(spoken(icon)?.getAttribute("role")).toBe("button")
			expect(spoken(icon)?.getAttribute("data-accessible")).not.toBe("false")
			expect(spoken(icon)?.hasAttribute("data-important")).toBe(false)
		}
	})
})
