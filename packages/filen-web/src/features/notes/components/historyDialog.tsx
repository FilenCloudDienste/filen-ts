import { useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { ArrowLeftIcon, HistoryIcon, RotateCcwIcon } from "lucide-react"
import type { Note, NoteHistory, UserInfo } from "@filen/sdk-rs"
import { sortNoteHistory } from "@filen/shared"
import { useLiveNote } from "@/features/notes/queries/notes"
import { useNoteHistoryQuery } from "@/features/notes/queries/noteHistory"
import { restoreNoteFromHistory } from "@/features/notes/lib/history"
import { hasNoteWriteAccess } from "@/features/notes/lib/sort"
import { noteTypeIcon } from "@/features/notes/lib/icon.logic"
import { NoteRenderBoundary } from "@/features/notes/components/noteRenderBoundary"
import { NoteReaderByType } from "@/features/notes/components/reader/noteReaderByType"
import { useAccountSelect } from "@/queries/account"
import { blockingQueryError } from "@/queries/blockingError"
import { formatDateTime } from "@/lib/formatDate"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { useIsOnline } from "@/lib/useIsOnline"
import { pendingGuardedOpenChange } from "@/components/dialogs/dismissal.logic"
import { ConfirmDialog } from "@/components/dialogs/confirmDialog"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { TooltipIconButton } from "@/components/ui/tooltipIconButton"
import { PendingState } from "@/components/pendingState"
import { EmptyMessage } from "@/components/emptyMessage"
import { SURFACE_RING } from "@/components/ui/surface"
import { LIST_DIALOG_BODY_CLASS, LIST_DIALOG_CLASS } from "@/components/dialogs/listDialog"
import { DialogListRows } from "@/components/dialogListRows"

// A row's two lines (20px and 16px) in its py-2.
const HISTORY_ROW_HEIGHT = 52

function selectAccountId(info: UserInfo): bigint {
	return info.id
}

export interface HistoryDialogProps {
	note: Note
	onClose: () => void
}

// Version-history panel — mounted-when-active by the surface's dialog host, open to every participant:
// the server serves the versions to all of them but restores one only for a participant
// with write access, so nobody else is offered it. List view first; selecting a row swaps to a read-only preview of
// that version (NoteReaderByType, the same dispatch the live editor's own trashed/non-writable branch
// uses) rather than a second nested dialog — one panel, two "pages", mirrors versionsDialog.tsx's own
// list+nested-confirm shape but adds this extra preview page since a note version, unlike a file
// version, has meaningfully previewable rich content.
export function HistoryDialog({ note: initialNote, onClose }: HistoryDialogProps) {
	const { t } = useTranslation(["notes", "common"])
	const isOnline = useIsOnline()
	const note = useLiveNote(initialNote)
	const historyQuery = useNoteHistoryQuery(note)
	const writable = hasNoteWriteAccess(note, useAccountSelect(selectAccountId))

	const [previewing, setPreviewing] = useState<NoteHistory | null>(null)
	const [confirmingRestore, setConfirmingRestore] = useState<NoteHistory | null>(null)
	const [pending, setPending] = useState(false)

	const handleOpenChange = pendingGuardedOpenChange(pending, next => {
		if (!next) {
			onClose()
		}
	})

	async function handleRestoreConfirmed(history: NoteHistory): Promise<void> {
		setPending(true)
		const outcome = await restoreNoteFromHistory(note, history)
		setPending(false)
		setConfirmingRestore(null)

		if (outcome.status === "error") {
			toast.error(errorLabel(outcome.dto))
			return
		}

		// The restore already reseeds the (possibly mounted) editor via its own cache-write/invalidate —
		// nothing left for this panel to show once it has landed.
		onClose()
	}

	function renderPreview(history: NoteHistory) {
		return (
			<div className={`flex flex-col gap-3 ${LIST_DIALOG_BODY_CLASS}`}>
				<div className="flex items-center gap-2">
					<Button
						variant="ghost"
						size="sm"
						disabled={pending}
						onClick={() => {
							setPreviewing(null)
						}}
					>
						<ArrowLeftIcon aria-hidden="true" />
						{t("noteHistoryBackToList")}
					</Button>
					{writable ? (
						<Button
							size="sm"
							className="ml-auto"
							disabled={pending || !isOnline}
							title={!isOnline ? t("common:offlineActionDisabled") : undefined}
							onClick={() => {
								setConfirmingRestore(history)
							}}
						>
							<RotateCcwIcon aria-hidden="true" />
							{t("noteHistoryRestoreAction")}
						</Button>
					) : null}
				</div>
				<div className={`min-h-0 flex-1 overflow-hidden rounded-xl ${SURFACE_RING}`}>
					{history.content !== undefined ? (
						<NoteRenderBoundary key={history.id.toString()}>
							<NoteReaderByType
								note={{ ...note, noteType: history.noteType }}
								content={history.content}
							/>
						</NoteRenderBoundary>
					) : (
						<div className="flex size-full items-center justify-center p-6 text-center text-sm text-muted-foreground">
							{t("noteHistoryPreviewUnavailable")}
						</div>
					)}
				</div>
			</div>
		)
	}

	function renderList() {
		if (historyQuery.status === "pending") {
			return (
				<PendingState
					fetchStatus={historyQuery.fetchStatus}
					size="md"
					className="min-h-20"
				/>
			)
		}

		const loadError = blockingQueryError(historyQuery)

		if (loadError !== null) {
			return (
				<EmptyMessage
					className="p-6"
					icon={HistoryIcon}
					role="alert"
					title={t("noteHistoryLoadError")}
					description={errorLabel(loadError)}
				>
					<Button
						size="sm"
						variant="outline"
						disabled={historyQuery.isFetching}
						onClick={() => {
							void historyQuery.refetch()
						}}
					>
						{t("common:tryAgain")}
					</Button>
				</EmptyMessage>
			)
		}

		const sorted = sortNoteHistory(historyQuery.data ?? [])

		if (sorted.length === 0) {
			return (
				<EmptyMessage
					className="p-6"
					icon={HistoryIcon}
					title={t("noteHistoryEmpty")}
				/>
			)
		}

		return (
			<DialogListRows
				items={sorted}
				itemKey={history => history.id.toString()}
				estimateSize={HISTORY_ROW_HEIGHT}
				renderItem={history => {
					const { icon: Icon, colorClass } = noteTypeIcon(history.noteType)

					return (
						<div className="flex items-center gap-3 rounded-xl px-3 py-2 text-sm">
							<Icon className={`size-4 shrink-0 ${colorClass}`} />
							<div className="min-w-0 flex-1">
								<p className="truncate font-medium">{formatDateTime(history.editedTimestamp)}</p>
								<p className="truncate text-xs text-muted-foreground">{history.preview ?? t("noteHistoryNoPreview")}</p>
							</div>
							<Button
								variant="ghost"
								size="sm"
								disabled={pending}
								onClick={() => {
									setPreviewing(history)
								}}
							>
								{t("noteHistoryViewAction")}
							</Button>
							{writable ? (
								<TooltipIconButton
									disabled={pending || !isOnline}
									label={t("noteHistoryRestoreAction")}
									title={!isOnline ? t("common:offlineActionDisabled") : undefined}
									onClick={() => {
										setConfirmingRestore(history)
									}}
								>
									<RotateCcwIcon aria-hidden="true" />
								</TooltipIconButton>
							) : null}
						</div>
					)
				}}
			/>
		)
	}

	return (
		<Dialog
			open
			onOpenChange={handleOpenChange}
		>
			<DialogContent
				closeButtonDisabled={pending}
				className={LIST_DIALOG_CLASS}
			>
				<DialogHeader>
					<DialogTitle>{t("noteHistoryDialogTitle")}</DialogTitle>
				</DialogHeader>
				{previewing ? renderPreview(previewing) : renderList()}
			</DialogContent>
			{/* Nested confirmation — same "must stay a child of the outer Dialog" rule as versionsDialog.tsx. */}
			<ConfirmDialog
				open={confirmingRestore !== null}
				pending={pending}
				title={t("noteHistoryRestoreDialogTitle")}
				body={t("noteHistoryRestoreDialogBody")}
				confirmLabel={t("noteHistoryRestoreAction")}
				cancelLabel={t("common:cancel")}
				destructive
				onOpenChange={open => {
					if (!open) {
						setConfirmingRestore(null)
					}
				}}
				onConfirm={() => {
					if (confirmingRestore) {
						void handleRestoreConfirmed(confirmingRestore)
					}
				}}
			/>
		</Dialog>
	)
}
