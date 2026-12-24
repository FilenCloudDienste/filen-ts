// @vitest-environment happy-dom

import "@/tests/support/officeKeys"
import { afterEach, describe, expect, it } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import i18n from "i18next"
import { slideRef, type DeckOp } from "@filen/office/core/presentation"
import type { CommandResult, OpenInfo, PresentationSessionApi, SlideLayer, SlideRender } from "@filen/office/dom/presentation"
import { createShapeSelection } from "@filen/office/react/presentation"
import { themeSwatches } from "@/features/presentation/components/design/design.logic"
import { shapeFormatGroups } from "@/features/presentation/components/ribbon/shapeFormat"
import {
	BEVELS,
	OUTER_SHADOWS,
	bevelOp,
	draftFill,
	draftLine,
	effectsOp,
	lineAlpha,
	lineOp,
	offersEffect,
	shapeStyle,
	styleOp,
	themeRows,
	withTransparency
} from "@/features/presentation/components/ribbon/shapeFormat.logic"
import type { PresentationRibbonContext } from "@/features/presentation/components/ribbon/tabs"
import { PresentationEditorContext, type PresentationEditorScope } from "@/features/presentation/hooks/usePresentationSession"
import { previewPptxObjects } from "@/locales/en/previewPptx/objects"
import "@/lib/i18n"

// Shape Format: the outline's dashes and arrowheads, Format Shape's gradient fill, the effect presets patched by kind,
// theme colours with their tones (scheme colours in PowerPoint, sRGB in ODP) and the Shape Styles gallery.

i18n.addResourceBundle("en", "preview", previewPptxObjects, true, false)

const ref = slideRef(256)
const COLORS = { background: "FFFFFF", text: "000000", accents: ["4472C4", "ED7D31", "A5A5A5", "FFC000", "5B9BD5", "70AD47"] }

function renderOf(ids: readonly number[], boxes: Readonly<Record<number, object>> = {}): SlideRender {
	const layers = ids.map(
		id =>
			({
				shape: { slide: ref, id },
				role: "shape",
				drawing: {},
				matrix: [1, 0, 0, 1, 0, 0],
				box: { id, xfrm: { x: 0, y: 0, cx: 1000, cy: 1000, rot: 0, flipH: false, flipV: false }, ...boxes[id] }
			}) as unknown as SlideLayer
	)

	return { ref, index: 0, revision: 1, hidden: false, background: {}, layers, notesText: "", animated: false } as unknown as SlideRender
}

function mount(ids: readonly number[], format: "pptx" | "odp" = "pptx", boxes: Readonly<Record<number, object>> = {}): DeckOp[] {
	const selection = createShapeSelection()
	const ops: DeckOp[] = []

	selection.show(ref)
	selection.set([...ids])

	const context: PresentationRibbonContext = {
		editable: true,
		phone: false,
		selection: new Set(["shape"]),
		t: i18n.t.bind(i18n),
		editor: {
			info: { format, slides: [{ ref, hidden: false }], editable: true } as unknown as OpenInfo,
			render: renderOf(ids, boxes),
			selection,
			session: {} as PresentationSessionApi,
			command: (op: DeckOp): Promise<CommandResult> => {
				ops.push(op)

				return Promise.resolve({ ok: true, revision: ops.length, dirty: true })
			}
		}
	}
	const group = shapeFormatGroups(context).find(entry => entry.id === "shapeStyles")

	if (group === undefined) throw new Error("no shapeStyles group")

	// The deck's one theme, which the pickers read their colours from.
	const scope = {
		editor: { layouts: [], document: { info: { design: { themes: [{ name: "Plain", colors: COLORS }] } } } }
	} as unknown as PresentationEditorScope

	render(<PresentationEditorContext value={scope}>{group.content}</PresentationEditorContext>)

	return ops
}

function shapeOps(op: DeckOp | undefined): DeckOp[] {
	return op?.family === "batch" ? [...op.ops] : op === undefined ? [] : [op]
}

afterEach(() => {
	cleanup()
})

