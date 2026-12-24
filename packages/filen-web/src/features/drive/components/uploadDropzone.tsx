import { useEffect, useRef, useState, type DragEvent, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { UploadIcon } from "lucide-react"
import { cn } from "@filen/shared"
import { isFileDrag, uploadDroppedFiles } from "@/features/drive/lib/uploadDrop"
import { useUploadDropTargetStore } from "@/features/drive/store/useUploadDropTargetStore"
import { cachedDirectoryName } from "@/features/drive/queries/drive"

export interface UploadDropzoneProps {
	// The directory dropped files land in — the current listing's own uuid (null at My Drive's root).
	parentUuid: string | null
	// True outside a writable location (canWriteVariant — the "drive" variant, or an owned nested
	// sharedOut directory) or while the listing hasn't loaded yet — mirrors NewMenu's
	// disabled-not-hidden convention. The zone never highlights or starts an upload while disabled —
	// defense-in-depth alongside the mount-point gate in directoryListing.tsx.
	disabled?: boolean
	children: ReactNode
}

// Drop target wrapping the listing's list/scroll area (mounted in directoryListing.tsx). A drop
// carrying at least one directory (DataTransferItem.webkitGetAsEntry returning a
// FileSystemDirectoryEntry) goes through the tree-walking directory-upload path; a plain files-only
// drop keeps using the flat startUploads path unchanged.
//
// The highlight follows the element the drag entered last, since every descendant the cursor crosses
// sends its own enter and leave. The browser enters the next element before it leaves the previous one,
// so only a leave of the last entered one leaves the zone. Counting enters and leaves would not do: an
// element removed under the cursor (a directory the drag sprang open) never sends its leave.
//
// A drop outside every zone is cancelled page-wide by src/lib/dropGuard.ts, mounted at the root.
export function UploadDropzone({ parentUuid, disabled: disabledProp, children }: UploadDropzoneProps) {
	// Not a destructuring default, which the React Compiler cannot lower.
	const disabled = disabledProp ?? false
	const { t } = useTranslation("drive")
	// Followed while disabled too, which only hides the overlay: a drag can leave while a listing loads.
	const [over, setOver] = useState(false)
	const active = !disabled && over
	const lastEnteredRef = useRef<EventTarget | null>(null)
	const zoneRef = useRef<HTMLDivElement>(null)
	const targetName = useUploadDropTargetStore(state => state.target?.name ?? null)
	// The bottom strip always takes a drop for the directory on screen, which rows could otherwise cover
	// entirely when it holds nothing but directories.
	const [overStrip, setOverStrip] = useState(false)
	const stripRef = useRef<HTMLDivElement>(null)

	function clearDrag(): void {
		lastEnteredRef.current = null
		setOver(false)
		setOverStrip(false)
	}

	// A drag that goes straight from a removed element to outside the zone sends the zone no leave.
	useEffect(() => {
		if (!over) {
			return
		}

		function onEnterAnywhere(event: Event): void {
			if (event.target instanceof Node && zoneRef.current?.contains(event.target) === true) {
				return
			}

			lastEnteredRef.current = null
			setOver(false)
			setOverStrip(false)
		}

		window.addEventListener("dragenter", onEnterAnywhere, true)

		return () => {
			window.removeEventListener("dragenter", onEnterAnywhere, true)
		}
	}, [over])

	// Only files dragged in from the operating system are an upload. Drive items drag on pointer events
	// (pointerDrag.ts), never as HTML5 drags, and any other HTML5 drag (selected text, a link) is no
	// upload either: bow out entirely so no upload hint overlay shows and no drop starts an upload.
	// Returning WITHOUT preventDefault also leaves the browser rejecting this zone as a drop target for
	// it, so such a drop on blank listing space is a harmless no-op.
	// Enters and leaves are read in the capture phase: a directory inside claims a file drag of its own
	// (useDriveDropTarget) and stops it from bubbling, yet the overlay stays up over it, naming it.
	function handleDragEnter(event: DragEvent<HTMLDivElement>): void {
		if (!isFileDrag(event.dataTransfer)) {
			return
		}

		event.preventDefault()

		// The browser's own target: React's is the parent element where a browser targets a text node.
		const target = event.nativeEvent.target

		lastEnteredRef.current = target
		setOver(true)
		setOverStrip(target instanceof Node && stripRef.current?.contains(target) === true)
	}

	function handleDragOver(event: DragEvent<HTMLDivElement>): void {
		if (!isFileDrag(event.dataTransfer)) {
			return
		}

		// Required for onDrop to fire at all (the browser default rejects the element as a drop
		// target) — no state change here, dragenter/dragleave alone drive the overlay.
		event.preventDefault()
	}

	function handleDragLeave(event: DragEvent<HTMLDivElement>): void {
		if (isFileDrag(event.dataTransfer) && event.nativeEvent.target === lastEnteredRef.current) {
			clearDrag()
		}
	}

	function handleDrop(event: DragEvent<HTMLDivElement>): void {
		if (!isFileDrag(event.dataTransfer)) {
			return
		}

		event.preventDefault()
		clearDrag()

		if (disabled) {
			return
		}

		uploadDroppedFiles(event.dataTransfer, parentUuid)
	}

	// Read only while the overlay shows: finding a name scans the cached listings.
	function currentDirectoryHint(): string {
		const name = parentUuid === null ? t("driveMyDrive") : cachedDirectoryName(parentUuid)

		return name === undefined || name.length === 0 ? t("driveUploadDropHereHint") : t("driveUploadDropHereHintInto", { name })
	}

	return (
		<div
			ref={zoneRef}
			className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
			onDragEnterCapture={handleDragEnter}
			onDragOver={handleDragOver}
			onDragLeaveCapture={handleDragLeave}
			// A directory inside claims a file drop of its own (useDriveDropTarget), and the bubbling drop
			// then never reaches this zone; its hint still has to go. Not for a drop on the strip: React
			// flushes this update before the bubble phase, and an unmounted target never bubbles to onDrop.
			onDropCapture={event => {
				if (event.target instanceof Node && stripRef.current?.contains(event.target)) {
					return
				}

				clearDrag()
			}}
			onDrop={handleDrop}
		>
			{children}
			{active ? (
				<div
					aria-hidden="true"
					className="pointer-events-none absolute inset-0 z-10 flex flex-col border-2 border-dashed border-primary bg-primary/5 text-sm font-medium text-primary"
				>
					<div className="flex min-h-0 flex-1 items-center justify-center gap-2 px-4">
						<UploadIcon className="size-5 shrink-0" />
						<span className="min-w-0 truncate">
							{targetName === null ? t("driveUploadDropHint") : t("driveUploadDropHintInto", { name: targetName })}
						</span>
					</div>
					{/* Not a directory row, so a drop here falls through to this zone's own upload. */}
					<div
						ref={stripRef}
						className={cn(
							"pointer-events-auto flex h-11 shrink-0 items-center justify-center gap-2 border-t-2 border-dashed border-primary bg-background/95 px-4 transition-colors",
							overStrip && "bg-primary/15"
						)}
					>
						<UploadIcon className="size-4 shrink-0" />
						<span className="min-w-0 truncate">{currentDirectoryHint()}</span>
					</div>
				</div>
			) : null}
		</div>
	)
}
