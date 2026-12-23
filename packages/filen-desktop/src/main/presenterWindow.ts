import type { BrowserWindow, BrowserWindowConstructorOptions, WebContents, WindowOpenHandlerResponse } from "electron"
import { captureState, overlaps, placeWindow, type Rect, type SavedWindowState, type WindowSnapshot } from "./windowState.ts"

// Presenter View's second window: a popup the page opens and fills itself (filen-office's presenter portal), the one
// window a page may open (navigation.ts, opensPresenterWindow). With a second display the notes go on the laptop's own
// and the app's window on the external one, where the page's Start slide show then goes full screen; it goes back to
// where it was once the presenter window is gone.

export interface PresenterDisplay {
	id: number
	internal: boolean
	workArea: Rect
}

// Null with one display: both windows stay where the page and the user put them. Else the notes take the internal
// display, or the app window's own where all are external. The audience gets an external one: the app window's own if it
// is on one, one that is not the primary next.
export function presenterPlacement(
	displays: readonly PresenterDisplay[],
	primaryId: number,
	currentId: number
): { presenter: Rect; audience: Rect } | null {
	const presenter = displays.find(display => display.internal) ?? displays.find(display => display.id === currentId) ?? displays[0]
	const rank = (display: PresenterDisplay) =>
		(display.internal ? 4 : 0) + (display.id === currentId ? 0 : 2) + (display.id === primaryId ? 1 : 0)
	const audience = displays.filter(display => display !== presenter).sort((a, b) => rank(a) - rank(b))[0]

	return presenter === undefined || audience === undefined ? null : { presenter: presenter.workArea, audience: audience.workArea }
}

// A plain window of the system's: no preload, so nothing in it reaches main, and nothing of the opener's options.
export function presenterWindowOptions(backgroundColor: string, devTools: boolean, bounds: Rect | null): BrowserWindowConstructorOptions {
	return {
		...bounds,
		frame: true,
		titleBarStyle: "default",
		title: "Filen",
		backgroundColor,
		autoHideMenuBar: true,
		// A lock hides it, which in a full screen of its own leaves an empty Space on macOS.
		fullscreenable: false,
		webPreferences: {
			sandbox: true,
			contextIsolation: true,
			nodeIntegration: false,
			webSecurity: true,
			spellcheck: false,
			devTools
		}
	}
}

export type AudienceWindow = Pick<
	BrowserWindow,
	| "center"
	| "getNormalBounds"
	| "isDestroyed"
	| "isFullScreen"
	| "isMaximized"
	| "isMinimized"
	| "isVisible"
	| "maximize"
	| "on"
	| "setBounds"
	| "setFullScreen"
	| "setSize"
	| "unmaximize"
>

export type NotesWindow = Pick<BrowserWindow, "close" | "destroy" | "hide" | "isDestroyed" | "on" | "setBounds" | "showInactive"> & {
	webContents: Pick<WebContents, "on">
}

export interface PresenterViewDeps<Notes extends NotesWindow> {
	// The app's window, whose page opens the presenter view.
	window: AudienceWindow
	locked(): boolean
	// presenterPlacement for the displays there are now; null where a program cannot place its windows (Wayland).
	placement(): { presenter: Rect; audience: Rect } | null
	options(bounds: Rect | null): BrowserWindowConstructorOptions
	// The work area of the display nearest `bounds`, and the primary display's.
	workAreaNear(bounds: Rect): Rect
	primaryWorkArea(): Rect
	// The presenter window came or went.
	changed(notes: Notes | null): void
}

export interface PresenterView<Notes extends NotesWindow> {
	// The answer to the page's request, and the window made for it.
	open(): WindowOpenHandlerResponse
	created(notes: Notes): void
	window(): Notes | null
	// Hides the notes while the app is locked.
	lockChanged(): void
	// The app's window is about to hide: the presenter view closes, and full screen is not taken up again.
	hiding(): void
	// The page is gone.
	gone(): void
	// The state to save for the app's window while it stands on the audience's display: undefined while it does not, null
	// as captureState's (what is saved stays).
	savedState(): SavedWindowState | null | undefined
}