describe("Shape Format ▸ Shape outline: dashes and arrows", () => {
	it("a dash pick sends only the dash, for every selected shape in one step", async () => {
		const ops = mount([1, 2])

		fireEvent.click(screen.getByRole("button", { name: "Shape outline" }))
		fireEvent.click(await screen.findByRole("button", { name: "Long dash dot" }))

		expect(shapeOps(ops[0])).toEqual([
			{ family: "shape", kind: "patchLine", target: { slide: ref, id: 1 }, line: { dash: "lgDashDot" } },
			{ family: "shape", kind: "patchLine", target: { slide: ref, id: 2 }, line: { dash: "lgDashDot" } }
		])
	})

	it("an arrow preset sends both ends", async () => {
		const ops = mount([1])

		fireEvent.click(screen.getByRole("button", { name: "Shape outline" }))
		fireEvent.click(await screen.findByRole("button", { name: "Oval – Triangle" }))

		expect(shapeOps(ops[0])).toEqual([
			{
				family: "shape",
				kind: "patchLine",
				target: { slide: ref, id: 1 },
				line: { head: { type: "oval", w: "med", len: "med" }, tail: { type: "triangle", w: "med", len: "med" } }
			}
		])
	})
})

describe("Format Shape dialog", () => {
	it("a gradient fill with its transparency is set on the selected shapes", async () => {
		const ops = mount([1])

		fireEvent.click(screen.getByRole("button", { name: "Shape fill" }))
		fireEvent.click(await screen.findByRole("button", { name: "More fill options…" }))
		fireEvent.click(await screen.findByRole("radio", { name: "Gradient" }))
		fireEvent.change(screen.getByLabelText("Transparency (%)"), { target: { value: "25" } })
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))

		const [op] = shapeOps(ops[0])

		expect(op).toMatchObject({
			family: "shape",
			kind: "setProps",
			target: { slide: ref, id: 1 },
			props: {
				fill: {
					kind: "gradient",
					stops: [
						{ pos: 0, color: { mods: [{ name: "alpha", value: 75_000 }] } },
						{ pos: 100_000, color: { mods: [{ name: "alpha", value: 75_000 }] } }
					],
					linear: { angle: 5_400_000, scaled: false }
				}
			}
		})
	})
})

describe("Format Shape dialog: what it keeps", () => {
	it("the line tab sends only the fields changed, keeping each shape's dash and arrowheads", async () => {
		const ops = mount([1])

		fireEvent.click(screen.getByRole("button", { name: "Shape outline" }))
		fireEvent.click(await screen.findByRole("button", { name: "More line options…" }))

		const apply = await screen.findByRole("button", { name: "Apply" })

		expect((apply as HTMLButtonElement).disabled).toBe(true)

		fireEvent.change(screen.getByLabelText("Width (pt)"), { target: { value: "3" } })
		fireEvent.click(apply)

		expect(shapeOps(ops[0])).toEqual([{ family: "shape", kind: "patchLine", target: { slide: ref, id: 1 }, line: { w: 38_100 } }])
	})

	it("the fill tab sets nothing until the fill is changed", async () => {
		const ops = mount([1])

		fireEvent.click(screen.getByRole("button", { name: "Shape fill" }))
		fireEvent.click(await screen.findByRole("button", { name: "More fill options…" }))

		const apply = await screen.findByRole("button", { name: "Apply" })

		expect((apply as HTMLButtonElement).disabled).toBe(true)
		fireEvent.click(apply)
		expect(ops).toEqual([])
	})

	it("ODP: the fill tab offers no pattern fill", async () => {
		mount([1], "odp")

		fireEvent.click(screen.getByRole("button", { name: "Shape fill" }))
		fireEvent.click(await screen.findByRole("button", { name: "More fill options…" }))

		expect(await screen.findByRole("radio", { name: "Gradient" })).toBeTruthy()
		expect(screen.queryByRole("radio", { name: "Pattern" })).toBeNull()
	})

	for (const [format, inner] of [
		["pptx", true],
		["odp", false]
	] as const)
		it(`${format}: the shadow menu ${inner ? "offers" : "leaves out"} inner shadows, and the other effect menus${inner ? "" : " too"}`, async () => {
			mount([1], format)

			fireEvent.click(screen.getByRole("button", { name: "Shape effects" }))
			fireEvent.click(await screen.findByRole("menuitem", { name: "Shadow" }))

			expect(await screen.findByRole("menuitem", { name: "Offset: bottom right" })).toBeTruthy()
			expect(screen.queryByRole("menuitem", { name: "Inside: center" }) !== null).toBe(inner)
			expect(screen.queryByRole("menuitem", { name: "Glow" }) !== null).toBe(inner)
			expect(screen.queryByRole("menuitem", { name: "Bevel" }) !== null).toBe(inner)
		})

	it("a bevel pick sets each shape's top bevel in one step; No bevel takes it off", async () => {
		const ops = mount([1, 2], "pptx")

		fireEvent.click(screen.getByRole("button", { name: "Shape effects" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Bevel" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Cool slant" }))

		expect(ops.at(-1)).toEqual(bevelOp(ref, [1, 2], "coolSlant"))
		expect(BEVELS).toHaveLength(12)
		expect(bevelOp(ref, [3], "circle")).toEqual({
			family: "shape",
			kind: "setProps",
			target: { slide: ref, id: 3 },
			props: { bevel: { prst: "circle", w: 76_200, h: 76_200 } }
		})
		expect(bevelOp(ref, [3], undefined)).toMatchObject({ props: { bevel: "none" } })
	})
})

