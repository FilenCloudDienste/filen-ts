import {
	BEVEL_PRESETS,
	applyMods,
	oneStep,
	type BevelPreset,
	type ColorMod,
	type ColorModel,
	type DeckOp,
	type Effect,
	type FillProps,
	type LineEnd,
	type LineProps,
	type ShapePropsEdit,
	type SlideRef
} from "@filen/office/core/presentation"
import type { SlideShape } from "@filen/office/react/presentation"
import { STANDARD_PRESENTATION_SWATCHES, type PresentationSwatch } from "@/features/presentation/components/design/design.logic"
import type { PreviewKey } from "@/lib/i18n"

// What the Shape Format tab writes, without the editor: theme colour tints, transparency, the outline's dashes and
// arrowheads, the Shape Effects presets (PowerPoint's values) and the Shape Styles gallery, each as the ops for the
// selected shapes (one step). An ODP deck takes sRGB colours and only the effect its graphic styles hold (one outer
// shadow).

export const EMU_PER_PT = 12_700

// ECMA-376 a:lin@ang, 60,000ths of a degree.
export const DEGREE = 60_000

// --- Colours ---

// The lighter and darker tones PowerPoint's picker offers under each theme colour (percent): a dark colour only
// lighter ones, a light colour only darker ones.
interface Tone {
	readonly lighter: boolean
	readonly percent: number
}

const MIDDLE_TONES: readonly Tone[] = [
	{ lighter: true, percent: 80 },
	{ lighter: true, percent: 60 },
	{ lighter: true, percent: 40 },
	{ lighter: false, percent: 25 },
	{ lighter: false, percent: 50 }
]
const DARK_TONES: readonly Tone[] = [50, 35, 25, 15, 5].map(percent => ({ lighter: true, percent }))
const LIGHT_TONES: readonly Tone[] = [5, 15, 25, 35, 50].map(percent => ({ lighter: false, percent }))

// a:lumMod and a:lumOff (ECMA-376 §20.1.2.3.20-.21) of a tone.
function toneMods(tone: Tone): ColorMod[] {
	const percent = tone.percent * 1000

	return tone.lighter
		? [
				{ name: "lumMod", value: 100_000 - percent },
				{ name: "lumOff", value: percent }
			]
		: [{ name: "lumMod", value: 100_000 - percent }]
}

function lightness(rgb: string): number {
	const value = Number.parseInt(rgb, 16)
	const r = (value >> 16) & 255
	const g = (value >> 8) & 255
	const b = value & 255

	return (Math.max(r, g, b) + Math.min(r, g, b)) / 510
}

function tonesOf(rgb: string): readonly Tone[] {
	const l = lightness(rgb)

	return l < 0.2 ? DARK_TONES : l > 0.8 ? LIGHT_TONES : MIDDLE_TONES
}

// A theme colour with modifiers: its scheme colour with them (a theme change recolours it), sRGB in ODP.
export function withMods(swatch: PresentationSwatch, mods: readonly ColorMod[], odp: boolean): ColorModel {
	const rgb = applyMods(swatch.rgb, 1, mods).hex

	if (odp || swatch.model.kind !== "scheme") return { kind: "srgb", rgb }

	return { ...swatch.model, mods: [...(swatch.model.mods ?? []), ...mods] }
}

// The swatch a colour grid's pick names, with the colour it writes.
export function pickedSwatch(rows: readonly (readonly PresentationSwatch[])[], key: string): PresentationSwatch | undefined {
	for (const row of rows) for (const swatch of row) if (swatch.key === key) return swatch

	return STANDARD_PRESENTATION_SWATCHES.find(swatch => swatch.key === key)
}

