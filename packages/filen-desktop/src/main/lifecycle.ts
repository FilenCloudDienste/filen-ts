import type { DesktopPlatform } from "@filen/shared/desktop"
import { SHUTDOWN_TIMEOUT_MS } from "./native/supervisor.ts"

// How long a hidden window keeps its page before main destroys it to free the renderer's memory. Reopening reboots
// the web app (bundle, wasm compile, cache restore, socket reconnect), so a window hidden for a moment keeps it.
export const IDLE_DESTROY_DELAY_MS = 3 * 60 * 1000

// The URL a recreated window opens: where its page last was, so reopening after the idle destroy lands there again,
// or the app's root. Only an in-app URL is kept; the caller forgets it on sign-out and after a crash loop.
export function reopenUrl(lastUrl: string | null, appOrigin: string): string {
	return lastUrl !== null && lastUrl.startsWith(`${appOrigin}/`) ? lastUrl : `${appOrigin}/`
}

// Passed by the login item: start in the tray (or dock) without a window.
export const HIDDEN_ARG = "--hidden"

// What the window's close button does: macOS hides (the dock reopens it), Windows and Linux quit unless the app
// lives on in the tray. Once a quit is under way the window really closes.
export function closeAction(platform: DesktopPlatform, quitting: boolean, minimizeToTray: boolean): "close" | "hide" | "quit" {
	if (quitting) {
		return "close"
	}

	return platform === "darwin" || minimizeToTray ? "hide" : "quit"
}

export interface RendererKeepAlive {
	// lib/unloadGuard.ts holds: transfers, unsaved editors and the like.
	unloadHolds: number
	audioPlaying: boolean
}

// Notifications never count: the native host raises chat and contact ones, main sync and mount alerts.
export function keepsRendererAlive({ unloadHolds, audioPlaying }: RendererKeepAlive): boolean {
	return unloadHolds > 0 || audioPlaying
}

export interface IdleDestroyInput extends RendererKeepAlive {
	visible: boolean
	// The window is still the app's window; one replaced or closed meanwhile is not this timer's.
	current: boolean
}

// Asked when a hidden window's timer is armed and again when it fires: a page that took up work meanwhile, or a window
// shown again, stays.
export function idleDestroyDue({ visible, current, ...keepAlive }: IdleDestroyInput): boolean {
	return current && !visible && !keepsRendererAlive(keepAlive)
}

export type RendererGoneAction = "ignore" | "reload" | "destroy"

// The page and its unsaved state are gone either way. A visible window loads the app again; a hidden one, or one whose
// reload crashed too before its page came up, is destroyed, and the next show creates a fresh one.
export function rendererGoneAction(reason: string, visible: boolean, recovering: boolean): RendererGoneAction {
	if (reason === "clean-exit") {
		return "ignore"
	}

	return visible && !recovering ? "reload" : "destroy"
}

// No window at startup: launched at login, or the user asked to start minimized.
export function startsHidden(argv: readonly string[], startMinimized: boolean, openedAtLogin: boolean): boolean {
	return startMinimized || openedAtLogin || argv.includes(HIDDEN_ARG)
}

// The packaged name and userData directory are the old client's, kept for the migration and the keychain. The name
// keys the safeStorage entry ("<name> Safe Storage" in the macOS keychain and the Linux keyring), so unpackaged runs
// get their own name and directory: an ad-hoc signed build owning the signed app's entry makes that app prompt for the
// password, and development never touches a real installation.
export function appIdentity(packaged: boolean): { name: string; userData: string } {
	return packaged ? { name: "Filen", userData: "@filen/desktop" } : { name: "Filen Dev", userData: "@filen/desktop-dev" }
}

// electron-updater's AppImage install starts the new AppImage with this set to "true" before the old instance quits,
// and the old one holds the single-instance lock while its native host stops.
export const UPDATER_RELAUNCH_ENV = "APPIMAGE_SILENT_INSTALL"
// How long that relaunch waits for the lock, and how often it asks again. The quitting instance's will-quit stops the
// native host behind whatever the supervisor's queue holds: a stop already under way (a session change), then its own,
// each up to SHUTDOWN_TIMEOUT_MS, then the windows' teardown and the exit.
export const RELAUNCH_LOCK_WAIT_MS = 2 * SHUTDOWN_TIMEOUT_MS + 10_000
export const RELAUNCH_LOCK_RETRY_MS = 250

export interface InstanceLockContext {
	request(): boolean
	// Started by the updater, so the instance holding the lock is quitting.
	relaunched: boolean
	now(): number
	// Blocking: the lock decides what runs before ready.
	sleep(ms: number): void
}

// The single-instance lock: asked once, or, for the updater's relaunch, until the quitting instance lets go of it.
export function acquireInstanceLock(context: InstanceLockContext): { held: boolean; attempts: number; waitedMs: number } {
	const start = context.now()
	let attempts = 0

	for (;;) {
		attempts++

		if (context.request()) {
			return { held: true, attempts, waitedMs: context.now() - start }
		}

		if (!context.relaunched || context.now() - start >= RELAUNCH_LOCK_WAIT_MS) {
			return { held: false, attempts, waitedMs: context.now() - start }
		}

		context.sleep(RELAUNCH_LOCK_RETRY_MS)
	}
}

// SIGTERM (the OS's and process managers' quit, the e2e harness's too) quits as a user's quit does: before-quit and
// will-quit run, so a waiting update still installs. Node holds the signal for the whole run, so this never depends on
// Chromium's own handler, which takes one signal only and was not in place on macOS once Squirrel had staged an update
// (the process ended by the signal's default action, with no quit line). A second SIGTERM while quitting asks again.
export function quitOnSigterm(
	signals: { on(event: "SIGTERM", listener: () => void): unknown },
	quit: () => void,
	log: (message: string) => void
): void {
	signals.on("SIGTERM", () => {
		log("quit: SIGTERM received")
		quit()
	})
}
