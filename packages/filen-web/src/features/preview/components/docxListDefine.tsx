import { useEffect, useId, useRef, type SubmitEvent } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import {
	DOCX_LIST_ALIGNMENTS,
	DOCX_LIST_NUMBER_FORMATS,
	docxListMarkerSample,
	type DocxEditorCommand,
	type DocxListAlignment,
	type DocxListLevelDefinition,
	type DocxListNumberFormat
} from "@filen/office/core/docx/edit"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { cn } from "@filen/shared"
import { lengthUnit, useInputForm, type DocxInputChannelProps } from "@/features/preview/components/docxEditor.logic"
import { DocxChoiceField } from "@/features/preview/components/docxFields"
import {
	DOCX_BULLET_SYMBOLS,
	bulletPictureBytes,
	listDefineCommand,
	listDefineForm,
	listDefineKind,
	listDefinitions,
	updateListLevel,
	validBullet,
	type DocxBulletPicture,
	type DocxListDefineForm,
	type DocxListDefineKind,
	type DocxListLevelForm
} from "@/features/preview/components/docxListDefine.logic"
import { BROWSER_PICTURE_CODECS, fileSource } from "@/features/preview/lib/docxImages"
import { pictureRefusalKey, preparePicture, type PictureMedia } from "@/features/preview/lib/docxImages.logic"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import type { PreviewKey } from "@/lib/i18n"
import { log } from "@/lib/log"
import { useLatestRef } from "@/lib/useLatestRef"

// Define New Bullet, Define New Number Format and Define New Multilevel List (list.define's input, asked for
// from the list menus with the kind as the request's detail): the fields of one level, or of the level picked of
// nine, and a preview of the markers.

const FORMAT_KEYS: Readonly<Record<DocxListNumberFormat | "bullet", PreviewKey>> = {
	bullet: "previewDocxListFormatBullet",
	decimal: "previewDocxListFormatDecimal",
	decimalZero: "previewDocxListFormatDecimalZero",
	upperRoman: "previewDocxListFormatUpperRoman",
	lowerRoman: "previewDocxListFormatLowerRoman",
	upperLetter: "previewDocxListFormatUpperLetter",
	lowerLetter: "previewDocxListFormatLowerLetter",
	ordinal: "previewDocxListFormatOrdinal",
	cardinalText: "previewDocxListFormatCardinalText",
	ordinalText: "previewDocxListFormatOrdinalText",
	none: "previewDocxListFormatNone"
}

const ALIGNMENT_KEYS: Readonly<Record<DocxListAlignment, PreviewKey>> = {
	left: "previewDocxTabLeft",
	center: "previewDocxTabCenter",
	right: "previewDocxTabRight"
}

const TITLE_KEYS: Readonly<Record<DocxListDefineKind, PreviewKey>> = {
	bullet: "previewDocxDefineBulletTitle",
	numbered: "previewDocxDefineNumberTitle",
	multilevel: "previewDocxDefineMultilevelTitle"
}

const BODY_KEYS: Readonly<Record<DocxListDefineKind, PreviewKey>> = {
	bullet: "previewDocxDefineBulletBody",
	numbered: "previewDocxDefineNumberBody",
	multilevel: "previewDocxDefineMultilevelBody"
}

const LEVEL_NUMBERS = ["1", "2", "3", "4", "5", "6", "7", "8", "9"] as const

// What a picture bullet takes from this device: pictures the preview shows, WebP (converted) and SVG (as PNG).
const BULLET_PICTURE_ACCEPT = "image/png,image/jpeg,image/gif,image/bmp,image/webp,image/svg+xml,.svg,.webp"

