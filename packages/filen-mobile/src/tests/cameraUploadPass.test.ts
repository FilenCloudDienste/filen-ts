import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

// Whole camera-upload passes against a stateful destination: what one pass uploads is what the next one
// lists. The ledger and the transfer scopes are the real ones, and hashes follow the file's bytes.

// @ts-expect-error __DEV__ is a React Native global
globalThis.__DEV__ = true

type RemoteEntry = { uuid: string; name: string; bytes: string; created: bigint; modified: bigint; size: bigint; hash: ArrayBuffer | undefined }
type Upload = { path: string; bytes: string; settle: (completed: boolean) => void; signal: AbortSignal }

const H = vi.hoisted(() => ({
	kv: new Map<string, string>(),
	kvReadFails: false,
	remote: new Map<string, unknown>(),
	uploads: [] as unknown[],
	config: {} as Record<string, unknown>,
	convertHeic: false,
	reuploadDeleted: false,
	batteryState: 2,
	// Runs for each upload once it is registered; without it uploads complete on their own.
	onUpload: null as null | ((upload: unknown) => void | Promise<void>),
	onBattery: null as null | ((event: { batteryState: number }) => void),
	manipulate: vi.fn()
}))

vi.mock("expo-media-library/next", async () => await import("@/tests/mocks/expoMediaLibrary"))
vi.mock("expo-media-library/legacy", async () => await import("@/tests/mocks/expoMediaLibraryLegacy"))
vi.mock("@preeternal/react-native-file-hash", async () => await import("@/tests/mocks/reactNativeFileHash"))
vi.mock("expo-crypto", () => ({ randomUUID: () => globalThis.crypto.randomUUID() }))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))
vi.mock("@/constants", async () => await import("@/tests/mocks/constants"))
vi.mock("zustand/shallow", async () => await import("@/tests/mocks/zustandShallow"))
vi.mock("@/features/cameraUpload/store/useCameraUpload.store", async () => await import("@/tests/mocks/useCameraUploadStore"))
vi.mock("@/features/transfers/store/useTransfers.store", () => ({ default: { getState: () => ({ transfers: [] }) } }))
vi.mock("@/hooks/useMediaPermissions", () => ({ hasAllNeededMediaPermissions: async () => true }))
vi.mock("@/lib/cache", () => ({ default: { cacheNewNormalDir: () => {} } }))
vi.mock("@/lib/signals", () => ({
	PauseSignal: class {
		dispose() {}
	}
}))

vi.mock("@react-native-community/netinfo", () => ({
	default: { fetch: vi.fn(async () => ({ type: "wifi", isConnected: true })) }
}))

vi.mock("expo-battery", () => ({
	isLowPowerModeEnabledAsync: async () => false,
	getBatteryStateAsync: async () => H.batteryState,
	addBatteryStateListener: (listener: (event: { batteryState: number }) => void) => {
		H.onBattery = listener

		return { remove: () => {} }
	},
	BatteryState: { UNKNOWN: 0, UNPLUGGED: 1, CHARGING: 2, FULL: 3, NOT_CHARGING: 4 }
}))

vi.mock("expo-image-manipulator", () => ({
	ImageManipulator: { manipulate: H.manipulate },
	SaveFormat: { JPEG: "jpeg" }
}))

vi.mock("@filen/sdk-rs", async () => {
	const { parseName, encodeName } = await import("@/tests/mocks/sdkName")

	return {
		AnyNormalDir: {
			Dir: class {
				tag = "Dir"
				inner: unknown[]

				constructor(dir: unknown) {
					this.inner = [dir]
				}
			}
		},
		AnyNormalDir_Tags: { Dir: "Dir", Root: "Root" },
		AnyDirWithContext: { Normal: vi.fn() },
		NonRootDir_Tags: { Normal: "Normal" },
		parseName,
		encodeName
	}
})

vi.mock("@filen/shared", async () => ({
	...(await import("@/tests/mocks/filenShared")),
	Semaphore: (await vi.importActual<typeof import("@filen/shared")>("@filen/shared")).Semaphore,
	fastLocaleCompare: (a: string, b: string) => a.localeCompare(b)
}))

vi.mock("@/lib/sdkUnwrap", () => ({
	unwrapFileMeta: (file: { entry: unknown }) => ({ meta: file.entry }),
	isTrashParent: () => false
}))

vi.mock("@/lib/paths", async () => ({
	...(await import("@/tests/mocks/paths")),
	normalizeFilePathForExpo: (path: string) => path
}))

vi.mock("@/lib/secureStore", () => ({
	default: {
		get: async (key: string) =>
			key === "convertHeicToJpgEnabled" ? H.convertHeic : key === "cameraUploadReuploadDeleted" ? H.reuploadDeleted : H.config,
		set: vi.fn(),
		subscribeKey: vi.fn()
	},
	useSecureStore: vi.fn()
}))

vi.mock("@/lib/auth", () => ({
	default: {
		getSdkClients: async () => ({
			authedSdkClient: {
				listDirRecursiveWithPaths: async () => ({
					files: [...H.remote].map(([path, entry]) => ({ path, file: { entry } }))
				}),
				createDir: async (_parent: unknown, name: string) => ({ uuid: `dir-${name}`, name }),
				getDirOptional: async () => ({ uuid: "destination", parent: { tag: "Uuid", inner: ["root"] } })
			}
		})
	}
}))

// Every kv call takes a macrotask, as the native round trip does.
vi.mock("@/lib/sqlite", async () => {
	const { serialize, deserialize } = await import("@/lib/serializer")
	const roundTrip = async () => await new Promise<void>(resolve => setTimeout(resolve, 0))
	const read = (key: string) => {
		const raw = H.kv.get(key)

		return raw === undefined ? undefined : deserialize(raw)
	}

	return {
		default: {
			openDb: async () => ({
				executeBatch: async (commands: [string, string[]][]) => {
					await roundTrip()

					for (const [query, [key, value]] of commands) {
						if (query.startsWith("INSERT OR REPLACE")) {
							H.kv.set(key as string, value as string)
						} else {
							H.kv.delete(key as string)
						}
					}
				}
			}),
			kvAsync: {
				get: async (key: string) => {
					await roundTrip()

					return read(key) ?? null
				},
				getMany: async (keys: string[]) => {
					await roundTrip()

					if (H.kvReadFails) {
						throw new Error("kv read failed")
					}

					return new Map(keys.filter(key => H.kv.has(key)).map(key => [key, read(key)]))
				},
				set: async (key: string, value: unknown) => {
					await roundTrip()

					H.kv.set(key, serialize(value))
				},
				remove: async (key: string) => {
					await roundTrip()

					H.kv.delete(key)
				}
			}
		}
	}
})

