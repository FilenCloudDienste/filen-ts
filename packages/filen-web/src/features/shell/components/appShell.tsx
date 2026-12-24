import { useEffect, useState, type ComponentType } from "react"
import { useTranslation } from "react-i18next"
import { Outlet, useRouter, useRouterState } from "@tanstack/react-router"
import { IconRail } from "@/features/shell/components/iconRail"
import type { Options } from "react-hotkeys-hook"
import { cn } from "@filen/shared"
import { SidebarDrawer } from "@/features/shell/components/sidebarDrawer"
import { cyclePane, PANE_ATTRIBUTE } from "@/features/shell/lib/paneCycle"
import { IN_EDITORS_AND_FIELDS, OUTSIDE_OVERLAYS, shouldIgnoreEvent, useAction } from "@/lib/keymap/useAction"
import { isOverlayOpenBesides } from "@/lib/keymap/dialogGuard"
import { useIsNarrowViewport } from "@/features/shell/hooks/useIsNarrowViewport"
import { resolveSidebarKind, SIDEBAR_DRAWER_ID, SIDEBAR_LABEL_KEY, type SidebarKind } from "@/features/shell/lib/appShell.logic"
import { subscribeToLayoutBreakpoint } from "@/features/shell/lib/breakpoints"
import { SidebarPanelVisibilityProvider } from "@/features/shell/lib/sidebarPanelVisibility"
import { setSidebarHidden, useSidebarHidden } from "@/features/shell/lib/sidebarHidden"
import { WindowBarSlotContext } from "@/features/shell/lib/windowBarSlot"
import { SidePanelSlotContext } from "@/features/shell/lib/sidePanelSlot"
import { contentRoomRef } from "@/features/shell/lib/contentRoom"
import { DriveSidebar } from "@/features/shell/components/driveSidebar"
import { NotesSidebar } from "@/features/notes/components/notesSidebar"
import { ChatsSidebar } from "@/features/chats/components/chatsSidebar"
import { SettingsSidebar } from "@/features/settings/components/settingsSidebar"
import { ContactsSidebar } from "@/features/contacts/components/contactsSidebar"
import { PlaylistsSidebar } from "@/features/audio/components/playlistsSidebar"
import { VideosSidebar } from "@/features/videos/components/videosSidebar"
import { SyncSidebar } from "@/features/sync/components/syncSidebar"
import { MountsSidebar } from "@/features/mounts/components/mountsSidebar"
import { AccountReminders } from "@/features/shell/components/accountReminders"
import { CommandPaletteHost } from "@/features/palette/components/commandPalette"
import { useTransfersTitleProgress } from "@/features/transfers/hooks/useTransfersTitleProgress"
import { AnnouncementStrip } from "@/features/shell/components/announcementStrip"
import { TitleStrip } from "@/features/shell/components/titleStrip"
import { SyncHost } from "@/features/notes/components/syncHost"
import { ChatsSyncHost } from "@/features/chats/components/syncHost"
import { SocketHost } from "@/features/shell/components/socketHost"
import { AudioPlayerBar } from "@/features/audio/components/audioPlayerBar"
import { useDismissBootSplash } from "@/lib/bootSplash"
import { AssistantDrawer, AssistantSidePanel } from "@/features/assistant/components/assistantPanel"
import { useAssistantStore } from "@/features/assistant/store/useAssistantStore"
import { AssistantNavigationBridge } from "@/features/assistant/tools/navigationBridge"
import { AssistantHiddenSync } from "@/features/assistant/components/assistantHiddenSync"
import { useAssistantHidden } from "@/features/assistant/store/assistantHidden"
import { VideoReopenHost } from "@/features/preview/videoEdit/components/videoReopenHost"
import { DesktopHost } from "@/features/desktop/components/desktopHost"
import { ExplorerCommandHost } from "@/features/desktop/components/explorerCommandHost"
import { desktopBridge } from "@/lib/desktop"

