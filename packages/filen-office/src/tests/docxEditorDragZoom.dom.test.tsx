// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { TextSelection } from "prosemirror-state"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { DocxEditor, type DocxEditorHandle, type DocxEditorProps } from "@filen/office/react/docx/editor"
import { unitDragSelection } from "../react/docx/edit/unitDrag"
import { anchoredScrollTop } from "../react/docx/viewport"
import { buildDocx, p } from "./docxSynthetic"
import { emptyDocxDocument } from "./docxDocumentStubs.dom"
import { pagedEditor } from "./pagedDomFixtures"
import { queueSelectionChange } from "./queuedSelectionChange.dom"

// Double- and triple-click drags by whole words and paragraphs, Control+click on a Mac, zooming keeping the view on its
// place, and scrolling to the caret.

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)

const GAP = 16
const EMU = 9525
// No pages from the renderer: the editor stacks them at the default Letter size, as the layout has them.
const DOCUMENT = emptyDocxDocument()
const LONG = buildDocx({
	body: Array.from({ length: 60 }, (_, k) => p(`Paragraph ${String(k)} ${"lorem ipsum dolor sit amet ".repeat(12)}`)).join("")
})

const frame = (): Promise<void> => new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)))

// A point of page `index` on screen (happy-dom lays nothing out: client space is the content's own).
function clientPoint(editor: PagedEditor, index: number, x: number, y: number): { clientX: number; clientY: number } {
	let top = GAP

	for (let k = 0; k < index; k++) top += (editor.page(k)?.height ?? 0) + GAP

	return { clientX: GAP + x, clientY: top + y }
}

function pointer(type: string, point: { clientX: number; clientY: number }, pointerType = "mouse"): PointerEvent {
	return new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId: 1, pointerType, ...point })
}

// A rectangle 200 px wide, placed `x` px into the column of the paragraph its anchor is at the start of.
function floatingShape(x: number): string {
	return (
		'<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="114300" distR="114300" simplePos="0" relativeHeight="1" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">' +
		`<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column"><wp:posOffset>${String(x * EMU)}</wp:posOffset></wp:positionH>` +
		'<wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>' +
		`<wp:extent cx="${String(200 * EMU)}" cy="${String(100 * EMU)}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/>` +
		'<wp:docPr id="1" name="Rectangle"/><wp:cNvGraphicFramePr/>' +
		'<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:cNvSpPr/><wps:spPr>' +
		`<a:xfrm><a:off x="0" y="0"/><a:ext cx="${String(200 * EMU)}" cy="${String(100 * EMU)}"/></a:xfrm>` +
		'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></wps:spPr><wps:bodyPr/></wps:wsp>' +
		"</a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>"
	)
}

function paragraphStart(editor: PagedEditor, index: number): number {
	let found = -1

	editor.state.doc.forEach((_node, offset, k) => {
		if (k === index) found = offset + 1
	})

	return found
}

describe("unitDragSelection", () => {
	const pressed = { from: 10, to: 15 }

	it("keeps the pressed unit while the pointer is in it", () => {
		expect(unitDragSelection(pressed, pressed)).toEqual({ anchor: 10, head: 15 })
	})

	it("grows forward to the end of the unit under the pointer, from the pressed one's start", () => {
		expect(unitDragSelection(pressed, { from: 21, to: 27 })).toEqual({ anchor: 10, head: 27 })
	})

	it("grows backward to the start of the unit under the pointer, from the pressed one's end", () => {
		expect(unitDragSelection(pressed, { from: 2, to: 8 })).toEqual({ anchor: 15, head: 2 })
	})
})

describe("anchoredScrollTop", () => {
	const stack = (zoom: number, count: number) => {
		const tops = new Float64Array(count)
		const heights = new Float64Array(count)

		for (let i = 0; i < count; i++) {
			tops[i] = GAP + i * (1056 * zoom + GAP)
			heights[i] = 1056 * zoom
		}

		return { tops, heights }
	}

	it("keeps the same fraction of the same page at the top", () => {
		const before = stack(1, 40)
		const after = stack(2, 40)
		// A quarter down page 30.
		const top = (before.tops[30] ?? 0) + 1056 / 4

		expect(anchoredScrollTop(before, after, top)).toBeCloseTo((after.tops[30] ?? 0) + 2112 / 4, 6)
	})

	it("leaves the position where there were no pages", () => {
		expect(anchoredScrollTop(stack(1, 0), stack(2, 4), 300)).toBe(300)
	})
})