vi.mock("@/lib/kvScan", () => ({
	KV_SMALL_ROW_PAGE_SIZE: 4096,
	prefixUpperBound: (prefix: string) => `${prefix}\uffff`,
	forEachKvRowByPrefix: async (_db: unknown, prefix: string, onRow: (key: string, value: string) => void) => {
		for (const [key, value] of H.kv) {
			if (key.startsWith(prefix)) {
				onRow(key, value)
			}
		}
	}
}))

vi.mock("@/features/transfers/transferCore", async () => {
	const { fs } = await import("@/tests/mocks/expoFileSystem")
	const { blake3BytesForContent } = await import("@/tests/mocks/reactNativeFileHash")

	return {
		uploadCore: async (scope: AbortController, _pause: unknown, params: any) => {
			const bytes = String(fs.get(params.localFileOrDir.uri))
			const path = `/${params.parent.inner[0].name}/${params.name}`
			const signal = AbortSignal.any([scope.signal, params.signal])

			if (signal.aborted) {
				return null
			}

			const completed = await new Promise<boolean>(resolve => {
				const upload = { path, bytes, settle: resolve, signal }

				signal.addEventListener("abort", () => resolve(false))

				H.uploads.push(upload)

				if (H.onUpload) {
					void H.onUpload(upload)
				} else {
					setTimeout(() => resolve(true), 1)
				}
			})

			if (!completed) {
				return null
			}

			H.remote.set(path, {
				uuid: globalThis.crypto.randomUUID(),
				name: params.name,
				bytes,
				created: BigInt(params.created),
				modified: BigInt(params.modified),
				size: BigInt(bytes.split(",").length),
				hash: blake3BytesForContent(bytes)
			})

			return { files: [] }
		},
		downloadCore: async () => null
	}
})

import { AppState, Platform } from "react-native"
import cameraUpload, { type Config, POWER_RESYNC_DELAY_MS } from "@/features/cameraUpload/cameraUpload"
import cameraUploadState, { type CameraUploadHashEntry } from "@/features/cameraUpload/cameraUploadState"
import * as remoteListing from "@/features/cameraUpload/remoteListing"
import transfers from "@/features/transfers/transfers"
import reachability from "@/lib/reachability"
import { serialize, deserialize } from "@/lib/serializer"
import { ml, Asset, MediaType, Query } from "@/tests/mocks/expoMediaLibrary"
import { fs, File, Paths } from "@/tests/mocks/expoFileSystem"
import { mockFileHash, blake3BytesForContent, blake3HexForContent } from "@/tests/mocks/reactNativeFileHash"
import { mockSetSyncing, mockAddError, mockSetWaitingForPower } from "@/tests/mocks/useCameraUploadStore"

const YEAR = 365 * 24 * 60 * 60 * 1000
const HOUR = 60 * 60 * 1000
const T0 = 1_600_000_000_000
const sec = (time: number) => Math.floor(time / 1000)

const CONFIG: Config = {
	enabled: true,
	remoteDir: { tag: "Dir", inner: [{ uuid: "destination", name: "Destination" }] } as never,
	albumIds: [],
	activationTimestamp: 0,
	afterActivation: false,
	includeVideos: true,
	cellular: true,
	background: true,
	lowBattery: false,
	compress: false,
	onlyWhileCharging: false
}

const remote = H.remote as Map<string, RemoteEntry>
const started = H.uploads as Upload[]

function onUpload(handler: ((upload: Upload) => void | Promise<void>) | null): void {
	H.onUpload = handler as typeof H.onUpload
}

function configure(overrides: Partial<Config> & { convertHeic?: boolean; reuploadDeleted?: boolean }): void {
	const { convertHeic, reuploadDeleted, ...config } = overrides

	H.config = { ...H.config, ...config }
	H.convertHeic = convertHeic ?? H.convertHeic
	H.reuploadDeleted = reuploadDeleted ?? H.reuploadDeleted
}

type AssetSpec = { id: string; name: string; created?: number | null; modified?: number; bytes?: number[] }

/** Sets a device album; the assets keep the bytes they had unless given new ones. */
function album(title: string, assets: AssetSpec[]): void {
	for (const asset of assets) {
		const created = asset.created === undefined ? T0 : asset.created
		const uri = `file:///media/${asset.id}`

		ml.addAsset({
			id: asset.id,
			filename: asset.name,
			uri,
			mediaType: MediaType.IMAGE,
			creationTime: created,
			modificationTime: asset.modified ?? created ?? T0
		})

		if (asset.bytes || !fs.has(uri)) {
			fs.set(uri, new Uint8Array(asset.bytes ?? [...new TextEncoder().encode(asset.id), 0, 0, 0]))
		}
	}

	ml.addAlbum({ id: `album-${title}`, title, assetIds: assets.map(asset => asset.id) })
	configure({ albumIds: [...ml.albums.keys()] })
}

function putRemote(path: string, file: { created: number | null; modified: number | null; bytes?: number[]; hash?: boolean }): void {
	const bytes = String(file.bytes ?? [7, 7, 7, 7, 7, 7, 7, 7, 7])

	remote.set(path, {
		uuid: path,
		name: path.slice(path.lastIndexOf("/") + 1),
		bytes,
		created: (file.created === null ? undefined : BigInt(file.created)) as bigint,
		modified: (file.modified === null ? undefined : BigInt(file.modified)) as bigint,
		size: BigInt(bytes.split(",").length),
		hash: file.hash === false ? undefined : blake3BytesForContent(bytes)
	})
}

const HASH_ROW = "cameraUpload:hashes:"

function ledger(id: string): CameraUploadHashEntry | undefined {
	const raw = H.kv.get(HASH_ROW + id)

	return raw === undefined ? undefined : (deserialize(raw) as CameraUploadHashEntry)
}

function seedLedger(id: string, entry: CameraUploadHashEntry): void {
	H.kv.set(HASH_ROW + id, serialize(entry))
}

/** What a new process knows: the kv, nothing in memory. */
function restartProcess(): void {
	cameraUpload.cancel()
	cameraUploadState.clearForLogout()
}

async function pass(params: Parameters<typeof cameraUpload.sync>[0] = {}): Promise<{ uploaded: string[]; result: Awaited<ReturnType<typeof cameraUpload.sync>> }> {
	const before = started.length
	const result = await cameraUpload.sync({ manual: true, ...params })

	return { uploaded: started.slice(before).map(upload => upload.path), result }
}

const settle = async (ms: number = 5) => await new Promise<void>(resolve => setTimeout(resolve, ms))
const slot = () => (cameraUpload as unknown as { syncing: boolean }).syncing
const stamp = () => (cameraUpload as unknown as { lastCompletedAt: number }).lastCompletedAt
const stagedFiles = () => [...fs.keys()].filter(key => key.startsWith(`${Paths.cache.uri}/filen-tmp/`) || key.includes("/manipulated/"))
const appState = AppState as { currentState: string }

let live = 0
let maxLive = 0

