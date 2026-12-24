import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import {
	CameraIcon,
	PauseIcon,
	PlayIcon,
	Redo2Icon,
	RepeatIcon,
	ScissorsIcon,
	SkipBackIcon,
	SkipForwardIcon,
	SplitIcon,
	Undo2Icon,
	ZoomInIcon,
	ZoomOutIcon
} from "lucide-react"
import { deepEqual, isAbortError } from "@filen/shared"
import { isImeKeydown } from "@filen/shared/keymap"
import { Button } from "@/components/ui/button"
import { Separator } from "@/components/ui/separator"
import { TooltipIconButton } from "@/components/ui/tooltipIconButton"
import type { DriveItem } from "@/features/drive/lib/item"
import { RemoteChangeDialog } from "@/features/preview/components/remoteChangeDialog"
import type { AspectPreset } from "@/features/preview/imageEdit/types"
import type {
	ExportPlan,
	ExportProgress,
	TimeRange,
	VideoEditClient,
	VideoEditRecipe,
	VideoSaveOutcome,
	VideoSaveTarget,
	VideoSourceInfo
} from "@/features/preview/videoEdit/types"
import {
	aspectCrop,
	clampTexts,
	croppedSize,
	cropFromNormalised,
	flipRecipe,
	identityVideoRecipe,
	isIdentityVideoRecipe,
	keepIndexAt,
	MIN_KEEP_SECONDS,
	moveKeepEdge,
	newTextOverlay,
	outputDuration,
	rectFromView,
	removeSection,
	restoreSection,
	setTrim,
	sourceToOutput,
	stageRecipe,
	turnRecipe,
	type StageMode,
	type NormalisedRect
} from "@/features/preview/videoEdit/lib/recipe"
import {
	formatTimecode,
	frameDuration,
	fullView,
	pageTime,
	snapMarks,
	zoomView,
	ZOOM_STEP,
	type TimelineView
} from "@/features/preview/videoEdit/lib/timeline.logic"
import { savesSilently, unavailableFeatures, type PlanState } from "@/features/preview/videoEdit/lib/availability"
import { isHdrSource } from "@/features/preview/videoEdit/lib/plan"
import { repeatsWhileHeld, videoEditorKey, type EditorVideoAction } from "@/features/preview/videoEdit/lib/keys"
import { EditorPlayback } from "@/features/preview/videoEdit/components/editorPlayback"
import { followVideoExport } from "@/features/preview/videoEdit/keptExport"
import { drawBitmap, FrameRequests } from "@/features/preview/videoEdit/components/frameRequests"
import { VideoStage } from "@/features/preview/videoEdit/components/videoStage"
import { VideoTimeline } from "@/features/preview/videoEdit/components/videoTimeline"
import { VideoEditPanel, type VideoEditTab } from "@/features/preview/videoEdit/components/videoEditPanel"
import { ExportBar, SavePopover, type ExportState } from "@/features/preview/videoEdit/components/videoSaveControls"
import { PORTRAIT_OF } from "@/features/preview/imageEdit/components/editorGeometry"
import { FILTER_PRESETS } from "@/features/preview/imageEdit/lib/filters"
import { createHistory } from "@/lib/editHistory"
import { Kbd } from "@/lib/keymap/kbd"
import { isMacPlatform } from "@/lib/keymap/kbd.logic"
import { isRecordingCombo, useBindings } from "@/lib/keymap/registry"
import { keyForEditor } from "@/lib/keymap/dialogGuard"
import { useEditorLayerKeys } from "@/lib/keymap/editorLayerKeys"
import { useMediaPaused } from "@/lib/media/useMediaState"
import { useIsOnline } from "@/lib/useIsOnline"
import { useLatestRef } from "@/lib/useLatestRef"
import { log } from "@/lib/log"
import { errorLabel } from "@/lib/i18n/errorLabel"
import type { ErrorDTO } from "@/lib/sdk/errors"

// The overlay's handle on the open editor: its Mod+S (preview.save) opens the Save popover; its remote-change dialog's
// "save mine as a copy" starts the copy export of the file as it stands then (`item`); its dismissal (Escape, Back) waits while an export runs here.
export interface VideoEditorCommands {
	openSave: () => void
	saveCopy: (item: DriveItem) => void
	exporting: () => boolean
}

// A saved still: its file name; the SDK's error; or nothing to save it beside (no file on screen).
export type VideoFrameSaveOutcome = { status: "success"; name: string } | { status: "error"; dto: ErrorDTO } | { status: "unavailable" }

export interface VideoEditorProps {
	client: VideoEditClient
	// Read once by the overlay before the editor opens (only a previewable source opens it).
	info: VideoSourceInfo
	item: DriveItem
	// The file's name, for the toasts; `title` is how the header shows it (the overlay's dialog title).
	name: string
	title: ReactNode
	onDirtyChange: (dirty: boolean) => void
	// The header's Cancel (the overlay asks first over unsaved edits).
	onCancel: () => void
	// Leaves the editor with nothing left to ask about: saved, handed to a transfer, or the edits discarded.
	onExit: () => void
	// An export started. The returned call is told how it ended exactly once, whether the editor is still open by then
	// or not (a background export): what it made (the new version, or the copy), null when nothing was saved.
	onSaveStarted: (target: VideoSaveTarget) => (saved: DriveItem | null) => void
	// Uploads a still beside the video.
	onSaveFrame: (blob: Blob, extension: "jpg") => Promise<VideoFrameSaveOutcome>
	commandsRef: RefObject<VideoEditorCommands | null>
}

