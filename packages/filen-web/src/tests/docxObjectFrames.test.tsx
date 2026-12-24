// @vitest-environment happy-dom

import type { ComponentType } from "react"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { transformFileSync } from "@babel/core"
import { bytesSource } from "@filen/office/core/opc"
import type { DocxEditorCommand } from "@filen/office/core/docx/edit"
import { drawingPageBoxes, hitObject, type PagedEditor } from "@filen/office/core/docx/paged"
import type { TextMeasurer } from "@filen/office/core/text"
import { inThreadEditingHost } from "@filen/office/dom/docx/editing"
import type { DocxObjectPress } from "@filen/office/react/docx/editor"
import type { DocxObjectHandlesProps } from "@/features/preview/components/docxObjectHandles"
import { buildDocx, p, type SyntheticDocx } from "@filen/office/testing/docx"

// The frames of the selected drawings against the pages of a real editor: where layout has the drawings, whatever
// moved them. The component is compiled here as vite.config.ts compiles it (into a git-ignored directory inside the
// package): what the React Compiler keeps between renders must not be a box from an earlier layout.

const COMPILED_DIR = join(process.cwd(), `test-results/docx-frames-${String(process.pid)}`)
const EMU = 9525
const PAGES = [0, 1, 2]

const measurer: TextMeasurer = {
	kerningControl: true,
	measure(_font, _kerning, texts, count, widths) {
		for (let i = 0; i < count; i++) widths[i] = (texts[i] ?? "").length * 8
	},
	fontExtents: () => ({ ascent: 12, descent: 4 })
}

let DocxObjectHandles: ComponentType<DocxObjectHandlesProps>

beforeAll(async () => {
	const result = transformFileSync("src/features/preview/components/docxObjectHandles.tsx", {
		babelrc: false,
		configFile: false,
		presets: ["@babel/preset-typescript"],
		plugins: ["@babel/plugin-syntax-jsx", "babel-plugin-react-compiler"]
	})
	const path = join(COMPILED_DIR, "docxObjectHandles.jsx")

	expect(result?.code).toContain("react/compiler-runtime")
	mkdirSync(COMPILED_DIR, { recursive: true })
	writeFileSync(path, result?.code ?? "")
	DocxObjectHandles = ((await import(/* @vite-ignore */ path)) as typeof import("@/features/preview/components/docxObjectHandles"))
		.DocxObjectHandles
}, 60_000)

afterAll(() => {
	rmSync(COMPILED_DIR, { recursive: true, force: true })
})

afterEach(() => {
	cleanup()
})

const GRAPHIC = (width: number, height: number): string =>
	'<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:cNvSpPr/><wps:spPr>' +
	`<a:xfrm><a:off x="0" y="0"/><a:ext cx="${String(width * EMU)}" cy="${String(height * EMU)}"/></a:xfrm>` +
	'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></wps:spPr><wps:bodyPr/></wps:wsp>' +
	"</a:graphicData></a:graphic>"

function inline(width: number, height: number): string {
	return (
		`<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${String(width * EMU)}" cy="${String(height * EMU)}"/>` +
		`<wp:docPr id="1" name="Rectangle"/><wp:cNvGraphicFramePr/>${GRAPHIC(width, height)}</wp:inline></w:drawing></w:r>`
	)
}

function floating(id: number, x: number): string {
	return (
		`<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="114300" distR="114300" simplePos="0" relativeHeight="${String(id)}" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">` +
		`<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column"><wp:posOffset>${String(x * EMU)}</wp:posOffset></wp:positionH>` +
		'<wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>' +
		`<wp:extent cx="${String(96 * EMU)}" cy="${String(48 * EMU)}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/>` +
		`<wp:docPr id="${String(id)}" name="Rectangle ${String(id)}"/><wp:cNvGraphicFramePr/>${GRAPHIC(96, 48)}</wp:anchor></w:drawing></w:r>`
	)
}

const VML = '<w:r><w:pict><v:rect id="box" style="width:150pt;height:75pt" fillcolor="#ff0000" o:hralign="left"/></w:pict></w:r>'
const PAGE_BREAK = '<w:p><w:r><w:br w:type="page"/></w:r></w:p>'
const SECTION = (header = ""): string =>
	`<w:sectPr>${header}<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>`

