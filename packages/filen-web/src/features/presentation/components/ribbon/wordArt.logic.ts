import { applyMods, type ColorMod, type Effect, type FillProps, type LineProps } from "@filen/office/core/presentation"
import type { PresentationSwatch } from "@/features/presentation/components/design/design.logic"
import {
	DEGREE,
	EMU_PER_PT,
	type EffectFamily,
	OUTER_SHADOWS,
	REFLECTIONS,
	glowEffect,
	withMods
} from "@/features/presentation/components/ribbon/shapeFormat.logic"
import type { PreviewKey } from "@/lib/i18n"

// What the WordArt Styles group writes on the text's runs (a:rPr): the WordArt gallery's styles (text fill, outline
// and effects set together), the gradient text fills and the text effect kinds each Text Effects menu replaces.
// Colours are scheme colours of the theme, so a theme change recolours them.

export type WordArtSlot = "tx1" | "bg1" | "accent1" | "accent2" | "accent4" | "accent5"

// A theme colour with optional a:lumMod / a:lumOff tones.
export interface WordArtTint {
	readonly slot: WordArtSlot
	readonly mods?: readonly ColorMod[]
}

export interface WordArtPreset {
	readonly id: string
	readonly label: PreviewKey
	readonly fill: WordArtTint | { readonly gradient: WordArtSlot }
	readonly outline?: WordArtSlot
	readonly shadow?: true
	readonly glow?: WordArtSlot
	readonly reflection?: true
}

export interface WordArtStyle {
	readonly fill: FillProps
	readonly ln: LineProps | "none"
	readonly effects: readonly Effect[]
}

const LIGHTER: readonly ColorMod[] = [
	{ name: "lumMod", value: 40_000 },
	{ name: "lumOff", value: 60_000 }
]

// PowerPoint's gallery, as far as the run properties hold it (bevels and 3D are body properties).
export const WORDART_PRESETS: readonly WordArtPreset[] = [
	{ id: "text-shadow", label: "previewPptxWordArtFillShadow", fill: { slot: "tx1" }, shadow: true },
	{ id: "accent1-shadow", label: "previewPptxWordArtFillShadow", fill: { slot: "accent1" }, shadow: true },
	{ id: "accent2-outline", label: "previewPptxWordArtFillOutline", fill: { slot: "accent2", mods: LIGHTER }, outline: "accent2" },
	{ id: "white-accent1-shadow", label: "previewPptxWordArtFillOutlineShadow", fill: { slot: "bg1" }, outline: "accent1", shadow: true },
	{ id: "accent4-shadow", label: "previewPptxWordArtFillShadow", fill: { slot: "accent4" }, shadow: true },
	{ id: "gradient-accent1", label: "previewPptxWordArtGradient", fill: { gradient: "accent1" } },
	{ id: "white-accent2-glow", label: "previewPptxWordArtFillOutlineGlow", fill: { slot: "bg1" }, outline: "accent2", glow: "accent2" },
	{ id: "text-white-glow", label: "previewPptxWordArtFillOutlineGlow", fill: { slot: "tx1" }, outline: "bg1", glow: "accent1" },
	{ id: "accent5-reflection", label: "previewPptxWordArtFillReflection", fill: { slot: "accent5" }, reflection: true },
	{ id: "gradient-accent2", label: "previewPptxWordArtGradient", fill: { gradient: "accent2" } }
]

// The theme colour a slot names; undefined when the theme lacks it.
export type SlotSwatch = (slot: WordArtSlot) => PresentationSwatch | undefined

export function slotSwatches(base: readonly PresentationSwatch[]): SlotSwatch {
	return slot => base.find(swatch => swatch.key === `theme:${slot}`)
}

// PowerPoint's gradient text fill of a colour: its lighter tone at the top to the colour at the bottom.
export function gradientTextFill(swatch: PresentationSwatch): FillProps {
	return {
		kind: "gradient",
		stops: [
			{ pos: 0, color: withMods(swatch, LIGHTER, false) },
			{ pos: 100_000, color: swatch.model }
		],
		linear: { angle: 90 * DEGREE, scaled: false }
	}
}