describe("shape format values", () => {
	it("theme tones are scheme colours with lumMod/lumOff in PowerPoint and resolved sRGB in ODP", () => {
		const pptx = themeRows(themeSwatches(COLORS, false), false)
		const odp = themeRows(themeSwatches(COLORS, true), true)
		const accent = pptx[1]?.find(swatch => swatch.key.startsWith("theme:accent1"))

		expect(pptx).toHaveLength(6)
		expect(accent?.model).toEqual({
			kind: "scheme",
			slot: "accent1",
			mods: [
				{ name: "lumMod", value: 20_000 },
				{ name: "lumOff", value: 80_000 }
			]
		})
		expect(odp[1]?.find(swatch => swatch.key.startsWith("theme:accent1"))?.model).toEqual({ kind: "srgb", rgb: accent?.rgb })
		// White offers only darker tones, black only lighter ones.
		expect(pptx[1]?.[0]?.label.tone).toEqual({ lighter: false, percent: 5 })
		expect(pptx[1]?.[1]?.label.tone).toEqual({ lighter: true, percent: 50 })
	})

	it("transparency replaces an alpha and opaque takes it off", () => {
		const color = { kind: "srgb", rgb: "FF0000", mods: [{ name: "alpha", value: 10_000 }] } as const

		expect(withTransparency(color, 40)).toEqual({ kind: "srgb", rgb: "FF0000", mods: [{ name: "alpha", value: 60_000 }] })
		expect(withTransparency(color, 0)).toEqual({ kind: "srgb", rgb: "FF0000" })
	})

	it("drafts: a picture fill waits for its picture; no line is none", () => {
		const black = { kind: "srgb", rgb: "000000" } as const
		const base = { color: black, from: black, to: black, direction: "down", pattern: "pct25", foreground: black, back: black } as const

		expect(draftFill({ ...base, kind: "picture", transparency: 0, picture: false })).toBeUndefined()
		expect(draftFill({ ...base, kind: "picture", transparency: 0, picture: true })).toEqual({
			kind: "picture",
			stretch: { l: 0, t: 0, r: 0, b: 0 }
		})
		const line = { kind: "solid", color: black, transparency: 0, width: 2.25, dash: "dash", head: "none", tail: "oval" } as const

		expect(draftLine({ ...line, kind: "none" }, new Set())).toBe("none")
		expect(draftLine(line, new Set())).toBeUndefined()
		expect(draftLine(line, new Set(["color", "width", "dash", "head", "tail"]))).toEqual({
			w: 28_575,
			fill: { kind: "solid", color: black },
			dash: "dash",
			head: { type: "none", w: "med", len: "med" },
			tail: { type: "oval", w: "med", len: "med" }
		})
		expect(draftLine(line, new Set(["width"]))).toEqual({ w: 28_575 })
	})

	it("a transparency alone sets each shape's own line colour's alpha; with a colour it goes on that colour", () => {
		const black = { kind: "srgb", rgb: "000000" } as const
		const line = { kind: "solid", color: black, transparency: 50, width: 1, dash: "solid", head: "none", tail: "none" } as const

		expect(draftLine(line, new Set(["transparency"]))).toEqual({})
		expect(lineAlpha(line, new Set(["transparency"]))).toBe(50_000)
		expect(lineAlpha(line, new Set(["transparency", "color"]))).toBeUndefined()
		expect(lineAlpha(line, new Set(["width"]))).toBeUndefined()
		expect(draftLine(line, new Set(["transparency", "color"]))).toEqual({
			fill: { kind: "solid", color: { ...black, mods: [{ name: "alpha", value: 50_000 }] } }
		})
		expect(lineOp(ref, [3], {}, 50_000)).toEqual({
			family: "shape",
			kind: "patchLine",
			target: { slide: ref, id: 3 },
			line: {},
			alpha: 50_000
		})
		expect(lineOp(ref, [3], { w: 12_700 })).toEqual({
			family: "shape",
			kind: "patchLine",
			target: { slide: ref, id: 3 },
			line: { w: 12_700 }
		})
	})

	it("an effect pick replaces its kinds only; none takes them off", () => {
		const shadow = OUTER_SHADOWS[0]?.effect

		expect(effectsOp(ref, [3], "shadow", shadow)).toEqual({
			family: "shape",
			kind: "patchEffects",
			target: { slide: ref, id: 3 },
			kinds: ["outerShdw", "innerShdw", "prstShdw"],
			effects: [shadow]
		})
		expect(effectsOp(ref, [3], "glow", undefined)).toMatchObject({ kinds: ["glow"], effects: [] })
	})

	it("ODP offers only the shadow menu (one outer shadow is what its graphic style holds)", () => {
		expect((["shadow", "glow", "softEdge", "reflection"] as const).filter(family => offersEffect(family, true))).toEqual(["shadow"])
		expect((["shadow", "glow", "softEdge", "reflection"] as const).every(family => offersEffect(family, false))).toBe(true)
	})

	it("a shape style writes theme colours: a colored fill with a darker outline, an intense gradient with a shadow", () => {
		const [background, , accent] = themeSwatches(COLORS, false)

		if (background === undefined || accent === undefined) throw new Error("no theme")

		expect(shapeStyle("fill", accent, background, false)).toEqual({
			fill: { kind: "solid", color: { kind: "scheme", slot: "accent1" } },
			ln: {
				w: 12_700,
				fill: { kind: "solid", color: { kind: "scheme", slot: "accent1", mods: [{ name: "lumMod", value: 50_000 }] } }
			},
			effects: { effects: [] }
		})
		expect(shapeStyle("intense", accent, background, false)).toMatchObject({
			fill: { kind: "gradient", stops: [{ pos: 0 }, { pos: 100_000, color: { kind: "scheme", slot: "accent1" } }] },
			ln: "none",
			effects: { effects: [{ kind: "outerShdw" }] }
		})
		expect(shapeStyle("intense", accent, background, true)).toMatchObject({
			fill: { kind: "gradient", rotWithShape: true },
			effects: { effects: [{ kind: "outerShdw", algn: "tl", rotWithShape: false }] }
		})
	})
})