// One undo step: the recipe with its text boxes as the user set them, whatever the output's length, and the ratio the
// crop is locked to, which no save reads.
interface EditStep {
	recipe: VideoEditRecipe
	aspect: AspectPreset
}

interface Snapshot {
	step: EditStep
	// The step's recipe with its text boxes held inside the output, the same object for as long as the step's is: what
	// the editor shows, plans and saves.
	recipe: VideoEditRecipe
	canUndo: boolean
	canRedo: boolean
}

// The newest plan answer: for which recipe, file name (its format decides what a save can write) and attempt (Retry asks
// again), what it was, and the last plan that worked
// out (what the controls read while the next one is worked out).
interface Planned {
	recipe: VideoEditRecipe
	name: string
	attempt: number
	result: ExportPlan | "failed"
	lastGood: ExportPlan | null
}

interface RunningExport {
	handle: ReturnType<VideoEditClient["exportVideo"]>
	// Hands the export to a transfer: its end is told by a toast, wherever the user is by then, and a failure keeps the
	// edits (keptExport.ts).
	toBackground: () => void
}

// Plans wait this long after the last edit: a slider drag asks once it rests.
const PLAN_DELAY_MS = 150
// Filter thumbnails, square, in CSS px.
const FILTER_THUMBNAIL_SIZE = 96
const STILL_QUALITY = 0.92
// The transport row's buttons, 44 px under a coarse pointer.
const TRANSPORT_BUTTON_CLASS = "pointer-coarse:size-11"

// A key in a field is the field's own; a slider, tab or text box keeps its arrows, a button its Space and Enter.
function ownsKey(event: KeyboardEvent | ReactKeyboardEvent): boolean {
	const target = event.target

	if (!(target instanceof Element)) {
		return false
	}

	if (target.matches("input:not([type=range]), textarea, select, [contenteditable]")) {
		return true
	}

	const navigation = /^(Arrow|Page|Home$|End$)/.test(event.key)

	if (navigation && target.matches("input[type=range], [role=slider], [role=tab], [role=radio], [role=button]")) {
		return true
	}

	return (event.key === " " || event.key === "Enter") && target.matches("button, [role=button], [role=tab], a[href]")
}

async function stillBlob(bitmap: ImageBitmap): Promise<Blob> {
	const canvas = document.createElement("canvas")

	canvas.width = bitmap.width
	canvas.height = bitmap.height
	canvas.getContext("2d")?.drawImage(bitmap, 0, 0)

	return await new Promise<Blob>((resolve, reject) => {
		canvas.toBlob(
			blob => {
				if (blob === null) {
					reject(new Error("encoding the frame failed"))
				} else {
					resolve(blob)
				}
			},
			"image/jpeg",
			STILL_QUALITY
		)
	})
}

