import { EventEmitter } from "node:events"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Logger, ProgressInfo, UpdateCheckResult, UpdateInfo } from "electron-updater"
import { CancellationToken } from "electron-updater/out/types.js"
import {
	canSelfUpdate,
	type NativeUpdaterEvents,
	shouldCheckForUpdate,
	SQUIRREL_WAIT_MS,
	stallWatch,
	startUpdater,
	TEST_UPDATE_CHECK_INTERVAL_MS,
	testInstallMode,
	testUpdateFeed,
	UPDATE_CHECK_INTERVAL_MS,
	UPDATE_FIRST_CHECK_DELAY_MS,
	UPDATE_STALL_MS,
	updateCheckInterval,
	type UpdaterDeps,
	type UpdaterEngine
} from "../main/updater.ts"

describe("canSelfUpdate", () => {
	const RESOURCES = path.join("opt", "Filen", "resources")

	// `files`: the content of each file in the resources directory.
	function install(platform: NodeJS.Platform, files: Record<string, string>, appImage: string | null = null): boolean {
		const contents = new Map(Object.entries(files).map(([name, content]) => [path.join(RESOURCES, name), content]))

		return canSelfUpdate({
			platform,
			appImage,
			resourcesPath: RESOURCES,
			exists: file => contents.has(file),
			read: file => contents.get(file) ?? ""
		})
	}

	it("on Windows only where the NSIS installer put the helper the update elevates through", () => {
		expect(install("win32", { "elevate.exe": "", "app-update.yml": "" })).toBe(true)
		expect(install("win32", { "app-update.yml": "" })).toBe(false)
	})

	it.each(["deb", "rpm", "pacman", "deb\n"])("on Linux from a package electron-updater installs: %j", packageType => {
		expect(install("linux", { "package-type": packageType })).toBe(true)
	})

	it("on Linux from an AppImage, not from an unpacked zip or a package electron-updater does not know", () => {
		expect(install("linux", { "app-update.yml": "" }, "/home/u/Filen.AppImage")).toBe(true)
		expect(install("linux", { "app-update.yml": "" })).toBe(false)
		expect(install("linux", { "package-type": "apk" })).toBe(false)
	})

	it("always on macOS, whose zip and dmg hold the same app", () => {
		expect(install("darwin", {})).toBe(true)
	})
})

describe("shouldCheckForUpdate", () => {
	it("checks when idle with nothing downloaded", () => {
		expect(shouldCheckForUpdate({ checking: false, ready: null })).toBe(true)
	})

	it("never overlaps a running check or download", () => {
		expect(shouldCheckForUpdate({ checking: true, ready: null })).toBe(false)
	})

	it("checks while an update waits, never while a check runs", () => {
		expect(shouldCheckForUpdate({ checking: false, ready: "4.0.1" })).toBe(true)
		expect(shouldCheckForUpdate({ checking: true, ready: "4.0.1" })).toBe(false)
	})
})

describe("schedule", () => {
	it("checks soon after start, then hourly", () => {
		expect(UPDATE_FIRST_CHECK_DELAY_MS).toBeLessThan(60 * 1000)
		expect(UPDATE_CHECK_INTERVAL_MS).toBe(60 * 60 * 1000)
		expect(updateCheckInterval(null)).toBe(UPDATE_CHECK_INTERVAL_MS)
	})

	it("retries within a test under the test feed", () => {
		expect(updateCheckInterval("http://127.0.0.1:43210/")).toBe(TEST_UPDATE_CHECK_INTERVAL_MS)
		expect(TEST_UPDATE_CHECK_INTERVAL_MS).toBeLessThan(UPDATE_STALL_MS)
	})
})

describe("testUpdateFeed", () => {
	it("takes an explicit-port http feed on 127.0.0.1 and normalises the trailing slash", () => {
		expect(testUpdateFeed("http://127.0.0.1:43210")).toBe("http://127.0.0.1:43210/")
		expect(testUpdateFeed("http://127.0.0.1:43210/feed/")).toBe("http://127.0.0.1:43210/feed/")
	})

	it.each([
		undefined,
		"",
		"not a url",
		"https://127.0.0.1:43210/",
		"http://localhost:43210/",
		"http://127.0.0.2:43210/",
		"http://0.0.0.0:43210/",
		"http://127.0.0.1/",
		"http://user:pass@127.0.0.1:43210/",
		"http://127.0.0.1:43210/?x=1",
		"http://127.0.0.1:43210/#x",
		"http://cdn.filen.io:80/"
	])("refuses %s", value => {
		expect(testUpdateFeed(value)).toBeNull()
	})
})

describe("testInstallMode", () => {
	it("waits for a restart or a quit only for exactly quit", () => {
		expect(testInstallMode("quit")).toBe("quit")
	})

	it.each([undefined, "", "QUIT", "ready"])("installs once ready for %s", value => {
		expect(testInstallMode(value)).toBe("ready")
	})
})

