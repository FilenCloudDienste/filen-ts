import { useTranslation } from "react-i18next"
import { HardDriveDownloadIcon } from "lucide-react"
import { cn } from "@filen/shared"

// The dot over a grid tile's thumbnail whose copy is on disk (driveTile.tsx, photoTile.tsx).
export function OfflineTileBadge({ className }: { className?: string }) {
	const { t } = useTranslation("drive")

	return (
		<div
			data-offline-badge=""
			title={t("driveAvailableOffline")}
			className={cn("flex size-6 items-center justify-center rounded-full bg-background/80 shadow-sm", className)}
		>
			<HardDriveDownloadIcon
				aria-hidden="true"
				className="size-3.5 text-muted-foreground"
			/>
			<span className="sr-only">{t("driveAvailableOffline")}</span>
		</div>
	)
}
