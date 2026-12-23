import path from "node:path"
import type { CancellationToken, Logger, ProgressInfo, UpdateCheckResult, UpdateDownloadedEvent, UpdateInfo } from "electron-updater"
import { errorMessage } from "./atomicFile.ts"

// The first check waits a little, so it never competes with startup; later ones run on an interval.
export const UPDATE_FIRST_CHECK_DELAY_MS = 15 * 1000
export const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000
// Under the e2e tests' feed, so a failed or stalled attempt is retried within the test.
export const TEST_UPDATE_CHECK_INTERVAL_MS = 30 * 1000
// A check or download that moved no data for this long is cancelled. electron-updater's own request timeout never fires
// on Electron's net module, so a stalled connection would otherwise hold every later check back.
export const UPDATE_STALL_MS = 2 * 60 * 1000
// macOS: how long a check waits for Squirrel to take or refuse a download. An answer after that still counts.
export const SQUIRREL_WAIT_MS = 10 * 60 * 1000

// builder-util-runtime's CancellationError message, which electron-updater's aborted requests and downloads fail with.
const CANCELLED_MESSAGE = "cancelled"

export interface UpdateInstallContext {
	platform: NodeJS.Platform
	// The AppImage the app runs from (appImage.ts).
	appImage: string | null
	resourcesPath: string
	exists(file: string): boolean
	read(file: string): string
}

// The package-type values electron-updater has an updater for; the deb and rpm carry theirs in resources.
const LINUX_PACKAGE_TYPES: readonly string[] = ["deb", "rpm", "pacman"]

// Whether this install can take an update. The Windows and Linux zips cannot: Windows installs through elevate.exe, which
// only the NSIS installer brings, and Linux needs a package type or a running AppImage. On macOS the zip and the dmg hold
// the same app.
export function canSelfUpdate({ platform, appImage, resourcesPath, exists, read }: UpdateInstallContext): boolean {
	if (platform === "darwin") {
		return true
	}

	if (platform === "win32") {
		return exists(path.join(resourcesPath, "elevate.exe"))
	}

	const packageType = path.join(resourcesPath, "package-type")

	return (exists(packageType) && LINUX_PACKAGE_TYPES.includes(read(packageType).trim())) || appImage !== null
}

export function updateCheckInterval(testFeed: string | null): number {
	return testFeed === null ? UPDATE_CHECK_INTERVAL_MS : TEST_UPDATE_CHECK_INTERVAL_MS
}

export interface UpdateCheckState {
	checking: boolean
	// The version downloaded and waiting for a restart.
	ready: string | null
}

// A check while one runs would race it. A downloaded update waiting for a restart is checked too: a newer release
// replaces it, and one the feed no longer offers is withdrawn.
export function shouldCheckForUpdate(state: UpdateCheckState): boolean {
	return !state.checking
}

export type UpdateCheckOutcome = "upToDate" | "downloading" | "ready" | "failed"

export type UpdateFailure = "download" | "prepare"

export interface UpdateStatus {
	ready: string | null
	checking: boolean
	// A download in flight (fresh or a replacement): its version and whole percent. On macOS it stays at 100 while Squirrel
	// takes the download.
	downloading: { version: string; percent: number } | null
	// The last check that settled: when, and whether it reached the feed.
	lastCheck: { at: number; ok: boolean } | null
	// Why the update the last check found is not waiting: its download failed or stalled ("download"), or on macOS
	// Squirrel refused it, did not answer or failed to install it ("prepare"). Cleared by the next check that settles or
	// a download that becomes ready.
	failure: UpdateFailure | null
}

export interface UpdaterLog {
	info(message: string): void
	warn(message: string): void
}

export interface Updater {
	// The downloaded version waiting for a restart, if any.
	ready(): string | null
	status(): UpdateStatus
	// Joins a running check, else starts one; resolves when the manifest check settles (not the download).
	checkNow(): Promise<UpdateCheckOutcome>
	// Starts the downloaded update's installer and quits, relaunching after. False when there is nothing to install. An
	// installer that then fails to start (Windows: a declined elevation; macOS: Squirrel's error) is reported through
	// onInstallFailed, and the app keeps running.
	install(): boolean
}