describe("stallWatch", () => {
	beforeEach(() => {
		vi.useFakeTimers()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it("fires once nothing moved for the whole span", () => {
		const onStall = vi.fn()
		const watch = stallWatch(1000, onStall)

		watch.arm()
		vi.advanceTimersByTime(999)
		expect(onStall).not.toHaveBeenCalled()
		vi.advanceTimersByTime(1)
		expect(onStall).toHaveBeenCalledOnce()
	})

	it("is pushed back by progress and silenced by disarm", () => {
		const onStall = vi.fn()
		const watch = stallWatch(1000, onStall)

		watch.arm()
		vi.advanceTimersByTime(800)
		watch.progress()
		vi.advanceTimersByTime(800)
		expect(onStall).not.toHaveBeenCalled()
		watch.disarm()
		vi.advanceTimersByTime(5000)
		expect(onStall).not.toHaveBeenCalled()
	})

	it("ignores progress while disarmed", () => {
		const onStall = vi.fn()
		const watch = stallWatch(1000, onStall)

		watch.progress()
		vi.advanceTimersByTime(5000)
		expect(onStall).not.toHaveBeenCalled()
	})
})

type CheckResult = Pick<UpdateCheckResult, "isUpdateAvailable" | "updateInfo" | "downloadPromise" | "cancellationToken"> | null

function info(version: string): UpdateInfo {
	return { version, files: [], path: "", sha512: "", releaseDate: "" }
}

// What electron-updater's check resolves with when it found `version`; its download is started with autoDownload.
function available(version: string, rest: Pick<UpdateCheckResult, "downloadPromise" | "cancellationToken"> = {}): CheckResult {
	return { isUpdateAvailable: true, updateInfo: info(version), ...rest }
}

// Holds what AppUpdater holds: while a check is pending, checkForUpdates hands back that same promise ("Checking for
// update (already in progress)"), and while a download is pending, a later check's result carries that same download
// ("Downloading update (already in progress)"). Only a request that ends lets a later check start afresh.
class FakeEngine extends EventEmitter implements UpdaterEngine {
	logger: Logger | null = null
	autoDownload = false
	autoInstallOnAppQuit = false
	// The options of the last setFeedURL call.
	feedOptions: { provider: "generic"; url: string; useMultipleRangeRequest?: boolean } | null = null
	// Checks started afresh, not the calls that joined a pending one.
	checks = 0
	// downloadUpdate calls (a download without autoDownload).
	downloads = 0
	installs = 0
	// What the next check resolves with; a check without one waits on a request that never answers.
	nextCheck: (() => Promise<CheckResult>) | null = null
	// What quitAndInstall does besides counting: throw, or emit an error as electron-updater does.
	onInstall: (() => void) | null = null
	// What an aborted request fails with instead of the CancellationError: one the error listener cannot tell from an
	// installer's failure.
	abortError: Error | null = null
	private pending: Promise<CheckResult> | null = null
	private downloading: Promise<string[]> | null = null
	// The download a check without autoDownload found, started by downloadUpdate.
	private offered: Promise<string[]> | null = null
	private readonly inFlight = new Set<CancellationToken>()

	setFeedURL(options: { provider: "generic"; url: string; useMultipleRangeRequest?: boolean }): void {
		this.feedOptions = options
	}

	// A request that never answers (a stalled connection): only abortRequests ends it, with a CancellationError as the
	// patched executor's.
	request<T>(): Promise<T> {
		const token = new CancellationToken()

		this.inFlight.add(token)

		return token
			.createPromise<T>(() => undefined)
			.catch((error: unknown) => {
				throw this.abortError ?? error
			})
	}

	// The manifest request as AppUpdater makes it: GenericProvider.getLatestVersion, getUpdateInfoAndProvider and
	// doCheckForUpdates each await it, so its failure reaches checkForUpdates several microtasks later.
	private async doCheckForUpdates(): Promise<CheckResult> {
		return await this.getUpdateInfoAndProvider()
	}

	private async getUpdateInfoAndProvider(): Promise<CheckResult> {
		return await this.getLatestVersion()
	}

	private async getLatestVersion(): Promise<CheckResult> {
		return await this.request<CheckResult>()
	}

	abortRequests(): void {
		for (const token of this.inFlight) {
			token.cancel()
		}

		this.inFlight.clear()
	}

	checkForUpdates(): Promise<CheckResult> {
		if (this.pending !== null) {
			return this.pending
		}

		this.checks += 1

		const next = this.nextCheck

		this.nextCheck = null

		const check = (next === null ? this.doCheckForUpdates() : next()).then(result => {
			if (result === null) {
				return result
			}

			// Emitted for an available update whether or not it downloads.
			if (result.isUpdateAvailable) {
				this.emit("update-available", result.updateInfo)
			}

			const download = result.downloadPromise

			if (download === undefined || download === null) {
				return result
			}

			if (!this.autoDownload) {
				this.offered = download

				return { ...result, downloadPromise: null }
			}

			return { ...result, downloadPromise: this.track(download) }
		})

		// As AppUpdater.checkForUpdates: every failure, a cancellation too, is emitted as an error before the check rejects.
		const pending = check.then(
			result => {
				this.pending = null

				return result
			},
			(error: unknown) => {
				this.pending = null
				this.emit("error", error)

				throw error
			}
		)

		this.pending = pending

		return pending
	}

	downloadUpdate(cancellationToken?: CancellationToken): Promise<string[]> {
		this.downloads += 1

		const offered = this.offered

		this.offered = null

		return this.track(offered ?? (cancellationToken ?? new CancellationToken()).createPromise<string[]>(() => undefined))
	}

	private track(download: Promise<string[]>): Promise<string[]> {
		if (this.downloading !== null) {
			return this.downloading
		}

		const tracked = download.finally(() => {
			this.downloading = null
		})

		tracked.catch(() => undefined)
		this.downloading = tracked

		return tracked
	}

	progress(percent: number): void {
		const progress: ProgressInfo = { percent, bytesPerSecond: 0, delta: 0, total: 100, transferred: percent }

		this.emit("download-progress", progress)
	}

	quitAndInstall(): void {
		this.installs += 1
		this.onInstall?.()
	}

	downloaded(version: string): void {
		this.emit("update-downloaded", { version, downloadedFile: "/tmp/update", files: [], path: "", sha512: "", releaseDate: "" })
	}
}

interface Harness {
	engine: FakeEngine
	deps: UpdaterDeps
	native: NativeUpdaterEvents | null
	warnings: string[]
	infos: string[]
	onReady: ReturnType<typeof vi.fn<(version: string) => void>>
	onInstallFailed: ReturnType<typeof vi.fn<() => void>>
	onChange: ReturnType<typeof vi.fn<() => void>>
	// What deps.now() returns.
	time: number
}

function harness(options: { mac?: boolean; testFeed?: string | null } = {}): Harness {
	const engine = new FakeEngine()
	const warnings: string[] = []
	const infos: string[] = []
	const onReady = vi.fn<(version: string) => void>()
	const onInstallFailed = vi.fn<() => void>()
	const onChange = vi.fn<() => void>()
	const result: Harness = {
		engine,
		native: null,
		warnings,
		infos,
		onReady,
		onInstallFailed,
		onChange,
		time: 1000,
		deps: {
			log: {
				info: message => {
					infos.push(message)
				},
				warn: message => {
					warnings.push(message)
				}
			},
			testFeed: options.testFeed ?? null,
			load: () => Promise.resolve(engine),
			native:
				options.mac === true
					? events => {
							result.native = events
						}
					: null,
			now: () => result.time,
			onReady,
			onInstallFailed,
			onChange
		}
	}

	return result
}

// A check that finds an update and downloads it once `finish` is called.
function downloadingCheck(engine: FakeEngine, version: string): { token: CancellationToken; finish(): void } {
	const { promise, resolve } = Promise.withResolvers<string[]>()
	const token = new CancellationToken()

	engine.nextCheck = () => Promise.resolve(available(version, { downloadPromise: promise, cancellationToken: token }))

	return {
		token,
		finish: () => {
			engine.downloaded(version)
			resolve([])
		}
	}
}

describe("startUpdater", () => {
	beforeEach(() => {
		vi.useFakeTimers()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it("is ready on electron-updater's download outside macOS", async () => {
		const h = harness()
		const updater = startUpdater(h.deps)
		const download = downloadingCheck(h.engine, "4.0.1")

		await vi.advanceTimersByTimeAsync(UPDATE_FIRST_CHECK_DELAY_MS)
		expect(h.engine.checks).toBe(1)
		expect(h.engine.autoDownload).toBe(true)
		expect(h.engine.autoInstallOnAppQuit).toBe(true)
		download.finish()
		await vi.advanceTimersByTimeAsync(0)
		expect(updater.ready()).toBe("4.0.1")
		expect(h.onReady).toHaveBeenCalledWith("4.0.1")
	})

	it("uses the test feed and its shorter interval", async () => {
		const h = harness({ testFeed: "http://127.0.0.1:43210/" })

		startUpdater(h.deps)
		h.engine.nextCheck = () => Promise.resolve(null)
		await vi.advanceTimersByTimeAsync(UPDATE_FIRST_CHECK_DELAY_MS)
		expect(h.engine.feedOptions?.url).toBe("http://127.0.0.1:43210/")
		expect(h.engine.checks).toBe(1)
		h.engine.nextCheck = () => Promise.resolve(null)
		await vi.advanceTimersByTimeAsync(TEST_UPDATE_CHECK_INTERVAL_MS)
		expect(h.engine.checks).toBe(2)
	})

	it("test feed keeps the shipped options", async () => {
		const h = harness({ testFeed: "http://127.0.0.1:43210/" })

		startUpdater(h.deps)
		h.engine.nextCheck = () => Promise.resolve(null)
		await vi.advanceTimersByTimeAsync(UPDATE_FIRST_CHECK_DELAY_MS)
		expect(h.engine.feedOptions).toEqual({ provider: "generic", url: "http://127.0.0.1:43210/", useMultipleRangeRequest: false })
	})

	describe("watchdog", () => {
		// A download as electron-updater runs it: its promise settles only through its token (a stalled request).
		function stalledDownload(): { token: CancellationToken; result: CheckResult } {
			const token = new CancellationToken()

			return {
				token,
				result: available("4.0.1", { cancellationToken: token, downloadPromise: token.createPromise<string[]>(() => undefined) })
			}
		}

		const stalls = (h: Harness) => h.warnings.filter(line => line.includes("no progress for")).length

		it("ends a check whose manifest moves nothing, and the next check runs afresh", async () => {
			const h = harness()

			startUpdater(h.deps)
			await vi.advanceTimersByTimeAsync(UPDATE_FIRST_CHECK_DELAY_MS)
			await vi.advanceTimersByTimeAsync(UPDATE_STALL_MS - 1)
			expect(stalls(h)).toBe(0)
			await vi.advanceTimersByTimeAsync(1)
			expect(stalls(h)).toBe(1)
			expect(h.warnings.filter(line => line.includes("check failed: stalled"))).toHaveLength(1)

			h.engine.nextCheck = () => Promise.resolve(null)
			await vi.advanceTimersByTimeAsync(UPDATE_CHECK_INTERVAL_MS - UPDATE_STALL_MS)
			// A fresh check, not one that joined the stalled manifest.
			expect(h.engine.checks).toBe(2)
			expect(stalls(h)).toBe(1)
		})

		it("cancels a download that moves nothing through its token, and the next check runs", async () => {
			const h = harness()
			const download = stalledDownload()

			startUpdater(h.deps)
			h.engine.nextCheck = () => Promise.resolve(download.result)
			await vi.advanceTimersByTimeAsync(UPDATE_FIRST_CHECK_DELAY_MS)
			await vi.advanceTimersByTimeAsync(UPDATE_STALL_MS - 1)
			expect(download.token.cancelled).toBe(false)
			await vi.advanceTimersByTimeAsync(1)
			expect(download.token.cancelled).toBe(true)
			await expect(download.result?.downloadPromise).rejects.toThrow("cancelled")
			expect(h.warnings.filter(line => line.includes("check failed:"))).toHaveLength(1)

			const next = downloadingCheck(h.engine, "4.0.2")

			await vi.advanceTimersByTimeAsync(UPDATE_CHECK_INTERVAL_MS - UPDATE_STALL_MS)
			expect(h.engine.checks).toBe(2)
			next.finish()
			await vi.advanceTimersByTimeAsync(0)
			expect(h.onReady).toHaveBeenCalledWith("4.0.2")
		})

		it("fails a stalled differential download, which no token reaches, and the next check downloads afresh", async () => {
			const h = harness()
			const token = new CancellationToken()
			// The range requests ignore the token: only failing the requests ends it.
			const differential = h.engine.request<string[]>()

			startUpdater(h.deps)
			h.engine.nextCheck = () => Promise.resolve(available("4.0.1", { cancellationToken: token, downloadPromise: differential }))
			await vi.advanceTimersByTimeAsync(UPDATE_FIRST_CHECK_DELAY_MS + UPDATE_STALL_MS)
			expect(token.cancelled).toBe(true)
			await expect(differential).rejects.toThrow("cancelled")

			const next = downloadingCheck(h.engine, "4.0.2")

			await vi.advanceTimersByTimeAsync(UPDATE_CHECK_INTERVAL_MS - UPDATE_STALL_MS)
			expect(h.engine.checks).toBe(2)
			next.finish()
			await vi.advanceTimersByTimeAsync(0)
			expect(h.onReady).toHaveBeenCalledWith("4.0.2")
			expect(stalls(h)).toBe(1)
		})

		it("lets a download run as long as it reports progress", async () => {
			const h = harness()
			const download = downloadingCheck(h.engine, "4.0.1")

			startUpdater(h.deps)
			await vi.advanceTimersByTimeAsync(UPDATE_FIRST_CHECK_DELAY_MS)

			for (let i = 0; i < 10; i++) {
				await vi.advanceTimersByTimeAsync(UPDATE_STALL_MS / 2)
				h.engine.progress(i * 10)
			}

			download.finish()
			await vi.advanceTimersByTimeAsync(UPDATE_STALL_MS * 2)
			expect(stalls(h)).toBe(0)
			expect(download.token.cancelled).toBe(false)
		})

		it("stops watching once the download is in", async () => {
			const h = harness({ mac: true })
			const download = downloadingCheck(h.engine, "4.0.1")

			startUpdater(h.deps)
			await vi.advanceTimersByTimeAsync(UPDATE_FIRST_CHECK_DELAY_MS)
			download.finish()
			// Squirrel takes its time; no request of the updater's is involved.
			await vi.advanceTimersByTimeAsync(UPDATE_STALL_MS * 3)
			expect(stalls(h)).toBe(0)
			expect(download.token.cancelled).toBe(false)
		})
	})

	describe("macOS", () => {
		it("is ready only once Squirrel holds the download", async () => {
			const h = harness({ mac: true })
			const updater = startUpdater(h.deps)
			const download = downloadingCheck(h.engine, "4.0.1")

			await vi.advanceTimersByTimeAsync(UPDATE_FIRST_CHECK_DELAY_MS)
			download.finish()
			await vi.advanceTimersByTimeAsync(0)
			expect(updater.ready()).toBeNull()
			expect(updater.install()).toBe(false)
			expect(h.onReady).not.toHaveBeenCalled()

			h.native?.downloaded()
			expect(updater.ready()).toBe("4.0.1")
			await vi.advanceTimersByTimeAsync(0)
			expect(h.onReady).toHaveBeenCalledWith("4.0.1")
		})

		it("holds later checks until Squirrel answers", async () => {
			const h = harness({ mac: true, testFeed: "http://127.0.0.1:43210/" })

			const download = downloadingCheck(h.engine, "4.0.1")

			startUpdater(h.deps)
			await vi.advanceTimersByTimeAsync(UPDATE_FIRST_CHECK_DELAY_MS)
			download.finish()
			await vi.advanceTimersByTimeAsync(SQUIRREL_WAIT_MS - TEST_UPDATE_CHECK_INTERVAL_MS)
			expect(h.engine.checks).toBe(1)

			h.native?.error(new Error("code signature invalid"))
			h.engine.nextCheck = () => Promise.resolve(null)
			await vi.advanceTimersByTimeAsync(TEST_UPDATE_CHECK_INTERVAL_MS)
			expect(h.engine.checks).toBe(2)
		})

		it("a Squirrel that never answers releases the check, and a late answer still counts", async () => {
			const h = harness({ mac: true })
			const updater = startUpdater(h.deps)
			const download = downloadingCheck(h.engine, "4.0.1")

			await vi.advanceTimersByTimeAsync(UPDATE_FIRST_CHECK_DELAY_MS)
			download.finish()
			await vi.advanceTimersByTimeAsync(SQUIRREL_WAIT_MS)
			expect(h.warnings.some(line => line.includes("Squirrel did not answer"))).toBe(true)

			h.engine.nextCheck = () => Promise.resolve(null)
			await vi.advanceTimersByTimeAsync(UPDATE_CHECK_INTERVAL_MS - SQUIRREL_WAIT_MS)
			expect(h.engine.checks).toBe(2)

			h.native?.downloaded()
			expect(updater.ready()).toBe("4.0.1")
			expect(h.onReady).toHaveBeenCalledWith("4.0.1")
		})

		it("shows the download as finished, not as the check, while Squirrel takes it", async () => {
			const h = harness({ mac: true })
			const updater = startUpdater(h.deps)
			const download = downloadingCheck(h.engine, "4.0.1")

			await vi.advanceTimersByTimeAsync(UPDATE_FIRST_CHECK_DELAY_MS)
			download.finish()
			await vi.advanceTimersByTimeAsync(0)
			expect(updater.status().checking).toBe(true)
			expect(updater.status().downloading).toEqual({ version: "4.0.1", percent: 100 })

			h.native?.downloaded()
			expect(updater.status().downloading).toBeNull()
			expect(updater.ready()).toBe("4.0.1")
		})

		it("a download Squirrel refuses is recorded, never read as up to date", async () => {
			const h = harness({ mac: true })
			const updater = startUpdater(h.deps)
			const download = downloadingCheck(h.engine, "4.0.1")

			await vi.advanceTimersByTimeAsync(UPDATE_FIRST_CHECK_DELAY_MS)
			download.finish()
			await vi.advanceTimersByTimeAsync(0)
			h.native?.error(new Error("code signature invalid"))
			await vi.advanceTimersByTimeAsync(0)
			expect(updater.status()).toEqual({
				ready: null,
				checking: false,
				downloading: null,
				lastCheck: { at: 1000, ok: true },
				failure: "prepare"
			})
			expect(h.onInstallFailed).not.toHaveBeenCalled()
		})

		it("a Squirrel refusal stays a failed preparation when the download's promise then rejects", async () => {
			const h = harness({ mac: true })
			const updater = startUpdater(h.deps)
			const download = Promise.withResolvers<string[]>()

			h.engine.nextCheck = () =>
				Promise.resolve(available("4.0.1", { downloadPromise: download.promise, cancellationToken: new CancellationToken() }))
			expect(await updater.checkNow()).toBe("downloading")
			h.native?.error(new Error("code signature invalid"))
			download.reject(new Error("code signature invalid"))
			await vi.advanceTimersByTimeAsync(0)
			expect(updater.status().checking).toBe(false)
			expect(updater.status().failure).toBe("prepare")
		})

		it("a Squirrel that never answers is recorded until a late answer makes the update ready", async () => {
			const h = harness({ mac: true })
			const updater = startUpdater(h.deps)
			const download = downloadingCheck(h.engine, "4.0.1")

			await vi.advanceTimersByTimeAsync(UPDATE_FIRST_CHECK_DELAY_MS)
			download.finish()
			await vi.advanceTimersByTimeAsync(SQUIRREL_WAIT_MS)
			expect(updater.status().downloading).toBeNull()
			expect(updater.status().failure).toBe("prepare")

			h.native?.downloaded()
			expect(updater.status().failure).toBeNull()
			expect(updater.ready()).toBe("4.0.1")
		})

		it("a Squirrel error during the install clears ready and reports the failure", async () => {
			const h = harness({ mac: true })
			const updater = startUpdater(h.deps)
			const download = downloadingCheck(h.engine, "4.0.1")

			await vi.advanceTimersByTimeAsync(UPDATE_FIRST_CHECK_DELAY_MS)
			download.finish()
			await vi.advanceTimersByTimeAsync(0)
			h.native?.downloaded()
			h.engine.onInstall = () => {
				queueMicrotask(() => {
					const error = new Error("Squirrel could not install")

					// MacUpdater passes Squirrel's error on, after its own listener saw it.
					h.engine.emit("error", error)
					h.native?.error(error)
				})
			}

			expect(updater.install()).toBe(true)
			await vi.advanceTimersByTimeAsync(0)
			expect(h.onInstallFailed).toHaveBeenCalledOnce()
			expect(updater.ready()).toBeNull()
			// Told apart from a failed download: the update arrived, Squirrel did not install it.
			expect(updater.status().failure).toBe("prepare")
			expect(updater.install()).toBe(false)
		})
	})

	describe("while an update waits", () => {
		// 4.0.1 downloaded and ready, its check settled.
		async function waiting(h: Harness) {
			const updater = startUpdater(h.deps)
			const download = downloadingCheck(h.engine, "4.0.1")

			await vi.advanceTimersByTimeAsync(UPDATE_FIRST_CHECK_DELAY_MS)
			download.finish()
			await vi.advanceTimersByTimeAsync(0)

			if (h.native !== null) {
				h.native.downloaded()
				await vi.advanceTimersByTimeAsync(0)
			}

			expect(updater.ready()).toBe("4.0.1")

			return updater
		}

		it("keeps checking hourly while an update waits", async () => {
			const h = harness()

			await waiting(h)

			let autoDownload: boolean | null = null

			h.engine.nextCheck = () => {
				autoDownload = h.engine.autoDownload

				return Promise.resolve(available("4.0.1"))
			}
			await vi.advanceTimersByTimeAsync(UPDATE_CHECK_INTERVAL_MS)
			expect(h.engine.checks).toBe(2)
			expect(autoDownload).toBe(false)
		})

		it("a re-check that finds the waiting version downloads nothing", async () => {
			const h = harness()
			const updater = await waiting(h)
			const offered = vi.fn()

			h.engine.on("update-available", offered)
			downloadingCheck(h.engine, "4.0.1")
			expect(await updater.checkNow()).toBe("ready")
			await vi.advanceTimersByTimeAsync(0)
			expect(offered).toHaveBeenCalledOnce()
			expect(h.engine.downloads).toBe(0)
			expect(updater.ready()).toBe("4.0.1")
			expect(updater.status().downloading).toBeNull()
		})

		it("a newer version replaces the waiting one", async () => {
			const h = harness()
			const updater = await waiting(h)
			const download = downloadingCheck(h.engine, "4.0.2")

			h.onReady.mockClear()
			expect(await updater.checkNow()).toBe("downloading")
			expect(h.engine.downloads).toBe(1)
			expect(updater.ready()).toBeNull()
			expect(updater.status().downloading).toEqual({ version: "4.0.2", percent: 0 })
			expect(h.engine.autoInstallOnAppQuit).toBe(false)
			expect(h.infos.filter(line => line.includes(" is replaced by "))).toEqual(["updater: 4.0.1 is replaced by 4.0.2"])

			h.onChange.mockClear()
			h.engine.progress(41.7)
			expect(updater.status().downloading).toEqual({ version: "4.0.2", percent: 41 })
			expect(h.onChange).toHaveBeenCalledOnce()
			h.engine.progress(41.9)
			expect(h.onChange).toHaveBeenCalledOnce()

			download.finish()
			await vi.advanceTimersByTimeAsync(0)
			expect(updater.ready()).toBe("4.0.2")
			expect(updater.status().downloading).toBeNull()
			expect(h.engine.autoInstallOnAppQuit).toBe(true)
			expect(h.onReady).toHaveBeenCalledExactlyOnceWith("4.0.2")
		})

		it("a feed rolled back to an older version replaces the waiting one with it", async () => {
			const h = harness()
			const updater = await waiting(h)
			const download = downloadingCheck(h.engine, "4.0.0")

			expect(await updater.checkNow()).toBe("downloading")
			expect(h.engine.downloads).toBe(1)
			download.finish()
			await vi.advanceTimersByTimeAsync(0)
			expect(updater.ready()).toBe("4.0.0")
		})

		it("an install's abort that misses the manifest request holds the installer until the watchdog's abort lands", async () => {
			const h = harness()
			const updater = await waiting(h)
			// The manifest request is made only after the install's abort (a retry's sleep), so that abort misses it.
			const retry = Promise.withResolvers<void>()

			h.engine.nextCheck = async () => {
				await retry.promise

				return h.engine.request<CheckResult>()
			}
			h.engine.abortError = new Error("aborted")

			const recheck = updater.checkNow()

			await vi.advanceTimersByTimeAsync(0)
			expect(updater.install()).toBe(true)
			expect(await recheck).toBe("ready")
			retry.resolve()
			await vi.advanceTimersByTimeAsync(0)
			expect(h.engine.installs).toBe(0)
			// The watchdog's abort fails the request; its error is emitted while the check still runs.
			await vi.advanceTimersByTimeAsync(UPDATE_STALL_MS)
			expect(h.onInstallFailed).not.toHaveBeenCalled()
			expect(h.engine.installs).toBe(1)
		})

		it("an abort that never lands releases the installer after another watchdog span", async () => {
			const h = harness()
			const updater = await waiting(h)
			const never = Promise.withResolvers<CheckResult>()

			// A request no abort reaches.
			h.engine.nextCheck = () => never.promise
			updater.checkNow()
			await vi.advanceTimersByTimeAsync(0)
			expect(updater.install()).toBe(true)
			await vi.advanceTimersByTimeAsync(UPDATE_STALL_MS)
			expect(h.engine.installs).toBe(0)
			await vi.advanceTimersByTimeAsync(UPDATE_STALL_MS)
			expect(h.engine.installs).toBe(1)
		})

		it("a check cancelled while the engine loads asks no feed", async () => {
			const h = harness()
			const load = Promise.withResolvers<UpdaterEngine>()

			h.deps.load = () => load.promise

			const updater = startUpdater(h.deps)
			const check = updater.checkNow()

			await vi.advanceTimersByTimeAsync(UPDATE_STALL_MS)
			load.resolve(h.engine)
			expect(await check).toBe("failed")
			await vi.advanceTimersByTimeAsync(0)
			expect(h.engine.checks).toBe(0)
			expect(h.warnings.some(line => line.includes("check failed: stalled"))).toBe(true)
		})

		it("a failed replacement leaves nothing waiting and install-on-quit back on", async () => {
			const h = harness()
			const updater = await waiting(h)
			const download = Promise.withResolvers<string[]>()

			h.engine.nextCheck = () =>
				Promise.resolve(available("4.0.2", { downloadPromise: download.promise, cancellationToken: new CancellationToken() }))
			expect(await updater.checkNow()).toBe("downloading")
			download.reject(new Error("404"))
			await vi.advanceTimersByTimeAsync(0)
			expect(updater.ready()).toBeNull()
			expect(updater.status().downloading).toBeNull()
			expect(updater.status().lastCheck).toEqual({ at: 1000, ok: true })
			// Never read as up to date: the newer version failed to arrive.
			expect(updater.status().failure).toBe("download")
			// electron-updater deleted the old installer with the failed download: a quit only logs "No update filepath".
			expect(h.engine.autoInstallOnAppQuit).toBe(true)
			expect(h.warnings.some(line => line.includes("check failed: 404"))).toBe(true)
		})

		it("an install during a re-check ends the check first, so the installer's errors are reported", async () => {
			const h = harness()
			const updater = await waiting(h)
			// The re-check's manifest never answers.
			const recheck = updater.checkNow()

			await vi.advanceTimersByTimeAsync(0)
			expect(h.engine.checks).toBe(2)
			expect(updater.install()).toBe(true)
			expect(h.engine.installs).toBe(0)
			// Cancelled for the install: not a failed check, so the last check stands.
			expect(await recheck).toBe("ready")
			expect(updater.status().lastCheck).toEqual({ at: 1000, ok: true })
			await vi.advanceTimersByTimeAsync(0)
			expect(h.engine.installs).toBe(1)
			// The aborted manifest's cancellation is the check's, not the installer's.
			expect(h.onInstallFailed).not.toHaveBeenCalled()
			expect(h.warnings.some(line => line.includes("check failed: an install started"))).toBe(true)

			// No check starts while the install is pending.
			expect(await updater.checkNow()).toBe("ready")
			await vi.advanceTimersByTimeAsync(UPDATE_CHECK_INTERVAL_MS)
			expect(h.engine.checks).toBe(2)

			// A declined elevation.
			h.engine.emit("error", new Error("elevate.exe exited with code 1223"))
			expect(h.onInstallFailed).toHaveBeenCalledOnce()
			expect(updater.ready()).toBe("4.0.1")
			expect(updater.install()).toBe(true)
			expect(h.engine.installs).toBe(2)
		})

		it("install is refused while a newer version replaces the waiting one", async () => {
			const h = harness()
			const updater = await waiting(h)

			downloadingCheck(h.engine, "4.0.2")
			await updater.checkNow()
			expect(updater.install()).toBe(false)
			expect(h.engine.installs).toBe(0)
		})

		it("on macOS a replacement keeps install-on-quit on so Squirrel takes the new download", async () => {
			const h = harness({ mac: true })
			const updater = await waiting(h)
			const download = downloadingCheck(h.engine, "4.0.2")

			expect(await updater.checkNow()).toBe("downloading")
			expect(h.engine.autoInstallOnAppQuit).toBe(true)
			download.finish()
			await vi.advanceTimersByTimeAsync(0)
			expect(h.engine.autoInstallOnAppQuit).toBe(true)
			expect(updater.ready()).toBeNull()
			// Squirrel fetches the local file: shown as a finished download until it took it.
			expect(updater.status().downloading).toEqual({ version: "4.0.2", percent: 100 })
			h.native?.downloaded()
			expect(updater.ready()).toBe("4.0.2")
			expect(updater.status().downloading).toBeNull()
			await vi.advanceTimersByTimeAsync(0)
			expect(h.engine.autoInstallOnAppQuit).toBe(true)
			expect(h.onReady).toHaveBeenLastCalledWith("4.0.2")
		})

		it("a feed that no longer offers the waiting version withdraws it", async () => {
			const h = harness()
			const updater = await waiting(h)

			h.engine.nextCheck = () => Promise.resolve({ isUpdateAvailable: false, updateInfo: info("4.0.1") })
			expect(await updater.checkNow()).toBe("upToDate")
			await vi.advanceTimersByTimeAsync(0)
			expect(updater.ready()).toBeNull()
			expect(h.engine.autoInstallOnAppQuit).toBe(false)
			expect(h.warnings.some(line => line.includes("withdrawn"))).toBe(true)

			// Stays off through later checks that find nothing, so the withdrawn installer never runs on quit.
			h.engine.nextCheck = () => Promise.resolve({ isUpdateAvailable: false, updateInfo: info("4.0.1") })
			await updater.checkNow()
			await vi.advanceTimersByTimeAsync(0)
			expect(h.engine.autoInstallOnAppQuit).toBe(false)
		})

		it("a macOS withdrawal keeps install-on-quit on, so the next download still reaches Squirrel", async () => {
			const h = harness({ mac: true })
			const updater = await waiting(h)

			h.engine.nextCheck = () => Promise.resolve({ isUpdateAvailable: false, updateInfo: info("4.0.1") })
			await updater.checkNow()
			await vi.advanceTimersByTimeAsync(0)
			expect(updater.ready()).toBeNull()
			expect(h.engine.autoInstallOnAppQuit).toBe(true)

			const download = downloadingCheck(h.engine, "4.0.2")

			expect(await updater.checkNow()).toBe("downloading")
			download.finish()
			await vi.advanceTimersByTimeAsync(0)
			h.native?.downloaded()
			await vi.advanceTimersByTimeAsync(0)
			expect(updater.ready()).toBe("4.0.2")
			expect(updater.status().checking).toBe(false)
		})

		it("a failed or stalled re-check keeps the waiting update", async () => {
			const h = harness()
			const updater = await waiting(h)

			h.engine.nextCheck = () => Promise.reject(new Error("500"))
			h.time = 5000
			expect(await updater.checkNow()).toBe("failed")
			await vi.advanceTimersByTimeAsync(0)
			expect(updater.ready()).toBe("4.0.1")
			expect(updater.status().lastCheck).toEqual({ at: 5000, ok: false })

			// No answer: the watchdog ends it.
			const stalled = updater.checkNow()

			h.time = 9000
			await vi.advanceTimersByTimeAsync(UPDATE_STALL_MS)
			expect(await stalled).toBe("failed")
			expect(updater.ready()).toBe("4.0.1")
			expect(h.engine.autoInstallOnAppQuit).toBe(true)
			expect(updater.status().lastCheck).toEqual({ at: 9000, ok: false })
		})

		it("a download that fails after the manifest is recorded until the next check settles", async () => {
			const h = harness()
			const updater = startUpdater(h.deps)
			const download = Promise.withResolvers<string[]>()

			h.engine.nextCheck = () =>
				Promise.resolve(available("4.0.1", { downloadPromise: download.promise, cancellationToken: new CancellationToken() }))
			expect(await updater.checkNow()).toBe("downloading")
			expect(updater.status().failure).toBeNull()
			h.onChange.mockClear()
			download.reject(new Error("ENOSPC"))
			await vi.advanceTimersByTimeAsync(0)
			expect(updater.status()).toEqual({
				ready: null,
				checking: false,
				downloading: null,
				lastCheck: { at: 1000, ok: true },
				failure: "download"
			})
			expect(h.onChange).toHaveBeenCalled()

			h.engine.nextCheck = () => Promise.resolve({ isUpdateAvailable: false, updateInfo: info("4.0.0") })
			h.time = 5000
			expect(await updater.checkNow()).toBe("upToDate")
			expect(updater.status().failure).toBeNull()
			expect(updater.status().lastCheck).toEqual({ at: 5000, ok: true })
		})

		it("a download cancelled for an install is no failed download", async () => {
			const h = harness()
			const updater = await waiting(h)
			const recheck = updater.checkNow()

			await vi.advanceTimersByTimeAsync(0)
			expect(updater.install()).toBe(true)
			await recheck
			await vi.advanceTimersByTimeAsync(0)
			expect(updater.status().failure).toBeNull()
		})

		it("records the last successful check", async () => {
			const h = harness()
			const updater = startUpdater(h.deps)

			expect(updater.status()).toEqual({ ready: null, checking: false, downloading: null, lastCheck: null, failure: null })
			h.engine.nextCheck = () => Promise.resolve({ isUpdateAvailable: false, updateInfo: info("4.0.0") })
			expect(await updater.checkNow()).toBe("upToDate")
			await vi.advanceTimersByTimeAsync(0)
			expect(updater.status().lastCheck).toEqual({ at: 1000, ok: true })
			expect(updater.status().checking).toBe(false)
		})

		it("checkNow joins a running check and reports its outcome", async () => {
			const h = harness()
			const updater = startUpdater(h.deps)
			const answer = Promise.withResolvers<CheckResult>()

			h.engine.nextCheck = () => answer.promise

			const first = updater.checkNow()
			const second = updater.checkNow()

			expect(updater.status().checking).toBe(true)
			answer.resolve(null)
			expect(await first).toBe("upToDate")
			expect(await second).toBe("upToDate")
			expect(h.engine.checks).toBe(1)
			// An inactive updater (null) asked no feed.
			expect(updater.status().lastCheck).toEqual({ at: 1000, ok: false })

			await vi.advanceTimersByTimeAsync(0)

			const download = downloadingCheck(h.engine, "4.0.1")

			expect(await updater.checkNow()).toBe("downloading")
			expect(updater.status().downloading).toEqual({ version: "4.0.1", percent: 0 })
			expect(updater.ready()).toBeNull()
			download.finish()
			await vi.advanceTimersByTimeAsync(0)
			expect(updater.ready()).toBe("4.0.1")
		})
	})

	describe("install", () => {
		async function readyUpdater(h: Harness) {
			const updater = startUpdater(h.deps)
			const download = downloadingCheck(h.engine, "4.0.1")

			await vi.advanceTimersByTimeAsync(UPDATE_FIRST_CHECK_DELAY_MS)
			download.finish()
			await vi.advanceTimersByTimeAsync(0)

			return updater
		}

		it("has nothing to install before a download", () => {
			const h = harness()

			expect(startUpdater(h.deps).install()).toBe(false)
			expect(h.engine.installs).toBe(0)
		})

		it("starts the silent installer once, relaunching after", async () => {
			const h = harness()
			const updater = await readyUpdater(h)
			const quitAndInstall = vi.spyOn(h.engine, "quitAndInstall")

			expect(updater.install()).toBe(true)
			expect(quitAndInstall).toHaveBeenCalledWith(true, true)
			expect(updater.install()).toBe(false)
			expect(h.onInstallFailed).not.toHaveBeenCalled()
		})

		it("a declined elevation reported later keeps the update for another try", async () => {
			const h = harness()
			const updater = await readyUpdater(h)
			const elevation = Promise.withResolvers<void>()

			h.engine.onInstall = () => {
				void elevation.promise.then(() => h.engine.emit("error", new Error("elevate.exe exited with code 1223")))
			}

			expect(updater.install()).toBe(true)
			expect(h.onInstallFailed).not.toHaveBeenCalled()
			elevation.resolve()
			await vi.advanceTimersByTimeAsync(0)
			expect(h.onInstallFailed).toHaveBeenCalledOnce()
			expect(updater.ready()).toBe("4.0.1")
			expect(updater.install()).toBe(true)
			expect(h.engine.installs).toBe(2)
		})

		it("an installer failing at once is reported", async () => {
			const h = harness()
			const updater = await readyUpdater(h)

			h.engine.onInstall = () => {
				throw new Error("spawn ENOENT")
			}

			expect(updater.install()).toBe(true)
			expect(h.onInstallFailed).toHaveBeenCalledOnce()
			expect(h.warnings.some(line => line.includes("install failed: spawn ENOENT"))).toBe(true)
		})

		it("an error of a check during an install is not an install failure", async () => {
			const h = harness()
			const updater = startUpdater(h.deps)
			const download = downloadingCheck(h.engine, "4.0.1")

			await vi.advanceTimersByTimeAsync(UPDATE_FIRST_CHECK_DELAY_MS)
			// Ready while the check that downloaded it still runs.
			h.engine.downloaded("4.0.1")
			expect(updater.install()).toBe(true)
			h.engine.emit("error", new Error("net::ERR_INTERNET_DISCONNECTED"))
			expect(h.onInstallFailed).not.toHaveBeenCalled()
			download.finish()
			await vi.advanceTimersByTimeAsync(0)
			expect(h.engine.installs).toBe(1)
		})

		it("announces the update once its check settled, so an install started from there fails as an install", async () => {
			const h = harness({ testFeed: "http://127.0.0.1:43210/" })
			const download = downloadingCheck(h.engine, "4.0.1")
			const updater = startUpdater(h.deps)

			// The test feed's path: onReady installs at once, and electron-updater reports the failed install as an error.
			h.onReady.mockImplementation(() => {
				expect(updater.install()).toBe(true)
			})
			h.engine.onInstall = () => {
				h.engine.emit("error", new Error("Command failed: mv"))
			}
			await vi.advanceTimersByTimeAsync(UPDATE_FIRST_CHECK_DELAY_MS)
			h.engine.downloaded("4.0.1")
			expect(updater.ready()).toBe("4.0.1")
			expect(h.onReady).not.toHaveBeenCalled()
			download.finish()
			await vi.advanceTimersByTimeAsync(0)
			expect(h.onReady).toHaveBeenCalledOnce()
			expect(h.onInstallFailed).toHaveBeenCalledOnce()
			expect(h.warnings.some(line => line.includes("install failed: Command failed: mv"))).toBe(true)
		})

		it("an error outside an install is not an install failure", async () => {
			const h = harness()

			await readyUpdater(h)
			h.engine.emit("error", new Error("Cannot check for updates"))
			expect(h.onInstallFailed).not.toHaveBeenCalled()
		})
	})
})