// The picker's theme rows: the colours, then each tone of them a row.
export function themeRows(base: readonly PresentationSwatch[], odp: boolean): readonly (readonly PresentationSwatch[])[] {
	if (base.length === 0) return []

	const rows: PresentationSwatch[][] = [[...base]]

	const tones = base.map(swatch => tonesOf(swatch.rgb))

	for (let row = 0; row < MIDDLE_TONES.length; row++)
		rows.push(
			base.flatMap((swatch, column) => {
				const tone = tones[column]?.[row]

				if (tone === undefined) return []

				const rgb = applyMods(swatch.rgb, 1, toneMods(tone)).hex

				return [
					{
						key: `${swatch.key}/${tone.lighter ? "lighter" : "darker"}:${String(tone.percent)}`,
						rgb,
						label: { name: swatch.label.name, tone },
						color: { kind: "rgb", value: rgb },
						model: withMods(swatch, toneMods(tone), odp)
					}
				]
			})
		)

	return rows
}

// A colour with its transparency (0-100 %) as a:alpha, any alpha it had replaced; opaque takes it off.
export function withTransparency(color: ColorModel, transparency: number): ColorModel {
	const kept = (color.mods ?? []).filter(mod => mod.name !== "alpha")
	const alpha = Math.round((100 - Math.min(100, Math.max(0, transparency))) * 1000)
	const mods = alpha >= 100_000 ? kept : [...kept, { name: "alpha", value: alpha }]

	if (mods.length > 0) return { ...color, mods }

	switch (color.kind) {
		case "srgb":
			return { kind: "srgb", rgb: color.rgb }
		case "scheme":
			return { kind: "scheme", slot: color.slot }
		case "preset":
			return { kind: "preset", name: color.name }
		case "system":
			return { kind: "system", name: color.name, ...(color.lastColor === undefined ? {} : { lastColor: color.lastColor }) }
	}
}

// --- Fills ---

export type FillKind = "none" | "solid" | "gradient" | "picture" | "pattern"

// ECMA-376 a:lin@ang of the Format Shape gradient directions.
export const GRADIENT_DIRECTIONS = [
	{ value: "down", label: "previewPptxDesignBackgroundDown", angle: 90 * DEGREE },
	{ value: "right", label: "previewPptxDesignBackgroundRight", angle: 0 },
	{ value: "diagonal", label: "previewPptxDesignBackgroundDiagonal", angle: 45 * DEGREE }
] as const satisfies readonly { readonly value: string; readonly label: PreviewKey; readonly angle: number }[]

export type GradientDirection = (typeof GRADIENT_DIRECTIONS)[number]["value"]

export interface FillDraft {
	readonly kind: FillKind
	readonly color: ColorModel
	readonly from: ColorModel
	readonly to: ColorModel
	readonly direction: GradientDirection
	readonly pattern: string
	readonly foreground: ColorModel
	readonly back: ColorModel
	// 0-100 %.
	readonly transparency: number
	readonly picture: boolean
}

// The fill a draft writes; undefined while a picture fill has no picture.
export function draftFill(draft: FillDraft): FillProps | "none" | undefined {
	const seen = (color: ColorModel): ColorModel => withTransparency(color, draft.transparency)

	switch (draft.kind) {
		case "none":
			return "none"
		case "solid":
			return { kind: "solid", color: seen(draft.color) }
		case "gradient":
			return {
				kind: "gradient",
				stops: [
					{ pos: 0, color: seen(draft.from) },
					{ pos: 100_000, color: seen(draft.to) }
				],
				linear: { angle: GRADIENT_DIRECTIONS.find(each => each.value === draft.direction)?.angle ?? 90 * DEGREE, scaled: false }
			}
		case "pattern":
			return { kind: "pattern", preset: draft.pattern, fg: draft.foreground, bg: draft.back }
		case "picture":
			return draft.picture ? { kind: "picture", stretch: { l: 0, t: 0, r: 0, b: 0 } } : undefined
	}
}

// --- Lines ---

