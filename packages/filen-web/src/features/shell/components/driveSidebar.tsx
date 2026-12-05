import { type ComponentType, useState } from "react"
import { useTranslation } from "react-i18next"
import { Link, useNavigate, useRouterState } from "@tanstack/react-router"
import { FolderClosedIcon, ClockIcon, StarIcon, Trash2Icon, UsersIcon, Share2Icon, Link2Icon, HardDriveDownloadIcon } from "lucide-react"
import { cn } from "@filen/shared"
import { isDesktopApp } from "@/lib/desktop"
import { useOfflineStatus } from "@/features/offline/lib/offlineStore"
import { type DriveRouteId, splatToUuids } from "@/features/drive/lib/navigate"
import { isDriveListingCurrent } from "@/features/drive/queries/drive"
import { isTreeNodeOpen, TREE_ROOT_KEY, useDirectoryTreeStore } from "@/features/drive/store/useDirectoryTreeStore"
import { DirectoryTree, DirectoryTreeChevron, type DirectoryTreeContext } from "@/features/drive/components/directoryTree"
import { DirectoryTreeMenu } from "@/features/drive/components/directoryTreeMenu"
import { dropHighlightClass, useDriveDropTarget } from "@/features/drive/hooks/useDriveDropTarget"
import { TREE_EXPAND_SPRING } from "@/features/drive/lib/springLoad"
import { StorageMeter } from "@/features/shell/components/storageMeter"
import { ResizableSidebarPanel } from "@/features/shell/components/sidebarPanel"
import { GROUP_HEADER_CLASS, SIDEBAR_NAV_ITEM_CLASS } from "@/features/shell/lib/sidebarNavItem"
import { pathIsUnder } from "@/features/shell/lib/appShell.logic"
import { Separator } from "@/components/ui/separator"

type IconType = ComponentType<{ className?: string }>

// The flat listing surfaces, whose routes take no params — they ride NavItem's plain `to`. The splat
// surfaces (the two shared roots) each take a required `_splat` param, so they can't share this
// param-less union and render through SplatNavItem instead (see DriveRouteId). `/links` is flat too
// (listLinkedItems has no nested path of its own), so it joins this union rather than SplatNavItem's, and so does the
// desktop app's `/offline` (its root; its directories nest below).
type DriveSidebarRoute = "/recents" | "/favorites" | "/trash" | "/links" | "/offline"

// One entry per virtual-root row: a flat route (plain `to`) or a splat route (`splatTo`, rendered at its
// root) — discriminated structurally so the whole IA stays one ordered declarative list. `count`: a figure needing the
// user's attention (failed offline items), shown only above zero; its label says what it counts to a screen reader.
type DriveSidebarItem =
	| { id: string; label: string; icon: IconType; to: DriveSidebarRoute; count?: { value: number; label: string } }
	| { id: string; label: string; icon: IconType; splatTo: DriveRouteId }

// TanStack Router stamps `data-status="active"` and `aria-current="page"` on the `<Link>` automatically
// whenever the current location matches.
function NavItem({
	icon: Icon,
	label,
	to,
	count
}: {
	icon: IconType
	label: string
	to: DriveSidebarRoute
	count?: { value: number; label: string } | undefined
}) {
	return (
		<Link
			to={to}
			className={SIDEBAR_NAV_ITEM_CLASS}
		>
			<Icon className="text-muted-foreground group-data-[status=active]:text-primary" />
			<span className="truncate">{label}</span>
			{count === undefined || count.value <= 0 ? null : (
				<span className="ml-auto shrink-0 rounded-full bg-destructive/10 px-1.5 text-xs font-medium text-destructive tabular-nums">
					<span aria-hidden="true">{count.value}</span>
					<span className="sr-only">{count.label}</span>
				</span>
			)}
		</Link>
	)
}

// A splat route always linked at its own root (empty splat). Same active-styling contract as NavItem —
// TanStack stamps `data-status="active"` for any nested path under the route (a plain pathname-prefix
// match, so "/shared-in" stays highlighted for any "/shared-in/…" descent).
function SplatNavItem({ icon: Icon, label, to }: { icon: IconType; label: string; to: DriveRouteId }) {
	return (
		<Link
			to={to}
			params={{ _splat: "" }}
			className={SIDEBAR_NAV_ITEM_CLASS}
		>
			<Icon className="text-muted-foreground group-data-[status=active]:text-primary" />
			<span className="truncate">{label}</span>
		</Link>
	)
}

