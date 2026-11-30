// Quitting asks first while the native host runs transfers, which the quit stops, or edits of files open in another
// app are not saved to Filen yet (`openCopies`: they go up at the next start). Not while the page holds something (its
// unload guard asks), an update installs (its confirm was answered), the user agreed to this quit already or the OS
// ends the session (log out, restart, shut down), which a confirm would hold up or cancel.
export function shouldConfirmQuit(state: {
	unloadHolds: number
	nativeTransfers: number
	openCopies: number
	installingUpdate: boolean
	confirmed: boolean
	sessionEnding: boolean
}): boolean {
	return (
		state.nativeTransfers + state.openCopies > 0 &&
		state.unloadHolds === 0 &&
		!state.installingUpdate &&
		!state.confirmed &&
		!state.sessionEnding
	)
}

// Restarting into an update asks first while the page holds something, native transfers run or edits of open copies
// are not saved to Filen yet.
export function shouldConfirmRestart(state: { unloadHolds: number; nativeTransfers: number; openCopies: number }): boolean {
	return state.unloadHolds + state.nativeTransfers + state.openCopies > 0
}

// The confirm's body: the open copies' edits by name when they are all that is pending, else the general one.
export function busyDetailKey(state: {
	unloadHolds: number
	nativeTransfers: number
	openCopies: number
}): "shellBusyDetail" | "shellBusyOpenCopiesDetail" {
	return state.unloadHolds + state.nativeTransfers === 0 && state.openCopies > 0 ? "shellBusyOpenCopiesDetail" : "shellBusyDetail"
}

// The page's unload guard asks the user, except where shouldConfirmQuit would not either.
export function unloadGuardAsks(state: { installingUpdate: boolean; sessionEnding: boolean }): boolean {
	return !state.installingUpdate && !state.sessionEnding
}

// What will-quit stops before the app quits.
export interface QuitStoppable {
	active(): boolean
	stop(): Promise<void>
}

// will-quit, after the windows closed: the native host closes its engine first. On Windows the Cloud Files helper
// (`cloudFiles`, null elsewhere) stops serving the root, which then stays registered for the next run, beside the native
// host. True when the quit was held for that: `quit` runs once every stop settled, whatever it did.
export function stopBeforeQuit(deps: {
	nativeHost: QuitStoppable
	cloudFiles: QuitStoppable | null
	info(message: string): void
	quit(): void
}): boolean {
	const { nativeHost, cloudFiles, info } = deps

	if (cloudFiles?.active() === true) {
		const stops: Promise<void>[] = []

		if (nativeHost.active()) {
			info("quit: stopping the native host")
			stops.push(
				nativeHost.stop().finally(() => {
					info("quit: native host stopped")
				})
			)
		}

		info("quit: stopping the Cloud Files helper")
		stops.push(
			cloudFiles.stop().finally(() => {
				info("quit: Cloud Files helper stopped")
			})
		)
		void Promise.allSettled(stops).then(() => {
			deps.quit()
		})

		return true
	}

	if (nativeHost.active()) {
		info("quit: stopping the native host")
		void nativeHost.stop().finally(() => {
			info("quit: native host stopped")
			deps.quit()
		})

		return true
	}

	return false
}

interface ShutdownSource {
	on(event: "shutdown", listener: () => void): unknown
}

interface SessionEndSource {
	on(event: "session-end", listener: () => void): unknown
}

// The OS session ends: powerMonitor's shutdown on macOS and Linux, a window's session-end on Windows. Either way it
// ends regardless, so nothing may ask the user from then on. `onEnd` runs once, with the event that came first.
export function createSessionEnd(onEnd: (source: "shutdown" | "session-end") => void): {
	ending: () => boolean
	watchPowerMonitor: (powerMonitor: ShutdownSource) => void
	watchWindow: (window: SessionEndSource) => void
} {
	let ending = false
	const end = (source: "shutdown" | "session-end"): void => {
		if (!ending) {
			ending = true
			onEnd(source)
		}
	}

	return {
		ending: () => ending,
		watchPowerMonitor: powerMonitor => {
			powerMonitor.on("shutdown", () => {
				end("shutdown")
			})
		},
		watchWindow: window => {
			window.on("session-end", () => {
				end("session-end")
			})
		}
	}
}
