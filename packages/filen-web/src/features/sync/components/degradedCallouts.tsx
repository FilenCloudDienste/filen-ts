import { useTranslation } from "react-i18next"
import type { DesktopSyncPair } from "@filen/shared/desktop"
import { DesktopCallout } from "@/features/desktop/components/desktopCallout"

// A watcher that no longer hears every change: what that means, and under it the system's own reason, selectable so it
// can be copied into a report.
export function DegradedCallouts({ degraded }: { degraded: DesktopSyncPair["degraded"] }) {
	const { t } = useTranslation("sync")

	return (
		<>
			{degraded.local === null ? null : (
				<DesktopCallout tone="info">
					<p>{t("detailDegradedLocal")}</p>
					<p className="mt-1 text-xs wrap-anywhere text-muted-foreground select-text">{degraded.local}</p>
				</DesktopCallout>
			)}
			{degraded.remote === null ? null : (
				<DesktopCallout tone="info">
					<p>{t("detailDegradedRemote")}</p>
					<p className="mt-1 text-xs wrap-anywhere text-muted-foreground select-text">{degraded.remote}</p>
				</DesktopCallout>
			)}
		</>
	)
}
