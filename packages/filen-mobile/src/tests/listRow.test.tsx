// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { cleanup, fireEvent, render } from "@testing-library/react"
import { type ReactNode } from "react"

vi.mock("@filen/shared", () => ({ cn: (...classes: unknown[]) => classes.filter(Boolean).join(" ") }))
vi.mock("@/components/ui/view", () => ({
	default: ({ children, accessible, collapsable }: { children?: ReactNode; accessible?: boolean; collapsable?: boolean }) => (
		<div
			data-accessible={accessible ? "true" : undefined}
			data-collapsable={collapsable === false ? "false" : undefined}
		>
			{children}
		</div>
	)
}))
vi.mock("@/components/ui/text", () => ({ default: ({ children }: { children?: ReactNode }) => <span>{children}</span> }))
vi.mock("@/components/ui/checkbox", () => ({
	Checkbox: ({ value, onValueChange }: { value: boolean; onValueChange?: (value: boolean) => void }) => (
		<button
			role="checkbox"
			aria-checked={value}
			onClick={() => onValueChange?.(!value)}
		/>
	)
}))
vi.mock("@/components/ui/pressables", () => ({
	PressableScale: ({ children, onPress, enabled, accessible, importantForAccessibility }: PressableProps) => (
		<button
			data-testid="row"
			// pressto makes its button an accessibility element unless told otherwise.
			data-accessible={(accessible ?? true) ? "true" : undefined}
			data-important={importantForAccessibility ?? "auto"}
			disabled={enabled === false}
			onClick={onPress}
		>
			{children}
		</button>
	)
}))

import ListRow from "@/components/ui/listRow"

type PressableProps = {
	children?: ReactNode
	onPress?: () => void
	enabled?: boolean
	accessible?: boolean
	importantForAccessibility?: string
}

const onPress = vi.fn()

beforeEach(() => {
	vi.clearAllMocks()
})

afterEach(() => {
	cleanup()
})

describe("ListRow selection", () => {
	it("a tap on the checkbox does what a tap on the row does, once", () => {
		const { getByRole } = render(
			<ListRow
				title="Version"
				selectable={true}
				onPress={onPress}
			/>
		)

		fireEvent.click(getByRole("checkbox"))

		expect(onPress).toHaveBeenCalledTimes(1)
	})

	it("a tap on the row itself still reaches the handler once", () => {
		const { getByTestId } = render(
			<ListRow
				title="Version"
				selectable={true}
				onPress={onPress}
			/>
		)

		fireEvent.click(getByTestId("row"))

		expect(onPress).toHaveBeenCalledTimes(1)
	})

	it("shows no checkbox outside of selection", () => {
		const { queryByRole } = render(
			<ListRow
				title="Version"
				onPress={onPress}
			/>
		)

		expect(queryByRole("checkbox")).toBeNull()
	})
})

describe("ListRow press target", () => {
	it("takes no press while pressEnabled is false", () => {
		const { getByTestId } = render(
			<ListRow
				title="Contact"
				onPress={onPress}
				pressEnabled={false}
			/>
		)

		fireEvent.click(getByTestId("row"))

		expect(onPress).not.toHaveBeenCalled()
	})

	// A remounted avatar reloads from disk and flashes.
	it("keeps the row's content mounted when selection mode starts and ends", () => {
		const row = (selecting: boolean) => (
			<ListRow
				leading={<img alt="avatar" />}
				title="Contact"
				selectable={selecting}
				onPress={onPress}
				pressEnabled={selecting}
			/>
		)
		const { getByAltText, rerender } = render(row(false))
		const avatar = getByAltText("avatar")

		rerender(row(true))

		expect(getByAltText("avatar")).toBe(avatar)

		rerender(row(false))

		expect(getByAltText("avatar")).toBe(avatar)
	})

	// Android reports a disabled button as a disabled control, whatever its `accessible` says.
	it("is read as plain content while pressEnabled is false and as the pressable otherwise", () => {
		const row = (selecting: boolean) => (
			<ListRow
				title="Contact"
				onPress={onPress}
				pressEnabled={selecting}
			/>
		)
		const { getByTestId, getByText, rerender } = render(row(false))
		const element = () => getByText("Contact").closest("[data-accessible]")
		const wrapper = getByTestId("row").parentElement

		expect(element()).toBe(wrapper)
		expect(getByTestId("row").dataset["important"]).toBe("no")
		// Flattening it away in one state would reattach the avatar's native view.
		expect(wrapper?.dataset["collapsable"]).toBe("false")

		rerender(row(true))

		expect(element()).toBe(getByTestId("row"))
		expect(getByTestId("row").dataset["important"]).toBe("auto")
		expect(getByTestId("row").parentElement).toBe(wrapper)
		expect(wrapper?.dataset["accessible"]).toBeUndefined()
		expect(wrapper?.dataset["collapsable"]).toBe("false")
	})

	it("is one accessibility element without a press handler", () => {
		const { getByText, queryByTestId } = render(
			<ListRow
				title="Contact"
				subtitle="contact@example.com"
			/>
		)

		expect(queryByTestId("row")).toBeNull()

		const element = getByText("Contact").closest("[data-accessible]")

		expect(element).not.toBeNull()
		expect(element?.contains(getByText("contact@example.com"))).toBe(true)
	})
})
