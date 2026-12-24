// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { createElement, useImperativeHandle, useRef, type ReactNode, type Ref } from "react"
import type { AccessibilityProps, TextInputInstance } from "react-native"
import { checklistParser, type Checklist as ChecklistRows } from "@filen/shared"

type PressableProps = AccessibilityProps & { children?: ReactNode; onPress?: () => void; enabled?: boolean }

type InputProps = {
	ref?: Ref<Pick<TextInputInstance, "focus" | "setSelection">>
	value?: string
	editable?: boolean
	onChangeText?: (text: string) => void
	onKeyPress?: (e: { nativeEvent: { key: string }; preventDefault: () => void; stopPropagation: () => void }) => void
}

const mocks = vi.hoisted(() => ({
	uuid: { next: 0 },
	keyboardVisible: true
}))

vi.mock("react-native", () => ({
	Platform: { select: () => undefined },
	TextInput: ({ ref, value, editable, onChangeText, onKeyPress }: InputProps) => {
		const element = useRef<HTMLTextAreaElement>(null)

		useImperativeHandle(ref, () => ({
			focus: () => element.current?.focus(),
			setSelection: (start: number, end?: number) => element.current?.setSelectionRange(start, end ?? start)
		}))

		return (
			<textarea
				ref={element}
				value={value}
				readOnly={editable === false}
				onChange={e => onChangeText?.(e.target.value)}
				onKeyDown={e =>
					onKeyPress?.({
						nativeEvent: { key: e.key },
						preventDefault: () => e.preventDefault(),
						stopPropagation: () => e.stopPropagation()
					})
				}
			/>
		)
	}
}))
vi.mock("expo-router/react-navigation", () => ({ useHeaderHeight: () => 0 }))
vi.mock("expo-crypto", () => ({ randomUUID: () => `uuid-${mocks.uuid.next++}` }))
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ right: 0 }) }))
vi.mock("react-native-keyboard-controller", () => ({
	useKeyboardState: () => ({ isVisible: mocks.keyboardVisible }),
	KeyboardController: { dismiss: vi.fn(async () => {}) }
}))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))
vi.mock("@/lib/secureStore", () => ({ useSecureStore: vi.fn() }))
vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: () => ({ color: "#000", backgroundColor: "#fff" }) }))
vi.mock("@/components/ui/view", () => {
	const Box = ({ children }: { children?: ReactNode }) => createElement("div", null, children)

	return { default: Box, KeyboardAwareScrollView: Box, KeyboardStickyView: Box, CrossGlassContainerView: Box }
})
vi.mock("@/components/ui/pressables", () => {
	const Pressable = ({ children, onPress, enabled, ...props }: PressableProps) => (
		<div
			data-host="pressable"
			data-enabled={String(enabled !== false)}
			role={props.accessibilityRole}
			aria-label={props.accessibilityLabel}
			aria-checked={props.accessibilityState?.checked}
			aria-disabled={props.accessibilityState?.disabled}
			onClick={onPress}
		>
			{children}
		</div>
	)

	return { PressableOpacity: Pressable, PressableScale: Pressable }
})
vi.mock("@expo/vector-icons/MaterialIcons", () => ({ default: () => null }))
vi.mock("@expo/vector-icons/Ionicons", () => ({ default: () => null }))

import Checklist from "@/features/notes/components/content/checklist"

type Row = Omit<ChecklistRows[number], "id">

const BREAD: Row = { checked: false, content: "Bread" }
const MILK_DONE: Row = { checked: true, content: "Milk" }
const BLANK: Row = { checked: false, content: "" }

function renderChecklist(rows: Row[], props?: { hideCompleted?: boolean; readOnly?: boolean }) {
	const onChange = vi.fn<(value: string) => void>()
	const { container } = render(
		<Checklist
			initialValue={checklistParser.stringify(rows.map((row, index) => ({ id: String(index), ...row })))}
			onChange={onChange}
			{...props}
		/>
	)

	return {
		inputs: () => Array.from(container.querySelectorAll("textarea")),
		checkboxes: () => Array.from(container.querySelectorAll('[role="checkbox"]')),
		pressables: () => Array.from(container.querySelectorAll('[data-host="pressable"]')),
		saved: () => checklistParser.parse(onChange.mock.lastCall?.[0] ?? "").map(({ checked, content }) => ({ checked, content }))
	}
}

