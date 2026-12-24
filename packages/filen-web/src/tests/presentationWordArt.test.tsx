// @vitest-environment happy-dom

import "@/tests/support/officeKeys"
import { afterEach, describe, expect, it } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import i18n from "i18next"
import { AllSelection, EditorState } from "prosemirror-state"
import {
	NO_DEFAULTS,
	applyMods,
	selectionRunProps,
	slideRef,
	type DeckOp,
	type RunProps,
	type TextCommand
} from "@filen/office/core/presentation"
import type { CommandResult, OpenInfo, PresentationSessionApi, SlideLayer, SlideRender } from "@filen/office/dom/presentation"
import { bodyToDoc, createShapeSelection, createTextEditing, type TextEditController } from "@filen/office/react/presentation"
import { themeSwatches } from "@/features/presentation/components/design/design.logic"
import { shapeFormatGroups } from "@/features/presentation/components/ribbon/shapeFormat"
import { OUTER_SHADOWS } from "@/features/presentation/components/ribbon/shapeFormat.logic"
import { wordArtGroups } from "@/features/presentation/components/ribbon/wordArt"
import {
	WORDART_PRESETS,
	gradientTextCss,
	slotSwatches,
	wordArtLook,
	wordArtStyle
} from "@/features/presentation/components/ribbon/wordArt.logic"
import type { PresentationRibbonContext } from "@/features/presentation/components/ribbon/tabs"
import { PresentationEditorContext, type PresentationEditorScope } from "@/features/presentation/hooks/usePresentationSession"
import { previewPptxObjects } from "@/locales/en/previewPptx/objects"
import { previewPptxText } from "@/locales/en/previewPptx/text"
import "@/lib/i18n"

// Shape Format ▸ WordArt Styles: the gallery, Text Fill, Text Outline and Text Effects run their commands on the open
// body's text (the run's a:rPr), only in a pptx deck being edited; the gallery's styles are scheme colours of the theme.

i18n.addResourceBundle("en", "preview", { ...previewPptxObjects, ...previewPptxText }, true, false)

const ref = slideRef(256)
const COLORS = { background: "FFFFFF", text: "000000", accents: ["4472C4", "ED7D31", "A5A5A5", "FFC000", "5B9BD5", "70AD47"] }

function renderOf(): SlideRender {
	const layers = [
		{
			shape: { slide: ref, id: 2 },
			role: "placeholder",
			drawing: {},
			matrix: [1, 0, 0, 1, 0, 0],
			box: { id: 2, xfrm: { x: 0, y: 0, cx: 1000, cy: 1000, rot: 0, flipH: false, flipV: false } }
		} as unknown as SlideLayer
	]

	return { ref, index: 0, revision: 1, hidden: false, background: {}, layers, notesText: "", animated: false } as unknown as SlideRender
}

function contextOf(format: "pptx" | "odp", runs: TextCommand[], editable = true): PresentationRibbonContext {
	const selection = createShapeSelection()
	const text = createTextEditing()
	const { doc } = bodyToDoc({ bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "Title", rPr: { b: true } }] }] })
	const state = EditorState.create({ doc })

	selection.show(ref)
	selection.set([2])
	text.set({
		shape: { slide: ref, id: 2 },
		state: state.apply(state.tr.setSelection(new AllSelection(state.doc))),
		defaults: NO_DEFAULTS,
		format: () => ({ run: {}, paragraph: {}, bodyPr: {} }),
		run: (command: TextCommand) => {
			runs.push(command)

			return true
		},
		setBodyPr: () => undefined,
		subscribe: () => () => undefined
	} as unknown as TextEditController)

	return {
		editable,
		phone: false,
		selection: new Set(["shape", "text"]),
		t: i18n.t.bind(i18n),
		editor: {
			info: { format, slides: [{ ref, hidden: false }], editable: true } as unknown as OpenInfo,
			render: renderOf(),
			selection,
			session: {} as PresentationSessionApi,
			text,
			command: (_op: DeckOp): Promise<CommandResult> => Promise.resolve({ ok: true, revision: 1, dirty: true })
		}
	} as unknown as PresentationRibbonContext
}

// Beside a stand-in for the slide, in an editor whose deck has the theme `colors` when given.
function mount(runs: TextCommand[], colors?: typeof COLORS): void {
	const group = wordArtGroups(contextOf("pptx", runs))[0]
	const scope =
		colors === undefined
			? null
			: ({ editor: { document: { info: { design: { themes: [{ colors }] } } }, layouts: [] } } as unknown as PresentationEditorScope)

	if (group === undefined) throw new Error("no WordArt group")

	render(
		<PresentationEditorContext value={scope}>
			<div
				data-testid="slide"
				tabIndex={0}
			/>
			{group.content}
		</PresentationEditorContext>
	)
}

// What the last command leaves on the text.
function applied(runs: readonly TextCommand[]): Partial<RunProps> {
	const command = runs.at(-1)
	const { doc } = bodyToDoc({ bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "Title", rPr: { b: true } }] }] })
	const base = EditorState.create({ doc })
	let next = base.apply(base.tr.setSelection(new AllSelection(base.doc)))

	command?.(next, tr => {
		next = next.apply(tr)
	})

	return selectionRunProps(next, NO_DEFAULTS)
}

afterEach(() => {
	cleanup()
})

