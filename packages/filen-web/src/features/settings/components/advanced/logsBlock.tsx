import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { RotateCwIcon } from "lucide-react"
import { log, type LogEntry } from "@/lib/log"
import { collectLogs, formatLogEntry, logsExportFilename, logsExportText } from "@/features/settings/lib/logs"
import { buildLabel } from "@/lib/buildId"
import { sdkApi } from "@/lib/sdk/client"
import { storage } from "@/lib/storage/adapter"
import { downloadTextFile } from "@/features/settings/lib/downloadTextFile"
import { Button } from "@/components/ui/button"
import { SettingsBlock } from "@/features/settings/components/settingsLayout"
import { useVirtualList } from "@/lib/virtualList"
import { cn } from "@filen/shared"

// Renders this tab's ring merged with the SDK worker's, the db worker's and the service worker's (collectLogs, see
// features/settings/lib/logs.ts). The page's own entries show at once; the pull fills in the rest. No live
// subscription: the rings are plain arrays, not event sources, so "Refresh" pulls them again (each capped at
// LOG_RING_MAX entries).
function LogsBlock() {
	const { t } = useTranslation("settings")
	const [entries, setEntries] = useState(() => log.dump())
	// Only the latest pull lands: an earlier one answering late would show older entries.
	const pullRef = useRef(0)

	async function refresh(): Promise<LogEntry[]> {
		const pullId = ++pullRef.current
		const merged = await collectLogs(log.dump(), { sdk: sdkApi, storage })

		if (pullRef.current === pullId) {
			setEntries(merged)
		}

		return merged
	}

	useEffect(() => {
		void refresh()
	}, [])

	// Pulls afresh rather than reading `entries`, so a click before the mount pull lands still exports every realm.
	async function handleExport(): Promise<void> {
		const merged = await refresh()

		downloadTextFile(
			logsExportFilename(),
			logsExportText(merged, { build: buildLabel(), userAgent: navigator.userAgent, exportedAt: new Date() })
		)
		toast.success(t("settingsLogsExportSuccess"))
	}

	return (
		<SettingsBlock className="flex flex-col gap-3">
			{entries.length === 0 ? (
				<p className="text-sm text-muted-foreground">{t("settingsLogsEmpty")}</p>
			) : (
				<LogsList entries={entries} />
			)}
			<div className="flex justify-end gap-2">
				<Button
					type="button"
					variant="ghost"
					onClick={() => {
						void refresh()
					}}
				>
					<RotateCwIcon />
					{t("settingsLogsRefresh")}
				</Button>
				<Button
					type="button"
					variant="outline"
					disabled={entries.length === 0}
					onClick={() => {
						void handleExport()
					}}
				>
					{t("settingsLogsExport")}
				</Button>
			</div>
		</SettingsBlock>
	)
}

export { LogsBlock, LogsList }

// text-xs's line height: every entry is one truncated line.
const ROW_HEIGHT = 16
// The panel's vertical p-3, kept in the virtualizer's coordinates so the window lines up with what is drawn.
const PANEL_PADDING = 12
const OVERSCAN = 20

const LEVEL_CLASS: Record<string, string> = {
	debug: "text-muted-foreground",
	info: "text-foreground",
	warn: "text-warning-foreground",
	error: "text-destructive"
}

// Every realm's ring merged runs to a few thousand lines, drawn as a window over fixed-height rows.
function LogsList({ entries }: { entries: readonly LogEntry[] }) {
	const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null)
	const list = useVirtualList({
		count: entries.length,
		getScrollElement: () => scrollElement,
		estimateSize: () => ROW_HEIGHT,
		paddingStart: PANEL_PADDING,
		paddingEnd: PANEL_PADDING,
		overscan: OVERSCAN
	})

	return (
		<div
			ref={setScrollElement}
			className="max-h-72 scrollbar-gutter-stable overflow-y-auto rounded-2xl bg-muted/40 px-3 font-mono text-xs"
		>
			<div
				className="relative w-full"
				style={{ height: list.totalSize }}
			>
				{list.virtualItems.map(row => {
					const entry = entries[row.index]

					if (entry === undefined) {
						return null
					}

					return (
						<p
							key={row.key}
							className={cn("absolute top-0 left-0 w-full truncate", LEVEL_CLASS[entry.level] ?? "text-foreground")}
							style={{ height: ROW_HEIGHT, transform: `translateY(${String(row.start)}px)` }}
						>
							{formatLogEntry(entry)}
						</p>
					)
				})}
			</div>
		</div>
	)
}