beforeEach(async () => {
	transfers.cancelAll()
	restartProcess()

	H.kv.clear()
	H.kvReadFails = false
	remote.clear()
	started.length = 0
	H.config = { ...CONFIG }
	H.convertHeic = false
	H.reuploadDeleted = false
	H.batteryState = 2
	onUpload(null)
	ml.clear()
	fs.clear()
	vi.clearAllMocks()
	appState.currentState = "active"
	Platform.OS = "ios"
	reachability.setInterface(true, "wifi")
	live = 0
	maxLive = 0

	mockFileHash.mockImplementation(async (path, request) => {
		if (request?.signal?.aborted) {
			throw new Error("E_CANCELLED")
		}

		const bytes = fs.get(path)

		if (!(bytes instanceof Uint8Array)) {
			throw new Error(`E_FILE_NOT_FOUND: ${path}`)
		}

		return request?.algorithm === "BLAKE3" ? blake3HexForContent(String(bytes)) : `md5:${String(bytes)}`
	})

	// A re-encode: always smaller, and distinct per source.
	H.manipulate.mockImplementation((uri: string) => {
		live++
		maxLive = Math.max(maxLive, live)

		const source = fs.get(uri) as Uint8Array

		return {
			renderAsync: async () => {
				await settle(15)

				return {
					saveAsync: async () => {
						const output = `${Paths.cache.uri}/manipulated/${globalThis.crypto.randomUUID()}.jpg`

						fs.set(output, new Uint8Array([99, ...source.slice(0, -2)]))

						return { uri: output }
					},
					release: () => {}
				}
			},
			release: () => {
				live--
			}
		}
	})
})

afterEach(() => {
	vi.restoreAllMocks()
})

describe("transforms", () => {
	for (const name of ["funny.gif", "sticker.webp", "loop.apng"]) {
		it(`Compress uploads ${name} with its own bytes and name`, async () => {
			configure({ compress: true })
			album("Camera Roll", [{ id: "a", name, bytes: [1, 2, 3, 4, 5, 6] }])

			expect((await pass()).uploaded).toEqual([`/Camera Roll/${name}`])
			expect(started[0]?.bytes).toBe("1,2,3,4,5,6")
			expect(H.manipulate).not.toHaveBeenCalled()
		})
	}

	it("Compress still re-encodes a PNG", async () => {
		configure({ compress: true })
		album("Camera Roll", [{ id: "a", name: "shot.png", bytes: [1, 2, 3, 4, 5, 6] }])

		expect((await pass()).uploaded).toEqual(["/Camera Roll/shot.jpg"])
	})

	for (const background of [false, true]) {
		it(`decodes at most two full-size images at once while four assets are staged (${background ? "background" : "foreground"})`, async () => {
			configure({ compress: true, convertHeic: true })
			album(
				"Camera Roll",
				Array.from({ length: 8 }, (_, index) => ({ id: `a${index}`, name: `a${index}.heic` }))
			)

			expect((await pass({ background })).uploaded).toHaveLength(8)
			expect(maxLive).toBe(2)
			expect(stagedFiles()).toEqual([])
		})
	}

	for (const [label, stop, params] of [
		["cancelled", () => cameraUpload.cancel(), {}],
		["out of its window", () => vi.spyOn(Date, "now").mockReturnValue(Number.MAX_SAFE_INTEGER), { background: true, deadlineAt: 9e15 }]
	] as const) {
		it(`an asset whose turn to decode comes once the pass is ${label} is neither decoded nor uploaded`, async () => {
			configure({ convertHeic: true })
			album(
				"Camera Roll",
				Array.from({ length: 4 }, (_, index) => ({ id: `a${index}`, name: `a${index}.heic` }))
			)

			const manipulate = H.manipulate.getMockImplementation() as (uri: string) => unknown

			H.manipulate.mockImplementation((uri: string) => {
				// By then the other two are staged and waiting for their turn.
				if (live === 1) {
					setTimeout(stop, 5)
				}

				return manipulate(uri)
			})

			const { result } = await pass(params)

			expect(H.manipulate).toHaveBeenCalledTimes(2)
			expect(started.every(upload => !upload.path.endsWith(".heic"))).toBe(true)
			expect(result.success).toBe(true)
			expect(mockAddError).not.toHaveBeenCalled()
			expect(stagedFiles()).toEqual([])
		})
	}

	it("leaves no converted file behind when compressing it fails", async () => {
		configure({ compress: true, convertHeic: true })
		album("Camera Roll", [{ id: "a", name: "photo.heic" }])

		const manipulate = H.manipulate.getMockImplementation() as (uri: string) => unknown

		H.manipulate.mockImplementation((uri: string) => {
			if (uri.endsWith(".jpg")) {
				throw new Error("no space left on device")
			}

			return manipulate(uri)
		})

		await pass()

		expect(started).toEqual([])
		expect(mockAddError).toHaveBeenCalledTimes(1)
		expect(stagedFiles()).toEqual([])
	})
})