function BulletPicture({
	picture,
	onPick,
	onRemove
}: {
	picture: DocxBulletPicture | undefined
	onPick: (file: File) => void
	onRemove: () => void
}) {
	const { t } = useTranslation("preview")
	const inputRef = useRef<HTMLInputElement | null>(null)

	return (
		<Field className="col-span-2">
			<div className="flex items-center gap-2">
				{picture === undefined ? null : (
					<img
						src={picture.url}
						alt={t("previewDocxDefineBulletPictureAlt")}
						className="size-8 rounded-md border object-contain p-1"
					/>
				)}
				<Button
					type="button"
					variant="outline"
					size="sm"
					onClick={() => {
						inputRef.current?.click()
					}}
				>
					{t(picture === undefined ? "previewDocxDefineBulletPicture" : "previewDocxDefineBulletPictureChange")}
				</Button>
				{picture === undefined ? null : (
					<Button
						type="button"
						variant="ghost"
						size="sm"
						onClick={onRemove}
					>
						{t("previewDocxDefineBulletPictureRemove")}
					</Button>
				)}
				<input
					ref={inputRef}
					type="file"
					accept={BULLET_PICTURE_ACCEPT}
					hidden
					aria-label={t("previewDocxDefineBulletPicture")}
					onChange={event => {
						const file = event.target.files?.[0]

						event.target.value = ""

						if (file !== undefined) {
							onPick(file)
						}
					}}
				/>
			</div>
			{picture === undefined ? null : <FieldDescription>{t("previewDocxDefineBulletPictureHint")}</FieldDescription>}
		</Field>
	)
}

function BulletPicker({ value, onChange }: { value: string; onChange: (bullet: string) => void }) {
	const { t } = useTranslation("preview")
	const id = useId()

	return (
		<Field className="col-span-2">
			<FieldLabel htmlFor={id}>{t("previewDocxDefineBulletCharacter")}</FieldLabel>
			<div
				role="group"
				aria-label={t("previewDocxDefineBulletSymbols")}
				className="grid grid-cols-8 gap-1"
			>
				{DOCX_BULLET_SYMBOLS.map(symbol => (
					<button
						key={symbol}
						type="button"
						aria-pressed={value === symbol}
						className={cn("h-8 rounded-md border text-base hover:bg-accent", value === symbol && "bg-accent ring-1 ring-ring")}
						onClick={() => {
							onChange(symbol)
						}}
					>
						{symbol}
					</button>
				))}
			</div>
			<Input
				id={id}
				value={value}
				maxLength={4}
				className="w-20 text-center"
				onChange={event => {
					onChange(event.target.value)
				}}
			/>
			{value !== "" && !validBullet(value) ? <FieldError>{t("previewDocxDefineBulletInvalid")}</FieldError> : null}
		</Field>
	)
}