// The Cloud Drive root row: a chevron disclosing the whole tree, plus a real `<Link>` navigating to
// the drive root (a Link, not a button, so it keeps TanStack's automatic active status and stays the
// sidebar's stable "Cloud Drive" landmark link). Its own open flag rides TREE_ROOT_KEY.
function CloudDriveRoot({ label, open, loading, onToggle }: { label: string; open: boolean; loading: boolean; onToggle: () => void }) {
	// The drive root as a drag-to-move drop target (empty ancestry). A collapsed root springs open
	// (expands) on a short rest, same as any node below it.
	const drop = useDriveDropTarget({
		targetUuid: null,
		targetAncestry: [],
		targetName: label,
		spring: open ? undefined : { timing: TREE_EXPAND_SPRING, open: onToggle },
		acceptFiles: true
	})

	return (
		<div
			// The root's chain is empty — see directoryTreeMenu.tsx.
			data-tree-path=""
			ref={element => {
				drop.attach(element)
			}}
			{...drop.handlers}
			className={cn(
				"group flex h-8 items-center gap-1 rounded-xl pr-1 transition-colors app-region-no-drag hover:bg-sidebar-accent/60 data-menu-open:bg-sidebar-accent/60",
				dropHighlightClass(drop)
			)}
		>
			<DirectoryTreeChevron
				name={label}
				open={open}
				loading={loading}
				onToggle={onToggle}
				className="ml-2"
			/>
			<Link
				to="/drive/$"
				params={{ _splat: "" }}
				className="group/link flex min-w-0 flex-1 items-center gap-2 rounded-lg py-1 text-left text-sm text-sidebar-foreground/80 focus-ring transition-colors outline-none data-[status=active]:font-medium data-[status=active]:text-sidebar-accent-foreground [&_svg]:size-4 [&_svg]:shrink-0"
			>
				<FolderClosedIcon className="text-muted-foreground group-data-[status=active]/link:text-primary" />
				<span className="truncate">{label}</span>
			</Link>
		</div>
	)
}

// Shared so the tree context keeps its identity across non-drive navigations.
const NO_ACTIVE_PATH: string[] = []

