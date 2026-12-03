// What counts as work a quit or a restart would interrupt: the page's unload holds, native transfers, edits of files
// open in another app not saved to Filen yet (`openCopies`: they go up at the next start), a sync pass running or
// waiting to (`syncing`: for the cloud listing, which can wait on another device's drive-write lock, or reading the
// local tree; in any pair, also while another needs attention; offline and attention alone do not count), uploads the
// network drive's cache still holds (`mountUploads`) and, on Windows, changes in the Filen in File Explorer root not
// uploaded yet (`cloudFilesUploads`, as the helper's events last counted them). Sync, the drive and the root pick up
// where they stopped at the next start.
export interface BusyState {
	unloadHolds: number
	nativeTransfers: number
	openCopies: number
	syncing: boolean
	mountUploads: number
	cloudFilesUploads: number
}

function busyBeyondPage(state: BusyState): boolean {
	return state.nativeTransfers + state.openCopies + state.mountUploads + state.cloudFilesUploads > 0 || state.syncing
}

// Quitting asks first while anything in BusyState beyond the page runs. Not while the page holds something (its unload
// guard asks), an update installs (its confirm was answered), the user agreed to this quit already or the OS ends the
// session (log out, restart, shut down, a SIGTERM), which a confirm would hold up or cancel.
export function shouldConfirmQuit(state: BusyState & { installingUpdate: boolean; confirmed: boolean; sessionEnding: boolean }): boolean {
	return busyBeyondPage(state) && state.unloadHolds === 0 && !state.installingUpdate && !state.confirmed && !state.sessionEnding
}

// Restarting into an update asks first while anything in BusyState runs, the page's holds included.
export function shouldConfirmRestart(state: BusyState): boolean {
	return state.unloadHolds > 0 || busyBeyondPage(state)
}

export type BusyDetailKey =
	| "shellBusyDetail"
	| "shellBusyOpenCopiesDetail"
	| "shellBusySyncing"
	| "shellBusyMountUploading"
	| "shellBusyCloudFilesUploading"
	| "shellBusyResumes"

// The confirm's body, as the sentences it is made of in order: when only sync, the drive's uploads and the root's
// uploads run, one sentence for each that runs and one saying they resume; the open copies' edits by name when they are
// all that is pending; else the general one.
export function busyDetailKeys(state: BusyState): BusyDetailKey[] {
	if (state.unloadHolds + state.nativeTransfers + state.openCopies === 0) {
		const keys: BusyDetailKey[] = []

		if (state.syncing) {
			keys.push("shellBusySyncing")
		}

		if (state.mountUploads > 0) {
			keys.push("shellBusyMountUploading")
		}

		if (state.cloudFilesUploads > 0) {
			keys.push("shellBusyCloudFilesUploading")
		}

		keys.push("shellBusyResumes")

		return keys
	}

	if (state.unloadHolds + state.nativeTransfers === 0 && !state.syncing && state.mountUploads + state.cloudFilesUploads === 0) {
		return ["shellBusyOpenCopiesDetail"]
	}

	return ["shellBusyDetail"]
}

// Ends a sentence without a space before the next one (CJK full-width punctuation).
const FULL_WIDTH_END = /[。！？]$/u

// The confirm's body from its sentences in the current language (`text`). Joined by how each sentence ends, never by the
// language: a key not translated yet falls back to English on its own. No space after a full-width end (Chinese,
// Japanese), one space after anything else (Latin scripts, Korean, Thai).
export function busyDetail(keys: readonly BusyDetailKey[], text: (key: BusyDetailKey) => string): string {
	let detail = ""

	for (const key of keys) {
		const sentence = text(key)

		detail = detail === "" ? sentence : FULL_WIDTH_END.test(detail) ? detail + sentence : `${detail} ${sentence}`
	}

	return detail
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

export type SessionEndCause = "shutdown" | "session-end" | "SIGTERM"

// The OS session ends: powerMonitor's shutdown on macOS and Linux, a window's session-end on Windows, or a SIGTERM (a
// logout, a process manager; nothing says a user is in front of a box). Either way it ends regardless, so nothing may
// ask the user from then on. `onEnd` runs once, with the event that came first.
export function createSessionEnd(onEnd: (source: SessionEndCause) => void): {
	ending: () => boolean
	signaled: () => void
	watchPowerMonitor: (powerMonitor: ShutdownSource) => void
	watchWindow: (window: SessionEndSource) => void
} {
	let ending = false
	const end = (source: SessionEndCause): void => {
		if (!ending) {
			ending = true
			onEnd(source)
		}
	}

	return {
		ending: () => ending,
		signaled: () => {
			end("SIGTERM")
		},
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
