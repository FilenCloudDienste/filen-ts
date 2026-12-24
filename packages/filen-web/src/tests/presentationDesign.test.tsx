// @vitest-environment happy-dom

import "@/tests/support/officeKeys"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import i18n from "i18next"
import {
	DEFAULT_THEME_COLORS,
	slideRef,
	type DeckOp,
	type DesignThemeInfo,
	type PresentationDesignInfo
} from "@filen/office/core/presentation"
import { FILEN_THEMES } from "@filen/office/core/templates"
import type { CommandResult, OpenInfo, SlideLayer, SlideRender } from "@filen/office/dom/presentation"
import { createShapeSelection } from "@filen/office/react/presentation"
import { OfficeRibbon } from "@/features/office/components/ribbon/officeRibbon"
import {
	defaultScale,
	deckThemePreview,
	emuToUnit,
	galleryPreview,
	previewFont,
	unitToEmu,
	validSlideLength
} from "@/features/presentation/components/design/design.logic"
import { designGroups } from "@/features/presentation/components/ribbon/design"
import { RibbonDialogsHost } from "@/features/presentation/components/ribbon/ribbonDialogs"
import { tableGroups } from "@/features/presentation/components/ribbon/table"
import type { PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import { PresentationEditorContext, type PresentationEditorScope } from "@/features/presentation/hooks/usePresentationSession"
import { previewPptxObjects } from "@/locales/en/previewPptx/objects"
import "@/lib/i18n"

// The Design tab against a fake editor: the theme gallery (the presentation's own themes, Filen's eight, all slides or
// the selected ones), the variants of the current Filen theme, Slide Size and Format Background, each sending its op.

i18n.addResourceBundle("en", "preview", previewPptxObjects, true, false)

// The ribbon's width: room for every group, unless a test leaves none (every group under More commands).
const size = vi.hoisted(() => ({ width: 2000 }))

vi.mock("@/lib/useElementSize", () => ({ useElementSize: () => ({ width: size.width, height: 40 }) }))

const SLIDES = [0, 1, 2].map(n => ({ ref: slideRef(256 + n), hidden: false }))
const MASTER = slideRef(1)
const LAYOUT = slideRef(2)
// A Filen theme carries the layout names in the UI language, as the new slide layouts are named.
const LAYOUT_NAMES = {
	title: "Title Slide",
	obj: "Title and Content",
	secHead: "Section Header",
	twoObj: "Two Content",
	twoTxTwoObj: "Comparison",
	titleOnly: "Title Only",
	blank: "Blank",
	objTx: "Content with Caption",
	picTx: "Picture with Caption",
	vertTx: "Title and Vertical Text",
	vertTitleAndTx: "Vertical Title and Text"
}
const DESIGN_THEME: DesignThemeInfo = {
	master: MASTER,
	key: "/ppt/slideMasters/slideMaster1.xml",
	name: "Filen filen 1",
	gallery: { id: "filen", variant: 0 },
	colors: { background: "FFFFFF", text: "000000", accents: ["2563EB", "F97316", "6B7280"] },
	fonts: { major: "Calibri Light", minor: "Calibri" }
}
const DESIGN: PresentationDesignInfo = { themes: [DESIGN_THEME] }

function mount(
	format: "pptx" | "odp" = "pptx",
	hosted = false,
	options: {
		readonly hidesGraphics?: boolean
		readonly design?: PresentationDesignInfo
		readonly unit?: "cm" | "in"
		readonly refuseScaled?: boolean
	} = {}
): { readonly ops: DeckOp[]; readonly hideRibbon: () => void } {
	const ops: DeckOp[] = []
	const info = {
		format,
		slides: SLIDES,
		size: { cx: 12_192_000, cy: 6_858_000 },
		layouts: [{ ref: LAYOUT, master: MASTER, type: "obj" }],
		editable: true,
		design: options.design ?? DESIGN
	} as unknown as OpenInfo
	const current = SLIDES[1]?.ref
	const renders = new Map(
		current === undefined || options.hidesGraphics !== true ? [] : [[current, { ref: current, hidesMasterShapes: true }]]
	)

	vi.spyOn(navigator, "language", "get").mockReturnValue(options.unit === "cm" ? "de-DE" : "en-US")
	const scope = {
		editor: {
			store: {},
			session: {},
			info,
			editable: true,
			current: 1,
			currentRef: SLIDES[1]?.ref,
			currentLayout: LAYOUT,
			layouts: info.layouts,
			selection: [SLIDES[1]?.ref],
			document: { slides: SLIDES, info, renders },
			command: (op: DeckOp) => {
				ops.push(op)

				if (options.refuseScaled === true && op.family === "design" && op.kind === "setSize" && op.scale !== "none")
					return Promise.resolve({ ok: false, refusal: "locked" } as CommandResult)

				return Promise.resolve({ ok: true, revision: ops.length, dirty: true } as CommandResult)
			}
		},
		view: {}
	} as unknown as PresentationEditorScope

	const view = (ribbon: boolean) => (
		<PresentationEditorContext value={scope}>
			{hosted ? <RibbonDialogsHost editor={scope.editor as never} /> : null}
			{ribbon ? (
				<OfficeRibbon
					label="Ribbon"
					commandsLabel="Commands"
					tabs={[{ id: "design", label: "Design" }]}
					tab="design"
					onTab={() => undefined}
					file={null}
					groups={designGroups({
						editable: true,
						phone: false,
						selection: new Set(),
						t: i18n.t.bind(i18n),
						editor: scope.editor as never
					})}
				/>
			) : null}
		</PresentationEditorContext>
	)
	const rendered = render(view(true))

	return {
		ops,
		hideRibbon: () => {
			rendered.rerender(view(false))
		}
	}
}

afterEach(() => {
	cleanup()
	size.width = 2000
})

async function openThemes(): Promise<HTMLElement> {
	await act(async () => {
		fireEvent.click(screen.getByRole("button", { name: "Themes" }))
		await Promise.resolve()
	})

	return screen.findByRole("menu")
}

describe("Design tab", () => {
	it("lists the presentation's own theme and Filen's eight, and applies one to every slide", async () => {
		const { ops } = mount()
		const menu = await openThemes()

		expect(within(menu).getByText("In this presentation")).toBeTruthy()
		expect(within(menu).getByRole("menuitem", { name: "Filen, variant 1" })).toBeTruthy()
		const gallery = within(menu).getAllByRole("group", { name: "Filen themes" })[0]

		if (gallery === undefined) throw new Error("no Filen themes")

		expect(
			within(gallery)
				.getAllByRole("menuitem")
				.map(item => item.getAttribute("aria-label"))
		).toEqual(["Filen", "Slate", "Harbor", "Ember", "Meadow", "Ledger", "Studio", "Typewriter"])

		fireEvent.click(within(menu).getByRole("menuitem", { name: "Slate" }))

		expect(ops).toEqual([
			{
				family: "design",
				kind: "setTheme",
				theme: { kind: "gallery", id: "slate", variant: 0, layoutNames: LAYOUT_NAMES },
				slides: SLIDES.map(slide => slide.ref)
			}
		])
	})

	it("applies a theme to the selected slides only when asked", async () => {
		const { ops } = mount()
		const menu = await openThemes()

		fireEvent.click(within(menu).getByRole("menuitemcheckbox", { name: "Apply to selected slides only" }))
		fireEvent.click(within(menu).getByRole("menuitem", { name: "Ledger" }))

		expect(ops[0]).toMatchObject({ theme: { kind: "gallery", id: "ledger" }, slides: [SLIDES[1]?.ref] })
	})

	it("applies a Filen theme and switches its variant in an OpenDocument presentation", async () => {
		const { ops } = mount("odp", false, {
			design: { themes: [{ master: MASTER, key: "/styles.xml#Filen-slate-1", gallery: { id: "slate", variant: 0 } }] }
		})
		const menu = await openThemes()
		const slate = within(menu).getByRole("menuitem", { name: "Slate" })

		expect(slate.getAttribute("aria-disabled")).toBeNull()
		fireEvent.click(slate)
		fireEvent.click(within(screen.getByRole("group", { name: "Variants" })).getByRole("button", { name: "Variant 2" }))

		expect(ops).toEqual([
			{
				family: "design",
				kind: "setTheme",
				theme: { kind: "gallery", id: "slate", variant: 0, layoutNames: LAYOUT_NAMES },
				slides: SLIDES.map(slide => slide.ref)
			},
			{ family: "design", kind: "setVariant", master: MASTER, variant: 1 }
		])
	})

	it("recolours the current theme with a Filen palette, and offers the theme's own colours back once customised", async () => {
		const { ops } = mount()

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Colors" }))
			await Promise.resolve()
		})

		expect(screen.queryByRole("menuitem", { name: "Reset Theme Colors" })).toBeNull()
		fireEvent.click(await screen.findByRole("menuitem", { name: "Slate, variant 2" }))

		const slate = FILEN_THEMES.find(theme => theme.id === "slate")

		expect(ops).toEqual([
			{
				family: "design",
				kind: "setThemeScheme",
				master: MASTER,
				colors: { name: "Slate, variant 2", colors: slate?.variants[1].colors }
			}
		])
		cleanup()

		const custom = mount("pptx", false, {
			design: { themes: [{ ...DESIGN_THEME, custom: { colors: "Mine" } }] }
		})

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Colors" }))
			await Promise.resolve()
		})
		fireEvent.click(await screen.findByRole("menuitem", { name: "Reset Theme Colors" }))
		expect(custom.ops).toEqual([{ family: "design", kind: "setThemeScheme", master: MASTER, colors: "theme" }])
	})

	it("sets each theme colour and the scheme's name through Customize Colors", async () => {
		const theme = FILEN_THEMES[0]

		if (theme === undefined) throw new Error("no Filen theme")

		const scheme = theme.variants[0].colors
		const { ops } = mount("pptx", true, { design: { themes: [{ ...DESIGN_THEME, scheme }] } })

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Colors" }))
			await Promise.resolve()
		})
		fireEvent.click(await screen.findByRole("menuitem", { name: "Customize Colors…" }))

		const dialog = await screen.findByRole("dialog", { name: "Customize theme colors" })

		fireEvent.change(within(dialog).getByLabelText("Accent 1"), { target: { value: "#c00000" } })
		fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Brand" } })
		fireEvent.click(within(dialog).getByRole("button", { name: "Save" }))

		await waitFor(() => {
			expect(ops).toEqual([
				{
					family: "design",
					kind: "setThemeScheme",
					master: MASTER,
					colors: { name: "Brand", colors: { ...scheme, accent1: "C00000" } }
				}
			])
		})
	})

	it("starts a slot the theme lacks as the default theme's colour, not black", async () => {
		const theme = FILEN_THEMES[0]

		if (theme === undefined) throw new Error("no Filen theme")

		const scheme = Object.fromEntries(Object.entries(theme.variants[0].colors).filter(([slot]) => slot !== "lt1"))
		const { ops } = mount("pptx", true, { design: { themes: [{ ...DESIGN_THEME, scheme }] } })

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Colors" }))
			await Promise.resolve()
		})
		fireEvent.click(await screen.findByRole("menuitem", { name: "Customize Colors…" }))

		const dialog = await screen.findByRole("dialog", { name: "Customize theme colors" })

		fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Brand" } })
		fireEvent.click(within(dialog).getByRole("button", { name: "Save" }))

		await waitFor(() => {
			expect(ops).toEqual([
				{
					family: "design",
					kind: "setThemeScheme",
					master: MASTER,
					colors: { name: "Brand", colors: { ...scheme, lt1: DEFAULT_THEME_COLORS.lt1 } }
				}
			])
		})
	})

	it("sets the theme's heading and body fonts from a pair or Customize Fonts", async () => {
		const { ops } = mount("pptx", true)

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Fonts" }))
			await Promise.resolve()
		})
		fireEvent.click(await screen.findByRole("menuitem", { name: "Cambria / Calibri" }))

		expect(ops).toEqual([
			{
				family: "design",
				kind: "setThemeScheme",
				master: MASTER,
				fonts: { name: "Cambria / Calibri", major: "Cambria", minor: "Calibri" }
			}
		])

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Fonts" }))
			await Promise.resolve()
		})
		fireEvent.click(await screen.findByRole("menuitem", { name: "Customize Fonts…" }))

		const dialog = await screen.findByRole("dialog", { name: "Customize theme fonts" })

		fireEvent.click(within(dialog).getByRole("button", { name: "Save" }))

		await waitFor(() => {
			expect(ops[1]).toEqual({
				family: "design",
				kind: "setThemeScheme",
				master: MASTER,
				fonts: { name: "Custom 1", major: "Calibri Light", minor: "Calibri" }
			})
		})
	})

	it.each([
		["Colors", "Slate, variant 1"],
		["Fonts", /./]
	])("gives focus back to the slide after a pick from the theme's %s", async (trigger, item) => {
		const { ops } = mount("pptx", true)
		const canvas = document.createElement("div")

		canvas.tabIndex = 0
		document.body.append(canvas)

		try {
			canvas.focus()
			fireEvent.click(screen.getByRole("button", { name: trigger }))

			const menu = await screen.findByRole("menu")
			const first = within(menu).getAllByRole("menuitem", { name: item })[0]

			if (first === undefined) throw new Error("no item")

			fireEvent.click(first)
			expect(ops).toHaveLength(1)
			await waitFor(() => {
				expect(screen.queryByRole("menu")).toBeNull()
			})
			await act(() => Promise.resolve())
			expect(document.activeElement).toBe(canvas)

			// Customize: the dialog keeps the focus it takes.
			fireEvent.click(screen.getByRole("button", { name: trigger }))
			fireEvent.click(await screen.findByRole("menuitem", { name: /^Customize/ }))

			const dialog = await screen.findByRole("dialog")

			await waitFor(() => {
				expect(screen.queryByRole("menu")).toBeNull()
				expect(dialog.contains(document.activeElement)).toBe(true)
			})
		} finally {
			canvas.remove()
		}
	})

	it("offers no theme colours or fonts in an OpenDocument presentation", () => {
		mount("odp")

		expect(screen.queryByRole("button", { name: "Colors" })).toBeNull()
		expect(screen.queryByRole("button", { name: "Fonts" })).toBeNull()
	})

	it("says why a scaled size change was refused and stays open for Don't scale", async () => {
		const { ops } = mount("pptx", false, { refuseScaled: true })

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Slide size" }))
			await Promise.resolve()
		})
		fireEvent.click(await screen.findByRole("menuitem", { name: "Standard (4:3)" }))

		const dialog = await screen.findByRole("dialog", { name: "Slide size" })

		fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))
		expect(await within(dialog).findByText(/can't be moved or scaled here/u)).toBeTruthy()

		fireEvent.click(within(dialog).getByRole("radio", { name: /Don't scale/u }))
		expect(within(dialog).queryByText(/can't be moved or scaled here/u)).toBeNull()
		fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))
		await waitFor(() => {
			expect(ops.at(-1)).toMatchObject({ kind: "setSize", scale: "none" })
		})
	})

	it("keeps why the variants are off reachable: the swatches stay hoverable while disabled", () => {
		mount("pptx", false, { design: { themes: [{ master: MASTER, key: "k", name: "Office" }] } })

		const variant = within(screen.getByRole("group", { name: "Variants" })).getByRole("button", { name: "Variant 1" })

		expect(variant.getAttribute("aria-disabled")).toBe("true")
		expect(variant.hasAttribute("disabled")).toBe(false)
	})

	it("switches the current slide's master to another variant", () => {
		const { ops } = mount()
		const variants = screen.getByRole("group", { name: "Variants" })

		expect(within(variants).getByRole("button", { name: "Variant 1" }).getAttribute("aria-pressed")).toBe("true")
		fireEvent.click(within(variants).getByRole("button", { name: "Variant 3" }))

		expect(ops).toEqual([{ family: "design", kind: "setVariant", master: MASTER, variant: 2 }])
	})

	it("sets a 4:3 slide size with the content fitted, through the dialog the preset opens", async () => {
		const { ops } = mount()

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Slide size" }))
			await Promise.resolve()
		})
		fireEvent.click(await screen.findByRole("menuitem", { name: "Standard (4:3)" }))

		const dialog = await screen.findByRole("dialog", { name: "Slide size" })

		expect(
			within(dialog)
				.getByRole("radio", { name: /Ensure fit/u })
				.getAttribute("aria-checked")
		).toBe("true")
		fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))

		await waitFor(() => {
			expect(ops).toEqual([
				{ family: "design", kind: "setSize", cx: 9_144_000, cy: 6_858_000, type: "screen4x3", scale: "ensureFit" }
			])
		})
	})

	it("formats the selected slides' background with a theme color, applies it to all, and resets it", async () => {
		const { ops } = mount()
		const open = async (): Promise<HTMLElement> => {
			fireEvent.click(screen.getByRole("button", { name: "Format background" }))

			return screen.findByRole("dialog", { name: "Format background" })
		}

		let dialog = await open()

		fireEvent.click(within(dialog).getByRole("button", { name: "Color: Background 1" }))
		fireEvent.click(await screen.findByRole("button", { name: "Accent 1" }))
		fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))
		await waitFor(() => {
			expect(ops[0]).toEqual({
				family: "design",
				kind: "setBackground",
				slides: [SLIDES[1]?.ref],
				background: { kind: "fill", fill: { kind: "solid", color: { kind: "scheme", slot: "accent1" } } }
			})
		})

		dialog = await open()
		fireEvent.click(within(dialog).getByRole("button", { name: "Apply to all" }))
		await waitFor(() => {
			expect(ops[1]).toMatchObject({ slides: SLIDES.map(slide => slide.ref) })
		})
		expect(ops[1]).not.toHaveProperty("hideGraphics")

		dialog = await open()
		fireEvent.click(within(dialog).getByRole("button", { name: "Reset background" }))
		await waitFor(() => {
			expect(ops[2]).toEqual({ family: "design", kind: "setBackground", slides: [SLIDES[1]?.ref], background: undefined })
		})
	})

	it("starts from the slide's hidden background graphics and sends the switch only once changed", async () => {
		const { ops } = mount("pptx", false, { hidesGraphics: true })

		fireEvent.click(screen.getByRole("button", { name: "Format background" }))

		let dialog = await screen.findByRole("dialog", { name: "Format background" })
		const graphics = within(dialog).getByRole("switch", { name: "Hide background graphics" })

		expect(graphics.getAttribute("aria-checked")).toBe("true")
		fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))
		await waitFor(() => {
			expect(ops).toHaveLength(1)
		})
		expect(ops[0]).not.toHaveProperty("hideGraphics")

		fireEvent.click(screen.getByRole("button", { name: "Format background" }))
		dialog = await screen.findByRole("dialog", { name: "Format background" })
		fireEvent.click(within(dialog).getByText("Hide background graphics"))
		expect(within(dialog).getByRole("switch", { name: "Hide background graphics" }).getAttribute("aria-checked")).toBe("false")
		fireEvent.click(within(dialog).getByRole("button", { name: "Reset background" }))
		await waitFor(() => {
			expect(ops[1]).toMatchObject({ background: undefined, hideGraphics: false })
		})
	})

	it("keeps each slide's own background when only the graphics switch changed", async () => {
		const { ops } = mount()

		for (const [index, name] of ["Apply", "Apply to all"].entries()) {
			fireEvent.click(screen.getByRole("button", { name: "Format background" }))

			const dialog = await screen.findByRole("dialog", { name: "Format background" })

			fireEvent.click(within(dialog).getByText("Hide background graphics"))
			fireEvent.click(within(dialog).getByRole("button", { name }))
			await waitFor(() => {
				expect(ops).toHaveLength(index + 1)
			})
			expect(ops[index]).toEqual({
				family: "design",
				kind: "setBackground",
				slides: index === 0 ? [SLIDES[1]?.ref] : SLIDES.map(slide => slide.ref),
				background: undefined,
				hideGraphics: true,
				keepBackground: true
			})
			await waitFor(() => {
				expect(screen.queryByRole("dialog", { name: "Format background" })).toBeNull()
			})
		}
	})

	it.each<[string, (dialog: HTMLElement) => Promise<void> | void]>([
		[
			"the fill kind's label",
			dialog => {
				fireEvent.click(within(dialog).getByText("Solid"))
			}
		],
		[
			"the fill kind's button",
			dialog => {
				fireEvent.click(within(dialog).getByRole("radio", { name: "Solid" }))
			}
		],
		[
			"the same swatch",
			async dialog => {
				fireEvent.click(within(dialog).getByRole("button", { name: "Color: Background 1" }))
				fireEvent.click(await screen.findByRole("button", { name: "Background 1" }))
			}
		],
		[
			"the system color picker",
			dialog => {
				fireEvent.click(within(dialog).getByLabelText("Color: More colors"))
			}
		]
	])("applies the shown fill with the switch once %s was clicked, though it changed nothing", async (_, touch) => {
		const { ops } = mount()

		fireEvent.click(screen.getByRole("button", { name: "Format background" }))

		const dialog = await screen.findByRole("dialog", { name: "Format background" })

		await touch(dialog)
		fireEvent.click(within(dialog).getByText("Hide background graphics"))
		fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))
		await waitFor(() => {
			expect(ops).toEqual([
				{
					family: "design",
					kind: "setBackground",
					slides: [SLIDES[1]?.ref],
					background: { kind: "fill", fill: { kind: "solid", color: { kind: "scheme", slot: "bg1" } } },
					hideGraphics: true
				}
			])
		})
	})

	it("names the theme's colors and writes sRGB in an OpenDocument presentation", async () => {
		const { ops } = mount("odp")

		fireEvent.click(screen.getByRole("button", { name: "Format background" }))

		const dialog = await screen.findByRole("dialog", { name: "Format background" })

		fireEvent.click(within(dialog).getByRole("button", { name: "Color: Background 1" }))
		fireEvent.click(await screen.findByRole("button", { name: "Accent 2" }))
		fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))
		await waitFor(() => {
			expect(ops[0]).toMatchObject({ background: { kind: "fill", fill: { kind: "solid", color: { kind: "srgb", rgb: "F97316" } } } })
		})
	})

	it("applies a preset's exact size in centimetres, centring the content on a larger slide", async () => {
		const { ops } = mount("pptx", false, {
			unit: "cm",
			design: DESIGN
		})

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Slide size" }))
			await Promise.resolve()
		})
		fireEvent.click(await screen.findByRole("menuitem", { name: "A4 paper" }))

		const dialog = await screen.findByRole("dialog", { name: "Slide size" })
		const width = within(dialog).getByRole("textbox", { name: "Width (cm)" })

		expect((width as HTMLInputElement).value).toBe("27.52")
		fireEvent.change(width, { target: { value: "33,87" } })
		fireEvent.change(within(dialog).getByRole("textbox", { name: "Height (cm)" }), { target: { value: "19.05" } })
		expect(within(dialog).getByRole("combobox", { name: "Size" }).textContent).toContain("Widescreen")
		expect(
			within(dialog)
				.getByRole("radio", { name: /Don't scale/u })
				.getAttribute("aria-checked")
		).toBe("true")

		fireEvent.change(width, { target: { value: "40" } })
		expect(
			within(dialog)
				.getByRole("radio", { name: /Ensure fit/u })
				.getAttribute("aria-checked")
		).toBe("true")
		fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))

		await waitFor(() => {
			expect(ops).toEqual([{ family: "design", kind: "setSize", cx: 14_400_000, cy: 6_858_000, scale: "ensureFit" }])
		})
	})

	it("keeps a dialog asked for from the ribbon open after the ribbon's group goes (an overflow menu closing)", async () => {
		const { hideRibbon } = mount("pptx", true)

		fireEvent.click(screen.getByRole("button", { name: "Format background" }))
		await screen.findByRole("dialog", { name: "Format background" })
		hideRibbon()

		expect(screen.getByRole("dialog", { name: "Format background" })).toBeTruthy()
	})

	it("opens Slide size and Format background from More commands, which closes as they run", async () => {
		size.width = 40
		const { ops } = mount("pptx", true)

		fireEvent.click(screen.getByRole("button", { name: "More commands" }))
		fireEvent.click(await screen.findByRole("button", { name: "Format background" }))
		await waitFor(() => {
			expect(screen.queryByRole("button", { name: "Format background" })).toBeNull()
		})
		fireEvent.click(within(await screen.findByRole("dialog", { name: "Format background" })).getByRole("button", { name: "Cancel" }))
		await waitFor(() => {
			expect(screen.queryByRole("dialog", { name: "Format background" })).toBeNull()
		})

		fireEvent.click(screen.getByRole("button", { name: "More commands" }))
		fireEvent.click(await screen.findByRole("button", { name: "Slide size" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Standard (4:3)" }))

		const dialog = await screen.findByRole("dialog", { name: "Slide size" })

		fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))
		await waitFor(() => {
			expect(ops.at(-1)).toMatchObject({ family: "design", kind: "setSize" })
		})
		// The overflow closed with the menu's item: focus goes back to its trigger, More commands.
		await act(async () => {
			await new Promise(resolve => requestAnimationFrame(resolve))
			await new Promise(resolve => requestAnimationFrame(resolve))
		})
		expect(screen.queryByRole("button", { name: "Slide size" })).toBeNull()
		expect(document.activeElement).toBe(screen.getByRole("button", { name: "More commands" }))
	})

	it("offers every fill kind in an OpenDocument presentation", async () => {
		const { ops } = mount("odp")

		fireEvent.click(screen.getByRole("button", { name: "Format background" }))

		const dialog = await screen.findByRole("dialog", { name: "Format background" })

		fireEvent.click(within(dialog).getByRole("radio", { name: "Gradient" }))
		fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))
		await waitFor(() => {
			expect(ops[0]).toMatchObject({ background: { kind: "fill", fill: { kind: "gradient" } } })
		})
	})
})

