import { useEffect, useId, useRef, type SubmitEvent } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { DOCX_WATERMARK_LAYOUTS, type DocxWatermarkLayout } from "@filen/office/core/docx/edit"
import { currentWatermark, type PagedEditor } from "@filen/office/core/docx/paged"
import { STANDARD_SWATCHES, useInputForm, type DocxInputChannelProps } from "@/features/preview/components/docxEditor.logic"
import { BULLET_PICTURE_ACCEPT, bulletPictureBytes } from "@/features/preview/components/docxListDefine.logic"
import {
	WATERMARK_SCALES,
	WATERMARK_SILVER,
	WATERMARK_TEXTS,
	watermarkCommand,
	watermarkFontValid,
	watermarkForm,
	watermarkTextValid,
	type DocxWatermarkForm,
	type DocxWatermarkKind,
	type DocxWatermarkScale
} from "@/features/preview/components/docxWatermark.logic"
import { DocxChoiceField } from "@/features/preview/components/docxFields"
import { BROWSER_PICTURE_CODECS, fileSource } from "@/features/preview/lib/docxImages"
import { pictureRefusalKey, preparePicture, type PictureMedia } from "@/features/preview/lib/docxImages.logic"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Button } from "@/components/ui/button"
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import type { PreviewKey } from "@/lib/i18n"
import { log } from "@/lib/log"
import { useLatestRef } from "@/lib/useLatestRef"

// Word's Design > Watermark as one dialog (asked for with page.watermark's input from Layout > Page background): no
// watermark, text (suggested or typed, its font, colour, layout and transparency) or a picture (its scale and
// washout), prefilled with the document's watermark. A picture picked is registered with the editor's media store and
// given back unless the watermark takes it. A refusal keeps the dialog open and says so.

const LAYOUT_LABELS: Readonly<Record<DocxWatermarkLayout, PreviewKey>> = {
	diagonal: "previewDocxWatermarkDiagonal",
	horizontal: "previewDocxWatermarkHorizontal"
}

export interface DocxWatermarkDialogProps extends DocxInputChannelProps {
	editor: PagedEditor
	// The host's read-only state (a save writing): nothing is applied meanwhile.
	readOnly: boolean
	// page.watermark can run (the toolbar's snapshot).
	enabled: boolean
	// The editor's media store (a picture watermark's picture is registered there), and whether pictures are offered.
	media: PictureMedia
	pictures: boolean
}

interface Draft extends DocxWatermarkForm {
	// The document refused the watermark last applied.
	readonly refused: boolean
}

