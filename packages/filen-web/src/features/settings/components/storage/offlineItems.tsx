import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { formatBytes } from "@filen/shared"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { ConfirmDialog } from "@/components/dialogs/confirmDialog"
import { SettingsBlock, SettingsGroup, SettingsRow } from "@/features/settings/components/settingsLayout"
import { useOfflineStatus } from "@/features/offline/lib/offlineStore"
import { removeAllOffline } from "@/features/offline/lib/offlineActions"
import { isDesktopApp } from "@/lib/desktop"

// The desktop app's offline items as their own group: what the store holds on this device, and Remove all. Its own
// group, never a cache row: Clear all leaves the offline items alone. Nothing in a browser.
function OfflineItems() {
	const { t } = useTranslation(["settings", "common"])
	const status = useOfflineStatus()
	const [confirm, setConfirm] = useState(false)
	const [running, setRunning] = useState(false)
	const mounted = useRef(false)
	const removed = useRef(false)
	const totalRef = useRef<HTMLSpanElement>(null)

	useEffect(() => {
		mounted.current = true

		return () => {
			mounted.current = false
		}
	}, [])

	if (!isDesktopApp()) {
		return null
	}

	function start(): void {
		setRunning(true)
		// Failures are toasted by the action; the dialog closes either way.
		void removeAllOffline().finally(() => {
			if (!mounted.current) {
				return
			}

			removed.current = true
			setRunning(false)
			setConfirm(false)
		})
	}

	// After a removal the trigger is disabled (nothing left): focus lands on the total, which reads what is left.
	function focusAfterClose(): HTMLElement | true {
		if (!removed.current) {
			return true
		}

		removed.current = false

		return totalRef.current ?? true
	}

	return (
		<>
			<SettingsGroup
				title={t("storageOfflineTitle")}
				helpId="offlineItems"
				description={t("storageOfflineDescription")}
			>
				<SettingsRow label={t("storageOfflineStored")}>
					{status === null ? (
						<Skeleton className="h-4 w-24" />
					) : (
						<span
							ref={totalRef}
							tabIndex={-1}
							className="rounded-sm text-sm text-muted-foreground tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring"
						>
							{t("storageOfflineTotal", { count: status.items, size: formatBytes(status.totalBytes) })}
						</span>
					)}
				</SettingsRow>
				<SettingsBlock className="flex justify-end">
					<Button
						variant="outline"
						disabled={running || status === null || status.items === 0}
						onClick={() => {
							setConfirm(true)
						}}
					>
						{t("storageOfflineRemoveAll")}
					</Button>
				</SettingsBlock>
			</SettingsGroup>
			<ConfirmDialog
				open={confirm}
				pending={running}
				title={t("storageOfflineRemoveAllTitle")}
				body={t("storageOfflineRemoveAllBody")}
				confirmLabel={t("storageRemove")}
				cancelLabel={t("common:cancel")}
				destructive
				finalFocus={focusAfterClose}
				onOpenChange={next => {
					if (!next) {
						setConfirm(false)
					}
				}}
				onConfirm={start}
			/>
		</>
	)
}

export { OfflineItems }