describe("Design tab logic", () => {
	it("previews a Filen theme's variant: a dark one on dk1 with lt1 text, a gradient's end colour", () => {
		const studio = FILEN_THEMES.find(theme => theme.id === "studio")

		if (studio === undefined) throw new Error("no studio")

		expect(galleryPreview(studio, 3)).toMatchObject({
			background: "0B0A1F",
			backgroundTo: "1E1B4B",
			text: "EEF2FF",
			decoration: "corner"
		})
		expect(
			deckThemePreview({ master: MASTER, key: "k", colors: { background: "112233", text: "FFFFFF", accents: [] } }, () => undefined)
		).toMatchObject({
			background: "112233",
			decoration: "none"
		})
	})

	it("draws a theme font with the bundled substitute first", () => {
		expect(previewFont("Calibri Light")).toBe('"carlito", "Calibri Light", sans-serif')
		expect(previewFont("Georgia")).toBe('"gelasio", "Georgia", serif')
		expect(previewFont("Segoe UI")).toBe('"selawik", "Segoe UI", sans-serif')
	})

	it("converts lengths in the user's unit and bounds slide sizes as PowerPoint does", () => {
		expect(emuToUnit(12_192_000, "cm")).toBe("33.87")
		expect(emuToUnit(12_192_000, "in")).toBe("13.33")
		expect(unitToEmu("25,4", "cm")).toBe(9_144_000)
		expect(validSlideLength(unitToEmu("0.5", "in"))).toBe(false)
		expect(validSlideLength(unitToEmu("56", "in"))).toBe(true)
		expect(defaultScale({ cx: 12_192_000, cy: 6_858_000 }, { cx: 9_144_000, cy: 6_858_000 })).toBe("ensureFit")
		expect(defaultScale({ cx: 9_144_000, cy: 6_858_000 }, { cx: 12_192_000, cy: 6_858_000 })).toBe("ensureFit")
	})
})