describe("pass lifecycle", () => {
	const many = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `a${index}`, name: `a${index}.jpg` }))

	/** Parks the next staging copy, which takes no abort signal. */
	function parkCopy(): { parked: Promise<void>; release: () => void } {
		let release = () => {}
		let reached = () => {}
		const parked = new Promise<void>(resolve => {
			reached = resolve
		})
		const gate = new Promise<void>(resolve => {
			release = resolve
		})
		const copy = File.prototype.copy

		vi.spyOn(File.prototype, "copy").mockImplementationOnce(async function (this: File, ...args) {
			reached()

			await gate

			await copy.apply(this, args)
		})

		return { parked, release: () => release() }
	}

	it("a cancelled pass that unwinds late leaves its successor's slot and indicator alone", async () => {
		album("Camera Roll", many(1))

		const copy = parkCopy()
		const first = cameraUpload.sync()

		await copy.parked

		cameraUpload.cancel()
		onUpload(() => {})

		const second = cameraUpload.sync()

		await vi.waitFor(() => expect(started).toHaveLength(1))

		mockSetSyncing.mockClear()
		copy.release()
		await first

		expect(slot()).toBe(true)
		expect(mockSetSyncing).not.toHaveBeenCalled()
		expect((await cameraUpload.sync({ manual: true })).skipped).toBe("alreadySyncing")

		started[0]?.settle(true)
		await second

		expect(started).toHaveLength(1)
		expect(slot()).toBe(false)
		expect(mockSetSyncing.mock.calls).toEqual([[false]])
	})

	it("a cancelled pass turns the indicator off when its successor ended before the pipeline", async () => {
		album("Camera Roll", many(1))

		const copy = parkCopy()
		const first = cameraUpload.sync()

		await copy.parked

		cameraUpload.cancel()
		configure({ enabled: false })

		expect((await cameraUpload.sync()).skipped).toBe("notConfigured")

		copy.release()
		await first

		expect(mockSetSyncing).toHaveBeenLastCalledWith(false)
		expect(slot()).toBe(false)
	})

	it("a cancelled pass that unwinds late leaves the waiting for power line to its successor", async () => {
		configure({ onlyWhileCharging: true })
		album("Camera Roll", many(1))

		const copy = parkCopy()
		const first = cameraUpload.sync()

		await copy.parked

		H.batteryState = 1
		cameraUpload.cancel()

		expect((await cameraUpload.sync()).skipped).toBe("notCharging")

		copy.release()
		await first

		expect(mockSetWaitingForPower.mock.calls).toEqual([[true]])
	})

	it("a pass cancelled at the gates publishes nothing", async () => {
		album("Camera Roll", many(1))

		const running = cameraUpload.sync()

		cameraUpload.cancel()
		await running

		expect(mockSetSyncing).not.toHaveBeenCalled()
		expect(started).toEqual([])
	})

	for (const phase of ["an upload", "the listing"]) {
		it(`the sync after a pass cancelled during ${phase} is not coalesced away`, async () => {
			album("Camera Roll", many(2))

			if (phase === "an upload") {
				onUpload(() => cameraUpload.cancel())
			} else {
				const original = Query.prototype.exeForMetadata

				vi.spyOn(Query.prototype, "exeForMetadata").mockImplementationOnce(async function (this: Query) {
					await settle()
					cameraUpload.cancel()

					return await original.call(this)
				})
			}

			await cameraUpload.sync()

			expect(stamp()).toBe(0)

			onUpload(null)

			const next = await cameraUpload.sync()

			expect(next.skipped).toBeUndefined()
			expect(next.uploaded).toBe(2)
		})
	}

	for (const [cancel, reruns] of [
		["cancelBackground", true],
		["cancel", false]
	] as const) {
		it(`a foreground sync absorbed by a background pass ${reruns ? "runs" : "does not run"} after ${cancel}()`, async () => {
			album("Camera Roll", many(1))
			onUpload(() => {})

			const background = cameraUpload.sync({ background: true })

			await vi.waitFor(() => expect(started).toHaveLength(1))

			expect((await cameraUpload.sync()).skipped).toBe("alreadySyncing")

			onUpload(null)
			cameraUpload[cancel]()
			await background
			await settle(30)

			expect(started).toHaveLength(reruns ? 2 : 1)
		})
	}

	describe("a pass that stops within a minute of a completed one", () => {
		for (const [cause, stop, resume] of [
			["the app is left", () => transfers.cancelForegroundTransfers(), () => {}],
			["everything is cancelled", () => transfers.cancelAll(), () => {}],
			["the connection becomes cellular", () => reachability.setInterface(true, "cellular"), () => reachability.setInterface(true, "wifi")],
			["the device is unplugged", () => H.onBattery?.({ batteryState: 1 }), () => {}]
		] as const) {
			it(`${cause}: the sync that resumes it is not coalesced away`, async () => {
				configure({ cellular: false, onlyWhileCharging: true })
				album("Camera Roll", many(1))
				await cameraUpload.sync()

				expect(stamp()).toBeGreaterThan(0)

				album("Camera Roll", many(13))
				onUpload(async upload => {
					if (started.length === 2) {
						appState.currentState = "background"
						stop()
					}

					await settle(1)
					upload.settle(true)
				})
				await pass()

				expect(remote.size).toBeLessThan(13)

				appState.currentState = "active"
				resume()
				onUpload(null)

				expect((await cameraUpload.sync()).skipped).toBeUndefined()
				expect(remote.size).toBe(13)
			})
		}

		it("unless it was replaced: its successor's completion counts", async () => {
			album("Camera Roll", many(1))

			const copy = parkCopy()
			const first = cameraUpload.sync()

			await copy.parked

			transfers.cancelForegroundTransfers()
			cameraUpload.cancel()
			await cameraUpload.sync()

			const completedAt = stamp()

			copy.release()
			await first

			expect(completedAt).toBeGreaterThan(0)
			expect(stamp()).toBe(completedAt)
		})
	})

	describe("the connection becomes cellular mid-pass", () => {
		// The switch happens during the first upload.
		function switchOnFirstUpload(type: string | null) {
			onUpload(async upload => {
				if (started.length === 1) {
					reachability.setInterface(type !== null, type)
				}

				await settle(1)
				upload.settle(true)
			})
		}

		for (const background of [false, true]) {
			it(`cellular off: only what is in flight finishes, and the rest is not coalesced away (${background ? "background" : "foreground"})`, async () => {
				configure({ cellular: false })
				album("Camera Roll", many(40))
				switchOnFirstUpload("cellular")

				const { result } = await pass({ background })

				expect(started.length).toBeLessThanOrEqual(4)
				expect(result).toMatchObject({ success: true, skipped: "cellularBlocked", uploaded: started.length, incomplete: true })
				expect(result.stoppedOffPower).toBeUndefined()
				expect(stamp()).toBe(0)

				reachability.setInterface(true, "wifi")
				onUpload(null)
				await cameraUpload.sync()

				expect(started).toHaveLength(40)
			})
		}

		it("cellular on: the pass goes on", async () => {
			album("Camera Roll", many(40))
			switchOnFirstUpload("cellular")

			expect((await pass()).result).toMatchObject({ uploaded: 40, skipped: undefined })
		})

		it("an interface not reported yet is not cellular", async () => {
			configure({ cellular: false })
			album("Camera Roll", many(8))
			vi.spyOn(reachability, "getInterfaceType").mockReturnValue(null)

			expect((await pass()).result.uploaded).toBe(8)
		})

		it("resumes by itself when another network is back before the stopped pass has settled", async () => {
			configure({ cellular: false })
			album("Camera Roll", many(12))
			onUpload(async upload => {
				if (started.length === 1) {
					reachability.setInterface(true, "cellular")
					await settle(20)
					reachability.setInterface(true, "wifi")
				}

				upload.settle(true)
			})

			await pass()

			expect(started.length).toBeLessThan(12)

			await vi.waitFor(() => expect(started).toHaveLength(12), { timeout: POWER_RESYNC_DELAY_MS + 3000 })
		})
	})

	describe("the transfer scope is cancelled", () => {
		it("cancel all stops the pass, stamps nothing and does not restart it", async () => {
			album("Camera Roll", many(40))
			onUpload(() => {})

			const running = cameraUpload.sync()

			await vi.waitFor(() => expect(started).toHaveLength(4))

			transfers.cancelAll()

			expect((await running).uploaded).toBe(0)
			await settle(30)

			expect(started).toHaveLength(4)
			expect(stamp()).toBe(0)
			expect(slot()).toBe(false)

			// The next automatic trigger picks the backup up again.
			onUpload(null)
			expect((await cameraUpload.sync()).uploaded).toBe(40)
		})

		it("a file being prepared when everything is cancelled is not uploaded", async () => {
			album("Camera Roll", many(1))

			const copy = parkCopy()
			const running = cameraUpload.sync()

			await copy.parked

			transfers.cancelAll()
			copy.release()
			await running

			expect(started).toEqual([])
		})

		it("cancelling one transfer skips only that file", async () => {
			album("Camera Roll", many(12))
			onUpload(upload => {
				setTimeout(() => upload.settle(upload.path !== "/Camera Roll/a3.jpg"), 1)
			})

			expect((await pass()).result.uploaded).toBe(11)
			expect(started).toHaveLength(12)
			expect(stamp()).toBeGreaterThan(0)
		})

		for (const returned of [true, false]) {
			it(`leaving the app stops the pass${returned ? ", which runs again if the app is active by the time it settles" : " and starts nothing while away"}`, async () => {
				album("Camera Roll", many(12))
				onUpload(() => {})

				const running = cameraUpload.sync()

				await vi.waitFor(() => expect(started).toHaveLength(4))

				appState.currentState = returned ? "active" : "background"
				onUpload(null)
				transfers.cancelForegroundTransfers()
				await running

				expect(stamp()).toBe(0)

				if (returned) {
					await vi.waitFor(() => expect(remote.size).toBe(12))
				} else {
					await settle(30)

					expect(started).toHaveLength(4)
				}
			})
		}

		for (const [cause, cancel, state, survives] of [
			["leaving the app and coming back", () => transfers.cancelForegroundTransfers(), "active", true],
			["leaving the app", () => transfers.cancelForegroundTransfers(), "background", false],
			["cancel all", () => transfers.cancelAll(), "active", false]
		] as const) {
			it(`${cause} during the listing ${survives ? "costs the pass nothing" : "stops the pass"}`, async () => {
				album("Camera Roll", many(12))

				const listings = vi.spyOn(remoteListing, "listCameraUploadRemote")
				const original = Query.prototype.exeForMetadata

				vi.spyOn(Query.prototype, "exeForMetadata").mockImplementationOnce(async function (this: Query) {
					cancel()
					appState.currentState = state

					return await original.call(this)
				})

				expect((await cameraUpload.sync()).uploaded).toBe(survives ? 12 : 0)
				await settle(30)

				expect(listings).toHaveBeenCalledTimes(1)
				expect(started).toHaveLength(survives ? 12 : 0)
				expect(stamp() > 0).toBe(survives)
			})
		}

		it("leaving the app does not touch a background pass", async () => {
			album("Camera Roll", many(12))
			onUpload(async upload => {
				if (started.length === 1) {
					transfers.cancelForegroundTransfers()
				}

				await settle(1)
				upload.settle(true)
			})

			expect((await pass({ background: true })).result.uploaded).toBe(12)
		})

		it("cancel all during a background pass asks for no follow-up, restarts nothing and counts no abort", async () => {
			album("Camera Roll", many(12))
			onUpload(async upload => {
				if (started.length <= 4) {
					await settle(1)
					upload.settle(true)
				}
			})

			const running = cameraUpload.sync({ background: true })

			await vi.waitFor(() => expect(started).toHaveLength(8))

			expect((await cameraUpload.sync()).skipped).toBe("alreadySyncing")

			transfers.cancelAll()

			const result = await running

			await settle(30)

			expect(result.uploaded).toBe(4)
			expect(result.incomplete).toBe(false)
			expect(started).toHaveLength(8)
			expect(cameraUploadState.aborts.size).toBe(0)
		})
	})
})