function LevelFields({
	form,
	entry,
	unit,
	update,
	pickPicture,
	removePicture
}: {
	form: DocxListDefineForm
	entry: DocxListLevelForm
	unit: string
	update: (change: Partial<DocxListLevelForm>) => void
	// Undefined where picture bullets are not offered.
	pickPicture: ((file: File) => void) | undefined
	removePicture: () => void
}) {
	const { t } = useTranslation("preview")
	const id = useId()
	const multilevel = form.kind === "multilevel"
	const formats: readonly (DocxListNumberFormat | "bullet")[] = multilevel
		? ["bullet", ...DOCX_LIST_NUMBER_FORMATS]
		: DOCX_LIST_NUMBER_FORMATS

	return (
		<>
			{form.kind === "bullet" ? null : (
				<DocxChoiceField
					label={t("previewDocxDefineNumberStyle")}
					value={entry.format}
					items={formats.map(format => ({ value: format, label: t(FORMAT_KEYS[format]) }))}
					onChange={format => {
						update({ format })
					}}
				/>
			)}
			{entry.format === "bullet" ? (
				<>
					<BulletPicker
						value={entry.bullet}
						onChange={bullet => {
							update({ bullet })
						}}
					/>
					{pickPicture === undefined ? null : (
						<BulletPicture
							picture={entry.picture}
							onPick={pickPicture}
							onRemove={removePicture}
						/>
					)}
				</>
			) : (
				<>
					<Field>
						<FieldLabel htmlFor={`${id}-start`}>{t("previewDocxDefineStartAt")}</FieldLabel>
						<Input
							id={`${id}-start`}
							inputMode="numeric"
							maxLength={5}
							value={entry.start}
							onChange={event => {
								update({ start: event.target.value })
							}}
						/>
					</Field>
					<Field>
						<FieldLabel htmlFor={`${id}-before`}>{t("previewDocxDefineTextBefore")}</FieldLabel>
						<Input
							id={`${id}-before`}
							maxLength={16}
							value={entry.before}
							onChange={event => {
								update({ before: event.target.value })
							}}
						/>
					</Field>
					<Field>
						<FieldLabel htmlFor={`${id}-after`}>{t("previewDocxDefineTextAfter")}</FieldLabel>
						<Input
							id={`${id}-after`}
							maxLength={16}
							value={entry.after}
							onChange={event => {
								update({ after: event.target.value })
							}}
						/>
					</Field>
					{multilevel && form.level > 0 ? (
						<Field
							orientation="horizontal"
							className="col-span-2"
						>
							<FieldLabel htmlFor={`${id}-above`}>{t("previewDocxDefineWithAbove")}</FieldLabel>
							<Switch
								id={`${id}-above`}
								checked={entry.withAbove}
								onCheckedChange={withAbove => {
									update({ withAbove })
								}}
							/>
						</Field>
					) : null}
				</>
			)}
			<DocxChoiceField
				label={t("previewDocxDefineAlignment")}
				value={entry.jc}
				items={DOCX_LIST_ALIGNMENTS.map(jc => ({ value: jc, label: t(ALIGNMENT_KEYS[jc]) }))}
				onChange={jc => {
					update({ jc })
				}}
			/>
			{multilevel ? (
				<>
					<Field>
						<FieldLabel htmlFor={`${id}-left`}>{t("previewDocxDefineTextIndent", { unit })}</FieldLabel>
						<Input
							id={`${id}-left`}
							inputMode="decimal"
							value={entry.left}
							onChange={event => {
								update({ left: event.target.value })
							}}
						/>
					</Field>
					<Field>
						<FieldLabel htmlFor={`${id}-hanging`}>{t("previewDocxDefineHanging", { unit })}</FieldLabel>
						<Input
							id={`${id}-hanging`}
							inputMode="decimal"
							value={entry.hanging}
							onChange={event => {
								update({ hanging: event.target.value })
							}}
						/>
					</Field>
				</>
			) : null}
		</>
	)
}

// The markers the definition shows: three items of a one-level list, one item of each level of a multilevel one.
function Preview({
	definitions,
	pictures,
	multilevel
}: {
	definitions: readonly (DocxListLevelDefinition | undefined)[]
	// Each level's picture bullet shown, by level.
	pictures: readonly (string | undefined)[]
	multilevel: boolean
}) {
	const { t } = useTranslation("preview")
	const levels: DocxListLevelDefinition[] = []

	for (const definition of definitions) {
		if (definition === undefined) {
			return null
		}

		levels.push(definition)
	}

	const rows = multilevel ? levels.map((_level, level) => ({ level, count: 0 })) : [0, 1, 2].map(count => ({ level: 0, count }))

	return (
		<figure className="col-span-2 flex flex-col gap-1">
			<figcaption className="text-sm font-medium">{t("previewDocxDefinePreview")}</figcaption>
			<ol className="flex flex-col gap-0.5 rounded-md border bg-background p-2 text-sm">
				{rows.map(row => (
					<li
						key={`${String(row.level)}-${String(row.count)}`}
						className="flex gap-2 whitespace-pre"
						style={{ paddingInlineStart: `${String(row.level * 12)}px` }}
					>
						<span className="min-w-8">
							{levels[row.level]?.picture !== undefined && pictures[row.level] !== undefined ? (
								<img
									src={pictures[row.level]}
									alt=""
									className="inline-block size-[1em] object-contain align-baseline"
								/>
							) : (
								docxListMarkerSample(levels, row.level, row.count)
							)}
						</span>
						<span
							aria-hidden
							className="h-2 w-24 self-center rounded bg-muted"
						/>
					</li>
				))}
			</ol>
		</figure>
	)
}

