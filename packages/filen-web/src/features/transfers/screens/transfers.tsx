import { useLayoutEffect, useRef, useState, type FocusEvent as ReactFocusEvent, type KeyboardEvent as ReactKeyboardEvent } from "react"
import type { Options } from "react-hotkeys-hook"
import { useTranslation } from "react-i18next"
import { useShallow } from "zustand/shallow"
import { useNavigate } from "@tanstack/react-router"
import { useVirtualList } from "@/lib/virtualList"
import { ArrowDownUpIcon, BrushCleaningIcon, PauseIcon, PlayIcon, XIcon } from "lucide-react"
import { formatBytesPerSecond } from "@filen/shared"
import {
	isActiveTransfer,
	isDriveJobDirection,
	transferById,
	useTransfersAggregate,
	useTransfersStore,
	type Transfer
} from "@/features/transfers/store/useTransfersStore"
import { getDriveJob, useDriveJobsStore } from "@/features/transfers/store/useDriveJobsStore"
import { pruneSettledDriveJobs } from "@/features/drive/lib/driveJobs"
import {
	buildTransfersDisplayList,
	cancelAllLeavesBrowserPartial,
	cancellableTransferIds,
	leavesBrowserPartial,
	endedJobIds,
	isExternalRow,
	pausableTransferIds,
	resumableTransferIds,
	shouldShowTransfersAggregate,
	transfersListRowGroup,
	type TransfersDisplayList
} from "@/features/transfers/screens/transfers.logic"
import { scanningRunIds, waitingJobIds } from "@/features/transfers/lib/order"
import { cancelTransfer, cancelTransfers, cancelUploadRuns, setTransferPaused, setTransfersPaused } from "@/features/transfers/lib/control"
import {
	focusedTransferId,
	landedRevealItem,
	rowPromptFocus,
	TRANSFER_ROW_ATTRIBUTE,
	transferRowCommands,
	type TransferRowCommand
} from "@/features/transfers/lib/rowKeys.logic"
import { showJobToast } from "@/features/transfers/lib/jobToast"
import { useIsOnline } from "@/lib/useIsOnline"
import { clampListboxIndex, listboxKeyTarget, movedCursor, resolveCursorIndex, type TrackedCursor } from "@/features/drive/lib/listbox"
import { hasCommandModifier } from "@/lib/rowKeys"
import { ignoredUnderOverlays, OUTSIDE_OVERLAYS, useAction } from "@/lib/keymap/useAction"
import { TransferRow } from "@/features/transfers/components/transferRow"
import { ExternalTransferRowView } from "@/features/transfers/components/externalTransferRow"
import { useGroupMoves } from "@/features/transfers/hooks/useGroupMoves"
import {
	attributeMounts,
	mountsRunning,
	mountsTransferRows,
	syncTransferRows,
	type ExternalTransferRow
} from "@/features/transfers/lib/externalTransfers.logic"
import { useSyncStore } from "@/features/sync/lib/syncStore"
import { useMountsStats, useMountsStore } from "@/features/mounts/lib/mountsStore"
import { offersNativeReveal, percentFormat, runningPercentFraction } from "@/features/transfers/components/transferRow.logic"
import { revealNative } from "@/features/transfers/lib/nativeReveal"
import { defaultRevealDeps, runOpenContainingDirectory } from "@/features/drive/lib/reveal"
import type { DriveItem } from "@/features/drive/lib/item"
import { Button } from "@/components/ui/button"
import { TooltipIconButton } from "@/components/ui/tooltipIconButton"
import { Kbd } from "@/lib/keymap/kbd"
import { KeyTooltip } from "@/lib/keymap/kbdHints"
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle, EmptyDescription } from "@/components/ui/empty"
import { ConfirmDialog } from "@/components/dialogs/confirmDialog"
import { isDesktopApp } from "@/lib/desktop"
import { NeedsAttention } from "@/features/openInApp/components/needsAttention"