const SIDEBAR_PANEL: Record<SidebarKind, ComponentType> = {
	chats: ChatsSidebar,
	notes: NotesSidebar,
	settings: SettingsSidebar,
	contacts: ContactsSidebar,
	playlists: PlaylistsSidebar,
	videos: VideosSidebar,
	sync: SyncSidebar,
	mounts: MountsSidebar,
	drive: DriveSidebar
}

// The content card and the side-panel slot report the room a side panel has beside the card (contentRoom.ts).
const measureMain = contentRoomRef("main")
const measureSlot = contentRoomRef("slot")

// The bridge never appears or disappears mid-session.
const IS_DESKTOP = desktopBridge() !== undefined

// An open dialog or menu owns the keyboard, except the narrow drawer the sidebar is shown in, which its own key closes.
function sidebarKeyIgnored(event: Parameters<typeof shouldIgnoreEvent>[0]): boolean {
	return shouldIgnoreEvent(event) || isOverlayOpenBesides(document.getElementById(SIDEBAR_DRAWER_ID))
}

// F6 moves focus out of a field or an editor too, as in every desktop app; an open dialog keeps it. The browser's own
// F6 (its address bar) gives way.
const PANE_KEYS: Options = { ...IN_EDITORS_AND_FIELDS, ...OUTSIDE_OVERLAYS, preventDefault: true }