// The video editor inside the preview overlay: its own header (Cancel, the file's name, Revert, Save ▾), the export's
// progress under it, the stage with the timeline docked beneath, and the tools panel beside them (a bottom sheet under
// the sm breakpoint) — the image editor's shell. Every edit is a recipe step (undo/redo, Revert); nothing decodes or
// encodes until Save, and the export then runs in the client (continuing as a transfer when sent to the background).
export function VideoEditor(props: VideoEditorProps) {
	const { t } = useTranslation(["preview", "common"])
	const idBase = useId()
	const rootRef = useRef<HTMLDivElement | null>(null)
	const timecodeRef = useRef<HTMLSpanElement | null>(null)
	const canvasRef = useRef<HTMLCanvasElement | null>(null)
	const loupeRef = useRef<HTMLCanvasElement | null>(null)
	const { client, info, name } = props
	const duration = info.duration
	const [history] = useState(() =>
		createHistory<EditStep>({ recipe: client.initialRecipe ?? identityVideoRecipe(duration), aspect: "free" })
	)
	const [snapshot, setSnapshot] = useState<Snapshot>(() => ({
		step: history.current,
		recipe: clampTexts(history.current.recipe),
		canUndo: false,
		canRedo: false
	}))
	const [playback] = useState(() => new EditorPlayback())
	const [frames] = useState(() => new FrameRequests(client))
	const [video, setVideo] = useState<HTMLVideoElement | null>(null)
	const [settledTime, setSettledTime] = useState(0)
	const [tab, setTab] = useState<VideoEditTab>("trim")
	const [view, setView] = useState<TimelineView>(() => fullView(duration))
	const [selection, setSelection] = useState<TimeRange | null>(null)
	const [splits, setSplits] = useState<readonly number[]>([])
	const [loop, setLoop] = useState(false)
	const [selectedText, setSelectedText] = useState<string | null>(null)
	const [planned, setPlanned] = useState<Planned | null>(null)
	const [planAttempt, setPlanAttempt] = useState(0)
	const [saveOpen, setSaveOpen] = useState(false)
	// The save button the popover focuses as it opens; null for the plan's first.
	const [saveFocus, setSaveFocus] = useState<VideoSaveTarget | null>(null)
	const saveTriggerRef = useRef<HTMLButtonElement | null>(null)
	const [exportState, setExportState] = useState<ExportState | null>(null)
	// The file changed elsewhere (null: it is gone) before an in-place save started: asked about, the edits kept.
	const [remoteChange, setRemoteChange] = useState<{ currentUuid: string | null } | null>(null)
	const [thumbnails, setThumbnails] = useState<{ key: string; bitmaps: readonly ImageBitmap[] } | null>(null)
	const thumbnailsRef = useRef<readonly ImageBitmap[]>([])
	const running = useRef<RunningExport | null>(null)
	const lastTarget = useRef<VideoSaveTarget>("inPlace")
	const lastPercent = useRef(-1)
	const dirtyRef = useRef(false)
	// A still being decoded, encoded and uploaded: a second press meanwhile starts nothing.
	const savingFrameRef = useRef(false)
	const [savingFrame, setSavingFrame] = useState(false)
	const bindings = useBindings()
	const online = useIsOnline()
	const paused = useMediaPaused(video)
	// An export holds the decoder (iOS): frames, filter thumbnails and filmstrip tiles are not asked for meanwhile.
	const [decodingSuspended, setDecodingSuspended] = useState(() => client.isDecodingSuspended())
	const recipe = snapshot.recipe
	const aspect = snapshot.step.aspect
	const exporting = exportState?.status === "running"
	const dirty = !isIdentityVideoRecipe(recipe, duration)
	// The plan for the recipe on screen, or that it is still being worked out (or failed to be): a save never runs on
	// an older recipe's plan, or on one for a name the file no longer has.
	const planCurrent = planned?.recipe === recipe && planned.name === name && planned.attempt === planAttempt
	const planState: PlanState = !planCurrent
		? { status: "planning" }
		: planned.result === "failed"
			? { status: "failed" }
			: { status: "ready", plan: planned.result }
	const plan = planState.status === "ready" ? planState.plan : null
	// What the controls read meanwhile: the newest plan that worked out.
	const shownPlan = plan ?? planned?.lastGood ?? null
	const unavailable = unavailableFeatures(shownPlan)
	const hdrNote = isHdrSource(info)
	const adjustUnavailable = unavailable.has("adjust")
	const mode: StageMode = tab === "crop" ? "crop" : tab === "text" ? "text" : "result"
	const fps = info.frameRate
	const outputLength = outputDuration(recipe.keep, recipe.speed)
	const snaps = !recipe.precise && shownPlan?.mode === "copy" ? snapMarks(shownPlan.snapped, fps) : []
	// Splits only mean something inside what is kept (one on a kept part's start edge bounds nothing). They outlive
	// the cuts and reverts that hide them, so an undo brings back the parts they marked.
	const shownSplits = splits.filter(split => {
		const range = recipe.keep[keepIndexAt(recipe.keep, split)]

		return range !== undefined && split > range.start
	})

	const sync = (): void => {
		const { current: step, canUndo, canRedo } = history

		setSnapshot(previous => ({
			step,
			recipe: previous.step.recipe === step.recipe ? previous.recipe : clampTexts(step.recipe),
			canUndo,
			canRedo
		}))
	}

	const commit = (next: VideoEditRecipe, nextAspect: AspectPreset, coalesceKey?: string): void => {
		if (exporting) {
			return
		}

		const current = history.current
		const sameRecipe = deepEqual(next, current.recipe)

		// A choice that changes nothing is no step and keeps the redo steps.
		if (sameRecipe && nextAspect === current.aspect) {
			return
		}

		// A step of the aspect alone keeps the recipe object, so nothing is planned again.
		history.push({ recipe: sameRecipe ? current.recipe : next, aspect: nextAspect }, coalesceKey)
		sync()
	}

	const change = (update: (current: VideoEditRecipe) => VideoEditRecipe, coalesceKey?: string): void => {
		commit(update(history.current.recipe), history.current.aspect, coalesceKey)
	}

	const undo = (): void => {
		if (!exporting) {
			history.undo()
			sync()
		}
	}

	const redo = (): void => {
		if (!exporting) {
			history.redo()
			sync()
		}
	}

	const revert = (): void => {
		setSelection(null)
		setSelectedText(null)
		commit(identityVideoRecipe(duration), "free")
	}

	// ---- Playback. ----

	useEffect(() => {
		playback.attach(video)

		return () => {
			playback.detach()
		}
	}, [playback, video])

	useEffect(() => {
		playback.setKeep(recipe.keep)
		playback.setSpeed(recipe.speed)
		playback.setLoop(loop ? selection : null)
		playback.setSound(recipe.audio.mute, recipe.audio.gainDb)
	}, [playback, recipe.keep, recipe.speed, recipe.audio.mute, recipe.audio.gainDb, loop, selection])

	useEffect(() => {
		return client.onDecodingSuspendedChange(suspended => {
			setDecodingSuspended(suspended)
		})
	}, [client])

	// Where the playhead settles (a pause, a seek), for the exact frame and the panels; never per frame.
	useEffect(() => {
		return playback.onSettle(time => {
			setSettledTime(time)
		})
	}, [playback])

	const latestView = useLatestRef(view)

	// The time read-out follows the playhead directly; while playing, a zoomed timeline pages along with it.
	useEffect(() => {
		// Written here only, never by a render: a render would put back a stale text node.
		const showTime = (time: number): void => {
			if (timecodeRef.current !== null) {
				timecodeRef.current.textContent = `${formatTimecode(time)} / ${formatTimecode(duration)}`
			}
		}

		showTime(playback.time)

		return playback.subscribe(time => {
			showTime(time)

			if (!playback.paused) {
				const current = latestView.current
				const next = pageTime(current, time, duration)

				if (next !== current) {
					setView(next)
				}
			}
		})
	}, [playback, duration, latestView])

	const seek = (time: number): void => {
		playback.seek(Math.min(duration, Math.max(0, time)))
	}

	const step = (seconds: number): void => {
		playback.pause()
		seek(playback.time + seconds)
	}

	// A trim handle dragged: the exact frame there on the stage and in the loupe, drawn here; the playhead settles there
	// once the drag ends (onScrubEnd), so the stage does not ask for the same frames again.
	const scrub = (time: number): void => {
		playback.pause()
		playback.seek(time, false)

		const canvas = canvasRef.current
		const width = (canvas?.clientWidth ?? 0) * window.devicePixelRatio

		if (canvas === null || width <= 0) {
			return
		}

		frames.request(time, stageRecipe(clampTexts(history.current.recipe), mode), width, bitmap => {
			drawBitmap(canvas, bitmap)
			canvas.setAttribute("data-ready", "")
			drawBitmap(loupeRef.current, bitmap)
		})
	}

	useEffect(() => {
		return () => {
			frames.dispose()
		}
	}, [frames])

	// ---- The plan (what a save would do), asked once the edits rest. ----

	const latestItem = useLatestRef(props.item)

	useEffect(() => {
		let alive = true
		const timer = window.setTimeout(() => {
			client.plan(recipe, latestItem.current).then(
				next => {
					if (alive) {
						setPlanned({ recipe, name, attempt: planAttempt, result: next, lastGood: next })
					}
				},
				(error: unknown) => {
					log.warn("video-edit", "planning the export failed", error)

					if (alive) {
						setPlanned(previous => ({
							recipe,
							name,
							attempt: planAttempt,
							result: "failed",
							lastGood: previous?.lastGood ?? null
						}))
					}
				}
			)
		}, PLAN_DELAY_MS)

		return () => {
			alive = false
			window.clearTimeout(timer)
		}
	}, [client, recipe, name, planAttempt, latestItem])

	const onDirtyChange = useLatestRef(props.onDirtyChange)

	useEffect(() => {
		if (dirty !== dirtyRef.current) {
			dirtyRef.current = dirty
			onDirtyChange.current(dirty)
		}
	}, [dirty, onDirtyChange])

	// ---- Filter thumbnails: the paused frame per filter, following the geometry and the playhead only. ----

	const thumbnailsKey = JSON.stringify({
		crop: recipe.crop,
		rotate: recipe.rotate,
		flipH: recipe.flipH,
		flipV: recipe.flipV,
		settledTime
	})
	const latestRecipe = useLatestRef(recipe)
	const shownThumbnailsKey = thumbnails?.key ?? null

	// One decode for all of them per settle, never on the stage's own frame requests.
	useEffect(() => {
		if (tab !== "adjust" || !paused || adjustUnavailable || shownThumbnailsKey === thumbnailsKey || decodingSuspended) {
			return
		}

		let alive = true
		const base: VideoEditRecipe = { ...latestRecipe.current, text: [] }
		const filters: readonly (string | null)[] = [null, ...FILTER_PRESETS.map(preset => preset.id)]

		client.filterThumbnails(settledTime, base, filters, FILTER_THUMBNAIL_SIZE * window.devicePixelRatio).then(
			results => {
				const bitmaps = filters.map(filter => results.find(result => result.filter === filter)?.bitmap)
				const complete = bitmaps.filter(bitmap => bitmap !== undefined)

				if (!alive || complete.length !== filters.length) {
					for (const result of results) {
						result.bitmap.close()
					}

					return
				}

				for (const bitmap of thumbnailsRef.current) {
					bitmap.close()
				}

				for (const result of results) {
					if (!complete.includes(result.bitmap)) {
						result.bitmap.close()
					}
				}

				thumbnailsRef.current = complete
				setThumbnails({ key: thumbnailsKey, bitmaps: complete })
			},
			(error: unknown) => {
				// Superseded by a newer call, or an export took the decoder: nothing went wrong.
				if (!isAbortError(error)) {
					log.warn("video-edit", "filter thumbnails failed", error)
				}
			}
		)

		return () => {
			alive = false
		}
	}, [client, tab, paused, adjustUnavailable, thumbnailsKey, shownThumbnailsKey, settledTime, latestRecipe, decodingSuspended])

	useEffect(() => {
		return () => {
			for (const bitmap of thumbnailsRef.current) {
				bitmap.close()
			}

			thumbnailsRef.current = []
		}
	}, [])

	// ---- Export. ----

	const exportBarShown = exportState !== null
	const exportBarWasShown = useRef(false)

	// The export bar went (cancelled, dismissed) and took the focus with its buttons: back to the header's Save.
	useEffect(() => {
		if (exportBarWasShown.current && !exportBarShown) {
			const active = document.activeElement

			if (active === null || active === document.body) {
				saveTriggerRef.current?.focus()
			}
		}

		exportBarWasShown.current = exportBarShown
	}, [exportBarShown])

	const progressOf = (progress: ExportProgress): void => {
		const percent = Math.floor(progress.fraction * 100)

		// One render per whole percent, not per chunk written.
		if (percent !== lastPercent.current) {
			lastPercent.current = percent
			setExportState({ status: "running", fraction: progress.fraction, etaSeconds: progress.etaSeconds })
		}
	}

	const settle = (handle: RunningExport["handle"], target: VideoSaveTarget, outcome: VideoSaveOutcome): void => {
		// Sent to the background (or replaced): the transfer reports it.
		if (running.current?.handle !== handle) {
			return
		}

		running.current = null

		switch (outcome.status) {
			case "cancelled": {
				setExportState(null)

				return
			}

			case "error": {
				setExportState({ status: "failed", code: outcome.code })

				return
			}

			case "refused": {
				setExportState({ status: "refused", reason: outcome.reason })

				return
			}

			case "remoteChanged": {
				setExportState(null)
				setRemoteChange({ currentUuid: outcome.currentUuid })

				return
			}

			case "done": {
				setExportState(null)
				toast.success(t(target === "copy" ? "previewVideoSaveDoneCopy" : "previewVideoSaveDone", { name: props.name }))
				dirtyRef.current = false
				props.onDirtyChange(false)
				props.onExit()
			}
		}
	}

	// Whether the export started: offline, with nothing to save, before the plan for these edits landed, or with the
	// target not offered or blocked, it does not. `item`: the file, where the overlay changed it since this render.
	const startExport = (target: VideoSaveTarget, item = props.item): boolean => {
		if (running.current !== null || !online || !dirty || !plan?.targets.includes(target) || plan.blockers.length > 0) {
			return false
		}

		setSaveOpen(false)
		setRemoteChange(null)
		playback.pause()
		lastTarget.current = target
		lastPercent.current = -1
		setExportState({ status: "running", fraction: 0, etaSeconds: null })

		const handle = client.exportVideo(recipe, target, progressOf, item)

		running.current = {
			handle,
			toBackground: () => {
				followVideoExport(
					{ item, name: props.name, recipe: snapshot.step.recipe, info, target, saveStarted: props.onSaveStarted },
					handle
				)
			}
		}
		// Told whatever happens to the editor meanwhile: the overlay judges versions saved elsewhere against it.
		const settled = props.onSaveStarted(target)

		void handle.done.then(outcome => {
			settled(outcome.status === "done" ? outcome.item : null)
			settle(handle, target, outcome)
		})

		return true
	}

	// An export that cannot start now opens the Save popover instead, which says why (offline, a blocker) or waits for
	// the plan: never a press that does nothing.
	const exportOrOpenSave = (target: VideoSaveTarget, item?: DriveItem): void => {
		if (!startExport(target, item)) {
			openSave(target)
		}
	}

	const continueInBackground = (): void => {
		const current = running.current

		if (current === null) {
			return
		}

		running.current = null
		current.handle.detachToTransfer()
		current.toBackground()
		setExportState(null)
		dirtyRef.current = false
		props.onDirtyChange(false)
		props.onExit()
	}

	// Closed mid-export some other way: the export is never dropped, it carries on as a transfer.
	useEffect(() => {
		return () => {
			const current = running.current

			if (current !== null) {
				running.current = null
				current.handle.detachToTransfer()
				current.toBackground()
			}
		}
	}, [])

	// The edits dropped for the version saved elsewhere (or for nothing, the file being gone): the overlay shows what
	// the slot holds now.
	const discard = (): void => {
		setRemoteChange(null)
		dirtyRef.current = false
		props.onDirtyChange(false)
		props.onExit()
	}

	const saveFrame = (): void => {
		if (savingFrameRef.current) {
			return
		}

		const time = playback.time
		const full = croppedSize(recipe, { width: info.width, height: info.height })

		savingFrameRef.current = true
		setSavingFrame(true)
		playback.pause()
		void client
			.stillAt(time, recipe, full.width)
			.then(async bitmap => {
				let blob: Blob

				try {
					blob = await stillBlob(bitmap)
				} finally {
					bitmap.close()
				}

				return await props.onSaveFrame(blob, "jpg")
			})
			.then(
				outcome => {
					if (outcome.status === "success") {
						toast.success(t("previewVideoEditFrameSaved", { name: outcome.name }))
					} else if (outcome.status === "error") {
						log.error("video-edit", "saving the frame failed", outcome.dto)
						toast.error(errorLabel(outcome.dto))
					} else {
						toast.error(t("previewVideoEditFrameFailed"))
					}
				},
				(error: unknown) => {
					// A newer still, or an export took the decoder (iOS): nothing went wrong.
					if (isAbortError(error)) {
						return
					}

					log.error("video-edit", "saving the frame failed", error)
					toast.error(t("previewVideoEditFrameFailed"))
				}
			)
			.finally(() => {
				savingFrameRef.current = false
				setSavingFrame(false)
			})
	}

	const openSave = (focus: VideoSaveTarget | null): void => {
		if (dirty && !exporting) {
			setSaveFocus(focus)
			setSaveOpen(true)
		}
	}

	// Mod+Shift+S: a copy at once when the popover would have nothing to say (no HDR conversion, nothing dropped, nothing
	// blocking); otherwise the popover, its Save as copy focused, so nothing is lost unread.
	const saveCopyFromKeys = (): void => {
		if (plan !== null && savesSilently(plan)) {
			exportOrOpenSave("copy")
		} else {
			openSave("copy")
		}
	}

	const commands = useLatestRef({
		openSave: () => {
			openSave(null)
		},
		saveCopy: (item: DriveItem) => {
			exportOrOpenSave("copy", item)
		},
		exporting: () => running.current !== null
	})
	const { commandsRef } = props

	useEffect(() => {
		commandsRef.current = {
			openSave: () => {
				commands.current.openSave()
			},
			saveCopy: item => {
				commands.current.saveCopy(item)
			},
			exporting: () => commands.current.exporting()
		}

		return () => {
			commandsRef.current = null
		}
	}, [commandsRef, commands])

	// ---- Timeline edits. ----

	const removeSelection = (): void => {
		const current = selection

		if (current === null) {
			return
		}

		const next = removeSection(history.current.recipe.keep, current, duration)

		if (next !== null) {
			commit({ ...history.current.recipe, keep: next }, history.current.aspect)
			setSelection(null)
			setLoop(false)
		}
	}

	// A mark at either end of the video leaves room for the shortest selection inside it.
	const setIn = (): void => {
		const time = Math.max(0, Math.min(playback.time, duration - MIN_KEEP_SECONDS))
		const end = selection !== null && selection.end > time + MIN_KEEP_SECONDS ? selection.end : null
		const range = recipe.keep[keepIndexAt(recipe.keep, time)]

		setSelection({ start: time, end: Math.min(duration, end ?? Math.max(time + MIN_KEEP_SECONDS, range?.end ?? duration)) })
	}

	const setOut = (): void => {
		const time = Math.min(duration, Math.max(playback.time, MIN_KEEP_SECONDS))
		const start = selection !== null && selection.start < time - MIN_KEEP_SECONDS ? selection.start : null
		const range = recipe.keep[keepIndexAt(recipe.keep, time)]

		setSelection({ start: Math.max(0, start ?? Math.min(time - MIN_KEEP_SECONDS, range?.start ?? 0)), end: time })
	}

	const split = (): void => {
		const time = playback.time

		if (keepIndexAt(recipe.keep, time) !== -1 && !splits.includes(time)) {
			setSplits([...splits, time].sort((a, b) => a - b))
		}
	}

	const zoom = (factor: number): void => {
		setView(zoomView(view, factor, playback.time, duration))
	}

	const handleAspect = (next: AspectPreset): void => {
		const current = history.current.recipe

		commit(
			next === "free" ? current : { ...current, crop: aspectCrop(next, { width: info.width, height: info.height }, current.rotate) },
			next
		)
	}

	const handleCrop = (shown: NormalisedRect, coalesceKey: string | undefined): void => {
		change(
			current => ({
				...current,
				crop: cropFromNormalised(rectFromView(shown, current.rotate, current.flipH, current.flipV), {
					width: info.width,
					height: info.height
				})
			}),
			coalesceKey
		)
	}

	const addText = (): void => {
		const id = crypto.randomUUID()
		const at = sourceToOutput(recipe.keep, recipe.speed, playback.time)

		change(current => ({ ...current, text: [...current.text, newTextOverlay(id, t("previewVideoEditTextDefault"), at, outputLength)] }))
		setSelectedText(id)
	}

	// ---- Keys. ----

	const runKey = (action: EditorVideoAction): void => {
		const frame = frameDuration(fps)

		switch (action) {
			case "preview.videoUndo":
				undo()
				break
			case "preview.videoRedo":
				redo()
				break
			case "preview.videoSaveCopy":
				saveCopyFromKeys()
				break
			case "preview.videoPlayPause":
				playback.toggle()
				break
			case "preview.videoShuttleBack":
				step(-1)
				break
			case "preview.videoShuttlePause":
				playback.pause()
				break
			case "preview.videoShuttleForward":
				playback.shuttleForward()
				break
			case "preview.videoFrameBack":
				step(-frame)
				break
			case "preview.videoFrameForward":
				step(frame)
				break
			case "preview.videoSecondBack":
				step(-1)
				break
			case "preview.videoSecondForward":
				step(1)
				break
			case "preview.videoToStart":
				playback.pause()
				seek(recipe.keep[0]?.start ?? 0)
				break
			case "preview.videoToEnd":
				playback.pause()
				seek(Math.max(0, (recipe.keep[recipe.keep.length - 1]?.end ?? duration) - frame))
				break
			case "preview.videoSetIn":
				setIn()
				break
			case "preview.videoSetOut":
				setOut()
				break
			case "preview.videoSplit":
				split()
				break
			case "preview.videoRemoveSection":
				removeSelection()
				break
			case "preview.videoLoop":
				setLoop(!loop)
				break
			case "preview.videoZoomIn":
				zoom(ZOOM_STEP)
				break
			case "preview.videoZoomOut":
				zoom(1 / ZOOM_STEP)
				break
			case "preview.videoZoomFit":
				setView(fullView(duration))
				break
			case "preview.videoSaveFrame":
				if (online) {
					saveFrame()
				}

				break
		}
	}

	// The editor's keys, here and elsewhere in its layer (its header), but never in a field (its typing and undo) nor
	// on a control that takes the key itself. One pressed in the Save popover or a dialog opened from here bubbles in
	// through React and is theirs; only the browser's own Save page as is kept from opening over them.
	const handleKey = (event: KeyboardEvent | ReactKeyboardEvent): void => {
		if (exporting || event.defaultPrevented || ownsKey(event) || isImeKeydown(event) || isRecordingCombo()) {
			return
		}

		const action = videoEditorKey(event, bindings, isMacPlatform())

		if (action === undefined) {
			return
		}

		if (rootRef.current === null || !keyForEditor(rootRef.current, event.target)) {
			if (action === "preview.videoSaveCopy") {
				event.preventDefault()
			}

			return
		}

		event.preventDefault()

		if (event.repeat && !repeatsWhileHeld(action)) {
			return
		}

		runKey(action)
	}

	useEditorLayerKeys(rootRef, handleKey)

	// A darkroom in either app theme, as the image editor.
	return (
		<div
			ref={rootRef}
			data-preview-surface=""
			className="dark flex size-full min-h-0 flex-col bg-canvas text-foreground scheme-dark"
			onKeyDown={handleKey}
			onPointerUpCapture={() => {
				// A drag or slider gesture is one undo step.
				history.seal()
			}}
		>
			<header className="flex h-14 shrink-0 items-center gap-1 pr-(--layer-inset-right) pl-(--layer-inset-left) app-region-chrome">
				<div className="flex flex-1 basis-0 items-center">
					<Button
						variant="ghost"
						size="sm"
						disabled={exporting}
						onClick={props.onCancel}
					>
						{t("previewVideoSaveCancel")}
					</Button>
				</div>
				<div className="flex min-w-0 shrink justify-center px-2 font-heading text-sm font-medium max-sm:sr-only">{props.title}</div>
				<div className="flex flex-1 basis-0 items-center justify-end gap-1">
					<Button
						variant="ghost"
						size="sm"
						disabled={!dirty || exporting}
						onClick={revert}
					>
						{t("previewVideoSaveRevert")}
					</Button>
					<SavePopover
						plan={planState}
						targets={shownPlan?.targets ?? []}
						recipe={recipe}
						info={info}
						unavailable={unavailable}
						dirty={dirty}
						online={online}
						busy={exporting}
						open={saveOpen}
						focusTarget={saveFocus}
						triggerRef={saveTriggerRef}
						onOpenChange={open => {
							setSaveOpen(open)

							if (!open) {
								setSaveFocus(null)
							}
						}}
						onRetryPlan={() => {
							setPlanAttempt(planAttempt + 1)
						}}
						onOutput={output => {
							change(current => ({ ...current, output }))
						}}
						onRemoveLocation={removeLocation => {
							change(current => ({ ...current, removeLocation }))
						}}
						onMute={() => {
							change(current => ({ ...current, audio: { ...current.audio, mute: true } }))
						}}
						onSave={startExport}
					/>
				</div>
			</header>
			{exportState !== null ? (
				<ExportBar
					state={exportState}
					online={online}
					onBackground={continueInBackground}
					onCancel={() => {
						running.current?.handle.cancel()
					}}
					onRetry={() => {
						// The failure stays shown until a new export replaces it.
						if (online) {
							exportOrOpenSave(lastTarget.current)
						}
					}}
					onDismiss={() => {
						setExportState(null)
					}}
				/>
			) : null}
			<div
				inert={exporting}
				className="flex min-h-0 flex-1 flex-col sm:flex-row"
			>
				<div className="flex min-h-0 min-w-0 flex-1 animate-in flex-col duration-300 ease-out fade-in-0 zoom-in-98 motion-reduce:animate-none">
					<div className="min-h-0 flex-1 px-4 pt-2 sm:px-6 sm:pt-4">
						<VideoStage
							item={props.item}
							positionKey={`videoEdit:${props.item.data.uuid}`}
							info={info}
							recipe={recipe}
							mode={mode}
							aspect={aspect}
							paused={paused}
							settledTime={settledTime}
							decodingSuspended={decodingSuspended}
							settledOutputTime={sourceToOutput(recipe.keep, recipe.speed, settledTime)}
							selectedText={selectedText}
							frames={frames}
							canvasRef={canvasRef}
							onVideo={setVideo}
							onCrop={handleCrop}
							onSelectText={id => {
								setSelectedText(id)
							}}
							onMoveText={(id, x, y, coalesceKey) => {
								change(
									current => ({
										...current,
										text: current.text.map(text => (text.id === id ? { ...text, x, y } : text))
									}),
									coalesceKey
								)
							}}
						/>
					</div>
					<div className="flex shrink-0 flex-col gap-2 px-4 pt-2 pb-3 sm:px-6 sm:pb-4">
						<div className="flex items-center gap-0.5 overflow-x-auto">
							<TooltipIconButton
								className={TRANSPORT_BUTTON_CLASS}
								label={t("previewVideoEditUndo")}
								disabled={!snapshot.canUndo}
								shortcut={<Kbd action="preview.videoUndo" />}
								onClick={undo}
							>
								<Undo2Icon />
							</TooltipIconButton>
							<TooltipIconButton
								className={TRANSPORT_BUTTON_CLASS}
								label={t("previewVideoEditRedo")}
								disabled={!snapshot.canRedo}
								shortcut={<Kbd action="preview.videoRedo" />}
								onClick={redo}
							>
								<Redo2Icon />
							</TooltipIconButton>
							<Separator
								orientation="vertical"
								className="mx-1 my-1.5 self-stretch"
							/>
							<TooltipIconButton
								className={TRANSPORT_BUTTON_CLASS}
								label={t("previewVideoEditFrameBack")}
								shortcut={<Kbd action="preview.videoFrameBack" />}
								onClick={() => {
									step(-frameDuration(fps))
								}}
							>
								<SkipBackIcon />
							</TooltipIconButton>
							<TooltipIconButton
								className={TRANSPORT_BUTTON_CLASS}
								label={t(paused ? "previewVideoEditPlay" : "previewVideoEditPause")}
								shortcut={<Kbd action="preview.videoPlayPause" />}
								onClick={() => {
									playback.toggle()
								}}
							>
								{paused ? <PlayIcon /> : <PauseIcon />}
							</TooltipIconButton>
							<TooltipIconButton
								className={TRANSPORT_BUTTON_CLASS}
								label={t("previewVideoEditFrameForward")}
								shortcut={<Kbd action="preview.videoFrameForward" />}
								onClick={() => {
									step(frameDuration(fps))
								}}
							>
								<SkipForwardIcon />
							</TooltipIconButton>
							<span
								ref={timecodeRef}
								role="timer"
								aria-label={t("previewVideoEditPosition")}
								className="ml-2 shrink-0 font-mono text-xs text-muted-foreground tabular-nums"
							/>
							<span className="flex-1" />
							<TooltipIconButton
								className={TRANSPORT_BUTTON_CLASS}
								label={t("previewVideoEditSplit")}
								shortcut={<Kbd action="preview.videoSplit" />}
								onClick={split}
							>
								<SplitIcon />
							</TooltipIconButton>
							<TooltipIconButton
								className={TRANSPORT_BUTTON_CLASS}
								label={t("previewVideoEditRemoveSection")}
								disabled={selection === null}
								shortcut={<Kbd action="preview.videoRemoveSection" />}
								onClick={removeSelection}
							>
								<ScissorsIcon />
							</TooltipIconButton>
							<TooltipIconButton
								className={TRANSPORT_BUTTON_CLASS}
								label={t("previewVideoEditLoop")}
								pressed={loop}
								disabled={selection === null}
								shortcut={<Kbd action="preview.videoLoop" />}
								onClick={() => {
									setLoop(!loop)
								}}
							>
								<RepeatIcon />
							</TooltipIconButton>
							<TooltipIconButton
								className={TRANSPORT_BUTTON_CLASS}
								label={t("previewVideoEditSaveFrame")}
								disabled={!online || savingFrame}
								title={!online ? t("common:offlineActionDisabled") : undefined}
								shortcut={<Kbd action="preview.videoSaveFrame" />}
								onClick={saveFrame}
							>
								<CameraIcon />
							</TooltipIconButton>
							<Separator
								orientation="vertical"
								className="mx-1 my-1.5 self-stretch"
							/>
							<TooltipIconButton
								className={TRANSPORT_BUTTON_CLASS}
								label={t("previewVideoEditZoomOut")}
								shortcut={<Kbd action="preview.videoZoomOut" />}
								onClick={() => {
									zoom(1 / ZOOM_STEP)
								}}
							>
								<ZoomOutIcon />
							</TooltipIconButton>
							<TooltipIconButton
								className={TRANSPORT_BUTTON_CLASS}
								label={t("previewVideoEditZoomIn")}
								shortcut={<Kbd action="preview.videoZoomIn" />}
								onClick={() => {
									zoom(ZOOM_STEP)
								}}
							>
								<ZoomInIcon />
							</TooltipIconButton>
						</div>
						<VideoTimeline
							client={client}
							playback={playback}
							duration={duration}
							fps={fps}
							keyframes={info.keyframes}
							keep={recipe.keep}
							view={view}
							selection={selection}
							splits={shownSplits}
							snaps={snaps}
							locked={exporting}
							decodingSuspended={decodingSuspended}
							onView={setView}
							onSeek={seek}
							onSelect={setSelection}
							onEdge={(index, edge, time, coalesceKey) => {
								change(
									current => ({ ...current, keep: moveKeepEdge(current.keep, index, edge, time, duration) }),
									coalesceKey
								)
							}}
							onScrub={scrub}
							onScrubEnd={() => {
								playback.settle()
							}}
							onLoupeCanvas={canvas => {
								loupeRef.current = canvas
							}}
							onMakePrecise={() => {
								change(current => ({ ...current, precise: true }))
							}}
						/>
					</div>
				</div>
				<aside
					aria-label={t("previewVideoEditTools")}
					className="flex h-[38dvh] shrink-0 animate-in flex-col rounded-t-3xl bg-background shadow-[0_-8px_24px_-12px_rgb(0_0_0/0.6)] ring-1 ring-border duration-300 ease-out fade-in-0 slide-in-from-bottom-4 motion-reduce:animate-none sm:my-3 sm:mr-3 sm:h-auto sm:w-80 sm:rounded-3xl sm:shadow-lg sm:slide-in-from-bottom-0 sm:slide-in-from-right-4"
				>
					<span
						aria-hidden="true"
						className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-foreground/20 sm:hidden"
					/>
					<VideoEditPanel
						idBase={idBase}
						tab={tab}
						recipe={recipe}
						info={info}
						unavailable={unavailable}
						hdrNote={hdrNote}
						selection={selection}
						aspect={aspect}
						selectedText={selectedText}
						thumbnails={thumbnails?.bitmaps ?? null}
						onTab={setTab}
						onChange={change}
						onTrim={(edge, time) => {
							change(current => ({ ...current, keep: setTrim(current.keep, edge, time, duration) }))
							seek(time)
						}}
						onSelection={setSelection}
						onRemoveSelection={removeSelection}
						onRestore={range => {
							change(current => ({ ...current, keep: restoreSection(current.keep, range, duration) }))
						}}
						onAspect={handleAspect}
						onTurn={direction => {
							const current = history.current

							commit(turnRecipe(current.recipe, direction), PORTRAIT_OF[current.aspect] ?? current.aspect)
						}}
						onFlip={axis => {
							change(current => flipRecipe(current, axis))
						}}
						onResetCrop={() => {
							commit({ ...history.current.recipe, crop: null, rotate: 0, flipH: false, flipV: false }, "free")
						}}
						onAddText={addText}
						onSelectText={setSelectedText}
					/>
				</aside>
			</div>
			{remoteChange !== null ? (
				<RemoteChangeDialog
					key={remoteChange.currentUuid ?? "deleted"}
					kind={remoteChange.currentUuid === null ? "deleted" : "revised"}
					title={t(remoteChange.currentUuid === null ? "previewRemoteDeletedTitle" : "previewRemoteChangedTitle")}
					body={t(remoteChange.currentUuid === null ? "previewRemoteDeletedBody" : "previewRemoteChangedBody", {
						name: props.name
					})}
					pending={false}
					onKeepMine={() => {
						setRemoteChange(null)
					}}
					onLoadTheirs={discard}
					onSaveMineAsNew={() => {
						if (!startExport("copy")) {
							setRemoteChange(null)
							openSave("copy")
						}
					}}
					onDiscardMine={discard}
				/>
			) : null}
		</div>
	)
}
