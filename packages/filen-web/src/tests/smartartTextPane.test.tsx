// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ReactNode } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import i18n from "i18next"
import { slideRef, type DeckOp, type Xfrm } from "@filen/office/core/presentation"
import type { CommandResult, OpenInfo, PresentationSessionApi, SlideLayer, SlideRender } from "@filen/office/dom/presentation"
import { createShapeSelection } from "@filen/office/react/presentation"
import { runSmartArtOp, smartArtPane } from "@/features/presentation/components/ribbon/insertSmartArt"
import type { PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import { PresentationEditorContext, type PresentationEditorScope } from "@/features/presentation/hooks/usePresentationSession"
import { createTextDrafts, type TextDrafts } from "@/features/presentation/lib/textDrafts"
import { SmartArtPrompts, SmartArtTextPane } from "@/features/presentation/components/smartartTextPane"
import { previewPptxSmartArt } from "@/locales/en/previewPptx/smartart"
import "@/lib/i18n"

// The SmartArt text pane: the selected diagram's outline, one field per node indented by level; typed text is sent
// as one setNodeText when the field is left or typing pauses, never per key; Enter splits into a new node after,
// Tab and Shift+Tab demote and promote, Alt+Shift+arrows move, Backspace in an empty node removes it; the outline is
// read again for each new render of the slide and never otherwise.

i18n.addResourceBundle("en", "preview", previewPptxSmartArt, true, false)

const EMU = 9525
const ref = slideRef(256)
const target = { slide: ref, id: 7 }
const FRAME: Xfrm = { x: 0, y: 0, cx: 600 * EMU, cy: 400 * EMU, rot: 0, flipH: false, flipV: false }
const INFO = {
	format: "pptx",
	slides: [{ ref, hidden: false }],
	size: { cx: 960 * EMU, cy: 540 * EMU },
	editable: true
} as unknown as OpenInfo

function diagram(texts: readonly [string, number][]) {
	return {
		root: "{ROOT}",
		nodes: texts.map(([text, level], index) => ({ id: `{${String(index + 1)}}`, level, type: "node", text })),
		deckDefinitions: []
	}
}

function renderOf(revision: number): SlideRender {
	const layer = {
		shape: target,
		role: "smartart",
		drawing: {},
		matrix: [1, 0, 0, 1, 0, 0],
		box: { id: 7, xfrm: FRAME }
	} as unknown as SlideLayer

	return {
		ref,
		index: 0,
		revision,
		hidden: false,
		background: {},
		layers: [layer],
		notesText: "",
		animated: false
	} as unknown as SlideRender
}

let ops: DeckOp[]
let info: ReturnType<typeof diagram>
// Commands the worker refuses (recorded all the same), decided when it answers.
let refuse: (op: DeckOp) => boolean
// Commands left unanswered until the test answers them (`answers`, in order).
let hold: (op: DeckOp) => boolean
let answers: (() => void)[]
const smartArtInfo = vi.fn(() => Promise.resolve(info))

// The deck's editor around the pane, as far as the pane reads it.
function within(editor: { readonly editable: boolean; readonly drafts?: TextDrafts }, children: ReactNode) {
	return <PresentationEditorContext value={{ editor } as unknown as PresentationEditorScope}>{children}</PresentationEditorContext>
}

function mount(drafts?: TextDrafts) {
	const selection = createShapeSelection()

	selection.show(ref)
	selection.set([7])
	ops = []

	// One deck: one session across renders.
	const session = { smartArtInfo } as unknown as PresentationSessionApi

	const editorAt = (revision: number): PresentationRibbonEditor => ({
		info: INFO,
		render: renderOf(revision),
		selection,
		session,
		command: (op: DeckOp): Promise<CommandResult> => {
			ops.push(op)

			const answer = (): CommandResult =>
				refuse(op) ? { ok: false, refusal: "unsupported" } : { ok: true, revision: ops.length + 1, dirty: true }

			if (!hold(op)) return Promise.resolve(answer())

			return new Promise((resolve, reject) => {
				answers.push(() => {
					void Promise.resolve().then(answer).then(resolve, reject)
				})
			})
		}
	})
	const paneAt = (revision: number): ReactNode => {
		const pane = (
			<SmartArtTextPane
				editor={editorAt(revision)}
				editable
				phone={false}
			/>
		)

		return drafts === undefined ? pane : within({ editable: true, drafts }, pane)
	}
	const view = render(paneAt(1))

	return {
		selection,
		editorAt,
		unmount: view.unmount,
		// The slide renders again after a command.
		rerender: (revision: number) => {
			view.rerender(paneAt(revision))
		}
	}
}

// Letters typed one by one at the caret of whatever field has the focus.
function type(text: string): void {
	for (const letter of text) {
		const at = document.activeElement

		if (!(at instanceof HTMLTextAreaElement)) throw new Error("no field has the focus")

		const caret = at.selectionStart

		fireEvent.change(at, { target: { value: at.value.slice(0, caret) + letter + at.value.slice(at.selectionEnd) } })
		at.setSelectionRange(caret + 1, caret + 1)
	}
}

function press(key: string, init: Record<string, unknown> = {}): void {
	if (document.activeElement === null) throw new Error("no field has the focus")

	fireEvent.keyDown(document.activeElement, { key, ...init })
}

// The focus in a field with the caret at `caret`.
function focusAt(target: HTMLTextAreaElement, caret: number): void {
	act(() => {
		target.focus()
	})
	target.setSelectionRange(caret, caret)
}

// Answers every command held so far, in order.
async function answerAll(): Promise<void> {
	await act(async () => {
		for (const answer of answers.splice(0)) answer()
		await Promise.resolve()
	})
}

function setText(node: string, text: string): DeckOp {
	return { family: "smartart", kind: "setNodeText", target, node, text }
}

function field(name: string): HTMLTextAreaElement {
	return screen.getByRole<HTMLTextAreaElement>("textbox", { name })
}

beforeEach(() => {
	smartArtPane.reset()
	smartArtPane.setOpen(true)
	smartArtInfo.mockClear()
	refuse = () => false
	hold = () => false
	answers = []
	info = diagram([
		["One", 1],
		["Two", 2],
		["Three", 1]
	])
})

afterEach(() => {
	cleanup()
	vi.useRealTimers()
})

// WCAG 2 contrast of a CSS rgb()/rgba() colour (alpha over the backdrop) against an opaque backdrop.
function contrast(css: string, backdrop: readonly [number, number, number]): number {
	const [r = 0, g = 0, b = 0, a = 1] = (/rgba?\(([^)]*)\)/u.exec(css)?.[1] ?? "").split(",").map(Number)
	const channel = (value: number): number => {
		const c = value / 255

		return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
	}
	const luminance = (rgb: readonly number[]): number =>
		0.2126 * channel(rgb[0] ?? 0) + 0.7152 * channel(rgb[1] ?? 0) + 0.0722 * channel(rgb[2] ?? 0)
	const over = [r, g, b].map((value, k) => value * a + (backdrop[k] ?? 0) * (1 - a))
	const [hi, lo] = [luminance(over), luminance(backdrop)].sort((x, y) => y - x)

	return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05)
}

