import { useEffect, useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { PlusIcon, Redo2Icon, Undo2Icon } from "lucide-react"
import { cn } from "@filen/shared"
import type { SavedPdfSignature } from "@filen/shared/pdfSignatures"
import {
	normalizeStrokes,
	type PdfSignatureImage,
	type PdfSignatureRole,
	type PdfVisualSignature
} from "@filen/office/core/pdfedit/visualSignature"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Button } from "@/components/ui/button"
import { TooltipIconButton } from "@/components/ui/tooltipIconButton"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { createHistory } from "@/lib/editHistory"
import { useIsOnline } from "@/lib/useIsOnline"
import { log } from "@/lib/log"
import { SignaturePad } from "@/features/pdf/fillSign/signaturePad"
import { SignatureStylePicker } from "@/features/pdf/fillSign/signatureStylePicker"
import {
	imageFileSignature,
	loadSignatureFonts,
	renderTypedSignature,
	SIGNATURE_INK,
	strokesPath
} from "@/features/pdf/fillSign/signatureRender"
import {
	needsSignatureFallback,
	rememberedSignatureStyle,
	SIGNATURE_STYLES,
	type SignatureStyle
} from "@/features/pdf/fillSign/signatureStyles"
import { loadSavedSignatures, savedSignatures, savedVisualSignature, useSavedSignatures } from "@/features/pdf/fillSign/savedSignatures"

// "Add signature" / "Add initials": a row of the saved ones (and New), or a new one drawn, typed in one of the
// handwriting styles or taken from a picture; "Save for reuse" keeps a new one for every device. Place hands the
// result to `onPlace` (the caller places it on the page) and closes.

export interface SignatureDialogProps {
	open: boolean
	onOpenChange: (open: boolean) => void
	role: PdfSignatureRole
	onPlace: (signature: PdfVisualSignature) => void
	// Prefills the Type tab (the author name; initials are derived from it).
	defaultName?: string | undefined
}

type Strokes = readonly (readonly number[])[]
type SignatureTab = "draw" | "type" | "image"

export function SignatureDialog({ open, onOpenChange, role, onPlace, defaultName }: SignatureDialogProps) {
	const { t } = useTranslation("preview")

	return (
		<Dialog
			open={open}
			onOpenChange={onOpenChange}
		>
			<DialogContent
				data-preview-surface
				className="max-h-[90vh] overflow-y-auto sm:max-w-lg"
			>
				<DialogHeader>
					<DialogTitle>
						{t(role === "signature" ? "previewPdfSignatureDialogTitle" : "previewPdfInitialsDialogTitle")}
					</DialogTitle>
					<DialogDescription>{t("previewPdfSignatureDialogDescription")}</DialogDescription>
				</DialogHeader>
				{open ? (
					<SignatureDialogBody
						role={role}
						defaultName={defaultName}
						onPlace={signature => {
							onPlace(signature)
							onOpenChange(false)
						}}
					/>
				) : null}
			</DialogContent>
		</Dialog>
	)
}

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" })

// Initials from a name: the first character of each word, at most three.
function initialsOf(name: string): string {
	return name
		.trim()
		.split(/\s+/u)
		.slice(0, 3)
		.map(word => GRAPHEMES.segment(word)[Symbol.iterator]().next().value?.segment ?? "")
		.join("")
		.toLocaleUpperCase()
}

