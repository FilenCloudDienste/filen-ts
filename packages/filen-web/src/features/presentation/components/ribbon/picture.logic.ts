import type { ColorModel, Effect, PictureAdjust, ShapePropsEdit } from "@filen/office/core/presentation"
import type { PresentationSwatch } from "@/features/presentation/components/design/design.logic"
import { EMU_PER_PT, OUTER_SHADOWS, REFLECTIONS } from "@/features/presentation/components/ribbon/shapeFormat.logic"
import type { PreviewKey } from "@/lib/i18n"

// The Picture tab's presets: Color (PowerPoint's Recolor row: a colour mode or a duotone, ECMA-376 §20.1.8 a:grayscl,
// a:biLevel, a:duotone), the Picture Styles gallery (a frame, shadow, soft edges or reflection, and an outline for
// some), and the Aspect Ratio crops. ODF has a grey, a black-and-white (one threshold) and a watermark mode but no
// duotone, and a draw:frame no outline but its box, so an ODP deck is offered only what it can hold.

// --- Color ---

const BLACK: ColorModel = { kind: "preset", name: "black" }
const WHITE: ColorModel = { kind: "preset", name: "white" }

export type RecolorId = "none" | "grayscale" | "sepia" | "washout" | "bw25" | "bw50" | "bw75"

export interface Recolor {
	readonly id: RecolorId | `dark:${string}` | `light:${string}`
	// The colour fields the preset sets (absent ones are taken off).
	readonly adjust: Pick<PictureAdjust, "grayscale" | "biLevel" | "duotone" | "brightness" | "contrast">
	// Whether an ODP deck can hold it.
	readonly odp: boolean
}

export interface RecolorMode extends Recolor {
	readonly label: PreviewKey
}

// A variation of a theme colour, named by it.
export interface AccentRecolor extends Recolor {
	readonly variation: "dark" | "light"
	readonly color: PresentationSwatch
}

// PowerPoint's Washout: a:lum bright 70 %, contrast -70 %.
const WASHOUT = { brightness: 70_000, contrast: -70_000 }
// PowerPoint's Sepia: black to a warm light tone.
const SEPIA: readonly [ColorModel, ColorModel] = [
	BLACK,
	{
		kind: "srgb",
		rgb: "D9C3A5",
		mods: [
			{ name: "tint", value: 50_000 },
			{ name: "satMod", value: 180_000 }
		]
	}
]

export const RECOLOR_MODES: readonly RecolorMode[] = [
	{ id: "none", label: "previewPptxPictureRecolorNone", adjust: {}, odp: true },
	{ id: "grayscale", label: "previewPptxPictureGrayscale", adjust: { grayscale: true }, odp: true },
	{ id: "sepia", label: "previewPptxPictureRecolorSepia", adjust: { duotone: SEPIA }, odp: false },
	{ id: "washout", label: "previewPptxPictureRecolorWashout", adjust: WASHOUT, odp: true },
	{ id: "bw25", label: "previewPptxPictureRecolorBlackWhite25", adjust: { biLevel: 25_000 }, odp: false },
	// ODF's monochrome mode has the one threshold.
	{ id: "bw50", label: "previewPptxPictureRecolorBlackWhite50", adjust: { biLevel: 50_000 }, odp: true },
	{ id: "bw75", label: "previewPptxPictureRecolorBlackWhite75", adjust: { biLevel: 75_000 }, odp: false }
]

// The dark and light variations of each accent (PowerPoint's: the accent shaded to white, black to the accent tinted).
export function accentRecolors(accents: readonly PresentationSwatch[]): readonly AccentRecolor[] {
	return accents.flatMap(swatch => {
		const mods = swatch.model.mods ?? []
		const dark: ColorModel = {
			...swatch.model,
			mods: [...mods, { name: "shade", value: 45_000 }, { name: "satMod", value: 135_000 }]
		}
		const light: ColorModel = {
			...swatch.model,
			mods: [...mods, { name: "tint", value: 45_000 }, { name: "satMod", value: 400_000 }]
		}

		return [
			{
				id: `dark:${swatch.key}` as const,
				variation: "dark" as const,
				color: swatch,
				adjust: { duotone: [dark, WHITE] as const },
				odp: false
			},
			{
				id: `light:${swatch.key}` as const,
				variation: "light" as const,
				color: swatch,
				adjust: { duotone: [BLACK, light] as const },
				odp: false
			}
		]
	})
}

// The adjustments after a Color pick: its colour mode (and Washout's brightness and contrast) in place of the
// picture's, its transparency kept, and its brightness and contrast unless the pick or the one replaced is Washout.
// undefined: nothing left (no adjustments at all).
export function recolored(current: PictureAdjust | undefined, recolor: Recolor): PictureAdjust | undefined {
	const washedOut = current?.brightness === WASHOUT.brightness && current.contrast === WASHOUT.contrast
	const light = recolor.id === "washout" || washedOut ? {} : { brightness: current?.brightness, contrast: current?.contrast }
	const next: PictureAdjust = {
		...(light.brightness === undefined ? {} : { brightness: light.brightness }),
		...(light.contrast === undefined ? {} : { contrast: light.contrast }),
		...(current?.alpha === undefined ? {} : { alpha: current.alpha }),
		...recolor.adjust
	}

	return Object.keys(next).length === 0 ? undefined : next
}

