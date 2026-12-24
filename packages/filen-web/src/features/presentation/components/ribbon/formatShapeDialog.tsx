import { useId, useRef, useState, type SubmitEvent } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { BACKGROUND_PATTERNS, type InsertedImage, type SlideRef } from "@filen/office/core/presentation"
import { selectedShapes, useShapeSelection, type SlideShape } from "@filen/office/react/presentation"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { DocxChoiceField } from "@/features/preview/components/docxFields"
import { fileSource } from "@/features/preview/lib/docxImages"
import { ColorField } from "@/features/presentation/components/design/backgroundDialog"
import { customColor, themeSwatches, type PickedColor } from "@/features/presentation/components/design/design.logic"
import { designState } from "@/features/presentation/components/design/designState"
import { preparePresentationPicture } from "@/features/presentation/components/ribbon/insertObjects"
import { pictureRefusalText } from "@/features/presentation/components/ribbon/pictureRefusal.logic"
import {
	ARROWHEADS,
	DASHES,
	GRADIENT_DIRECTIONS,
	MAX_LINE_PT,
	draftFill,
	draftLine,
	lineAlpha,
	lineOp,
	propsOp,
	themeRows,
	validWidth,
	type ArrowValue,
	type DashValue,
	type FillKind,
	type GradientDirection,
	type LineField
} from "@/features/presentation/components/ribbon/shapeFormat.logic"
import type { PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import { usePresentationEditor } from "@/features/presentation/hooks/usePresentationSession"
import type { PreviewKey } from "@/lib/i18n"

// Format Shape: the fill (none, solid, gradient, picture, pattern) and the line (colour, width, dash, arrowheads) of
// the selected shapes, each with its transparency; Apply sets the section shown, for every selected shape in one step.
// The fill is set once the user changed it; of the line, only the fields the user changed replace each shape's own
// (the rest, its dash and ends among them, kept as drawn). An ODP deck takes no pattern fill (ODF writes a pattern as a
// bitmap tile) and its colours as sRGB.

export type FormatSection = "fill" | "line"

const FILL_KINDS: readonly { readonly value: FillKind; readonly label: PreviewKey }[] = [
	{ value: "none", label: "previewPptxShapeNoFill" },
	{ value: "solid", label: "previewPptxDesignBackgroundSolid" },
	{ value: "gradient", label: "previewPptxDesignBackgroundGradient" },
	{ value: "picture", label: "previewPptxDesignBackgroundPicture" },
	{ value: "pattern", label: "previewPptxDesignBackgroundPattern" }
]

// The selected shapes Shape Format formats and sizes: shapes and placeholders the slide may edit.
export function formats(shape: SlideShape): boolean {
	return (shape.role === "shape" || shape.role === "placeholder") && shape.lock === undefined
}

// The selected shapes a format command acts on: those `targets` takes (Shape Format's by default, the Picture tab's
// pictures).
export function useFormatTargets(
	editor: PresentationRibbonEditor,
	targets: (shape: SlideShape) => boolean = formats
): {
	readonly slide: SlideRef | undefined
	readonly ids: readonly number[]
} {
	const state = useShapeSelection(editor.selection)
	const ids = selectedShapes(editor.render, state)
		.filter(targets)
		.map(shape => shape.id)

	return { slide: editor.render?.ref, ids }
}

// The deck's theme colours as the pickers show them (with their tones), and whether it is an ODP deck.
export function useThemeColors(editor: PresentationRibbonEditor) {
	const scope = usePresentationEditor()?.editor
	const odp = editor.info.format === "odp"
	const base = themeSwatches(designState(scope).current?.colors, odp)

	return { odp, base, rows: themeRows(base, odp) }
}

interface FillState {
	readonly kind: FillKind
	readonly color: PickedColor
	readonly from: PickedColor
	readonly to: PickedColor
	readonly direction: GradientDirection
	readonly pattern: (typeof BACKGROUND_PATTERNS)[number]
	readonly foreground: PickedColor
	readonly back: PickedColor
	readonly transparency: string
	readonly picture: { readonly image: InsertedImage; readonly name: string } | undefined
	readonly changed: boolean
}

interface LineState {
	readonly kind: "none" | "solid"
	readonly color: PickedColor
	readonly transparency: string
	readonly width: string
	readonly dash: DashValue
	readonly head: ArrowValue
	readonly tail: ArrowValue
	readonly changed: ReadonlySet<LineField>
}

// A typed number (a decimal comma taken as a point); NaN when it is none.
function typed(value: string): number {
	const trimmed = value.trim()

	return trimmed === "" ? Number.NaN : Number(trimmed.replace(",", "."))
}

function validTransparency(value: number): boolean {
	return Number.isFinite(value) && value >= 0 && value <= 100
}

function NumberField({
	label,
	value,
	error,
	onChange
}: {
	label: string
	value: string
	error: string | undefined
	onChange: (value: string) => void
}) {
	const id = useId()

	return (
		<Field data-invalid={error !== undefined}>
			<FieldLabel htmlFor={id}>{label}</FieldLabel>
			<Input
				id={id}
				inputMode="decimal"
				value={value}
				aria-invalid={error !== undefined}
				onChange={event => {
					onChange(event.target.value)
				}}
			/>
			{error === undefined ? null : <FieldError>{error}</FieldError>}
		</Field>
	)
}

export function FormatShapeDialog({
	editor,
	section: initial,
	onClose
}: {
	editor: PresentationRibbonEditor
	section: FormatSection
	onClose: () => void
}) {
	const { t } = useTranslation(["preview", "common"])
	const { slide, ids } = useFormatTargets(editor)
	const { odp, base, rows } = useThemeColors(editor)
	const [section, setSection] = useState<FormatSection>(initial)
	const [fill, setFill] = useState<FillState>(() => {
		const [background, text, accent] = base

		return {
			kind: "solid",
			color: accent ?? customColor("4472C4"),
			from: background ?? customColor("FFFFFF"),
			to: accent ?? customColor("4472C4"),
			direction: "down",
			pattern: "pct25",
			foreground: text ?? customColor("000000"),
			back: background ?? customColor("FFFFFF"),
			transparency: "0",
			picture: undefined,
			changed: false
		}
	})
	const [line, setLine] = useState<LineState>(() => ({
		kind: "solid",
		color: base[1] ?? customColor("000000"),
		transparency: "0",
		width: "1",
		dash: "solid",
		head: "none",
		tail: "none",
		changed: new Set()
	}))
	const [pending, setPending] = useState(false)
	const picker = useRef<HTMLInputElement>(null)
	const patchFill = (patch: Partial<FillState>): void => {
		setFill(previous => ({ ...previous, ...patch, changed: true }))
	}
	const patchLine = (patch: Partial<LineState>, field?: LineField): void => {
		setLine(previous => ({
			...previous,
			...patch,
			changed: field === undefined || previous.changed.has(field) ? previous.changed : new Set([...previous.changed, field])
		}))
	}
	const fillTransparency = typed(fill.transparency)
	const fillUsesTransparency = fill.kind === "solid" || fill.kind === "gradient"
	const lineTransparency = typed(line.transparency)
	const width = typed(line.width)
	const rangeError = (valid: boolean, min: number, max: number): string | undefined =>
		valid ? undefined : t("previewPptxValueRange", { min, max })
	const kinds = FILL_KINDS.filter(kind => !odp || kind.value !== "pattern")
	const written = draftFill({
		kind: fill.kind,
		color: fill.color.model,
		from: fill.from.model,
		to: fill.to.model,
		direction: fill.direction,
		pattern: fill.pattern,
		foreground: fill.foreground.model,
		back: fill.back.model,
		transparency: validTransparency(fillTransparency) ? fillTransparency : 0,
		picture: fill.picture !== undefined
	})
	const lineDraft = {
		kind: line.kind,
		color: line.color.model,
		transparency: lineTransparency,
		width,
		dash: line.dash,
		head: line.head,
		tail: line.tail
	}
	const drawn = draftLine(lineDraft, line.changed)
	const alpha = lineAlpha(lineDraft, line.changed)
	const ready =
		slide !== undefined &&
		ids.length > 0 &&
		(section === "fill"
			? fill.changed && written !== undefined && (!fillUsesTransparency || validTransparency(fillTransparency))
			: drawn !== undefined &&
				(line.kind === "none" ||
					((!(line.changed.has("color") || line.changed.has("transparency")) || validTransparency(lineTransparency)) &&
						(!line.changed.has("width") || validWidth(width)))))
	const colorField = (key: string, label: string, value: PickedColor, onChange: (color: PickedColor) => void) => (
		<ColorField
			id={`pptx-shape-${key}`}
			label={label}
			value={value}
			theme={base}
			rows={rows}
			onChange={onChange}
		/>
	)
	const apply = (): void => {
		if (!ready) return

		const op =
			section === "fill"
				? written === undefined
					? undefined
					: propsOp(slide, ids, { fill: written }, fill.kind === "picture" ? fill.picture?.image : undefined)
				: drawn === undefined
					? undefined
					: drawn === "none"
						? propsOp(slide, ids, { ln: "none" })
						: lineOp(slide, ids, drawn, alpha)

		if (op === undefined) return

		setPending(true)
		void editor.command(op).then(result => {
			setPending(false)

			if (result.ok) onClose()
		})
	}

	return (
		<Dialog
			open
			onOpenChange={next => {
				if (!next && !pending) onClose()
			}}
		>
			<DialogContent
				closeButtonDisabled={pending}
				className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg"
			>
				<form
					className="flex flex-col gap-6"
					onSubmit={(event: SubmitEvent) => {
						event.preventDefault()
						apply()
					}}
				>
					<DialogHeader>
						<DialogTitle>{t("previewPptxShapeFormatShape")}</DialogTitle>
						<DialogDescription>{t("previewPptxShapeFormatShapeBody")}</DialogDescription>
					</DialogHeader>
					<Tabs
						value={section}
						onValueChange={(value: unknown) => {
							if (value === "fill" || value === "line") setSection(value)
						}}
					>
						<TabsList className="w-full">
							<TabsTrigger value="fill">{t("previewPptxShapeFormatFill")}</TabsTrigger>
							<TabsTrigger value="line">{t("previewPptxShapeFormatLine")}</TabsTrigger>
						</TabsList>
						<TabsContent value="fill">
							<FieldGroup className="pt-4">
								<Field>
									<FieldLabel id="pptx-shape-fill-kind">{t("previewPptxShapeFormatFill")}</FieldLabel>
									<RadioGroup
										aria-labelledby="pptx-shape-fill-kind"
										value={fill.kind}
										className="grid grid-cols-2 gap-2 sm:grid-cols-3"
										onValueChange={value => {
											const kind = kinds.find(entry => entry.value === value)?.value

											if (kind !== undefined) patchFill({ kind })
										}}
									>
										{kinds.map(entry => (
											<label
												key={entry.value}
												className="flex items-center gap-2 text-sm"
											>
												<RadioGroupItem value={entry.value} />
												{t(entry.label)}
											</label>
										))}
									</RadioGroup>
								</Field>
								{fill.kind === "solid"
									? colorField("fill-color", t("previewPptxDesignBackgroundColor"), fill.color, color => {
											patchFill({ color })
										})
									: null}
								{fill.kind === "gradient" ? (
									<>
										{colorField("fill-from", t("previewPptxDesignBackgroundFrom"), fill.from, from => {
											patchFill({ from })
										})}
										{colorField("fill-to", t("previewPptxDesignBackgroundTo"), fill.to, to => {
											patchFill({ to })
										})}
										<DocxChoiceField
											label={t("previewPptxDesignBackgroundDirection")}
											value={fill.direction}
											items={GRADIENT_DIRECTIONS.map(direction => ({
												value: direction.value,
												label: t(direction.label)
											}))}
											onChange={direction => {
												patchFill({ direction })
											}}
										/>
									</>
								) : null}
								{fill.kind === "pattern" ? (
									<>
										<DocxChoiceField
											label={t("previewPptxDesignBackgroundPatternKind")}
											value={fill.pattern}
											items={BACKGROUND_PATTERNS.map(pattern => ({
												value: pattern,
												label: t(`previewPptxDesignPattern_${pattern}`)
											}))}
											onChange={pattern => {
												patchFill({ pattern })
											}}
										/>
										{colorField("fill-fg", t("previewPptxDesignBackgroundForeground"), fill.foreground, foreground => {
											patchFill({ foreground })
										})}
										{colorField("fill-bg", t("previewPptxDesignBackgroundBack"), fill.back, back => {
											patchFill({ back })
										})}
									</>
								) : null}
								{fill.kind === "picture" ? (
									<Field>
										<div className="flex flex-wrap items-center gap-3">
											<Button
												type="button"
												variant="outline"
												size="sm"
												onClick={() => {
													picker.current?.click()
												}}
											>
												{t("previewPptxDesignBackgroundChoosePicture")}
											</Button>
											<span className="min-w-0 truncate text-sm text-muted-foreground">
												{fill.picture?.name ?? t("previewPptxDesignBackgroundNoPicture")}
											</span>
										</div>
										<input
											ref={picker}
											type="file"
											accept="image/*"
											hidden
											onChange={event => {
												const file = event.target.files?.[0]

												event.target.value = ""

												if (file === undefined) return

												void preparePresentationPicture(fileSource(file), new AbortController().signal).then(
													prepared => {
														if (prepared.ok) patchFill({ picture: { image: prepared.image, name: file.name } })
														else toast.error(pictureRefusalText(prepared.refusal, t))
													}
												)
											}}
										/>
									</Field>
								) : null}
								{fillUsesTransparency ? (
									<NumberField
										label={t("previewPptxShapeTransparency")}
										value={fill.transparency}
										error={rangeError(validTransparency(fillTransparency), 0, 100)}
										onChange={transparency => {
											patchFill({ transparency })
										}}
									/>
								) : null}
							</FieldGroup>
						</TabsContent>
						<TabsContent value="line">
							<FieldGroup className="pt-4">
								<Field>
									<FieldLabel id="pptx-shape-line-kind">{t("previewPptxShapeFormatLine")}</FieldLabel>
									<RadioGroup
										aria-labelledby="pptx-shape-line-kind"
										value={line.kind}
										className="grid grid-cols-2 gap-2"
										onValueChange={(value: unknown) => {
											if (value === "none" || value === "solid") patchLine({ kind: value })
										}}
									>
										<label className="flex items-center gap-2 text-sm">
											<RadioGroupItem value="none" />
											{t("previewPptxShapeNoOutline")}
										</label>
										<label className="flex items-center gap-2 text-sm">
											<RadioGroupItem value="solid" />
											{t("previewPptxShapeSolidLine")}
										</label>
									</RadioGroup>
								</Field>
								{line.kind === "solid" ? (
									<>
										{colorField("line-color", t("previewPptxDesignBackgroundColor"), line.color, color => {
											patchLine({ color }, "color")
										})}
										<div className="grid grid-cols-2 gap-3">
											<NumberField
												label={t("previewPptxShapeTransparency")}
												value={line.transparency}
												error={rangeError(validTransparency(lineTransparency), 0, 100)}
												onChange={transparency => {
													patchLine({ transparency }, "transparency")
												}}
											/>
											<NumberField
												label={t("previewPptxShapeLineWidth")}
												value={line.width}
												error={rangeError(validWidth(width), 0, MAX_LINE_PT)}
												onChange={value => {
													patchLine({ width: value }, "width")
												}}
											/>
										</div>
										<DocxChoiceField
											label={t("previewPptxShapeDashes")}
											value={line.dash}
											items={DASHES.map(dash => ({ value: dash.value, label: t(dash.label) }))}
											onChange={dash => {
												patchLine({ dash }, "dash")
											}}
										/>
										<div className="grid grid-cols-2 gap-3">
											<DocxChoiceField
												label={t("previewPptxShapeArrowBegin")}
												value={line.head}
												items={ARROWHEADS.map(arrow => ({ value: arrow.value, label: t(arrow.label) }))}
												onChange={head => {
													patchLine({ head }, "head")
												}}
											/>
											<DocxChoiceField
												label={t("previewPptxShapeArrowEnd")}
												value={line.tail}
												items={ARROWHEADS.map(arrow => ({ value: arrow.value, label: t(arrow.label) }))}
												onChange={tail => {
													patchLine({ tail }, "tail")
												}}
											/>
										</div>
									</>
								) : null}
							</FieldGroup>
						</TabsContent>
					</Tabs>
					<DialogFooter className="flex-col sm:flex-row">
						<Button
							type="submit"
							disabled={pending || !ready}
							className="sm:order-2"
						>
							{t("previewPptxObjectsApply")}
						</Button>
						<Button
							type="button"
							variant="outline"
							disabled={pending}
							className="sm:order-1"
							onClick={onClose}
						>
							{t("common:cancel")}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	)
}