// ST_PresetLineDashVal (ECMA-376 §20.1.10.48) as PowerPoint's Dashes menu lists them.
export const DASHES = [
	{ value: "solid", label: "previewPptxShapeDashSolid" },
	{ value: "sysDot", label: "previewPptxShapeDashRoundDot" },
	{ value: "sysDash", label: "previewPptxShapeDashSquareDot" },
	{ value: "dash", label: "previewPptxShapeDashDash" },
	{ value: "dashDot", label: "previewPptxShapeDashDashDot" },
	{ value: "lgDash", label: "previewPptxShapeDashLongDash" },
	{ value: "lgDashDot", label: "previewPptxShapeDashLongDashDot" },
	{ value: "lgDashDotDot", label: "previewPptxShapeDashLongDashDotDot" }
] as const satisfies readonly { readonly value: string; readonly label: PreviewKey }[]

export type DashValue = (typeof DASHES)[number]["value"]

// ST_LineEndType (ECMA-376 §20.1.10.33).
export const ARROWHEADS = [
	{ value: "none", label: "previewPptxShapeArrowNone" },
	{ value: "triangle", label: "previewPptxShapeArrowTriangle" },
	{ value: "arrow", label: "previewPptxShapeArrowOpen" },
	{ value: "stealth", label: "previewPptxShapeArrowStealth" },
	{ value: "diamond", label: "previewPptxShapeArrowDiamond" },
	{ value: "oval", label: "previewPptxShapeArrowOval" }
] as const satisfies readonly { readonly value: LineEnd["type"]; readonly label: PreviewKey }[]

export type ArrowValue = (typeof ARROWHEADS)[number]["value"]

// PowerPoint's Arrows menu: begin and end types.
export const ARROW_PRESETS: readonly { readonly head: ArrowValue; readonly tail: ArrowValue }[] = [
	{ head: "none", tail: "none" },
	{ head: "none", tail: "triangle" },
	{ head: "triangle", tail: "none" },
	{ head: "triangle", tail: "triangle" },
	{ head: "none", tail: "arrow" },
	{ head: "oval", tail: "triangle" },
	{ head: "oval", tail: "oval" },
	{ head: "diamond", tail: "diamond" }
]

export function lineEnd(type: ArrowValue): LineEnd {
	return { type, w: "med", len: "med" }
}

export interface LineDraft {
	readonly kind: "none" | "solid"
	readonly color: ColorModel
	readonly transparency: number
	// pt.
	readonly width: number
	readonly dash: DashValue
	readonly head: ArrowValue
	readonly tail: ArrowValue
}

// The fields of Format Shape's line a user sets: the colour, its transparency, the width, the dash and each end.
export type LineField = "color" | "transparency" | "width" | "dash" | "head" | "tail"

// The line fields a draft writes over each shape's own: those `changed` names, the rest (and its caps, joins and
// compound) kept as each shape draws them; "none" takes it off; undefined when no field changed.
export function draftLine(draft: LineDraft, changed: ReadonlySet<LineField>): LineProps | "none" | undefined {
	if (draft.kind === "none") return "none"
	if (changed.size === 0) return undefined

	return {
		...(changed.has("width") ? { w: Math.round(draft.width * EMU_PER_PT) } : {}),
		// A transparency alone keeps each shape's colour (lineAlpha); with a colour it goes on the colour picked.
		...(changed.has("color") ? { fill: { kind: "solid" as const, color: withTransparency(draft.color, draft.transparency) } } : {}),
		...(changed.has("dash") ? { dash: draft.dash } : {}),
		...(changed.has("head") ? { head: lineEnd(draft.head) } : {}),
		...(changed.has("tail") ? { tail: lineEnd(draft.tail) } : {})
	}
}

// The a:alpha a transparency changed without a colour sets on each shape's own line colour; undefined otherwise.
export function lineAlpha(draft: LineDraft, changed: ReadonlySet<LineField>): number | undefined {
	if (draft.kind === "none" || changed.has("color") || !changed.has("transparency")) return undefined

	return Math.round((100 - Math.min(100, Math.max(0, draft.transparency))) * 1000)
}

// Outline widths a typed value may take (pt), as PowerPoint bounds them.
export const MAX_LINE_PT = 1584

export function validWidth(width: number): boolean {
	return Number.isFinite(width) && width >= 0 && width <= MAX_LINE_PT
}

// --- Effects ---

export type EffectFamily = "shadow" | "glow" | "softEdge" | "reflection"

