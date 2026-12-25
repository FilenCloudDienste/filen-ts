import type { TFunction } from "i18next"
import type { TextBodyProps } from "@filen/office/core/drawingml"
import {
	presentationHref,
	type Action,
	type Bullet,
	type DeckOp,
	type ParaProps,
	type RunProps,
	type TextCommand,
	type TextDefaults
} from "@filen/office/core/presentation"
import type { CommandResult, OpenInfo, PresentationSessionApi, SlideRender } from "@filen/office/dom/presentation"
import type { ShapeSelection, TextEditFormat, TextEditing, TextEditorLabels } from "@filen/office/react/presentation"
import type { PresentationRibbonContext } from "@/features/presentation/components/ribbon/tabs"
import type { PreviewKey } from "@/lib/i18n"

// What the Home tab's Font and Paragraph groups offer and how they reach the editor, apart from their controls
// (homeTextControls.tsx): the choices of each menu and the link the dialog's fields make.

// A button's width with its gap, a dropdown trigger's, the pickers' (ribbonFit's estimates).
export const BUTTON = 30
export const MENU = 44
export const FONT_PICKER = 132
export const SIZE_PICKER = 68

// A picker's value while the selection holds several.
export const MIXED = "\u0000mixed"
// Layers whose shapes hold a text body the ribbon formats whole.
export const TEXT_ROLES: ReadonlySet<string> = new Set(["placeholder", "shape"])
// Line spacing multiples (a:spcPct of a single line).
export const LINE_SPACINGS: readonly number[] = [1, 1.15, 1.5, 2, 2.5, 3]

// A choice of a menu or a row of buttons; `odp`: a save as .odp can write it.
export interface TextChoice<V> {
	readonly value: V
	readonly label: PreviewKey
	readonly odp: boolean
}

// The choices a deck of `format` offers.
export function offeredChoices<V>(choices: readonly TextChoice<V>[], format: OpenInfo["format"]): readonly TextChoice<V>[] {
	return format === "odp" ? choices.filter(choice => choice.odp) : choices
}

export type OfferedAlign = Extract<ParaProps["algn"], "l" | "ctr" | "r" | "just" | "dist">

export const ALIGNS: readonly TextChoice<OfferedAlign>[] = [
	{ value: "l", label: "previewDocxAlignStart", odp: true },
	{ value: "ctr", label: "previewDocxAlignCenter", odp: true },
	{ value: "r", label: "previewDocxAlignEnd", odp: true },
	{ value: "just", label: "previewDocxAlignJustify", odp: true },
	{ value: "dist", label: "previewPptxTextAlignDistributed", odp: false }
]

// What these groups need of the editor (the ribbon context's editor, with the session and the text store).
export interface TextRibbonEditor {
	readonly info: OpenInfo
	readonly render: SlideRender | undefined
	readonly selection: ShapeSelection
	readonly session: PresentationSessionApi
	readonly text: TextEditing
	command(op: DeckOp): Promise<CommandResult>
}

export function editorOf(context: PresentationRibbonContext): TextRibbonEditor | undefined {
	const editor = (context as { readonly editor?: Partial<TextRibbonEditor> }).editor

	return editor?.session === undefined || editor.text === undefined ? undefined : (editor as TextRibbonEditor)
}

export function presentationTextLabels(t: TFunction<"preview">): TextEditorLabels {
	return { editor: t("previewPptxTextEditorLabel") }
}

// The command target: the open body, or the text-bearing shapes selected.
export interface TextTarget {
	readonly enabled: boolean
	// `run`, `paragraph` and `list` are the open body's format; without one they are empty, which says nothing is mixed.
	readonly formatted: boolean
	readonly run: Partial<RunProps>
	readonly paragraph: Partial<ParaProps>
	readonly list: TextEditFormat["list"]
	readonly bodyPr: Partial<TextBodyProps>
	apply(make: (defaults: TextDefaults) => TextCommand): void
	// A patch, or one made per box from that box's own a:bodyPr.
	setBodyPr(patch: Partial<TextBodyProps> | ((own: Partial<TextBodyProps>) => Partial<TextBodyProps>)): void
	// The a:bodyPr the target's boxes hold alike: the open body's, or what the selected shapes share.
	readBodyPr(): Promise<Partial<TextBodyProps>>
	// What each paragraph of the target shows (its own a:pPr over its level's): the open body's selected paragraphs, or
	// every paragraph of the selected shapes.
	readParagraphs(): Promise<readonly ParaProps[]>
}

export const THEME_FONTS: readonly { readonly value: string; readonly label: PreviewKey }[] = [
	{ value: "+mj-lt", label: "previewPptxTextThemeHeadings" },
	{ value: "+mn-lt", label: "previewPptxTextThemeBody" }
]

