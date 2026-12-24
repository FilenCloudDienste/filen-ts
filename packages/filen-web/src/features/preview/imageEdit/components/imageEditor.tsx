import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import { Redo2Icon, SquareSplitHorizontalIcon, Undo2Icon } from "lucide-react"
import { cn, deepEqual, isAbortError } from "@filen/shared"
import { ToolSheet } from "@/components/toolSheet"
import { Button } from "@/components/ui/button"
import { Separator } from "@/components/ui/separator"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { TooltipIconButton } from "@/components/ui/tooltipIconButton"
import { PreviewLoading } from "@/features/preview/components/previewErrorState"
import type {
	Adjustments,
	AspectPreset,
	EditCapabilities,
	EditSession,
	ImageEditorCommands,
	ImageEditRecipe,
	ImageEditSource,
	ImageExportSource,
	MarkupColor,
	MarkupItem,
	SourceInfo
} from "@/features/preview/imageEdit/types"
import {
	aspectRect,
	clampCrop,
	geometryMatrix,
	IDENTITY_ADJUSTMENTS,
	identityRecipe,
	invertMatrix3,
	isIdentity,
	matrixScale,
	outputSize,
	transformPoint,
	turnedSize,
	type Crop,
	type Size
} from "@/features/preview/imageEdit/lib/recipe"
import { createHistory, type EditHistory } from "@/lib/editHistory"
import { ImageEditPanel, type EditTab } from "@/features/preview/imageEdit/components/imageEditPanel"
import { CropOverlay } from "@/features/preview/imageEdit/components/cropOverlay"
import { MarkupLayer } from "@/features/preview/imageEdit/components/markupLayer"
import { MARKUP_COLORS, type MarkupMapping, type MarkupTool, type MarkupWidth } from "@/features/preview/imageEdit/components/markupStyle"
import { displayRecipe, exportForTarget, loadOnce } from "@/features/preview/imageEdit/components/editorSession"
import {
	cropFromFrame,
	cropOnFrame,
	fitBox,
	flip,
	normalisedRatio,
	rotateLeft
} from "@/features/preview/imageEdit/components/editorGeometry"
import { isImeKeydown } from "@filen/shared/keymap"
import { isMacPlatform } from "@/lib/keymap/kbd.logic"
import { Kbd } from "@/lib/keymap/kbd"
import { isRecordingCombo, useBindings } from "@/lib/keymap/registry"
import { useEditorLayerKeys } from "@/lib/keymap/editorLayerKeys"
import { imageEditorKey, type EditorImageAction } from "@/features/preview/imageEdit/lib/keys"
import { useLatestRef } from "@/lib/useLatestRef"
import { log } from "@/lib/log"

export interface ImageEditorProps {
	// The original's pixels; the editor hands them to the session once.
	source: ImageEditSource
	info: SourceInfo
	// Opened by the overlay on entering edit mode, closed by it on leaving.
	session: EditSession
	capabilities: EditCapabilities
	// A save is in flight: nothing can change.
	locked: boolean
	onDirtyChange: (dirty: boolean) => void
	// The canvas could not be attached or the picture not loaded (the load is never retried): the overlay leaves edit
	// mode. Called once.
	onLoadFailed: () => void
	// Registered while mounted: the overlay reads the export through it to save.
	saveRef: RefObject<ImageExportSource | null>
	// Registered while mounted: the overlay header's undo, redo and revert.
	commandsRef: RefObject<ImageEditorCommands | null>
}

// Filter thumbnails, square, in CSS px.
const FILTER_THUMBNAIL_SIZE = 96

// Every slider, for the reset adjustments key.
const ADJUSTMENT_KEYS: readonly (keyof Adjustments)[] = Object.keys(IDENTITY_ADJUSTMENTS).filter(
	(key): key is keyof Adjustments => key in IDENTITY_ADJUSTMENTS
)