// The effect kinds each Shape Effects menu replaces.
export const EFFECT_KINDS: Readonly<Record<EffectFamily, readonly Effect["kind"][]>> = {
	shadow: ["outerShdw", "innerShdw", "prstShdw"],
	glow: ["glow"],
	softEdge: ["softEdge"],
	reflection: ["reflection"]
}

const BLACK: ColorModel = { kind: "srgb", rgb: "000000" }
const WHITE: ColorModel = { kind: "srgb", rgb: "FFFFFF" }

// PowerPoint's shadow presets: the direction (degrees) its offset goes, the box corner it is aligned to.
const OFFSETS = [
	{ id: "bottomRight", dir: 45, algn: "tl" },
	{ id: "bottom", dir: 90, algn: "t" },
	{ id: "bottomLeft", dir: 135, algn: "tr" },
	{ id: "right", dir: 0, algn: "l" },
	{ id: "left", dir: 180, algn: "r" },
	{ id: "topRight", dir: 315, algn: "bl" },
	{ id: "top", dir: 270, algn: "b" },
	{ id: "topLeft", dir: 225, algn: "br" }
] as const

export interface EffectPreset {
	readonly id: string
	readonly label: PreviewKey
	readonly effect: Effect
}

export const OUTER_SHADOWS: readonly EffectPreset[] = OFFSETS.map(offset => ({
	id: `outer:${offset.id}`,
	label: `previewPptxShapeShadowOuter_${offset.id}`,
	effect: {
		kind: "outerShdw",
		color: { ...BLACK, mods: [{ name: "alpha", value: 40_000 }] },
		blurRad: 50_800,
		dist: 38_100,
		dir: offset.dir * DEGREE,
		algn: offset.algn,
		rotWithShape: false
	}
}))

export const INNER_SHADOWS: readonly EffectPreset[] = [
	...OFFSETS.filter(offset => offset.id === "topLeft" || offset.id === "top" || offset.id === "bottomRight").map(offset => ({
		id: `inner:${offset.id}`,
		label: `previewPptxShapeShadowInner_${offset.id}` as PreviewKey,
		effect: {
			kind: "innerShdw" as const,
			color: { ...BLACK, mods: [{ name: "alpha", value: 50_000 }] },
			blurRad: 63_500,
			dist: 50_800,
			dir: offset.dir * DEGREE
		}
	})),
	{
		id: "inner:center",
		label: "previewPptxShapeShadowInner_center",
		effect: { kind: "innerShdw", color: { ...BLACK, mods: [{ name: "alpha", value: 50_000 }] }, blurRad: 114_300, dist: 0, dir: 0 }
	}
]

// Glow sizes (pt) PowerPoint's Glow Variations offer.
export const GLOW_SIZES = [5, 8, 11, 18] as const

// A glow of a theme colour (PowerPoint's: saturated, 40 % opaque).
export function glowEffect(swatch: PresentationSwatch, points: number, odp: boolean): Effect {
	return {
		kind: "glow",
		color: withMods(
			swatch,
			[
				{ name: "satMod", value: 175_000 },
				{ name: "alpha", value: 40_000 }
			],
			odp
		),
		rad: Math.round(points * EMU_PER_PT)
	}
}

export const SOFT_EDGES = [1, 2.5, 5, 10, 25, 50] as const

export function softEdgeEffect(points: number): Effect {
	return { kind: "softEdge", rad: Math.round(points * EMU_PER_PT) }
}

// Reflection Variations, touching the shape: tight, half and full (how far down it fades out).
export const REFLECTIONS: readonly EffectPreset[] = [
	{ id: "tight", label: "previewPptxShapeReflectionTight", endPos: 35_000 },
	{ id: "half", label: "previewPptxShapeReflectionHalf", endPos: 55_000 },
	{ id: "full", label: "previewPptxShapeReflectionFull", endPos: 90_000 }
].map(({ id, label, endPos }) => ({
	id,
	label: label as PreviewKey,
	effect: { kind: "reflection", blurRad: 6_350, stA: 50_000, endA: 300, endPos, dist: 0, dir: 90 * DEGREE, sy: -100_000 }
}))

