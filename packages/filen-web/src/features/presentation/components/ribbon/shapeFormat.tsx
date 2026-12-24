import { useTranslation } from "react-i18next"
import { PaintBucketIcon, PaletteIcon, PenLineIcon, ShapesIcon, SparklesIcon } from "lucide-react"
import { SHAPE_GALLERY, type DeckOp, type FillProps, type ShapeGalleryGroup } from "@filen/office/core/presentation"
import { selectedShapes, useShapeSelection, type SlideShape } from "@filen/office/react/presentation"
import { Button } from "@/components/ui/button"
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger
} from "@/components/ui/dropdown-menu"
import { DocxColorGrid } from "@/features/office/components/officeColorGrid"
import { ShapeThumbnail } from "@/features/office/components/shapeGallery"
import { SHAPE_GROUP_KEYS, SHAPE_PRESET_LABELS } from "@/features/office/lib/shapeGallery"
import { RibbonMenuTrigger } from "@/features/office/components/ribbon/ribbonControls"
import { OUTLINE_WEIGHTS, keepFocus } from "@/features/office/lib/officeControls"
import { useCommandMenuFocus } from "@/features/preview/components/docxInsert.logic"
import { DocxColorButton } from "@/features/preview/components/docxFormatControls"
import { STANDARD_PRESENTATION_SWATCHES, type PresentationSwatch } from "@/features/presentation/components/design/design.logic"
import {
	FormatShapeDialog,
	formats,
	useFormatTargets,
	useThemeColors,
	type FormatSection
} from "@/features/presentation/components/ribbon/formatShapeDialog"
import { useRibbonDialog } from "@/features/presentation/components/ribbon/ribbonDialogs"
import { MergeShapesControl } from "@/features/presentation/components/ribbon/mergeShapes"
import { editsPoints, shapePoints } from "@/features/presentation/components/ribbon/shapePoints"
import {
	ARROWHEADS,
	ARROW_PRESETS,
	DASHES,
	EMU_PER_PT,
	GLOW_SIZES,
	INNER_SHADOWS,
	OUTER_SHADOWS,
	BEVELS,
	REFLECTIONS,
	SOFT_EDGES,
	STYLE_VARIANTS,
	bevelOp,
	effectsOp,
	glowEffect,
	lineEnd,
	lineOp,
	offersEffect,
	pickedSwatch,
	propsOp,
	softEdgeEffect,
	styleOp,
	styleSwatch,
	type EffectFamily,
	type EffectPreset
} from "@/features/presentation/components/ribbon/shapeFormat.logic"
import { sizeGroup } from "@/features/presentation/components/ribbon/sizeControls"
import type { PresentationGroups, PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import { wordArtGroups } from "@/features/presentation/components/ribbon/wordArt"
import type { PreviewKey } from "@/lib/i18n"

// The Shape Format tab: Shape Styles (theme-coloured fill, line, effect and text colour sets), the fill and the outline
// (theme and standard colours, weight, dashes, arrowheads, More Options in Format Shape), Shape Effects (shadow, glow,
// soft edges, reflection) of the selected shapes, one step for all of them, and their size. An outline pick changes that
// field of each shape's line and keeps the rest; an effect pick replaces the effects of its kind and keeps the others.
// Theme colours are written as scheme colours (a theme change recolours them); ODP takes sRGB and only an outer
// shadow of the effects.

const BUTTON = 30
const MENU = 44

function solid(swatch: PresentationSwatch): FillProps {
	return { kind: "solid", color: swatch.model }
}

// Format Shape, at a section, through the ribbon's dialog host.
function useFormatDialog(editor: PresentationRibbonEditor) {
	const dialog = useRibbonDialog(editor)

	return {
		view: dialog.view,
		open: (section: FormatSection): void => {
			dialog.open((live, close) => (
				<FormatShapeDialog
					editor={live}
					section={section}
					onClose={close}
				/>
			))
		}
	}
}

function FillControl({ editor, more }: { editor: PresentationRibbonEditor; more: (section: FormatSection) => void }) {
	const { t } = useTranslation("preview")
	const { slide, ids } = useFormatTargets(editor)
	const { rows } = useThemeColors(editor)

	return (
		<DocxColorButton
			label={t("previewPptxShapeFill")}
			icon={<PaintBucketIcon />}
			rgb={undefined}
			disabled={slide === undefined || ids.length === 0}
		>
			{close => (
				<div className="flex flex-col gap-2">
					<DocxColorGrid
						theme={rows}
						standard={STANDARD_PRESENTATION_SWATCHES}
						chosen={undefined}
						none={{ label: t("previewPptxShapeNoFill"), key: "none" }}
						onPick={swatch => {
							close()

							const picked = swatch === null ? undefined : pickedSwatch(rows, swatch.key)
							const op =
								slide === undefined || (swatch !== null && picked === undefined)
									? undefined
									: propsOp(slide, ids, { fill: picked === undefined ? "none" : solid(picked) })

							if (op !== undefined) void editor.command(op)
						}}
					/>
					<Button
						variant="ghost"
						size="sm"
						className="justify-start text-xs"
						onMouseDown={keepFocus}
						onClick={() => {
							close()
							more("fill")
						}}
					>
						{t("previewPptxShapeMoreFill")}
					</Button>
				</div>
			)}
		</DocxColorButton>
	)
}

// The outline of the selected shapes `targets` takes (Picture Border on the Picture tab: `label`, no More Lines).
export function OutlineControl({
	editor,
	more,
	targets,
	label = "previewPptxShapeOutline"
}: {
	editor: PresentationRibbonEditor
	more?: (section: FormatSection) => void
	targets?: (shape: SlideShape) => boolean
	label?: PreviewKey
}) {
	const { t } = useTranslation("preview")
	const { slide, ids } = useFormatTargets(editor, targets)
	const { rows } = useThemeColors(editor)
	const send = (op: DeckOp | undefined): void => {
		if (op !== undefined) void editor.command(op)
	}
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
			label={t(label)}
			icon={<PenLineIcon />}
			rgb={undefined}
			disabled={slide === undefined || ids.length === 0}
		>
			{close => (
				<div className="flex max-h-[min(36rem,70dvh)] flex-col gap-2 overflow-y-auto">
					<DocxColorGrid
						theme={rows}
						standard={STANDARD_PRESENTATION_SWATCHES}
						chosen={undefined}
						none={{ label: t("previewPptxShapeNoOutline"), key: "none" }}
						onPick={swatch => {
							close()

							if (slide === undefined) return
							if (swatch === null) {
								send(propsOp(slide, ids, { ln: "none" }))

								return
							}

							const picked = pickedSwatch(rows, swatch.key)

							if (picked !== undefined) send(lineOp(slide, ids, { fill: solid(picked) }))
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
									if (slide !== undefined) send(lineOp(slide, ids, { w: Math.round(points * EMU_PER_PT) }))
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
									if (slide !== undefined) send(lineOp(slide, ids, { dash: dash.value }))
								},
								close
							)
						)}
					</div>
					<p className="text-xs text-muted-foreground">{t("previewPptxShapeArrows")}</p>
					<div
						role="group"
						aria-label={t("previewPptxShapeArrows")}
						className="grid grid-cols-2 gap-1"
					>
						{ARROW_PRESETS.map(preset =>
							option(
								`${preset.head}-${preset.tail}`,
								t("previewPptxShapeArrowPair", {
									begin: t(ARROWHEADS.find(arrow => arrow.value === preset.head)?.label ?? "previewPptxShapeArrowNone"),
									end: t(ARROWHEADS.find(arrow => arrow.value === preset.tail)?.label ?? "previewPptxShapeArrowNone")
								}),
								() => {
									if (slide !== undefined)
										send(lineOp(slide, ids, { head: lineEnd(preset.head), tail: lineEnd(preset.tail) }))
								},
								close
							)
						)}
					</div>
					{more === undefined
						? null
						: option(
								"more",
								t("previewPptxShapeMoreLine"),
								() => {
									more("line")
								},
								close
							)}
				</div>
			)}
		</DocxColorButton>
	)
}

