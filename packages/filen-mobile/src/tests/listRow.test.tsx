// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { cleanup, fireEvent, render } from "@testing-library/react"
import { type ReactNode } from "react"

vi.mock("@filen/shared", () => ({ cn: (...classes: unknown[]) => classes.filter(Boolean).join(" ") }))
vi.mock("@/components/ui/view", () => ({ default: ({ children }: { children?: ReactNode }) => <div>{children}</div> }))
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
	PressableScale: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) => (
		<button
			data-testid="row"
			onClick={onPress}
		>
			{children}
		</button>
	)
}))

import ListRow from "@/components/ui/listRow"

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