// Which effect menus a deck takes: ODF's graphic style holds one outer shadow and nothing else.
export function offersEffect(family: EffectFamily, odp: boolean): boolean {
	return !odp || family === "shadow"
}

// PowerPoint's Bevel gallery: each preset 6 pt wide and high.
const BEVEL_EMU = 6 * EMU_PER_PT

export const BEVELS: readonly { readonly prst: BevelPreset; readonly label: PreviewKey }[] = BEVEL_PRESETS.map(prst => ({
	prst,
	label: `previewPptxShapeBevel_${prst}`
}))

// One setProps per shape, one step: the top bevel set (undefined: taken off), the rest of each shape's 3D kept.
export function bevelOp(slide: SlideRef, ids: readonly number[], prst: BevelPreset | undefined): DeckOp | undefined {
	return propsOp(slide, ids, { bevel: prst === undefined ? "none" : { prst, w: BEVEL_EMU, h: BEVEL_EMU } })
}

// --- Shape Styles ---

export type StyleVariant = "outline" | "fill" | "light" | "intense"

export const STYLE_VARIANTS: readonly { readonly value: StyleVariant; readonly label: PreviewKey }[] = [
	{ value: "outline", label: "previewPptxShapeStyleOutline" },
	{ value: "fill", label: "previewPptxShapeStyleFill" },
	{ value: "light", label: "previewPptxShapeStyleLight" },
	{ value: "intense", label: "previewPptxShapeStyleIntense" }
]

function styleLine(color: ColorModel): LineProps {
	return { w: EMU_PER_PT, fill: { kind: "solid", color } }
}

// A style of the gallery: its colour (a theme colour) on the background colour, as fill, line and effects.
export function shapeStyle(variant: StyleVariant, color: PresentationSwatch, background: PresentationSwatch, odp: boolean): ShapePropsEdit {
	switch (variant) {
		case "outline":
			return { fill: { kind: "solid", color: background.model }, ln: styleLine(color.model), effects: { effects: [] } }
		case "fill":
			return {
				fill: { kind: "solid", color: color.model },
				ln: styleLine(withMods(color, [{ name: "lumMod", value: 50_000 }], odp)),
				effects: { effects: [] }
			}
		case "light":
			return {
				fill: {
					kind: "solid",
					color: withMods(
						color,
						[
							{ name: "lumMod", value: 20_000 },
							{ name: "lumOff", value: 80_000 }
						],
						odp
					)
				},
				ln: styleLine(color.model),
				effects: { effects: [] }
			}
		case "intense": {
			const shadow = OUTER_SHADOWS[0]?.effect

			return {
				fill: {
					kind: "gradient",
					stops: [
						{
							pos: 0,
							color: withMods(
								color,
								[
									{ name: "lumMod", value: 60_000 },
									{ name: "lumOff", value: 40_000 }
								],
								odp
							)
						},
						{ pos: 100_000, color: color.model }
					],
					linear: { angle: 90 * DEGREE, scaled: false },
					...(odp ? { rotWithShape: true } : {})
				},
				ln: "none",
				effects: { effects: shadow?.kind === "outerShdw" ? [odp ? { ...shadow, algn: "tl", rotWithShape: false } : shadow] : [] }
			}
		}
	}
}

// The text colour that reads on a style's fill, whatever the colour map makes of the background and text colours: the
// background's own pair on it, dark on a light tint, light on a colour (the background colour on the text colour).
function styleTextColor(variant: StyleVariant, color: PresentationSwatch, theme: StyleTheme, odp: boolean): ColorModel {
	switch (variant) {
		case "outline":
			return theme.text.model
		case "light":
			return odp ? BLACK : { kind: "scheme", slot: "dk1" }
		case "fill":
		case "intense":
			return color.key === theme.text.key ? theme.background.model : odp ? WHITE : { kind: "scheme", slot: "lt1" }
	}
}