// The Color pick a picture's adjustments show (undefined: one the menu does not offer).
export function recolorOf(adjust: PictureAdjust | undefined, recolors: readonly Recolor[]): Recolor["id"] | undefined {
	const same = (a: ColorModel | undefined, b: ColorModel | undefined): boolean => JSON.stringify(a) === JSON.stringify(b)

	return recolors.find(recolor => {
		const want = recolor.adjust

		return (
			(adjust?.grayscale === true) === (want.grayscale === true) &&
			adjust?.biLevel === want.biLevel &&
			same(adjust?.duotone?.[0], want.duotone?.[0]) &&
			same(adjust?.duotone?.[1], want.duotone?.[1]) &&
			(recolor.id === "washout") === (adjust?.brightness === WASHOUT.brightness && adjust.contrast === WASHOUT.contrast)
		)
	})?.id
}

// --- Picture Styles ---

export interface PictureStyle {
	readonly id: string
	readonly label: PreviewKey
	readonly props: ShapePropsEdit
	// A preset outline other than the box (none in an ODP deck), or an effect ODF does not hold.
	readonly odp: boolean
}

function frame(color: ColorModel, points: number): ShapePropsEdit["ln"] {
	return { w: Math.round(points * EMU_PER_PT), fill: { kind: "solid", color }, join: "miter" }
}

function effects(...list: readonly Effect[]): ShapePropsEdit["effects"] {
	return { effects: list }
}

const DROP_SHADOW = OUTER_SHADOWS.find(preset => preset.id === "outer:bottomRight")?.effect
const REFLECTION = REFLECTIONS.find(preset => preset.id === "tight")?.effect
const CENTRE_SHADOW: Effect = {
	kind: "outerShdw",
	color: { kind: "srgb", rgb: "000000", mods: [{ name: "alpha", value: 50_000 }] },
	blurRad: 190_500,
	dist: 0,
	dir: 0,
	algn: "ctr",
	rotWithShape: false
}

export const PICTURE_STYLES: readonly PictureStyle[] = [
	{
		id: "simpleWhite",
		label: "previewPptxPictureStyleSimpleWhite",
		props: { ln: frame({ kind: "srgb", rgb: "FFFFFF" }, 7), effects: effects() },
		odp: true
	},
	{
		id: "simpleBlack",
		label: "previewPptxPictureStyleSimpleBlack",
		props: { ln: frame({ kind: "srgb", rgb: "000000" }, 7), effects: effects() },
		odp: true
	},
	{
		id: "thickBlack",
		label: "previewPptxPictureStyleThickBlack",
		props: { ln: frame({ kind: "srgb", rgb: "000000" }, 20), effects: effects() },
		odp: true
	},
	...(DROP_SHADOW === undefined
		? []
		: [
				{
					id: "dropShadow",
					label: "previewPptxPictureStyleDropShadow" as const,
					props: { ln: "none" as const, effects: effects(DROP_SHADOW) },
					odp: true
				}
			]),
	{
		id: "centreShadow",
		label: "previewPptxPictureStyleCenterShadow",
		props: { ln: "none", effects: effects(CENTRE_SHADOW) },
		odp: true
	},
	{
		id: "softEdge",
		label: "previewPptxPictureStyleSoftEdge",
		props: { ln: "none", effects: effects({ kind: "softEdge", rad: Math.round(10 * EMU_PER_PT) }) },
		odp: false
	},
	...(REFLECTION === undefined
		? []
		: [
				{
					id: "reflectedRounded",
					label: "previewPptxPictureStyleReflectedRounded" as const,
					props: {
						ln: "none" as const,
						effects: effects(REFLECTION),
						geometry: { kind: "preset" as const, preset: "roundRect", guides: [] }
					},
					odp: false
				}
			]),
	{
		id: "roundedWhite",
		label: "previewPptxPictureStyleRoundedWhite",
		props: {
			ln: frame({ kind: "srgb", rgb: "FFFFFF" }, 7),
			effects: effects(),
			geometry: { kind: "preset", preset: "round2DiagRect", guides: [] }
		},
		odp: false
	},
	{
		id: "oval",
		label: "previewPptxPictureStyleOval",
		props: {
			ln: frame({ kind: "srgb", rgb: "FFFFFF" }, 3),
			effects: effects(...(DROP_SHADOW === undefined ? [] : [DROP_SHADOW])),
			geometry: { kind: "preset", preset: "ellipse", guides: [] }
		},
		odp: false
	}
]

// What a style writes: in a pptx deck its outline, the box's for the styles with none (a style replaces a crop to
// shape, as PowerPoint's do); an ODP frame keeps its box.
export function pictureStyleProps(style: PictureStyle, odp: boolean): ShapePropsEdit {
	if (odp || style.props.geometry !== undefined) return style.props

	return { ...style.props, geometry: { kind: "preset", preset: "rect", guides: [] } }
}

// --- Crop ---

// PowerPoint's Aspect Ratio crops: square, then portrait and landscape pairs.
export const ASPECT_RATIOS: readonly (readonly [number, number])[] = [
	[1, 1],
	[2, 3],
	[3, 4],
	[3, 5],
	[4, 5],
	[3, 2],
	[4, 3],
	[5, 3],
	[5, 4],
	[16, 9],
	[16, 10],
	[9, 16],
	[10, 16]
]