export interface DocxListDefineDialogProps extends DocxInputChannelProps {
	execute: (command: DocxEditorCommand) => void
	// The editor's media store (a picture bullet's picture is registered there) and the editor, whose next change
	// ends a picture's wait for a command held back (for the author's name).
	media: PictureMedia
	editor: PagedEditor | undefined
	// Picture bullets are offered (a document saved as ODT or RTF takes none).
	pictures: boolean
}

export function DocxListDefineDialog({ execute, media, editor, pictures, inputRequest, onInputDone }: DocxListDefineDialogProps) {
	const { t } = useTranslation(["preview", "common"])
	const unit = lengthUnit(navigator.language)
	const { request, form, setForm } = useInputForm(
		inputRequest,
		asked => asked.type === "list.define",
		asked => listDefineForm(listDefineKind(asked.detail), unit)
	)
	const latest = useLatestRef({ media, editor, form })
	// Pictures picked and not yet in a command (handle -> object URL), pictures being read, and pictures a command
	// held back waits on.
	const pickedRef = useRef(new Map<number, string>())
	const readingRef = useRef(new Set<AbortController>())
	const waitingRef = useRef(new Set<() => void>())
	const giveBack = (handle: number): void => {
		const url = pickedRef.current.get(handle)

		if (url !== undefined) {
			URL.revokeObjectURL(url)
		}

		pickedRef.current.delete(handle)
		latest.current.media.releaseMedia(handle)
	}

	useEffect(() => {
		const picked = pickedRef.current
		const reading = readingRef.current
		const waiting = waitingRef.current

		return () => {
			for (const controller of reading) {
				controller.abort()
			}

			for (const [handle, url] of picked) {
				URL.revokeObjectURL(url)
				media.releaseMedia(handle)
			}

			for (const settle of waiting) {
				settle()
			}

			picked.clear()
			waiting.clear()
		}
	}, [media])

	const pickPicture = async (file: File): Promise<void> => {
		const controller = new AbortController()

		readingRef.current.add(controller)

		try {
			const prepared = await preparePicture(fileSource(file), BROWSER_PICTURE_CODECS, controller.signal)

			if (!prepared.ok) {
				toast.error(t(pictureRefusalKey(prepared.refusal)))

				return
			}

			// The dialog closed while it was read.
			if (controller.signal.aborted) {
				return
			}

			const picture = bulletPictureBytes(prepared.value)

			if (picture === undefined) {
				toast.error(t(pictureRefusalKey("format")))

				return
			}

			const handle = latest.current.media.addMedia(picture.bytes, { contentType: picture.contentType, name: file.name })

			if (handle === undefined) {
				toast.error(t(pictureRefusalKey("full")))

				return
			}

			const url = URL.createObjectURL(new Blob([picture.bytes as Uint8Array<ArrayBuffer>], { type: picture.contentType }))

			const current = latest.current.form
			const replaced = current?.levels[current.level]?.picture

			pickedRef.current.set(handle, url)

			if (replaced !== undefined) {
				giveBack(replaced.handle)
			}

			setForm(previous => updateListLevel(previous, { picture: { handle, url } }))
		} catch (error) {
			if (!controller.signal.aborted) {
				log.warn("docx", "picture bullet not read", { error })
				toast.error(t(pictureRefusalKey("failed")))
			}
		} finally {
			readingRef.current.delete(controller)
		}
	}
	const removePicture = (): void => {
		const removed = form?.levels[form.level]?.picture

		if (removed !== undefined) {
			giveBack(removed.handle)
		}

		setForm(previous => updateListLevel(previous, { picture: undefined }))
	}
	// The pictures a command took wait for it to run: given back (unless a list holds them) once the document changes,
	// at once when it did.
	const settle = (handles: readonly number[]): void => {
		const { editor: current, media: store } = latest.current
		const release = (): void => {
			for (const handle of handles) {
				store.releaseMedia(handle)
			}
		}

		if (current === undefined) {
			release()

			return
		}

		const doc = current.state.doc
		let unsubscribe = (): void => undefined
		const done = (): void => {
			unsubscribe()
			waitingRef.current.delete(done)
			release()
		}

		unsubscribe = current.subscribe(() => {
			if (current.state.doc !== doc) {
				done()
			}
		})
		waitingRef.current.add(done)
	}
	const close = (): void => {
		for (const controller of readingRef.current) {
			controller.abort()
		}

		for (const handle of [...pickedRef.current.keys()]) {
			giveBack(handle)
		}

		if (request !== null) {
			onInputDone(request.nonce)
		}
	}
	const command = form === null ? null : listDefineCommand(form, unit)
	const entry = form?.levels[form.level]

	return (
		<FormDialog
			open={form !== null}
			pending={false}
			title={form === null ? "" : t(TITLE_KEYS[form.kind])}
			description={form === null ? "" : t(BODY_KEYS[form.kind])}
			submitLabel={t("previewDocxApplyAction")}
			cancelLabel={t("common:cancel")}
			canSubmit={command !== null}
			wide={form?.kind === "multilevel"}
			onOpenChange={open => {
				if (!open) {
					close()
				}
			}}
			onSubmit={(event: SubmitEvent) => {
				event.preventDefault()

				if (command?.type === "list.define") {
					const used = command.levels.flatMap(level => (level.picture === undefined ? [] : [level.picture]))
					const before = latest.current.editor?.state.doc

					// The pictures the command takes stay registered; their URLs go with the dialog.
					for (const handle of used) {
						const url = pickedRef.current.get(handle)

						if (url !== undefined) {
							URL.revokeObjectURL(url)
						}

						pickedRef.current.delete(handle)
					}

					execute(command)

					if (used.length > 0) {
						if (latest.current.editor?.state.doc !== before) {
							for (const handle of used) {
								latest.current.media.releaseMedia(handle)
							}
						} else {
							settle(used)
						}
					}
				}

				close()
			}}
		>
			{form === null || entry === undefined ? null : (
				<FieldGroup className="grid grid-cols-2 gap-4">
					{form.kind === "multilevel" ? (
						<div
							role="group"
							aria-label={t("previewDocxDefineLevel")}
							className="col-span-2 flex flex-wrap gap-1"
						>
							{LEVEL_NUMBERS.map((label, level) => (
								<button
									key={label}
									type="button"
									aria-pressed={form.level === level}
									aria-label={t("previewDocxDefineLevelNumber", { level: label })}
									className={cn(
										"size-8 rounded-md border text-sm hover:bg-accent",
										form.level === level && "bg-accent ring-1 ring-ring"
									)}
									onClick={() => {
										setForm(previous => ({ ...previous, level }))
									}}
								>
									{label}
								</button>
							))}
						</div>
					) : null}
					<LevelFields
						form={form}
						entry={entry}
						unit={unit}
						update={change => {
							setForm(previous => updateListLevel(previous, change))
						}}
						pickPicture={
							pictures
								? file => {
										void pickPicture(file)
									}
								: undefined
						}
						removePicture={removePicture}
					/>
					<Preview
						definitions={listDefinitions(form, unit)}
						pictures={form.levels.map(level => level.picture?.url)}
						multilevel={form.kind === "multilevel"}
					/>
					{command === null ? <FieldError className="col-span-2">{t("previewDocxDefineInvalid")}</FieldError> : null}
				</FieldGroup>
			)}
		</FormDialog>
	)
}
