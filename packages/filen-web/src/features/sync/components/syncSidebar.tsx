import { useTranslation } from "react-i18next"
import { useNavigate, useRouterState } from "@tanstack/react-router"
import { FolderSyncIcon, PlusIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { TooltipIconButton } from "@/components/ui/tooltipIconButton"
import { Kbd } from "@/lib/keymap/kbd"
import { LoadingState } from "@/components/loadingState"
import { SidebarNotice } from "@/components/sidebarNotice"
import { ResizableSidebarPanel } from "@/features/shell/components/sidebarPanel"
import { log } from "@/lib/log"
import { pairIdFromPath } from "@/features/sync/lib/route"
import { openAddPair, syncApi, useSyncHost, useSyncImportNote, useSyncPairIds } from "@/features/sync/lib/syncStore"
import { hostBanner } from "@/features/desktop/lib/hostBanner.logic"
import { SyncPairRow } from "@/features/sync/components/syncPairRow"
import { DesktopCallout } from "@/features/desktop/components/desktopCallout"
import { OUTSIDE_OVERLAYS, useAction } from "@/lib/keymap/useAction"
import { steppedItem } from "@/features/settings/lib/stepped.logic"

// What the native sync host is doing when that is worth telling: starting, restarting, or failed with a retry.
function HostBanner() {
	const { t } = useTranslation("sync")
	const host = useSyncHost()
	const banner = host === null ? null : hostBanner(host)

	if (banner === null) {
		return null
	}

	return (
		<DesktopCallout
			tone={banner.tone}
			className="app-region-no-drag"
			action={
				banner.retry ? (
					<Button
						variant="outline"
						size="xs"
						onClick={() => {
							syncApi().retryHost()
						}}
					>
						{t("hostRetry")}
					</Button>
				) : undefined
			}
		>
			{t(banner.key)}
		</DesktopCallout>
	)
}

// What the previous version's pairs lost on the way, told until dismissed for good.
function ImportNote() {
	const { t } = useTranslation("sync")
	const note = useSyncImportNote()

	if (note === null) {
		return null
	}

	return (
		<DesktopCallout
			tone="info"
			className="app-region-no-drag"
			action={
				<Button
					variant="outline"
					size="xs"
					onClick={() => {
						syncApi()
							.dismissImportNote()
							.catch((error: unknown) => {
								log.warn("sync", "import note could not be dismissed", error)
							})
					}}
				>
					{t("syncNoticeDismiss")}
				</Button>
			}
		>
			{note.dropped > 0 ? <p>{t("importNoteDropped", { count: note.dropped })}</p> : null}
			{note.merged > 0 ? <p>{t("importNoteMerged", { count: note.merged })}</p> : null}
		</DesktopCallout>
	)
}

// The Sync section's contextual sidebar: the host's state over the list of pairs, and the add-pair entry point.
export function SyncSidebar() {
	const { t } = useTranslation(["sync", "common"])
	const pairIds = useSyncPairIds()
	const selectedId = useRouterState({ select: state => pairIdFromPath(state.location.pathname) })
	const navigate = useNavigate()

	function step(direction: 1 | -1): void {
		const pairId = pairIds === null ? null : steppedItem(pairIds, selectedId, direction)

		if (pairId !== null) {
			void navigate({ to: "/sync/$pairId", params: { pairId } })
		}
	}

	// Defs in features/sync/lib/keymap.ts. The page under a dialog or menu stands down, a text field keeps its own
	// keys, and the add-pair dialog the key opens is the button's.
	useAction("sync.addPair", openAddPair, OUTSIDE_OVERLAYS)

	useAction(
		"sync.previousPair",
		event => {
			event.preventDefault()
			step(-1)
		},
		OUTSIDE_OVERLAYS,
		[pairIds, selectedId]
	)

	useAction(
		"sync.nextPair",
		event => {
			event.preventDefault()
			step(1)
		},
		OUTSIDE_OVERLAYS,
		[pairIds, selectedId]
	)

	return (
		<ResizableSidebarPanel
			module="sync"
			resizeLabel={t("syncSidebarResize")}
		>
			<div className="flex flex-col gap-2 p-3">
				<div className="flex items-center justify-between gap-2">
					<h2 className="truncate px-1 text-[15px] font-medium">{t("common:moduleSync")}</h2>
					<TooltipIconButton
						label={t("syncAddPair")}
						shortcut={<Kbd action="sync.addPair" />}
						className="app-region-no-drag"
						onClick={openAddPair}
					>
						<PlusIcon />
					</TooltipIconButton>
				</div>
				<HostBanner />
				<ImportNote />
			</div>
			<div className="flex min-h-0 flex-1 scrollbar-gutter-stable flex-col overflow-y-auto px-1.5 pb-3 app-region-pane">
				{pairIds === null ? (
					<LoadingState size="md" />
				) : pairIds.length === 0 ? (
					<SidebarNotice
						icon={<FolderSyncIcon />}
						title={t("syncEmptyTitle")}
						description={t("syncEmptyDescription")}
						action={
							<Button
								variant="outline"
								size="sm"
								className="mt-1 app-region-no-drag"
								onClick={openAddPair}
							>
								<PlusIcon />
								{t("syncAddPair")}
							</Button>
						}
					/>
				) : (
					<ul
						aria-label={t("syncListLabel")}
						className="flex flex-col gap-0.5"
					>
						{pairIds.map(pairId => (
							<SyncPairRow
								key={pairId}
								pairId={pairId}
								selected={pairId === selectedId}
							/>
						))}
					</ul>
				)}
			</div>
		</ResizableSidebarPanel>
	)
}
