import { useState, type SubmitEvent } from "react"
import { useTranslation } from "react-i18next"
import {
	DOCX_UNDERLINE_STYLES,
	type DocxEditorCommand,
	type DocxUnderlineStyle,
	type DocxValuesSnapshot,
	type FormatState
} from "@filen/office/core/docx/edit"
import {
	STANDARD_SWATCHES,
	useInputForm,
	type DocxInputChannelProps,
	type DocxSwatch
} from "@/features/preview/components/docxEditor.logic"
import { DocxChoiceField } from "@/features/preview/components/docxFields"
import {
	DOCX_FONT_DIALOG_FLAGS,
	fontCommand,
	fontForm,
	withFlag,
	type DocxFontDialogFlag,
	type DocxFontForm,
	type DocxFontPositionKind,
	type DocxFontSpacingKind
} from "@/features/preview/components/docxFontDialog.logic"
import { DocxColorGrid } from "@/features/office/components/officeColorGrid"
import { swatchName } from "@/features/office/lib/officeControls"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Button } from "@/components/ui/button"
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Switch } from "@/components/ui/switch"
import type { PreviewKey } from "@/lib/i18n"

export interface DocxFontDialogProps extends DocxInputChannelProps {
	values: DocxValuesSnapshot | undefined
	strike: FormatState | undefined
	// The document's theme colours, as the colour pickers show them (none without a theme).
	theme: readonly (readonly DocxSwatch[])[]
	execute: (command: DocxEditorCommand) => void
}

const UNDERLINE_LABELS: Readonly<Record<DocxUnderlineStyle, PreviewKey>> = {
	none: "previewDocxUnderlineNone",
	single: "previewDocxUnderlineSingle",
	words: "previewDocxUnderlineWords",
	double: "previewDocxUnderlineDouble",
	thick: "previewDocxUnderlineThick",
	dotted: "previewDocxUnderlineDotted",
	dottedHeavy: "previewDocxUnderlineDottedHeavy",
	dash: "previewDocxUnderlineDash",
	dashedHeavy: "previewDocxUnderlineDashedHeavy",
	dashLong: "previewDocxUnderlineDashLong",
	dashLongHeavy: "previewDocxUnderlineDashLongHeavy",
	dotDash: "previewDocxUnderlineDotDash",
	dashDotHeavy: "previewDocxUnderlineDashDotHeavy",
	dotDotDash: "previewDocxUnderlineDotDotDash",
	dashDotDotHeavy: "previewDocxUnderlineDashDotDotHeavy",
	wave: "previewDocxUnderlineWave",
	wavyHeavy: "previewDocxUnderlineWavyHeavy",
	wavyDouble: "previewDocxUnderlineWavyDouble"
}

const FLAG_LABELS: Readonly<Record<DocxFontDialogFlag, PreviewKey>> = {
	strike: "previewDocxStrikethrough",
	doubleStrike: "previewDocxDoubleStrikethrough",
	superscript: "previewDocxSuperscript",
	subscript: "previewDocxSubscript",
	smallCaps: "previewDocxSmallCaps",
	caps: "previewDocxAllCaps",
	hidden: "previewDocxHidden",
	outline: "previewDocxFontOutline",
	shadow: "previewDocxFontShadow",
	emboss: "previewDocxFontEmboss",
	imprint: "previewDocxFontEngrave"
}

const SPACING_LABELS: Readonly<Record<DocxFontSpacingKind, PreviewKey>> = {
	normal: "previewDocxFontSpacingNormal",
	expanded: "previewDocxFontSpacingExpanded",
	condensed: "previewDocxFontSpacingCondensed"
}

const POSITION_LABELS: Readonly<Record<DocxFontPositionKind, PreviewKey>> = {
	normal: "previewDocxFontPositionNormal",
	raised: "previewDocxFontPositionRaised",
	lowered: "previewDocxFontPositionLowered"
}