describe("Shape Format ▸ Shape Styles", () => {
	const shape = { id: 1, body: "shape" } as const
	const connector = { id: 2, line: true } as const
	const scheme = (slot: string) => ({ kind: "scheme", slot })

	function picked(
		variant: Parameters<typeof styleOp>[2],
		shapes: Parameters<typeof styleOp>[1],
		key = "theme:accent1",
		odp = false
	): DeckOp[] {
		const swatches = themeSwatches(COLORS, odp)
		const [background, text] = swatches
		const color = swatches.find(swatch => swatch.key === key)

		if (background === undefined || text === undefined || color === undefined) throw new Error("no theme")

		return shapeOps(styleOp(ref, shapes, variant, color, { background, text }, odp))
	}

	const textColor = (...of: Parameters<typeof picked>): unknown =>
		picked(...of).flatMap(op => (op.kind === "setStyleColor" ? [op.color] : []))[0]

	for (const variant of ["outline", "fill", "light", "intense"] as const)
		it(`${variant}: a line gets the colour and the effects, never a fill or no line, in the shapes' step`, () => {
			const ops = picked(variant, [shape, connector])
			const line = { slide: ref, id: 2 }

			expect(ops.filter(op => "target" in op && op.target.id === 2)).toEqual([
				{
					family: "shape",
					kind: "patchLine",
					target: line,
					line: { w: 12_700, fill: { kind: "solid", color: scheme("accent1") } }
				},
				{
					family: "shape",
					kind: "setProps",
					target: line,
					props: { effects: { effects: variant === "intense" ? [OUTER_SHADOWS[0]?.effect] : [] } }
				}
			])
			expect(ops[0]).toMatchObject({
				kind: "setProps",
				target: { id: 1 },
				props: { fill: { kind: variant === "intense" ? "gradient" : "solid" } }
			})
		})

	it("sets the text colour that reads on the fill, through any colour map", () => {
		expect(textColor("outline", [shape])).toEqual(scheme("tx1"))
		expect(textColor("light", [shape])).toEqual(scheme("dk1"))
		expect(textColor("fill", [shape])).toEqual(scheme("lt1"))
		expect(textColor("intense", [shape])).toEqual(scheme("lt1"))
		// The text colour as the fill takes its own pair.
		expect(textColor("fill", [shape], "theme:tx1")).toEqual(scheme("bg1"))
		expect(textColor("intense", [shape], "theme:tx1")).toEqual(scheme("bg1"))
		expect(textColor("light", [shape], "theme:tx1")).toEqual(scheme("dk1"))
	})

	it("ODP: writes the text colour as sRGB over the colours the styles set", () => {
		expect(picked("outline", [shape], "theme:accent1", true).at(-1)).toEqual({
			family: "text",
			kind: "setStyleColor",
			target: { slide: ref, id: 1 },
			color: { kind: "srgb", rgb: "000000" },
			replaces: ["FFFFFF", "000000", "FFFFFF", "000000"]
		})
		expect(textColor("fill", [shape], "theme:accent1", true)).toEqual({ kind: "srgb", rgb: "FFFFFF" })
	})

	it("leaves a placeholder's text colour, which its style does not set", () => {
		expect(picked("outline", [{ id: 3, body: "placeholder" }]).map(op => op.kind)).toEqual(["setProps"])
	})

	it("a pick on a box and a connector is one step, and focus goes back to the slide", async () => {
		const ops = mount([1, 2], "pptx", { 1: { body: "shape" }, 2: { line: true } })
		const canvas = document.createElement("div")

		canvas.tabIndex = 0
		document.body.append(canvas)
		canvas.focus()
		fireEvent.click(screen.getByRole("button", { name: "Shape style gallery" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: /^Intense.*Accent 1$/u }))

		expect(ops).toHaveLength(1)
		expect(shapeOps(ops[0]).map(op => [op.kind, "target" in op ? op.target.id : undefined])).toEqual([
			["setProps", 1],
			["setStyleColor", 1],
			["patchLine", 2],
			["setProps", 2]
		])
		await waitFor(() => {
			expect(screen.queryByRole("menu")).toBeNull()
		})
		await act(() => Promise.resolve())
		expect(document.activeElement).toBe(canvas)
		canvas.remove()
	})
})