// The background and text colours of the theme a style is drawn with.
export interface StyleTheme {
	readonly background: PresentationSwatch
	readonly text: PresentationSwatch
}

// A gallery pick on the selected shapes, one step: each shape's fill, line, effects and text colour (a placeholder's
// text has no style colour to set); a line, which has no fill, its colour and weight, with its dash and arrowheads kept,
// and its effects.
export function styleOp(
	slide: SlideRef,
	shapes: readonly Pick<SlideShape, "id" | "line" | "body">[],
	variant: StyleVariant,
	color: PresentationSwatch,
	theme: StyleTheme,
	odp: boolean
): DeckOp | undefined {
	const props = shapeStyle(variant, color, theme.background, odp)
	const text = styleTextColor(variant, color, theme, odp)
	const replaces = odp ? ["FFFFFF", "000000", theme.background.rgb, theme.text.rgb] : []

	return oneStep(
		shapes.flatMap(({ id, line: isLine, body }): DeckOp[] => {
			const target = { slide, id }

			if (isLine === true)
				return [
					{ family: "shape", kind: "patchLine", target, line: styleLine(color.model) },
					{ family: "shape", kind: "setProps", target, props: { effects: props.effects } }
				]

			return [
				{ family: "shape", kind: "setProps", target, props },
				...(body === "shape" || body === "textBox"
					? [{ family: "text", kind: "setStyleColor", target, color: text, replaces } as const]
					: [])
			]
		})
	)[0]
}

// --- Ops ---

// One setProps per shape, one step (a picture fill's image carried by each: the worker stores it once).
export function propsOp(
	slide: SlideRef,
	ids: readonly number[],
	props: ShapePropsEdit,
	image?: { readonly bytes: Uint8Array; readonly contentType: string; readonly width: number; readonly height: number }
): DeckOp | undefined {
	return oneStep(
		ids.map(
			id => ({ family: "shape", kind: "setProps", target: { slide, id }, props, ...(image === undefined ? {} : { image }) }) as const
		)
	)[0]
}

// One patchLine per shape, one step: each shape's own line with `line`'s fields replaced, and with `alpha` its own
// colour's alpha.
export function lineOp(slide: SlideRef, ids: readonly number[], line: LineProps, alpha?: number): DeckOp | undefined {
	return oneStep(
		ids.map(
			id => ({ family: "shape", kind: "patchLine", target: { slide, id }, line, ...(alpha === undefined ? {} : { alpha }) }) as const
		)
	)[0]
}

// One patchEffects per shape, one step: the family's effects replaced (none: taken off), the others kept.
export function effectsOp(slide: SlideRef, ids: readonly number[], family: EffectFamily, effect: Effect | undefined): DeckOp | undefined {
	const kinds = EFFECT_KINDS[family]

	return oneStep(
		ids.map(
			id =>
				({
					family: "shape",
					kind: "patchEffects",
					target: { slide, id },
					kinds,
					effects: effect === undefined ? [] : [effect]
				}) as const
		)
	)[0]
}

// How a style's thumbnail draws it (CSS colours).
export function styleSwatch(
	variant: StyleVariant,
	color: PresentationSwatch,
	background: PresentationSwatch
): { readonly background: string; readonly border: string } {
	const hex = (rgb: string): string => `#${rgb}`
	const toned = (mods: readonly ColorMod[]): string => hex(applyMods(color.rgb, 1, mods).hex)

	switch (variant) {
		case "outline":
			return { background: hex(background.rgb), border: hex(color.rgb) }
		case "fill":
			return { background: hex(color.rgb), border: toned([{ name: "lumMod", value: 50_000 }]) }
		case "light":
			return {
				background: toned([
					{ name: "lumMod", value: 20_000 },
					{ name: "lumOff", value: 80_000 }
				]),
				border: hex(color.rgb)
			}
		case "intense":
			return {
				background: `linear-gradient(${toned([
					{ name: "lumMod", value: 60_000 },
					{ name: "lumOff", value: 40_000 }
				])}, ${hex(color.rgb)})`,
				border: "transparent"
			}
	}
}