const EFFECT_MENUS: readonly { readonly family: EffectFamily; readonly label: PreviewKey; readonly none: PreviewKey }[] = [
	{ family: "shadow", label: "previewPptxShapeShadow", none: "previewPptxShapeNoShadow" },
	{ family: "glow", label: "previewPptxShapeGlow", none: "previewPptxShapeNoGlow" },
	{ family: "softEdge", label: "previewPptxShapeSoftEdges", none: "previewPptxShapeNoSoftEdges" },
	{ family: "reflection", label: "previewPptxShapeReflection", none: "previewPptxShapeNoReflection" }
]

// The effects of the selected shapes `targets` takes (Picture Effects on the Picture tab: `label`).
export function EffectsControl({
	editor,
	targets,
	label = "previewPptxShapeEffects"
}: {
	editor: PresentationRibbonEditor
	targets?: (shape: SlideShape) => boolean
	label?: PreviewKey
}) {
	const { t } = useTranslation("preview")
	const focus = useCommandMenuFocus()
	const { slide, ids } = useFormatTargets(editor, targets)
	const { odp, base } = useThemeColors(editor)
	const accents = base.filter(swatch => swatch.key.startsWith("theme:accent"))
	const run = (family: EffectFamily, effect: Parameters<typeof effectsOp>[3]): void => {
		focus.kept()

		const op = slide === undefined ? undefined : effectsOp(slide, ids, family, effect)

		if (op !== undefined) void editor.command(op)
	}
	const runBevel = (prst: Parameters<typeof bevelOp>[2]): void => {
		focus.kept()

		const op = slide === undefined ? undefined : bevelOp(slide, ids, prst)

		if (op !== undefined) void editor.command(op)
	}
	const presets = (family: EffectFamily, list: readonly EffectPreset[]) =>
		list.map(preset => (
			<DropdownMenuItem
				key={preset.id}
				className="text-xs"
				onClick={() => {
					run(family, preset.effect)
				}}
			>
				{t(preset.label)}
			</DropdownMenuItem>
		))

	return (
		<DropdownMenu onOpenChange={focus.opened}>
			<RibbonMenuTrigger
				label={t(label)}
				icon={<SparklesIcon />}
				disabled={slide === undefined || ids.length === 0}
			/>
			<DropdownMenuContent
				finalFocus={focus.finalFocus}
				data-preview-surface
			>
				{EFFECT_MENUS.filter(menu => offersEffect(menu.family, odp)).map(menu => (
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
							{menu.family === "shadow" ? (
								<>
									<DropdownMenuGroup>
										<DropdownMenuLabel>{t("previewPptxShapeShadowOuter")}</DropdownMenuLabel>
										{presets("shadow", OUTER_SHADOWS)}
									</DropdownMenuGroup>
									{odp ? null : (
										<DropdownMenuGroup>
											<DropdownMenuLabel>{t("previewPptxShapeShadowInner")}</DropdownMenuLabel>
											{presets("shadow", INNER_SHADOWS)}
										</DropdownMenuGroup>
									)}
								</>
							) : null}
							{menu.family === "glow" ? (
								<div className="grid grid-cols-4 gap-0.5 p-1">
									{accents.flatMap(swatch =>
										GLOW_SIZES.map(points => (
											<DropdownMenuItem
												key={`${swatch.key}:${String(points)}`}
												aria-label={t("previewPptxShapeGlowVariation", {
													color: t(swatch.label.name),
													points
												})}
												className="justify-center p-1"
												onClick={() => {
													run("glow", glowEffect(swatch, points, odp))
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
							{menu.family === "softEdge"
								? SOFT_EDGES.map(points => (
										<DropdownMenuItem
											key={points}
											className="text-xs"
											onClick={() => {
												run("softEdge", softEdgeEffect(points))
											}}
										>
											{t("previewPptxShapeOutlinePoints", { points })}
										</DropdownMenuItem>
									))
								: null}
							{menu.family === "reflection" ? presets("reflection", REFLECTIONS) : null}
						</DropdownMenuSubContent>
					</DropdownMenuSub>
				))}
				{/* ODF draws 3D only in a dr3d:scene, which a drawing shape cannot take. */}
				{odp ? null : (
					<DropdownMenuSub>
						<DropdownMenuSubTrigger>{t("previewPptxShapeBevelEffect")}</DropdownMenuSubTrigger>
						<DropdownMenuSubContent
							data-preview-surface
							className="max-h-[min(32rem,70dvh)]"
						>
							<DropdownMenuItem
								className="text-xs"
								onClick={() => {
									runBevel(undefined)
								}}
							>
								{t("previewPptxShapeNoBevel")}
							</DropdownMenuItem>
							<DropdownMenuSeparator />
							{BEVELS.map(bevel => (
								<DropdownMenuItem
									key={bevel.prst}
									className="text-xs"
									onClick={() => {
										runBevel(bevel.prst)
									}}
								>
									{t(bevel.label)}
								</DropdownMenuItem>
							))}
						</DropdownMenuSubContent>
					</DropdownMenuSub>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

// The Shape Styles gallery: each theme colour (Text 1, Accent 1-6) in each variant, on the theme's background.
function StylesControl({ editor }: { editor: PresentationRibbonEditor }) {
	const { t } = useTranslation("preview")
	const focus = useCommandMenuFocus()
	const state = useShapeSelection(editor.selection)
	const shapes = selectedShapes(editor.render, state).filter(formats)
	const slide = editor.render?.ref
	const { odp, base } = useThemeColors(editor)
	const background = base.find(swatch => swatch.key === "theme:bg1")
	const text = base.find(swatch => swatch.key === "theme:tx1")
	const colors = base.filter(swatch => swatch.key !== "theme:bg1")

	return (
		<DropdownMenu onOpenChange={focus.opened}>
			<RibbonMenuTrigger
				label={t("previewPptxShapeStyleGallery")}
				icon={<PaletteIcon />}
				disabled={slide === undefined || shapes.length === 0 || background === undefined || text === undefined}
			/>
			<DropdownMenuContent
				finalFocus={focus.finalFocus}
				data-preview-surface
				className="w-auto max-w-[calc(100vw-2rem)]"
			>
				{background === undefined || text === undefined
					? null
					: STYLE_VARIANTS.map(variant => (
							<DropdownMenuGroup key={variant.value}>
								<DropdownMenuLabel>{t(variant.label)}</DropdownMenuLabel>
								<div className="grid grid-cols-7 gap-0.5 px-1 pb-1">
									{colors.map(color => {
										const look = styleSwatch(variant.value, color, background)

										return (
											<DropdownMenuItem
												key={color.key}
												aria-label={t("previewPptxShapeStyleItem", {
													style: t(variant.label),
													color: t(color.label.name)
												})}
												className="justify-center p-1"
												onClick={() => {
													focus.kept()

													const op =
														slide === undefined
															? undefined
															: styleOp(slide, shapes, variant.value, color, { background, text }, odp)

													if (op !== undefined) void editor.command(op)
												}}
											>
												<span
													aria-hidden="true"
													className="h-5 w-7 rounded-sm border-2"
													style={{ background: look.background, borderColor: look.border }}
												/>
											</DropdownMenuItem>
										)
									})}
								</div>
							</DropdownMenuGroup>
						))}
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

// Change Shape: the selected shapes' outline replaced by a preset's at its default adjustments (lines keep theirs, their
// ends are what they edit); Edit Points: the one selected shape's outline on the slide, its points to drag.
function EditShapeControl({ editor }: { editor: PresentationRibbonEditor }) {
	const { t } = useTranslation("preview")
	const focus = useCommandMenuFocus()
	const state = useShapeSelection(editor.selection)
	const selected = selectedShapes(editor.render, state)
	const slide = editor.render?.ref
	const ids = selected.filter(shape => formats(shape) && shape.line !== true).map(shape => shape.id)
	const only = selected.length === 1 && selected[0] !== undefined && editsPoints(selected[0]) ? selected[0] : undefined
	const groups = (Object.keys(SHAPE_GALLERY) as ShapeGalleryGroup[]).filter(group => group !== "lines")

	return (
		<DropdownMenu
			onOpenChange={focus.opened}
			onOpenChangeComplete={focus.closed}
		>
			<RibbonMenuTrigger
				label={t("previewPptxShapeEditShape")}
				icon={<ShapesIcon />}
				disabled={slide === undefined || ids.length === 0}
			/>
			<DropdownMenuContent
				finalFocus={focus.finalFocus}
				data-preview-surface
			>
				<DropdownMenuSub>
					<DropdownMenuSubTrigger>{t("previewPptxShapeChangeShape")}</DropdownMenuSubTrigger>
					<DropdownMenuSubContent
						data-preview-surface
						className="max-h-96 w-[19.5rem] overflow-y-auto"
					>
						{groups.map((group, index) => (
							<DropdownMenuGroup key={group}>
								{index === 0 ? null : <DropdownMenuSeparator />}
								<DropdownMenuLabel>{t(SHAPE_GROUP_KEYS[group])}</DropdownMenuLabel>
								<div className="grid grid-cols-9 gap-0.5 px-1 pb-1">
									{SHAPE_GALLERY[group].map(preset => {
										const label = t(SHAPE_PRESET_LABELS[preset])

										return (
											<DropdownMenuItem
												key={preset}
												aria-label={label}
												title={label}
												className="size-8 justify-center p-0"
												onClick={() => {
													focus.kept()

													const op =
														slide === undefined
															? undefined
															: propsOp(slide, ids, { geometry: { kind: "preset", preset, guides: [] } })

													if (op !== undefined) void editor.command(op)
												}}
											>
												<ShapeThumbnail preset={preset} />
											</DropdownMenuItem>
										)
									})}
								</div>
							</DropdownMenuGroup>
						))}
					</DropdownMenuSubContent>
				</DropdownMenuSub>
				<DropdownMenuItem
					disabled={only === undefined}
					onClick={() => {
						if (only === undefined || slide === undefined) return

						// After the menu gives focus back, so the slide keeps it for the points.
						focus.afterClose(() => {
							shapePoints.edit(slide, only)
						})
					}}
				>
					{t("previewPptxShapeEditPoints")}
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

function StyleGroup({ editor }: { editor: PresentationRibbonEditor }) {
	const dialog = useFormatDialog(editor)

	return (
		<>
			<StylesControl editor={editor} />
			<FillControl
				editor={editor}
				more={dialog.open}
			/>
			<OutlineControl
				editor={editor}
				more={dialog.open}
			/>
			<EffectsControl editor={editor} />
			{dialog.view}
		</>
	)
}

export const shapeFormatGroups: PresentationGroups = context => {
	const editor = context.editor

	if (editor === undefined || !context.editable) return []

	return [
		{
			id: "editShape",
			label: context.t("previewPptxShapeEditShape", { ns: "preview" }),
			icon: ShapesIcon,
			width: 2 * MENU,
			priority: 4,
			content: (
				<>
					<EditShapeControl editor={editor} />
					<MergeShapesControl editor={editor} />
				</>
			)
		},
		{
			id: "shapeStyles",
			label: context.t("previewPptxShapeStyles", { ns: "preview" }),
			icon: PaintBucketIcon,
			width: 2 * BUTTON + 2 * MENU,
			priority: 4,
			content: <StyleGroup editor={editor} />
		},
		...wordArtGroups(context),
		sizeGroup(context, editor, "shapeSize", formats)
	]
}
