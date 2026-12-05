import { useTranslation } from "react-i18next"
import { FolderXIcon, Trash2Icon, UserXIcon } from "lucide-react"
import { driveItemName } from "@filen/shared"
import { EmptyMessage } from "@/components/emptyMessage"
import { Button } from "@/components/ui/button"
import { restoreItems } from "@/features/drive/lib/actions"
import { DRIVE_RESTORE, driveActivity } from "@/features/drive/lib/activity"
import { invalidateDirectoryRoutes, type DirectoryRouteVerdict } from "@/features/drive/hooks/useDirectoryRoute"
import { narrowItem } from "@/features/drive/lib/item"
import { driveListingQueryKey } from "@/features/drive/queries/drive"
import { runBulkActivity } from "@/lib/activity/activity"
import { useIsOnline } from "@/lib/useIsOnline"
import { queryClient } from "@/queries/client"

// Why a listing has no directory to list. The route check's verdicts (useDirectoryRoute), and for Shared with me a
// directory its listing could not reach: deleted, or no longer shared with the user (which of the two is not known).
export type DirectoryGoneVerdict = Extract<DirectoryRouteVerdict, { kind: "trashed" | "missing" | "unshared" }> | { kind: "unavailable" }

// The listing's body when its route names a directory that is not there to list: in the trash (itself, or inside a
// trashed directory), with a way to restore it; gone; no longer shared; or out of reach. Nothing is listed or written.
export function DirectoryGoneState({
	state,
	variant,
	uuid,
	onOpenTrash,
	onOpenDirectory,
	onLeave
}: {
	state: DirectoryGoneVerdict
	variant: "drive" | "sharedIn" | "sharedOut"
	// The directory the route names.
	uuid: string
	onOpenTrash: () => void
	// Opens one of the user's directories in Cloud Drive by uuid (a chain of its own, which the route check completes).
	onOpenDirectory: (uuid: string) => void
	// To the listing's own top: Cloud Drive, Shared with me, Shared with others.
	onLeave: () => void
}) {
	const { t } = useTranslation(["drive", "common"])
	const isOnline = useIsOnline()
	const section = t(
		variant === "drive" ? "drive:driveMyDrive" : variant === "sharedIn" ? "common:driveSharedIn" : "common:driveSharedOut"
	)
	const leave = (
		<Button
			variant="outline"
			onClick={onLeave}
		>
			{t("driveRouteOpenSection", { section })}
		</Button>
	)

	if (state.kind === "missing") {
		return (
			<EmptyMessage
				icon={FolderXIcon}
				title={t("driveRouteMissingTitle")}
				description={t("driveRouteMissingDescription")}
			>
				{leave}
			</EmptyMessage>
		)
	}

	if (state.kind === "unavailable") {
		return (
			<EmptyMessage
				icon={UserXIcon}
				title={t("driveRouteUnavailableTitle")}
				description={t("driveRouteUnavailableDescription")}
			>
				{leave}
			</EmptyMessage>
		)
	}

	if (state.kind === "unshared") {
		return (
			<EmptyMessage
				icon={UserXIcon}
				title={t("driveRouteUnsharedTitle")}
				description={t("driveRouteUnsharedDescription")}
			>
				<div className="flex flex-wrap justify-center gap-2">
					<Button
						onClick={() => {
							onOpenDirectory(uuid)
						}}
					>
						{t("driveRouteOpenInDrive")}
					</Button>
					{leave}
				</div>
			</EmptyMessage>
		)
	}

	const trashed = narrowItem(state.dir)
	const itself = trashed.data.uuid === uuid

	function restore(): void {
		void runBulkActivity(
			driveActivity([trashed], DRIVE_RESTORE, restoreItems, {
				onDone: outcome => {
					if (outcome.succeeded.length === 0) {
						return
					}

					invalidateDirectoryRoutes()

					// The restored directory's own record is current at once; the server takes its contents out of the trash a
					// moment later. So a directory restored itself lists here again, and one restored above this opens there.
					if (itself) {
						void queryClient.invalidateQueries({ queryKey: driveListingQueryKey({ variant, uuid }) })
					} else {
						onOpenDirectory(trashed.data.uuid)
					}
				}
			})
		)
	}

	return (
		<EmptyMessage
			icon={Trash2Icon}
			title={t("driveRouteTrashedTitle")}
			description={
				itself ? t("driveRouteTrashedDescription") : t("driveRouteTrashedAboveDescription", { name: driveItemName(trashed) })
			}
		>
			<div className="flex flex-wrap justify-center gap-2">
				<Button
					disabled={!isOnline}
					title={isOnline ? undefined : t("common:offlineActionDisabled")}
					onClick={restore}
				>
					{itself ? t("driveActionRestore") : t("driveRouteRestoreAbove", { name: driveItemName(trashed) })}
				</Button>
				<Button
					variant="outline"
					onClick={onOpenTrash}
				>
					{t("driveRouteOpenTrash")}
				</Button>
			</div>
		</EmptyMessage>
	)
}
