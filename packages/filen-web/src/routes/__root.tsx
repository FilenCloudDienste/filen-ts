import { useEffect } from "react"
import { createRootRoute, HeadContent, Outlet, useNavigate, useRouterState } from "@tanstack/react-router"
import { QueryClientProvider } from "@tanstack/react-query"
import { queryClient } from "@/queries/client"
import { ThemeProvider } from "@/providers/themeProvider"
import { TooltipProvider } from "@/components/ui/tooltip"
import { Toaster } from "@/components/ui/sonner"
import { onAuthBroadcast } from "@/lib/sdk/session"
import { sdkApi } from "@/lib/sdk/client"
import { i18n } from "@/lib/i18n"
import { registerSW } from "@/lib/sw/register"
import { showUpdateDeferredToast, showUpdateReadyToast } from "@/lib/appUpdate"
import { useBootStore } from "@/stores/boot"
import { BootScreen } from "@/features/shell/components/bootScreen"
import { useBootSplashShown } from "@/lib/bootSplash"
import { BootErrorScreen } from "@/features/shell/components/bootErrorScreen"
import { SessionUnreadableScreen } from "@/features/shell/components/sessionUnreadableScreen"
import { OfflineIndicator } from "@/features/shell/components/offlineIndicator"
import { TransfersUnloadGuard } from "@/features/shell/components/transfersUnloadGuard"
import { ActivityDetailsDialog } from "@/lib/activity/activityDetailsDialog"
import { DriveJobCancelDialog } from "@/features/transfers/components/driveJobCancelDialog"
import { ExtractPasswordDialog } from "@/features/transfers/components/extractPasswordDialog"
import { DownloadAsPasswordDialog } from "@/features/drive/components/downloadAsPasswordDialog"
import { PdfProtectionDialog } from "@/features/office/components/pdfProtectionDialog"
import { DotFilenGuardDialog } from "@/features/drive/components/dotFilenConfirmDialog"
import { NameConflictDialog } from "@/features/drive/components/nameConflictDialog"
import { JobReportDialog } from "@/features/transfers/components/jobReportDialog"
import { allowNextUnload } from "@/lib/unloadGuard"
import { wipeSwClient } from "@/features/drive/lib/saveDownload"
import { onLoginBroadcast, onLogoutBroadcast } from "@/features/shell/lib/logoutBroadcast"
import { onCachesClearedElsewhere } from "@/features/settings/lib/cacheReload"
import { guardStrayDrops } from "@/lib/dropGuard"
import { titleMeta } from "@/lib/head/routeHead"
import { SignOutOverlay } from "@/features/shell/components/signOutOverlay"
import { DesktopLockGate } from "@/features/desktop/components/desktopLock"
import { DesktopWindowKeys } from "@/features/desktop/components/desktopWindowKeys"
import { ShortcutsHost } from "@/lib/keymap/shortcutsHost"
import { AnalyticsConsentPrompt } from "@/features/shell/components/analyticsConsentPrompt"
import { desktopBridge } from "@/lib/desktop"
import { onSignOutPending } from "@/lib/signOutPending"
import { capabilityReturnHref, currentHref } from "@/lib/capabilityReturn"

// The bridge never appears or disappears mid-session.
const IS_DESKTOP = desktopBridge() !== undefined

export const Route = createRootRoute({
	component: RootLayout,
	// Fallback title for every route that declares none, and the only title a global not-found gets.
	// Reads its OWN match, not matches[0], because the root IS matches[0] — and for the same reason this
	// is the one route that must not go through routeHead(), whose job is to yield to this title.
	head: ({ match }) => ({
		meta: match._notFound === true ? titleMeta(i18n.t("common:notFoundTitle")) : titleMeta()
	})
})

