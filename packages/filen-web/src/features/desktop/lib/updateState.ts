import { useSyncExternalStore } from "react"
import { toast } from "sonner"
import type { DesktopApp, DesktopUpdateState } from "@filen/shared/desktop"
import { desktopBridge } from "@/lib/desktop"
import { i18n } from "@/lib/i18n"

// One toast however often main reminds about the same update.
export const UPDATE_TOAST_ID = "desktop-update"

// What main last sent: the preload replays it to every new subscriber, so a store with no subscriber needs no refresh.
let snapshot: DesktopUpdateState | null = null

function subscribe(onChange: () => void): () => void {
	return (
		desktopBridge()?.app.onUpdateState(state => {
			snapshot = state
			onChange()
		}) ?? (() => undefined)
	)
}

function getSnapshot(): DesktopUpdateState | null {
	return snapshot
}

// The updater's state; null outside the desktop app and before main's first report.
export function useDesktopUpdateState(): DesktopUpdateState | null {
	return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export function showUpdateReminder(version: string, install: () => void): void {
	toast(i18n.t("desktop:updateReadyTitle"), {
		id: UPDATE_TOAST_ID,
		description: i18n.t("desktop:updateReadyBody", { version }),
		duration: Infinity,
		action: {
			label: i18n.t("desktop:updateRestart"),
			onClick: install
		}
	})
}

// The toast comes only with main's reminder (at most daily, while the window is in use); the tray and Settings offer
// the update meanwhile. It goes once the version it names no longer waits (withdrawn, or replaced by a newer one that
// waits for its own reminder). A reminder the preload held while no page listened is dropped once its version no
// longer waits. Returns the unsubscribe.
export function followUpdateToast(app: Pick<DesktopApp, "onUpdateState" | "onUpdateReminder" | "installUpdate">): () => void {
	let ready: string | null = null
	let shown: string | null = null

	const unsubscribeState = app.onUpdateState(state => {
		ready = state.ready

		if (shown !== null && ready !== shown) {
			shown = null
			toast.dismiss(UPDATE_TOAST_ID)
		}
	})
	const unsubscribeReminder = app.onUpdateReminder(version => {
		if (version !== ready) {
			return
		}

		shown = version
		showUpdateReminder(version, () => {
			app.installUpdate()
		})
	})

	return () => {
		unsubscribeState()
		unsubscribeReminder()
	}
}
