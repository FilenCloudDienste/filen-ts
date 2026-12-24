import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { formatBytes, toggleInSet } from "@filen/shared"
import { CheckIcon, HistoryIcon, RotateCcwIcon, Trash2Icon } from "lucide-react"
import type { FileVersion } from "@filen/sdk-rs"
import { type FileItem, restoreVersion, deleteVersion, deleteVersions } from "@/features/drive/lib/actions"
import { formatDateTime } from "@/lib/formatDate"
import { fileVersionsQueryKey, useFileVersionsQuery } from "@/features/drive/queries/drive"
import { queryClient } from "@/queries/client"
import { blockingQueryError } from "@/queries/blockingError"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { runBulkActivity } from "@/lib/activity/activity"
import { DRIVE_DELETE_VERSIONS } from "@/features/drive/lib/activity"
import { useIsOnline } from "@/lib/useIsOnline"
import { subscribePreviewReconcile } from "@/features/preview/lib/previewReconcile"
import { isRevisionOf } from "@/features/preview/lib/remoteChange.logic"
import { pendingGuardedOpenChange } from "@/components/dialogs/dismissal.logic"
import { isCurrentVersion, nonCurrentVersions } from "@/features/drive/components/versionsDialog.logic"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { ConfirmDialog } from "@/components/dialogs/confirmDialog"
import { Button } from "@/components/ui/button"
import { TooltipIconButton } from "@/components/ui/tooltipIconButton"
import { Badge } from "@/components/ui/badge"
import { Spinner } from "@/components/ui/spinner"
import { PendingState } from "@/components/pendingState"
import { PreviewErrorState } from "@/features/preview/components/previewErrorState"
import { cn } from "@filen/shared"
import { EmptyMessage } from "@/components/emptyMessage"
import { LIST_DIALOG_CLASS } from "@/components/dialogs/listDialog"
import { DialogListRows } from "@/components/dialogListRows"

// A row's two lines (20px and 16px) in its py-2.
const VERSION_ROW_HEIGHT = 52

export interface VersionsDialogProps {
	file: FileItem
	onClose: () => void
}

// A row's pending confirmation — restore/delete (single version) and the two multi-version bulk
// actions (delete-selected, delete-all) all share this one nested ConfirmDialog (below) rather than
// four near-duplicate instances, so at most one in-flight confirmation can ever exist at a time.
// `all`: from Delete all rather than Delete selected (which can select every row and still says "selected").
type PendingConfirm = { kind: "restore" | "delete"; version: FileVersion } | { kind: "bulkDelete"; versions: FileVersion[]; all: boolean }

