import type { FetchStatus } from "@tanstack/react-query"
import { useTranslation } from "react-i18next"
import { WifiOffIcon } from "lucide-react"
import { EmptyMessage } from "@/components/emptyMessage"
import { LoadingState } from "@/components/loadingState"

// The pending branch of a query with no data. A query paused while offline never resolves until the
// connection returns, so it shows why instead of spinning.
export function PendingState({
	fetchStatus,
	size,
	className
}: {
	fetchStatus: FetchStatus
	size: "sm" | "md" | "lg"
	className?: string | undefined
}) {
	const { t } = useTranslation("common")

	if (fetchStatus === "paused") {
		return (
			<EmptyMessage
				icon={WifiOffIcon}
				title={t("unavailableOffline")}
				description={t("unavailableOfflineDescription")}
				className={className}
			/>
		)
	}

	return (
		<LoadingState
			size={size}
			className={className}
		/>
	)
}