// What is used of electron-updater's autoUpdater.
export interface UpdaterEngine {
	logger: Logger | null
	autoDownload: boolean
	autoInstallOnAppQuit: boolean
	setFeedURL(options: { provider: "generic"; url: string; useMultipleRangeRequest?: boolean }): void
	on(event: "error", listener: (error: Error) => void): unknown
	on(event: "checking-for-update", listener: () => void): unknown
	on(event: "update-available", listener: (info: UpdateInfo) => void): unknown
	on(event: "download-progress", listener: (info: ProgressInfo) => void): unknown
	on(event: "update-downloaded", listener: (event: UpdateDownloadedEvent) => void): unknown
	// Linux: an install, on quit too, gave the AppImage a new name and removed the old file.
	on(event: "appimage-filename-updated", listener: (file: string) => void): unknown
	checkForUpdates(): Promise<Pick<UpdateCheckResult, "isUpdateAvailable" | "updateInfo" | "downloadPromise" | "cancellationToken"> | null>
	// The download a check without autoDownload found.
	downloadUpdate(cancellationToken?: CancellationToken): Promise<string[]>
	// Fails and aborts every request in flight (patches/electron-updater@6.8.12.patch).
	abortRequests(): void
	quitAndInstall(isSilent: boolean, isForceRunAfter: boolean): void
}

export interface NativeUpdaterEvents {
	downloaded(): void
	error(error: Error): void
}

export interface UpdaterDeps {
	log: UpdaterLog
	testFeed: string | null
	load(): Promise<UpdaterEngine>
	// macOS: subscribes to Squirrel.Mac (Electron's autoUpdater). electron-updater reports a download before Squirrel
	// has fetched and verified it, and only Squirrel installs; null elsewhere.
	native: ((events: NativeUpdaterEvents) => void) | null
	now(): number
	// Whenever status() changes; a download's progress only when its whole percent does.
	onChange(): void
	onReady(version: string): void
	// An install that was started did not go ahead: the app keeps running.
	onInstallFailed(): void
}

// A no-progress deadline: every sign of progress pushes it back, and it fires once nothing moved for `ms`.
export interface StallWatch {
	arm(): void
	progress(): void
	disarm(): void
}

export function stallWatch(ms: number, onStall: () => void): StallWatch {
	let timer: ReturnType<typeof setTimeout> | null = null

	return {
		arm: () => {
			if (timer === null) {
				timer = setTimeout(() => {
					timer = null
					onStall()
				}, ms)
			} else {
				timer.refresh()
			}
		},
		progress: () => {
			timer?.refresh()
		},
		disarm: () => {
			if (timer !== null) {
				clearTimeout(timer)
				timer = null
			}
		}
	}
}

// Under a test feed an update installs as soon as it is ready, unless FILEN_DESKTOP_TEST_UPDATE_INSTALL is exactly
// "quit": then it waits for Restart or the next quit, as without a test feed.
export function testInstallMode(value: string | undefined): "ready" | "quit" {
	return value === "quit" ? "quit" : "ready"
}

// The e2e tests (scripts/ci) serve a feed on loopback and point a packaged build at it through
// FILEN_DESKTOP_TEST_UPDATE_FEED. Only an explicit-port http URL on 127.0.0.1 with nothing else in it is taken, so the
// override can never reach a remote feed; signature checks apply to what it serves as to the real feed.
export function testUpdateFeed(value: string | undefined): string | null {
	if (value === undefined) {
		return null
	}

	let url: URL

	try {
		url = new URL(value)
	} catch {
		return null
	}

	if (
		url.protocol !== "http:" ||
		url.hostname !== "127.0.0.1" ||
		url.port === "" ||
		url.username !== "" ||
		url.password !== "" ||
		url.search !== "" ||
		url.hash !== ""
	) {
		return null
	}

	return url.href.endsWith("/") ? url.href : `${url.href}/`
}