// File-version history panel — mounted-when-active by the listing's dialog host. Restoring rotates
// the file's own uuid (actions.ts's restoreVersion already patches the drive-listing cache for that),
// so a successful restore closes the whole panel: the file this panel is about no longer exists under
// its old identity. Deleting a version (single, multi-select, or all-at-once) is scoped to just those
// rows — the panel stays open so several old versions can be cleared out in one sitting, matching
// filen-mobile's version-history screen. Every delete path confirms first (mobile parity — a permanent,
// irreversible action), and so does restore (a consequential content change, not merely a metadata
// edit). Selection has no checkboxes (matches drive/notes/chats' own no-checkbox convention): a selected row highlights instead, toggled by a plain click while in
// select mode.
export function VersionsDialog({ file, onClose }: VersionsDialogProps) {
	const { t } = useTranslation(["drive", "common"])
	const isOnline = useIsOnline()
	// The panel itself opens offline (it renders its own query error state); its four write triggers
	// are what the gate covers. The nested ConfirmDialog is deliberately not gated — it can only be
	// reached from a trigger that was enabled, and a drop while it is open still lands on the existing
	// toast.error path.
	const offlineTitle = !isOnline ? t("common:offlineActionDisabled") : undefined
	const versionsQuery = useFileVersionsQuery(file.data)
	const [pending, setPending] = useState(false)
	const [confirming, setConfirming] = useState<PendingConfirm | null>(null)
	const [selectMode, setSelectMode] = useState(false)
	const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
	const [superseded, setSuperseded] = useState(false)

	// "Current" is judged against the `file` snapshot taken at open, so once a newer version lands or the
	// file leaves the drive, the panel would offer the live content for deletion. It closes instead,
	// after any in-flight write settles.
	useEffect(
		() =>
			subscribePreviewReconcile(event => {
				if (
					(event.type === "revised" && isRevisionOf(file, event.revision)) ||
					(event.type === "removed" && event.uuid === file.data.uuid)
				) {
					setSuperseded(true)
				}
			}),
		[file]
	)

	useEffect(() => {
		if (superseded && !pending) {
			onClose()
		}
	}, [superseded, pending, onClose])

	const versions = versionsQuery.data ?? []
	const loadError = blockingQueryError(versionsQuery)
	const candidates = nonCurrentVersions(versions, file)
	const selectedVersions = candidates.filter(version => selected.has(version.uuid))

	const handleOpenChange = pendingGuardedOpenChange(pending, next => {
		if (!next) {
			onClose()
		}
	})

	function exitSelectMode(): void {
		setSelectMode(false)
		setSelected(new Set())
	}

	function toggleVersionSelected(uuid: string): void {
		setSelected(prev => toggleInSet(prev, uuid))
	}

	function toggleSelectAll(): void {
		// Only reachable with candidates present; selectedVersions is a subset of them.
		setSelected(selectedVersions.length === candidates.length ? new Set() : new Set(candidates.map(version => version.uuid)))
	}

	async function handleRestoreConfirmed(version: FileVersion): Promise<void> {
		setPending(true)
		const outcome = await restoreVersion(file, version)
		setPending(false)
		setConfirming(null)

		if (outcome.status === "error") {
			toast.error(errorLabel(outcome.dto))
			return
		}

		onClose()
	}

	async function handleDeleteConfirmed(version: FileVersion): Promise<void> {
		setPending(true)
		const outcome = await deleteVersion(file, version)
		setPending(false)
		setConfirming(null)

		if (outcome.status === "error") {
			toast.error(errorLabel(outcome.dto))
			return
		}

		// deleteVersion has no listing-cache effect of its own (a historical version isn't part of any
		// drive listing) — this panel's own versions read is the only cache that needs to drop the row.
		queryClient.setQueryData<FileVersion[]>(fileVersionsQueryKey(file.data.uuid), prev =>
			prev?.filter(existing => existing.uuid !== version.uuid)
		)
	}

	// The panel's own spinner shows the run, so only its result toasts.
	async function handleBulkDeleteConfirmed(targets: FileVersion[]): Promise<void> {
		setPending(true)
		await runBulkActivity({
			items: targets,
			keys: DRIVE_DELETE_VERSIONS,
			name: version => formatDateTime(version.timestamp),
			run: (versions, onSettled) => deleteVersions(file, versions, onSettled),
			onDone: outcome => {
				// Widened to plain `Set<string>` (not the branded UuidStr the FileVersion arm carries) —
				// `selected` below is a plain string set (no dependency on the SDK's own uuid brand), so both
				// `.has` calls need to compare against the same widened type.
				const succeededUuids = new Set<string>(outcome.succeeded.map(version => version.uuid))
				queryClient.setQueryData<FileVersion[]>(fileVersionsQueryKey(file.data.uuid), prev =>
					prev?.filter(existing => !succeededUuids.has(existing.uuid))
				)
				// A failed version stays selected so the user can retry just that one; a succeeded one is gone
				// from the list entirely, so it's dropped from the selection along with it.
				setSelected(prev => new Set([...prev].filter(uuid => !succeededUuids.has(uuid))))

				if (outcome.failed.length === 0) {
					exitSelectMode()
				}
			},
			showRunning: false
		})
		setPending(false)
		setConfirming(null)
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
					<DialogTitle>{t("driveVersionsPanelTitle")}</DialogTitle>
				</DialogHeader>
				{candidates.length > 0 ? (
					<div className="flex items-center justify-end gap-2">
						{selectMode ? (
							<>
								<Button
									variant="ghost"
									size="sm"
									disabled={pending}
									onClick={toggleSelectAll}
								>
									{t("driveVersionsSelectAllAction")}
								</Button>
								<Button
									variant="ghost"
									size="sm"
									disabled={pending}
									onClick={exitSelectMode}
								>
									{t("common:cancel")}
								</Button>
							</>
						) : (
							<Button
								variant="ghost"
								size="sm"
								disabled={pending}
								onClick={() => {
									setSelectMode(true)
								}}
							>
								{t("driveVersionsSelectAction")}
							</Button>
						)}
					</div>
				) : null}
				{versionsQuery.status === "pending" ? (
					<PendingState
						fetchStatus={versionsQuery.fetchStatus}
						size="md"
						className="min-h-20"
					/>
				) : loadError !== null ? (
					<PreviewErrorState
						message={errorLabel(loadError)}
						onRetry={() => {
							void versionsQuery.refetch()
						}}
					/>
				) : candidates.length === 0 ? (
					<EmptyMessage
						className="p-6"
						icon={HistoryIcon}
						title={t("driveVersionsEmpty")}
					/>
				) : (
					<DialogListRows
						items={versions}
						itemKey={version => version.uuid}
						estimateSize={VERSION_ROW_HEIGHT}
						renderItem={version => {
							// The live version can't be usefully restored (it's already current) nor safely
							// deleted (its uuid IS the file's own current storage blob — deleting it would
							// destroy the file's live content, not just history).
							const current = isCurrentVersion(version, file)
							const isSelected = selected.has(version.uuid)
							const meta = (
								<div className="min-w-0 flex-1">
									<div className="flex items-center gap-2">
										<span>{formatDateTime(version.timestamp)}</span>
										{current ? <Badge variant="secondary">{t("driveVersionsCurrentBadge")}</Badge> : null}
									</div>
									<span className="text-xs text-muted-foreground">{formatBytes(Number(version.size))}</span>
								</div>
							)

							return selectMode ? (
								<button
									type="button"
									disabled={pending || current}
									aria-pressed={isSelected}
									onClick={() => {
										toggleVersionSelected(version.uuid)
									}}
									className="flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-sm focus-ring-row outline-none not-aria-pressed:hover:bg-accent/50 disabled:pointer-events-none disabled:opacity-50 aria-pressed:bg-accent aria-pressed:text-accent-foreground"
								>
									<span
										aria-hidden="true"
										className={cn(
											"flex size-5 shrink-0 items-center justify-center rounded-full ring-1 ring-foreground/25",
											isSelected && "bg-primary ring-primary"
										)}
									>
										{isSelected ? <CheckIcon className="size-3.5 text-primary-foreground" /> : null}
									</span>
									{meta}
								</button>
							) : (
								<div className="flex items-center gap-3 rounded-xl px-3 py-2 text-sm">
									{meta}
									<TooltipIconButton
										disabled={pending || current || !isOnline}
										label={t("driveVersionsRestoreAction")}
										title={offlineTitle}
										onClick={() => {
											setConfirming({ kind: "restore", version })
										}}
									>
										<RotateCcwIcon />
									</TooltipIconButton>
									<TooltipIconButton
										disabled={pending || current || !isOnline}
										label={t("driveVersionsDeleteAction")}
										title={offlineTitle}
										onClick={() => {
											setConfirming({ kind: "delete", version })
										}}
									>
										<Trash2Icon />
									</TooltipIconButton>
								</div>
							)
						}}
					/>
				)}
				{candidates.length > 0 ? (
					<DialogFooter>
						{selectMode ? (
							<>
								<span className="mr-auto self-center text-sm text-muted-foreground">
									{t("common:selectedCount", { count: selectedVersions.length })}
								</span>
								<Button
									variant="destructive"
									disabled={pending || selectedVersions.length === 0 || !isOnline}
									title={offlineTitle}
									onClick={() => {
										setConfirming({ kind: "bulkDelete", versions: selectedVersions, all: false })
									}}
								>
									{pending && <Spinner data-icon="inline-start" />}
									{t("driveVersionsDeleteSelectedAction")}
								</Button>
							</>
						) : (
							<Button
								variant="destructive"
								disabled={pending || !isOnline}
								title={offlineTitle}
								onClick={() => {
									setConfirming({ kind: "bulkDelete", versions: candidates, all: true })
								}}
							>
								{pending && <Spinner data-icon="inline-start" />}
								{t("driveVersionsDeleteAllAction")}
							</Button>
						)}
					</DialogFooter>
				) : null}
			</DialogContent>
			{/* Nested confirmation dialog — Base UI supports nesting a dialog inside another normally (see
			its own "Nested dialogs" docs); this must stay a child of the outer Dialog, not a sibling
			rendered outside it, for the stacked focus-trap/backdrop behavior to apply. Shared by restore,
			single delete, and both bulk-delete paths (see PendingConfirm) — every one of them reads as
			destructive (restore overwrites the file's current content; delete is permanent). */}
			<ConfirmDialog
				open={confirming !== null}
				pending={pending}
				title={
					confirming?.kind === "restore"
						? t("driveVersionsRestoreConfirmTitle")
						: confirming?.kind === "bulkDelete"
							? t("driveVersionsBulkDeleteConfirmTitle")
							: t("driveVersionsDeleteConfirmTitle")
				}
				body={
					confirming?.kind === "restore"
						? t("driveVersionsRestoreConfirmBody")
						: confirming?.kind === "bulkDelete"
							? t("driveVersionsBulkDeleteConfirmBody", { count: confirming.versions.length })
							: t("driveVersionsDeleteConfirmBody")
				}
				confirmLabel={
					confirming?.kind === "restore"
						? t("driveVersionsRestoreAction")
						: confirming?.kind === "bulkDelete"
							? confirming.all
								? t("driveVersionsDeleteAllAction")
								: t("driveVersionsDeleteSelectedAction")
							: t("driveVersionsDeleteAction")
				}
				cancelLabel={t("common:cancel")}
				destructive
				onOpenChange={open => {
					if (!open) {
						setConfirming(null)
					}
				}}
				onConfirm={() => {
					if (!confirming) {
						return
					}
					if (confirming.kind === "restore") {
						void handleRestoreConfirmed(confirming.version)
						return
					}
					if (confirming.kind === "bulkDelete") {
						void handleBulkDeleteConfirmed(confirming.versions)
						return
					}
					void handleDeleteConfirmed(confirming.version)
				}}
			/>
		</Dialog>
	)
}