describe("Table styles", () => {
	// A table selected alone on the current slide, its Table styles menu open, the deck's design as given.
	async function openTableStyles(design: PresentationDesignInfo): Promise<HTMLElement> {
		const ref = SLIDES[1]?.ref

		if (ref === undefined) throw new Error("no slide")

		const selection = createShapeSelection()

		selection.show(ref)
		selection.set([4])

		const layer = {
			shape: { slide: ref, id: 4 },
			role: "table",
			drawing: {},
			matrix: [1, 0, 0, 1, 0, 0],
			box: { id: 4, xfrm: { x: 0, y: 0, cx: 952_500, cy: 952_500, rot: 0, flipH: false, flipV: false } },
			table: { columnEdges: [0, 100], rowEdges: [0, 100], areas: Int32Array.from([0, 0, 1, 1]), textBoxes: [], flags: {} }
		} as unknown as SlideLayer
		const info = { format: "pptx", slides: SLIDES, editable: true, design } as unknown as OpenInfo
		const editor: PresentationRibbonEditor = {
			info,
			render: { ref, index: 1, revision: 1, hidden: false, background: {}, layers: [layer] } as unknown as SlideRender,
			selection,
			session: {} as never,
			command: () => Promise.resolve({ ok: true, revision: 1, dirty: true })
		}
		const scope = {
			editor: {
				currentLayout: LAYOUT,
				layouts: [{ ref: LAYOUT, master: MASTER, type: "obj" }],
				document: { slides: SLIDES, info, renders: new Map() }
			},
			view: {}
		} as unknown as PresentationEditorScope
		const styles = tableGroups({ editor, editable: true, t: i18n.getFixedT("en", "preview") } as never).find(
			group => group.id === "styles"
		)?.content

		render(<PresentationEditorContext value={scope}>{styles}</PresentationEditorContext>)
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Table styles" }))
			await Promise.resolve()
		})

		return screen.findByRole("menu")
	}

	const swatchOf = (menu: HTMLElement, name: string) =>
		within(menu).getByRole("menuitem", { name }).querySelector<HTMLElement>("span[aria-hidden='true']")

	it("paints each style's swatch in the current slide's theme colours", async () => {
		const menu = await openTableStyles({
			themes: [{ master: MASTER, key: "k", colors: { background: "FFFFFF", text: "1F2937", accents: ["F97316", "2563EB"] } }]
		})

		expect(swatchOf(menu, "Medium Style 2 – Accent 1")?.style.backgroundColor).toBe("#F97316")
		expect(swatchOf(menu, "Medium Style 2 – Accent 2")?.style.backgroundColor).toBe("#2563EB")
		expect(swatchOf(menu, "Medium Style 2")?.style.backgroundColor).toBe("#1F2937")
		// The theme has no third accent.
		expect(swatchOf(menu, "Medium Style 2 – Accent 3")).toBeNull()
	})

	it("paints the dark style in the theme's dk1 on a dark-mapped master", async () => {
		// tx1 maps to lt1 here, so the theme's dark colour is the mapped background.
		const menu = await openTableStyles({
			themes: [{ master: MASTER, key: "k", colors: { background: "111827", text: "F9FAFB", accents: ["F97316"] } }]
		})

		expect(swatchOf(menu, "Medium Style 2")?.style.backgroundColor).toBe("#111827")
		expect(swatchOf(menu, "Medium Style 2 – Accent 1")?.style.backgroundColor).toBe("#F97316")
	})

	it("shows no swatch when the theme's colours are unknown", async () => {
		const menu = await openTableStyles({ themes: [] })

		expect(swatchOf(menu, "Medium Style 2 – Accent 1")).toBeNull()
		expect(swatchOf(menu, "Medium Style 2")).toBeNull()
	})
})