// Word's Font dialog (Ctrl+D), Writer's Character dialog: font.set's input, prefilled with the selection's values.
// The underline colour: Word's colour grid (Automatic, the theme's colours, the standard ones) behind a button showing
// the colour in effect.
function UnderlineColorField({
	theme,
	value,
	shown,
	onPick
}: {
	theme: readonly (readonly DocxSwatch[])[]
	value: string
	// The colour shown, "RRGGBB" ("auto" or "" otherwise).
	shown: string
	onPick: (swatch: DocxSwatch | null) => void
}) {
	const { t } = useTranslation("preview")
	const [open, setOpen] = useState(false)
	const swatch = [...theme.flat(), ...STANDARD_SWATCHES].find(candidate => candidate.key === value)
	const rgb = swatch?.rgb ?? (/^[0-9A-F]{6}$/i.test(shown) ? shown : undefined)
	const label =
		value === ""
			? t("previewDocxFontMixed")
			: value === "auto"
				? t("previewOfficeColorAutomatic")
				: swatch !== undefined
					? swatchName(t, swatch.label)
					: rgb === undefined
						? t("previewOfficeColorAutomatic")
						: `#${rgb}`

	return (
		<Field>
			<FieldLabel id="docx-font-underline-color">{t("previewDocxUnderlineColor")}</FieldLabel>
			<Popover
				open={open}
				onOpenChange={setOpen}
			>
				<PopoverTrigger
					render={
						<Button
							variant="outline"
							aria-labelledby="docx-font-underline-color docx-font-underline-color-value"
							className="justify-start gap-2"
						>
							<span
								aria-hidden="true"
								className="size-4 shrink-0 rounded-sm ring-1 ring-border"
								style={{ backgroundColor: rgb === undefined ? "transparent" : `#${rgb}` }}
							/>
							<span
								id="docx-font-underline-color-value"
								className="truncate"
							>
								{label}
							</span>
						</Button>
					}
				/>
				<PopoverContent
					data-preview-surface
					className="w-auto gap-2 p-3"
				>
					<DocxColorGrid
						theme={theme}
						standard={STANDARD_SWATCHES}
						chosen={value}
						none={{ label: t("previewOfficeColorAutomatic"), key: "auto" }}
						onPick={picked => {
							onPick(picked)
							setOpen(false)
						}}
					/>
				</PopoverContent>
			</Popover>
		</Field>
	)
}

