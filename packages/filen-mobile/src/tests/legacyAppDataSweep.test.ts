import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { app } = vi.hoisted(() => ({
	app: { inUse: true, sessionActive: true, waiting: [] as (() => void)[] }
}))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/auth", () => ({ default: { isSessionActive: () => app.sessionActive } }))
vi.mock("@/lib/unlockedForeground", () => ({
	whenUnlockedForeground: () => (app.inUse ? Promise.resolve() : new Promise<void>(resolve => app.waiting.push(resolve)))
}))

const DOCUMENT = "file:///document"
const KEY_FILES = [`${DOCUMENT}/mmkv/iofilenapp_mmkv_v1`, `${DOCUMENT}/mmkv/iofilenapp_mmkv_v1.crc`]
const LEGACY_DIRECTORIES = [
	`${DOCUMENT}/filenv3_offlineAvailableFiles`,
	`${DOCUMENT}/filenv3_databases`,
	`${DOCUMENT}/filenv3_thumbnails_v3`
]
const KEPT = [
	DOCUMENT,
	`${DOCUMENT}/mmkv`,
	`${DOCUMENT}/mmkv/v1`,
	`${DOCUMENT}/mmkv/v1/securestore.fallback.mmkv`,
	`${DOCUMENT}/secureStore`,
	`${DOCUMENT}/secureStore/v1`,
	`${DOCUMENT}/offline`,
	`${DOCUMENT}/offline/filenv3_name`,
	`${DOCUMENT}/sqlite`,
	`${DOCUMENT}/sqlite/kv.db`,
	`${DOCUMENT}/auth.json`,
	`${DOCUMENT}/Downloads`,
	`${DOCUMENT}/Downloads/filenv3_mine.txt`
]
const KEPT_DIRECTORIES = ["", "/mmkv", "/mmkv/v1", "/secureStore", "/offline", "/sqlite", "/Downloads"].map(path => `${DOCUMENT}${path}`)

function setInUse(inUse: boolean): void {
	app.inUse = inUse

	if (inUse) {
		for (const resolve of app.waiting.splice(0)) {
			resolve()
		}
	}
}

// Fresh modules per test: the once-flag is module state. The mocks are reached through the mocked specifiers, so
// they are the same in-memory fs the module under test uses.
async function importSweep() {
	vi.resetModules()

	const { sweepLegacyAppData } = await import("@/lib/legacyAppDataSweep")
	const mock = (await import("expo-file-system")) as unknown as typeof import("@/tests/mocks/expoFileSystem")
	const legacy = (await import("expo-file-system/legacy")) as unknown as typeof import("@/tests/mocks/expoFileSystemLegacy")
	const logger = ((await import("@/lib/logger")) as unknown as typeof import("@/tests/mocks/logger")).default

	mock.fs.clear()
	logger.warn.mockClear()

	const deleted: string[] = []
	const failing = new Set<string>()
	const hooks = { onDelete: (_uri: string): void | Promise<void> => {} }
	const realDelete = mock.File.prototype.delete

	vi.spyOn(mock.File.prototype, "delete").mockImplementation(function (this: InstanceType<typeof mock.File>): void {
		deleted.push(this.uri)

		if (failing.has(this.uri)) {
			throw new Error("EBUSY")
		}

		realDelete.call(this)
	})
	// Blocks the JS thread for the whole tree, so the sweep must not use it.
	vi.spyOn(mock.Directory.prototype, "delete").mockImplementation(function (this: { uri: string }): void {
		deleted.push(`blocking ${this.uri}`)
	})

	const realDeleteAsync = legacy.deleteAsync.getMockImplementation()

	legacy.deleteAsync.mockImplementation(async (uri, options) => {
		deleted.push(uri)
		await hooks.onDelete(uri)

		if (failing.has(uri)) {
			throw new Error("EBUSY")
		}

		await realDeleteAsync?.(uri, options)
	})

	return { sweep: sweepLegacyAppData, mock, logger, deleted, failing, hooks }
}

function seed(fs: Map<string, Uint8Array | "dir">): void {
	for (const uri of KEPT) {
		fs.set(uri, KEPT_DIRECTORIES.includes(uri) ? "dir" : new Uint8Array([1]))
	}

	for (const uri of KEY_FILES) {
		fs.set(uri, new Uint8Array([1]))
	}

	for (const uri of LEGACY_DIRECTORIES) {
		fs.set(uri, "dir")
		fs.set(`${uri}/content`, new Uint8Array([1]))
	}
}

beforeEach(() => {
	vi.useFakeTimers()
	app.inUse = true
	app.sessionActive = true
	app.waiting = []
})

afterEach(() => {
	vi.useRealTimers()
	vi.restoreAllMocks()
})