export function createPresenterView<Notes extends NotesWindow>(deps: PresenterViewDeps<Notes>): PresenterView<Notes> {
	const { window } = deps
	let notes: Notes | null = null
	let placement: { presenter: Rect; audience: Rect } | null = null
	let hiddenByLock = false
	// Where the app's window was before it moved to the audience's display.
	let before: WindowSnapshot | null = null
	let step: "move" | "restore" | null = null
	let pageFullScreen = false
	// The window is in a full screen of its own, not in its page's, which ends when the window leaves it.
	let ownFullScreen = false

	// The page's event comes before the window's on macOS and right after it on Windows, hence the wait.
	window.on("enter-full-screen", () => {
		setImmediate(() => {
			ownFullScreen ||= !pageFullScreen && !window.isDestroyed() && window.isFullScreen()
		})
	})
	window.on("leave-full-screen", () => {
		ownFullScreen = false
	})
	window.on("enter-html-full-screen", () => {
		pageFullScreen = true
	})
	window.on("leave-html-full-screen", () => {
		pageFullScreen = false
	})

	// Twice: Windows scales the size of a window that comes to a display with another DPI, over the bounds just set. The
	// second time it is there already.
	function moveTo(bounds: Rect): void {
		window.setBounds(bounds)
		window.setBounds(bounds)
	}

	// A window in full screen or minimized takes no bounds: the step waits until it is neither. One that is hidden is
	// maximized only once it shows, as maximizing would show it.
	function run(): void {
		if (step === null || before === null || window.isDestroyed() || window.isFullScreen() || window.isMinimized()) {
			return
		}

		if (window.isMaximized()) {
			// A window can leave full screen for the maximized state, which it does not tell of in full screen.
			if (step === "move") {
				before = { ...before, maximized: true }
			}

			window.unmaximize()
		}

		if (step === "move") {
			step = null

			if (placement !== null) {
				moveTo(placement.audience)
			}

			return
		}

		const { normalBounds, maximized, fullScreen } = before

		if (overlaps(normalBounds, deps.workAreaNear(normalBounds))) {
			moveTo(normalBounds)
		} else {
			// Its display is gone.
			const { width, height } = placeWindow({ ...normalBounds, maximized }, null, deps.primaryWorkArea())

			window.setSize(width, height)
			window.center()
		}

		if ((maximized || fullScreen) && !window.isVisible()) {
			return
		}

		step = null
		before = null

		if (maximized) {
			window.maximize()
		}

		if (fullScreen) {
			window.setFullScreen(true)
		}
	}

	for (const event of ["leave-full-screen", "leave-html-full-screen", "show", "restore"] as const) {
		window.on(event as "show", run)
	}

	function restore(): void {
		if (before !== null) {
			step = "restore"
			run()
		}
	}

	return {
		open: () => {
			if (deps.locked()) {
				return { action: "deny" }
			}

			placement = deps.placement()

			return { action: "allow", overrideBrowserWindowOptions: deps.options(placement?.presenter ?? null) }
		},
		created: created => {
			const previous = notes

			notes = created
			hiddenByLock = false
			previous?.destroy()

			// The page fills it by script; nothing is ever loaded into it.
			created.webContents.on("will-navigate", event => {
				event.preventDefault()
			})
			created.on("closed", () => {
				if (notes === created) {
					notes = null
					restore()
					deps.changed(null)
				}
			})

			if (placement !== null) {
				// Windows can scale a window created on a display with another DPI than the primary one.
				created.setBounds(placement.presenter)

				// One still on its way back was elsewhere before.
				before ??= {
					normalBounds: window.getNormalBounds(),
					maximized: window.isMaximized(),
					fullScreen: ownFullScreen,
					minimized: false
				}
				step = "move"

				if (window.isFullScreen()) {
					window.setFullScreen(false)
				} else {
					run()
				}
			}

			deps.changed(created)
		},
		window: () => notes,
		lockChanged: () => {
			if (notes === null || deps.locked() === hiddenByLock) {
				return
			}

			hiddenByLock = !hiddenByLock

			if (hiddenByLock) {
				notes.hide()
			} else {
				notes.showInactive()
			}
		},
		hiding: () => {
			if (before !== null) {
				before = { ...before, fullScreen: false }
			}

			// Through its page, which hears of it.
			notes?.close()
		},
		gone: () => {
			notes?.destroy()
		},
		savedState: () => (before === null ? undefined : captureState(before))
	}
}