describe("SmartArt text prompts", () => {
	it("shows the localized prompt where the selected diagram's empty nodes go, and none once every node has text", async () => {
		const selection = createShapeSelection()

		selection.show(ref)
		selection.set([7])
		info = { ...diagram([["", 1]]), prompts: [{ x: 9525 * 10, y: 9525 * 20, w: 9525 * 100, h: 9525 * 40 }] } as never

		const editor: PresentationRibbonEditor = {
			info: INFO,
			render: renderOf(1),
			selection,
			session: { smartArtInfo } as unknown as PresentationSessionApi,
			command: () => Promise.resolve({ ok: true, revision: 2, dirty: true })
		}
		const view = render(
			<SmartArtPrompts
				editor={editor}
				scale={1}
			/>
		)
		const prompt = await screen.findByText("[Text]")

		expect(prompt.style.left).toBe("10px")
		expect(prompt.style.width).toBe("100px")
		// Legible on any node fill: light text in a dark halo, the pair at WCAG AA (4.5:1) or more.
		expect(prompt.style.textShadow).toMatch(/rgb\(0, 0, 0\)|#000/u)
		expect(contrast(prompt.style.color, [0, 0, 0])).toBeGreaterThanOrEqual(4.5)

		info = diagram([["One", 1]])
		view.rerender(
			<SmartArtPrompts
				editor={{ ...editor, render: renderOf(2) }}
				scale={1}
			/>
		)
		await waitFor(() => {
			expect(screen.queryByText("[Text]")).toBeNull()
		})
	})

	it("shows nothing in a deck that is only viewed, and does not ask the worker for the diagram", async () => {
		const selection = createShapeSelection()

		selection.show(ref)
		selection.set([7])
		info = {
			...diagram([["", 1]]),
			prompts: [{ x: 0, y: 0, w: 9525 * 100, h: 9525 * 40 }],
			pictures: [{ node: "{1}", placeholder: "photo", filled: false, x: 0, y: 0, w: 9525 * 100, h: 9525 * 40 }]
		} as never

		const prompts = (
			<SmartArtPrompts
				editor={{
					info: INFO,
					render: renderOf(1),
					selection,
					session: { smartArtInfo } as unknown as PresentationSessionApi,
					command: () => Promise.resolve({ ok: false, refusal: "viewOnly" })
				}}
				scale={1}
			/>
		)
		const view = render(within({ editable: false }, prompts))

		await act(async () => {
			await Promise.resolve()
		})
		expect(view.container.querySelector("[data-smartart-prompt], [data-smartart-picture]")).toBeNull()
		expect(smartArtInfo).not.toHaveBeenCalled()

		view.rerender(within({ editable: true }, prompts))
		await waitFor(() => {
			expect(view.container.querySelector("[data-smartart-prompt]")).not.toBeNull()
		})
		expect(view.container.querySelector("[data-smartart-picture]")).not.toBeNull()
	})
})

describe("SmartArt text pane", () => {
	it("lists the outline, one field per node indented by its level", async () => {
		mount()

		await screen.findByRole("textbox", { name: "Shape 1, level 1" })
		expect(screen.getAllByRole("textbox").map(each => (each as HTMLTextAreaElement).value)).toEqual(["One", "Two", "Three"])
		expect(field("Shape 2, level 2").parentElement?.style.paddingInlineStart).toBe("14px")
		expect(screen.getByRole("complementary", { name: /Type your text here/ })).toBeTruthy()
	})

	it("sends typed text once when the field is left, and once after a pause, never per key", async () => {
		mount()

		const one = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 1, level 1" })

		vi.useFakeTimers()
		fireEvent.focus(one)
		fireEvent.change(one, { target: { value: "On" } })
		fireEvent.change(one, { target: { value: "Onc" } })
		fireEvent.change(one, { target: { value: "Once" } })
		expect(ops).toEqual([])

		act(() => {
			vi.advanceTimersByTime(1000)
		})
		expect(ops).toEqual([{ family: "smartart", kind: "setNodeText", target, node: "{1}", text: "Once" }])

		fireEvent.change(one, { target: { value: "Once more" } })
		fireEvent.blur(one)
		// Leaving sends at once; the pause after it sends nothing more.
		act(() => {
			vi.advanceTimersByTime(1000)
		})
		expect(ops).toEqual([
			{ family: "smartart", kind: "setNodeText", target, node: "{1}", text: "Once" },
			{ family: "smartart", kind: "setNodeText", target, node: "{1}", text: "Once more" }
		])
	})

	it("leaves an input method's keys to it: Safari's confirming Enter splits no node, Tab between candidates moves none", async () => {
		mount()

		const one = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 1, level 1" })
		const two = field("Shape 2, level 2")

		await act(async () => {
			fireEvent.keyDown(one, { key: "Enter", keyCode: 229 })
			fireEvent.keyDown(two, { key: "Tab", shiftKey: true, keyCode: 229, isComposing: true })
			await Promise.resolve()
		})
		expect(ops).toEqual([])
	})

	it("splits the text at the caret into a new node after on Enter, in one undo step, and focuses it", async () => {
		const { rerender } = mount()
		const one = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 1, level 1" })

		fireEvent.focus(one)
		fireEvent.change(one, { target: { value: "Unotwo" } })
		one.setSelectionRange(3, 3)
		await act(async () => {
			fireEvent.keyDown(one, { key: "Enter" })
			await Promise.resolve()
		})

		expect(ops).toHaveLength(1)

		const batch = ops[0] as unknown as { ops: DeckOp[] }
		const added = batch.ops[1] as { id: string }

		expect(batch).toEqual({
			family: "batch",
			kind: "batch",
			ops: [
				{ family: "smartart", kind: "setNodeText", target, node: "{1}", text: "Uno" },
				{ family: "smartart", kind: "addNode", target, relativeTo: "{1}", position: "after", text: "two", id: added.id }
			]
		})

		// The worker's next outline lists the new node; it takes the focus.
		info = {
			...info,
			nodes: [info.nodes[0], info.nodes[1], { id: added.id, level: 1, type: "node", text: "two" }, info.nodes[2]].filter(
				(node): node is (typeof info.nodes)[number] => node !== undefined
			)
		}
		rerender(2)
		await waitFor(() => {
			expect(document.activeElement).toBe(field("Shape 3, level 1"))
		})
		expect(field("Shape 3, level 1").selectionStart).toBe(0)
	})

	it("demotes on Tab, promotes on Shift+Tab, moves on Alt+Shift+arrows, only where the outline allows", async () => {
		mount()

		const three = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 3, level 1" })
		const two = field("Shape 2, level 2")

		await act(async () => {
			fireEvent.keyDown(three, { key: "Tab" })
			fireEvent.keyDown(three, { key: "Tab", shiftKey: true })
			fireEvent.keyDown(two, { key: "Tab", shiftKey: true })
			fireEvent.keyDown(three, { key: "ArrowUp", altKey: true, shiftKey: true })
			fireEvent.keyDown(three, { key: "ArrowDown", altKey: true, shiftKey: true })
			await Promise.resolve()
		})

		expect(ops).toEqual([
			{ family: "smartart", kind: "demote", target, node: "{3}" },
			{ family: "smartart", kind: "promote", target, node: "{2}" },
			{ family: "smartart", kind: "moveNode", target, node: "{3}", direction: "up" }
		])
	})

	it("takes a text it did not send while focused with nothing unsent (an undo kept in the field)", async () => {
		const { rerender } = mount()
		const one = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 1, level 1" })

		vi.useFakeTimers()
		fireEvent.focus(one)
		fireEvent.change(one, { target: { value: "abc" } })
		act(() => {
			vi.advanceTimersByTime(1000)
		})
		expect(ops).toEqual([{ family: "smartart", kind: "setNodeText", target, node: "{1}", text: "abc" }])
		vi.useRealTimers()

		// The worker applied it, then the ribbon's Undo (the focus stays in the field) put the old text back.
		info = diagram([
			["abc", 1],
			["Two", 2],
			["Three", 1]
		])
		rerender(2)
		await waitFor(() => {
			expect(smartArtInfo).toHaveBeenCalledTimes(2)
		})
		info = diagram([
			["One", 1],
			["Two", 2],
			["Three", 1]
		])
		rerender(3)
		await waitFor(() => {
			expect(field("Shape 1, level 1").value).toBe("One")
		})

		// It counts as sent: leaving sends nothing more.
		fireEvent.blur(field("Shape 1, level 1"))
		expect(ops).toHaveLength(1)
	})

	it("keeps typing not sent yet when another text arrives while focused", async () => {
		const { rerender } = mount()
		const one = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 1, level 1" })

		fireEvent.focus(one)
		fireEvent.change(one, { target: { value: "Typing" } })
		info = diagram([
			["Other", 1],
			["Two", 2],
			["Three", 1]
		])
		rerender(2)
		await waitFor(() => {
			expect(smartArtInfo).toHaveBeenCalledTimes(2)
		})
		expect(field("Shape 1, level 1").value).toBe("Typing")

		fireEvent.blur(field("Shape 1, level 1"))
		expect(ops).toEqual([{ family: "smartart", kind: "setNodeText", target, node: "{1}", text: "Typing" }])
	})

	it("keeps the whole text after a refused Enter, and sends it when the field is left", async () => {
		mount()
		refuse = op => op.kind === "batch"

		const one = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 1, level 1" })

		fireEvent.focus(one)
		fireEvent.change(one, { target: { value: "Unotwo" } })
		one.setSelectionRange(3, 3)
		await act(async () => {
			fireEvent.keyDown(one, { key: "Enter" })
			await Promise.resolve()
		})
		expect(ops).toHaveLength(1)
		await waitFor(() => {
			expect(field("Shape 1, level 1").value).toBe("Unotwo")
		})

		fireEvent.blur(field("Shape 1, level 1"))
		expect(ops[1]).toEqual({ family: "smartart", kind: "setNodeText", target, node: "{1}", text: "Unotwo" })
	})

	it("leaves a letter typed before a refused Tab unsent, not lost", async () => {
		mount()
		refuse = op => op.kind === "batch"

		const three = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 3, level 1" })

		fireEvent.focus(three)
		fireEvent.change(three, { target: { value: "Threex" } })
		await act(async () => {
			fireEvent.keyDown(three, { key: "Tab" })
			await Promise.resolve()
		})
		expect(ops).toEqual([
			{
				family: "batch",
				kind: "batch",
				ops: [
					{ family: "smartart", kind: "setNodeText", target, node: "{3}", text: "Threex" },
					{ family: "smartart", kind: "demote", target, node: "{3}" }
				]
			}
		])
		expect(field("Shape 3, level 1").value).toBe("Threex")

		fireEvent.blur(field("Shape 3, level 1"))
		expect(ops[1]).toEqual({ family: "smartart", kind: "setNodeText", target, node: "{3}", text: "Threex" })
	})

	it.each([
		["refused", true],
		["applied", false]
	] as const)(
		"keeps the text of a later command not answered yet when an earlier one's outline arrives (later one %s)",
		async (_, refused) => {
			const { rerender } = mount()
			const three = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 3, level 1" })

			fireEvent.focus(three)
			fireEvent.change(three, { target: { value: "Threex" } })
			await act(async () => {
				fireEvent.keyDown(three, { key: "Tab" })
				await Promise.resolve()
			})

			// The second Tab goes on the outline as it was (the first one's answer is not in yet), and waits.
			hold = () => true
			fireEvent.change(field("Shape 3, level 1"), { target: { value: "Threexy" } })
			fireEvent.keyDown(field("Shape 3, level 1"), { key: "Tab" })
			expect(ops).toHaveLength(2)

			info = diagram([
				["One", 1],
				["Two", 2],
				["Threex", 2]
			])
			rerender(2)
			await waitFor(() => {
				expect(field("Shape 3, level 2")).toBeDefined()
			})
			expect(field("Shape 3, level 2").value).toBe("Threexy")

			refuse = () => refused
			await act(async () => {
				for (const answer of answers) answer()
				await Promise.resolve()
			})
			expect(field("Shape 3, level 2").value).toBe("Threexy")

			fireEvent.blur(field("Shape 3, level 2"))

			if (refused) expect(ops[2]).toEqual({ family: "smartart", kind: "setNodeText", target, node: "{3}", text: "Threexy" })
			else expect(ops).toHaveLength(2)
		}
	)

	it("sends the text of a refused Tab at once when the field was left before the answer", async () => {
		mount()
		hold = () => true
		refuse = () => true

		const three = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 3, level 1" })

		fireEvent.focus(three)
		fireEvent.change(three, { target: { value: "Threex" } })
		fireEvent.keyDown(three, { key: "Tab" })
		// Leaving finds nothing unsent: the Tab carried it.
		fireEvent.blur(three)
		expect(ops).toHaveLength(1)

		hold = () => false
		refuse = op => op.kind === "batch"
		await act(async () => {
			for (const answer of answers) answer()
			await Promise.resolve()
		})
		await waitFor(() => {
			expect(ops[1]).toEqual({ family: "smartart", kind: "setNodeText", target, node: "{3}", text: "Threex" })
		})
		expect(field("Shape 3, level 1").value).toBe("Threex")
	})

	it("counts the text a refused Design command took from the field as unsent again", async () => {
		const { editorAt } = mount()

		refuse = op => op.kind === "batch"

		const three = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 3, level 1" })

		fireEvent.focus(three)
		fireEvent.change(three, { target: { value: "Thr" } })

		let applied = true

		await act(async () => {
			applied = await runSmartArtOp(editorAt(1), { family: "smartart", kind: "demote", target, node: "{3}" })
		})
		expect(applied).toBe(false)
		expect(ops).toHaveLength(1)

		fireEvent.blur(field("Shape 3, level 1"))
		expect(ops[1]).toEqual({ family: "smartart", kind: "setNodeText", target, node: "{3}", text: "Thr" })
	})

	it("removes an empty node on Backspace and focuses the one before it", async () => {
		info = diagram([
			["One", 1],
			["", 1]
		])

		const { rerender } = mount()
		const empty = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 2, level 1" })

		await act(async () => {
			fireEvent.keyDown(empty, { key: "Backspace" })
			await Promise.resolve()
		})
		expect(ops).toEqual([{ family: "smartart", kind: "removeNode", target, node: "{2}" }])

		info = diagram([["One", 1]])
		rerender(2)
		await waitFor(() => {
			expect(document.activeElement).toBe(field("Shape 1, level 1"))
		})
		expect(field("Shape 1, level 1").selectionStart).toBe(3)
	})

	it("focuses past nodes on their way out when Backspace is pressed again before the outline is read", async () => {
		info = diagram([
			["", 1],
			["", 1],
			["C", 1]
		])

		const { rerender } = mount()

		hold = () => true
		focusAt(await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 2, level 1" }), 0)
		press("Backspace")
		press("Backspace")

		const removed = (node: string): DeckOp => ({ family: "smartart", kind: "removeNode", target, node })

		expect(ops).toEqual([removed("{2}"), removed("{1}")])
		expect(document.activeElement).toBe(screen.getByDisplayValue("C"))
		type("x")
		await answerAll()
		type("y")
		info = { ...info, nodes: info.nodes.slice(2) }
		rerender(2)
		await waitFor(() => {
			expect(screen.getAllByRole("textbox")).toHaveLength(1)
		})
		expect(document.activeElement).toBe(field("Shape 1, level 1"))
		expect(field("Shape 1, level 1").value).toBe("xyC")
		fireEvent.blur(field("Shape 1, level 1"))
		expect(ops.slice(2)).toEqual([setText("{3}", "xyC")])
	})

	it("removes a node once however long Backspace is held, and goes to it again once it was kept or is back", async () => {
		info = diagram([["", 1]])

		const { rerender } = mount()

		hold = () => true
		refuse = op => op.kind === "removeNode"
		focusAt(await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 1, level 1" }), 0)
		press("Backspace")
		press("Backspace")
		expect(ops).toHaveLength(1)

		// Refused: it is there to remove again.
		await answerAll()
		refuse = () => false
		press("Backspace")
		expect(ops).toHaveLength(2)
		await answerAll()

		// Undone: the outline lists it again, beside another.
		info = diagram([
			["", 1],
			["", 1]
		])
		rerender(2)
		await waitFor(() => {
			expect(screen.getAllByRole("textbox")).toHaveLength(2)
		})
		focusAt(field("Shape 2, level 1"), 0)
		press("Backspace")
		expect(document.activeElement).toBe(field("Shape 1, level 1"))
	})

	it("reads the outline once per render of the slide, and again only for a new one", async () => {
		const { rerender } = mount()

		await screen.findByRole("textbox", { name: "Shape 1, level 1" })
		rerender(1)
		rerender(1)
		expect(smartArtInfo).toHaveBeenCalledTimes(1)

		info = diagram([["Changed", 1]])
		rerender(2)
		await waitFor(() => {
			expect(screen.getAllByRole("textbox").map(each => (each as HTMLTextAreaElement).value)).toEqual(["Changed"])
		})
		expect(smartArtInfo).toHaveBeenCalledTimes(2)
	})

	it("adds the first node of an empty diagram under its root, and shows nothing while closed", async () => {
		info = diagram([])
		mount()

		await act(async () => {
			fireEvent.click(await screen.findByRole("button", { name: "Add a shape" }))
			await Promise.resolve()
		})
		expect(ops).toEqual([
			{
				family: "smartart",
				kind: "addNode",
				target,
				relativeTo: "{ROOT}",
				position: "below",
				id: expect.stringMatching(/^\{/) as string
			}
		])

		act(() => {
			smartArtPane.setOpen(false)
		})
		expect(screen.queryByRole("complementary")).toBeNull()
	})
})

describe("typing while the worker lays the diagram out", () => {
	it("keeps the caret behind what was typed after a Tab whose answer comes late", async () => {
		mount()
		hold = () => true

		const three = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 3, level 1" })

		focusAt(three, 5)
		press("Tab")
		type("ab")
		await answerAll()
		expect(document.activeElement).toBe(three)
		expect(three.selectionStart).toBe(7)
		type("c")
		expect(three.value).toBe("Threeabc")
	})

	it("puts the caret back when a Tab's answer finds the focus lost", async () => {
		mount()
		hold = () => true

		const three = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 3, level 1" })

		focusAt(three, 2)
		press("Tab")
		act(() => {
			three.blur()
		})
		await answerAll()
		expect(document.activeElement).toBe(three)
		expect(three.selectionStart).toBe(2)
	})

	it("counts a node Enter made as not listed yet until an outline read after its command answered", async () => {
		const { rerender } = mount()

		hold = () => true

		const one = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 1, level 1" })

		focusAt(one, 3)
		press("Enter")

		const { node } = smartArtPane.getSnapshot()

		// An earlier command's render.
		rerender(2)
		await waitFor(() => {
			expect(smartArtPane.getSnapshot()).toMatchObject({ revision: 2, status: "ready" })
		})
		expect(smartArtPane.getSnapshot()).toMatchObject({ node, chosenAt: "making" })
		await answerAll()
		expect(smartArtPane.getSnapshot()).toMatchObject({ node, chosenAt: 2 })

		// Undone since: the next outline does not list it.
		rerender(3)
		await waitFor(() => {
			expect(smartArtPane.getSnapshot().chosenAt).toBeUndefined()
		})
	})

	it("types on in the new node after Enter, before the split-off text, through the answer and the outline", async () => {
		const { rerender } = mount()

		hold = () => true

		const one = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 1, level 1" })

		focusAt(one, 1)
		press("Enter")
		type("B")
		await answerAll()
		type("u")

		const id = ((ops[0] as unknown as { ops: DeckOp[] }).ops[1] as { id: string }).id
		const added = document.activeElement as HTMLTextAreaElement

		expect(one.value).toBe("O")
		expect(added).toBe(field("Shape 3, level 1"))
		expect(added.value).toBe("Bune")
		expect(added.selectionStart).toBe(2)

		// The worker's outline lists the node with the text it was made with.
		info = {
			...info,
			nodes: [
				{ id: "{1}", level: 1, type: "node", text: "O" },
				{ id: "{2}", level: 2, type: "node", text: "Two" },
				{ id, level: 1, type: "node", text: "ne" },
				{ id: "{3}", level: 1, type: "node", text: "Three" }
			]
		}
		rerender(2)
		await waitFor(() => {
			expect(smartArtInfo).toHaveBeenCalledTimes(2)
		})
		await act(async () => {
			await Promise.resolve()
		})
		expect(screen.getAllByRole("textbox").map(each => (each as HTMLTextAreaElement).value)).toEqual(["O", "Two", "Bune", "Three"])
		expect(document.activeElement).toBe(added)
		expect(added.selectionStart).toBe(2)

		fireEvent.blur(added)
		expect(ops).toHaveLength(2)
		expect(ops[1]).toEqual(setText(id, "Bune"))
	})

	it("sends what is typed after Enter as the new node's text when typing pauses, never as the old node's", async () => {
		mount()
		hold = () => true

		const three = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 3, level 1" })

		focusAt(three, 5)
		vi.useFakeTimers()
		press("Enter")
		type("Bu")
		act(() => {
			vi.advanceTimersByTime(1000)
		})

		expect(ops).toEqual([
			{
				family: "smartart",
				kind: "addNode",
				target,
				relativeTo: "{3}",
				position: "after",
				id: expect.stringMatching(/^\{/) as string
			},
			setText((ops[0] as { id: string }).id, "Bu")
		])
	})

	it("takes a second Enter and a Tab before the first answer on the node they were typed in", async () => {
		mount()
		hold = () => true

		const three = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 3, level 1" })

		focusAt(three, 5)
		press("Enter")
		type("Four")
		press("Enter")
		type("Five")
		press("Tab")
		expect(screen.getAllByRole("textbox").map(each => (each as HTMLTextAreaElement).value)).toEqual([
			"One",
			"Two",
			"Three",
			"Four",
			"Five"
		])

		const four = (ops[0] as { id: string }).id
		const second = (ops[1] as unknown as { ops: DeckOp[] }).ops
		const five = (second[1] as { id: string }).id

		expect(second).toEqual([
			setText(four, "Four"),
			{ family: "smartart", kind: "addNode", target, relativeTo: four, position: "after", id: five }
		])
		expect((ops[2] as unknown as { ops: DeckOp[] }).ops).toEqual([
			setText(five, "Five"),
			{ family: "smartart", kind: "demote", target, node: five }
		])
		await answerAll()
		expect((document.activeElement as HTMLTextAreaElement).value).toBe("Five")
	})

	it("joins the text typed after refused Enters back to the node, the caret behind it", async () => {
		const drafts = createTextDrafts()

		mount(drafts)
		hold = () => true
		refuse = () => true

		const three = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 3, level 1" })

		focusAt(three, 2)
		press("Enter")
		type("A")
		press("Enter")
		type("B")
		await answerAll()
		expect(screen.getAllByRole("textbox")).toHaveLength(3)
		expect(three.value).toBe("ThABree")

		await act(async () => {
			await Promise.resolve()
		})
		expect(document.activeElement).toBe(three)
		expect(three.selectionStart).toBe(4)
		expect(drafts.pending()).toBe(true)

		refuse = () => false
		fireEvent.blur(three)
		expect(ops.at(-1)).toEqual(setText("{3}", "ThABree"))
		await answerAll()
		expect(drafts.pending()).toBe(false)
	})

	it("keeps the text of a refused Enter when the pane is gone by then", async () => {
		const drafts = createTextDrafts()
		const { unmount } = mount(drafts)

		hold = () => true
		refuse = () => true

		const three = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 3, level 1" })

		focusAt(three, 5)
		press("Enter")
		type("Bu")
		unmount()
		await answerAll()
		expect(ops.at(-1)).toEqual(setText("{3}", "ThreeBu"))
		expect(drafts.pending()).toBe(true)

		refuse = () => false
		await answerAll()
		expect(drafts.pending()).toBe(false)
	})

	it.each([
		["closed and opened again", "", "Threezz"],
		["closed and opened again", "Q", "ThQreezz"],
		["deselected and selected again", "Q", "ThQreezz"]
	] as const)("keeps the text of an Enter refused after the diagram's pane was %s ('%s' typed after it)", async (how, typed, whole) => {
		const drafts = createTextDrafts()
		const { selection } = mount(drafts)

		hold = () => true
		refuse = () => true

		const three = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 3, level 1" })

		focusAt(three, 5)
		type("zz")
		three.setSelectionRange(2, 2)
		press("Enter")
		type(typed)

		for (const shown of [false, true]) {
			act(() => {
				if (how === "closed and opened again") smartArtPane.setOpen(shown)
				else selection.set(shown ? [7] : [])
			})
		}

		// The fields come back once the worker answered: the outline is older than what they sent.
		expect(screen.queryAllByRole("textbox")).toHaveLength(0)
		expect(screen.getByRole("status")).toBeTruthy()

		await answerAll()
		refuse = () => false
		await answerAll()
		await waitFor(() => {
			expect(screen.getAllByRole("textbox")).toHaveLength(3)
		})
		expect(ops.at(-1)).toEqual(setText("{3}", whole))
		expect(drafts.pending()).toBe(false)

		const sent = ops.length

		await act(async () => {
			await drafts.flush()
		})
		expect(ops).toHaveLength(sent)
	})

	it("shows the fields again once an Enter applied after the pane was closed and opened again", async () => {
		const drafts = createTextDrafts()
		const { rerender } = mount(drafts)

		hold = () => true

		const three = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 3, level 1" })

		focusAt(three, 2)
		press("Enter")
		act(() => {
			smartArtPane.setOpen(false)
		})
		act(() => {
			smartArtPane.setOpen(true)
		})
		await answerAll()
		info = diagram([
			["One", 1],
			["Two", 2],
			["Th", 1],
			["ree", 1]
		])
		rerender(2)
		await waitFor(() => {
			expect(screen.getAllByRole("textbox").map(each => (each as HTMLTextAreaElement).value)).toEqual(["One", "Two", "Th", "ree"])
		})
		expect(drafts.pending()).toBe(false)
		expect(ops).toHaveLength(1)
	})

	it("lets go of a new node the outline read after it does not list (undone at once)", async () => {
		const { rerender } = mount()
		const three = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 3, level 1" })

		focusAt(three, 5)
		await act(async () => {
			press("Enter")
			await Promise.resolve()
		})
		expect(screen.getAllByRole("textbox")).toHaveLength(4)

		rerender(2)
		await waitFor(() => {
			expect(screen.getAllByRole("textbox")).toHaveLength(3)
		})
	})

	it("puts a text split by Enter back together when it was undone before the outline was read", async () => {
		const { rerender } = mount()
		const one = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 1, level 1" })

		focusAt(one, 1)
		await act(async () => {
			press("Enter")
			await Promise.resolve()
		})
		expect(screen.getAllByRole("textbox").map(each => (each as HTMLTextAreaElement).value)).toEqual(["O", "Two", "ne", "Three"])

		info = { ...info }
		rerender(2)
		await waitFor(() => {
			expect(screen.getAllByRole("textbox").map(each => (each as HTMLTextAreaElement).value)).toEqual(["One", "Two", "Three"])
		})
	})

	it("chooses the old node again for the Design tab when an Enter is refused after its field was left", async () => {
		mount()
		hold = () => true
		refuse = () => true

		const one = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 1, level 1" })

		focusAt(one, 3)
		press("Enter")
		act(() => {
			;(document.activeElement as HTMLTextAreaElement).blur()
		})
		await answerAll()
		expect(screen.getAllByRole("textbox")).toHaveLength(3)
		expect(smartArtPane.getSnapshot().node).toBe("{1}")
	})
})

describe("unsent text and saves", () => {
	it("counts typed text as unsaved at once, and a save sends it once", async () => {
		const drafts = createTextDrafts()

		mount(drafts)
		hold = () => true

		const one = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 1, level 1" })

		focusAt(one, 3)
		expect(drafts.pending()).toBe(false)
		type("!")
		expect(drafts.pending()).toBe(true)
		expect(ops).toEqual([])

		let flushed = false

		void drafts.flush().then(() => {
			flushed = true
		})
		expect(ops).toEqual([setText("{1}", "One!")])
		await act(async () => {
			await Promise.resolve()
		})
		expect(flushed).toBe(false)
		// Unsaved until the worker answers.
		expect(drafts.pending()).toBe(true)

		await answerAll()
		expect(flushed).toBe(true)
		expect(drafts.pending()).toBe(false)

		fireEvent.blur(one)
		expect(ops).toHaveLength(1)
	})

	it("counts nothing once the text typed is back at what was sent", async () => {
		const drafts = createTextDrafts()

		mount(drafts)

		const one = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 1, level 1" })

		fireEvent.focus(one)
		fireEvent.change(one, { target: { value: "One!" } })
		expect(drafts.pending()).toBe(true)
		fireEvent.change(one, { target: { value: "One" } })
		expect(drafts.pending()).toBe(false)
	})

	it.each(["refused", "failed"] as const)("lets the save go on when the text is %s", async outcome => {
		const drafts = createTextDrafts()

		mount(drafts)
		refuse = () => {
			if (outcome === "failed") throw new Error("the worker is gone")

			return true
		}
		hold = () => true

		const one = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 1, level 1" })

		focusAt(one, 3)
		type("!")

		const flushed = drafts.flush()

		await answerAll()
		await expect(flushed).resolves.toBeUndefined()
		expect(one.value).toBe("One")
		expect(drafts.pending()).toBe(false)
	})

	it.each(["refused", "failed"] as const)("tells an undo that the text it sent first was %s", async outcome => {
		const drafts = createTextDrafts()

		mount(drafts)
		refuse = () => {
			if (outcome === "failed") throw new Error("the worker is gone")

			return true
		}
		hold = () => true

		const one = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 1, level 1" })

		focusAt(one, 3)
		type("!")

		const sent = drafts.send()

		await answerAll()
		await expect(sent).resolves.toBe(false)
	})

	it.each(["keeps the focus", "was left"] as const)(
		"shows the deck's text again when it was undone before the outline was read (the field %s)",
		async focus => {
			const drafts = createTextDrafts()
			const { rerender } = mount(drafts)
			const one = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 1, level 1" })

			focusAt(one, 3)
			type("!")
			await act(async () => {
				await expect(drafts.send()).resolves.toBe(true)
			})

			if (focus === "was left") {
				act(() => {
					one.blur()
				})
			}

			// The outline read after the undo holds the same text as the one before the typing.
			info = { ...info }
			rerender(2)
			await waitFor(() => {
				expect(one.value).toBe("One")
			})
			expect(drafts.pending()).toBe(false)
			fireEvent.blur(one)
			expect(ops).toEqual([setText("{1}", "One!")])
		}
	)

	it("keeps text sent since an outline was asked for", async () => {
		const drafts = createTextDrafts()
		const { rerender } = mount(drafts)
		const one = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 1, level 1" })
		const before = info
		let answer: (() => void) | undefined

		smartArtInfo.mockImplementationOnce(
			() =>
				new Promise(resolve => {
					answer = () => {
						resolve({ ...before })
					}
				})
		)
		rerender(2)
		focusAt(one, 3)
		type("!")
		await act(async () => {
			await drafts.send()
		})
		await act(async () => {
			answer?.()
			await Promise.resolve()
		})
		expect(smartArtPane.getSnapshot().status).toBe("ready")
		expect(one.value).toBe("One!")

		info = { ...before, nodes: before.nodes.map(node => (node.id === "{1}" ? { ...node, text: "Undone" } : node)) }
		rerender(3)
		await waitFor(() => {
			expect(one.value).toBe("Undone")
		})
	})

	it("sends nothing twice when a Design command took the text, which stays unsaved until it answers", async () => {
		const drafts = createTextDrafts()
		const { editorAt } = mount(drafts)

		hold = () => true

		const three = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 3, level 1" })

		focusAt(three, 5)
		type("!")

		const applied = runSmartArtOp(editorAt(1), { family: "smartart", kind: "demote", target, node: "{3}" })

		await drafts.flush()
		expect(ops).toHaveLength(1)
		expect(drafts.pending()).toBe(true)
		await answerAll()
		await expect(applied).resolves.toBe(true)
		expect(drafts.pending()).toBe(false)
	})

	it("sends the text of a pane that closes, unsaved until answered", async () => {
		const drafts = createTextDrafts()
		const { unmount } = mount(drafts)

		hold = () => true

		const one = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Shape 1, level 1" })

		focusAt(one, 3)
		type("!")
		unmount()
		expect(ops).toEqual([setText("{1}", "One!")])
		expect(drafts.pending()).toBe(true)
		await answerAll()
		expect(drafts.pending()).toBe(false)
	})
})
