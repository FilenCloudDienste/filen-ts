import type { DesktopPlatform } from "@filen/shared/desktop"
import { desktopIdentity, type DesktopVariant } from "../shared/desktopVariant.ts"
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

// The packaged release's name and userData directory are the old client's, kept for the migration and the keychain;
// the test build has its own (desktopVariant.ts). The name keys the safeStorage entry ("<name> Safe Storage" in the
// macOS keychain and the Linux keyring), so unpackaged runs get their own name and directory: an ad-hoc signed build
// owning the signed app's entry makes that app prompt for the password, and development never touches a real
// installation.
export function appIdentity(packaged: boolean, variant: DesktopVariant): { name: string; userData: string } {
	if (!packaged) {
		return { name: "Filen Dev", userData: "@filen/desktop-dev" }
	}

	const { productName, userData } = desktopIdentity(variant)

	return { name: productName, userData }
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

export interface SignalSource {
	on(event: "SIGTERM", listener: () => void): unknown
	removeListener(event: "SIGTERM", listener: () => void): unknown
	removeAllListeners(event: "SIGTERM"): unknown
}

export interface SigtermGuard {
	// Listens (again), replacing whatever listens: at the main script's top level and again at ready. Never once the
	// listener ran: the next SIGTERM is the default action's.
	arm(): void
	// Runs a dialog. One that blocks main's JS while open (a synchronous one; on macOS one without a parent window, run
	// in a nested modal loop) is run with nothing listening, so a SIGTERM meanwhile ends the process by the default
	// action instead of being held until the dialog closes; the listener comes back after it, unless it was used up.
	// Menus and popups (the tray's, a context menu) also block main's JS on macOS while open; they are not guarded, so a
	// SIGTERM then waits until they close.
	around<T>(blocks: boolean, show: () => Promise<T>): Promise<T>
	aroundSync<T>(show: () => T): T
	// Arms again after something outside reset the signal's handler (Squirrel.Mac), unless the listener already ran or
	// a blocking dialog holds it off (its end arms it). Whether it armed.
	rearm(): boolean
}

// SIGTERM (the OS, a session or a process manager ending the app; the e2e harness too) runs `onSigterm` once, which
// quits without asking. Electron installs its own one-shot handler after the main script's top level and before ready,
// replacing a listener added earlier: armed at the top level (covers the start up to then) and again at ready. The
// listener removes itself first, so a second SIGTERM after it ran takes the default action. While a dialog blocks
// main's JS no listener could run, so none is armed then (`around`).
// Residual: a SIGTERM that arrives in the same JS task just before a blocking dialog is disarmed is dropped (libuv
// hands a queued signal only to a listener still there); that window is milliseconds and cannot be closed from JS.
export function createSigtermGuard(signals: SignalSource, onSigterm: () => void): SigtermGuard {
	let armed = false
	let used = false
	// Blocking dialogs open now: the listener stays off until the last one closed.
	let suspended = 0

	const listener = (): void => {
		armed = false
		used = true
		signals.removeListener("SIGTERM", listener)
		onSigterm()
	}
	const arm = (): void => {
		if (used) {
			return
		}

		signals.removeAllListeners("SIGTERM")
		signals.on("SIGTERM", listener)
		armed = true
	}

	// Takes the listener away for a blocking dialog; the returned function puts it back, unless it was used up before.
	// Whether a blocking dialog took the listener away: it comes back once the last one closed.
	let takenAway = false

	const disarm = (): (() => void) => {
		suspended++

		if (armed) {
			signals.removeAllListeners("SIGTERM")
			armed = false
			takenAway = true
		}

		return () => {
			suspended--

			if (suspended === 0 && takenAway) {
				takenAway = false
				arm()
			}
		}
	}

	return {
		arm,
		rearm: () => {
			if (used || suspended > 0) {
				return false
			}

			arm()

			return true
		},
		around: async (blocks, show) => {
			const restore = blocks ? disarm() : () => undefined

			try {
				return await show()
			} finally {
				restore()
			}
		},
		aroundSync: show => {
			const restore = disarm()

			try {
				return show()
			} finally {
				restore()
			}
		}
	}
}

// How long after Squirrel.Mac's answer its staging transaction has surely ended.
export const SQUIRREL_REARM_DELAY_MS = 2000

// Squirrel.Mac's answers that end one of its transactions. checking-for-update starts one, so it is not among them.
export const SQUIRREL_ANSWERS = ["update-available", "update-not-available", "update-downloaded", "error"] as const

// Squirrel.Mac runs in the app's process. While it stages an update it ignores SIGHUP, SIGINT, SIGQUIT and SIGTERM, and
// when its transaction ends it resets them to the default action (SQRLCreateTransaction: signal(..., SIG_DFL)), which
// takes the listener's handler with it: a SIGTERM then ended the app with no quit at all. Its answer can come before
// that reset, so the listener is armed again at once and once more after it; one pending second arm at a time, moved to
// the latest answer. The update becoming ready and an install starting arm it too (`rearm`), with no timer.
export function createSquirrelRearm(
	guard: Pick<SigtermGuard, "rearm">,
	later: (run: () => void, ms: number) => () => void,
	log: (message: string) => void
): (event: string) => void {
	let cancel: (() => void) | null = null

	return event => {
		guard.rearm()
		cancel?.()
		cancel = later(() => {
			cancel = null

			if (guard.rearm()) {
				log(`quit: SIGTERM listener armed again after Squirrel's ${event}`)
			}
		}, SQUIRREL_REARM_DELAY_MS)
	}
}

// Every answer of Squirrel's arms the listener again (createSquirrelRearm).
export function rearmOnSquirrelAnswers(
	squirrel: { on(event: (typeof SQUIRREL_ANSWERS)[number], listener: () => void): unknown },
	rearm: (event: string) => void
): void {
	for (const event of SQUIRREL_ANSWERS) {
		squirrel.on(event, () => {
			rearm(event)
		})
	}
}