// The DOM keeps fewer digits than the layout.
function rounded(value: number): number {
	return Math.round(value * 100) / 100
}

async function open(spec: SyntheticDocx) {
	const editing = inThreadEditingHost(() => ({
		fontHost: { addBytes: () => Promise.resolve(true), addLocal: () => Promise.resolve(false), remove: () => undefined },
		replayFonts: false,
		fontAssets: { read: () => Promise.resolve(new Uint8Array(4)) },
		measurer,
		yield: () => Promise.resolve()
	}))

	editing.host(bytesSource(buildDocx(spec)), () => undefined)

	const editor = await editing.editor

	await editor.whenSettled()
	editor.setVisible(0, editor.pageCount - 1)

	const execute = (command: DocxEditorCommand): void => {
		void editor.execute(command)
	}
	const pages = (press: DocxObjectPress | null) =>
		PAGES.map(index => (
			<section
				key={index}
				data-page={index}
			>
				<DocxObjectHandles
					page={{ index, width: 816, height: 1056, zoom: 1 }}
					editor={editor}
					press={press}
					readOnly={false}
					execute={execute}
				/>
			</section>
		))
	const view = render(<>{pages(null)}</>)
	const settle = async (): Promise<void> => {
		await act(async () => {
			await new Promise(resolve => setTimeout(resolve, 0))
			await editor.whenSettled()
		})
	}

	return {
		editor,
		// The frames drawn: page, left, top, width, height.
		frames: (): number[][] =>
			[...view.container.querySelectorAll<HTMLElement>("[data-fo-object-frame]")].map(frame => [
				Number(frame.closest("[data-page]")?.getAttribute("data-page")),
				...[frame.style.left, frame.style.top, frame.style.width, frame.style.height].map(value => rounded(parseFloat(value)))
			]),
		handles: (): number => view.container.querySelectorAll("[data-fo-handle]").length,
		run: async (command: DocxEditorCommand): Promise<void> => {
			await act(async () => {
				expect(await editor.execute(command)).toBe(true)
			})
			await settle()
		},
		press: async (page: number, x: number, y: number, shiftKey = false): Promise<void> => {
			const hit = hitObject(editor, page, x, y, 1)

			expect(hit?.kind).toBe("drawing")

			if (hit === undefined) return

			act(() => {
				view.rerender(
					<>{pages({ hit, page, x, y, clientX: x, clientY: y, pointerType: "mouse", pointerId: 1, clicks: 1, shiftKey })}</>
				)
			})
			act(() => {
				window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, clientX: x, clientY: y }))
			})
			await settle()
		},
		drag: async (handle: string, dx: number, dy: number): Promise<void> => {
			const element = view.container.querySelector(`[data-fo-handle="${handle}"]`)

			if (element === null) throw new Error(`no handle ${handle}`)

			act(() => {
				fireEvent.pointerDown(element, { button: 0, pointerId: 2, clientX: 0, clientY: 0 })
				window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 2, clientX: dx, clientY: dy }))
				window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 2, clientX: dx, clientY: dy }))
			})
			await settle()
		}
	}
}

// Where the drawings of the story being edited are laid out on page `page`, as frames() gives them.
function laidOut(editor: PagedEditor, page: number): number[][] {
	const positions: number[] = []

	editor.state.doc.descendants((node, pos) => {
		if (node.type.name === "drawing") positions.push(pos)
	})

	return [...drawingPageBoxes(editor, positions, page).values()].map(({ box }) => [
		page,
		...[box.x, box.y, box.width, box.height].map(rounded)
	])
}