describe("one asset in several albums", () => {
	const PHOTO = { id: "p", name: "photo.jpg", created: T0, modified: T0 }
	const EDITED = { ...PHOTO, modified: T0 + HOUR, bytes: [5, 5, 5, 5] }

	function bothAlbums(assets: AssetSpec[]): void {
		album("Recents", assets)
		album("Favorites", assets)
	}

	it("an edit whose upload to one album failed reaches it on the next pass", async () => {
		bothAlbums([PHOTO])
		await pass()
		bothAlbums([EDITED])
		onUpload(upload => upload.settle(!upload.path.startsWith("/Favorites")))
		await pass()

		expect(ledger("p")).toMatchObject({ paths: ["/recents/photo.jpg"], stalePaths: ["/favorites/photo.jpg"] })

		onUpload(null)

		expect((await pass()).uploaded).toEqual(["/Favorites/photo.jpg"])
		expect(remote.get("/Favorites/photo.jpg")?.bytes).toBe("5,5,5,5")
		expect(ledger("p")?.paths?.sort()).toEqual(["/favorites/photo.jpg", "/recents/photo.jpg"])
		expect(ledger("p")?.stalePaths).toBeUndefined()
		expect((await pass()).uploaded).toEqual([])
	})

	for (const background of [false, true]) {
		it(`a large batch of edits reaches both albums without any failure (${background ? "background" : "foreground"})`, async () => {
			const assets = Array.from({ length: 24 }, (_, index) => ({ id: `p${index}`, name: `p${index}.jpg`, created: T0, modified: T0 }))

			bothAlbums(assets)
			await pass()
			bothAlbums(assets.map((asset, index) => ({ ...asset, modified: T0 + HOUR, bytes: [index, 5, 5, 5] })))
			restartProcess()

			expect((await pass({ background })).uploaded).toHaveLength(48)
			expect([...remote.values()].every(file => file.bytes.endsWith("5,5,5"))).toBe(true)
		})

		it(`a new photo uploaded to both at once is recorded in both, so one deleted copy stays deleted (${background ? "background" : "foreground"})`, async () => {
			bothAlbums([PHOTO])

			expect((await pass({ background })).uploaded).toHaveLength(2)
			expect(ledger("p")?.paths?.sort()).toEqual(["/favorites/photo.jpg", "/recents/photo.jpg"])

			for (const path of [...remote.keys()]) {
				const file = remote.get(path) as RemoteEntry

				remote.delete(path)
				restartProcess()

				expect((await pass({ background })).uploaded).toEqual([])

				remote.set(path, file)
			}
		})
	}

	it("a pending edit still goes to the slot the asset owns there, not over the photo at the plain name", async () => {
		// p's copy in Favorites carries a suffix; the photo it collided with has left the device.
		const own = `/favorites/photo_${sec(T0)}.jpg`

		putRemote("/Favorites/photo.jpg", { created: T0 - HOUR, modified: T0 - HOUR })
		putRemote(`/Favorites/photo_${sec(T0)}.jpg`, { created: T0, modified: T0 })
		putRemote("/Recents/photo.jpg", { created: T0, modified: T0 })
		seedLedger("p", { md5: "before", verifiedModificationTime: T0, paths: ["/recents/photo.jpg", own] })
		bothAlbums([EDITED])
		onUpload(upload => upload.settle(!upload.path.startsWith("/Favorites")))
		await pass({ background: true })

		expect(ledger("p")).toMatchObject({ paths: ["/recents/photo.jpg"], stalePaths: [own] })

		onUpload(null)

		for (const background of [true, false]) {
			restartProcess()

			expect((await pass({ background })).uploaded).toEqual(background ? [`/Favorites/photo_${sec(T0)}.jpg`] : [])
		}
	})

	it("mirror mode does not bring back paths of an entry it dropped", async () => {
		configure({ reuploadDeleted: true })
		bothAlbums([PHOTO])
		await pass()
		remote.delete("/Favorites/photo.jpg")
		restartProcess()

		expect((await pass({ background: true })).uploaded).toEqual(["/Favorites/photo.jpg"])
		expect(ledger("p")?.paths).toEqual(["/favorites/photo.jpg"])
	})
})