describe("Shape Format ▸ WordArt Styles", () => {
	it("is offered in a pptx deck being edited, beside Shape Styles; not in ODP or a deck only viewed", () => {
		expect(shapeFormatGroups(contextOf("pptx", [])).map(group => group.id)).toContain("wordArtStyles")
		expect(wordArtGroups(contextOf("odp", []))).toEqual([])
		expect(wordArtGroups(contextOf("pptx", [], false))).toEqual([])
	})

	it("Text effects ▸ Shadow sets an outer shadow on the text", async () => {
		const runs: TextCommand[] = []

		mount(runs)
		fireEvent.click(screen.getByRole("button", { name: "Text effects" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Shadow" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Offset: bottom right" }))

		expect(applied(runs)).toMatchObject({ b: true, effects: { effects: [OUTER_SHADOWS[0]?.effect] } })
	})

	it("Text outline: a weight draws a text-coloured outline; No outline takes it off", async () => {
		const runs: TextCommand[] = []

		mount(runs)
		fireEvent.click(screen.getByRole("button", { name: "Text outline" }))
		fireEvent.click(await screen.findByRole("button", { name: "1 pt" }))

		expect(applied(runs).ln).toEqual({ w: 12_700, fill: { kind: "solid", color: { kind: "scheme", slot: "tx1" } } })

		fireEvent.click(screen.getByRole("button", { name: "Text outline" }))
		fireEvent.click(await screen.findByRole("button", { name: "No outline" }))

		expect(applied(runs).ln).toBe("none")
	})

	it("Text fill ▸ No fill makes the letters transparent", async () => {
		const runs: TextCommand[] = []

		mount(runs)
		fireEvent.click(screen.getByRole("button", { name: "Text fill" }))
		fireEvent.click(await screen.findByRole("button", { name: "No fill" }))

		expect(applied(runs).fill).toBe("none")
	})

	it("Clear WordArt leaves the text's other formatting", async () => {
		const runs: TextCommand[] = []

		mount(runs)
		fireEvent.click(screen.getByRole("button", { name: "WordArt" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Clear WordArt" }))

		expect(applied(runs)).toEqual({ b: true })
	})

	it.each([COLORS, { ...COLORS, background: "1F2937", text: "FFFFFF" }])(
		"shows the gallery's letters on the deck's own background ($background)",
		async colors => {
			mount([], colors)
			fireEvent.click(screen.getByRole("button", { name: "WordArt" }))

			const styles = (await screen.findAllByRole("menuitem")).filter(item => item.textContent === "A")

			expect(styles).toHaveLength(WORDART_PRESETS.length)

			for (const style of styles) {
				const tile = style.firstElementChild as HTMLElement
				const letter = tile.firstElementChild as HTMLElement

				expect(tile.style.backgroundColor.toUpperCase()).toBe(`#${colors.background}`)
				// A gradient letter clips its own background to the text: the tile's is not on the letter.
				expect(tile.style.backgroundClip).toBe("")
				expect(letter.style.backgroundColor).toBe("")
			}
		}
	)

	it.each([
		["WordArt", undefined, "Clear WordArt"],
		["Text effects", "Shadow", "Offset: bottom right"]
	])("gives the slide the focus back after a command (%s)", async (trigger, submenu, item) => {
		mount([])

		const slide = screen.getByTestId("slide")

		slide.focus()
		fireEvent.click(screen.getByRole("button", { name: trigger }))

		if (submenu !== undefined) fireEvent.click(await screen.findByRole("menuitem", { name: submenu }))

		const entry = await screen.findByRole("menuitem", { name: item })

		await act(async () => {
			fireEvent.click(entry)
			await Promise.resolve()
		})
		await waitFor(() => {
			expect(screen.queryByRole("menu")).toBeNull()
			expect(document.activeElement).toBe(slide)
		})
	})

	it("every gallery style resolves against a theme, in scheme colours, with a thumbnail", () => {
		const swatchOf = slotSwatches(themeSwatches(COLORS, false))

		for (const preset of WORDART_PRESETS) {
			const style = wordArtStyle(preset, swatchOf)

			expect(style).toBeDefined()
			expect(wordArtLook(preset, swatchOf)).toBeDefined()

			if (style?.fill.kind === "solid") expect(style.fill.color.kind).toBe("scheme")
			if (style?.fill.kind === "gradient") expect(style.fill.stops.map(stop => stop.color.kind)).toEqual(["scheme", "scheme"])
			if (style?.ln !== undefined && style.ln !== "none") expect(style.ln).toMatchObject({ w: 9525 })
		}

		for (const preset of WORDART_PRESETS) expect(wordArtStyle(preset, () => undefined)).toBeUndefined()
	})

	it("a gradient thumbnail starts from the colour's lighter tone, as the written fill does", () => {
		const swatch = themeSwatches(COLORS, false).find(entry => entry.key === "theme:accent1")

		if (swatch === undefined) throw new Error("no accent1")

		const top = applyMods(swatch.rgb, 1, [
			{ name: "lumMod", value: 40_000 },
			{ name: "lumOff", value: 60_000 }
		]).hex

		expect(top.toLowerCase()).not.toBe("ffffff")
		expect(gradientTextCss(swatch)).toBe(`linear-gradient(#${top}, #${swatch.rgb})`)
	})
})
