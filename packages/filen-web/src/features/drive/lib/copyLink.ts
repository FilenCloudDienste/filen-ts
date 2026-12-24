import { toast } from "sonner"
import { resolveCopyLinkAction } from "@/features/drive/components/itemMenu.logic"
import { buildPublicLinkUrl } from "@/features/drive/components/linkDialog.logic"
import { driveItemLinkStatusQueryKey, fetchDriveItemLinkStatus, type DriveItemLinkStatus } from "@/features/drive/queries/drive"
import { type DriveItem } from "@/features/drive/lib/item"
import { queryClient } from "@/queries/client"
import { noDiskPersister } from "@/queries/persist"
import { queryNow } from "@/queries/queryNow"
import { copyTextLater } from "@/lib/copyText"
import { errorLabel } from "@/lib/i18n/errorLabel"

// How long a link status read or written here is trusted: no event says that a link expired, or was disabled or
// replaced on another device.
const LINK_STATUS_TRUST_MS = 60 * 1000

function isTrusted(status: DriveItemLinkStatus | null, updatedAt: number, now: number): boolean {
	const expiresAt = status?.status.expiresAt

	return now - updatedAt < LINK_STATUS_TRUST_MS && (expiresAt === undefined || Number(expiresAt) > now)
}

// Copy link, as the item menu entry and drive.copyLink run it: the existing public link's URL straight to the
// clipboard, or `openLinkDialog` when there is no link yet (or its URL can't be built). The link dialog's own cache
// entry (same query key) is reused while it is fresh enough to trust, else read again. A free-tier account can never
// have an existing link (public links are premium-only), so it degrades to the dialog, where the subscription gate
// lives (see linkDialog.tsx).
export async function copyItemLink(item: DriveItem, copiedMessage: string, openLinkDialog: () => void): Promise<void> {
	const queryKey = driveItemLinkStatusQueryKey(item.data.uuid)
	const state = queryClient.getQueryState<DriveItemLinkStatus | null>(queryKey)
	const cached = state?.data

	if (state === undefined || cached === undefined || !isTrusted(cached, state.dataUpdatedAt, Date.now())) {
		// The status comes from the worker, after the click's activation has ended in Safari: the write starts now, on a
		// promise of the URL. A failed status read says its error's label (copyTextLater), never an unhandled rejection.
		// Offline it fails rather than copy the link it no longer trusts, and a row another tab stored never answers it.
		const url = queryNow(
			{ queryKey, queryFn: () => fetchDriveItemLinkStatus(item), staleTime: 0, persister: noDiskPersister },
			{ useHeldOffline: false }
		).then(status => (status === null ? null : buildPublicLinkUrl(item, status)))

		await copyTextLater(url, { copied: copiedMessage, failed: openLinkDialog })

		return
	}

	const outcome = await resolveCopyLinkAction(item, cached, url => navigator.clipboard.writeText(url))

	if (outcome.action === "copied") {
		toast.success(copiedMessage)
		return
	}

	if (outcome.action === "clipboardError") {
		toast.error(errorLabel(outcome.error))
		return
	}

	openLinkDialog()
}
