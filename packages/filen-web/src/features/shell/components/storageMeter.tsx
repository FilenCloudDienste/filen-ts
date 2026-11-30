import { useTranslation } from "react-i18next"
import { Link } from "@tanstack/react-router"
import { clampedRatio, formatBytes, storageUsageLevel, type StorageUsageLevel } from "@filen/shared"
import { useAccountQuery } from "@/queries/account"
import { Progress } from "@/components/ui/progress"
import { LoadingState } from "@/components/loadingState"

// ui/progress.tsx (registry-verbatim, never edited) renders one fixed indicator with no per-instance
// color prop — this arbitrary-descendant selector on the shared `data-slot` reaches through it from
// the outside, same idiom this app already uses for icon sizing (`[&_svg]:size-4`).
// Trailing `!` (Tailwind v4 important-modifier syntax, already used elsewhere in this codebase —
// see ui/select.tsx's `animate-none!`) so the override reliably beats ProgressIndicator's own
// `bg-primary`, which shares the same (0,1,0) class specificity and would otherwise depend on
// Tailwind's internal layer ordering instead of this component's actual intent.
const LEVEL_INDICATOR_CLASS: Record<StorageUsageLevel, string> = {
	ok: "",
	warn: "[&_[data-slot=progress-indicator]]:bg-yellow-500!",
	critical: "[&_[data-slot=progress-indicator]]:bg-destructive!"
}

// Fixed block height so the pending spinner, the error omission, and the resolved meter all occupy
// the same vertical space — the sidebar's bottom block never jumps as the account query settles.
const BLOCK_HEIGHT = "h-9"

// Sidebar bottom-block storage usage: a slim progress bar plus one caption line, read straight from
// the account query's UserInfo (storageUsed / maxStorage bigints — see queries/account.ts). Formatted
// with the shared byte formatter. Pending renders a same-height spinner; a first read that failed, or
// a zero-quota account, renders an empty same-height slot rather than a broken bar — no layout shift.
// The whole block links to the account settings' Storage group, the full breakdown.
export function StorageMeter() {
	const { t } = useTranslation("common")
	const accountQuery = useAccountQuery()

	return (
		<Link
			to="/settings/account"
			className="-m-1.5 block rounded-xl p-1.5 focus-ring transition-colors outline-none app-region-no-drag hover:bg-sidebar-accent/60"
		>
			<p className="mb-2 text-xs font-medium text-muted-foreground/80">{t("usage")}</p>
			{/* Cached data wins over a failed background refetch: the meter keeps its last known value. */}
			{accountQuery.data !== undefined ? (
				<StorageRow
					used={Number(accountQuery.data.storageUsed)}
					max={Number(accountQuery.data.maxStorage)}
				/>
			) : accountQuery.status === "error" ? (
				<div
					className={BLOCK_HEIGHT}
					aria-hidden="true"
				/>
			) : accountQuery.fetchStatus === "paused" ? (
				// The meter's own height: the full offline state would not fit the sidebar footer.
				<p className={`${BLOCK_HEIGHT} flex items-center text-xs text-muted-foreground`}>{t("unavailableOffline")}</p>
			) : (
				<LoadingState
					size="sm"
					className={BLOCK_HEIGHT}
				/>
			)}
		</Link>
	)
}

function StorageRow({ used, max }: { used: number; max: number }) {
	const { t } = useTranslation("common")
	const percent = clampedRatio(used, max, 100)

	return (
		<div className={BLOCK_HEIGHT}>
			<Progress
				value={percent}
				aria-label={t("storage")}
				className={LEVEL_INDICATOR_CLASS[storageUsageLevel(percent)]}
			/>
			<p className="mt-2 truncate text-xs text-sidebar-foreground/70">
				{t("storageUsage", { used: formatBytes(used), total: formatBytes(max) })}
			</p>
		</div>
	)
}