// The desktop app's sync and mounts transfers (externalTransfers.logic.ts), live: empty in a browser, where both
// overviews stay null. rclone's stats are followed only while this screen is mounted and a role runs, which is what
// keeps the shell's 1 s poll of them running.
function useExternalTransfers(): ExternalTransferRow[] {
	const syncPairs = useSyncStore(state => state.overview?.pairs)
	const drive = useMountsStore(state => state.overview?.drive)
	const serves = useMountsStore(state => state.overview?.serves)
	const stats = useMountsStats(mountsRunning(drive, serves))

	return [...syncTransferRows(syncPairs), ...mountsTransferRows(stats, attributeMounts(drive, serves))]
}

// Full-page transfers surface, reached from the rail entry (iconRail.tsx's TransfersEntry). One header
// row carries the live summary and the bulk actions, which act on this page's own transfers only; below
// it, the active transfers (the desktop app's sync and mounts ones among them, read-only), then the
// finished ones, in the order of lib/order.ts.
export function TransfersScreen() {
	const { t } = useTranslation(["transfers", "common"])
	const navigate = useNavigate()
	const transfers = useTransfersStore(useShallow(state => state.transfers))
	// Changes when a drive job ends, which takes its row out of the bulk actions.
	const endedJobs = useDriveJobsStore(useShallow(state => endedJobIds(state.jobs)))
	const external = useExternalTransfers()
	// The rows' waits the store does not mark itself; both change only when a wait starts or ends.
	const waitingJobs = useDriveJobsStore(useShallow(state => waitingJobIds(state.jobs)))
	const scanningRuns = useTransfersStore(useShallow(state => scanningRunIds(state.uploadBatches)))
	const queued = scanningRuns.size === 0 ? waitingJobs : new Set([...waitingJobs, ...scanningRuns])
	const list = buildTransfersDisplayList(transfers, external, queued)
	// Samples age out through the rail's own tick (iconRail.tsx's TransfersEntry), mounted beside this.
	const { activeCount, percent, speed } = useTransfersAggregate()
	const cancellable = cancellableTransferIds(transfers, endedJobs)
	const pausable = pausableTransferIds(transfers, endedJobs)
	const resumable = resumableTransferIds(transfers, endedJobs)
	// Every finished row is the page's own: the desktop app's are listed only while they run.
	const clearable = list.rows.length > list.activeEnd
	const showAggregate = shouldShowTransfersAggregate(activeCount)
	// Cancel all fires immediately with no confirmation; gate it behind the shared AlertDialog
	// wrapper (ConfirmDialog), same primitive AccountMenu's sign-out already uses. cancelTransfer is
	// synchronous/fire-and-forget (control.ts), so there is nothing to await — `pending` stays a
	// constant false, unlike a real async confirm flow.
	const [cancelAllConfirmOpen, setCancelAllConfirmOpen] = useState(false)

	// Cleared during render once nothing is left to cancel: the dialog closes as the last transfer settles, and
	// the next transfer to start does not reopen it.
	if (cancelAllConfirmOpen && cancellable.length === 0) {
		setCancelAllConfirmOpen(false)
	}

	// Single-row cancel — a stable id, not a per-row boolean: this screen owns the confirm (rather than
	// each TransferRow owning its own), because buildTransfersDisplayList moves a row whose state changes,
	// across sections too — a row settling mid-confirm unmounts in one section and remounts in the
	// other, which would silently drop any dialog-open state the ROW itself held. Kept
	// as an id (not the Transfer object) so it re-resolves the CURRENT transfer every render — see
	// cancelTarget below.
	const [cancelTargetId, setCancelTargetId] = useState<string | null>(null)
	const cancelTarget = (cancelTargetId === null ? undefined : transferById(transfers, cancelTargetId)) ?? null
	// Only an id whose transfer is STILL ACTIVE keeps the dialog open — a transfer that settled
	// naturally (or was removed) while the confirm was pending has nothing left to cancel, so the
	// dialog closes itself gracefully on the next render instead of confirming a no-op or holding a
	// stale target.
	const cancelConfirmOpen = cancelTarget !== null && isActiveTransfer(cancelTarget.status)
	const browserPartialHint = t("transfersBrowserKeptPartialHint")
	const cancelAllLeavesPartial = cancelAllLeavesBrowserPartial(transfers, endedJobs)

	// Whether a row itself held focus as either prompt below was asked for.
	const promptFromRowRef = useRef(false)

	function promptFinalFocus(): HTMLElement | true {
		return rowPromptFocus(promptFromRowRef.current)
	}

	// A drive job asks in its own prompt, which knows what each kind leaves behind.
	function requestRowCancel(transfer: Transfer): void {
		const fromRow = focusedTransferId(document.activeElement) !== null

		if (isDriveJobDirection(transfer.direction)) {
			useDriveJobsStore.getState().setCancelPromptId(transfer.id, fromRow)
			return
		}

		promptFromRowRef.current = fromRow
		setCancelTargetId(transfer.id)
	}

	function requestCancelAll(): void {
		promptFromRowRef.current = focusedTransferId(document.activeElement) !== null
		setCancelAllConfirmOpen(true)
	}

	function handleShowInDirectory(item: DriveItem): void {
		void runOpenContainingDirectory(defaultRevealDeps, item, target => {
			void navigate(target)
		})
	}

	function handlePauseAll(): void {
		setTransfersPaused(pausable, true)
	}

	function handleResumeAll(): void {
		setTransfersPaused(resumable, false)
	}

	function handleClearFinished(): void {
		// .getState() idiom — the exact store call, outside render (mirrors directoryListing.tsx's own convention for
		// every store mutation triggered from an event handler).
		useTransfersStore.getState().clearFinished()
		pruneSettledDriveJobs()
	}

	// Defs in features/transfers/lib/keymap.ts: the header buttons' commands, under their gates, standing down under any
	// dialog or menu. Pause or resume all pauses while anything runs, and resumes once nothing does.
	useAction(
		"transfers.togglePauseAll",
		() => {
			if (pausable.length > 0) {
				handlePauseAll()
			} else if (resumable.length > 0) {
				handleResumeAll()
			}
		},
		OUTSIDE_OVERLAYS,
		[pausable, resumable]
	)

	useAction(
		"transfers.cancelAll",
		event => {
			if (cancellable.length > 0) {
				event.preventDefault()
				requestCancelAll()
			}
		},
		OUTSIDE_OVERLAYS,
		[cancellable]
	)

	useAction(
		"transfers.clearFinished",
		() => {
			if (clearable) {
				handleClearFinished()
			}
		},
		OUTSIDE_OVERLAYS,
		[clearable]
	)

	return (
		<>
			{/* One row at every width: below sm the summary shortens to its percent and the buttons shed their
			    labels, each keeping it as its accessible name. */}
			<header className="flex h-14 shrink-0 items-center gap-3 px-4 app-region-chrome">
				<h1 className="shrink-0 text-sm font-medium">{t("common:moduleTransfers")}</h1>
				{/* The same order as a row's line, for the same reason: the speed, the one figure that keeps
				    changing length, goes last. */}
				<p className="min-w-0 flex-1 truncate text-xs text-muted-foreground tabular-nums">
					{showAggregate ? (
						<>
							<span className="hidden sm:inline">{t("transfersScreenActiveCount", { count: activeCount })} · </span>
							{percentFormat(undefined).format(runningPercentFraction(percent))}
							<span className="hidden sm:inline"> · {formatBytesPerSecond(speed)}</span>
						</>
					) : null}
				</p>
				<div className="ml-auto flex shrink-0 items-center gap-1">
					<TooltipIconButton
						label={t("transfersScreenPauseAll")}
						disabled={pausable.length === 0}
						shortcut={<Kbd action="transfers.togglePauseAll" />}
						onClick={handlePauseAll}
					>
						<PauseIcon />
					</TooltipIconButton>
					<TooltipIconButton
						label={t("transfersScreenResumeAll")}
						disabled={resumable.length === 0}
						shortcut={<Kbd action="transfers.togglePauseAll" />}
						onClick={handleResumeAll}
					>
						<PlayIcon />
					</TooltipIconButton>
					<TooltipIconButton
						label={t("transfersScreenCancelAll")}
						disabled={cancellable.length === 0}
						shortcut={<Kbd action="transfers.cancelAll" />}
						onClick={requestCancelAll}
					>
						<XIcon />
					</TooltipIconButton>
					<KeyTooltip
						action="transfers.clearFinished"
						label={t("transfersClearFinished")}
					>
						<Button
							variant="outline"
							size="sm"
							className="ml-1"
							aria-label={t("transfersClearFinished")}
							disabled={!clearable}
							onClick={handleClearFinished}
						>
							<BrushCleaningIcon aria-hidden="true" />
							<span className="hidden sm:inline">{t("transfersClearFinished")}</span>
						</Button>
					</KeyTooltip>
				</div>
			</header>
			<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
				{/* The desktop app's open copies whose edits need the user, above the transfers. */}
				{isDesktopApp() ? <NeedsAttention /> : null}
				{list.rows.length === 0 ? (
					<div className="flex flex-1 overflow-y-auto">
						<Empty>
							<EmptyHeader>
								<EmptyMedia>
									<ArrowDownUpIcon />
								</EmptyMedia>
								<EmptyTitle>{t("transfersEmptyTitle")}</EmptyTitle>
								<EmptyDescription>{t("transfersScreenEmptyBody")}</EmptyDescription>
							</EmptyHeader>
						</Empty>
					</div>
				) : (
					<TransfersList
						list={list}
						queued={queued}
						onRequestCancel={requestRowCancel}
						onShowInDirectory={handleShowInDirectory}
					/>
				)}
			</div>
			<ConfirmDialog
				open={cancelAllConfirmOpen && cancellable.length > 0}
				pending={false}
				title={t("transfersScreenCancelAllConfirmTitle")}
				body={withHint(
					t("transfersScreenCancelAllConfirmBody", { count: cancellable.length }),
					cancelAllLeavesPartial ? browserPartialHint : null
				)}
				confirmLabel={t("transfersScreenCancelAll")}
				cancelLabel={t("transfersCancelDialogDismiss")}
				destructive
				onOpenChange={setCancelAllConfirmOpen}
				finalFocus={promptFinalFocus}
				onConfirm={() => {
					cancelUploadRuns()
					cancelTransfers(cancellable)
					setCancelAllConfirmOpen(false)
				}}
			/>
			{/* Single-row cancel — one shared dialog for whichever row's Cancel button was last clicked
			(see cancelTargetId's own comment above for why this lives here, not inside TransferRow). The
			target is already cleared while it closes: ConfirmDialog keeps the words it last showed open, so the
			empty name is not seen. */}
			<ConfirmDialog
				open={cancelConfirmOpen}
				pending={false}
				title={t("transfersRowCancelConfirmTitle")}
				body={withHint(
					t("transfersRowCancelConfirmBody", { name: cancelTarget?.name ?? "" }),
					cancelTarget !== null && leavesBrowserPartial(cancelTarget) ? browserPartialHint : null
				)}
				confirmLabel={t("transfersRowCancel")}
				cancelLabel={t("transfersCancelDialogDismiss")}
				destructive
				onOpenChange={open => {
					if (!open) {
						setCancelTargetId(null)
					}
				}}
				onConfirm={() => {
					if (cancelTargetId !== null) {
						cancelTransfer(cancelTargetId)
					}

					setCancelTargetId(null)
				}}
				finalFocus={promptFinalFocus}
			/>
		</>
	)
}

