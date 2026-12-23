import { useEffect } from "react"
import { useNavigate } from "@tanstack/react-router"
import { desktopBridge } from "@/lib/desktop"
import { loadDesktopPrefs } from "@/features/desktop/lib/prefs"
import { reportAssistantHidden, reportMediaTransport, reportSmoothTransitions } from "@/features/desktop/lib/mediaTransport"
import { performLogout } from "@/features/shell/lib/performLogout"
import { loadSync } from "@/features/sync/lib/syncStore"
import { loadMounts } from "@/features/mounts/lib/mountsStore"
import { loadOffline } from "@/features/offline/lib/offlineStore"
import { installOfflineQueryInvalidation } from "@/features/offline/queries/offline"
import { queryClient } from "@/queries/client"
import { loadOpenInApp, NEEDS_ATTENTION_ID } from "@/features/openInApp/lib/openInAppStore"
import { startNativeTransfersFeed } from "@/features/transfers/lib/nativeTransfers"
import { installDragOut } from "@/features/drive/lib/dragOut"
import { followUpdateToast } from "@/features/desktop/lib/updateState"

// Desktop-only duties of the authed shell: opening what a clicked notification names (the shell raises them, with or
// without this page), the sync overview, the offline store, the open copies and the
// sign-out after a revoked session, and the daily reminder to restart into a downloaded update. Mounted by appShell
// only with the desktop bridge. Renders nothing.
export function DesktopHost(): null {
	const navigate = useNavigate()

	useEffect(() => {
		void loadDesktopPrefs()
	}, [])

	// The macOS Controls menu and the tray offer the audio player's transport while it has a queue, Smooth Transitions
	// checked while tracks blend.
	useEffect(reportMediaTransport, [])
	useEffect(reportSmoothTransitions, [])
	useEffect(reportAssistantHidden, [])

	// What shows the offline store's rows is re-read as they change.
	useEffect(() => installOfflineQueryInvalidation(queryClient), [])

	// Uploads and downloads the desktop app's native host runs, in the transfers store for this page's whole life.
	useEffect(startNativeTransfersFeed, [])

	// Drive items dragged out of the window become an OS drag of them.
	useEffect(() => {
		const bridge = desktopBridge()

		return bridge === undefined ? undefined : installDragOut(bridge)
	}, [])

	// The shell removed a session the server rejected while syncing with it: a forced sign-out, like the
	// socket's after a password change (an unsaved preview may delay it, never veto it). Sync, mounts and the offline store
	// follow the shell's overviews for this page's whole life (the rail's dots read them); a clicked sync notification opens that pair's issues.
	useEffect(() => {
		const bridge = desktopBridge()

		if (bridge === undefined) {
			return
		}

		loadSync()
		loadMounts()
		loadOffline()
		loadOpenInApp()

		const unsubscribeRevoked = bridge.session.onRevoked(() => {
			void performLogout({ forced: true })
		})
		const unsubscribeOpenPair = bridge.sync.onOpenPair(pairId => {
			void navigate({ to: "/sync/$pairId/$tab", params: { pairId, tab: "issues" } })
		})

		return () => {
			unsubscribeRevoked()
			unsubscribeOpenPair()
		}
	}, [navigate])

	useEffect(() => {
		const bridge = desktopBridge()

		return bridge === undefined ? undefined : followUpdateToast(bridge.app)
	}, [])

	useEffect(() => {
		return desktopBridge()?.app.onOpenNotification(target => {
			switch (target.kind) {
				case "chat":
					void navigate({ to: "/chats/$uuid", params: { uuid: target.chat } })
					break
				case "contactRequests":
					void navigate({ to: "/contacts/$section", params: { section: "requests" } })
					break
				case "openInAppAttention":
					void navigate({ to: "/transfers", hash: NEEDS_ATTENTION_ID })
					break
				case "mounts":
					void navigate({ to: "/mounts/$role", params: { role: target.role } })
					break
				case "sync":
					void navigate({ to: "/sync" })
					break
			}
		})
	}, [navigate])

	return null
}