export function DriveSidebar() {
	const { t } = useTranslation(["drive", "common"])
	const navigate = useNavigate()

	// The current location drives the tree's active-branch highlight. The drive route is a "/drive/$"
	// splat, so its pathname is "/drive" at the root and "/drive/<a>/<b>" nested; strip the prefix back
	// to the raw splat and split into its uuid chain. Any non-drive route highlights nothing.
	const pathname = useRouterState({ select: state => state.location.pathname })
	const onDrive = pathIsUnder(pathname, "/drive")
	const activePath = onDrive ? splatToUuids(pathname.replace(/^\/drive\/?/, "")) : NO_ACTIVE_PATH

	const openMap = useDirectoryTreeStore(state => state.open)
	const toggle = useDirectoryTreeStore(state => state.toggle)
	const reconcileLevel = useDirectoryTreeStore(state => state.reconcileLevel)
	const rootOpen = isTreeNodeOpen(openMap, TREE_ROOT_KEY)
	const [rootPending, setRootPending] = useState(false)
	// The tree's virtualizer windows its rows against this scroll area.
	const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null)
	// The desktop app's offline store; null in a browser and until its first snapshot.
	const offlineStatus = useOfflineStatus()

	function navigateTo(path: string[]): void {
		void navigate({ to: "/drive/$", params: { _splat: path.join("/") } })
	}

	const tree: DirectoryTreeContext = {
		activePath,
		isOpen: uuid => isTreeNodeOpen(openMap, uuid),
		onToggle: (uuid, parentUuid) => {
			toggle(uuid, parentUuid ?? TREE_ROOT_KEY)
		},
		// Only rows read this session under the live socket prune: a disk-restored or otherwise stale listing
		// may lack a directory opened since, and its refetch reports the level again.
		onLevelLoaded: (parentUuid, childUuids) => {
			if (isDriveListingCurrent(parentUuid)) {
				reconcileLevel(parentUuid ?? TREE_ROOT_KEY, childUuids)
			}
		},
		onNavigate: navigateTo
	}

	// Virtual roots in two groups, each under a muted header. Built inside the component rather than as
	// module-level constants: labels span two namespaces (the drive listing surface plus the
	// still-common sharing/link destinations), so each needs its own resolved `t()` call.
	const otherItems: DriveSidebarItem[] = [
		{ id: "recents", label: t("driveRecents"), icon: ClockIcon, to: "/recents" },
		{ id: "favorites", label: t("driveFavorites"), icon: StarIcon, to: "/favorites" },
		...(isDesktopApp()
			? [
					{
						id: "offline",
						label: t("driveOffline"),
						icon: HardDriveDownloadIcon,
						to: "/offline" as const,
						count: {
							value: offlineStatus?.errors ?? 0,
							label: t("driveOfflineFailedCount", { count: offlineStatus?.errors ?? 0 })
						}
					}
				]
			: []),
		{ id: "trash", label: t("driveTrash"), icon: Trash2Icon, to: "/trash" }
	]
	const sharedItems: DriveSidebarItem[] = [
		{ id: "sharedIn", label: t("common:driveSharedIn"), icon: UsersIcon, splatTo: "/shared-in/$" },
		{ id: "sharedOut", label: t("common:driveSharedOut"), icon: Share2Icon, splatTo: "/shared-out/$" },
		{ id: "links", label: t("common:driveLinks"), icon: Link2Icon, to: "/links" }
	]

	function renderItem(item: DriveSidebarItem) {
		return "splatTo" in item ? (
			<SplatNavItem
				key={item.id}
				icon={item.icon}
				label={item.label}
				to={item.splatTo}
			/>
		) : (
			<NavItem
				key={item.id}
				icon={item.icon}
				label={item.label}
				to={item.to}
				count={item.count}
			/>
		)
	}

	return (
		<ResizableSidebarPanel
			module="drive"
			resizeLabel={t("driveSidebarResize")}
		>
			{/* Pinned outside the scroll area. Inside that flex column its `truncate` (overflow: hidden)
				    zeroes its automatic minimum height, so an overflowing tree squeezes it and the first row
				    paints over its text. */}
			<h2 className="shrink-0 truncate px-5.5 pt-4 pb-1.5 text-[15px] font-medium">{t("driveMyDrive")}</h2>
			{/* pt-1 keeps the first row's focus ring clear of the scroll area's clipping edge. A stable gutter:
				    a scrollbar coming and going as levels open would reflow every row. */}
			<div
				ref={setScrollElement}
				// A drag of drive items resting near its edge scrolls the tree (pointerDrag.ts).
				data-filen-drag-scroll=""
				className="flex min-h-0 flex-1 scrollbar-gutter-stable flex-col overflow-y-auto px-3 pt-1 pb-3 app-region-pane"
			>
				{/* The Cloud Drive row (a link, the sidebar's stable landmark for the drive root, with its own disclosure
					button) and below it the ARIA tree of its directories (directoryTree.tsx), one menu for both. */}
				<DirectoryTreeMenu
					onNavigate={navigateTo}
					render={
						<div
							aria-busy={rootPending || undefined}
							className="flex flex-col gap-0.5"
						>
							<CloudDriveRoot
								label={t("driveMyDrive")}
								open={rootOpen}
								loading={rootPending}
								onToggle={() => {
									toggle(TREE_ROOT_KEY, TREE_ROOT_KEY)
								}}
							/>
							{rootOpen ? (
								<DirectoryTree
									tree={tree}
									scrollElement={scrollElement}
									onPendingChange={setRootPending}
								/>
							) : null}
						</div>
					}
				/>
				<p className={GROUP_HEADER_CLASS}>{t("driveGroupOther")}</p>
				<div className="flex flex-col gap-0.5">{otherItems.map(renderItem)}</div>
				<p className={GROUP_HEADER_CLASS}>{t("driveGroupShared")}</p>
				<div className="flex flex-col gap-0.5">{sharedItems.map(renderItem)}</div>
			</div>
			{/* Bottom block: storage-usage meter below a tonal-only separator (no hard rule) that runs the panel's full
				    width, meeting its border. */}
			<Separator className="shrink-0 bg-border/50" />
			<div className="shrink-0 px-3 pt-3 pb-3">
				<StorageMeter />
			</div>
		</ResizableSidebarPanel>
	)
}