// Every route inherits this gate. It renders the boot/error screens in place of the route Outlet
// until the SDK is ready — except /no-coi and /no-opfs, which are intentionally boot-independent and
// always allowed through so a capability-gate failure can never loop back into a gate that will never
// reach "ready".
function BootGate() {
	const phase = useBootStore(s => s.phase)
	const reason = useBootStore(s => s.reason)
	const error = useBootStore(s => s.error)
	const pathname = useRouterState({ select: s => s.location.pathname })
	const navigate = useNavigate()
	const splashShown = useBootSplashShown()
	const onNoCoi = pathname === "/no-coi"
	const onNoOpfs = pathname === "/no-opfs"

	// Cross-tab auth coordination. A BroadcastChannel never hears its own posts, so only OTHER tabs
	// react: a logout elsewhere reloads this tab (boot then lands on /login now that the shared kv
	// session is cleared); a login elsewhere reloads this tab only if it is still unauthed (or held by a
	// sign-out), so it adopts the newly-persisted session. Each tab runs its own SDK worker, so a reload is
	// the only way to re-sync a tab's in-worker client with the shared session — no key material crosses the
	// channel.
	useEffect(() => {
		return onAuthBroadcast(message => {
			if (message.kind === "logout") {
				onLogoutBroadcast({
					byBoot: message.byBoot,
					wipe: wipeSwClient,
					allowUnload: allowNextUnload,
					reload: () => {
						location.reload()
					}
				})
				return
			}
			void onLoginBroadcast({
				hasClient: () => sdkApi.hasClient(),
				allowUnload: allowNextUnload,
				reload: () => {
					location.reload()
				}
			})
		})
	}, [])

	// Another tab is signing out: it tells this one to reload only once its wipes landed.
	useEffect(
		() =>
			onSignOutPending(() => {
				void sdkApi.searchShutdown()
			}),
		[]
	)

	// Caches another tab cleared that this one still holds in memory: reload when nothing holds the tab, ask otherwise.
	useEffect(() => onCachesClearedElsewhere(), [])

	// A missing cross-origin-isolation, or unavailable OPFS storage, is a distinct, actionable
	// capability-gate failure with its own dedicated page (not the generic boot-error screen). The
	// replaced URL rides the entry's state, so a public link's fragment key is not lost.
	useEffect(() => {
		if (reason === "coi" && !onNoCoi) {
			void navigate({ to: "/no-coi", replace: true, state: { capabilityReturn: currentHref() } })
			return
		}
		if (reason === "opfs" && !onNoOpfs) {
			void navigate({ to: "/no-opfs", replace: true, state: { capabilityReturn: currentHref() } })
		}
	}, [reason, onNoCoi, onNoOpfs, navigate])

	// A browser reload of a capability page that now boots goes back to the URL it replaced.
	useEffect(() => {
		if (phase !== "ready" || (!onNoCoi && !onNoOpfs)) {
			return
		}

		const href = capabilityReturnHref()

		if (href !== undefined) {
			void navigate({ href, replace: true })
		}
	}, [phase, onNoCoi, onNoOpfs, navigate])

	// Side effect off the boot state machine, not a phase of it: once the SDK is ready, register the
	// service worker and surface any waiting update as a dismissible reload prompt.
	useEffect(() => {
		if (phase !== "ready") {
			return
		}

		registerSW(showUpdateReadyToast, showUpdateDeferredToast)
	}, [phase])

	if (onNoCoi || onNoOpfs) {
		return <Outlet />
	}
	if (phase === "ready") {
		return <Outlet />
	}
	if (phase === "sessionUnreadable") {
		return <SessionUnreadableScreen />
	}
	if (phase === "error" && reason !== "coi" && reason !== "opfs") {
		return (
			<BootErrorScreen
				reason={reason}
				error={error}
			/>
		)
	}
	// index.html's splash already covers the page until a real screen dismisses it; BootScreen stands in
	// only once it is gone.
	return splashShown ? null : <BootScreen />
}

function RootLayout() {
	useEffect(guardStrayDrops, [])

	return (
		<QueryClientProvider client={queryClient}>
			<ThemeProvider>
				<TooltipProvider>
					{/* Router-managed <title>/<meta>. React 19 hoists these into <head> and inserts a hoisted
					    <title> ahead of index.html's static one, which stays as the pre-hydration fallback.
					    Outside BootGate so the title is also correct during boot and on the capability screens. */}
					<HeadContent />
					{/* The desktop app's window keys (close, zoom, lock), the lock screen included. Renders nothing. */}
					{IS_DESKTOP ? <DesktopWindowKeys /> : null}
					{/* The desktop app lock: nothing below mounts before the first unlock, and a later lock covers it. */}
					<DesktopLockGate>
						<BootGate />
						{/* Mounted once here (not inside AppShell/the auth pages separately) — a fixed overlay
						    with its own top-center position, so this single instance covers the authed shell
						    AND the unauthenticated sign-in/register/reset pages without a second subscription. */}
						<OfflineIndicator />
						<TransfersUnloadGuard />
						{/* Bottom-right. A toast over a selection bar's buttons swallows their clicks, so the Toaster
						    lifts itself while a registered surface occupies that corner (lib/toastClearance.ts).
						    Top positions are no alternative — they intercepted the header buttons and the
						    listing's first rows. */}
						<Toaster />
						{/* The analytics choice, in the toast column, which the Toaster clears; web on the production host only. */}
						{IS_DESKTOP ? null : <AnalyticsConsentPrompt />}
						{/* The keyboard shortcuts dialog, for the app, the sign-in pages and public links alike. */}
						<ShortcutsHost />
						{/* Asked from a drive job's progress toast or its transfers row, so they live beside the toasts. */}
						<DriveJobCancelDialog />
						<ExtractPasswordDialog />
						{/* Asked by a protected file's Download as, started from an item menu that has closed since. */}
						<DownloadAsPasswordDialog />
						{/* Asked by an editor's PDF export while Encrypt with password is on, from a menu that has closed since. */}
						<PdfProtectionDialog />
						{/* Asked by a move of the root `.filen`, from a drop or a pasted cut that has no dialog of its own. */}
						<DotFilenGuardDialog />
						{/* Asked by an upload or a move whose names clash, from a drop or a paste that has no dialog of its own. */}
						<NameConflictDialog />
						<JobReportDialog />
						{/* Opened from an activity's result toast. */}
						<ActivityDetailsDialog />
						{/* Last, over everything: once a sign-out starts wiping, nothing behind it is usable. */}
						<SignOutOverlay />
					</DesktopLockGate>
				</TooltipProvider>
			</ThemeProvider>
		</QueryClientProvider>
	)
}