function SignatureDialogBody({
	role,
	defaultName,
	onPlace
}: {
	role: PdfSignatureRole
	defaultName: string | undefined
	onPlace: (signature: PdfVisualSignature) => void
}) {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const saved = useSavedSignatures()
	const online = useIsOnline()
	// The saved entries as they were when the stroke in progress began, shown until it ends: a row that comes or goes
	// moves the pad under the pen.
	const [heldList, setHeldList] = useState<readonly SavedPdfSignature[] | null>(null)
	const list = heldList ?? (role === "signature" ? saved.signatures : saved.initials)
	const [picked, setPicked] = useState<string | null>(null)
	// Set by New and by any work on a new signature, which the saved ones may arrive in the middle of.
	const [chosenNew, setChosenNew] = useState(false)
	const [tab, setTab] = useState<SignatureTab>("draw")
	const [history] = useState(() => createHistory<Strokes>([]))
	const [strokes, setStrokes] = useState<Strokes>([])
	const [typed, setTyped] = useState(() => (role === "initials" ? initialsOf(defaultName ?? "") : (defaultName ?? "").trim()))
	// The style picked on the Type tab, or shown when the text was first edited; until then the one the newest saved typed
	// signature was drawn in.
	const [pickedStyle, setPickedStyle] = useState<SignatureStyle | null>(null)
	const style = pickedStyle ?? rememberedSignatureStyle(list)
	// What the loaded faces cover: every style's own, and the fallback once a typed character needed it.
	const [fonts, setFonts] = useState<{ styles: boolean; fallback: boolean }>({ styles: false, fallback: false })
	const needsFallback = SIGNATURE_STYLES.some(item => needsSignatureFallback(typed, item))
	const fontsReady = fonts.styles && (fonts.fallback || !needsFallback)
	// A failed load stops the retries until the user asks for one.
	const [fontsFailed, setFontsFailed] = useState(false)
	// The chosen picture and an object URL showing it (revoked when replaced or on close).
	const [picture, setPicture] = useState<{ image: PdfSignatureImage; url: string } | null>(null)
	const image = picture?.image ?? null
	const [imageFailed, setImageFailed] = useState(false)
	// Bumped by every pick and on close: a decode ending after either is dropped.
	const pickRef = useRef(0)
	const [saveForReuse, setSaveForReuse] = useState(true)
	const [placing, setPlacing] = useState(false)
	// A saved entry is offered first; New (or no saved entries) shows the tabs.
	const selected = chosenNew ? null : (list.find(item => item.id === picked) ?? list[0] ?? null)
	const canSave = online && !saved.readOnly

	useEffect(() => {
		loadSavedSignatures().catch((error: unknown) => {
			log.warn("pdf", "saved signatures not loaded", { error })
		})
	}, [])

	useEffect(() => {
		if (tab !== "type" || fontsReady || fontsFailed) return

		let live = true

		loadSignatureFonts(SIGNATURE_STYLES, needsFallback).then(
			() => {
				if (live) setFonts(loaded => ({ styles: true, fallback: loaded.fallback || needsFallback }))
			},
			(error: unknown) => {
				log.warn("pdf", "signature fonts not loaded", { error })

				if (live) setFontsFailed(true)
			}
		)

		return () => {
			live = false
		}
	}, [tab, fontsReady, fontsFailed, needsFallback])

	useEffect(() => {
		const picks = pickRef

		return () => {
			picks.current += 1
		}
	}, [])

	useEffect(() => {
		if (picture === null) return

		const url = picture.url

		return () => {
			URL.revokeObjectURL(url)
		}
	}, [picture])

	function pushStrokes(next: Strokes): void {
		history.push(next)
		setStrokes(history.current)
	}

	function newSignature(): Promise<PdfVisualSignature | null> {
		if (tab === "draw") return Promise.resolve(normalizeStrokes(strokes))
		if (tab === "type") return renderTypedSignature(typed, style)

		return Promise.resolve(image)
	}

	function place(): void {
		if (selected !== null) {
			onPlace(savedVisualSignature(selected))

			return
		}

		setPlacing(true)
		newSignature().then(
			signature => {
				setPlacing(false)

				if (signature === null) return

				if (saveForReuse && canSave) {
					// A typed name keeps the style it was drawn in.
					const saving = tab === "type" ? savedSignatures.save(role, signature, style) : savedSignatures.save(role, signature)

					saving.catch((error: unknown) => {
						log.warn("pdf", "signature not saved for reuse", { error })
						toast.error(t("previewPdfSignatureSaveFailed"))
					})
				}

				onPlace(signature)
			},
			(error: unknown) => {
				setPlacing(false)
				log.warn("pdf", "signature not made", { error })
				toast.error(t("previewPdfSignatureImageFailed"))
			}
		)
	}

	function clear(): void {
		if (tab === "draw") pushStrokes([])
		else if (tab === "type") setTyped("")
		else {
			setPicture(null)
			setImageFailed(false)
		}
	}

	function chooseImage(file: File): void {
		pickRef.current += 1

		const pick = pickRef.current

		setImageFailed(false)
		imageFileSignature(file).then(
			chosen => {
				if (pick !== pickRef.current) return

				setPicture({ image: chosen, url: URL.createObjectURL(new Blob([chosen.png.slice()], { type: "image/png" })) })
			},
			(error: unknown) => {
				log.warn("pdf", "signature image not read", { error })

				if (pick !== pickRef.current) return

				setPicture(null)
				setImageFailed(true)
			}
		)
	}

	const ready =
		selected !== null || (tab === "draw" ? strokes.length > 0 : tab === "type" ? typed.trim() !== "" && fontsReady : image !== null)
	const empty = tab === "draw" ? strokes.length === 0 : tab === "type" ? typed === "" : image === null

	return (
		<div className="flex min-w-0 flex-col gap-4">
			{list.length > 0 ? (
				<div className="flex flex-col gap-2">
					<span
						id={`${id}-saved`}
						className="text-xs font-medium text-muted-foreground"
					>
						{t(role === "signature" ? "previewPdfSignatureSaved" : "previewPdfInitialsSaved")}
					</span>
					<div
						role="group"
						aria-labelledby={`${id}-saved`}
						className="flex flex-wrap gap-2"
					>
						{list.map((item, index) => (
							<SavedSignatureButton
								key={item.id}
								item={item}
								label={t(role === "signature" ? "previewPdfSignatureSavedItem" : "previewPdfInitialsSavedItem", {
									index: index + 1
								})}
								pressed={selected?.id === item.id}
								onClick={() => {
									setPicked(item.id)
									setChosenNew(false)
									setHeldList(null)
								}}
							/>
						))}
						<Button
							type="button"
							variant="outline"
							className="h-14"
							aria-pressed={selected === null}
							onClick={() => {
								setChosenNew(true)
							}}
						>
							<PlusIcon />
							{t("previewPdfSignatureNew")}
						</Button>
					</div>
				</div>
			) : null}
			{selected === null ? (
				<Tabs
					value={tab}
					onValueChange={(value: unknown) => {
						if (value !== "draw" && value !== "type" && value !== "image") return

						setTab(value)
						setChosenNew(true)
						setHeldList(null)
					}}
				>
					<TabsList className="w-full">
						<TabsTrigger value="draw">{t("previewPdfSignatureDraw")}</TabsTrigger>
						<TabsTrigger value="type">{t("previewPdfSignatureType")}</TabsTrigger>
						<TabsTrigger value="image">{t("previewPdfSignatureImage")}</TabsTrigger>
					</TabsList>
					<TabsContent
						value="draw"
						className="flex flex-col gap-2"
					>
						<SignaturePad
							strokes={strokes}
							label={t("previewPdfSignaturePad")}
							hint={t("previewPdfSignaturePadHint")}
							onStart={() => {
								setChosenNew(true)
								setHeldList(list)
							}}
							onStroke={stroke => {
								setHeldList(null)
								pushStrokes([...strokes, stroke])
							}}
						/>
						<div className="flex justify-end gap-1">
							<TooltipIconButton
								label={t("previewPdfSignatureUndoStroke")}
								disabled={!history.canUndo}
								onClick={() => {
									setStrokes(history.undo())
								}}
							>
								<Undo2Icon />
							</TooltipIconButton>
							<TooltipIconButton
								label={t("previewPdfSignatureRedoStroke")}
								disabled={!history.canRedo}
								onClick={() => {
									setStrokes(history.redo())
								}}
							>
								<Redo2Icon />
							</TooltipIconButton>
						</div>
					</TabsContent>
					<TabsContent
						value="type"
						className="flex flex-col gap-2"
					>
						<Label htmlFor={`${id}-typed`}>
							{t(role === "signature" ? "previewPdfSignatureTypeLabel" : "previewPdfInitialsTypeLabel")}
						</Label>
						<Input
							id={`${id}-typed`}
							value={typed}
							autoComplete="off"
							spellCheck={false}
							maxLength={role === "signature" ? 80 : 8}
							onChange={event => {
								setTyped(event.target.value)
								setPickedStyle(style)
								setChosenNew(true)
							}}
						/>
						<SignatureStylePicker
							text={typed}
							value={style}
							onChange={next => {
								setPickedStyle(next)
								setChosenNew(true)
							}}
						/>
						{fontsFailed && !fontsReady ? (
							<div
								role="alert"
								className="flex items-center justify-between gap-2 text-xs text-destructive"
							>
								<span>{t("previewPdfSignatureFontsFailed")}</span>
								<Button
									type="button"
									variant="outline"
									size="sm"
									onClick={() => {
										setFontsFailed(false)
									}}
								>
									{t("common:tryAgain")}
								</Button>
							</div>
						) : null}
					</TabsContent>
					<TabsContent
						value="image"
						className="flex flex-col gap-2"
					>
						<input
							id={`${id}-file`}
							type="file"
							accept="image/png,image/jpeg,image/webp,image/heic,image/heif,.heic,.heif,.hif"
							hidden
							onChange={event => {
								const file = event.target.files?.[0]

								event.target.value = ""

								if (file !== undefined) chooseImage(file)
							}}
						/>
						<div className="flex h-28 items-center justify-center overflow-hidden rounded-xl border border-input bg-white">
							{picture === null ? (
								<Button
									type="button"
									variant="outline"
									onClick={() => {
										setChosenNew(true)
										document.getElementById(`${id}-file`)?.click()
									}}
								>
									{t("previewPdfSignatureChooseImage")}
								</Button>
							) : (
								<img
									src={picture.url}
									alt=""
									className="max-h-full max-w-full object-contain"
								/>
							)}
						</div>
						{imageFailed ? (
							<p
								role="alert"
								className="text-xs text-destructive"
							>
								{t("previewPdfSignatureImageFailed")}
							</p>
						) : null}
					</TabsContent>
				</Tabs>
			) : (
				<div className="flex h-32 items-center justify-center rounded-xl border border-input bg-white p-3">
					<SignaturePreview item={selected} />
				</div>
			)}
			{selected === null ? (
				<div className="flex flex-col gap-1">
					<div className="flex items-center gap-2">
						<input
							id={`${id}-reuse`}
							type="checkbox"
							className="size-4 accent-primary"
							checked={saveForReuse && canSave}
							disabled={!canSave}
							onChange={event => {
								setSaveForReuse(event.target.checked)
							}}
						/>
						<Label htmlFor={`${id}-reuse`}>{t("previewPdfSignatureSaveForReuse")}</Label>
					</div>
					{saved.readOnly ? <p className="text-xs text-muted-foreground">{t("previewPdfSignatureSaveReadOnly")}</p> : null}
				</div>
			) : null}
			<DialogFooter>
				{selected === null ? (
					<Button
						type="button"
						variant="outline"
						disabled={empty || placing}
						onClick={clear}
					>
						{t("previewPdfSignatureClear")}
					</Button>
				) : null}
				<Button
					type="button"
					disabled={!ready || placing}
					onClick={place}
				>
					{t("previewPdfSignaturePlace")}
				</Button>
			</DialogFooter>
		</div>
	)
}

