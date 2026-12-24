// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { ReactNode } from "react"
import "@/lib/i18n"
import { registerAllActions } from "@/lib/keymap/actions"
import { assistant } from "@/locales/en/assistant"
import { registerAssistantTransformer } from "@/features/assistant/store/assistantTransform"
import { useAssistantStore } from "@/features/assistant/store/useAssistantStore"
import type { TransformHost, TransformSelection } from "@/features/assistant/transform/host"
import { SelectionTransformRoot } from "@/features/assistant/transform/selectionTransform"
import type { TransformPick } from "@/features/assistant/transform/transformMenuParts"

// Where the selection transform shows: the ✨ button only beside a selection the editor's box still shows, the result
// where the selection was last seen, else at the editor's box. Layout boxes are stubbed (the DOM here has none).

interface Measured {
	getBoundingClientRect: () => DOMRect
}

const popover = vi.hoisted(() => ({ anchor: null as Measured | null }))
const menu = vi.hoisted(() => ({ anchor: null as Measured | null }))

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))

vi.mock("@/components/ui/popover", () => ({
	Popover: ({ children }: { children: ReactNode }) => children,
	PopoverContent: ({ anchor, children }: { anchor: Measured; children: ReactNode }) => {
		popover.anchor = anchor

		return <div>{children}</div>
	}
}))

vi.mock("@/features/assistant/transform/transformMenu", () => ({
	TransformMenu: ({ anchor, onPick }: { anchor: Measured; onPick: (pick: TransformPick) => void }) => {
		menu.anchor = anchor

		return (
			<button
				type="button"
				onClick={() => {
					onPick({ kind: "rewrite", language: "en" })
				}}
			>
				pick
			</button>
		)
	}
}))

registerAllActions()

const EDITOR = new DOMRect(200, 100, 600, 400)
const NO_BOX = new DOMRect(0, 0, 0, 0)

let unregister: () => void
let selectionRect: DOMRect | null
let resultRect: DOMRect | null

const selection: TransformSelection = {
	text: "text",
	current: () => true,
	replace: () => ({ undo: null }),
	rect: () => resultRect
}

const host: TransformHost = {
	selectedChars: () => 4,
	selectedText: () => "text",
	selection: () => selection,
	selectionRect: () => selectionRect,
	focus: () => undefined
}

beforeEach(() => {
	popover.anchor = null
	menu.anchor = null
	selectionRect = new DOMRect(300, 200, 0, 20)
	resultRect = new DOMRect(250, 200, 50, 20)
	unregister = registerAssistantTransformer({ run: () => new Promise(() => undefined), shutdown: () => undefined })
	useAssistantStore.setState({ modelState: { kind: "ready", model: { id: "m", name: "Model", sizeBytes: 1 } } })
})

afterEach(() => {
	unregister()
	cleanup()
})

// The editor focused, with the root's own box and its first child's.
function mount(boxes: { root: DOMRect; child: DOMRect }): void {
	render(
		<SelectionTransformRoot
			host={host}
			className="contents"
		>
			<div data-testid="editor">
				<input aria-label="field" />
			</div>
		</SelectionTransformRoot>
	)

	const child = screen.getByTestId("editor")
	const root = child.parentElement

	if (root === null) {
		throw new Error("no root")
	}

	child.getBoundingClientRect = () => boxes.child
	root.getBoundingClientRect = () => boxes.root
	screen.getByLabelText("field").focus()
}

async function selectionAt(rect: DOMRect | null): Promise<HTMLElement | null> {
	selectionRect = rect

	await act(async () => {
		fireEvent.scroll(window)
		await new Promise(resolve => requestAnimationFrame(resolve))
	})

	return screen.queryByRole("button", { name: assistant.assistantTransformOpen })
}

// A deck's speaker notes below its slide, focused: what takes the typing is a small clipped box elsewhere in them.
function mountPane(): void {
	mount({ root: EDITOR, child: EDITOR })

	const field = screen.getByLabelText("field")
	const pane = document.createElement("div")
	const clipped = document.createElement("div")

	pane.style.overflowY = "auto"
	pane.getBoundingClientRect = () => new DOMRect(200, 400, 600, 100)
	clipped.style.overflowY = "hidden"
	clipped.getBoundingClientRect = () => new DOMRect(200, 0, 600, 24)
	field.replaceWith(pane)
	pane.append(clipped)
	clipped.append(field)
	field.focus()
}