export function DocxWatermarkDialog({ editor, readOnly, enabled, media, pictures, inputRequest, onInputDone }: DocxWatermarkDialogProps) {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const { request, form, setForm } = useInputForm<Draft>(
		inputRequest,
		asked => asked.type === "page.watermark",
		() => ({ ...watermarkForm(currentWatermark(editor), t("previewDocxWatermarkConfidential")), refused: false })
	)
	const inputRef = useRef<HTMLInputElement | null>(null)
	// The picture picked and not yet taken by a watermark, and the reading under way.
	const pickedRef = useRef<number | null>(null)
	const readingRef = useRef<AbortController | null>(null)
	const latest = useLatestRef({ media })
	const giveBack = (): void => {
		readingRef.current?.abort()
		readingRef.current = null

		if (pickedRef.current !== null) {
			latest.current.media.releaseMedia(pickedRef.current)
			pickedRef.current = null
		}
	}

	useEffect(() => {
		return () => {
			readingRef.current?.abort()

			if (pickedRef.current !== null) {
				media.releaseMedia(pickedRef.current)
			}
		}
	}, [media])

	if (request === null || form === null) {
		return null
	}

	const nonce = request.nonce
	const set = (patch: Partial<Draft>): void => {
		setForm(previous => ({ ...previous, ...patch, refused: false }))
	}
	const close = (): void => {
		giveBack()
		onInputDone(nonce)
	}
	const pick = async (file: File): Promise<void> => {
		readingRef.current?.abort()

		const controller = new AbortController()

		readingRef.current = controller

		try {
			const prepared = await preparePicture(fileSource(file), BROWSER_PICTURE_CODECS, controller.signal)

			if (controller.signal.aborted) {
				return
			}

			if (!prepared.ok) {
				toast.error(t(pictureRefusalKey(prepared.refusal)))

				return
			}

			const picture = bulletPictureBytes(prepared.value)
			const handle =
				picture === undefined
					? undefined
					: latest.current.media.addMedia(picture.bytes, { contentType: picture.contentType, name: file.name })

			if (handle === undefined) {
				toast.error(t(pictureRefusalKey(picture === undefined ? "format" : "full")))

				return
			}

			if (pickedRef.current !== null) {
				latest.current.media.releaseMedia(pickedRef.current)
			}

			pickedRef.current = handle
			// A picture chosen has no size of its own to keep: it is fitted to the margins unless a scale is picked.
			setForm(previous => ({
				...previous,
				picture: { handle, name: file.name },
				scale: previous.scale === "keep" ? "auto" : previous.scale,
				refused: false
			}))
		} catch (error) {
			if (!controller.signal.aborted) {
				log.warn("docx", "watermark picture not read", { error })
				toast.error(t(pictureRefusalKey("failed")))
			}
		} finally {
			if (readingRef.current === controller) {
				readingRef.current = null
			}
		}
	}
	const command = watermarkCommand(form)
	const kinds: { value: DocxWatermarkKind; label: string }[] = [
		{ value: "none", label: t("previewDocxWatermarkNone") },
		{ value: "text", label: t("previewDocxWatermarkText") },
		...(pictures || form.kind === "picture" ? [{ value: "picture" as const, label: t("previewDocxWatermarkPicture") }] : [])
	]
	const colors = [
		{ value: WATERMARK_SILVER, label: t("previewDocxWatermarkSilver") },
		...STANDARD_SWATCHES.map(swatch => ({ value: swatch.rgb, label: t(swatch.label.name) })),
		...(form.color === WATERMARK_SILVER || STANDARD_SWATCHES.some(swatch => swatch.rgb === form.color)
			? []
			: [{ value: form.color, label: `#${form.color}` }])
	]
	const pictureName = form.picture?.name ?? (form.opened?.kind === "picture" ? t("previewDocxWatermarkCurrentPicture") : null)

	return (
		<FormDialog
			open
			pending={false}
			title={t("previewDocxWatermark")}
			description={t("previewDocxWatermarkBody")}
			submitLabel={t("previewDocxApplyAction")}
			cancelLabel={t("common:cancel")}
			canSubmit={command !== null && !readOnly && enabled}
			onOpenChange={open => {
				if (!open) {
					close()
				}
			}}
			onSubmit={(event: SubmitEvent) => {
				event.preventDefault()

				if (command === null || readOnly) {
					return
				}

				const applied = (done: boolean): void => {
					if (done) {
						// A watermark that took the picture keeps it: the editor gives it back once nothing uses it.
						if (
							command.type === "page.watermark" &&
							command.watermark?.kind === "picture" &&
							command.watermark.media === pickedRef.current
						) {
							pickedRef.current = null
						}

						close()
					} else {
						setForm(previous => ({ ...previous, refused: true }))
					}
				}
				const result = editor.execute(command)

				if (typeof result === "boolean") {
					applied(result)
				} else {
					void result.then(applied, () => {
						applied(false)
					})
				}
			}}
		>
			<FieldGroup className="grid grid-cols-2 gap-4">
				<div className="col-span-2">
					<DocxChoiceField
						label={t("previewDocxWatermarkKind")}
						value={form.kind}
						items={kinds}
						onChange={kind => {
							set({ kind })
						}}
					/>
				</div>
				{form.kind === "text" ? (
					<>
						<Field className="col-span-2">
							<FieldLabel htmlFor={`${id}-text`}>{t("previewDocxWatermarkTextLabel")}</FieldLabel>
							<Input
								id={`${id}-text`}
								list={`${id}-texts`}
								value={form.text}
								autoComplete="off"
								aria-invalid={!watermarkTextValid(form.text)}
								onChange={event => {
									set({ text: event.target.value })
								}}
							/>
							<datalist id={`${id}-texts`}>
								{WATERMARK_TEXTS.map(key => (
									<option
										key={key}
										value={t(key)}
									/>
								))}
							</datalist>
							{watermarkTextValid(form.text) ? null : <FieldError>{t("previewDocxWatermarkTextInvalid")}</FieldError>}
						</Field>
						<Field>
							<FieldLabel htmlFor={`${id}-font`}>{t("previewDocxWatermarkFont")}</FieldLabel>
							<Input
								id={`${id}-font`}
								value={form.font}
								autoComplete="off"
								aria-invalid={!watermarkFontValid(form.font)}
								onChange={event => {
									set({ font: event.target.value })
								}}
							/>
							{watermarkFontValid(form.font) ? null : <FieldError>{t("previewDocxWatermarkFontInvalid")}</FieldError>}
						</Field>
						<DocxChoiceField
							label={t("previewDocxWatermarkColor")}
							value={form.color}
							items={colors}
							onChange={color => {
								set({ color })
							}}
						/>
						<DocxChoiceField
							label={t("previewDocxWatermarkLayout")}
							value={form.layout}
							items={DOCX_WATERMARK_LAYOUTS.map(layout => ({ value: layout, label: t(LAYOUT_LABELS[layout]) }))}
							onChange={layout => {
								set({ layout })
							}}
						/>
						<Field
							orientation="horizontal"
							className="self-end"
						>
							<Switch
								id={`${id}-semitransparent`}
								checked={form.semitransparent}
								onCheckedChange={semitransparent => {
									set({ semitransparent })
								}}
							/>
							<FieldLabel htmlFor={`${id}-semitransparent`}>{t("previewDocxWatermarkSemitransparent")}</FieldLabel>
						</Field>
					</>
				) : null}
				{form.kind === "picture" ? (
					<>
						<Field className="col-span-2">
							<div className="flex items-center gap-2">
								<Button
									type="button"
									variant="outline"
									size="sm"
									disabled={!pictures}
									onClick={() => {
										inputRef.current?.click()
									}}
								>
									{t("previewDocxWatermarkChoosePicture")}
								</Button>
								{pictureName === null ? null : (
									<span className="truncate text-sm text-muted-foreground">{pictureName}</span>
								)}
								<input
									ref={inputRef}
									type="file"
									accept={BULLET_PICTURE_ACCEPT}
									hidden
									aria-label={t("previewDocxWatermarkChoosePicture")}
									onChange={event => {
										const file = event.target.files?.[0]

										event.target.value = ""

										if (file !== undefined) {
											void pick(file)
										}
									}}
								/>
							</div>
						</Field>
						<DocxChoiceField
							label={t("previewDocxWatermarkScale")}
							value={String(form.scale)}
							items={[
								...(form.opened?.kind === "picture" && form.picture === null
									? [{ value: "keep", label: t("previewDocxWatermarkScaleKeep") }]
									: []),
								...WATERMARK_SCALES.map(scale => ({
									value: String(scale),
									label:
										scale === "auto"
											? t("previewDocxWatermarkScaleAuto")
											: t("previewDocxWatermarkScalePercent", { percent: scale })
								}))
							]}
							onChange={value => {
								const scale = value === "keep" ? value : WATERMARK_SCALES.find(entry => String(entry) === value)

								if (scale !== undefined) {
									set({ scale: scale satisfies DocxWatermarkScale })
								}
							}}
						/>
						<Field
							orientation="horizontal"
							className="self-end"
						>
							<Switch
								id={`${id}-washout`}
								checked={form.washout}
								onCheckedChange={washout => {
									set({ washout })
								}}
							/>
							<FieldLabel htmlFor={`${id}-washout`}>{t("previewDocxWatermarkWashout")}</FieldLabel>
						</Field>
					</>
				) : null}
				{form.refused ? (
					<FieldError
						role="alert"
						className="col-span-2"
					>
						{t("previewDocxWatermarkRefused")}
					</FieldError>
				) : null}
			</FieldGroup>
		</FormDialog>
	)
}