export function DocxFontDialog({ values, strike, theme, execute, inputRequest, onInputDone }: DocxFontDialogProps) {
	const { t } = useTranslation(["preview", "common"])
	const {
		request,
		form: opened,
		setForm
	} = useInputForm(
		inputRequest,
		asked => asked.type === "font.set",
		() => {
			if (values === undefined) {
				return null
			}

			const initial = fontForm(values, strike)

			return { initial, form: initial }
		}
	)
	const form = opened?.form
	const command = opened === null ? null : fontCommand(opened.initial, opened.form)
	const close = (): void => {
		if (request !== null) {
			onInputDone(request.nonce)
		}
	}
	const set = (update: (form: DocxFontForm) => DocxFontForm): void => {
		setForm(previous => ({ ...previous, form: update(previous.form) }))
	}
	const mixed = { value: "" as const, label: t("previewDocxFontMixed") }

	return (
		<FormDialog
			open={opened !== null}
			pending={false}
			title={t("previewDocxFontDialog")}
			description={t("previewDocxFontDialogBody")}
			submitLabel={t("previewDocxApplyAction")}
			cancelLabel={t("common:cancel")}
			canSubmit={command !== null}
			onOpenChange={open => {
				if (!open) {
					close()
				}
			}}
			onSubmit={(event: SubmitEvent) => {
				event.preventDefault()

				if (command !== null) {
					execute(command)
				}

				close()
			}}
		>
			{form === undefined ? null : (
				<FieldGroup className="gap-4">
					<FieldGroup className="grid grid-cols-2 gap-4">
						<DocxChoiceField<DocxUnderlineStyle | "">
							label={t("previewDocxUnderlineStyle")}
							value={form.underline}
							items={[
								...(form.underline === "" ? [mixed] : []),
								...DOCX_UNDERLINE_STYLES.map(style => ({ value: style, label: t(UNDERLINE_LABELS[style]) }))
							]}
							onChange={underline => {
								set(previous => ({ ...previous, underline }))
							}}
						/>
						<UnderlineColorField
							theme={theme}
							value={form.underlineColor}
							shown={form.underlineColorRgb}
							onPick={swatch => {
								set(previous => ({
									...previous,
									underlineColor: swatch?.key ?? "auto",
									underlineColorRgb: swatch?.rgb ?? "auto",
									underlineColorPick: swatch?.color ?? { kind: "auto" }
								}))
							}}
						/>
					</FieldGroup>
					<section className="flex flex-col gap-3">
						<h3 className="text-sm font-medium">{t("previewDocxFontEffects")}</h3>
						<FieldGroup className="grid grid-cols-2 gap-3">
							{DOCX_FONT_DIALOG_FLAGS.map(name => (
								<Field
									key={name}
									orientation="horizontal"
								>
									<Switch
										id={`docx-font-${name}`}
										checked={form.flags[name] === true}
										onCheckedChange={checked => {
											set(previous => withFlag(previous, name, checked))
										}}
									/>
									<FieldLabel htmlFor={`docx-font-${name}`}>{t(FLAG_LABELS[name])}</FieldLabel>
								</Field>
							))}
						</FieldGroup>
					</section>
					<section className="flex flex-col gap-3">
						<h3 className="text-sm font-medium">{t("previewDocxFontAdvanced")}</h3>
						<FieldGroup className="grid grid-cols-2 gap-4">
							<Field>
								<FieldLabel htmlFor="docx-font-scale">{t("previewDocxFontScale")}</FieldLabel>
								<Input
									id="docx-font-scale"
									inputMode="numeric"
									value={form.scale}
									onChange={event => {
										const scale = event.target.value

										set(previous => ({ ...previous, scale }))
									}}
								/>
							</Field>
							<div />
							<DocxChoiceField<DocxFontSpacingKind | "">
								label={t("previewDocxCharacterSpacing")}
								value={form.spacing}
								items={[
									...(form.spacing === "" ? [mixed] : []),
									...(["normal", "expanded", "condensed"] as const).map(kind => ({
										value: kind,
										label: t(SPACING_LABELS[kind])
									}))
								]}
								onChange={spacing => {
									set(previous => ({ ...previous, spacing }))
								}}
							/>
							<Field>
								<FieldLabel htmlFor="docx-font-spacing-by">{t("previewDocxFontBy")}</FieldLabel>
								<Input
									id="docx-font-spacing-by"
									inputMode="decimal"
									disabled={form.spacing === "normal" || form.spacing === ""}
									value={form.spacingBy}
									onChange={event => {
										const spacingBy = event.target.value

										set(previous => ({ ...previous, spacingBy }))
									}}
								/>
							</Field>
							<DocxChoiceField<DocxFontPositionKind | "">
								label={t("previewDocxFontPosition")}
								value={form.position}
								items={[
									...(form.position === "" ? [mixed] : []),
									...(["normal", "raised", "lowered"] as const).map(kind => ({
										value: kind,
										label: t(POSITION_LABELS[kind])
									}))
								]}
								onChange={position => {
									set(previous => ({ ...previous, position }))
								}}
							/>
							<Field>
								<FieldLabel htmlFor="docx-font-position-by">{t("previewDocxFontBy")}</FieldLabel>
								<Input
									id="docx-font-position-by"
									inputMode="decimal"
									disabled={form.position === "normal" || form.position === ""}
									value={form.positionBy}
									onChange={event => {
										const positionBy = event.target.value

										set(previous => ({ ...previous, positionBy }))
									}}
								/>
							</Field>
							<Field orientation="horizontal">
								<Switch
									id="docx-font-kerning"
									checked={form.kerning === true}
									onCheckedChange={kerning => {
										set(previous => ({ ...previous, kerning }))
									}}
								/>
								<FieldLabel htmlFor="docx-font-kerning">{t("previewDocxFontKerning")}</FieldLabel>
							</Field>
							<Field>
								<FieldLabel htmlFor="docx-font-kern-from">{t("previewDocxFontKernFrom")}</FieldLabel>
								<Input
									id="docx-font-kern-from"
									inputMode="decimal"
									disabled={form.kerning !== true}
									value={form.kernFrom}
									onChange={event => {
										const kernFrom = event.target.value

										set(previous => ({ ...previous, kernFrom }))
									}}
								/>
							</Field>
						</FieldGroup>
					</section>
				</FieldGroup>
			)}
		</FormDialog>
	)
}