describe("the button beside a selection", () => {
	it.each([
		["the root's box", { root: EDITOR, child: NO_BOX }],
		["its child's box when the root has none", { root: NO_BOX, child: EDITOR }]
	])("shows only while the selection is within %s", async (_, boxes) => {
		mount(boxes)

		expect(await selectionAt(new DOMRect(300, 200, 0, 20))).not.toBeNull()
		expect(await selectionAt(new DOMRect(300, 60, 0, 20))).toBeNull()
		expect(await selectionAt(new DOMRect(300, 200, 0, 20))).not.toBeNull()
		expect(await selectionAt(new DOMRect(300, 520, 0, 20))).toBeNull()
		expect(await selectionAt(new DOMRect(200, 200, 0, 20))).not.toBeNull()
		expect(await selectionAt(new DOMRect(120, 200, 50, 20))).toBeNull()
		expect(await selectionAt(new DOMRect(800, 200, 0, 20))).not.toBeNull()
		expect(await selectionAt(new DOMRect(820, 200, 50, 20))).toBeNull()
	})

	it("hides once the selection left a pane that scrolls inside the box", async () => {
		mountPane()

		expect(await selectionAt(new DOMRect(300, 420, 0, 20))).not.toBeNull()
		expect(await selectionAt(new DOMRect(300, 390, 0, 20))).not.toBeNull()
		expect(await selectionAt(new DOMRect(300, 300, 0, 20))).toBeNull()
		expect(await selectionAt(new DOMRect(120, 420, 50, 20))).toBeNull()
		expect(await selectionAt(new DOMRect(300, 420, 0, 20))).not.toBeNull()
	})

	it("is beside what shows of a selection partly scrolled out of its pane", async () => {
		mountPane()

		const place = async (rect: DOMRect) => {
			const { left, top } = (await selectionAt(rect))?.style ?? {}

			return { left, top }
		}

		expect(await place(new DOMRect(300, 440, 100, 20))).toEqual({ left: "404px", top: "408px" })
		expect(await place(new DOMRect(300, 100, 100, 380))).toEqual({ left: "404px", top: "368px" })
		expect(await place(new DOMRect(300, 440, 580, 20))).toEqual({ left: "804px", top: "408px" })
	})

	it("stays for a line partly scrolled out and for a field larger than the box", async () => {
		mount({ root: EDITOR, child: EDITOR })

		expect(await selectionAt(new DOMRect(300, 90, 0, 20))).not.toBeNull()
		expect(await selectionAt(new DOMRect(300, 490, 0, 20))).not.toBeNull()
		expect(await selectionAt(new DOMRect(200, 50, 600, 600))).not.toBeNull()
	})
})

describe("the menu the shortcut opens", () => {
	function openedAt(rect: DOMRect): { x: number; y: number } {
		selectionRect = rect
		fireEvent.keyDown(screen.getByLabelText("field"), { key: "j", code: "KeyJ", altKey: true })

		if (menu.anchor === null) {
			throw new Error("no menu")
		}

		const { x, y } = menu.anchor.getBoundingClientRect()

		return { x, y }
	}

	it("is under what shows of a selection taller than its pane", () => {
		mountPane()

		expect(openedAt(new DOMRect(300, 410, 100, 900))).toEqual({ x: 300, y: 500 })
	})

	it.each([
		["above the window", new DOMRect(300, -900, 100, 20), { x: 300, y: 100 }],
		["below it", new DOMRect(300, 2000, 100, 20), { x: 300, y: 500 }],
		["beside it", new DOMRect(3000, 200, 100, 20), { x: 800, y: 220 }]
	])("opens at the editor's nearest edge for a selection scrolled out %s", (_, rect, point) => {
		mountPane()

		expect(openedAt(rect)).toEqual(point)
	})

	it("stays in the window for an editor reaching below it", () => {
		const tall = new DOMRect(200, 100, 600, 5000)

		mount({ root: tall, child: tall })

		expect(openedAt(new DOMRect(300, 2000, 100, 20))).toEqual({ x: 300, y: window.innerHeight })
		expect(openedAt(new DOMRect(300, 200, 100, 3000))).toEqual({ x: 300, y: window.innerHeight })
	})
})

describe("the result's place", () => {
	async function openResult(): Promise<Measured> {
		const button = await selectionAt(new DOMRect(300, 200, 0, 20))

		if (button === null) {
			throw new Error("no button")
		}

		fireEvent.click(button)
		fireEvent.click(screen.getByRole("button", { name: "pick" }))

		if (popover.anchor === null) {
			throw new Error("no popover")
		}

		return popover.anchor
	}

	it("stays where the selection was last seen once it has no rect (its text was edited)", async () => {
		mount({ root: EDITOR, child: EDITOR })

		const anchor = await openResult()
		const seen = new DOMRect(250, 180, 50, 20)

		resultRect = seen
		expect(anchor.getBoundingClientRect()).toBe(seen)
		resultRect = null
		expect(anchor.getBoundingClientRect()).toBe(seen)
	})

	it("is at the child's box when the selection never had a rect and the root has no box", async () => {
		mount({ root: NO_BOX, child: EDITOR })
		resultRect = null

		expect((await openResult()).getBoundingClientRect()).toBe(EDITOR)
	})
})