describe("Compress and HEIC conversion are switched", () => {
	const VIEWED = { modified: T0 + HOUR }

	for (const reuploadDeleted of [false, true]) {
		for (const background of [false, true]) {
			const label = `mirror mode ${reuploadDeleted ? "on" : "off"}, ${background ? "background" : "foreground"}`

			for (const [title, name, before, after] of [
				["conversion off", "photo.heic", { convertHeic: true }, { convertHeic: false }],
				["conversion on", "photo.heic", { convertHeic: false }, { convertHeic: true }],
				["Compress off (HEIC)", "photo.heic", { compress: true }, { compress: false }],
				["Compress off (PNG, dotted name)", "a.photo.2024.png", { compress: true }, { compress: false }],
				["Compress on", "photo.jpg", { compress: false }, { compress: true }],
				["from conversion to Compress", "photo.heic", { convertHeic: true }, { convertHeic: false, compress: true }]
			] as const) {
				it(`${title}: a backed-up photo is not uploaded again, viewed or not (${label})`, async () => {
					configure({ ...before, reuploadDeleted })
					album("Camera Roll", [{ id: "a", name }])

					expect((await pass()).uploaded).toHaveLength(1)

					configure(after)

					for (const asset of [{ id: "a", name }, { id: "a", name, ...VIEWED }]) {
						album("Camera Roll", [asset])
						restartProcess()

						expect((await pass({ background })).uploaded).toEqual([])
						expect((await pass({ background })).uploaded).toEqual([])
					}

					expect(ledger("a")).toBeDefined()
				})
			}
		}
	}

	for (const reuploadDeleted of [false, true]) {
		for (const [title, name, before] of [
			["conversion", "photo.heic", { convertHeic: true }],
			["Compress", "photo.png", { compress: true }]
		] as const) {
			it(`${title} off: backed-up photos cost one ledger read per background pass (mirror mode ${reuploadDeleted ? "on" : "off"})`, async () => {
				configure({ ...before, reuploadDeleted })
				// Two of the names collide: the suffixed backup has to be recognised too.
				album(
					"Camera Roll",
					Array.from({ length: 12 }, (_, index) => ({ id: `a${index}`, name: index < 2 ? name : `${index}${name}`, created: T0 + index * HOUR }))
				)

				expect((await pass()).uploaded).toHaveLength(12)

				configure({ compress: false, convertHeic: false })
				restartProcess()

				const points = vi.spyOn(cameraUploadState, "getHash")
				const batches = vi.spyOn(cameraUploadState, "getHashMany")

				expect((await pass({ background: true })).uploaded).toEqual([])
				expect(points).not.toHaveBeenCalled()
				expect(batches).toHaveBeenCalledTimes(1)
			})
		}
	}

	for (const background of [false, true]) {
		it(`an edit made between two switches is not uploaded again when the photo is viewed (${background ? "background" : "foreground"})`, async () => {
			const photo = { id: "a", name: "photo.jpg", created: T0, modified: T0 }
			const edited = { ...photo, modified: T0 + HOUR, bytes: [5, 5, 5, 5] }

			album("Camera Roll", [photo])
			await pass()
			configure({ compress: true })
			album("Camera Roll", [edited])

			expect((await pass()).uploaded).toEqual(["/Camera Roll/photo.jpg"])
			expect(ledger("a")).toMatchObject({ paths: ["/camera roll/photo"], stalePaths: ["/camera roll/photo.jpg"] })

			configure({ compress: false })
			album("Camera Roll", [{ ...edited, modified: T0 + 2 * HOUR }])
			restartProcess()

			expect((await pass({ background })).uploaded).toEqual([])

			album("Camera Roll", [{ ...edited, modified: T0 + 3 * HOUR, bytes: [6, 6] }])
			restartProcess()

			expect((await pass({ background })).uploaded).toEqual(["/Camera Roll/photo.jpg"])
			expect(remote.get("/Camera Roll/photo.jpg")?.bytes).toBe("6,6")
		})
	}

	it("mirror mode counts the file holding the current content, not the older one at the current key", async () => {
		const photo = { id: "a", name: "photo.png", created: T0, modified: T0 }

		configure({ reuploadDeleted: true })
		album("Camera Roll", [photo])
		await pass()
		configure({ compress: true })
		album("Camera Roll", [{ ...photo, modified: T0 + HOUR, bytes: [5, 5, 5, 5] }])

		expect((await pass()).uploaded).toEqual(["/Camera Roll/photo.jpg"])

		configure({ compress: false })
		remote.delete("/Camera Roll/photo.png")

		for (const background of [true, false]) {
			restartProcess()

			expect((await pass({ background })).uploaded).toEqual([])
		}

		remote.clear()

		expect((await pass()).uploaded).toEqual(["/Camera Roll/photo.png"])
	})

	it("a same-named collision pair is not uploaded again, and an edit goes to its own file", async () => {
		const pair = [
			{ id: "a", name: "photo.heic", created: T0 },
			{ id: "b", name: "photo.heic", created: T0 + HOUR }
		]
		const own = `/Camera Roll/photo_${sec(T0 + HOUR)}`

		configure({ compress: true })
		album("Camera Roll", pair)

		expect((await pass()).uploaded.sort()).toEqual(["/Camera Roll/photo.jpg", `${own}.jpg`])

		configure({ compress: false })

		expect((await pass()).uploaded).toEqual([])

		album("Camera Roll", [pair[0] as AssetSpec, { ...(pair[1] as AssetSpec), modified: T0 + 2 * HOUR, bytes: [1, 2] }])

		expect((await pass()).uploaded).toEqual([`${own}.heic`])
		expect((await pass()).uploaded).toEqual([])
	})

	it("mirror mode re-uploads a photo whose only copy was deleted after the switch", async () => {
		configure({ convertHeic: true, reuploadDeleted: true })
		album("Camera Roll", [{ id: "a", name: "photo.heic" }])
		await pass()
		configure({ convertHeic: false })
		await pass()
		remote.clear()

		expect((await pass()).uploaded).toEqual(["/Camera Roll/photo.heic"])
	})

	for (const background of [false, true]) {
		it(`photo.heic and photo.jpg in one album both keep their current backup after Compress is switched off (${background ? "background" : "foreground"})`, async () => {
			const h = { id: "h", name: "photo.heic", created: T0, modified: T0 }
			const b = { id: "b", name: "photo.jpg", created: T0 + HOUR, modified: T0 + HOUR }

			configure({ compress: true })
			album("Camera Roll", [h, b])
			await pass()

			const hBackup = remote.get("/Camera Roll/photo.jpg")?.bytes

			configure({ compress: false })

			// b is the newer one, viewed and then edited: its key is now the name of h's converted file.
			album("Camera Roll", [h, { ...b, modified: T0 + 2 * HOUR }])
			restartProcess()
			await pass({ background })
			album("Camera Roll", [h, { ...b, modified: T0 + 3 * HOUR, bytes: [3, 1] }])
			restartProcess()
			await pass({ background })

			expect(remote.get("/Camera Roll/photo.jpg")?.bytes).toBe(hBackup)
			expect(remote.get(`/Camera Roll/photo_${sec(b.created)}.jpg`)?.bytes).toBe("3,1")
		})

		it(`a new photo keyed to a converted file's name never costs the converted photo its backup (${background ? "background" : "foreground"})`, async () => {
			const h = { id: "h", name: "photo.heic", created: T0, modified: T0 }

			configure({ convertHeic: true })
			album("Camera Roll", [h])
			await pass()
			configure({ convertHeic: false })
			album("Camera Roll", [h, { id: "b", name: "photo.jpg", created: T0 + HOUR, modified: T0 + HOUR }])
			restartProcess()
			await pass({ background })

			// Same day, so b replaces the file by name; h is then backed up under its own.
			expect([...remote.values()].some(file => file.bytes === String(fs.get("file:///media/h")))).toBe(true)
		})
	}

	// The names meet only once the setting is on: IMG_1.heic then uploads as IMG_1.jpg.
	for (const [setting, settings] of [
		["conversion", { convertHeic: true }],
		["Compress", { compress: true }]
	] as const) {
		for (const background of [false, true]) {
			const mode = background ? "background" : "foreground"

			for (const [apart, gap] of [
				["a year", YEAR],
				["a minute", 60_000]
			] as const) {
				it(`${setting} on: an edited HEIC never replaces the JPG of its name, taken ${apart} earlier and gone from the device (${mode})`, async () => {
					const jpg = { id: "b", name: "IMG_1.jpg", created: T0 - gap, bytes: [2, 2, 2, 2] }
					const heic = { id: "h", name: "IMG_1.heic", created: T0 }

					album("Camera Roll", [jpg, heic])
					await pass()
					configure(settings)
					album("Camera Roll", [{ ...heic, modified: T0 + 2 * YEAR, bytes: [3, 3, 3, 0, 0] }])
					restartProcess()

					expect((await pass({ background })).uploaded).toEqual([`/Camera Roll/IMG_1_${sec(T0)}.jpg`])

					// Viewed since, then edited again: its own file each time.
					album("Camera Roll", [{ ...heic, modified: T0 + 3 * YEAR }])
					restartProcess()

					expect((await pass({ background })).uploaded).toEqual([])

					album("Camera Roll", [{ ...heic, modified: T0 + 4 * YEAR, bytes: [4, 4, 4, 0, 0] }])
					restartProcess()

					expect((await pass({ background })).uploaded).toEqual([`/Camera Roll/IMG_1_${sec(T0)}.jpg`])
					expect((await pass({ background: !background })).uploaded).toEqual([])
					expect(remote.get("/Camera Roll/IMG_1.jpg")?.bytes).toBe("2,2,2,2")
				})
			}

			it(`${setting} on: an edited HEIC never replaces the newer JPG listed beside it, viewed or not (${mode})`, async () => {
				for (const gap of [YEAR, 60_000]) {
					for (const viewed of [false, true]) {
						restartProcess()
						H.kv.clear()
						remote.clear()
						ml.clear()
						configure({ compress: false, convertHeic: false })

						const heic = { id: "h", name: "IMG_1.heic", created: T0, modified: T0, bytes: [1, 1, 1, 0, 0] }
						let jpg = { id: "b", name: "IMG_1.jpg", created: T0 + gap, modified: T0 + gap, bytes: [2, 2, 2, 2] }

						album("Camera Roll", [heic, jpg])
						await pass()
						configure(settings)

						if (viewed) {
							jpg = { ...jpg, modified: T0 + 2 * YEAR }
							album("Camera Roll", [heic, jpg])
							await pass({ background })
						}

						album("Camera Roll", [{ ...heic, modified: T0 + 3 * YEAR, bytes: [3, 3, 3, 0, 0] }, jpg])
						restartProcess()

						expect((await pass({ background })).uploaded).toEqual([`/Camera Roll/IMG_1_${sec(T0)}.jpg`])
						expect((await pass({ background })).uploaded).toEqual([])
						expect((await pass({ background: !background })).uploaded).toEqual([])
						expect(remote.get("/Camera Roll/IMG_1.jpg")?.bytes).toBe("2,2,2,2")
					}
				}
			})

			it(`${setting} on: an edit older than the other photo's own last change is still backed up (${mode})`, async () => {
				const heic = { id: "h", name: "IMG_1.heic", created: T0 }

				album("Camera Roll", [{ id: "b", name: "IMG_1.jpg", created: T0 - YEAR, modified: T0 + YEAR, bytes: [2, 2, 2, 2] }, heic])
				await pass()
				configure(settings)
				album("Camera Roll", [heic])
				restartProcess()

				expect((await pass({ background })).uploaded).toEqual([])

				album("Camera Roll", [{ ...heic, modified: T0 + HOUR, bytes: [3, 3, 3, 0, 0] }])
				restartProcess()

				expect((await pass({ background })).uploaded).toEqual([`/Camera Roll/IMG_1_${sec(T0)}.jpg`])
				expect((await pass({ background })).uploaded).toEqual([])
				expect(remote.get("/Camera Roll/IMG_1.jpg")?.bytes).toBe("2,2,2,2")
			})
		}
	}

	it("entries saved without paths keep covering everything", async () => {
		configure({ convertHeic: false })
		album("Camera Roll", [{ id: "a", name: "photo.heic" }])
		seedLedger("a", { md5: `md5:${String(fs.get("file:///media/a"))}`, verifiedModificationTime: 1 })

		expect((await pass()).uploaded).toEqual([])
		expect(ledger("a")).toEqual({ md5: `md5:${String(fs.get("file:///media/a"))}`, verifiedModificationTime: T0 })
	})
})