const MARKUP_TOOL_OF: Readonly<Record<Extract<EditorImageAction, `preview.imageTool${string}`>, MarkupTool>> = {
	"preview.imageToolPen": "pen",
	"preview.imageToolHighlighter": "highlighter",
	"preview.imageToolArrow": "arrow",
	"preview.imageToolText": "text",
	"preview.imageToolEraser": "eraser"
}

// A key in a text field is the field's own (its undo, its typing); a slider thumb's range input is not one.
function isTextField(target: EventTarget | null): boolean {
	return target instanceof Element && target.matches("input:not([type=range]), textarea, [contenteditable]")
}

interface Snapshot {
	recipe: ImageEditRecipe
	canUndo: boolean
	canRedo: boolean
}

function snapshotOf(history: EditHistory<ImageEditRecipe>): Snapshot {
	return { recipe: history.current, canUndo: history.canUndo, canRedo: history.canRedo }
}

// Records the text still in its field (`flush` is MarkupLayer's), locked or not.
function pushOpenText(history: EditHistory<ImageEditRecipe>, flush: (() => readonly MarkupItem[] | null) | null): void {
	const markup = flush?.() ?? null

	if (markup !== null && !deepEqual(markup, history.current.markup)) {
		history.push({ ...history.current, markup }, undefined)
	}
}