function withHint(body: string, hint: string | null): string {
	return hint === null ? body : `${body} ${hint}`
}

// A row's keys fire only with the row itself focused (its buttons keep their own Space and Enter), and stand down under
// any dialog or menu.
const ROW_KEYS: Options = {
	ignoreEventWhen: event => ignoredUnderOverlays(event) || focusedTransferId(event.target) === null
}

function nothingFocused(): boolean {
	return document.activeElement === null || document.activeElement === document.body
}

// Laid-out heights the virtualizer counts in: a section heading, and a row plus the gap after it. A row
// is one line of fixed-size content, so this stays exact.
const SECTION_HEADING_HEIGHT = 36
const ROW_GAP = 2
const ROW_STRIDE = 56 + ROW_GAP
const LIST_OVERSCAN = 8

// Only the rows in view mount: a many-file upload adds a row per file up front, and every progress tick
// re-renders the screen. The rows stay in flow inside each section's list, the ones out of view standing
// as padding, so each row is still an <li> of its own <ul>. The virtualizer counts both sections as one
// run of heading, rows, heading, rows. A row that changes state slides to its new place (useGroupMoves).
function TransfersList({
	list,
	queued,
	onRequestCancel,
	onShowInDirectory
}: {
	list: TransfersDisplayList
	queued: ReadonlySet<string>
	onRequestCancel: (transfer: Transfer) => void
	onShowInDirectory: (item: DriveItem) => void
}) {
	const { t } = useTranslation("transfers")
	const isOnline = useIsOnline()
	const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null)
	const scrollRef = useRef<HTMLDivElement | null>(null)
	const { rows, activeEnd } = list
	// Each section's rows, as a range of `rows`.
	const sections = [
		{ key: "active", title: t("transfersScreenSectionActive"), start: 0, end: activeEnd },
		{ key: "finished", title: t("transfersScreenSectionFinished"), start: activeEnd, end: rows.length }
	].filter(section => section.end > section.start)
	// Each section's heading index in the virtualizer's run.
	const headings: number[] = []
	let count = 0

	for (const section of sections) {
		headings.push(count)
		count += 1 + section.end - section.start
	}

	// The run opens with a heading; the finished section's comes after the active rows, when both show. A transfer
	// moving between the sections moves that heading with the count unchanged, so the rows are sized again then.
	const secondHeading = headings[1] ?? -1

	useGroupMoves(scrollRef)

	const virtualList = useVirtualList({
		count,
		getScrollElement: () => scrollElement,
		estimateSize: index => (index === 0 || index === secondHeading ? SECTION_HEADING_HEIGHT : ROW_STRIDE),
		sizeKey: secondHeading,
		overscan: LIST_OVERSCAN
	})
	const virtualItems = virtualList.virtualItems
	const first = virtualItems[0]?.index ?? 0
	const last = virtualItems.at(-1)?.index ?? -1

	// The page's own rows in order across both sections, each with its index in the virtualizer's run. The desktop app's
	// sync and mounts rows are read-only and take no part in the cursor.
	const rowIds: string[] = []
	const rowRunIndex: number[] = []

	for (const [sectionIndex, section] of sections.entries()) {
		const rowsStart = (headings[sectionIndex] ?? 0) + 1

		for (let index = section.start; index < section.end; index++) {
			const row = rows[index]

			if (row !== undefined && !isExternalRow(row)) {
				rowIds.push(row.id)
				rowRunIndex.push(rowsStart + index - section.start)
			}
		}
	}

	// Roving cursor: the one row in the Tab order, tracked by id so a row settling (and moving to the finished
	// section) keeps it, and by its last index for when that row is removed.
	const [cursor, setCursor] = useState<TrackedCursor>({ id: null, index: 0 })
	const cursorIndex = resolveCursorIndex(cursor.id, rowIds, cursor.index)
	const tabStopId = rowIds[cursorIndex]

	// Set during render as the row moves: one that stays mounted keeps its focus, so no focus event tells its new index.
	if (cursor.id !== null && cursor.id === tabStopId && cursor.index !== cursorIndex) {
		setCursor({ id: cursor.id, index: cursorIndex })
	}

	// A row the cursor moved to that the virtualizer has yet to mount, focused once it has.
	const pendingFocusRef = useRef<string | null>(null)

	// The row that itself holds focus, at its index as of the last commit: a commit that unmounts it leaves focus on the
	// body, where no row key is heard.
	const focusedRowRef = useRef<{ id: string; index: number } | null>(null)
	// The row the user's own pause or resume key moves in the next commit, at its index in the virtualizer's run before
	// that: past the desktop app's rows, its index among the page's own stays the same.
	const ownMoveRef = useRef<{ id: string; runIndex: number | undefined } | null>(null)

	function mountedRow(id: string | undefined): HTMLElement | null {
		return id === undefined || scrollElement === null
			? null
			: scrollElement.querySelector<HTMLElement>(`[${TRANSFER_ROW_ATTRIBUTE}="${CSS.escape(id)}"]`)
	}

	function focusPending(): void {
		const id = pendingFocusRef.current

		if (id === null) {
			return
		}

		const row = mountedRow(id)

		if (row !== null) {
			pendingFocusRef.current = null
			row.focus()
		}
	}

	// The view follows a row its own key moved.
	function followOwnMove(): void {
		const ownMove = ownMoveRef.current

		if (ownMove === null) {
			return
		}

		ownMoveRef.current = null

		const runIndex = rowRunIndex[rowIds.indexOf(ownMove.id)]

		if (runIndex === undefined || runIndex === ownMove.runIndex) {
			return
		}

		if (nothingFocused()) {
			pendingFocusRef.current = ownMove.id
		}

		virtualList.handle.scrollToIndex(runIndex)
		focusPending()
	}

	// Gives focus back when this commit took it from the focused row: to that row where it stands now, else to the one in
	// its former place, never scrolling. A row merely scrolled out of view has neither mounted, and is forgotten.
	function keepRowFocus(): void {
		const focused = focusedRowRef.current

		if (focused === null) {
			return
		}

		if (focusedTransferId(document.activeElement) === focused.id) {
			if (rowIds[focused.index] !== focused.id) {
				focused.index = rowIds.indexOf(focused.id)
			}

			return
		}

		focusedRowRef.current = null

		if (pendingFocusRef.current === null && nothingFocused()) {
			const row = mountedRow(focused.id) ?? mountedRow(rowIds[clampListboxIndex(focused.index, rowIds.length)])
			const id = focusedTransferId(row)

			if (row !== null && id !== null) {
				row.focus({ preventScroll: true })
				// Not left to the focus event, which waits for the window's own focus.
				focusedRowRef.current = { id, index: rowIds.indexOf(id) }
			}
		}
	}

	useLayoutEffect(() => {
		focusPending()
		followOwnMove()
		keepRowFocus()
	})

	function moveCursorTo(index: number): void {
		const id = rowIds[index]

		if (id === undefined) {
			return
		}

		setCursor(previous => movedCursor(previous, id, index))
		pendingFocusRef.current = id
		virtualList.handle.scrollToIndex(rowRunIndex[index] ?? 0)
		focusPending()
	}

	function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
		if (focusedTransferId(event.target) === null || hasCommandModifier(event) || event.shiftKey) {
			return
		}

		const target = listboxKeyTarget(event.key, cursorIndex, rowIds.length, 1, false)

		if (target === null) {
			return
		}

		event.preventDefault()
		moveCursorTo(clampListboxIndex(target, rowIds.length))
	}

	// A click or Tab onto a row makes it the cursor.
	function handleFocus(event: ReactFocusEvent<HTMLDivElement>): void {
		const id = focusedTransferId(event.target)
		const index = id === null ? -1 : rowIds.indexOf(id)

		if (id !== null && index !== -1) {
			focusedRowRef.current = { id, index }
			setCursor(previous => movedCursor(previous, id, index))
		}
	}

	// Not when the window or tab lost focus, which leaves the row the active element. React hears no blur of an element
	// its own commit removes.
	function handleBlur(event: ReactFocusEvent<HTMLDivElement>): void {
		if (document.activeElement !== event.target) {
			focusedRowRef.current = null
		}
	}

	// The focused row and what its keys may do now, read from the stores at the key press.
	function focusedRow(event: KeyboardEvent): { transfer: Transfer; commands: ReadonlySet<TransferRowCommand> } | null {
		const id = focusedTransferId(event.target)
		const transfer = id === null ? undefined : transferById(useTransfersStore.getState().transfers, id)

		return transfer === undefined ? null : { transfer, commands: transferRowCommands(transfer, getDriveJob(transfer.id)) }
	}

	// Defs in features/transfers/lib/keymap.ts: the focused row's buttons, under the gates they show under.
	const pauseRef = useAction(
		"transfers.rowPause",
		event => {
			const row = focusedRow(event)

			if (row?.commands.has("pause") === true) {
				ownMoveRef.current = { id: row.transfer.id, runIndex: rowRunIndex[rowIds.indexOf(row.transfer.id)] }
				setTransferPaused(row.transfer.id, !row.transfer.paused)
			}
		},
		ROW_KEYS,
		[rowIds, rowRunIndex]
	)
	const cancelRef = useAction(
		"transfers.rowCancel",
		event => {
			const row = focusedRow(event)

			if (row === null) {
				return
			}

			event.preventDefault()

			if (row.commands.has("cancel")) {
				onRequestCancel(row.transfer)
			} else if (row.commands.has("remove")) {
				// Focus stays in the list: on the next row, or the previous one at the end.
				const index = rowIds.indexOf(row.transfer.id)
				const neighbour = rowIds[index + 1] ?? rowIds[index - 1]

				pendingFocusRef.current = neighbour ?? null
				setCursor(previous => movedCursor(previous, neighbour ?? null, index))
				useTransfersStore.getState().remove(row.transfer.id)
				pruneSettledDriveJobs()
			}
		},
		ROW_KEYS,
		[rowIds, onRequestCancel]
	)
	// A file the desktop app saved shows from its local path; an item's path is read from the server, so offline, as its
	// button, not at all.
	const showsNatively = !isOnline && rows.some(row => row.id === tabStopId && !isExternalRow(row) && offersNativeReveal(row))
	const revealRef = useAction(
		"transfers.rowShowInDirectory",
		event => {
			const row = focusedRow(event)

			if (row?.commands.has("reveal") !== true) {
				return
			}

			if (offersNativeReveal(row.transfer)) {
				event.preventDefault()
				revealNative("reveal", row.transfer.id)

				return
			}

			const item = isOnline ? landedRevealItem(row.transfer, getDriveJob(row.transfer.id)) : null

			if (item !== null) {
				event.preventDefault()
				onShowInDirectory(item)
			}
		},
		{ ...ROW_KEYS, enabled: isOnline || showsNatively },
		[isOnline, onShowInDirectory]
	)
	const detailsRef = useAction(
		"transfers.rowDetails",
		event => {
			const row = focusedRow(event)

			if (row?.commands.has("details") === true) {
				showJobToast(row.transfer.id)
			}
		},
		ROW_KEYS
	)
	// One ref for the scroller: the virtualizer reads it, and the row keys listen on it.
	const setScroller = (element: HTMLDivElement | null) => {
		setScrollElement(element)
		scrollRef.current = element

		const releases = [pauseRef(element), cancelRef(element), revealRef(element), detailsRef(element)]

		return () => {
			setScrollElement(null)
			scrollRef.current = null

			for (const release of releases) {
				if (typeof release === "function") {
					release()
				}
			}
		}
	}

	return (
		<div
			ref={setScroller}
			onKeyDown={handleKeyDown}
			onFocus={handleFocus}
			onBlur={handleBlur}
			// The rows' offsetParent, so their offsets (useGroupMoves) do not move as it scrolls.
			className="relative flex-1 scrollbar-gutter-stable overflow-y-auto px-2 pb-4"
		>
			{sections.map((section, sectionIndex) => {
				const rowsStart = (headings[sectionIndex] ?? 0) + 1
				const total = section.end - section.start
				const from = Math.min(total, Math.max(0, first - rowsStart))
				const to = Math.max(from, Math.min(total, last - rowsStart + 1))

				return (
					<section key={section.key}>
						<h2
							className="px-3 pt-4 pb-1 text-xs font-medium text-muted-foreground"
							style={{ height: SECTION_HEADING_HEIGHT }}
						>
							{section.title}
						</h2>
						<ul
							className="flex flex-col"
							style={{ gap: ROW_GAP, paddingTop: from * ROW_STRIDE, paddingBottom: (total - to) * ROW_STRIDE }}
						>
							{rows.slice(section.start + from, section.start + to).map(row =>
								isExternalRow(row) ? (
									<ExternalTransferRowView
										key={row.id}
										row={row}
										group={transfersListRowGroup(row, queued)}
									/>
								) : (
									<TransferRow
										key={row.id}
										transfer={row}
										group={transfersListRowGroup(row, queued)}
										// Only an active row renders its Cancel button (TransferRow's active branch).
										onRequestCancel={onRequestCancel}
										onShowInDirectory={onShowInDirectory}
										tabStop={row.id === tabStopId}
									/>
								)
							)}
						</ul>
					</section>
				)
			})}
		</div>
	)
}