describe("the selected drawings' frames", () => {
	it("follow a picture aligned, enlarged and taken back", async () => {
		const at = await open({ body: `${p("Before")}<w:p>${inline(200, 100)}</w:p>${p("After")}${SECTION()}` })

		await at.press(0, 150, 150)

		const start = at.frames()

		expect(start).toEqual(laidOut(at.editor, 0))
		expect(start[0]?.slice(3)).toEqual([200, 100])

		await at.run({ type: "align.center" })
		expect(at.frames()).toEqual(laidOut(at.editor, 0))
		expect(at.frames()[0]?.[1]).toBeGreaterThan(300)

		// Centred: the picture's left edge moves too, so where the drag ended is not where it is.
		await at.drag("se", 100, 50)
		expect(at.frames()).toEqual(laidOut(at.editor, 0))
		expect(at.frames()[0]?.slice(3)).toEqual([300, 150])

		await at.run({ type: "history.undo" })
		await at.run({ type: "history.undo" })
		expect(at.frames()).toEqual(start)

		await at.drag("se", 300, 150)
		await at.run({ type: "history.undo" })
		expect(at.frames()).toEqual(start)
	})

	it("move with a picture to the next page and back", async () => {
		const at = await open({
			body: `${Array.from({ length: 36 }, (_, line) => p(`Line ${String(line)}`)).join("")}<w:p>${inline(200, 100)}</w:p>${p("After")}${SECTION()}`
		})
		const start = laidOut(at.editor, 0)
		const [, left = 0, top = 0] = start[0] ?? []

		await at.press(0, left + 100, top + 50)
		expect(at.frames()).toEqual(start)

		await at.drag("se", 300, 400)
		expect(laidOut(at.editor, 0)).toEqual([])
		expect(at.frames()).toEqual(laidOut(at.editor, 1))
		expect(at.frames()).toHaveLength(1)
		expect(at.handles()).toBe(8)

		await at.run({ type: "history.undo" })
		expect(at.frames()).toEqual(start)
	})

	it("show a header's picture once, on the page it was pressed on", async () => {
		const at = await open({
			headers: { rIdHeader: `<w:p>${inline(200, 40)}</w:p>` },
			body: `${p("One")}${PAGE_BREAK}${p("Two")}${PAGE_BREAK}${p("Three")}${SECTION('<w:headerReference w:type="default" r:id="rIdHeader"/>')}`
		})
		const header = at.editor.edits.model.stories.find(story => story.kind === "header")

		act(() => {
			expect(at.editor.enterStory(header?.index ?? -1, 1)).toBe(true)
		})

		for (const page of [2, 1]) {
			const [, left = 0, top = 0] = laidOut(at.editor, page)[0] ?? []

			await at.press(page, left + 100, top + 20)
			expect(at.frames()).toEqual(laidOut(at.editor, page))
			expect(at.frames()).toHaveLength(1)
			await at.run({ type: "align.end" })
			expect(at.frames()).toEqual(laidOut(at.editor, page))
			expect(at.frames()).toHaveLength(1)
			await at.run({ type: "align.start" })
		}
	})

	it("follow an old VML shape", async () => {
		const at = await open({ body: `${p("Before")}<w:p>${VML}</w:p>${p("After")}${SECTION()}` })

		await at.press(0, 150, 150)
		await at.run({ type: "align.end" })
		expect(at.frames()).toEqual(laidOut(at.editor, 0))
		expect(at.frames()[0]?.[1]).toBeGreaterThan(400)
	})

	it("follow shapes grouped, moved and ungrouped to the positions they had", async () => {
		const at = await open({ body: `<w:p>${floating(1, 0)}${floating(2, 192)}<w:r><w:t>Text</w:t></w:r></w:p>${p("More")}${SECTION()}` })

		await at.press(0, 110, 110)
		await at.press(0, 300, 110, true)
		expect(at.frames()).toEqual(laidOut(at.editor, 0))
		expect(at.frames()).toHaveLength(2)
		expect(at.handles()).toBe(0)

		const before = at.frames()
		const positions = at.editor.snapshot().context.drawings

		await at.run({ type: "drawing.group" })
		await at.press(0, 110, 110)
		await at.drag("se", 100, 50)
		await at.run({ type: "drawing.ungroup" })
		expect(at.editor.snapshot().context.drawings).toBe(positions)
		expect(at.frames()).toEqual(laidOut(at.editor, 0))
		expect(at.frames()).not.toEqual(before)
	})
})
