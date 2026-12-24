import { useTranslation } from "react-i18next"
import { BaselineIcon, SparklesIcon, TypeOutlineIcon, WandSparklesIcon } from "lucide-react"
import { patchRunEffects, patchRunLine, setRunProps, setRunWordArt, type Effect } from "@filen/office/core/presentation"
import { Button } from "@/components/ui/button"
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger
} from "@/components/ui/dropdown-menu"
import { DocxColorGrid } from "@/features/office/components/officeColorGrid"
import { RibbonMenuTrigger } from "@/features/office/components/ribbon/ribbonControls"
import { OUTLINE_WEIGHTS, keepFocus } from "@/features/office/lib/officeControls"
import { useCommandMenuFocus } from "@/features/preview/components/docxInsert.logic"
import { DocxColorButton } from "@/features/preview/components/docxFormatControls"
import { STANDARD_PRESENTATION_SWATCHES, type PresentationSwatch } from "@/features/presentation/components/design/design.logic"
import { useThemeColors } from "@/features/presentation/components/ribbon/formatShapeDialog"
import { editorOf, type TextRibbonEditor, type TextTarget } from "@/features/presentation/components/ribbon/homeText.logic"
import { useTextTarget } from "@/features/presentation/components/ribbon/homeTextControls"
import {
	DASHES,
	EFFECT_KINDS,
	EMU_PER_PT,
	GLOW_SIZES,
	OUTER_SHADOWS,
	REFLECTIONS,
	glowEffect,
	pickedSwatch
} from "@/features/presentation/components/ribbon/shapeFormat.logic"
import type { PresentationGroups, PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import {
	WORDART_PRESETS,
	gradientTextCss,
	gradientTextFill,
	slotSwatches,
	wordArtLook,
	wordArtNames,
	wordArtStyle,
	type TextEffectFamily
} from "@/features/presentation/components/ribbon/wordArt.logic"
import type { PreviewKey } from "@/lib/i18n"

// The Shape Format tab's WordArt Styles: the WordArt gallery (Clear WordArt included), Text Fill (theme and standard
// colours, gradients), Text Outline (colour, weight, dashes) and Text Effects (shadow, reflection, glow) of the text:
// the open body's selection, else the whole text of the selected text shapes, as the Home tab's Font group formats
// it. An ODP deck's text styles are written with one solid colour per run and no outline or effects, so it has no
// such group; its text colour is the Home tab's Font Color.

const BUTTON = 30
const MENU = 44

interface Props {
	readonly editor: PresentationRibbonEditor
	readonly target: TextTarget
}

function GalleryControl({ editor, target }: Props) {
	const { t } = useTranslation("preview")
	const focus = useCommandMenuFocus()
	const { base } = useThemeColors(editor)
	const swatchOf = slotSwatches(base)
	// The styles show on the deck's own background, whatever the app's theme.
	const page = `#${swatchOf("bg1")?.rgb ?? "FFFFFF"}`
	const name = (slot: Parameters<typeof swatchOf>[0] | undefined): string => {
		const swatch = slot === undefined ? undefined : swatchOf(slot)

		return swatch === undefined ? "" : t(swatch.label.name)
	}

	return (
		<DropdownMenu onOpenChange={focus.opened}>
			<RibbonMenuTrigger
				label={t("previewPptxWordArtGallery")}
				icon={<WandSparklesIcon />}
				disabled={!target.enabled}
			/>
			<DropdownMenuContent
				finalFocus={focus.finalFocus}
				data-preview-surface
				className="w-auto max-w-[calc(100vw-2rem)]"
			>
				<div className="grid grid-cols-5 gap-0.5 p-1">
					{WORDART_PRESETS.map(preset => {
						const style = wordArtStyle(preset, swatchOf)
						const look = wordArtLook(preset, swatchOf)

						if (style === undefined || look === undefined) return null

						const names = wordArtNames(preset)

						return (
							<DropdownMenuItem
								key={preset.id}
								aria-label={t(preset.label, {
									fill: name(names.fill),
									outline: name(names.outline),
									glow: name(names.glow)
								})}
								className="justify-center p-1"
								onClick={() => {
									focus.kept()
									target.apply(defaults => setRunWordArt(style, defaults))
								}}
							>
								<span
									aria-hidden="true"
									className="flex size-8 rounded-sm text-2xl leading-none font-bold ring-1 ring-border"
									style={{ backgroundColor: page }}
								>
									<span
										className="flex size-full items-center justify-center"
										style={{
											color: look.color,
											...(look.background === undefined
												? {}
												: {
														backgroundImage: look.background,
														backgroundClip: "text",
														WebkitBackgroundClip: "text"
													}),
											...(look.stroke === undefined ? {} : { WebkitTextStroke: `1px ${look.stroke}` }),
											...(look.shadow === undefined ? {} : { textShadow: look.shadow })
										}}
									>
										A
									</span>
								</span>
							</DropdownMenuItem>
						)
					})}
				</div>
				<DropdownMenuSeparator />
				<DropdownMenuItem
					className="text-xs"
					onClick={() => {
						focus.kept()
						target.apply(defaults => setRunWordArt(undefined, defaults))
					}}
				>
					{t("previewPptxWordArtClear")}
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

function TextFillControl({ editor, target }: Props) {
	const { t } = useTranslation("preview")
	const { rows, base } = useThemeColors(editor)
	const gradients = base.filter(swatch => swatch.key !== "theme:bg1")

	return (
		<DocxColorButton
			label={t("previewPptxWordArtTextFill")}
			icon={<BaselineIcon />}
			rgb={undefined}
			disabled={!target.enabled}
		>
			{close => (
				<div className="flex flex-col gap-2">
					<DocxColorGrid
						theme={rows}
						standard={STANDARD_PRESENTATION_SWATCHES}
						chosen={undefined}
						none={{ label: t("previewPptxWordArtNoFill"), key: "none" }}
						onPick={swatch => {
							const picked = swatch === null ? undefined : pickedSwatch(rows, swatch.key)

							if (swatch !== null && picked === undefined) return

							close()
							target.apply(defaults =>
								setRunProps({ fill: picked === undefined ? "none" : { kind: "solid", color: picked.model } }, defaults)
							)
						}}
					/>
					{gradients.length === 0 ? null : (
						<>
							<p className="text-xs text-muted-foreground">{t("previewPptxWordArtGradients")}</p>
							<div
								role="group"
								aria-label={t("previewPptxWordArtGradients")}
								className="grid grid-cols-7 gap-1"
							>
								{gradients.map((swatch: PresentationSwatch) => (
									<Button
										key={swatch.key}
										variant="ghost"
										size="icon-sm"
										aria-label={t("previewPptxWordArtGradientItem", { color: t(swatch.label.name) })}
										onMouseDown={keepFocus}
										onClick={() => {
											close()
											target.apply(defaults => setRunProps({ fill: gradientTextFill(swatch) }, defaults))
										}}
									>
										<span
											aria-hidden="true"
											className="size-5 rounded-sm border"
											style={{ background: gradientTextCss(swatch) }}
										/>
									</Button>
								))}
							</div>
						</>
					)}
				</div>
			)}
		</DocxColorButton>
	)
}

function TextOutlineControl({ editor, target }: Props) {
	const { t } = useTranslation("preview")
	const { rows } = useThemeColors(editor)
	const option = (key: string, label: string, run: () => void, close: () => void) => (
		<Button
			key={key}
			variant="ghost"
			size="sm"
			className="justify-start text-xs"
			onMouseDown={keepFocus}
			onClick={() => {
				close()
				run()
			}}
		>
			{label}
		</Button>
	)

	return (
		<DocxColorButton
			label={t("previewPptxWordArtTextOutline")}
			icon={<TypeOutlineIcon />}
			rgb={undefined}
			disabled={!target.enabled}
		>
			{close => (
				<div className="flex max-h-[min(36rem,70dvh)] flex-col gap-2 overflow-y-auto">
					<DocxColorGrid
						theme={rows}
						standard={STANDARD_PRESENTATION_SWATCHES}
						chosen={undefined}
						none={{ label: t("previewPptxWordArtNoOutline"), key: "none" }}
						onPick={swatch => {
							const picked = swatch === null ? undefined : pickedSwatch(rows, swatch.key)

							if (swatch !== null && picked === undefined) return

							close()
							target.apply(defaults =>
								patchRunLine(picked === undefined ? "none" : { fill: { kind: "solid", color: picked.model } }, defaults)
							)
						}}
					/>
					<p className="text-xs text-muted-foreground">{t("previewPptxShapeOutlineWeight")}</p>
					<div
						role="group"
						aria-label={t("previewPptxShapeOutlineWeight")}
						className="grid grid-cols-3 gap-1"
					>
						{OUTLINE_WEIGHTS.map(points =>
							option(
								String(points),
								t("previewPptxShapeOutlinePoints", { points }),
								() => {
									target.apply(defaults => patchRunLine({ w: Math.round(points * EMU_PER_PT) }, defaults))
								},
								close
							)
						)}
					</div>
					<p className="text-xs text-muted-foreground">{t("previewPptxShapeDashes")}</p>
					<div
						role="group"
						aria-label={t("previewPptxShapeDashes")}
						className="grid grid-cols-2 gap-1"
					>
						{DASHES.map(dash =>
							option(
								dash.value,
								t(dash.label),
								() => {
									target.apply(defaults => patchRunLine({ dash: dash.value }, defaults))
								},
								close
							)
						)}
					</div>
				</div>
			)}
		</DocxColorButton>
	)
}

const TEXT_EFFECT_MENUS: readonly { readonly family: TextEffectFamily; readonly label: PreviewKey; readonly none: PreviewKey }[] = [
	{ family: "shadow", label: "previewPptxShapeShadow", none: "previewPptxShapeNoShadow" },
	{ family: "reflection", label: "previewPptxShapeReflection", none: "previewPptxShapeNoReflection" },
	{ family: "glow", label: "previewPptxShapeGlow", none: "previewPptxShapeNoGlow" }
]

function TextEffectsControl({ editor, target }: Props) {
	const { t } = useTranslation("preview")
	const focus = useCommandMenuFocus()
	const { base } = useThemeColors(editor)
	const accents = base.filter(swatch => swatch.key.startsWith("theme:accent"))
	const run = (family: TextEffectFamily, effect: Effect | undefined): void => {
		focus.kept()
		target.apply(defaults => patchRunEffects(EFFECT_KINDS[family], effect === undefined ? [] : [effect], defaults))
	}

	return (
		<DropdownMenu onOpenChange={focus.opened}>
			<RibbonMenuTrigger
				label={t("previewPptxWordArtTextEffects")}
				icon={<SparklesIcon />}
				disabled={!target.enabled}
			/>
			<DropdownMenuContent
				finalFocus={focus.finalFocus}
				data-preview-surface
			>
				{TEXT_EFFECT_MENUS.map(menu => (
					<DropdownMenuSub key={menu.family}>
						<DropdownMenuSubTrigger>{t(menu.label)}</DropdownMenuSubTrigger>
						<DropdownMenuSubContent
							data-preview-surface
							className="max-h-[min(32rem,70dvh)]"
						>
							<DropdownMenuItem
								className="text-xs"
								onClick={() => {
									run(menu.family, undefined)
								}}
							>
								{t(menu.none)}
							</DropdownMenuItem>
							<DropdownMenuSeparator />
							{menu.family === "shadow"
								? OUTER_SHADOWS.map(preset => (
										<DropdownMenuItem
											key={preset.id}
											className="text-xs"
											onClick={() => {
												run("shadow", preset.effect)
											}}
										>
											{t(preset.label)}
										</DropdownMenuItem>
									))
								: null}
							{menu.family === "reflection"
								? REFLECTIONS.map(preset => (
										<DropdownMenuItem
											key={preset.id}
											className="text-xs"
											onClick={() => {
												run("reflection", preset.effect)
											}}
										>
											{t(preset.label)}
										</DropdownMenuItem>
									))
								: null}
							{menu.family === "glow" ? (
								<div className="grid grid-cols-4 gap-0.5 p-1">
									{accents.flatMap(swatch =>
										GLOW_SIZES.map(points => (
											<DropdownMenuItem
												key={`${swatch.key}:${String(points)}`}
												aria-label={t("previewPptxShapeGlowVariation", { color: t(swatch.label.name), points })}
												className="justify-center p-1"
												onClick={() => {
													run("glow", glowEffect(swatch, points, false))
												}}
											>
												<span
													aria-hidden="true"
													className="size-5 rounded-sm bg-background"
													style={{ boxShadow: `0 0 ${String(Math.min(points, 8))}px #${swatch.rgb}` }}
												/>
											</DropdownMenuItem>
										))
									)}
								</div>
							) : null}
						</DropdownMenuSubContent>
					</DropdownMenuSub>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

function WordArtGroup({ editor, text, editable }: { editor: PresentationRibbonEditor; text: TextRibbonEditor; editable: boolean }) {
	const target = useTextTarget(text, editable)

	return (
		<>
			<GalleryControl
				editor={editor}
				target={target}
			/>
			<TextFillControl
				editor={editor}
				target={target}
			/>
			<TextOutlineControl
				editor={editor}
				target={target}
			/>
			<TextEffectsControl
				editor={editor}
				target={target}
			/>
		</>
	)
}

export const wordArtGroups: PresentationGroups = context => {
	const editor = context.editor
	const text = editorOf(context)

	if (editor === undefined || text === undefined || !context.editable || editor.info.format === "odp") return []

	return [
		{
			id: "wordArtStyles",
			label: context.t("previewPptxWordArtStyles", { ns: "preview" }),
			icon: WandSparklesIcon,
			width: 2 * BUTTON + 2 * MENU,
			priority: 4,
			content: (
				<WordArtGroup
					editor={editor}
					text={text}
					editable={context.editable}
				/>
			)
		}
	]
}