// How a thumbnail draws gradientTextFill (CSS).
export function gradientTextCss(swatch: PresentationSwatch): string {
	return `linear-gradient(#${applyMods(swatch.rgb, 1, LIGHTER).hex}, #${swatch.rgb})`
}

// The text outline a style writes: 0.75 pt, PowerPoint's WordArt outline width.
const STYLE_LINE_EMU = Math.round(0.75 * EMU_PER_PT)

// The run properties a preset writes; undefined when the theme lacks a colour it names.
export function wordArtStyle(preset: WordArtPreset, swatchOf: SlotSwatch): WordArtStyle | undefined {
	let fill: FillProps

	if ("gradient" in preset.fill) {
		const swatch = swatchOf(preset.fill.gradient)

		if (swatch === undefined) return undefined

		fill = gradientTextFill(swatch)
	} else {
		const swatch = swatchOf(preset.fill.slot)

		if (swatch === undefined) return undefined

		fill = { kind: "solid", color: preset.fill.mods === undefined ? swatch.model : withMods(swatch, preset.fill.mods, false) }
	}

	const outline = preset.outline === undefined ? undefined : swatchOf(preset.outline)
	const glow = preset.glow === undefined ? undefined : swatchOf(preset.glow)

	if ((preset.outline !== undefined && outline === undefined) || (preset.glow !== undefined && glow === undefined)) return undefined

	const effects: Effect[] = []
	const shadow = OUTER_SHADOWS[0]?.effect
	const reflection = REFLECTIONS[0]?.effect

	if (preset.shadow === true && shadow !== undefined) effects.push(shadow)
	if (glow !== undefined) effects.push(glowEffect(glow, 5, false))
	if (preset.reflection === true && reflection !== undefined) effects.push(reflection)

	return {
		fill,
		ln: outline === undefined ? "none" : { w: STYLE_LINE_EMU, fill: { kind: "solid", color: outline.model } },
		effects
	}
}

// The theme colours a preset's label names.
export function wordArtNames(preset: WordArtPreset): {
	readonly fill: WordArtSlot
	readonly outline?: WordArtSlot
	readonly glow?: WordArtSlot
} {
	return {
		fill: "gradient" in preset.fill ? preset.fill.gradient : preset.fill.slot,
		...(preset.outline === undefined ? {} : { outline: preset.outline }),
		...(preset.glow === undefined ? {} : { glow: preset.glow })
	}
}

export interface WordArtLook {
	readonly color: string
	readonly background?: string
	readonly stroke?: string
	readonly shadow?: string
}

// How a gallery thumbnail ("A") draws a preset (CSS colours).
export function wordArtLook(preset: WordArtPreset, swatchOf: SlotSwatch): WordArtLook | undefined {
	const hex = (swatch: PresentationSwatch, mods?: readonly ColorMod[]): string =>
		`#${mods === undefined ? swatch.rgb : applyMods(swatch.rgb, 1, mods).hex}`
	const outline = preset.outline === undefined ? undefined : swatchOf(preset.outline)
	const glow = preset.glow === undefined ? undefined : swatchOf(preset.glow)
	const shadows = [
		...(preset.shadow === true ? ["1px 1px 2px rgb(0 0 0 / 40%)"] : []),
		...(glow === undefined ? [] : [`0 0 4px ${hex(glow)}`])
	]
	const extra = {
		...(outline === undefined ? {} : { stroke: hex(outline) }),
		...(shadows.length === 0 ? {} : { shadow: shadows.join(", ") })
	}

	if ("gradient" in preset.fill) {
		const swatch = swatchOf(preset.fill.gradient)

		return swatch === undefined ? undefined : { color: "transparent", background: gradientTextCss(swatch), ...extra }
	}

	const swatch = swatchOf(preset.fill.slot)

	return swatch === undefined ? undefined : { color: hex(swatch, preset.fill.mods), ...extra }
}

// The effect kinds each Text Effects menu replaces.
export type TextEffectFamily = Exclude<EffectFamily, "softEdge">