function at<T>(list: T[], index: number): T {
	const element = list[index]

	if (element === undefined) {
		throw new Error(`nothing rendered at ${index}`)
	}

	return element
}

async function backspace(input: HTMLTextAreaElement): Promise<void> {
	input.focus()
	fireEvent.keyDown(input, { key: "Backspace" })

	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, 0))
	})
}

beforeEach(() => {
	mocks.uuid.next = 0
	mocks.keyboardVisible = true
})

afterEach(() => {
	cleanup()
})

describe("Backspace on an empty row", () => {
	it("focuses the direct predecessor while completed rows are shown", async () => {
		const view = renderChecklist([BREAD, MILK_DONE, BLANK])

		await backspace(at(view.inputs(), 2))

		expect(view.inputs()).toHaveLength(2)
		expect(document.activeElement).toBe(at(view.inputs(), 1))
	})

	it("focuses the nearest visible row before it when the predecessor is hidden", async () => {
		const view = renderChecklist([BREAD, MILK_DONE, BLANK], { hideCompleted: true })
		const bread = at(view.inputs(), 0)

		await backspace(at(view.inputs(), 1))

		expect(view.inputs()).toEqual([bread])
		expect(document.activeElement).toBe(bread)
		expect(view.saved()).toEqual([BREAD, MILK_DONE])
	})

	it("focuses the next visible row when every row before it is hidden", async () => {
		const view = renderChecklist([MILK_DONE, BLANK, BREAD], { hideCompleted: true })

		await backspace(at(view.inputs(), 0))

		expect(view.inputs()).toHaveLength(1)
		expect(document.activeElement).toBe(at(view.inputs(), 0))
		expect(at(view.inputs(), 0).value).toBe("Bread")
	})

	it("focuses the ghost row when no visible row is left", async () => {
		const view = renderChecklist([MILK_DONE, BLANK], { hideCompleted: true })
		const removed = at(view.inputs(), 0)

		await backspace(removed)

		const ghost = at(view.inputs(), 0)

		expect(ghost).not.toBe(removed)
		expect(document.activeElement).toBe(ghost)
		expect(view.saved()).toEqual([MILK_DONE])
	})

	it("keeps the input of a materialized ghost focused, and leaves the completed row alone", async () => {
		const view = renderChecklist([MILK_DONE], { hideCompleted: true })
		const ghost = at(view.inputs(), 0)
		const onBlur = vi.fn()

		ghost.focus()
		ghost.addEventListener("blur", onBlur)
		fireEvent.change(ghost, { target: { value: "x" } })
		fireEvent.change(ghost, { target: { value: "" } })

		await backspace(ghost)
		await backspace(ghost)

		expect(view.inputs()).toEqual([ghost])
		expect(document.activeElement).toBe(ghost)
		expect(onBlur).not.toHaveBeenCalled()
		expect(view.saved()).toEqual([MILK_DONE])
	})
})

describe("accessibility", () => {
	it("exposes each toggle as a named checkbox with its state, with a generic name for a blank row", () => {
		const view = renderChecklist([BREAD, MILK_DONE, BLANK])
		const announced = view
			.checkboxes()
			.map(box => [box.getAttribute("aria-label"), box.getAttribute("aria-checked"), box.getAttribute("aria-disabled")])

		expect(announced).toEqual([
			["Bread", "false", "false"],
			["Milk", "true", "false"],
			["checklist_toggle_item", "false", "false"]
		])
	})

	it("reports the toggles as disabled in a read-only checklist", () => {
		const view = renderChecklist([BREAD, MILK_DONE], { readOnly: true })

		expect(view.checkboxes().map(box => box.getAttribute("aria-disabled"))).toEqual(["true", "true"])
	})

	it("names the button that hides the keyboard", () => {
		const view = renderChecklist([BREAD])
		const button = view.pressables().find(pressable => pressable.getAttribute("role") === "button")

		expect(button?.getAttribute("aria-label")).toBe("hide_keyboard")
	})
})
