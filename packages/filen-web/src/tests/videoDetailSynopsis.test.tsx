// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import "@/lib/i18n"
import { DetailSynopsis } from "@/features/videos/components/detail/detailText"

// "More" shows when the clamp really cuts the plot, whatever its length, and stays as "Less" once it is open.

const layout = { scrollHeight: 0, clientHeight: 96 }
const originals = (["scrollHeight", "clientHeight"] as const).map(
	name => [name, Object.getOwnPropertyDescriptor(Element.prototype, name)] as const
)
const observers = new Set<() => void>()

// Reports once on observing, as the browser does, then whenever `resize` runs.
class FakeResizeObserver {
	private readonly callback: () => void

	public constructor(callback: () => void) {
		this.callback = callback
	}

	public observe(): void {
		observers.add(this.callback)
		this.callback()
	}

	public disconnect(): void {
		observers.delete(this.callback)
	}
}

function resize(): void {
	act(() => {
		for (const callback of [...observers]) {
			callback()
		}
	})
}

function more(): HTMLElement | null {
	return screen.queryByRole("button", { name: "More" })
}

beforeEach(() => {
	vi.stubGlobal("ResizeObserver", FakeResizeObserver)

	for (const [name] of originals) {
		Object.defineProperty(Element.prototype, name, { configurable: true, get: () => layout[name] })
	}
})

afterEach(() => {
	cleanup()
	observers.clear()

	for (const [name, descriptor] of originals) {
		if (descriptor !== undefined) {
			Object.defineProperty(Element.prototype, name, descriptor)
		}
	}
})

function synopsis(plot: string | null, pending = false) {
	return (
		<DetailSynopsis
			plot={plot}
			cast={[]}
			pending={pending}
		/>
	)
}

describe("DetailSynopsis", () => {
	it("offers More for a short plot that is cut, once the NFO is read", () => {
		layout.scrollHeight = 120

		const view = render(synopsis(null, true))

		view.rerender(synopsis("a".repeat(200)))
		expect(more()).not.toBeNull()
	})

	it("offers none for a long plot that fits", () => {
		layout.scrollHeight = 96
		render(synopsis("a".repeat(350)))
		expect(more()).toBeNull()
	})

	it("measures again when the plot or the width changes", () => {
		layout.scrollHeight = 96

		const view = render(synopsis("short"))

		layout.scrollHeight = 120
		view.rerender(synopsis("longer"))
		expect(more()).not.toBeNull()

		layout.scrollHeight = 96
		resize()
		expect(more()).toBeNull()
	})

	it("keeps Less while open, where nothing is cut", () => {
		layout.scrollHeight = 120
		render(synopsis("a".repeat(200)))
		fireEvent.click(screen.getByRole("button", { name: "More" }))

		layout.scrollHeight = 96
		resize()

		layout.scrollHeight = 120
		fireEvent.click(screen.getByRole("button", { name: "Less" }))
		expect(more()).not.toBeNull()
	})

	it("renders where there is no ResizeObserver", () => {
		vi.stubGlobal("ResizeObserver", undefined)
		render(synopsis("a".repeat(200)))
		expect(screen.getByText("a".repeat(200))).toBeTruthy()
	})
})