// Padded canvas holding the shell zones: a bare icon rail sitting directly on the canvas, then floating
// rounded panels — the contextual module sidebar, the content card and, when open, the assistant panel on
// the right. Nothing touches a viewport edge; zones separate through the canvas gaps, each panel outlined by
// --shell-border. The sidebar is contextual per module (see resolveSidebarKind).
//
// Below the app's layout breakpoint the row cannot hold the sidebar at all, so the shell RELOCATES it
// into a left drawer reached from the rail's one trigger — collapsing chrome never means deleting it.
// The panel has exactly one mount either way: inline in the row at desktop widths, inside the drawer
// portal below them.
//
// The title-bar band (TitleStrip) sits ABOVE the padded row. It has a height only where the desktop shell's
// window-controls overlay (Windows, Linux) defines titlebar-area-height, and is 0 in a browser, on macOS and in
// fullscreen, so the row gets `min-h-0 flex-1`. The row's top padding is --shell-row-pad-top (index.css): the band
// already separates it from the window edge, so it is 0 under the band.
export function AppShell() {
	// The sidebar panel is contextual: /chats* gets the ChatsSidebar, /notes* the NotesSidebar,
	// /settings* the SettingsSidebar, /contacts the ContactsSidebar, /playlists the PlaylistsSidebar,
	// /videos* the VideosSidebar, /sync* the SyncSidebar, /mounts* the MountsSidebar, everything else the
	// DriveSidebar. All nine share the same panel styling (rounded-xl, --shell-border outline); drive, notes,
	// chats, playlists, videos, sync and mounts are user-resizable (useResizableSidebar) and render a trailing
	// drag-handle sibling — settings and contacts stay fixed at w-52.
	const { t } = useTranslation("common")
	const router = useRouter()
	const pathname = useRouterState({ select: state => state.location.pathname })
	const sidebarKind = resolveSidebarKind(pathname)
	const Panel = SIDEBAR_PANEL[sidebarKind]
	const narrow = useIsNarrowViewport()
	const [sidebarOpen, setSidebarOpen] = useState(false)
	// At desktop widths `app.toggleSidebar` hides the panel; it stays mounted (search text, selection, scroll). Kept on
	// this device and read at boot (sidebarHidden.ts), so the row is laid out as it was left from the first render.
	const sidebarHidden = useSidebarHidden()
	const assistantPanelOpen = useAssistantStore(state => state.panelOpen)
	const assistantDrawerOpen = useAssistantStore(state => state.drawerOpen)
	// An open preview shows the panel in its own dialog (PreviewAssistantPane); the shell's is never mounted
	// beside it.
	const assistantInPreview = useAssistantStore(state => state.previewHosted)
	// Hidden in Settings > Assistant: no panel, drawer or navigation tools.
	const assistantHidden = useAssistantHidden()
	const [windowBarSlot, setWindowBarSlot] = useState<HTMLDivElement | null>(null)
	const [sidePanelSlot, setSidePanelSlot] = useState<HTMLDivElement | null>(null)

	function attachSidePanelSlot(element: HTMLDivElement | null): (() => void) | undefined {
		setSidePanelSlot(element)

		return measureSlot(element)
	}

	useDismissBootSplash()
	useTransfersTitleProgress()

	// The panel is mounted either way (inline in the row, or inside the closed drawer behind display:none),
	// so the panels themselves cannot tell whether anyone can see them — this is the shell's answer to
	// that, and it is what keeps a hidden panel's document-level shortcuts from acting on it.
	const sidebar = (
		<SidebarPanelVisibilityProvider visible={narrow ? sidebarOpen : !sidebarHidden}>
			<Panel />
		</SidebarPanelVisibilityProvider>
	)

	// The drawer below the breakpoint, the inline panel above it. Focus inside a panel being hidden moves on to the
	// content first, so it is never left on nothing.
	useAction(
		"app.toggleSidebar",
		() => {
			if (narrow) {
				setSidebarOpen(open => !open)

				return
			}

			if (!sidebarHidden && document.activeElement?.closest(`[${PANE_ATTRIBUTE}="sidebar"]`)) {
				cyclePane(1)
			}

			setSidebarHidden(!sidebarHidden)
		},
		{ ignoreEventWhen: sidebarKeyIgnored },
		[narrow, sidebarHidden]
	)
	useAction(
		"app.nextPane",
		() => {
			cyclePane(1)
		},
		PANE_KEYS
	)
	useAction(
		"app.previousPane",
		() => {
			cyclePane(-1)
		},
		PANE_KEYS
	)

	// The drawers must survive neither a navigation (one would cover the result it just navigated to,
	// including a route the assistant opened) nor a trip across the layout breakpoint: `open` is gated on
	// `narrow`, but the state behind it is not, so a stale `true` sits invisible at desktop widths and
	// re-opens the drawer by itself the moment the window narrows again. Both signals are read as external
	// subscriptions rather than by diffing state in an effect body.
	useEffect(() => {
		function close(): void {
			setSidebarOpen(false)

			if (useAssistantStore.getState().drawerOpen) {
				useAssistantStore.getState().setDrawerOpen(false)
			}
		}

		// Every navigation starts a load: a push, a replace, back/forward (the mounted router loads on each history
		// event) and also one to the location already open, which never reaches history, so picking the open chat, note
		// or settings page closes the drawer too. A click a row takes as a selection navigates nowhere and keeps it
		// open. Closing an already-closed drawer (the loads during boot) is a no-op.
		const unsubscribeLoad = router.subscribe("onBeforeLoad", close)
		const unsubscribeViewport = subscribeToLayoutBreakpoint(close)

		return () => {
			unsubscribeLoad()
			unsubscribeViewport()
		}
	}, [router])

	return (
		<div
			// Fills the window: the document itself never scrolls (index.css).
			data-window-shell=""
			className="flex h-svh w-full flex-col overflow-hidden bg-canvas text-foreground"
		>
			<AccountReminders />
			{/* Mod+K's command palette over the whole signed-in app. */}
			<CommandPaletteHost />
			{/* Notes sync outbox driver — mounted once in the authed shell so a pending edit flushes even
			    while the user is on drive, not scoped to the notes route. Renders nothing. */}
			<SyncHost />
			{/* Chat send outbox driver — same rationale as the notes SyncHost above: mounted once so a
			    pending chat send flushes even off the chats route. Renders nothing. */}
			<ChatsSyncHost />
			{/* Realtime socket bridge — one subscription for the whole authed session; registers every
			    domain's socket handlers (see socketHost.tsx). Renders nothing. */}
			<SocketHost />
			{/* Follows the synced Hide Assistant setting. Renders nothing. */}
			<AssistantHiddenSync />
			{/* The assistant's navigation tools act through the router from here, whether or not the panel is
			    open. Renders nothing. */}
			{assistantHidden ? null : <AssistantNavigationBridge />}
			{/* A video whose save failed in the background opens in the editor again here. */}
			<VideoReopenHost />
			{IS_DESKTOP ? <DesktopHost /> : null}
			{/* Windows: File Explorer's link and version commands open their dialogs here. */}
			{IS_DESKTOP ? <ExplorerCommandHost /> : null}
			<TitleStrip />
			{/* Maintenance notice or service announcement from the remote config; nothing when there is neither. */}
			<AnnouncementStrip />
			{/* A sibling of the row, never its wrapper (see sidebarDrawer.tsx); the panel goes to exactly one
			    of the two slots. */}
			<SidebarDrawer
				open={narrow && sidebarOpen}
				narrow={narrow}
				label={t(SIDEBAR_LABEL_KEY[sidebarKind])}
				panel={sidebar}
				onOpenChange={setSidebarOpen}
			/>
			{assistantInPreview || assistantHidden ? null : (
				<AssistantDrawer
					open={narrow && assistantDrawerOpen}
					narrow={narrow}
				/>
			)}
			<div className="relative flex min-h-0 flex-1 gap-2 overflow-hidden p-2 pt-(--shell-row-pad-top) app-region-drag">
				<WindowBarSlotContext value={windowBarSlot}>
					<SidePanelSlotContext value={sidePanelSlot}>
						<IconRail />
						{/* Positioning context for the sidebar's drag handle, which sits absolutely in the gap-2
					    after the panel (see sidebarResizeHandle.tsx) — an in-flow handle would add a second
					    gap and make the sidebar-to-main spacing wider than the row's padding. */}
						{narrow ? null : (
							<div
								data-shell-pane="sidebar"
								className={cn("relative flex shrink-0", sidebarHidden && "hidden")}
							>
								{sidebar}
							</div>
						)}
						<main
							ref={measureMain}
							data-shell-pane="main"
							className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-shell-border bg-card shadow-sm app-region-pane"
						>
							<Outlet />
						</main>
						{/* A route's own side panel (the chat info or note participants panel) is portalled here, between the content card and the
					    assistant. Out of the layout while empty, so it adds no gap and F6 skips it. It and the card are
					    measured: the panel shows here only while the card keeps its minimum beside it (sidePanelLayout.ts). */}
						<div
							ref={attachSidePanelSlot}
							data-shell-pane="details"
							className="flex shrink-0 empty:hidden"
						/>
						{/* The assistant panel mirrors the sidebar slot on the right: the wrapper positions its
					    leading-edge drag handle in the gap before it. Below the breakpoint it lives in its drawer. */}
						{narrow || !assistantPanelOpen || assistantInPreview || assistantHidden ? null : (
							<div
								data-shell-pane="assistant"
								className="relative flex shrink-0"
							>
								<AssistantSidePanel />
							</div>
						)}
					</SidePanelSlotContext>
				</WindowBarSlotContext>
				{/* Zero height, so it builds no drag region of its own and blocks nothing: a bar portalled in grows
				    upwards from it (useWindowBarSlot). */}
				<div
					ref={setWindowBarSlot}
					className="pointer-events-none absolute inset-x-6 bottom-6 z-10 flex h-0 items-end justify-center"
				/>
			</div>
			{/* Persistent audio player — docked at the bottom of the authed shell, below the module row, the
			    same shell-level docking the transfers rail established. Renders null until a queue exists;
			    since AppShell is the authed layout (public-link routes have their own tree), the player is
			    inherently authed-only. */}
			<AudioPlayerBar />
		</div>
	)
}