// The image editing surface inside the preview overlay: the picture (drawn by the render worker on a canvas this
// component hands it), the crop frame or the drawing layer over it, undo/redo and hold-to-compare floating beneath it, and
// the tools panel beside it (a bottom sheet under the sm breakpoint). The overlay owns the header (cancel, revert, save).
export function ImageEditor(props: ImageEditorProps) {
	const { t } = useTranslation("preview")
	const idBase = useId()
	const rootRef = useRef<HTMLDivElement | null>(null)
	const stageRef = useRef<HTMLDivElement | null>(null)
	const slotRef = useRef<HTMLDivElement | null>(null)
	const [history] = useState(() => createHistory(identityRecipe()))
	// What renders reads: the history is mutable and read in handlers only.
	const [snapshot, setSnapshot] = useState<Snapshot>(() => snapshotOf(history))
	const [loaded, setLoaded] = useState<Size | null>(null)
	// The picture could not be opened, or its render worker broke later.
	const [failed, setFailed] = useState(false)
	const ready = loaded !== null && !failed
	const onLoadFailed = useLatestRef(props.onLoadFailed)
	// Strict Mode runs the attach twice, both on the session's one cached load: the overlay hears of a failure once.
	const failureReported = useRef(false)
	const [stage, setStage] = useState<Size>({ width: 0, height: 0 })
	const [tab, setTab] = useState<EditTab>("adjust")
	const [compare, setCompare] = useState(false)
	const [tool, setTool] = useState<MarkupTool>("pen")
	const [color, setColor] = useState<MarkupColor>(MARKUP_COLORS[0]?.color ?? "#ef4444")
	const [width, setWidth] = useState<MarkupWidth>(1)
	const [editingText, setEditingText] = useState<string | null>(null)
	// Text being typed into a markup field, not committed yet: an unsaved edit all the same.
	const [pendingText, setPendingText] = useState(false)
	// Ends an open markup text edit and returns the markup with its text (MarkupLayer), for a save.
	const flushMarkupRef = useRef<(() => readonly MarkupItem[] | null) | null>(null)
	const [thumbnails, setThumbnails] = useState<{ key: string; bitmaps: readonly ImageBitmap[] } | null>(null)
	// The bitmaps on show, closed when replaced or on unmount.
	const thumbnailsRef = useRef<readonly ImageBitmap[]>([])
	// The crop a run of straightening started from, so straightening back gives it back whole.
	const straightenBase = useRef<Crop | null>(null)
	const dirtyRef = useRef(false)
	const bindings = useBindings()
	// The physical key holding the original on screen (the compare key), null while none does.
	const compareCode = useRef<string | null>(null)

	const recipe = snapshot.recipe
	const geometry = recipe.geometry
	const sourceSize: Size = loaded ?? { width: props.info.width, height: props.info.height }
	const frameSize = turnedSize(geometry.quarterTurns, sourceSize)

	const sync = (): void => {
		setSnapshot(snapshotOf(history))
	}

	// A choice that changes nothing (the filter already picked, a reset with nothing to reset) is no step and keeps the
	// redo steps.
	const commit = (next: ImageEditRecipe, coalesceKey: string | undefined): void => {
		if (props.locked || deepEqual(next, history.current)) {
			return
		}

		history.push(next, coalesceKey)
		sync()
	}

	const commitGeometry = (next: ImageEditRecipe["geometry"]): void => {
		straightenBase.current = null
		commit({ ...history.current, geometry: next }, undefined)
	}

	const undo = (): void => {
		if (props.locked) {
			return
		}

		straightenBase.current = null
		history.undo()
		sync()
	}

	const redo = (): void => {
		if (props.locked) {
			return
		}

		straightenBase.current = null
		history.redo()
		sync()
	}

	const revert = (): void => {
		straightenBase.current = null
		commit(identityRecipe(), undefined)
	}

	const handleAdjust = (key: keyof Adjustments, value: number, coalesce: boolean): void => {
		const current = history.current

		commit({ ...current, adjustments: { ...current.adjustments, [key]: value } }, coalesce ? `adjust-${key}` : undefined)
	}

	// The crop shrinks just enough to stay inside the turned picture, from the crop the run started with.
	const handleStraighten = (angle: number): void => {
		const current = history.current.geometry
		const base = straightenBase.current ?? current.crop
		const frame = turnedSize(current.quarterTurns, sourceSize)

		straightenBase.current = base
		commit({ ...history.current, geometry: { ...current, angle, crop: clampCrop(base, angle, frame) } }, "straighten")
	}

	const handleAspect = (aspect: AspectPreset): void => {
		const current = history.current.geometry
		const frame = turnedSize(current.quarterTurns, sourceSize)

		commitGeometry({
			...current,
			aspect,
			crop: aspect === "free" ? current.crop : clampCrop(aspectRect(aspect, frame), current.angle, frame)
		})
	}

	const handleTurn = (next: ImageEditRecipe["geometry"]): void => {
		commitGeometry({ ...next, crop: clampCrop(next.crop, next.angle, turnedSize(next.quarterTurns, sourceSize)) })
	}

	const handleCrop = (shown: Crop, coalesceKey: string | undefined): void => {
		const current = history.current.geometry
		const frame = turnedSize(current.quarterTurns, sourceSize)

		// Left where it is shown: turning a straightened picture's crop to the frame and back would round it to another.
		if (deepEqual(shown, cropOnFrame(current.crop, current.angle, frame))) {
			return
		}

		straightenBase.current = null
		commit(
			{
				...history.current,
				geometry: { ...current, crop: clampCrop(cropFromFrame(shown, current.angle, frame), current.angle, frame) }
			},
			coalesceKey
		)
	}

	const handleMarkup = (markup: readonly MarkupItem[], coalesceKey: string | undefined): void => {
		commit({ ...history.current, markup }, coalesceKey)
	}

	const handleResetAdjustments = (keys: readonly (keyof Adjustments)[]): void => {
		const current = history.current
		const adjustments = { ...current.adjustments }

		for (const key of keys) {
			adjustments[key] = 0
		}

		commit({ ...current, adjustments }, undefined)
	}

	const changeTab = (next: EditTab): void => {
		// The text field commits on blur as focus leaves it; its item must not stay hidden.
		setEditingText(null)
		setTab(next)
	}

	const runKey = (action: EditorImageAction): void => {
		switch (action) {
			case "preview.imageUndo":
				undo()
				break
			case "preview.imageRedo":
				redo()
				break
			case "preview.imageRevert":
				if (!isIdentity(history.current)) {
					revert()
				}

				break
			case "preview.imageCompare":
				if (ready) {
					setCompare(true)
				}

				break
			case "preview.imageTabAdjust":
				changeTab("adjust")
				break
			case "preview.imageTabCrop":
				changeTab("crop")
				break
			case "preview.imageTabFilters":
				changeTab("filters")
				break
			case "preview.imageTabMarkup":
				changeTab("markup")
				break
			case "preview.imageRotateLeft":
				handleTurn(rotateLeft(history.current.geometry))
				break
			case "preview.imageRotateRight":
				// Three quarter turns left are one right.
				handleTurn(rotateLeft(rotateLeft(rotateLeft(history.current.geometry))))
				break
			case "preview.imageFlipHorizontal":
				handleTurn(flip(history.current.geometry, "horizontal"))
				break
			case "preview.imageFlipVertical":
				handleTurn(flip(history.current.geometry, "vertical"))
				break
			case "preview.imageResetAdjustments":
				handleResetAdjustments(ADJUSTMENT_KEYS)
				break
			case "preview.imageResetGeometry":
				commitGeometry(identityRecipe().geometry)
				break
			case "preview.imageToolPen":
			case "preview.imageToolHighlighter":
			case "preview.imageToolArrow":
			case "preview.imageToolText":
			case "preview.imageToolEraser":
				setTool(MARKUP_TOOL_OF[action])
				changeTab("markup")
				break
		}
	}

	// The editor's keys, here and elsewhere in its layer (the overlay's header), but never in a text field, which keeps
	// its own undo and typing. Holding the compare key shows the original until it is let go (compareCode).
	const handleKey = (event: KeyboardEvent | ReactKeyboardEvent): void => {
		if (props.locked || event.defaultPrevented || isTextField(event.target) || isImeKeydown(event) || isRecordingCombo()) {
			return
		}

		const action = imageEditorKey(event, bindings, isMacPlatform())

		if (action === undefined) {
			return
		}

		event.preventDefault()

		// Undo and redo step on while held, as everywhere; the rest act once per press.
		if (event.repeat && action !== "preview.imageUndo" && action !== "preview.imageRedo") {
			return
		}

		if (action === "preview.imageCompare") {
			compareCode.current = event.code
		}

		runKey(action)
	}

	useEditorLayerKeys(rootRef, handleKey)

	// The compare key let go, wherever focus went meanwhile; or the window losing focus, which sends no key up.
	useEffect(() => {
		const release = (event: KeyboardEvent): void => {
			if (compareCode.current !== null && event.code === compareCode.current) {
				compareCode.current = null
				setCompare(false)
			}
		}
		const blur = (): void => {
			if (compareCode.current !== null) {
				compareCode.current = null
				setCompare(false)
			}
		}

		document.addEventListener("keyup", release)
		window.addEventListener("blur", blur)

		return () => {
			document.removeEventListener("keyup", release)
			window.removeEventListener("blur", blur)
		}
	}, [])

	const display = displayRecipe(recipe, tab === "crop", editingText)
	const displaySize = outputSize(display, sourceSize)
	const frame = fitBox(displaySize, stage)
	const renderArgs = useLatestRef({ recipe, cropping: tab === "crop", editingText, compare })

	// The canvas is made per run: transferControlToOffscreen works once per element.
	useEffect(() => {
		const slot = slotRef.current
		const stageElement = stageRef.current

		if (slot === null || stageElement === null) {
			return
		}

		const canvas = document.createElement("canvas")

		canvas.className = "block size-full"
		slot.replaceChildren(canvas)

		// Layout size, not the bounding box: the entrance animation scales the stage while it attaches.
		const boxWidth = stageElement.clientWidth
		const boxHeight = stageElement.clientHeight
		let alive = true

		props.session
			.attach(canvas.transferControlToOffscreen(), boxWidth, boxHeight, window.devicePixelRatio)
			.then(() => loadOnce(props.session, props.source, props.info))
			.then(
				size => {
					if (!alive) {
						return
					}

					setLoaded(size)
					// This canvas is new even when the load is not: draw on it now.
					const latest = renderArgs.current

					props.session.render(displayRecipe(latest.recipe, latest.cropping, latest.editingText), { compare: latest.compare })
				},
				(error: unknown) => {
					// Sign-out ended the worker: the page is about to reload.
					if (isAbortError(error)) {
						return
					}

					log.error("image-edit", "attaching the canvas or loading the source failed", error)

					if (alive) {
						setFailed(true)

						if (!failureReported.current) {
							failureReported.current = true
							onLoadFailed.current()
						}
					}
				}
			)

		const observer = new ResizeObserver(entries => {
			const entry = entries[entries.length - 1]

			if (entry === undefined) {
				return
			}

			const { width: cssWidth, height: cssHeight } = entry.contentRect

			props.session.resize(cssWidth, cssHeight, window.devicePixelRatio)
			setStage({ width: cssWidth, height: cssHeight })
		})

		observer.observe(stageElement)

		return () => {
			alive = false
			observer.disconnect()
			canvas.remove()
		}
	}, [props.session, props.source, props.info, renderArgs, onLoadFailed])

	// The worker broke: the canvas went with it. The editor stays open, as a turn alone still saves without the worker.
	useEffect(() => {
		let alive = true

		void props.session.lost?.then(() => {
			if (alive) {
				log.error("image-edit", "the render worker stopped")
				// The drawing layer goes too, and the text still in its field with it.
				pushOpenText(history, flushMarkupRef.current)
				setSnapshot(snapshotOf(history))
				setFailed(true)
				setCompare(false)
			}
		})

		return () => {
			alive = false
		}
	}, [props.session, history])

	useEffect(() => {
		if (ready) {
			props.session.render(displayRecipe(recipe, tab === "crop", editingText), { compare })
		}
	}, [props.session, ready, recipe, tab, editingText, compare])

	// What the thumbnails show: the geometry and the sliders, neither the filter picked nor the markup. The sliders are on
	// another tab, so one being dragged redraws nothing.
	const thumbnailsKey = JSON.stringify([geometry, recipe.adjustments])
	const latestRecipe = useLatestRef(recipe)
	const shownThumbnailsKey = thumbnails?.key ?? null

	useEffect(() => {
		if (tab !== "filters" || !ready || shownThumbnailsKey === thumbnailsKey) {
			return
		}

		let alive = true

		props.session.filterThumbnails({ ...latestRecipe.current, filter: null }, FILTER_THUMBNAIL_SIZE).then(
			bitmaps => {
				if (!alive) {
					for (const bitmap of bitmaps) {
						bitmap.close()
					}

					return
				}

				for (const bitmap of thumbnailsRef.current) {
					bitmap.close()
				}

				thumbnailsRef.current = bitmaps
				setThumbnails({ key: thumbnailsKey, bitmaps })
			},
			(error: unknown) => {
				log.warn("image-edit", "filter thumbnails failed", error)
			}
		)

		return () => {
			alive = false
		}
	}, [tab, ready, thumbnailsKey, shownThumbnailsKey, props.session, latestRecipe])

	useEffect(() => {
		return () => {
			for (const bitmap of thumbnailsRef.current) {
				bitmap.close()
			}

			thumbnailsRef.current = []
		}
	}, [])

	const onDirtyChange = useLatestRef(props.onDirtyChange)

	useEffect(() => {
		const dirty = !isIdentity(recipe) || pendingText

		if (dirty !== dirtyRef.current) {
			dirtyRef.current = dirty
			onDirtyChange.current(dirty)
		}
	}, [recipe, pendingText, onDirtyChange])

	const commands = useLatestRef({ undo, redo, revert })

	const { saveRef, commandsRef, session, info } = props

	useEffect(() => {
		saveRef.current = target => {
			// Text still in its field goes into the save. Pushed here, not through commit: the save is starting, and the
			// lock it brings must not refuse what was typed before it.
			pushOpenText(history, flushMarkupRef.current)
			setSnapshot(snapshotOf(history))

			return exportForTarget(session, info, history.current, target)
		}
		commandsRef.current = {
			undo: () => {
				commands.current.undo()
			},
			redo: () => {
				commands.current.redo()
			},
			revert: () => {
				commands.current.revert()
			}
		}

		return () => {
			saveRef.current = null
			commandsRef.current = null
		}
	}, [saveRef, commandsRef, session, info, history, commands])

	// Pressing the picture shows the original while the colour tabs are open (the others draw on it).
	const pressCompares = tab === "adjust" || tab === "filters"

	let mapping: MarkupMapping | null = null

	if (tab === "markup" && frame.width > 0 && displaySize.width > 0) {
		const toSourceMatrix = geometryMatrix(recipe, sourceSize)
		const toOutputMatrix = invertMatrix3(toSourceMatrix)
		const screenPerOutput = frame.width / displaySize.width
		const sourcePerOutput = matrixScale(toSourceMatrix)

		mapping = {
			toSource: (x, y) => transformPoint(toSourceMatrix, x / screenPerOutput, y / screenPerOutput),
			toScreen: (x, y) => {
				const [outX, outY] = transformPoint(toOutputMatrix, x, y)

				return [outX * screenPerOutput, outY * screenPerOutput]
			},
			scale: screenPerOutput / sourcePerOutput
		}
	}

	const stopCompare = (): void => {
		setCompare(false)
	}

	// A darkroom in either app theme: the picture reads truest on a neutral dark surround.
	return (
		<div
			ref={rootRef}
			data-preview-surface=""
			inert={props.locked}
			className="dark flex size-full min-h-0 flex-col bg-canvas text-foreground scheme-dark sm:flex-row"
			onKeyDown={handleKey}
			onPointerUpCapture={() => {
				// A drag or slider gesture is one undo step.
				history.seal()
			}}
		>
			<div className="relative flex min-h-0 min-w-0 flex-1 animate-in flex-col duration-300 ease-out fade-in-0 zoom-in-98 motion-reduce:animate-none">
				{/* The bottom gutter keeps the picture (and the crop frame's lower handles) clear of the floating toolbar. */}
				<div className="min-h-0 flex-1 px-4 pt-2 pb-16 sm:px-6 sm:pt-4 sm:pb-18">
					<div
						ref={stageRef}
						role="group"
						aria-label={t("previewImageEditStageArea")}
						className="relative size-full"
					>
						{/* The picture alone is the image; the crop frame and markup over it stay reachable. */}
						<div
							ref={slotRef}
							role="img"
							aria-label={t("previewImageEditCanvas")}
							className={cn("absolute inset-0 touch-none", failed && "invisible")}
							onPointerDown={event => {
								if (pressCompares && event.button === 0 && ready) {
									event.currentTarget.setPointerCapture(event.pointerId)
									setCompare(true)
								}
							}}
							onPointerUp={stopCompare}
							onPointerCancel={stopCompare}
						/>
						{loaded === null && !failed ? (
							<div className="pointer-events-none absolute inset-0">
								<PreviewLoading />
							</div>
						) : null}
						{failed ? (
							<p className="absolute inset-0 flex items-center justify-center px-4 text-center text-sm text-destructive">
								{t("previewImageEditLoadFailed")}
							</p>
						) : null}
						{ready && tab === "crop" ? (
							<CropOverlay
								frame={frame}
								crop={cropOnFrame(geometry.crop, geometry.angle, frameSize)}
								ratio={normalisedRatio(geometry.aspect, frameSize)}
								onCommit={handleCrop}
							/>
						) : null}
						{ready && mapping !== null ? (
							<MarkupLayer
								frame={frame}
								mapping={mapping}
								longerSide={Math.max(sourceSize.width, sourceSize.height)}
								markup={recipe.markup}
								tool={tool}
								color={color}
								width={width}
								onCommit={handleMarkup}
								onEditingChange={setEditingText}
								flushRef={flushMarkupRef}
								onPendingTextChange={setPendingText}
							/>
						) : null}
					</div>
				</div>
				<div className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-0.5 rounded-full bg-popover/75 p-1 shadow-lg ring-1 ring-border backdrop-blur-md backdrop-saturate-150 sm:bottom-4">
					<TooltipIconButton
						label={t("previewImageEditUndo")}
						disabled={!snapshot.canUndo}
						shortcut={<Kbd action="preview.imageUndo" />}
						className="rounded-full"
						onClick={undo}
					>
						<Undo2Icon />
					</TooltipIconButton>
					<TooltipIconButton
						label={t("previewImageEditRedo")}
						disabled={!snapshot.canRedo}
						shortcut={<Kbd action="preview.imageRedo" />}
						className="rounded-full"
						onClick={redo}
					>
						<Redo2Icon />
					</TooltipIconButton>
					<Separator
						orientation="vertical"
						className="mx-1 my-1.5"
					/>
					<Tooltip>
						<TooltipTrigger
							render={
								<Button
									variant={compare ? "secondary" : "ghost"}
									size="icon-sm"
									aria-label={t("previewImageEditCompare")}
									aria-pressed={compare}
									disabled={!ready}
									className={cn(
										"touch-none rounded-full",
										compare && "bg-foreground text-background hover:bg-foreground"
									)}
									onPointerDown={event => {
										if (event.button === 0) {
											event.currentTarget.setPointerCapture(event.pointerId)
											setCompare(true)
										}
									}}
									onPointerUp={stopCompare}
									onPointerCancel={stopCompare}
									onBlur={stopCompare}
									onKeyDown={event => {
										if ((event.key === " " || event.key === "Enter") && !event.repeat) {
											event.preventDefault()
											setCompare(true)
										}
									}}
									onKeyUp={event => {
										if (event.key === " " || event.key === "Enter") {
											setCompare(false)
										}
									}}
								>
									<SquareSplitHorizontalIcon />
								</Button>
							}
						/>
						<TooltipContent>
							{t("previewImageEditCompare")}
							<Kbd action="preview.imageCompare" />
						</TooltipContent>
					</Tooltip>
				</div>
			</div>
			{/* A floating inspector beside the picture; under the sm breakpoint a bottom sheet of fixed height, so
			    switching tabs never resizes the picture. */}
			<ToolSheet
				aria-label={t("previewImageEditTools")}
				className="sm:my-3 sm:mr-3 sm:h-auto sm:w-80 sm:rounded-3xl sm:shadow-lg sm:slide-in-from-bottom-0 sm:slide-in-from-right-4"
			>
				<ImageEditPanel
					idBase={idBase}
					tab={tab}
					recipe={recipe}
					thumbnails={thumbnails?.bitmaps ?? null}
					tool={tool}
					color={color}
					width={width}
					onTab={changeTab}
					onAdjust={handleAdjust}
					onResetAdjustments={handleResetAdjustments}
					onStraighten={handleStraighten}
					onRotateLeft={() => {
						handleTurn(rotateLeft(history.current.geometry))
					}}
					onFlip={axis => {
						handleTurn(flip(history.current.geometry, axis))
					}}
					onAspect={handleAspect}
					onResetGeometry={() => {
						commitGeometry(identityRecipe().geometry)
					}}
					onFilter={id => {
						commit({ ...history.current, filter: id }, undefined)
					}}
					onTool={setTool}
					onColor={setColor}
					onWidth={setWidth}
				/>
			</ToolSheet>
		</div>
	)
}