describe("sweepLegacyAppData", () => {
	it("deletes every 3.x entry and nothing else", async () => {
		const { sweep, mock, logger } = await importSweep()

		seed(mock.fs)

		const done = sweep()

		await vi.runAllTimersAsync()
		await done

		expect([...mock.fs.keys()].sort()).toEqual([...KEPT].sort())
		expect(logger.warn).not.toHaveBeenCalled()
	})

	it("deletes the key files first, then the directories one at a time off the JS thread", async () => {
		const { sweep, mock, deleted, hooks } = await importSweep()
		const finish: (() => void)[] = []

		seed(mock.fs)
		hooks.onDelete = () => new Promise<void>(resolve => finish.push(resolve))

		const done = sweep()

		await vi.advanceTimersByTimeAsync(0)

		expect(deleted).toEqual(KEY_FILES)

		for (const [index] of LEGACY_DIRECTORIES.entries()) {
			await vi.runAllTimersAsync()

			expect(deleted).toEqual([...KEY_FILES, ...LEGACY_DIRECTORIES.slice(0, index + 1)])

			finish[index]?.()
		}

		await done

		expect(deleted).toEqual([...KEY_FILES, ...LEGACY_DIRECTORIES])
	})

	it("deletes nothing until the app is in use, and pauses when it leaves the foreground", async () => {
		const { sweep, mock, deleted, hooks } = await importSweep()

		seed(mock.fs)
		setInUse(false)

		const done = sweep()

		await vi.runAllTimersAsync()

		expect(deleted).toEqual([])

		hooks.onDelete = uri => {
			if (uri === LEGACY_DIRECTORIES[0]) {
				setInUse(false)
			}
		}
		setInUse(true)
		await vi.runAllTimersAsync()

		expect(deleted).toEqual([...KEY_FILES, LEGACY_DIRECTORIES[0]])

		setInUse(true)
		await vi.runAllTimersAsync()
		await done

		expect(deleted).toEqual([...KEY_FILES, ...LEGACY_DIRECTORIES])
	})

	it("deletes nothing when the user signed out before the app was in use", async () => {
		const { sweep, mock, deleted } = await importSweep()

		seed(mock.fs)
		setInUse(false)

		const done = sweep()

		app.sessionActive = false
		setInUse(true)
		await vi.runAllTimersAsync()
		await done

		expect(deleted).toEqual([])
	})

	it("stops when the user signs out midway", async () => {
		const { sweep, mock, deleted, hooks } = await importSweep()

		seed(mock.fs)
		hooks.onDelete = uri => {
			if (uri === LEGACY_DIRECTORIES[0]) {
				app.sessionActive = false
			}
		}

		const done = sweep()

		await vi.runAllTimersAsync()
		await done

		expect(deleted).toEqual([...KEY_FILES, LEGACY_DIRECTORIES[0]])
	})

	it("goes on past an entry that cannot be deleted", async () => {
		const { sweep, mock, logger, failing } = await importSweep()
		const stuckFile = `${DOCUMENT}/mmkv/iofilenapp_mmkv_v1`
		const stuckDirectory = `${DOCUMENT}/filenv3_offlineAvailableFiles`

		seed(mock.fs)
		failing.add(stuckFile)
		failing.add(stuckDirectory)

		const done = sweep()

		await vi.runAllTimersAsync()
		await expect(done).resolves.toBeUndefined()

		expect([...mock.fs.keys()].sort()).toEqual([...KEPT, stuckFile, stuckDirectory, `${stuckDirectory}/content`].sort())
		expect(logger.warn).toHaveBeenCalledTimes(2)
	})

	it("contains a listing failure", async () => {
		const { sweep, mock, logger } = await importSweep()

		seed(mock.fs)
		vi.spyOn(mock.Directory.prototype, "list").mockImplementation(() => {
			throw new Error("EIO")
		})

		const done = sweep()

		await vi.runAllTimersAsync()
		await expect(done).resolves.toBeUndefined()

		expect(logger.warn).toHaveBeenCalledTimes(1)
	})

	it("runs once per process", async () => {
		const { sweep, mock, deleted } = await importSweep()

		seed(mock.fs)

		const done = Promise.all([sweep(), sweep()])

		await vi.runAllTimersAsync()
		await done

		expect(deleted).toHaveLength(KEY_FILES.length + LEGACY_DIRECTORIES.length)

		seed(mock.fs)

		const again = sweep()

		await vi.runAllTimersAsync()
		await again

		expect(deleted).toHaveLength(KEY_FILES.length + LEGACY_DIRECTORIES.length)
	})

	it("does nothing when no 3.x data exists", async () => {
		const { sweep, mock, logger, deleted } = await importSweep()

		mock.fs.set(DOCUMENT, "dir")

		const done = sweep()

		await vi.runAllTimersAsync()
		await expect(done).resolves.toBeUndefined()

		expect(deleted).toEqual([])
		expect(logger.warn).not.toHaveBeenCalled()
	})
})