describe("a remote file with the same name is another photo", () => {
	const PLAIN = "/Camera Roll/IMG_0001.jpg"
	const suffixed = (time: number, ext: string = ".jpg") => `/Camera Roll/IMG_0001_${sec(time)}${ext}`
	const NEW = { id: "n", name: "IMG_0001.jpg", created: T0, modified: T0 }

	for (const background of [false, true]) {
		for (const reuploadDeleted of [false, true]) {
			for (const [age, offset] of [
				["older", -YEAR],
				["newer", YEAR]
			] as const) {
				it(`${age} than the local one: uploads once under a suffix, never over it (${background ? "background" : "foreground"}, mirror mode ${reuploadDeleted ? "on" : "off"})`, async () => {
					configure({ reuploadDeleted })
					putRemote(PLAIN, { created: T0 + offset, modified: T0 + offset })
					album("Camera Roll", [NEW])

					expect((await pass({ background })).uploaded).toEqual([suffixed(T0)])
					expect(remote.get(PLAIN)?.uuid).toBe(PLAIN)

					for (const again of [background, !background]) {
						restartProcess()

						expect((await pass({ background: again })).uploaded).toEqual([])
					}

					// The ledger is lost: the suffixed file itself says the photo is backed up.
					restartProcess()
					H.kv.clear()

					expect((await pass({ background })).uploaded).toEqual([])
				})
			}
		}
	}

	for (const [label, name, settings, uploadedExt] of [
		["Compress", "IMG_0001.jpg", { compress: true }, ".jpg"],
		["HEIC conversion", "IMG_0001.heic", { convertHeic: true }, ".jpg"]
	] as const) {
		it(`with ${label} on`, async () => {
			configure(settings)
			putRemote(PLAIN, { created: T0 - YEAR, modified: T0 - YEAR })
			album("Camera Roll", [{ ...NEW, name }])

			expect((await pass()).uploaded).toEqual([suffixed(T0, uploadedExt)])
			expect((await pass()).uploaded).toEqual([])
			restartProcess()
			H.kv.clear()
			expect((await pass({ background: true })).uploaded).toEqual([])
		})
	}

	it("the counter wraps on one phone after the old photo was deleted locally", async () => {
		album("Camera Roll", [{ id: "old", name: "IMG_0001.jpg", created: T0 - YEAR }])
		await pass()
		album("Camera Roll", [NEW])

		expect((await pass()).uploaded).toEqual([suffixed(T0)])
		expect(remote.size).toBe(2)
	})

	it("a group on the device resolves around it, and its member at the plain name stays there", async () => {
		// d is what the plain name holds; the older u takes it by sort order.
		const u = { id: "u", name: "IMG_0001.jpg", created: T0 - YEAR, modified: T0 - YEAR }

		putRemote(PLAIN, { created: T0, modified: T0, bytes: [1, 1] })
		album("Camera Roll", [u, { ...NEW, bytes: [1, 1] }])

		expect((await pass()).uploaded).toEqual([suffixed(u.created)])
		expect((await pass()).uploaded).toEqual([])
	})

	it("an edited photo whose entry records the plain name still uploads there", async () => {
		for (const [entry, background] of [
			[{ paths: ["/camera roll/img_0001.jpg"] }, false],
			[{ paths: ["/camera roll/img_0001.jpg"] }, true],
			[{ paths: ["/other/img_0001.jpg"], stalePaths: ["/camera roll/img_0001.jpg"] }, true],
			[{}, false],
			[{}, true]
		] as const) {
			restartProcess()
			putRemote(PLAIN, { created: T0 - YEAR, modified: T0 - YEAR })
			seedLedger("n", { md5: "before", verifiedModificationTime: 1, ...entry } as CameraUploadHashEntry)
			album("Camera Roll", [NEW])

			expect((await pass({ background })).uploaded).toEqual([PLAIN])
		}
	})

	for (const reuploadDeleted of [false, true]) {
		it(`equal content is this photo after all, recorded at the plain name (mirror mode ${reuploadDeleted ? "on" : "off"})`, async () => {
			configure({ reuploadDeleted })
			album("Camera Roll", [{ ...NEW, bytes: [4, 4, 4] }])
			putRemote(PLAIN, { created: T0 - YEAR, modified: T0 - YEAR, bytes: [4, 4, 4] })

			for (const background of [false, true, false]) {
				restartProcess()

				expect((await pass({ background })).uploaded).toEqual([])
				expect(ledger("n")?.paths).toEqual(["/camera roll/img_0001.jpg"])
			}
		})
	}

	it("a reinstall over a complete backup uploads nothing, whatever shifted", async () => {
		const assets = Array.from({ length: 30 }, (_, index) => ({ id: `a${index}`, name: `a${index}.jpg`, created: T0 + index * YEAR, modified: T0 + index * YEAR }))

		assets.forEach((asset, index) => {
			// Read in another zone; or an adjusted date with the modification time as uploaded; or no usable times.
			const created = index % 3 === 0 ? asset.created + 26 * HOUR : index % 3 === 1 ? asset.created - 3 * YEAR : index % 2 === 0 ? 0 : null

			putRemote(`/Camera Roll/${asset.name}`, { created, modified: index % 3 === 0 ? asset.modified + 1000 : asset.modified, hash: false })
		})
		album("Camera Roll", assets)

		const reads = vi.spyOn(Asset.prototype, "getUri")

		for (const background of [true, false]) {
			restartProcess()

			expect((await pass({ background })).uploaded).toEqual([])
		}

		expect(reads).not.toHaveBeenCalled()
	})

	it("media without a creation time keeps matching by name (Android)", async () => {
		Platform.OS = "android"
		putRemote(PLAIN, { created: T0 - YEAR, modified: T0 + YEAR })
		album("Camera Roll", [{ ...NEW, created: null }])

		expect((await pass()).uploaded).toEqual([])
	})

	it("reads the ledger only for assets whose times disagree, in one batch", async () => {
		const assets = Array.from({ length: 5 }, (_, index) => ({ id: `a${index}`, name: `a${index}.jpg` }))

		assets.forEach((asset, index) => {
			putRemote(`/Camera Roll/${asset.name}`, { created: index < 2 ? T0 - YEAR : T0, modified: index < 2 ? T0 + YEAR : T0 })
		})
		album("Camera Roll", assets)

		const reads = vi.spyOn(cameraUploadState, "getHashManyChecked")

		await pass({ background: true })

		expect(reads).toHaveBeenCalledTimes(1)
		expect(reads.mock.calls[0]?.[0].filter(key => !key.startsWith("/"))).toEqual(["a0", "a1"])
	})

	it("when the ledger cannot be read, the remote file is left alone and the next pass decides", async () => {
		putRemote(PLAIN, { created: T0 - YEAR, modified: T0 - YEAR })
		album("Camera Roll", [NEW, { id: "other", name: "other.jpg" }])
		H.kvReadFails = true

		expect((await pass({ background: true })).uploaded).toEqual(["/Camera Roll/other.jpg"])

		H.kvReadFails = false

		expect((await pass({ background: true })).uploaded).toEqual([suffixed(T0)])
	})
})
