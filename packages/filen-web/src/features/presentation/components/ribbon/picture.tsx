import { useEffect, useId, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import {
	CropIcon,
	FrameIcon,
	ImageIcon,
	PaletteIcon,
	RatioIcon,
	RefreshCcwIcon,
	SunMediumIcon,
	SwatchBookIcon,
	TextQuoteIcon
} from "lucide-react"
import {
	SHAPE_GALLERY,
	aspectRatioOp,
	fillOp,
	fitOp,
	oneStep,
	type DeckOp,
	type EdgeFractions,
	type PictureAdjust,
	type PlacedShape,
	type ShapeGalleryGroup,
	type ShapeRef
} from "@filen/office/core/presentation"
import type { PictureFormat, PresentationSessionApi } from "@filen/office/dom/presentation"
import { selectedShapes, useShapeSelection, type SlideShape } from "@filen/office/react/presentation"
import { FormDialog } from "@/components/dialogs/formDialog"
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
import { Field, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { RibbonButton, RibbonMenuTrigger } from "@/features/office/components/ribbon/ribbonControls"
import { ShapeThumbnail } from "@/features/office/components/shapeGallery"
import { SHAPE_GROUP_KEYS, SHAPE_PRESET_LABELS } from "@/features/office/lib/shapeGallery"
import { useCommandMenuFocus } from "@/features/preview/components/docxInsert.logic"
import { useThemeColors } from "@/features/presentation/components/ribbon/formatShapeDialog"
import {
	ASPECT_RATIOS,
	PICTURE_STYLES,
	RECOLOR_MODES,
	accentRecolors,
	pictureStyleProps,
	recolored,
	recolorOf,
	type Recolor
} from "@/features/presentation/components/ribbon/picture.logic"
import { EffectsControl, OutlineControl } from "@/features/presentation/components/ribbon/shapeFormat"
import { propsOp } from "@/features/presentation/components/ribbon/shapeFormat.logic"
import { AltTextDialog } from "@/features/presentation/components/ribbon/arrange"
import { PictureSourceMenu } from "@/features/presentation/components/ribbon/insertObjects"
import { useRibbonDialog } from "@/features/presentation/components/ribbon/ribbonDialogs"
import { sizeGroup } from "@/features/presentation/components/ribbon/sizeControls"
import type { PresentationGroups, PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import type { PreviewKey } from "@/lib/i18n"

// The Picture tab: corrections (brightness, contrast, transparency, grayscale), Color (a colour mode or a duotone of a
// theme colour), reset, Change Picture (this device or the drive, keeping the box), Picture Styles, Border and
// Effects, Crop (the canvas's crop handles), crop to a shape or an aspect ratio, Fill, Fit, crop by edge and alt text,
// on the one picture selected. Every command is one op. Each starts from the picture's own crop, adjustments and
// image size (one read as it runs or its dialog opens) and sends nothing when it would leave them as they are.

const BUTTON = 30
const MENU = 44

// The selected shapes the Size group sizes: pictures the slide may edit.
function isPicture(shape: SlideShape): boolean {
	return shape.role === "picture" && shape.lock === undefined
}

interface SelectedPicture {
	readonly target: ShapeRef
	readonly shape: SlideShape
}

function useSelectedPicture(editor: PresentationRibbonEditor): SelectedPicture | undefined {
	const state = useShapeSelection(editor.selection)
	const selected = selectedShapes(editor.render, state)
	const only = selected.length === 1 && selected[0]?.role === "picture" ? selected[0] : undefined
	const slide = editor.render?.ref

	return only === undefined || slide === undefined ? undefined : { target: { slide, id: only.id }, shape: only }
}

// The picture as the crop commands take it.
function placedPicture(shape: SlideShape): PlacedShape {
	return {
		id: shape.id,
		xfrm: shape.xfrm,
		...(shape.locks === undefined ? {} : { locks: shape.locks }),
		...(shape.space === undefined ? {} : { space: shape.space })
	}
}

// Runs the op `make` builds from the picture's format, read first (a read that fails runs nothing).
function withFormat(
	editor: PresentationRibbonEditor,
	picture: SelectedPicture | undefined,
	make: (format: PictureFormat) => DeckOp | undefined
): void {
	if (picture === undefined) return

	void editor.session.pictureFormat(picture.target).then(
		format => {
			const op = make(format)

			if (op !== undefined) void editor.command(op)
		},
		() => undefined
	)
}

// Whether the picture has a crop or an adjustment to reset (a file may hold ones of no effect).
function altered({ crop, adjust }: PictureFormat): boolean {
	const set = (value: number | undefined): boolean => value !== undefined && value !== 0

	return (
		(crop !== undefined && (set(crop.l) || set(crop.t) || set(crop.r) || set(crop.b))) ||
		(adjust !== undefined &&
			(set(adjust.brightness) ||
				set(adjust.contrast) ||
				set(adjust.alpha) ||
				adjust.grayscale === true ||
				adjust.biLevel !== undefined ||
				adjust.duotone !== undefined))
	)
}

// A percentage field's value (a decimal comma taken as a point), or undefined outside [min, max].
function percent(value: string, min: number, max: number): number | undefined {
	const trimmed = value.trim()
	const number = Number(trimmed === "" ? "0" : trimmed.replace(",", "."))

	return Number.isFinite(number) && number >= min && number <= max ? number : undefined
}

function NumberField({
	label,
	value,
	min,
	max,
	onChange
}: {
	label: PreviewKey
	value: string
	min: number
	max: number
	onChange: (value: string) => void
}) {
	const { t } = useTranslation("preview")
	const id = useId()
	const invalid = percent(value, min, max) === undefined

	return (
		<Field data-invalid={invalid}>
			<FieldLabel htmlFor={id}>{t(label)}</FieldLabel>
			<Input
				id={id}
				inputMode="decimal"
				value={value}
				aria-invalid={invalid}
				onChange={event => {
					onChange(event.target.value)
				}}
			/>
			{invalid ? <FieldError>{t("previewPptxValueRange", { min, max })}</FieldError> : null}
		</Field>
	)
}

// 1/100,000 of the box (or of 100 %) as the percentage a field shows.
function shown(value: number | undefined): string {
	return String((value ?? 0) / 1000)
}

function scaled(value: number | undefined): number {
	return Math.round((value ?? 0) * 1000)
}

// The picture's crop and adjustments, read once when its dialog opens; the dialog shows once they are known (a read
// that fails starts it from none).
function WithPictureFormat({
	session,
	target,
	children
}: {
	session: PresentationSessionApi
	target: ShapeRef
	children: (format: PictureFormat) => ReactNode
}) {
	const [format, setFormat] = useState<PictureFormat | undefined>(undefined)

	useEffect(() => {
		let live = true

		session.pictureFormat(target).then(
			read => {
				if (live) setFormat(read)
			},
			() => {
				if (live) setFormat({})
			}
		)

		return () => {
			live = false
		}
	}, [session, target])

	return format === undefined ? null : children(format)
}

// The percentages an edge's field takes: 0 to 99, and out to the file's own (negative pads the image inside its box).
function cropRange(current: number | undefined): { readonly min: number; readonly max: number } {
	const own = (current ?? 0) / 1000

	return { min: Math.min(0, own), max: Math.max(99, own) }
}

function CropDialog({
	target,
	crop: current,
	run,
	onClose
}: {
	target: ShapeRef
	crop: EdgeFractions | undefined
	run: (op: DeckOp) => void
	onClose: () => void
}) {
	const { t } = useTranslation("preview")
	const [edges, setEdges] = useState({ l: shown(current?.l), t: shown(current?.t), r: shown(current?.r), b: shown(current?.b) })
	const ranges = { l: cropRange(current?.l), t: cropRange(current?.t), r: cropRange(current?.r), b: cropRange(current?.b) }
	const value = (key: keyof typeof edges): number | undefined => percent(edges[key], ranges[key].min, ranges[key].max)
	const values = { l: value("l"), t: value("t"), r: value("r"), b: value("b") }
	const valid = Object.values(values).every(value => value !== undefined)
	const leaves = valid && (values.l ?? 0) + (values.r ?? 0) < 100 && (values.t ?? 0) + (values.b ?? 0) < 100
	const field = (key: keyof typeof edges, label: PreviewKey) => (
		<NumberField
			label={label}
			value={edges[key]}
			min={ranges[key].min}
			max={ranges[key].max}
			onChange={text => {
				setEdges(previous => ({ ...previous, [key]: text }))
			}}
		/>
	)

	return (
		<FormDialog
			open
			pending={false}
			title={t("previewPptxPictureCrop")}
			description={t("previewPptxPictureCropDescription")}
			submitLabel={t("previewPptxObjectsApply")}
			cancelLabel={t("previewPptxInsertCancel")}
			canSubmit={leaves}
			onOpenChange={open => {
				if (!open) onClose()
			}}
			onSubmit={event => {
				event.preventDefault()

				const crop = { l: scaled(values.l), t: scaled(values.t), r: scaled(values.r), b: scaled(values.b) }
				const none = crop.l === 0 && crop.t === 0 && crop.r === 0 && crop.b === 0
				const unchanged =
					crop.l === (current?.l ?? 0) &&
					crop.t === (current?.t ?? 0) &&
					crop.r === (current?.r ?? 0) &&
					crop.b === (current?.b ?? 0)

				if (!unchanged) run({ family: "picture", kind: "crop", target, crop: none ? undefined : crop })

				onClose()
			}}
		>
			<div className="grid grid-cols-2 gap-3">
				{field("l", "previewPptxPictureCropLeft")}
				{field("r", "previewPptxPictureCropRight")}
				{field("t", "previewPptxPictureCropTop")}
				{field("b", "previewPptxPictureCropBottom")}
			</div>
			{valid && !leaves ? <FieldError>{t("previewPptxPictureCropTooMuch")}</FieldError> : null}
		</FormDialog>
	)
}

function CorrectionsDialog({
	target,
	adjust: current,
	run,
	onClose
}: {
	target: ShapeRef
	adjust: PictureAdjust | undefined
	run: (op: DeckOp) => void
	onClose: () => void
}) {
	const { t } = useTranslation("preview")
	const [brightness, setBrightness] = useState(shown(current?.brightness))
	const [contrast, setContrast] = useState(shown(current?.contrast))
	const [transparency, setTransparency] = useState(shown(current?.alpha))
	const [grayscale, setGrayscale] = useState(current?.grayscale === true)
	const grayId = useId()
	const values = {
		brightness: percent(brightness, -100, 100),
		contrast: percent(contrast, -100, 100),
		transparency: percent(transparency, 0, 100)
	}
	const valid = Object.values(values).every(value => value !== undefined)

	return (
		<FormDialog
			open
			pending={false}
			title={t("previewPptxPictureCorrections")}
			description={t("previewPptxPictureCorrectionsDescription")}
			submitLabel={t("previewPptxObjectsApply")}
			cancelLabel={t("previewPptxInsertCancel")}
			canSubmit={valid}
			onOpenChange={open => {
				if (!open) onClose()
			}}
			onSubmit={event => {
				event.preventDefault()

				const next = {
					brightness: scaled(values.brightness),
					contrast: scaled(values.contrast),
					alpha: scaled(values.transparency)
				}
				const unchanged =
					next.brightness === (current?.brightness ?? 0) &&
					next.contrast === (current?.contrast ?? 0) &&
					next.alpha === (current?.alpha ?? 0) &&
					grayscale === (current?.grayscale === true)

				if (!unchanged) {
					// What the dialog does not show (bi-level, duotone) stays as the picture has it.
					const kept = {
						...(current?.biLevel === undefined ? {} : { biLevel: current.biLevel }),
						...(current?.duotone === undefined ? {} : { duotone: current.duotone })
					}

					run({
						family: "picture",
						kind: "adjust",
						target,
						adjust: {
							...kept,
							...(next.brightness === 0 ? {} : { brightness: next.brightness }),
							...(next.contrast === 0 ? {} : { contrast: next.contrast }),
							...(next.alpha === 0 ? {} : { alpha: next.alpha }),
							...(grayscale ? { grayscale: true } : {})
						}
					})
				}

				onClose()
			}}
		>
			<NumberField
				label="previewPptxPictureBrightness"
				value={brightness}
				min={-100}
				max={100}
				onChange={setBrightness}
			/>
			<NumberField
				label="previewPptxPictureContrast"
				value={contrast}
				min={-100}
				max={100}
				onChange={setContrast}
			/>
			<NumberField
				label="previewPptxPictureTransparency"
				value={transparency}
				min={0}
				max={100}
				onChange={setTransparency}
			/>
			<Field orientation="horizontal">
				<Switch
					id={grayId}
					checked={grayscale}
					onCheckedChange={setGrayscale}
				/>
				<Label htmlFor={grayId}>{t("previewPptxPictureGrayscale")}</Label>
			</Field>
		</FormDialog>
	)
}

// Color: PowerPoint's Recolor row (no recolor, grayscale, sepia, washout, black and white) and the dark and light
// variations of each accent, each replacing the picture's colour mode.
function ColorMenu({ editor, picture }: { editor: PresentationRibbonEditor; picture: SelectedPicture | undefined }) {
	const { t } = useTranslation("preview")
	const focus = useCommandMenuFocus()
	const { odp, base } = useThemeColors(editor)
	const modes = RECOLOR_MODES.filter(recolor => !odp || recolor.odp)
	const variations = odp ? [] : accentRecolors(base.filter(swatch => swatch.key.startsWith("theme:accent")))
	const pick = (recolor: Recolor): void => {
		focus.kept()
		withFormat(editor, picture, format => {
			if (picture === undefined || recolorOf(format.adjust, [recolor]) === recolor.id) return undefined

			return { family: "picture", kind: "adjust", target: picture.target, adjust: recolored(format.adjust, recolor) }
		})
	}

	return (
		<DropdownMenu
			onOpenChange={focus.opened}
			onOpenChangeComplete={focus.closed}
		>
			<RibbonMenuTrigger
				label={t("previewPptxPictureColor")}
				icon={<PaletteIcon />}
				disabled={picture === undefined}
			/>
			<DropdownMenuContent
				finalFocus={focus.finalFocus}
				data-preview-surface
				className="max-h-[min(32rem,70dvh)] w-auto"
			>
				<DropdownMenuGroup>
					<DropdownMenuLabel>{t("previewPptxPictureRecolor")}</DropdownMenuLabel>
					{modes.map(recolor => (
						<DropdownMenuItem
							key={recolor.id}
							className="text-xs"
							onClick={() => {
								pick(recolor)
							}}
						>
							{t(recolor.label)}
						</DropdownMenuItem>
					))}
				</DropdownMenuGroup>
				{variations.length === 0 ? null : (
					<>
						<DropdownMenuSeparator />
						<DropdownMenuGroup>
							<DropdownMenuLabel>{t("previewPptxPictureRecolorVariations")}</DropdownMenuLabel>
							<div className="grid grid-cols-6 gap-0.5 px-1 pb-1">
								{variations.map(recolor => {
									const rgb = `#${recolor.color.rgb}`
									const color = t(recolor.color.label.name)
									const label =
										recolor.variation === "dark"
											? t("previewPptxPictureRecolorDark", { color })
											: t("previewPptxPictureRecolorLight", { color })

									return (
										<DropdownMenuItem
											key={recolor.id}
											aria-label={label}
											title={label}
											className="justify-center p-1"
											onClick={() => {
												pick(recolor)
											}}
										>
											<span
												aria-hidden="true"
												className="h-5 w-7 rounded-sm border"
												style={{
													background:
														recolor.variation === "dark"
															? `linear-gradient(90deg, color-mix(in srgb, ${rgb} 55%, black), white)`
															: `linear-gradient(90deg, black, color-mix(in srgb, ${rgb} 45%, white))`
												}}
											/>
										</DropdownMenuItem>
									)
								})}
							</div>
						</DropdownMenuGroup>
					</>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

// The Picture Styles gallery: a frame, a shadow, soft edges or a reflection, some with an outline of their own.
function StylesMenu({ editor, picture }: { editor: PresentationRibbonEditor; picture: SelectedPicture | undefined }) {
	const { t } = useTranslation("preview")
	const focus = useCommandMenuFocus()
	const odp = editor.info.format === "odp"
	const styles = PICTURE_STYLES.filter(style => !odp || style.odp)

	return (
		<DropdownMenu
			onOpenChange={focus.opened}
			onOpenChangeComplete={focus.closed}
		>
			<RibbonMenuTrigger
				label={t("previewPptxPictureStyles")}
				icon={<SwatchBookIcon />}
				disabled={picture === undefined}
			/>
			<DropdownMenuContent
				finalFocus={focus.finalFocus}
				data-preview-surface
				className="max-h-[min(32rem,70dvh)]"
			>
				{styles.map(style => (
					<DropdownMenuItem
						key={style.id}
						className="text-xs"
						onClick={() => {
							focus.kept()

							const op =
								picture === undefined
									? undefined
									: propsOp(picture.target.slide, [picture.target.id], pictureStyleProps(style, odp))

							if (op !== undefined) void editor.command(op)
						}}
					>
						{t(style.label)}
					</DropdownMenuItem>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

// The crop commands beside Crop: to a shape (an ODP picture is a frame, its box its only outline), to an aspect ratio,
// Fill, Fit, and by edge in a dialog.
function CropMenu({
	editor,
	picture,
	onEdges
}: {
	editor: PresentationRibbonEditor
	picture: SelectedPicture | undefined
	onEdges: () => void
}) {
	const { t } = useTranslation("preview")
	const focus = useCommandMenuFocus()
	const odp = editor.info.format === "odp"
	const groups = (Object.keys(SHAPE_GALLERY) as ShapeGalleryGroup[]).filter(group => group !== "lines")
	const framed = (make: (shape: PlacedShape, format: PictureFormat) => DeckOp | undefined): void => {
		focus.kept()
		withFormat(editor, picture, format => (picture === undefined ? undefined : make(placedPicture(picture.shape), format)))
	}
	const slide = picture?.target.slide

	return (
		<DropdownMenu
			onOpenChange={focus.opened}
			onOpenChangeComplete={focus.closed}
		>
			<RibbonMenuTrigger
				label={t("previewPptxPictureCropOptions")}
				icon={<RatioIcon />}
				disabled={picture === undefined || slide === undefined}
			/>
			<DropdownMenuContent
				finalFocus={focus.finalFocus}
				data-preview-surface
			>
				{odp ? null : (
					<DropdownMenuSub>
						<DropdownMenuSubTrigger>{t("previewPptxPictureCropToShape")}</DropdownMenuSubTrigger>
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
															picture === undefined
																? undefined
																: propsOp(picture.target.slide, [picture.target.id], {
																		geometry: { kind: "preset", preset, guides: [] }
																	})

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
				)}
				<DropdownMenuSub>
					<DropdownMenuSubTrigger>{t("previewPptxPictureAspectRatio")}</DropdownMenuSubTrigger>
					<DropdownMenuSubContent
						data-preview-surface
						className="max-h-[min(32rem,70dvh)]"
					>
						{ASPECT_RATIOS.map(([width, height]) => (
							<DropdownMenuItem
								key={`${String(width)}:${String(height)}`}
								className="text-xs"
								onClick={() => {
									framed((shape, format) =>
										slide === undefined
											? undefined
											: aspectRatioOp(slide, shape, format.crop, format.size, width, height)
									)
								}}
							>
								{t("previewPptxPictureAspectRatioItem", { width, height })}
							</DropdownMenuItem>
						))}
					</DropdownMenuSubContent>
				</DropdownMenuSub>
				<DropdownMenuItem
					className="text-xs"
					onClick={() => {
						framed((shape, format) => (slide === undefined ? undefined : fillOp(slide, shape, format.crop, format.size)))
					}}
				>
					{t("previewPptxPictureFill")}
				</DropdownMenuItem>
				<DropdownMenuItem
					className="text-xs"
					onClick={() => {
						framed((shape, format) => (slide === undefined ? undefined : fitOp(slide, shape, format.crop, format.size)))
					}}
				>
					{t("previewPptxPictureFit")}
				</DropdownMenuItem>
				<DropdownMenuSeparator />
				<DropdownMenuItem
					className="text-xs"
					onClick={() => {
						focus.ran()
						onEdges()
					}}
				>
					{t("previewPptxPictureCropEdges")}
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

function StyleControls({ editor }: { editor: PresentationRibbonEditor }) {
	const picture = useSelectedPicture(editor)

	return (
		<>
			<StylesMenu
				editor={editor}
				picture={picture}
			/>
			<OutlineControl
				editor={editor}
				targets={isPicture}
				label="previewPptxPictureBorder"
			/>
			<EffectsControl
				editor={editor}
				targets={isPicture}
				label="previewPptxPictureEffects"
			/>
		</>
	)
}

function PictureControls({ editor, group }: { editor: PresentationRibbonEditor; group: "adjust" | "crop" }) {
	const { t } = useTranslation("preview")
	const picture = useSelectedPicture(editor)
	const dialog = useRibbonDialog(editor)
	const state = useShapeSelection(editor.selection)
	const cropping = picture !== undefined && state.cropping?.id === picture.target.id
	const open = (kind: "crop" | "corrections" | "alt"): void => {
		if (picture === undefined) return

		const { target, shape } = picture

		dialog.open((live, close) => {
			const apply = (op: DeckOp): void => {
				void live.command(op)
			}

			return kind === "crop" ? (
				<WithPictureFormat
					session={live.session}
					target={target}
				>
					{format => (
						<CropDialog
							target={target}
							crop={format.crop}
							run={apply}
							onClose={close}
						/>
					)}
				</WithPictureFormat>
			) : kind === "corrections" ? (
				<WithPictureFormat
					session={live.session}
					target={target}
				>
					{format => (
						<CorrectionsDialog
							target={target}
							adjust={format.adjust}
							run={apply}
							onClose={close}
						/>
					)}
				</WithPictureFormat>
			) : (
				<AltTextDialog
					shape={shape}
					slide={target.slide}
					run={apply}
					onClose={close}
				/>
			)
		})
	}

	return (
		<>
			{group === "adjust" ? (
				<>
					<RibbonButton
						label={t("previewPptxPictureCorrections")}
						icon={<SunMediumIcon />}
						disabled={picture === undefined}
						onClick={() => {
							open("corrections")
						}}
					/>
					<ColorMenu
						editor={editor}
						picture={picture}
					/>
					{picture === undefined ? (
						<RibbonButton
							label={t("previewPptxPictureChange")}
							icon={<ImageIcon />}
							disabled
							onClick={() => undefined}
						/>
					) : (
						<PictureSourceMenu
							editor={editor}
							label={t("previewPptxPictureChange")}
							icon={<ImageIcon />}
							replace={picture.target.id}
						/>
					)}
					<RibbonButton
						label={t("previewPptxPictureReset")}
						icon={<RefreshCcwIcon />}
						disabled={picture === undefined}
						onClick={() => {
							withFormat(editor, picture, format => {
								if (picture === undefined || !altered(format)) return undefined

								const [op] = oneStep([
									{ family: "picture", kind: "adjust", target: picture.target, adjust: undefined },
									{ family: "picture", kind: "crop", target: picture.target, crop: undefined }
								])

								return op
							})
						}}
					/>
				</>
			) : (
				<>
					<RibbonButton
						label={t("previewPptxPictureCrop")}
						icon={<CropIcon />}
						disabled={picture === undefined || picture.shape.locks?.noResize === true}
						pressed={cropping}
						onClick={() => {
							if (picture === undefined) return

							if (cropping) {
								editor.selection.endCrop()

								return
							}

							const { target } = picture
							const { session } = editor
							const read = (): Promise<EdgeFractions | undefined> => session.pictureFormat(target).then(format => format.crop)

							void read().then(
								crop => {
									editor.selection.crop(target.id, crop, read)
								},
								() => undefined
							)
						}}
					/>
					<CropMenu
						editor={editor}
						picture={picture}
						onEdges={() => {
							open("crop")
						}}
					/>
					<RibbonButton
						label={t("previewPptxAltText")}
						icon={<TextQuoteIcon />}
						disabled={picture === undefined}
						onClick={() => {
							open("alt")
						}}
					/>
				</>
			)}
			{dialog.view}
		</>
	)
}

export const pictureGroups: PresentationGroups = context => {
	const editor = context.editor

	if (editor === undefined || !context.editable) return []

	const t = context.t

	return [
		{
			id: "adjust",
			label: t("previewPptxPictureAdjust", { ns: "preview" }),
			icon: SunMediumIcon,
			width: 2 * BUTTON + 2 * MENU,
			priority: 3,
			content: (
				<PictureControls
					editor={editor}
					group="adjust"
				/>
			)
		},
		{
			id: "pictureStyles",
			label: t("previewPptxPictureStyles", { ns: "preview" }),
			icon: FrameIcon,
			width: 3 * MENU,
			priority: 4,
			content: <StyleControls editor={editor} />
		},
		{
			id: "crop",
			label: t("previewPptxPictureCrop", { ns: "preview" }),
			icon: CropIcon,
			width: 2 * BUTTON + MENU,
			priority: 4,
			content: (
				<PictureControls
					editor={editor}
					group="crop"
				/>
			)
		},
		sizeGroup(context, editor, "pictureSize", isPicture)
	]
}