export const UNDERLINES: readonly TextChoice<NonNullable<RunProps["u"]>>[] = [
	{ value: "none", label: "previewPptxTextUnderlineNone", odp: true },
	{ value: "sng", label: "previewPptxTextUnderlineSingle", odp: true },
	{ value: "words", label: "previewPptxTextUnderlineWords", odp: false },
	{ value: "dbl", label: "previewPptxTextUnderlineDouble", odp: true },
	{ value: "heavy", label: "previewPptxTextUnderlineHeavy", odp: true },
	{ value: "dotted", label: "previewPptxTextUnderlineDotted", odp: true },
	{ value: "dottedHeavy", label: "previewPptxTextUnderlineDottedHeavy", odp: true },
	{ value: "dash", label: "previewPptxTextUnderlineDash", odp: true },
	{ value: "dashHeavy", label: "previewPptxTextUnderlineDashHeavy", odp: true },
	{ value: "dashLong", label: "previewPptxTextUnderlineDashLong", odp: true },
	{ value: "dashLongHeavy", label: "previewPptxTextUnderlineDashLongHeavy", odp: true },
	{ value: "dotDash", label: "previewPptxTextUnderlineDotDash", odp: true },
	{ value: "dotDashHeavy", label: "previewPptxTextUnderlineDotDashHeavy", odp: true },
	{ value: "dotDotDash", label: "previewPptxTextUnderlineDotDotDash", odp: true },
	{ value: "dotDotDashHeavy", label: "previewPptxTextUnderlineDotDotDashHeavy", odp: true },
	{ value: "wavy", label: "previewPptxTextUnderlineWavy", odp: true },
	{ value: "wavyHeavy", label: "previewPptxTextUnderlineWavyHeavy", odp: true },
	{ value: "wavyDbl", label: "previewPptxTextUnderlineWavyDouble", odp: true }
]

// Character spacing: Word's steps (twips) as a:rPr@spc (hundredths of a point).
export function spcOf(twips: number): number {
	return twips * 5
}

export const CASES: readonly { readonly value: NonNullable<RunProps["cap"]>; readonly label: PreviewKey }[] = [
	{ value: "none", label: "previewPptxTextCaseNone" },
	{ value: "small", label: "previewDocxSmallCaps" },
	{ value: "all", label: "previewDocxAllCaps" }
]

// The six-digit colour of a run's solid fill or highlight, when it is one.
export function solidRgb(color: RunProps["fill"] | RunProps["highlight"]): string | undefined {
	if (color === undefined || color === "none") return undefined
	if (color.kind === "srgb") return color.rgb
	if (color.kind === "solid") return color.color.kind === "srgb" ? color.color.rgb : undefined

	return undefined
}

export const BULLETS: readonly { readonly bullet: Bullet; readonly font?: string; readonly label: PreviewKey }[] = [
	{ bullet: { kind: "char", char: "•" }, font: "Arial", label: "previewPptxTextBulletFilledRound" },
	{ bullet: { kind: "char", char: "o" }, font: "Courier New", label: "previewPptxTextBulletHollowRound" },
	{ bullet: { kind: "char", char: "▪" }, font: "Arial", label: "previewPptxTextBulletFilledSquare" },
	{ bullet: { kind: "char", char: "✓" }, font: "Segoe UI Symbol", label: "previewPptxTextBulletCheck" },
	{ bullet: { kind: "char", char: "➢" }, font: "Segoe UI Symbol", label: "previewPptxTextBulletArrow" }
]

export const NUMBERINGS: readonly { readonly scheme: string; readonly label: PreviewKey }[] = [
	{ scheme: "arabicPeriod", label: "previewPptxTextNumberArabicPeriod" },
	{ scheme: "arabicParenR", label: "previewPptxTextNumberArabicParenR" },
	{ scheme: "romanUcPeriod", label: "previewPptxTextNumberRomanUcPeriod" },
	{ scheme: "romanLcPeriod", label: "previewPptxTextNumberRomanLcPeriod" },
	{ scheme: "alphaUcPeriod", label: "previewPptxTextNumberAlphaUcPeriod" },
	{ scheme: "alphaLcPeriod", label: "previewPptxTextNumberAlphaLcPeriod" },
	{ scheme: "alphaLcParenR", label: "previewPptxTextNumberAlphaLcParenR" }
]

export const DIRECTIONS: readonly TextChoice<TextBodyProps["vertical"]>[] = [
	{ value: "horz", label: "previewPptxTextDirectionHorizontal", odp: true },
	{ value: "vert", label: "previewPptxTextDirectionRotate90", odp: true },
	{ value: "vert270", label: "previewPptxTextDirectionRotate270", odp: true },
	{ value: "wordArtVert", label: "previewPptxTextDirectionStacked", odp: false }
]

export const ANCHORS: readonly { readonly value: TextBodyProps["anchor"]; readonly label: PreviewKey }[] = [
	{ value: "t", label: "previewPptxTextAnchorTop" },
	{ value: "ctr", label: "previewPptxTextAnchorMiddle" },
	{ value: "b", label: "previewPptxTextAnchorBottom" }
]

// The link on the selected text: a web or email address (http, https, mailto) as the deck stores it (spaces
// percent-encoded; presentationHref), or a slide of the deck.
export function linkOfChoice(kind: "url" | "slide", url: string, slide: string, info: OpenInfo): Action | null {
	if (kind === "url") {
		const href = presentationHref(url)

		return href === undefined ? null : { kind: "url", href }
	}

	const ref = info.slides.find(entry => String(entry.ref) === slide)?.ref

	return ref === undefined ? null : { kind: "slide", slide: ref }
}