describe("DocxEditor pointer and zoom", () => {
	let container: HTMLDivElement
	let root: Root
	let unqueue: () => void

	beforeEach(() => {
		unqueue = queueSelectionChange()
		container = document.createElement("div")
		document.body.appendChild(container)
		root = createRoot(container)
	})

	afterEach(() => {
		act(() => root.unmount())
		container.remove()
		unqueue()
	})

	const mount = async (editor: PagedEditor, zoom = 1, props: Partial<DocxEditorProps> = {}) => {
		act(() =>
			root.render(
				<DocxEditor
					editor={editor}
					document={DOCUMENT}
					zoom={zoom}
					gap={GAP}
					label="Document"
					{...props}
				/>
			)
		)
		await act(frame)

		const pages = container.querySelector<HTMLElement>(".fo-docx-pages")
		const content = container.querySelector<HTMLElement>(".fo-docx-pages-content")

		if (pages === null || content === null) throw new Error("not rendered")

		return { pages, content }
	}

	it("keeps a double-clicked word through jitter and extends a drag by whole words either way", async () => {
		const { editor } = await pagedEditor(LONG)
		const { content } = await mount(editor)
		// "ipsum" in paragraph 1 ("Paragraph 1 lorem ipsum ..."), pressed in its middle.
		const start = paragraphStart(editor, 1)
		const ipsum = start + "Paragraph 1 lorem ".length
		const at = (pos: number): { clientX: number; clientY: number } => {
			const box = editor.geometry.locate(pos)

			if (box === undefined) throw new Error("no caret")

			return clientPoint(editor, box.page, box.x + 0.5, box.top + box.height / 2)
		}
		const press = at(ipsum + 2)

		act(() => {
			content.dispatchEvent(pointer("pointerdown", press))
			content.dispatchEvent(pointer("pointerup", press))
			content.dispatchEvent(pointer("pointerdown", press))
		})

		const word = editor.selection()

		expect(word.empty).toBe(false)
		expect(word.from).toBeLessThanOrEqual(ipsum)
		expect(word.to).toBeGreaterThanOrEqual(ipsum + "ipsum".length)

		// A jitter within the click slop, even one that crosses a character: the word stays selected.
		act(() => content.dispatchEvent(pointer("pointermove", { clientX: press.clientX - 3, clientY: press.clientY + 1 })))
		expect(editor.selection()).toMatchObject({ from: word.from, to: word.to })

		// Into the middle of "sit": the selection ends at the end of that word, from the start of "ipsum".
		const sit = start + "Paragraph 1 lorem ipsum dolor ".length

		act(() => content.dispatchEvent(pointer("pointermove", at(sit + 1))))

		const sitRange = editor.geometry.wordRange(sit + 1)

		expect(editor.selection()).toMatchObject({ anchor: word.from, head: sitRange.to })

		// Back before the pressed word: from its end to the start of "lorem"; "ipsum" stays selected.
		const lorem = start + "Paragraph 1 ".length

		act(() => content.dispatchEvent(pointer("pointermove", at(lorem + 2))))

		const loremRange = editor.geometry.wordRange(lorem + 2)

		expect(editor.selection()).toMatchObject({ anchor: word.to, head: loremRange.from })

		act(() => content.dispatchEvent(pointer("pointerup", at(lorem + 2))))
	})

	it("extends a triple-click drag by whole paragraphs", async () => {
		const { editor } = await pagedEditor(LONG)
		const { content } = await mount(editor)
		const box = editor.geometry.locate(paragraphStart(editor, 1) + 14)
		const next = editor.geometry.locate(paragraphStart(editor, 2) + 14)

		if (box === undefined || next === undefined) throw new Error("no caret")

		const press = clientPoint(editor, box.page, box.x + 0.5, box.top + box.height / 2)

		act(() => {
			for (let k = 0; k < 2; k++) {
				content.dispatchEvent(pointer("pointerdown", press))
				content.dispatchEvent(pointer("pointerup", press))
			}

			content.dispatchEvent(pointer("pointerdown", press))
		})

		const paragraph = editor.selection()

		act(() => content.dispatchEvent(pointer("pointermove", clientPoint(editor, next.page, next.x + 0.5, next.top + next.height / 2))))
		expect(editor.selection()).toMatchObject({
			anchor: paragraph.from,
			head: editor.geometry.paragraphRange(paragraphStart(editor, 2) + 14).to
		})
		act(() => content.dispatchEvent(pointer("pointerup", press)))
	})

	it("keeps the same spot of the same page at the top of the view when zoomed", async () => {
		const { editor } = await pagedEditor(LONG)
		const { pages } = await mount(editor)

		expect(editor.pageCount).toBeGreaterThanOrEqual(4)

		const page = (editor.page(0)?.height ?? 0) + GAP
		// A quarter down page 2.
		const top = GAP + 2 * page + (editor.page(2)?.height ?? 0) / 4

		pages.scrollTop = top
		act(() => pages.dispatchEvent(new Event("scroll")))
		await act(frame)

		await mount(editor, 2)
		expect(pages.scrollTop).toBeCloseTo(GAP + 2 * (2 * (page - GAP) + GAP) + (2 * (editor.page(2)?.height ?? 0)) / 4, 3)

		// The pages in view are those around page 2 at the new zoom.
		const shown = Array.from(container.querySelectorAll<HTMLElement>("[data-fo-page]"), element => Number(element.dataset["foPage"]))

		expect(shown).toContain(2)

		await mount(editor, 0.5)
		expect(pages.scrollTop).toBeCloseTo(GAP + 2 * (0.5 * (page - GAP) + GAP) + (0.5 * (editor.page(2)?.height ?? 0)) / 4, 3)
	})

	it("leaves the selection and objects alone on a Mac's Control+click, the context menu's press", async () => {
		const { editor } = await pagedEditor(LONG)
		const hitObject = vi.spyOn(editor, "hitObject")
		const { content } = await mount(editor, 1, { apple: true, interactions: { control: () => true } })
		const box = editor.geometry.locate(paragraphStart(editor, 1) + 14)

		if (box === undefined) throw new Error("no caret")

		const point = clientPoint(editor, box.page, box.x + 0.5, box.top + box.height / 2)
		const press = (): void => {
			content.dispatchEvent(
				new PointerEvent("pointerdown", {
					bubbles: true,
					cancelable: true,
					button: 0,
					ctrlKey: true,
					pointerId: 1,
					pointerType: "mouse",
					...point
				})
			)
		}

		act(() => editor.selectWord(paragraphStart(editor, 1) + 14))

		const word = editor.selection()

		expect(word.empty).toBe(false)
		act(() => {
			press()
			content.dispatchEvent(pointer("pointermove", { clientX: point.clientX + 60, clientY: point.clientY }))
		})
		expect(editor.selection()).toMatchObject({ from: word.from, to: word.to })
		expect(hitObject).not.toHaveBeenCalled()

		// Elsewhere it is a press like any other.
		await mount(editor, 1, { apple: false })
		act(press)
		expect(editor.selection().empty).toBe(true)
		act(() => content.dispatchEvent(pointer("pointerup", point)))
	})

	// The caret at `pos`, scrolled to by the frame the change requests.
	const caretTo = async (editor: PagedEditor, pos: number): Promise<number> => {
		await act(async () => {
			container.querySelector<HTMLElement>("[role=textbox]")?.focus()
			editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, pos)))
			await frame()
		})

		return editor.caret()?.x ?? 0
	}
	// The last position on the line `pos` is on.
	const lineEnd = (editor: PagedEditor, pos: number): number => {
		const line = editor.geometry.locate(pos)?.line
		let end = pos

		while (editor.geometry.locate(end + 1)?.line === line) end++

		return end
	}

	it("scrolls sideways to a caret out of view, and back to the page's edge", async () => {
		const { editor } = await pagedEditor(LONG)
		const { pages } = await mount(editor, 2)
		const start = paragraphStart(editor, 1)
		const end = lineEnd(editor, start)
		const width = vi.spyOn(pages, "clientWidth", "get").mockReturnValue(2000)

		// The page fits.
		await caretTo(editor, end)
		expect(pages.scrollLeft).toBe(0)

		await caretTo(editor, start)
		width.mockReturnValue(700)

		const x = await caretTo(editor, end)

		expect(GAP + x * 2).toBeGreaterThan(700)
		expect(pages.scrollLeft).toBeCloseTo(GAP + x * 2 - 700 + 40, 3)

		// Still in view.
		const kept = pages.scrollLeft

		await caretTo(editor, end - 1)
		expect(pages.scrollLeft).toBe(kept)

		await caretTo(editor, start)
		expect(pages.scrollLeft).toBe(0)
	})

	it("leaves the pages under a mouse button held down where they are sideways", async () => {
		const { editor } = await pagedEditor(LONG)
		const { pages, content } = await mount(editor, 2)
		const start = paragraphStart(editor, 1)
		const box = editor.geometry.locate(start)

		if (box === undefined) throw new Error("no caret")

		const point = { clientX: GAP + box.x * 2, clientY: GAP + (box.top + box.height / 2) * 2 }

		vi.spyOn(pages, "clientWidth", "get").mockReturnValue(700)
		pages.scrollLeft = 900
		await act(async () => {
			content.dispatchEvent(pointer("pointerdown", point))
			await frame()
		})
		expect(editor.selection().head).toBe(start)
		expect(pages.scrollLeft).toBe(900)

		// Nor by a click shorter than a frame.
		await act(async () => {
			content.dispatchEvent(pointer("pointerup", point))
			content.dispatchEvent(pointer("pointerdown", point))
			content.dispatchEvent(pointer("pointerup", point))
			await frame()
		})
		expect(pages.scrollLeft).toBe(900)

		await caretTo(editor, start + 1)
		expect(pages.scrollLeft).toBe(0)
	})

	it("leaves the pages sideways where the context menu's press on a Mac puts the caret elsewhere", async () => {
		const { editor } = await pagedEditor(LONG)
		const { pages, content } = await mount(editor, 2, { apple: true })
		const start = paragraphStart(editor, 1)
		const box = editor.geometry.locate(start)

		if (box === undefined) throw new Error("no caret")

		const point = { clientX: 700, clientY: GAP + (box.top + box.height / 2) * 2 }
		const { page, line } = box

		vi.spyOn(pages, "clientWidth", "get").mockReturnValue(700)
		await caretTo(editor, start + 1)
		pages.scrollLeft = 900
		await act(async () => {
			content.dispatchEvent(
				new PointerEvent("pointerdown", {
					bubbles: true,
					cancelable: true,
					button: 0,
					ctrlKey: true,
					pointerId: 1,
					pointerType: "mouse",
					...point
				})
			)
			// As a host's context menu does for a press outside the selection.
			editor.select({ pos: start, affinity: 1, page, line, atom: false })
			await frame()
		})
		expect(editor.selection().head).toBe(start)
		expect(pages.scrollLeft).toBe(900)

		await act(async () => {
			content.dispatchEvent(pointer("pointerup", point))
			await frame()
		})
		await caretTo(editor, start + 1)
		expect(pages.scrollLeft).toBe(0)
	})

	it("scrolls sideways to all of a match a host scrolls to, and to the caret alone as the selection grows", async () => {
		const { editor } = await pagedEditor(LONG)
		const handle = { current: null as DocxEditorHandle | null }
		const { pages } = await mount(editor, 2, {
			ref: value => {
				handle.current = value
			}
		})
		const start = paragraphStart(editor, 1)
		const end = lineEnd(editor, start)
		// A match past the middle of the line, left of the view with or without its end.
		const from = end - 60
		const to = end - 46
		const left = GAP + (editor.geometry.locate(from)?.x ?? 0) * 2
		const right = GAP + (editor.geometry.locate(to)?.x ?? 0) * 2
		const select = (): void => {
			editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)))
		}

		vi.spyOn(pages, "clientWidth", "get").mockReturnValue(700)
		expect(right).toBeGreaterThan(700)

		for (const scrollLeft of [right - 2, right + 100]) {
			pages.scrollLeft = scrollLeft
			act(select)
			act(() => handle.current?.scrollToCaret())
			expect(pages.scrollLeft).toBeCloseTo(left - 40, 3)
		}

		// Shift+arrows: only the end that moves.
		await caretTo(editor, start)
		pages.scrollLeft = right - 2
		await act(async () => {
			select()
			await frame()
		})
		expect(pages.scrollLeft).toBe(right - 2)
	})

	it.each(["mouse", "touch"])("leaves the pages sideways at what a %s press on it changes, up to its release", async pointerType => {
		const { editor } = await pagedEditor(
			buildDocx({ body: `<w:p>${floatingShape(400)}<w:r><w:t>${"lorem ipsum ".repeat(20)}</w:t></w:r></w:p>` })
		)
		let presses = 0
		// Changes the document away from the caret, as a check box or a dragged table border does.
		const change = (): void => {
			editor.dispatch(editor.state.tr.insertText("x", editor.state.doc.content.size - 1))
		}
		const { pages, content } = await mount(editor, 2, {
			interactions: {
				drawing: () => {
					presses++
					change()
					window.addEventListener("pointerup", change, { once: true })

					return true
				}
			}
		})
		const page = content.querySelector<HTMLElement>("[data-fo-page]")
		const point = { clientX: GAP + (96 + 400 + 100) * 2, clientY: GAP + (96 + 50) * 2 }

		vi.spyOn(pages, "clientWidth", "get").mockReturnValue(700)
		await caretTo(editor, 2)
		pages.scrollLeft = 900
		await act(async () => {
			page?.dispatchEvent(pointer("pointerdown", point, pointerType))
			await frame()
		})
		expect(pages.scrollLeft).toBe(900)

		await act(async () => {
			page?.dispatchEvent(pointer("pointerup", point, pointerType))
			await frame()
		})
		expect(presses).toBe(1)
		expect(pages.scrollLeft).toBe(900)

		await caretTo(editor, 3)
		expect(pages.scrollLeft).toBe(0)
	})

	it("leaves the pages sideways at a drawing being selected and edited, away from its anchor in the text", async () => {
		const { editor } = await pagedEditor(
			buildDocx({ body: `<w:p>${floatingShape(400)}<w:r><w:t>${"lorem ipsum ".repeat(20)}</w:t></w:r></w:p>` })
		)
		const { pages } = await mount(editor, 2)

		vi.spyOn(pages, "clientWidth", "get").mockReturnValue(700)
		await caretTo(editor, 5)

		const keeps = async (run: () => unknown): Promise<void> => {
			pages.scrollLeft = 900
			await act(async () => {
				expect(run()).toBe(true)
				await frame()
			})
			expect(editor.selection()).toMatchObject({ from: 1, node: true })
			expect(pages.scrollLeft).toBe(900)
		}

		await keeps(() => editor.select({ pos: 1, affinity: 1, page: 0, line: 0, atom: true }))
		await keeps(() => editor.execute({ type: "drawing.position", x: 410 * EMU, y: 0 }))
		await keeps(() => editor.execute({ type: "drawing.resize", cx: 220 * EMU, cy: 100 * EMU }))

		// Text again: its caret is brought into view.
		await caretTo(editor, 5)
		expect(pages.scrollLeft).toBe(0)
	})

	it("reveals the caret sideways as the pages are first shown", async () => {
		const { editor } = await pagedEditor(LONG)
		const end = lineEnd(editor, paragraphStart(editor, 1))

		editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, end)))
		vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(700)

		const { pages } = await mount(editor, 2)

		expect(pages.scrollLeft).toBeCloseTo(GAP + (editor.caret()?.x ?? 0) * 2 - 700 + 40, 3)
	})

	it("stays on the page being read as formatting marks are shown, and scrolls to the caret on typing", async () => {
		const { editor } = await pagedEditor(LONG)
		const { pages } = await mount(editor)

		await caretTo(editor, paragraphStart(editor, 1))
		pages.scrollTop = 2500

		await act(async () => {
			editor.execute({ type: "view.formattingMarks" })
			await frame()
		})
		expect(editor.formattingMarks).toBe(true)
		expect(pages.scrollTop).toBe(2500)

		await act(async () => {
			editor.dispatch(editor.state.tr.insertText("x"))
			await frame()
		})
		expect(pages.scrollTop).toBeLessThan(1000)
	})

	it("does not ask for the caret, whose page it may lay out again, as pages change once it was revealed", async () => {
		// More pages than are kept laid out: going through them sends pages again.
		const { editor } = await pagedEditor(
			buildDocx({ body: Array.from({ length: 24 }, (_, k) => p(`Page ${String(k)}`, "<w:pageBreakBefore/>")).join("") })
		)

		await mount(editor)

		const caret = vi.spyOn(editor, "caret")
		let finals = 0
		const stop = editor.subscribe(event => {
			if (event.type === "pages" && event.final) finals++
		})

		await act(async () => {
			for (let index = 0; index < editor.pageCount; index++) {
				editor.setVisible(index, index)
				await frame()
			}
		})
		stop()
		expect(finals).toBeGreaterThan(0)
		expect(caret).not.toHaveBeenCalled()
	})
})
