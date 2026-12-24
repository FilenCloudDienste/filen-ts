import { useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { onlineManager } from "@tanstack/react-query"
import type { DriveItem } from "@/features/drive/lib/item"
import {
	isUnresolvableParentError,
	presentationSaveRefusalKey,
	runPreviewSave,
	SaveRefusedError,
	settledStorageRefusal,
	type PresentationSaveEdits
} from "@/features/drive/lib/previewSave.logic"
import { currentRootUuid } from "@/features/drive/lib/actions"
import { followClipboardItem } from "@/features/drive/lib/clipboardSync"
import { driveListingQueryUpdate } from "@/features/drive/queries/drive"
import { splicePhotoSave } from "@/features/photos/queries/photos"
import { editedCopySuffix } from "@/features/preview/components/previewOverlay.logic"
import type { usePreviewRemoteChanges } from "@/features/preview/hooks/usePreviewRemoteChanges"
import type { ImageEditState } from "@/features/preview/imageEdit/editSession"
import type { ImageExportSource, SaveTarget } from "@/features/preview/imageEdit/types"
import { seedSavedImage, writeImageCopy, writeImageInPlace } from "@/features/preview/lib/imageSave"
import { recordOwnSave } from "@/features/preview/lib/ownSaves"
import { forgetPreviewBytes, loadPreviewBytes } from "@/features/preview/lib/previewCache"
import type { TextBuffer } from "@/features/preview/lib/textFile"
import { dropPreviewBuffer } from "@/features/preview/store/usePreviewUnsavedGuard"
import type { VideoEditorCommands } from "@/features/preview/videoEdit/components/videoEditor"
import type { VideoEditState } from "@/features/preview/videoEdit/useVideoEditMode"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { log } from "@/lib/log"
import { refuseOffline } from "@/lib/refuseOffline"
import type { ErrorDTO } from "@/lib/sdk/errors"
import { sdkApi } from "@/lib/sdk/client"
import { useLatestRef } from "@/lib/useLatestRef"

// What a save uploads (PreviewOverlay's readSaveEdits). `commit`: marks the edits saved once they are stored, null for
// a text editor. A promise (a spreadsheet, whose session is in a worker) settles once the editor reports what is unsaved.
export type PreviewSaveEdits = { bytes: Uint8Array; commit: (() => void | Promise<void>) | null; encoding?: string } | PresentationSaveEdits

interface UsePreviewSaveParams {
	cacheScope: string | null
	driveItem: DriveItem | undefined
	rawDriveItem: DriveItem | undefined
	editable: boolean
	dirty: boolean
	saving: boolean
	setSaving: Dispatch<SetStateAction<boolean>>
	saveBlocked: boolean
	anyEditing: boolean
	editing: ImageEditState | null
	imagePrimaryTarget: SaveTarget | null
	videoEditing: VideoEditState | null
	videoCommandsRef: RefObject<VideoEditorCommands | null>
	imageSaveRef: RefObject<ImageExportSource | null>
	contentRef: RefObject<TextBuffer | null>
	mountedRef: RefObject<boolean>
	currentSlotRef: RefObject<string | null>
	// The overlay's per-slot overrides (keyed by each slot's frozen uuid), as they stand now.
	savedRef: RefObject<ReadonlyMap<string, DriveItem>>
	remote: ReturnType<typeof usePreviewRemoteChanges>
	readSaveEdits: (auto: boolean, explain: boolean) => Promise<PreviewSaveEdits | null>
	commitSaved: (frozenUuid: string, item: DriveItem, ownSave?: boolean) => void
	exitImageEdit: () => void
	setLockedReadOnly: Dispatch<SetStateAction<{ forUuid: string } | null>>
	setSavedReadAs: Dispatch<SetStateAction<{ forUuid: string; versionUuid: string; encoding: string } | null>>
}

// What a save uploads over, or the new file beside it.
function writtenTo(item: DriveItem, newFile: { item: DriveItem; name: string } | null): { item: DriveItem; asNewFile?: string } {
	return newFile === null ? { item } : { item: newFile.item, asNewFile: newFile.name }
}

// The preview overlay's (PreviewOverlay) saves of the slot on screen: the text, spreadsheet, Word document, deck and
// PDF editors' through one write path (performSave), and the image editor's in place or as a copy (saveImage).
export function usePreviewSave({
	cacheScope,
	driveItem,
	rawDriveItem,
	editable,
	dirty,
	saving,
	setSaving,
	saveBlocked,
	anyEditing,
	editing,
	imagePrimaryTarget,
	videoEditing,
	videoCommandsRef,
	imageSaveRef,
	contentRef,
	mountedRef,
	currentSlotRef,
	savedRef,
	remote,
	readSaveEdits,
	commitSaved,
	exitImageEdit,
	setLockedReadOnly,
	setSavedReadAs
}: UsePreviewSaveParams) {
	const { t } = useTranslation(["preview", "common", "drive"])
	// A save asked for while one was in flight (a second Mod+S, an autosave meeting one), and whether only autosaves
	// asked: run once that one settles and the file is still dirty, so no request is dropped with the deck left dirty.
	const saveAgainRef = useRef<boolean | null>(null)
	// Who asked for a save while one was in flight (requestSave), told how the save it waits for ended.
	const againWaitersRef = useRef<((stored: boolean) => void)[]>([])
	// The save in flight, resolved with whether it went through: set as it starts and cleared as it ends, so a save
	// asked for between a save's start or end and the render that shows it is not started beside it.
	const inFlightRef = useRef<Promise<boolean> | null>(null)
	// Counts the saves that ended, so the render after each one runs the save asked for meanwhile (saveAgain).
	const [settles, setSettles] = useState(0)
	// When the save in flight started (performance.now()), for its phase logs: durations and outcomes only, never a
	// name, path or key.
	const startedAtRef = useRef<number | null>(null)

	function phase(name: string, detail?: Record<string, unknown>): void {
		const startedAt = startedAtRef.current

		log.info("preview", `save ${name}`, { ms: startedAt === null ? null : Math.round(performance.now() - startedAt), ...detail })
	}

	function started(kind: string): void {
		startedAtRef.current = performance.now()
		phase("started", { kind })
	}

	// Whether the save in flight has yet to report its end to the remote-change watcher: each start is matched by
	// exactly one settle, also for a save that threw.
	const remoteOpenRef = useRef(false)

	function startRemote(): void {
		remoteOpenRef.current = true
		remote.saveStarted()
	}

	function settleRemote(savedItem: DriveItem | null): void {
		if (!remoteOpenRef.current) {
			return
		}

		remoteOpenRef.current = false
		remote.saveSettled(savedItem)
	}

	// The save that just started, in flight until it ends.
	function track(save: Promise<boolean>): void {
		const outcome = save.catch((e: unknown) => {
			log.error("preview", "a save failed", e)
			setSaving(false)
			settleRemote(null)

			return false
		})

		inFlightRef.current = outcome

		void outcome.then(() => {
			if (inFlightRef.current === outcome) {
				inFlightRef.current = null
			}

			setSettles(count => count + 1)
		})
	}

	function busy(): boolean {
		return saving || inFlightRef.current !== null
	}

	// Whether the slot (`targetRawItem`) still shows the file a save started from: a copy of it may have opened there
	// meanwhile (Save as .xlsx), which the save's end leaves alone. A rename, move or favorite keeps the uuid.
	function stillShown(targetItem: DriveItem, targetRawItem: DriveItem): boolean {
		const frozenUuid = targetRawItem.data.uuid

		return (savedRef.current.get(frozenUuid)?.data.uuid ?? frozenUuid) === targetItem.data.uuid
	}

	// A deleted file's edits saved as a new file, whose name may not be the one on screen.
	function sayNewFile(newFile: { name: string } | null): void {
		if (newFile !== null) {
			toast.success(t("previewSavedAsNewFile", { name: newFile.name }))
		}
	}

	// A save that failed says why; one whose parent can never resolve (isUnresolvableParentError) leaves the slot
	// read-only, as retrying can never succeed.
	function saveFailed(dto: ErrorDTO, targetItem: DriveItem, targetRawItem: DriveItem): void {
		setSaving(false)
		settleRemote(null)
		toast.error(errorLabel(dto))

		if (isUnresolvableParentError(dto) && stillShown(targetItem, targetRawItem)) {
			setLockedReadOnly({ forUuid: targetRawItem.data.uuid })
			toast.warning(t("previewReadOnlyAfterSaveFailure"))
		}
	}

	// The one write path: encode -> upload -> patch listing -> re-key onto the rotated uuid (success), or
	// a LABEL-FIRST toast (failure) — read-only lockdown is reserved for the ONE failure class retrying
	// can never fix (isUnresolvableParentError, see previewSave.logic.ts's own comment on why); every
	// other failure leaves the buffer editable+dirty for a retry. `dirty` is reset explicitly on SUCCESS
	// below — a new `item.data.uuid` re-keys PreviewBody and the remounted viewer re-seeds a fresh
	// editor's own buffer, but a slot that mounts NO editor (markdown returns in rendered mode) would
	// otherwise never report the buffer clean. A FAILURE never remounts anything, so the buffer (and its
	// dirty bit) simply survives untouched, which is what keeps the typed content visible and the
	// close/nav prompt still armed.
	//
	// True when a save started; false when one could not start now (nothing to save, one in flight, a dialog
	// open...), which an idle autosave tries again later.
	function performSave(auto = false): boolean {
		// In edit mode a save is the image's own, never an autosave.
		if (editing !== null) {
			return !auto && imagePrimaryTarget !== null && saveImage(imagePrimaryTarget)
		}

		// The video editor's Save popover says what the export will do before anything runs.
		if (videoEditing !== null) {
			if (!auto) {
				videoCommandsRef.current?.openSave()
			}

			return false
		}

		// Locals, not the outer `driveItem`/`rawDriveItem` directly — this closure runs asynchronously, well
		// after this render's narrowing; re-binding here gives the guard below its own, freshly-narrowable copy.
		const targetItem = driveItem
		const targetRawItem = rawDriveItem

		// Nor under a dialog: over the remote-change question it would decide it for the user, and a save
		// from the unsaved-changes prompt or a menu dialog would act behind it.
		if (!editable || !dirty || targetItem === undefined || targetRawItem === undefined || saveBlocked) {
			return false
		}

		// A save uploads: offline, one the user asked for says why and an autosave waits, the edits kept either way.
		if (auto ? !onlineManager.isOnline() : refuseOffline()) {
			return false
		}

		// One in flight: this one runs once it settles, if the file is still dirty then (saveAgain below).
		if (busy()) {
			saveAgainRef.current = (saveAgainRef.current ?? true) && auto

			return false
		}

		setSaving(true)
		started(auto ? "auto" : "document")
		startRemote()
		track(saveNow(targetItem, targetRawItem, auto))

		return true
	}

	// A save the user asked for, resolved with how it ended: true once it stored the file, false when none could start
	// or it failed. Asked for while a save is in flight, it runs once that one ended (saveAgain), and resolves true
	// when nothing is left unsaved then.
	function requestSave(): Promise<boolean> {
		if (busy()) {
			saveAgainRef.current = false

			return new Promise(resolve => againWaitersRef.current.push(resolve))
		}

		return performSave() ? (inFlightRef.current ?? Promise.resolve(false)) : Promise.resolve(false)
	}

	// True when the save went through.
	async function saveNow(targetItem: DriveItem, targetRawItem: DriveItem, auto: boolean): Promise<boolean> {
		// The file was deleted elsewhere and its edits kept: they go into a new file. Named before the edits are read, so a
		// deck's session never waits on it.
		const naming = remote.newFileForGone(targetRawItem.data.uuid, targetItem)
		let newFile: { item: DriveItem; name: string } | null = null

		if (naming !== null) {
			const named = await naming

			if ("dto" in named) {
				saveFailed(named.dto, targetItem, targetRawItem)

				return false
			}

			newFile = named
		}

		// An editor that refused to write its file (its own check failed) says why.
		const edits = await readSaveEdits(auto, true).catch((e: unknown) => {
			if (e instanceof SaveRefusedError) {
				return e
			}

			log.error("preview", "reading the edits to save failed", e)

			return null
		})

		if (edits === null || edits instanceof SaveRefusedError) {
			setSaving(false)
			settleRemote(null)

			if (edits === null) {
				toast.error(t("previewSaveFailed"))
			} else if (!edits.silent) {
				const action = edits.action

				toast.error(t(edits.messageKey), {
					...(action === undefined ? {} : { action: { label: t(action.labelKey), onClick: action.run }, duration: Infinity })
				})
			}

			return false
		}

		if ("kind" in edits) {
			return await savePresentation(edits, targetItem, targetRawItem, newFile)
		}

		const content = edits.bytes

		phase("written", { bytes: content.byteLength })
		// The upload hands the buffer to the SDK worker; the copy seeds the saved version's preview, so the
		// editor reopens on it without downloading what it just sent.
		const saved = content.slice()

		const outcome = await runPreviewSave(
			{
				uploadFileBytes: (parentUuid, data, name, mime, options) => sdkApi.uploadFileBytes(parentUuid, data, name, mime, options),
				patchListing: driveListingQueryUpdate,
				rootUuid: currentRootUuid()
			},
			{ content, ...writtenTo(targetItem, newFile) }
		)

		phase("uploaded", { status: outcome.status })

		if (outcome.status === "error") {
			saveFailed(outcome.dto, targetItem, targetRawItem)

			return false
		}

		// First, so the new entry takes the replaced one's room, not a neighbouring file's.
		forgetPreviewBytes(cacheScope, targetItem.data.uuid)
		void loadPreviewBytes(cacheScope, outcome.item.data.uuid, saved.byteLength, () => Promise.resolve(saved))
		// A spreadsheet stays mounted (keyed by its document, see bodyKey) and reports its own dirty bit:
		// edits made during the upload are still unsaved. The save ends only once it did, so a save or a close asked for
		// meanwhile never sees the edits just stored as unsaved.
		const marked = edits.commit?.()

		if (marked !== undefined) {
			await marked.catch((e: unknown) => {
				log.error("preview", "marking the edits saved failed", e)
			})
		}

		setSaving(false)

		const shown = stillShown(targetItem, targetRawItem)

		// Text saved in a codepage: the version it made reads in that codepage.
		if (shown && edits.encoding !== undefined) {
			const encoding = edits.encoding

			setSavedReadAs(
				encoding.startsWith("utf-") ? null : { forUuid: targetRawItem.data.uuid, versionUuid: outcome.item.data.uuid, encoding }
			)
		}

		// Keyed by the FROZEN slot uuid (targetRawItem), never targetItem's own uuid — see `saved`'s own
		// comment on why that's what makes a chained re-save of the same slot collapse onto one entry.
		if (shown) {
			commitSaved(targetRawItem.data.uuid, outcome.item, true)
		}

		// A cut of the file now moves the saved version, not the one archived under the old uuid.
		followClipboardItem(outcome.item, targetItem.data.uuid)

		// A text editor was read-only through the upload, so it holds exactly what was saved.
		if (shown && edits.commit === null) {
			// The remounted viewer re-seeds this itself when it mounts an editor; markdown returns in
			// RENDERED mode and mounts none, so a stale buffer would otherwise stay readable to a second save.
			dropPreviewBuffer(contentRef)
		}

		// Last, so a version saved elsewhere after this one is judged against it.
		settleRemote(outcome.item)
		sayNewFile(newFile)

		return true
	}

	// The image editor's saves, with performSave's guards: a new version of the file (in place) or a copy beside it.
	// Nothing to save until the image was edited.
	function saveImage(target: SaveTarget): boolean {
		const state = editing
		const targetItem = driveItem
		const targetRawItem = rawDriveItem

		if (
			state === null ||
			targetItem === undefined ||
			targetRawItem === undefined ||
			!dirty ||
			busy() ||
			(target.kind === "inPlace" && !editable) ||
			saveBlocked ||
			refuseOffline()
		) {
			return false
		}

		setSaving(true)
		started(target.kind === "inPlace" ? "image" : "imageCopy")
		startRemote()

		track(
			target.kind === "inPlace"
				? saveImageInPlace(state, targetItem, targetRawItem, target)
				: saveImageCopy(targetItem, targetRawItem, target)
		)

		return true
	}

	// A new version of the file: shown in the slot as any save is, edit mode left once it landed. A failure keeps the
	// editor and its edits for another try (or a copy, where the file turned out unwritable).
	async function saveImageInPlace(
		state: ImageEditState,
		targetItem: DriveItem,
		targetRawItem: DriveItem,
		target: Extract<SaveTarget, { kind: "inPlace" }>
	): Promise<boolean> {
		const written = await writeImageInPlace(targetItem, target, imageSaveRef.current).catch((e: unknown) => {
			log.error("preview", "saving the edited image failed", e)

			return null
		})

		if (written === null) {
			setSaving(false)
			settleRemote(null)
			toast.error(t("previewSaveFailed"))

			return false
		}

		const outcome = written.outcome

		if (outcome.status === "error") {
			saveFailed(outcome.dto, targetItem, targetRawItem)

			return false
		}

		forgetPreviewBytes(cacheScope, targetItem.data.uuid)

		// A slot shown from its held bytes reopens on the saved version from memory; a streamed one streams it.
		if (state.buffered && written.blob !== null) {
			await seedSavedImage(cacheScope, outcome.item.data.uuid, written.blob)
		}

		setSaving(false)

		if (stillShown(targetItem, targetRawItem)) {
			commitSaved(targetRawItem.data.uuid, outcome.item, true)
		}

		followClipboardItem(outcome.item, targetItem.data.uuid)
		splicePhotoSave(targetItem.data.uuid, outcome.item, "replace")
		exitImageEdit()
		settleRemote(outcome.item)

		return true
	}

	// A copy beside the file: never shown in the slot nor followed by the clipboard (the file itself is unchanged);
	// its toast offers to open it.
	async function saveImageCopy(
		targetItem: DriveItem,
		targetRawItem: DriveItem,
		target: Extract<SaveTarget, { kind: "copy" }>
	): Promise<boolean> {
		const written = await writeImageCopy(targetItem, target, imageSaveRef.current, editedCopySuffix).catch((e: unknown) => {
			log.error("preview", "saving the edited image as a copy failed", e)

			return null
		})

		setSaving(false)

		if (written === null) {
			settleRemote(null)
			toast.error(t("previewSaveFailed"))

			return false
		}

		if (written.outcome.status === "error") {
			settleRemote(null)
			toast.error(errorLabel(written.outcome.dto))

			return false
		}

		const copy = written.outcome.item
		const frozenUuid = targetRawItem.data.uuid
		const slot = `${frozenUuid}/${targetItem.data.uuid}`

		recordOwnSave(copy.data.uuid)
		splicePhotoSave(targetItem.data.uuid, copy, "beside")
		// Left before the newer versions held through the save are judged: nothing unsaved is asked about.
		exitImageEdit()
		settleRemote(null)
		toast.success(t("previewImageSaveSavedAsCopy", { name: written.name }), {
			action: {
				label: t("previewImageSaveOpenCopyAction"),
				onClick: () => {
					// Only into the slot it was saved from, still on screen, with nothing unsaved there.
					if (mountedRef.current && currentSlotRef.current === slot) {
						openSavedCopyRef.current(frozenUuid, copy)
					}
				}
			}
		})

		return true
	}

	// A deck's save: the session streams the package to the upload over a port while it reads the old file; once the
	// upload made the new file, the session moves onto it (commit), so a drive without versioning deleting the old one
	// never leaves it reading a file that is gone. The editor stays mounted (bodyKey) with its history.
	async function savePresentation(
		edits: PresentationSaveEdits,
		targetItem: DriveItem,
		targetRawItem: DriveItem,
		newFile: { item: DriveItem; name: string } | null
	): Promise<boolean> {
		// No upload at all unless the session is going to write (an untouched or fully undone deck, a refusal).
		const writes = await Promise.race([
			edits.announced,
			edits.result.then(
				() => false,
				() => false
			)
		])

		if (!writes) {
			edits.port.close()

			const result = await edits.result.catch((e: unknown) => {
				log.error("preview", "the presentation save failed", e)

				return { kind: "refused" as const, reason: "failed" as const }
			})

			setSaving(false)
			settleRemote(null)

			if (result.kind === "refused") {
				toast.error(t(presentationSaveRefusalKey(result.reason)))
			}

			return result.kind !== "refused"
		}

		const upload = runPreviewSave(
			{
				uploadFileBytes: (parentUuid, data, name, mime, options) => sdkApi.uploadFileBytes(parentUuid, data, name, mime, options),
				uploadFileFromPort: (parentUuid, port, name, mime, options) =>
					sdkApi.uploadFileFromPort(parentUuid, name, mime, port, options),
				patchListing: driveListingQueryUpdate,
				rootUuid: currentRootUuid()
			},
			{
				...writtenTo(targetItem, newFile),
				// A PDF knows its file's exact size before the upload.
				content: { port: edits.port, ...(edits.size === undefined ? {} : { size: edits.size }) },
				...(edits.times === undefined ? {} : { times: edits.times })
			}
		)
		const result = await edits.result.catch((e: unknown) => {
			log.error("preview", "the presentation save failed", e)

			return { kind: "refused" as const, reason: "failed" as const }
		})

		phase("written", { result: result.kind })

		// A refusal is told at once and the upload behind the port ended (no new version), never waited for: an upload
		// whose reader missed the abort would never settle. One the quota pre-flight refused (it aborted the port, so the
		// writer's refusal follows) is told as the storage refusal it is.
		if (result.kind === "refused") {
			edits.port.close()
			void upload.catch(() => undefined)

			const storage = await settledStorageRefusal(upload)

			setSaving(false)
			settleRemote(null)
			toast.error(storage === null ? t(presentationSaveRefusalKey(result.reason)) : errorLabel(storage))

			return false
		}

		const outcome = await upload

		phase("uploaded", { status: outcome.status })

		// Nothing to save (every edit undone): the upload was ended without a file.
		if (result.kind === "unchanged") {
			setSaving(false)
			settleRemote(null)

			return true
		}

		if (outcome.status === "error") {
			void edits.abandon?.()
			saveFailed(outcome.dto, targetItem, targetRawItem)

			return false
		}

		// A written save is always committed: the session holds its reads of the old file until then.
		await edits.commit(outcome.item).catch((e: unknown) => {
			log.error("preview", "moving the presentation onto its saved file failed", e)
		})
		setSaving(false)

		if (stillShown(targetItem, targetRawItem)) {
			commitSaved(targetRawItem.data.uuid, outcome.item, true)
		}

		followClipboardItem(outcome.item, targetItem.data.uuid)
		settleRemote(outcome.item)
		sayNewFile(newFile)

		return true
	}

	// Idle autosave (the Word document editor's, the spreadsheet editor's) runs the same save, with its guards, as it
	// stands now.
	const performSaveRef = useLatestRef(performSave)
	const requestSaveRef = useLatestRef(requestSave)
	// A saved copy's Open, as things stand when it is clicked: not over edits or a save.
	const openSavedCopyRef = useLatestRef((frozenUuid: string, copy: DriveItem) => {
		if (!anyEditing && !dirty && !saving) {
			commitSaved(frozenUuid, copy)
		}
	})

	// Every save's end, however it ended (each path clears `saving` itself).
	useEffect(() => {
		const startedAt = startedAtRef.current

		if (saving || startedAt === null) {
			return
		}

		startedAtRef.current = null
		log.info("preview", "save settled", { ms: Math.round(performance.now() - startedAt) })
	}, [saving])

	// The save asked for while one was in flight, once that one ended and the render after it showed so (`settles`).
	useEffect(() => {
		const auto = saveAgainRef.current
		const pending = inFlightRef.current

		if (saving || pending !== null || auto === null) {
			return
		}

		saveAgainRef.current = null

		const waiting = againWaitersRef.current.splice(0)
		const outcome = dirty && performSaveRef.current(auto) ? (inFlightRef.current ?? Promise.resolve(false)) : Promise.resolve(!dirty)

		for (const resolve of waiting) {
			void outcome.then(resolve)
		}
	}, [saving, dirty, settles, performSaveRef])

	// Closed: nothing waits on a save this overlay no longer runs.
	useEffect(() => {
		const waiters = againWaitersRef.current

		return () => {
			for (const resolve of waiters.splice(0)) {
				resolve(false)
			}
		}
	}, [])

	return { performSave, performSaveRef, requestSaveRef, saveImage }
}