// electron-updater's generic provider on the feed electron-builder wrote into app-update.yml; Windows checks the
// installer's signature against the publisher named there. Downloads run in the background and install when the
// user restarts from the page's prompt or on the next quit. The engine loads on first use, so startup never evaluates
// it.
export function startUpdater(deps: UpdaterDeps): Updater {
	const { log, testFeed } = deps
	const state: UpdateCheckState = { checking: false, ready: null }
	// Set with `ready`: a download implies the engine loaded.
	let loaded: UpdaterEngine | null = null
	// macOS: the version electron-updater downloaded and handed to Squirrel, not ready yet.
	let staged: string | null = null
	// macOS: settles once Squirrel took or refused the staged download; the check holds until then, at most
	// SQUIRREL_WAIT_MS.
	let squirrel: PromiseWithResolvers<void> | null = null
	// An install was started and has not failed.
	let installing = false
	// Ready while its check still ran, not announced yet.
	let announce: string | null = null
	// Ends the running check for `reason`, set while one runs.
	let cancelCheck: ((reason: string) => void) | null = null
	// An install asked for while a check ran: the installer starts once that check ended.
	let installAfterCheck: UpdaterEngine | null = null
	// The running check's outcome, set while one runs.
	let phase: PromiseWithResolvers<UpdateCheckOutcome> | null = null
	let downloading: UpdateStatus["downloading"] = null
	let lastCheck: UpdateStatus["lastCheck"] = null
	let failure: UpdateFailure | null = null
	// Outside macOS: the waiting update was withdrawn, so its installer must not run on quit until another is ready.
	let withdrawn = false
	const stall = stallWatch(UPDATE_STALL_MS, () => {
		log.warn(`updater: no progress for ${String(UPDATE_STALL_MS / 1000)} s, cancelling the check`)
		cancelCheck?.("stalled")
	})
	const updaterLog = {
		info: (message?: unknown) => {
			log.info(`updater: ${errorMessage(message)}`)
		},
		warn: (message?: unknown) => {
			log.warn(`updater: ${errorMessage(message)}`)
		},
		error: (message?: unknown) => {
			log.warn(`updater: ${errorMessage(message)}`)
		}
	}

	function startDownloading(version: string): void {
		downloading = { version, percent: 0 }
		deps.onChange()
	}

	function markReady(version: string): void {
		state.ready = version
		downloading = null
		failure = null
		withdrawn = false

		if (loaded !== null) {
			loaded.autoInstallOnAppQuit = true
		}

		deps.onChange()

		// Announced once the check that found it settled: an install started from onReady (the test feed's, at once)
		// then fails as an install, never as the check's error.
		if (state.checking) {
			announce = version
		} else {
			deps.onReady(version)
		}
	}

	function installFailed(message: string): void {
		if (!installing) {
			return
		}

		installing = false
		log.warn(`updater: install failed: ${message}`)
		deps.onInstallFailed()
	}

	function settleSquirrel(): void {
		staged = null
		downloading = null
		squirrel?.resolve()
		squirrel = null
	}

	const loading = deps.load().then(engine => {
		engine.logger = updaterLog
		engine.autoDownload = true
		engine.autoInstallOnAppQuit = true

		if (testFeed !== null) {
			engine.setFeedURL({ provider: "generic", url: testFeed, useMultipleRangeRequest: false })
			log.info(`updater: test feed ${testFeed}`)
		}

		engine.on("checking-for-update", stall.progress)
		engine.on("update-available", info => {
			stall.progress()

			// Without autoDownload the check found the waiting version or a replacement, which the check downloads.
			if (engine.autoDownload) {
				startDownloading(info.version)
			}
		})
		engine.on("download-progress", info => {
			stall.progress()

			const percent = Math.floor(info.percent)

			if (downloading !== null && downloading.percent !== percent) {
				downloading = { version: downloading.version, percent }
				deps.onChange()
			}
		})
		engine.on("update-downloaded", info => {
			// What follows works on the local file (the signature check, Squirrel's fetch) and reports no progress.
			stall.disarm()
			loaded = engine

			if (deps.native === null) {
				markReady(info.version)
			} else {
				// Still on its way until Squirrel took it: shown as a finished download, not as the check.
				downloading = { version: info.version, percent: 100 }
				staged = info.version
				squirrel ??= Promise.withResolvers()
				deps.onChange()
			}
		})
		// Squirrel's errors arrive here too: electron-updater passes them on. One during a check is the check's: an install
		// never starts while a check runs.
		engine.on("error", error => {
			// A cancelled check or download (the watchdog's or an install's abort) is never the installer's failure. Told by
			// builder-util-runtime's fixed message: the bundle renames its class and the error has no name.
			if (!state.checking && error.message !== CANCELLED_MESSAGE) {
				installFailed(error.message)
			}
		})

		deps.native?.({
			downloaded: () => {
				const version = staged

				settleSquirrel()

				if (version !== null) {
					markReady(version)
				}
			},
			error: error => {
				log.warn(`updater: Squirrel: ${error.message}`)
				settleSquirrel()
				// Nothing installs until a later check hands the download to Squirrel again.
				state.ready = null
				failure = "prepare"
				deps.onChange()
				installFailed(error.message)
			}
		})

		return engine
	})

	// Reported by the check that awaits it.
	loading.catch(() => undefined)

	async function squirrelAnswer(): Promise<void> {
		const pending = squirrel

		if (pending === null) {
			return
		}

		let timer: ReturnType<typeof setTimeout> | undefined
		const answered = await Promise.race([
			pending.promise.then(() => true),
			new Promise<boolean>(resolve => {
				timer = setTimeout(() => {
					resolve(false)
				}, SQUIRREL_WAIT_MS)
			})
		])

		clearTimeout(timer)

		if (!answered) {
			log.warn(`updater: Squirrel did not answer within ${String(SQUIRREL_WAIT_MS / 1000)} s`)
			// Nothing waits meanwhile. The staged version stays, so a late answer still makes it ready; the next check hands
			// it over again.
			failure = "prepare"
			pending.resolve()

			if (squirrel === pending) {
				squirrel = null
			}
		}
	}

	function startInstall(engine: UpdaterEngine): void {
		try {
			// Silent on Windows (the NSIS installer runs without its wizard, elevating if needed) and relaunched. A
			// failure to start the installer comes as an error event, at once or (an elevation) later.
			engine.quitAndInstall(true, true)
		} catch (error) {
			installFailed(errorMessage(error))
		}
	}

	function check(): Promise<UpdateCheckOutcome> {
		if (phase !== null && !shouldCheckForUpdate(state)) {
			return phase.promise
		}

		// Its errors would be taken for the installer's.
		if (installing) {
			return Promise.resolve(state.ready === null ? "upToDate" : "ready")
		}

		const current = Promise.withResolvers<UpdateCheckOutcome>()

		phase = current
		state.checking = true
		deps.onChange()
		void run(current)

		return current.promise
	}

	async function run(current: PromiseWithResolvers<UpdateCheckOutcome>): Promise<void> {
		let settled = false

		// Once the manifest check settled: what it found, and when (null: it never asked, so the last check stands).
		function settle(outcome: UpdateCheckOutcome, ok: boolean | null = outcome !== "failed"): void {
			if (settled) {
				return
			}

			settled = true

			if (ok !== null) {
				lastCheck = { at: deps.now(), ok }
				failure = null
			}

			current.resolve(outcome)
			deps.onChange()
		}

		// The watchdog ends the check at once, cancels its download through electron-updater's own token (the download's
		// promise rejects and its partial file is removed), and fails every request the engine has in flight
		// (patches/electron-updater@6.8.12.patch): the manifest's, which no token reaches, and a differential download's
		// ranges. electron-updater hands a later check the pending check or download it still holds, so only a request
		// that ends lets the next check start afresh.
		const stalled = Promise.withResolvers<never>()
		let engine: UpdaterEngine | null = null
		let result: Awaited<ReturnType<UpdaterEngine["checkForUpdates"]>> = null
		// electron-updater's own check, which emits its failure (an abort's too) as an error event before it rejects.
		let engineCheck: Promise<unknown> | null = null
		let cancelled = false

		// A stall may come once nothing awaits it any more.
		stalled.promise.catch(() => undefined)
		cancelCheck = reason => {
			cancelled = true
			stalled.reject(new Error(reason))
			// First, so the download fails as cancelled rather than as an error.
			result?.cancellationToken?.cancel()
			engine?.abortRequests()
		}
		stall.arm()

		try {
			engine = await loading

			// Cancelled while the engine loaded: no request would be there to abort.
			if (cancelled) {
				await stalled.promise
			}

			const waiting = state.ready

			// A waiting update is never fetched again, only replaced by another version (a newer one, or an older one the
			// feed was rolled back to).
			engine.autoDownload = waiting === null
			const checking = engine.checkForUpdates()

			engineCheck = checking
			checking.catch(() => undefined)
			result = await Promise.race([checking, stalled.promise])

			if (result !== null && waiting !== null && state.ready === waiting) {
				if (!result.isUpdateAvailable) {
					state.ready = null

					// macOS: MacUpdater hands a later download to Squirrel only while the flag is on, so it stays; Squirrel
					// may still install the copy it staged on quit.
					if (deps.native === null) {
						withdrawn = true
						engine.autoInstallOnAppQuit = false
						log.warn(`updater: ${waiting} was withdrawn from the feed`)
					} else {
						log.warn(`updater: ${waiting} was withdrawn from the feed; Squirrel may still install it on quit`)
					}

					deps.onChange()
				} else if (result.updateInfo.version !== waiting) {
					state.ready = null
					log.info(`updater: ${waiting} is replaced by ${result.updateInfo.version}`)

					// electron-updater keeps one installer file for every version, so the waiting one is deleted once the
					// newer one downloads: a replacement that then fails leaves nothing to install, and a later quit only
					// logs "No update filepath". Outside macOS nothing installs on quit meanwhile; MacUpdater hands the
					// download to Squirrel only while the flag is on.
					if (deps.native === null) {
						engine.autoInstallOnAppQuit = false
					}

					startDownloading(result.updateInfo.version)
					result = { ...result, downloadPromise: engine.downloadUpdate(result.cancellationToken) }
				}
			}

			// A null result: the updater is inactive (no package it can update) and asked no feed.
			settle(result?.downloadPromise ? "downloading" : state.ready === null ? "upToDate" : "ready", result !== null)

			// Held until the download settles, so the next interval never starts a second one.
			await Promise.race([result?.downloadPromise, stalled.promise])
			await squirrelAnswer()
		} catch (error) {
			// Squirrel was never handed a complete download.
			settleSquirrel()
			log.warn(`updater: check failed: ${errorMessage(error)}`)

			// The manifest was read but its download never arrived (not one cancelled for an install). Squirrel's refusal
			// during this check stays as told.
			if (settled && installAfterCheck === null && state.ready === null) {
				failure ??= "download"
			}
		} finally {
			if (installAfterCheck === null) {
				settle("failed")
			} else {
				// Cancelled for the install, which is no failed check.
				settle(state.ready === null ? "failed" : "ready", null)

				// The installer's errors are told apart from the check's only once electron-updater's check settled (its
				// abort is emitted as an error a few microtasks after this). Bounded by the watchdog: an abort that missed
				// the request (one made after it) is repeated at its expiry, and the wait ends at the next.
				if (engineCheck !== null) {
					const drained = Promise.withResolvers<void>()
					const engineAtAbort = engine

					let aborted = false

					// The first expiry aborts again and waits one more span, so an abort that lands is emitted while the
					// check still runs; only one that missed outright releases the installer.
					cancelCheck = () => {
						if (aborted) {
							drained.resolve()
						} else {
							aborted = true
							engineAtAbort?.abortRequests()
							stall.arm()
						}
					}
					stall.arm()
					await Promise.race([
						engineCheck.then(
							() => undefined,
							() => undefined
						),
						drained.promise
					])
				}
			}

			cancelCheck = null
			stall.disarm()
			state.checking = false
			phase = null
			downloading = null

			if (engine !== null) {
				engine.autoInstallOnAppQuit = !withdrawn
			}

			deps.onChange()

			const version = announce
			const pending = installAfterCheck

			announce = null
			installAfterCheck = null

			if (pending !== null) {
				startInstall(pending)
			} else if (version !== null && state.ready === version) {
				// Squirrel may have refused it since.
				deps.onReady(version)
			}
		}
	}

	const interval = updateCheckInterval(testFeed)

	setTimeout(() => {
		void check()
		setInterval(() => {
			void check()
		}, interval)
	}, UPDATE_FIRST_CHECK_DELAY_MS)

	return {
		ready: () => state.ready,
		status: () => ({ ready: state.ready, checking: state.checking, downloading, lastCheck, failure }),
		checkNow: check,
		install: () => {
			const updater = loaded

			if (state.ready === null || updater === null || installing) {
				return false
			}

			installing = true

			// A running check (the hourly one or an on-demand one while the update waits) is ended first, so every error
			// from here on is the installer's.
			if (cancelCheck !== null) {
				installAfterCheck = updater
				cancelCheck("an install started")
			} else {
				startInstall(updater)
			}

			return true
		}
	}
}