function SavedSignatureButton({
	item,
	label,
	pressed,
	onClick
}: {
	item: SavedPdfSignature
	label: string
	pressed: boolean
	onClick: () => void
}) {
	return (
		<button
			type="button"
			aria-label={label}
			aria-pressed={pressed}
			className={cn(
				"flex h-14 w-28 items-center justify-center rounded-xl border bg-white p-1.5 outline-none focus-visible:ring-3 focus-visible:ring-ring/30",
				pressed ? "border-primary ring-2 ring-primary/40" : "border-input"
			)}
			onClick={onClick}
		>
			<SignaturePreview item={item} />
		</button>
	)
}

// A saved signature drawn as it will be placed: strokes as an SVG path, an image as itself.
export function SignaturePreview({ item }: { item: SavedPdfSignature }) {
	const data = item.data

	if (data.kind === "image") {
		return (
			<img
				src={`data:image/png;base64,${data.png}`}
				alt=""
				className="max-h-full max-w-full object-contain"
			/>
		)
	}

	return (
		<svg
			viewBox={`0 0 ${String(data.width)} ${String(data.height)}`}
			className="max-h-full max-w-full"
			aria-hidden
		>
			<path
				d={strokesPath(data.strokes)}
				fill="none"
				stroke={SIGNATURE_INK}
				strokeWidth={2}
				strokeLinecap="round"
				strokeLinejoin="round"
				vectorEffect="non-scaling-stroke"
			/>
		</svg>
	)
}
