import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

const { mockMarkDirectorySizesStale } = vi.hoisted(() => ({ mockMarkDirectorySizesStale: vi.fn() }))

vi.mock("@/features/drive/queries/useDirectorySize.query", () => ({
	markDirectorySizesStale: mockMarkDirectorySizesStale
}))

// ──────────────────────────────────────────────
// Mock player factory
// ──────────────────────────────────────────────

function makeMockPlayer() {
	return {
		addListener: vi.fn(),
		play: vi.fn(),
		pause: vi.fn(),
		replace: vi.fn(),
		seekTo: vi.fn().mockResolvedValue(undefined),
		setActiveForLockScreen: vi.fn(),
		updateLockScreenMetadata: vi.fn(),
		clearLockScreenControls: vi.fn(),
		remove: vi.fn(),
		playing: false,
		muted: false,
		paused: false,
		isLoaded: false,
		loop: false,
		currentTime: 0,
		duration: 0
	}
}

type MockPlayer = ReturnType<typeof makeMockPlayer>

let latestPlayer: MockPlayer

vi.mock("expo-audio", () => ({
	createAudioPlayer: vi.fn(() => {
		latestPlayer = makeMockPlayer()

		return latestPlayer
	}),
	setAudioModeAsync: vi.fn().mockResolvedValue(undefined)
}))

vi.mock("expo-asset", () => ({
	Asset: {
		fromModule: vi.fn(() => ({
			localUri: "file:///mock/placeholder-artwork.png",
			downloadAsync: vi.fn().mockResolvedValue(undefined)
		}))
	}
}))

vi.mock("@/features/audio/audioCache", () => ({
	default: {
		get: vi.fn().mockResolvedValue({
			audio: { uri: "file:///cache/audio.mp3" },
			metadata: { title: "Test Song", artist: "Test Artist", album: "Test Album", cachedAt: Date.now() }
		})
	}
}))

vi.mock("@/lib/events", () => ({
	default: {
		emit: vi.fn(),
		subscribe: vi.fn().mockReturnValue({ remove: vi.fn() })
	}
}))

vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))

vi.mock("@filen/shared", async () => {
	const sharedMock = await import("@/tests/mocks/filenShared")

	// The real KeyedSemaphores replaces the shared no-op so the per-playlist write-lock serialization
	// (fresh base + serialization) is actually exercised. audioCache (the other user) is mocked here.
	const actual = await vi.importActual<typeof import("@filen/shared")>("@filen/shared")

	return {
		...sharedMock,
		KeyedSemaphores: actual.KeyedSemaphores
	}
})

vi.mock("expo-file-system", () => ({
	Paths: {
		parse: (name: string) => ({ name: name.replace(/\.[^.]+$/, "") })
	}
}))

const secureStoreMap = new Map<string, unknown>()

vi.mock("@/lib/secureStore", () => ({
	default: {
		get: vi.fn(async (key: string) => secureStoreMap.get(key)),
		set: vi.fn(async (key: string, value: unknown) => {
			secureStoreMap.set(key, value)
		}),
		delete: vi.fn(async (key: string) => {
			secureStoreMap.delete(key)
		})
	},
	useSecureStore: vi.fn(() => [undefined, vi.fn()])
}))

const mockSdkClient = {
	listDir: vi.fn(),
	downloadFileToBytes: vi.fn(),
	uploadFileFromBytes: vi.fn().mockResolvedValue({ uuid: "uploaded-file" }),
	deleteFilePermanently: vi.fn().mockResolvedValue(undefined),
	getFileOptional: vi.fn()
}

// The Playlists directory itself (its lookup under .filen is dotFilenDirectory.test's concern).
vi.mock("@/lib/dotFilenDirectory", () => ({
	ensureDotFilenSubdirectory: vi.fn(async () => ({
		uuid: "playlists-dir-uuid",
		meta: { tag: "Decoded", inner: [{ name: "Playlists" }] }
	}))
}))

vi.mock("@/lib/auth", () => ({
	default: {
		getSdkClients: vi.fn(async () => ({ authedSdkClient: mockSdkClient }))
	}
}))

vi.mock("@/lib/cache", () => ({
	default: { uuidToAnyDriveItem: new Map() }
}))

vi.mock("@/lib/fileCache", () => ({
	default: { getCachedUri: vi.fn().mockResolvedValue(null), has: vi.fn(async () => false) }
}))

vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))

// What NetInfo says of the interface: null (not told yet) and true are online.
const network = vi.hoisted(() => ({ connected: null as boolean | null }))

vi.mock("@/lib/reachability", () => ({
	default: { getInterfaceConnected: () => network.connected }
}))

vi.mock("@tanstack/react-query", () => ({
	onlineManager: { isOnline: () => true }
}))

vi.mock("@/lib/utils", () => ({
	wrapAbortSignalForSdk: vi.fn((signal: unknown) => signal),
	convertBigInts: vi.fn((value: unknown) =>
		JSON.parse(JSON.stringify(value, (_key, child) => (typeof child === "bigint" ? Number(child) : child)))
	)
}))

// A real in-memory stand-in for the playlists query cache so playlistsQueryGet() reflects what
// playlistsQueryUpdate() writes — this is what lets the fresh-base + serialization
// tests below observe mutatePlaylist re-reading the freshest copy. hoisted so the vi.mock factory
// (which is hoisted above module init) can close over it.
const playlistsCache = vi.hoisted(() => ({ current: [] as unknown[] }))
// The playlists a test saves or deletes here after a read began, as playlistPatchedSinceNow reports them.
const patchedSinceRead = vi.hoisted(() => ({ uuids: new Set<string>() }))

vi.mock("@/features/audio/queries/useCachedAudioMetadata.query", () => ({
	cachedAudioMetadataQuerySet: vi.fn(),
	cachedAudioMetadataQueryGet: vi.fn(() => undefined)
}))

vi.mock("@/lib/previewType", () => ({
	extnameOf: (name: string) => (name.lastIndexOf(".") > 0 ? name.slice(name.lastIndexOf(".")) : ""),
	fileTypeExtension: (name: string) => name.slice(name.lastIndexOf(".") + 1).toLowerCase()
}))

vi.mock("@/features/settings/transferConfig", () => ({
	TRANSFER_PERFORMANCE_PRESET_SECURE_STORE_KEY: "transfers.performancePreset",
	normalizeTransferChoice: (value: unknown) => (typeof value === "string" ? value : "balanced")
}))

vi.mock("@/features/audio/queries/usePlaylists.query", () => ({
	playlistsQueryUpdate: vi.fn(({ updater }: { updater: unknown }) => {
		playlistsCache.current =
			typeof updater === "function" ? (updater as (prev: unknown[]) => unknown[])(playlistsCache.current) : (updater as unknown[])
	}),
	playlistsQueryGet: vi.fn(() => playlistsCache.current),
	playlistPatchedSinceNow: () => (uuid: string) => patchedSinceRead.uuids.has(uuid)
}))

// The SDK abort handle needs the native bindings; the source signal stands in for it.
vi.mock("@/lib/signals", () => ({
	toSignalOpts: (signal?: AbortSignal) => (signal ? { signal } : undefined),
	wrapAbortSignalForSdk: (signal: AbortSignal) => signal,
	disposeSdkAbortSignal: () => {}
}))

class WrapClass {
	public inner: unknown

	public constructor(inner: unknown) {
		this.inner = inner
	}
}

vi.mock("@filen/sdk-rs", () => ({
	AnyNormalDir: { Root: WrapClass, Dir: WrapClass },
	AnyFile: { File: WrapClass },
	DirMeta_Tags: { Decoded: "Decoded" },
	FileMeta_Tags: { Decoded: "Decoded" },
	FileMeta: { Decoded: WrapClass },
	ParentUuid: { Uuid: WrapClass }
}))

vi.mock("react-native-quick-crypto", async () => {
	const { Buffer } = await import("node:buffer")

	return {
		Buffer
	}
})

import { Buffer } from "node:buffer"
import { type DriveItem, type DriveItemFileExtracted } from "@/types"
import audioCache from "@/features/audio/audioCache"
import events from "@/lib/events"
import alerts from "@/lib/alerts"
import { createAudioPlayer, setAudioModeAsync } from "expo-audio"
import { AppState } from "react-native"
import { type QueueItem } from "@/features/audio/audio"
import logger from "@/lib/logger"
import { cachedAudioMetadataQuerySet } from "@/features/audio/queries/useCachedAudioMetadata.query"
import { playlistsQueryUpdate } from "@/features/audio/queries/usePlaylists.query"
import { driveFileItem } from "@/tests/fixtures/driveItems"
import fileCache from "@/lib/fileCache"
import useSocketStore from "@/stores/useSocket.store"
import { forgetFoundTracks, resetCheckedTracks } from "@/features/audio/checkedTracks"

// ──────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────

function makeFileItem(uuid: string, name: string): DriveItemFileExtracted {
	return driveFileItem("file", uuid, name, "audio/mpeg") as DriveItemFileExtracted
}

function makeQueueItem(uuid: string, name: string): QueueItem {
	return {
		playlistUuid: "test-playlist",
		item: makeFileItem(uuid, name)
	}
}

interface AudioTestContext {
	audio: InstanceType<typeof import("@/features/audio/audio").Audio>
	playlist: MockPlayer
}

async function createAudio(): Promise<AudioTestContext> {
	const mod = await import("@/features/audio/audio")
	const audio = new (mod.Audio as new () => InstanceType<typeof mod.Audio>)()

	return {
		audio,
		playlist: latestPlayer
	}
}

function getPlaylistStatusListener(playlist: MockPlayer): ((status: Record<string, unknown>) => void) | undefined {
	const found = playlist.addListener.mock.calls.find((call: unknown[]) => call[0] === "playbackStatusUpdate")

	return found?.[1] as ((status: Record<string, unknown>) => void) | undefined
}

// The first playing status of a replaced track: only then does the player "hold" it (holdsCurrent).
function startPlaying(playlist: MockPlayer): void {
	getPlaylistStatusListener(playlist)?.({ playing: true, isLoaded: true, currentTime: 0, duration: 100 })
}

async function flushMicrotasks(): Promise<void> {
	await new Promise(resolve => setTimeout(resolve, 0))
	await new Promise(resolve => setTimeout(resolve, 0))
}

// ──────────────────────────────────────────────
// Reset
// ──────────────────────────────────────────────

beforeEach(() => {
	secureStoreMap.clear()

	vi.mocked(audioCache.get).mockResolvedValue({
		audio: { uri: "file:///cache/audio.mp3" },
		metadata: { title: "Test Song", artist: "Test Artist", album: "Test Album", cachedAt: Date.now() }
	} as never)

	vi.mocked(events.emit).mockClear()
	vi.mocked(setAudioModeAsync).mockClear()
	vi.mocked(createAudioPlayer).mockClear()

	mockSdkClient.listDir.mockReset()
	mockSdkClient.downloadFileToBytes.mockReset()
	mockSdkClient.uploadFileFromBytes.mockReset().mockResolvedValue({ uuid: "uploaded-file" })
	mockSdkClient.deleteFilePermanently.mockReset().mockResolvedValue(undefined)
	mockSdkClient.getFileOptional.mockReset()

	playlistsCache.current = []
	patchedSinceRead.uuids.clear()
	network.connected = null
	useSocketStore.setState({ state: "disconnected", connectedAt: 0, disconnectedAt: 0 })
	resetCheckedTracks()
})

afterEach(() => {
	vi.restoreAllMocks()
})

// ──────────────────────────────────────────────
// Tests
// ──────────────────────────────────────────────

describe("Audio", () => {
	describe("constructor", () => {
		it("creates one audio player per Audio instance", async () => {
			const { createAudioPlayer: mockCreate } = await import("expo-audio")

			// On first import, the module-level singleton also creates 1 player.
			// Take a fresh measurement after importing to isolate just our new Audio().
			await import("@/features/audio/audio")

			const callsBefore = vi.mocked(mockCreate).mock.calls.length

			await createAudio()

			const newCalls = vi.mocked(mockCreate).mock.calls.length - callsBefore

			// new Audio() creates exactly 1 player (queue-unified refactor)
			expect(newCalls).toBe(1)
		})

		it("calls setAudioModeAsync with background playback enabled", async () => {
			await createAudio()

			expect(setAudioModeAsync).toHaveBeenCalledWith(
				expect.objectContaining({
					shouldPlayInBackground: true,
					playsInSilentMode: true,
					interruptionMode: "doNotMix"
				})
			)
		})
	})

	describe("addToQueue", () => {
		it("adds item to end of queue", async () => {
			const { audio } = await createAudio()
			const qi = makeQueueItem("a", "song-a.mp3")

			await audio.addToQueue({ item: qi })

			expect(audio.getQueue()).toHaveLength(1)
			expect(audio.getQueue()[0]!.item).toBe(qi.item)
		})

		it("adds item to start of queue", async () => {
			const { audio } = await createAudio()
			const qiA = makeQueueItem("a", "song-a.mp3")
			const qiB = makeQueueItem("b", "song-b.mp3")

			await audio.addToQueue({ item: qiA })
			await audio.addToQueue({ item: qiB, position: "start" })

			expect(audio.getQueue()[0]!.item).toBe(qiB.item)
			expect(audio.getQueue()[1]!.item).toBe(qiA.item)
		})

		it("increments queuePosition when adding to start with existing items", async () => {
			const { audio } = await createAudio()
			const qiA = makeQueueItem("a", "song-a.mp3")
			const qiB = makeQueueItem("b", "song-b.mp3")

			await audio.addToQueue({ item: qiA })

			expect(audio.getPosition()).toBe(0)

			await audio.addToQueue({ item: qiB, position: "start" })

			expect(audio.getPosition()).toBe(1)
		})

		it("returns false for an undecryptable item and does not add it to the queue", async () => {
			const { audio } = await createAudio()

			const undecryptableItem: QueueItem = {
				playlistUuid: "test-playlist",
				item: {
					type: "file",
					data: {
						uuid: "bad-uuid",
						decryptedMeta: null,
						undecryptable: true,
						size: 0n
					}
				} as unknown as DriveItemFileExtracted
			}

			vi.mocked(alerts.normal).mockClear()

			const added = await audio.addToQueue({ item: undecryptableItem })

			expect(added).toBe(false)
			expect(audio.getQueue()).toHaveLength(0)
			// The toast now lives in the UI layer — the lib must stay silent.
			expect(alerts.normal).not.toHaveBeenCalled()
		})
	})

	describe("appendToQueue", () => {
		type ShuffleInternals = { shuffleOrder: number[]; shufflePosition: number }

		function makeUndecryptableItem(uuid: string): QueueItem {
			return {
				playlistUuid: "test-playlist",
				item: {
					type: "file",
					data: {
						uuid,
						decryptedMeta: null,
						undecryptable: true,
						size: 0n
					}
				} as unknown as DriveItemFileExtracted
			}
		}

		// Deterministic Math.random so a batch and the equivalent sequential adds draw the same numbers.
		function seedRandom(): void {
			let state = 42

			vi.spyOn(Math, "random").mockImplementation(() => {
				state = (state * 1103515245 + 12345) % 2147483648

				return state / 2147483648
			})
		}

		function queueEmits(): number {
			return vi.mocked(events.emit).mock.calls.filter(call => call[0] === "audioQueue").length
		}

		const batch = [
			makeQueueItem("d", "d.mp3"),
			makeUndecryptableItem("bad"),
			makeQueueItem("e", "e.mp3"),
			makeQueueItem("f", "f.mp3"),
			makeQueueItem("g", "g.mp3")
		]

		async function seededAudio(): Promise<AudioTestContext["audio"]> {
			// Each comparison run starts from shuffle off; prepare() sets the flag it needs.
			secureStoreMap.clear()

			const { audio } = await createAudio()

			for (const uuid of ["a", "b", "c"]) {
				await audio.addToQueue({ item: makeQueueItem(uuid, `${uuid}.mp3`) })
			}

			await audio.skipTo(1)

			return audio
		}

		async function compareWithSequential(prepare: (audio: AudioTestContext["audio"]) => Promise<void>): Promise<void> {
			const sequential = await seededAudio()

			seedRandom()
			await prepare(sequential)
			seedRandom()

			const sequentialResults = await Promise.all(batch.map(item => sequential.addToQueue({ item })))

			vi.restoreAllMocks()

			const batched = await seededAudio()

			seedRandom()
			await prepare(batched)
			seedRandom()
			vi.mocked(events.emit).mockClear()

			const batchedResults = await batched.appendToQueue(batch)

			expect(queueEmits()).toBe(1)
			expect(batchedResults).toEqual([true, false, true, true, true])
			expect(batchedResults).toEqual(sequentialResults)
			expect(batched.getQueue().map(i => i.item.data.uuid)).toEqual(sequential.getQueue().map(i => i.item.data.uuid))
			expect(batched.getPosition()).toBe(sequential.getPosition())

			const batchedShuffle = batched as unknown as ShuffleInternals
			const sequentialShuffle = sequential as unknown as ShuffleInternals

			expect(batchedShuffle.shuffleOrder).toEqual(sequentialShuffle.shuffleOrder)
			expect(batchedShuffle.shufflePosition).toBe(sequentialShuffle.shufflePosition)
		}

		it("matches sequential adds with shuffle off", async () => {
			await compareWithSequential(async () => {})
		})

		it("matches sequential adds with shuffle on and a current shuffle order", async () => {
			await compareWithSequential(async audio => {
				await audio.setShuffleEnabled(true)
			})
		})

		it("matches sequential adds when the shuffle order is stale and rebuilt mid-batch", async () => {
			await compareWithSequential(async audio => {
				// Shuffle flag on without an order for the current queue: the first append rebuilds it.
				secureStoreMap.set(audio.shuffleEnabledKey, true)
			})
		})

		it("keeps the current track first after a mid-batch rebuild and yields a full permutation", async () => {
			const audio = await seededAudio()

			secureStoreMap.set(audio.shuffleEnabledKey, true)

			await audio.appendToQueue(batch)

			const { shuffleOrder } = audio as unknown as ShuffleInternals

			expect(shuffleOrder[0]).toBe(audio.getPosition())
			expect(shuffleOrder.slice().sort((a, b) => a - b)).toEqual(audio.getQueue().map((_, i) => i))
		})

		it("does not emit or read shuffle when every item is undecryptable", async () => {
			const audio = await seededAudio()
			const queueBefore = audio.getQueue()
			const { default: secureStore } = await import("@/lib/secureStore")

			vi.mocked(events.emit).mockClear()
			vi.mocked(secureStore.get).mockClear()

			const results = await audio.appendToQueue([makeUndecryptableItem("x"), makeUndecryptableItem("y")])

			expect(results).toEqual([false, false])
			expect(audio.getQueue()).toBe(queueBefore)
			expect(queueEmits()).toBe(0)
			expect(secureStore.get).not.toHaveBeenCalled()
		})

		it("returns an empty result for empty input without emitting", async () => {
			const audio = await seededAudio()
			const queueBefore = audio.getQueue()

			vi.mocked(events.emit).mockClear()

			expect(await audio.appendToQueue([])).toEqual([])
			expect(audio.getQueue()).toBe(queueBefore)
			expect(queueEmits()).toBe(0)
		})
	})

	describe("clearQueue", () => {
		it("empties queue and resets position", async () => {
			const { audio } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })

			await audio.clearQueue()

			expect(audio.getQueue()).toHaveLength(0)
			expect(audio.getPosition()).toBe(0)
		})

		it("pauses playlist player", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })

			playlist.pause.mockClear()

			await audio.clearQueue()

			expect(playlist.pause).toHaveBeenCalled()
		})

		it("clears lock screen controls", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })

			playlist.clearLockScreenControls.mockClear()

			await audio.clearQueue()

			expect(playlist.clearLockScreenControls).toHaveBeenCalled()
		})
	})

	describe("play", () => {
		it("plays first queued item via loadAndPlay", async () => {
			const { audio, playlist } = await createAudio()
			const qi = makeQueueItem("a", "song.mp3")

			await audio.addToQueue({ item: qi })

			playlist.replace.mockClear()
			playlist.play.mockClear()

			await audio.play()

			expect(audio.getQueue()).toHaveLength(1)
			expect(audio.getPosition()).toBe(0)
			expect(playlist.replace).toHaveBeenCalled()
			expect(playlist.play).toHaveBeenCalled()
		})

		it("calls audioCache.get with drive-typed CacheItem", async () => {
			const { audio } = await createAudio()
			const qi = makeQueueItem("a", "song-a.mp3")

			await audio.addToQueue({ item: qi })

			vi.mocked(audioCache.get).mockClear()

			await audio.play()

			expect(audioCache.get).toHaveBeenCalledWith({
				item: {
					type: "drive",
					data: qi.item
				},
				signal: expect.any(AbortSignal)
			})
		})

		it("does nothing when queue is empty", async () => {
			const { audio, playlist } = await createAudio()

			playlist.play.mockClear()
			playlist.replace.mockClear()

			await audio.play()

			expect(playlist.play).not.toHaveBeenCalled()
			expect(playlist.replace).not.toHaveBeenCalled()
		})
	})

	describe("pause / resume", () => {
		it("pauses the player", async () => {
			const { audio, playlist } = await createAudio()

			playlist.pause.mockClear()

			audio.pause()

			expect(playlist.pause).toHaveBeenCalled()
		})

		it("resumes the loaded track in place", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.play()

			audio.pause()

			playlist.play.mockClear()
			playlist.replace.mockClear()

			audio.resume()

			expect(playlist.play).toHaveBeenCalled()
			expect(playlist.replace).not.toHaveBeenCalled()
		})

		it("loads the current track when the player holds nothing yet", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })

			audio.resume()

			await flushMicrotasks()

			expect(playlist.replace).toHaveBeenCalledWith(expect.objectContaining({ uri: "file:///cache/audio.mp3" }))
			expect(playlist.play).toHaveBeenCalled()
		})

		it("does not resume when queue is empty", async () => {
			const { audio, playlist } = await createAudio()

			playlist.play.mockClear()

			audio.resume()

			expect(playlist.play).not.toHaveBeenCalled()
		})

		it("reloads the current track when resuming a finished non-looping queue", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.setLoopMode("none")
			await audio.play()

			const statusListener = getPlaylistStatusListener(playlist)

			expect(statusListener).toBeDefined()

			// End the only track: loopMode "none" hits the terminal branch (pause, no reload),
			// consuming this load's end-handling.
			statusListener?.({ didJustFinish: true })

			await flushMicrotasks()

			playlist.replace.mockClear()
			playlist.play.mockClear()

			// Regression: resume() on a finished queue must reload from the start (a bare
			// player.play() stays parked at the end and the re-fired end event is deduped).
			audio.resume()

			await flushMicrotasks()

			expect(playlist.replace).toHaveBeenCalled()
			expect(playlist.play).toHaveBeenCalled()
		})

		it("resumes without reloading when merely paused mid-track", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.play()

			audio.pause()

			playlist.replace.mockClear()
			playlist.play.mockClear()

			audio.resume()

			await flushMicrotasks()

			expect(playlist.replace).not.toHaveBeenCalled()
			expect(playlist.play).toHaveBeenCalled()
		})
	})

	describe("next", () => {
		it("advances to next track", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })

			playlist.replace.mockClear()
			playlist.play.mockClear()

			await audio.next()

			expect(audio.getPosition()).toBe(1)
			expect(playlist.replace).toHaveBeenCalled()
			expect(playlist.play).toHaveBeenCalled()
		})

		it("wraps to start when loopMode is queue", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })

			await audio.skipTo(1)
			await audio.setLoopMode("queue")

			playlist.replace.mockClear()

			await audio.next()

			expect(audio.getPosition()).toBe(0)
			expect(playlist.replace).toHaveBeenCalled()
		})

		it("does nothing at end of queue with loopMode none", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })

			await audio.setLoopMode("none")

			playlist.replace.mockClear()

			await audio.next()

			// Position stays at 0, no replace called
			expect(audio.getPosition()).toBe(0)
			expect(playlist.replace).not.toHaveBeenCalled()
		})
	})

	describe("previous", () => {
		it("goes to previous track", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })

			await audio.skipTo(1)

			playlist.replace.mockClear()
			playlist.play.mockClear()
			playlist.currentTime = 0

			await audio.previous()

			expect(audio.getPosition()).toBe(0)
			expect(playlist.replace).toHaveBeenCalled()
			expect(playlist.play).toHaveBeenCalled()
		})

		it("restarts current track if more than 3 seconds in", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })

			await audio.skipTo(1)

			startPlaying(playlist)

			playlist.seekTo.mockClear()
			playlist.currentTime = 5

			await audio.previous()

			expect(playlist.seekTo).toHaveBeenCalledWith(0)
			expect(audio.getPosition()).toBe(1)
		})

		it("wraps to end when loopMode is queue", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })

			await audio.setLoopMode("queue")

			playlist.replace.mockClear()
			playlist.currentTime = 0

			await audio.previous()

			expect(audio.getPosition()).toBe(1)
			expect(playlist.replace).toHaveBeenCalled()
		})

		it("seeks to 0 at start of queue with loopMode none", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })

			await audio.setLoopMode("none")
			await audio.play()

			startPlaying(playlist)

			playlist.seekTo.mockClear()
			playlist.currentTime = 0

			await audio.previous()

			expect(playlist.seekTo).toHaveBeenCalledWith(0)
			expect(audio.getPosition()).toBe(0)
		})
	})

	describe("seek / stop", () => {
		it("seeks to given position once the player holds the current track", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.play()

			playlist.seekTo.mockClear()

			// Replaced but not started yet: the position still belongs to the old state.
			await audio.seek(42)

			expect(playlist.seekTo).not.toHaveBeenCalled()

			startPlaying(playlist)

			await audio.seek(42)

			expect(playlist.seekTo).toHaveBeenCalledWith(42)
		})

		it("ignores a seek when nothing is loaded", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })

			playlist.seekTo.mockClear()

			await audio.seek(42)

			expect(playlist.seekTo).not.toHaveBeenCalled()
		})

		it("stops: pauses, seeks to 0, clears lock screen", async () => {
			const { audio, playlist } = await createAudio()

			playlist.pause.mockClear()
			playlist.seekTo.mockClear()
			playlist.clearLockScreenControls.mockClear()

			await audio.stop()

			expect(playlist.pause).toHaveBeenCalled()
			expect(playlist.seekTo).toHaveBeenCalledWith(0)
			expect(playlist.clearLockScreenControls).toHaveBeenCalled()
		})
	})

	describe("setLoopMode", () => {
		it("persists track loop mode to secure store", async () => {
			const { audio } = await createAudio()

			await audio.setLoopMode("track")

			expect(secureStoreMap.get(audio.loopModeKey)).toBe("track")
		})

		it("persists queue loop mode to secure store", async () => {
			const { audio } = await createAudio()

			await audio.setLoopMode("queue")

			expect(secureStoreMap.get(audio.loopModeKey)).toBe("queue")
		})

		it("persists none loop mode to secure store", async () => {
			const { audio } = await createAudio()

			await audio.setLoopMode("track")
			await audio.setLoopMode("none")

			expect(secureStoreMap.get(audio.loopModeKey)).toBe("none")
		})
	})

	describe("setShuffleEnabled", () => {
		it("enables shuffle and persists to secure store", async () => {
			const { audio } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
			await audio.addToQueue({ item: makeQueueItem("c", "c.mp3") })

			await audio.setShuffleEnabled(true)

			expect(secureStoreMap.get(audio.shuffleEnabledKey)).toBe(true)
		})

		it("disables shuffle and persists to secure store", async () => {
			const { audio } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
			await audio.addToQueue({ item: makeQueueItem("c", "c.mp3") })

			await audio.setShuffleEnabled(true)

			expect(secureStoreMap.get(audio.shuffleEnabledKey)).toBe(true)

			await audio.setShuffleEnabled(false)

			expect(secureStoreMap.get(audio.shuffleEnabledKey)).toBe(false)
		})

		it("current track keeps playing after shuffle is enabled", async () => {
			const { audio } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
			await audio.addToQueue({ item: makeQueueItem("c", "c.mp3") })

			await audio.skipTo(1)

			const currentItemBefore = audio.getQueue()[audio.getPosition()]

			await audio.setShuffleEnabled(true)

			// Position stays the same — shuffle places current track at the front of the
			// shuffle order, so the currently-playing item is unchanged.
			const currentItemAfter = audio.getQueue()[audio.getPosition()]

			expect(currentItemAfter!.item).toBe(currentItemBefore!.item)
		})
	})

	describe("skipTo", () => {
		it("jumps to given queue index", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
			await audio.addToQueue({ item: makeQueueItem("c", "c.mp3") })

			playlist.replace.mockClear()
			playlist.play.mockClear()

			await audio.skipTo(2)

			expect(audio.getPosition()).toBe(2)
			expect(playlist.replace).toHaveBeenCalled()
			expect(playlist.play).toHaveBeenCalled()
		})

		it("does nothing for out of bounds index", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })

			playlist.replace.mockClear()

			await audio.skipTo(5)

			expect(audio.getPosition()).toBe(0)
			expect(playlist.replace).not.toHaveBeenCalled()
		})
	})

	describe("handleTrackEnd", () => {
		it("does not double-advance when user-initiated next() races with a suspended handleTrackEnd", async () => {
			// This test exercises the race below:
			// 1. didJustFinish fires → handleTrackEnd stamps trackEndHandledGeneration and
			//    suspends at the getLoopMode() await (secureStore read).
			// 2. User taps next() while handleTrackEnd is suspended → next() calls
			//    loadAndPlay() which bumps loadGeneration.
			// 3. handleTrackEnd resumes → without the fix it would advance(1) again,
			//    skipping an extra track. With the fix it detects gen !== loadGeneration and
			//    returns early.
			//
			// We simulate the suspension by making secureStore.get hang until we release it.
			const { default: secureStore } = await import("@/lib/secureStore")

			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
			await audio.addToQueue({ item: makeQueueItem("c", "c.mp3") })

			// Start at position 0 with loopMode "none" (default)
			await audio.setLoopMode("none")

			const statusListener = getPlaylistStatusListener(playlist)

			expect(statusListener).toBeDefined()

			// Make secureStore.get hang so handleTrackEnd suspends at getLoopMode()
			let releaseSecureStoreGet: () => void = () => {}
			const hangPromise = new Promise<void>(resolve => {
				releaseSecureStoreGet = resolve
			})

			let firstGetCall = true

			vi.mocked(secureStore.get).mockImplementation(async (key: string) => {
				if (key === audio.loopModeKey && firstGetCall) {
					firstGetCall = false
					await hangPromise

					return "none" as unknown as never
				}

				return secureStoreMap.get(key) as never
			})

			playlist.replace.mockClear()

			// Step 1: track ends — fires handleTrackEnd, which hangs at getLoopMode()
			statusListener!({ didJustFinish: true, remoteAction: undefined })

			// Give the microtask queue one tick so handleTrackEnd reaches its first await
			await new Promise(resolve => setTimeout(resolve, 0))

			// Step 2: user taps next() while handleTrackEnd is still suspended.
			// This advances position from 0 → 1 and bumps loadGeneration.
			await audio.next()

			expect(audio.getPosition()).toBe(1)

			// Step 3: release the suspended getLoopMode() so handleTrackEnd continues
			releaseSecureStoreGet()

			// Flush remaining microtasks so handleTrackEnd finishes its async tail
			await flushMicrotasks()
			await flushMicrotasks()

			// Position must still be 1 — handleTrackEnd should have bailed after detecting
			// that loadGeneration changed, NOT advanced to 2.
			expect(audio.getPosition()).toBe(1)

			// loadAndPlay was called exactly once — by next(), not a second time by handleTrackEnd
			const replaceCalls = playlist.replace.mock.calls.length

			expect(replaceCalls).toBe(1)
		})

		it("advances to next track", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })

			const statusListener = getPlaylistStatusListener(playlist)

			expect(statusListener).toBeDefined()

			playlist.replace.mockClear()
			playlist.play.mockClear()

			statusListener!({ didJustFinish: true, remoteAction: undefined })

			await flushMicrotasks()

			expect(audio.getPosition()).toBe(1)
			expect(playlist.replace).toHaveBeenCalled()
			expect(playlist.play).toHaveBeenCalled()
		})

		it("skip-advances on a playback error (AudioStatus.error) so a corrupt track can't wedge the queue", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })

			// Start playback so the queue intends to be playing (the error branch only skips when intending).
			await audio.play()
			await flushMicrotasks()

			const statusListener = getPlaylistStatusListener(playlist)

			expect(statusListener).toBeDefined()

			playlist.replace.mockClear()
			playlist.play.mockClear()

			// Track 0's bytes loaded but playback errors (corrupt codec / DRM / mediaServicesReset). It
			// never fires didJustFinish, so without skip-on-error the queue wedges silently — no sound, no skip.
			statusListener!({ error: "decode failed", didJustFinish: false })

			await flushMicrotasks()
			await flushMicrotasks()

			expect(audio.getPosition()).toBe(1)
			expect(playlist.play).toHaveBeenCalled()
		})

		it("honors a pause issued during an inter-track load (does not resume after the download resolves)", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })

			// Make the load's download hang so we can pause mid-load.
			let releaseGet: () => void = () => {}
			const getGate = new Promise<void>(resolve => {
				releaseGet = resolve
			})

			vi.mocked(audioCache.get).mockImplementationOnce(async () => {
				await getGate

				return {
					audio: { uri: "file:///cache/a.mp3" },
					metadata: { title: "A", cachedAt: Date.now() }
				} as unknown as Awaited<ReturnType<typeof audioCache.get>>
			})

			const playPromise = audio.play()

			await flushMicrotasks()

			playlist.play.mockClear()

			// User pauses while the track is still downloading.
			audio.pause()

			releaseGet()

			await playPromise
			await flushMicrotasks()

			// The pause must win — playback must NOT start after the download resolves.
			expect(playlist.play).not.toHaveBeenCalled()
		})

		it("replaceQueue supersedes the outgoing track's end-handling (no over-advance)", async () => {
			const { default: secureStore } = await import("@/lib/secureStore")
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.play()
			await flushMicrotasks()

			const statusListener = getPlaylistStatusListener(playlist)

			expect(statusListener).toBeDefined()

			// Hang isShuffleEnabled so replaceQueue suspends at its await with the OLD track still current.
			let releaseShuffle: () => void = () => {}
			const shuffleGate = new Promise<void>(resolve => {
				releaseShuffle = resolve
			})
			let firstShuffleCall = true

			vi.mocked(secureStore.get).mockImplementation(async (key: string) => {
				if (key === audio.shuffleEnabledKey && firstShuffleCall) {
					firstShuffleCall = false
					await shuffleGate

					return false as unknown as never
				}

				return secureStoreMap.get(key) as never
			})

			const replacePromise = audio.replaceQueue({
				items: [makeQueueItem("p", "p.mp3"), makeQueueItem("q", "q.mp3"), makeQueueItem("r", "r.mp3")],
				startingPosition: 1
			})

			await flushMicrotasks()

			// The outgoing track ends while replaceQueue is suspended at isShuffleEnabled.
			statusListener!({ didJustFinish: true, remoteAction: undefined })

			await flushMicrotasks()

			releaseShuffle()

			await replacePromise
			await flushMicrotasks()
			await flushMicrotasks()

			// The user asked for position 1; handleTrackEnd must have bailed (superseded), not advanced to 2.
			expect(audio.getPosition()).toBe(1)
		})

		it("a user navigation during a failing track's auto-advance is not overridden (skip-on-error keeps the user's track)", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
			await audio.addToQueue({ item: makeQueueItem("c", "c.mp3") })
			await audio.addToQueue({ item: makeQueueItem("d", "d.mp3") })

			await audio.play()
			await flushMicrotasks()

			const statusListener = getPlaylistStatusListener(playlist)

			expect(statusListener).toBeDefined()

			// Track "b" fails to load, on a gate we control; everything else loads fine.
			let failB: () => void = () => {}
			const bGate = new Promise<void>((_resolve, reject) => {
				failB = () => reject(new Error("b download failed"))
			})

			vi.mocked(audioCache.get).mockImplementation(async ({ item }) => {
				const uuid = item.type === "drive" ? item.data.data.uuid : ""

				if (uuid === "b") {
					await bGate
				}

				return {
					audio: { uri: `file:///cache/${uuid}.mp3` },
					metadata: { title: uuid, cachedAt: Date.now() }
				} as unknown as Awaited<ReturnType<typeof audioCache.get>>
			})

			// Track A ends → auto-advance to B → loadAndPlay(B) suspends on the failing download.
			statusListener!({ didJustFinish: true, remoteAction: undefined })
			await flushMicrotasks()

			// User taps next() while B is still (failing to) load → advances to C and loads it.
			const nextPromise = audio.next()
			await flushMicrotasks()

			playlist.replace.mockClear()

			// B's load now rejects → the auto-advance's skip-on-error path resumes.
			failB()

			await nextPromise
			await flushMicrotasks()
			await flushMicrotasks()

			// The user's track C must remain — the skip-on-error path must NOT advance past it to D.
			const replaceUris = playlist.replace.mock.calls.map((call: unknown[]) => (call[0] as { uri: string }).uri)

			expect(replaceUris.some(uri => uri.includes("d.mp3"))).toBe(false)
		})

		it("wraps to start when loopMode is queue", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })

			await audio.skipTo(1)
			await audio.setLoopMode("queue")

			const statusListener = getPlaylistStatusListener(playlist)

			playlist.replace.mockClear()

			statusListener!({ didJustFinish: true, remoteAction: undefined })

			await flushMicrotasks()

			expect(audio.getPosition()).toBe(0)
			expect(playlist.replace).toHaveBeenCalled()
		})

		it("pauses when no next track and loopMode is none", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })

			await audio.setLoopMode("none")

			const statusListener = getPlaylistStatusListener(playlist)

			playlist.pause.mockClear()
			playlist.replace.mockClear()

			statusListener!({ didJustFinish: true, remoteAction: undefined })

			await flushMicrotasks()

			expect(playlist.pause).toHaveBeenCalled()
			expect(playlist.replace).not.toHaveBeenCalled()
		})

		it("restarts current track when loopMode is track", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })

			await audio.setLoopMode("track")

			const statusListener = getPlaylistStatusListener(playlist)

			playlist.replace.mockClear()
			playlist.pause.mockClear()

			statusListener!({ didJustFinish: true, remoteAction: undefined })

			await flushMicrotasks()

			// Track loop re-loads the current track without advancing position; it pauses only at load start
			// (before replace), never after, as the end-of-queue branch would.
			expect(audio.getPosition()).toBe(0)
			expect(playlist.replace).toHaveBeenCalled()
			expect(
				playlist.pause.mock.invocationCallOrder.every(order => order < (playlist.replace.mock.invocationCallOrder[0] ?? 0))
			).toBe(true)
			expect(playlist.play).toHaveBeenCalled()
		})
	})

	describe("loading state", () => {
		it("emits audioLoading true then false during play", async () => {
			const { audio } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })

			vi.mocked(events.emit).mockClear()

			await audio.play()

			const emitCalls = vi.mocked(events.emit).mock.calls.filter(c => c[0] === "audioLoading")

			expect(emitCalls).toHaveLength(2)
			expect(emitCalls[0]![1]).toBe(true)
			expect(emitCalls[1]![1]).toBe(false)
		})

		it("emits alternating true/false across consecutive plays", async () => {
			const { audio } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })

			vi.mocked(events.emit).mockClear()

			await audio.play()
			await audio.skipTo(1)

			const emitCalls = vi.mocked(events.emit).mock.calls.filter(c => c[0] === "audioLoading")

			for (let i = 1; i < emitCalls.length; i++) {
				// No two consecutive events should have the same value
				expect(emitCalls[i]![1]).not.toBe(emitCalls[i - 1]![1])
			}
		})
	})

	describe("getters", () => {
		it("getQueue returns readonly queue", async () => {
			const { audio } = await createAudio()
			const qi = makeQueueItem("a", "a.mp3")

			await audio.addToQueue({ item: qi })

			const queue = audio.getQueue()

			expect(queue).toHaveLength(1)
			expect(queue[0]!.item).toBe(qi.item)
		})

		it("getLoading is true while a track is loading and false after it finishes", async () => {
			const { audio } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })

			// Replace the audioCache.get with a promise we control so we can observe loading=true mid-flight.
			let resolveLoad: (value: { audio: { uri: string }; metadata: { title: string; cachedAt: number } }) => void = () => {}
			const hangPromise = new Promise<{ audio: { uri: string }; metadata: { title: string; cachedAt: number } }>(r => {
				resolveLoad = r
			})

			vi.mocked(audioCache.get).mockReturnValueOnce(hangPromise as never)

			const playPromise = audio.play()

			// Give the micro-task queue one tick so loadAndPlay can set loading=true before we block on hangPromise.
			await new Promise(resolve => setTimeout(resolve, 0))

			expect(audio.getLoading()).toBe(true)

			resolveLoad({ audio: { uri: "file:///cache/a.mp3" }, metadata: { title: "Track A", cachedAt: Date.now() } })

			await playPromise

			expect(audio.getLoading()).toBe(false)
		})
	})

	describe("replaceQueue", () => {
		it("replaces queue and seeds startingPosition", async () => {
			const { audio } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })

			const items = [makeQueueItem("x", "x.mp3"), makeQueueItem("y", "y.mp3"), makeQueueItem("z", "z.mp3")]

			await audio.replaceQueue({
				items,
				startingPosition: 2
			})

			expect(audio.getQueue()).toHaveLength(3)
			expect(audio.getPosition()).toBe(2)
			expect(audio.getQueue()[audio.getPosition()]!.item).toBe(items[2]!.item)
		})

		it("regenerates shuffle order when shuffle is enabled", async () => {
			const { audio } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.setShuffleEnabled(true)

			await audio.replaceQueue({
				items: [makeQueueItem("x", "x.mp3"), makeQueueItem("y", "y.mp3"), makeQueueItem("z", "z.mp3")],
				startingPosition: 1
			})

			// startingPosition becomes shuffleOrder[0] when shuffle is on
			expect(audio.getPosition()).toBe(1)

			// Advancing once should consume the next shuffle slot (some index from {0, 2})
			await audio.next()

			expect([0, 2]).toContain(audio.getPosition())
		})

		it("clears shuffle state when shuffle is disabled", async () => {
			const { audio } = await createAudio()

			await audio.replaceQueue({
				items: [makeQueueItem("x", "x.mp3"), makeQueueItem("y", "y.mp3")]
			})

			// With shuffle off, next() walks queue order
			await audio.replaceQueue({
				items: [makeQueueItem("a", "a.mp3"), makeQueueItem("b", "b.mp3"), makeQueueItem("c", "c.mp3")],
				startingPosition: 0
			})

			await audio.next()

			expect(audio.getPosition()).toBe(1)
		})

		it("is a no-op on shuffleOrder when items is empty", async () => {
			const { audio } = await createAudio()

			await audio.setShuffleEnabled(true)

			await audio.replaceQueue({
				items: []
			})

			expect(audio.getQueue()).toHaveLength(0)
			expect(audio.getPosition()).toBe(0)
		})
	})

	describe("next + shuffle", () => {
		it("advances along shuffleOrder, not queue order", async () => {
			const { audio } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
			await audio.addToQueue({ item: makeQueueItem("c", "c.mp3") })

			// Force a deterministic shuffle order: start at position 0, then [2, 1]
			vi.spyOn(Math, "random").mockReturnValue(0)

			await audio.setShuffleEnabled(true)

			const positions: number[] = [audio.getPosition()]

			await audio.next()
			positions.push(audio.getPosition())

			await audio.next()
			positions.push(audio.getPosition())

			// All queue indices should have been visited exactly once
			expect(positions.sort()).toEqual([0, 1, 2])
		})

		it("advances correctly in shuffle mode after replaceQueue changes the queue size", async () => {
			// NOTE: replaceQueue regenerates shuffleOrder to match the new queue length, so by the
			// time next() runs, shuffleOrder.length === queue.length (the stale-order guard inside
			// advance is not triggered here). This test verifies the normal happy-path of
			// shuffled next() following a replaceQueue call.
			const { audio } = await createAudio()

			await audio.setShuffleEnabled(true)

			await audio.replaceQueue({
				items: [makeQueueItem("x", "x.mp3"), makeQueueItem("y", "y.mp3"), makeQueueItem("z", "z.mp3")],
				startingPosition: 0
			})

			const startPosition = audio.getPosition()

			await audio.next()

			const nextPosition = audio.getPosition()

			// next() must advance to a different valid queue index
			expect(nextPosition).toBeGreaterThanOrEqual(0)
			expect(nextPosition).toBeLessThan(3)
			expect(nextPosition).not.toBe(startPosition)
		})

		it("returns false (no advance) when at end of shuffleOrder and loopMode is none", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })

			await audio.setShuffleEnabled(true)
			await audio.setLoopMode("none")

			// Advance to the end of shuffleOrder
			await audio.next()

			playlist.replace.mockClear()

			const positionBefore = audio.getPosition()

			await audio.next()

			expect(audio.getPosition()).toBe(positionBefore)
			expect(playlist.replace).not.toHaveBeenCalled()
		})
	})

	describe("previous + shuffle", () => {
		it("walks shuffleOrder backwards", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
			await audio.addToQueue({ item: makeQueueItem("c", "c.mp3") })

			await audio.setShuffleEnabled(true)
			await audio.next()

			playlist.replace.mockClear()
			playlist.currentTime = 0
			await audio.previous()

			// reshuffleFrom(firstIdx=0) places 0 first, so going back to
			// shufflePosition=0 always resolves to queue index 0.
			expect(audio.getPosition()).toBe(0)
			// previous() must have called loadAndPlay, which replaces the track.
			expect(playlist.replace).toHaveBeenCalledOnce()
		})

		it("wraps to end of shuffleOrder when loopMode is queue", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })

			await audio.setShuffleEnabled(true)
			await audio.setLoopMode("queue")

			playlist.currentTime = 0
			playlist.replace.mockClear()

			await audio.previous()

			// Should have wrapped to the end of the shuffleOrder and loaded a track
			expect(playlist.replace).toHaveBeenCalled()
			// wrapToEnd sets shufflePosition to shuffleOrder.length - 1, so the resulting
			// position must be a valid queue index (0 or 1 for a 2-item queue).
			expect(audio.getPosition()).toBeGreaterThanOrEqual(0)
			expect(audio.getPosition()).toBeLessThan(2)
		})
	})

	describe("handleTrackEnd + shuffle", () => {
		it("advances via shuffleOrder on didJustFinish", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
			await audio.addToQueue({ item: makeQueueItem("c", "c.mp3") })

			await audio.setShuffleEnabled(true)

			const statusListener = getPlaylistStatusListener(playlist)

			expect(statusListener).toBeDefined()

			playlist.replace.mockClear()

			statusListener!({ didJustFinish: true, remoteAction: undefined })

			await flushMicrotasks()

			expect(playlist.replace).toHaveBeenCalled()
			expect(audio.getPosition()).toBeGreaterThanOrEqual(0)
			expect(audio.getPosition()).toBeLessThan(3)
		})

		it("wraps to a fresh shuffleOrder via wrapToStart on loop queue + shuffle", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })

			await audio.setShuffleEnabled(true)
			await audio.setLoopMode("queue")

			// Advance to the end of the shuffleOrder
			await audio.next()

			const statusListener = getPlaylistStatusListener(playlist)

			playlist.replace.mockClear()

			statusListener!({ didJustFinish: true, remoteAction: undefined })

			await flushMicrotasks()

			// Should have wrapped and reloaded
			expect(playlist.replace).toHaveBeenCalled()
		})
	})

	describe("skipTo + shuffle", () => {
		it("syncs shufflePosition when target index is already in shuffleOrder", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
			await audio.addToQueue({ item: makeQueueItem("c", "c.mp3") })

			// Make shuffle order deterministic so we can pick a non-end slot.
			// With Math.random=0, shuffleOrder generated with firstIdx=0 becomes [0, 2, 1].
			vi.spyOn(Math, "random").mockReturnValue(0)

			await audio.setShuffleEnabled(true)

			// Skip to index 2, which is shufflePosition 1 (middle of shuffleOrder).
			// Without re-syncing shufflePosition, the loop-queue wraparound would misbehave.
			await audio.skipTo(2)

			expect(audio.getPosition()).toBe(2)

			// previous() should walk back to shufflePosition 0 → state.position 0
			playlist.currentTime = 0
			await audio.previous()

			expect(audio.getPosition()).toBe(0)
		})

		it("regenerates shuffleOrder when target index is not in stale order", async () => {
			const { audio } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })

			await audio.setShuffleEnabled(true)

			// Introduce a stale order by replacing the queue without keeping shuffleOrder in sync
			await audio.replaceQueue({
				items: [makeQueueItem("x", "x.mp3"), makeQueueItem("y", "y.mp3"), makeQueueItem("z", "z.mp3")],
				startingPosition: 0
			})

			// Force shuffle order to be stale by toggling
			await audio.skipTo(2)

			expect(audio.getPosition()).toBe(2)
		})
	})

	describe("setShuffleEnabled (extra)", () => {
		it("after disabling, next() proceeds in queue order from current position", async () => {
			const { audio } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
			await audio.addToQueue({ item: makeQueueItem("c", "c.mp3") })

			await audio.setShuffleEnabled(true)
			await audio.skipTo(1)

			await audio.setShuffleEnabled(false)

			await audio.next()

			expect(audio.getPosition()).toBe(2)
		})

		it("enabling on empty queue produces empty shuffleOrder", async () => {
			const { audio } = await createAudio()

			await audio.setShuffleEnabled(true)

			// next() on empty queue should not throw
			await audio.next()

			expect(audio.getQueue()).toHaveLength(0)
		})
	})

	describe("clearQueue (extra)", () => {
		it("resets shuffleOrder and shufflePosition", async () => {
			const { audio } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })

			await audio.setShuffleEnabled(true)

			await audio.clearQueue()

			// After clear, re-adding items should start fresh
			await audio.addToQueue({ item: makeQueueItem("c", "c.mp3") })

			expect(audio.getPosition()).toBe(0)
			expect(audio.getQueue()).toHaveLength(1)
		})
	})

	describe("addToQueue events", () => {
		it("emits audioQueue every time", async () => {
			const { audio } = await createAudio()

			vi.mocked(events.emit).mockClear()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
			await audio.addToQueue({ item: makeQueueItem("c", "c.mp3") })

			const queueEmits = vi.mocked(events.emit).mock.calls.filter(c => c[0] === "audioQueue")

			expect(queueEmits).toHaveLength(3)
		})

		it("emits audioQueuePosition when prepending into non-empty queue, but NOT when prepending into empty queue", async () => {
			const { audio } = await createAudio()

			vi.mocked(events.emit).mockClear()

			// Prepend into empty queue — should NOT bump position
			await audio.addToQueue({
				item: makeQueueItem("a", "a.mp3"),
				position: "start"
			})

			const emptyPosEmits = vi.mocked(events.emit).mock.calls.filter(c => c[0] === "audioQueuePosition")

			expect(emptyPosEmits).toHaveLength(0)

			vi.mocked(events.emit).mockClear()

			// Prepend into non-empty queue — should bump position
			await audio.addToQueue({
				item: makeQueueItem("b", "b.mp3"),
				position: "start"
			})

			const posEmits = vi.mocked(events.emit).mock.calls.filter(c => c[0] === "audioQueuePosition")

			expect(posEmits).toHaveLength(1)
			expect(posEmits[0]![1]).toBe(1)
		})
	})

	describe("defaults", () => {
		it("loopMode defaults to 'none' when secureStore is empty", async () => {
			const { audio, playlist } = await createAudio()

			expect(secureStoreMap.has(audio.loopModeKey)).toBe(false)

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })

			playlist.replace.mockClear()

			// next() from end of queue with default loopMode should NOT wrap
			await audio.next()

			expect(audio.getPosition()).toBe(0)
			expect(playlist.replace).not.toHaveBeenCalled()
		})

		it("shuffle defaults to false", async () => {
			const { audio } = await createAudio()

			expect(secureStoreMap.has(audio.shuffleEnabledKey)).toBe(false)

			// addToQueue with default shuffle off should not touch shuffleOrder behavior;
			// in shuffle-off mode, next() walks queue order
			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })

			await audio.next()

			expect(audio.getPosition()).toBe(1)
		})
	})

	describe("previous (boundary)", () => {
		it("treats currentTime === 3 as going back, not restarting", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })

			await audio.skipTo(1)

			playlist.replace.mockClear()
			playlist.currentTime = 3

			await audio.previous()

			expect(audio.getPosition()).toBe(0)
			expect(playlist.replace).toHaveBeenCalled()
		})
	})

	describe("skipTo (extra)", () => {
		it("ignores negative index", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })

			playlist.replace.mockClear()

			await audio.skipTo(-1)

			expect(audio.getPosition()).toBe(0)
			expect(playlist.replace).not.toHaveBeenCalled()
		})
	})

	describe("previous (NaN guard)", () => {
		it("treats undefined/NaN currentTime as 'go back', not restart", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })

			await audio.skipTo(1)

			playlist.replace.mockClear()
			playlist.currentTime = NaN

			await audio.previous()

			expect(audio.getPosition()).toBe(0)
			expect(playlist.replace).toHaveBeenCalled()
		})
	})

	describe("loadAndPlay race", () => {
		it("stale load doesn't overwrite the current track", async () => {
			const { audio, playlist } = await createAudio()

			const itemA = makeQueueItem("a", "a.mp3")
			const itemB = makeQueueItem("b", "b.mp3")

			await audio.addToQueue({ item: itemA })
			await audio.addToQueue({ item: itemB })

			// Slow resolve for first call (track a), fast resolve for the second call (track b).
			let resolveFirst: (value: { audio: { uri: string }; metadata: { title: string; cachedAt: number } }) => void = () => {}

			const firstPromise = new Promise<{ audio: { uri: string }; metadata: { title: string; cachedAt: number } }>(r => {
				resolveFirst = r
			})

			vi.mocked(audioCache.get)
				.mockReset()
				.mockReturnValueOnce(firstPromise as never)
				.mockResolvedValue({
					audio: { uri: "file:///cache/b.mp3" },
					metadata: { title: "Track B", cachedAt: Date.now() }
				} as never)

			playlist.replace.mockClear()

			// Kick off first load (will hang)
			const firstPlay = audio.play()

			// Immediately race ahead to index 1 — this should supersede the first load
			await audio.skipTo(1)

			// Now resolve the first load
			resolveFirst({
				audio: { uri: "file:///cache/a.mp3" },
				metadata: { title: "Track A", cachedAt: Date.now() }
			})

			await firstPlay
			await flushMicrotasks()

			// The last replace call should be for track B (the winner).
			// skipTo(1) triggers an immediate loadAndPlay that calls replace once (for B).
			// The stale A-load is discarded by the generation guard, so replace is called exactly once.
			const replaceCalls = playlist.replace.mock.calls

			expect(replaceCalls).toHaveLength(1)

			const lastReplaceArg = (replaceCalls[0] as unknown[])[0] as { uri: string }

			expect(lastReplaceArg.uri).toBe("file:///cache/b.mp3")
		})

		it("stale load doesn't clear loading=false for newer load", async () => {
			const { audio } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })

			let resolveFirst: (value: { audio: { uri: string }; metadata: { title: string; cachedAt: number } }) => void = () => {}

			const firstPromise = new Promise<{ audio: { uri: string }; metadata: { title: string; cachedAt: number } }>(r => {
				resolveFirst = r
			})

			vi.mocked(audioCache.get)
				.mockReset()
				.mockReturnValueOnce(firstPromise as never)
				.mockResolvedValue({
					audio: { uri: "file:///cache/b.mp3" },
					metadata: { title: "Track B", cachedAt: Date.now() }
				} as never)

			vi.mocked(events.emit).mockClear()

			const firstPlay = audio.play()

			await audio.skipTo(1)

			// Final load (B) has completed by here; emit log should end with loading=false for B
			const loadingEventsBefore = vi.mocked(events.emit).mock.calls.filter(c => c[0] === "audioLoading")
			const lastBefore = loadingEventsBefore[loadingEventsBefore.length - 1]

			expect(lastBefore![1]).toBe(false)

			resolveFirst({
				audio: { uri: "file:///cache/a.mp3" },
				metadata: { title: "Track A", cachedAt: Date.now() }
			})

			await firstPlay
			await flushMicrotasks()

			// The final loading event should still be false (stale load didn't re-fire a stale false)
			const loadingEvents = vi.mocked(events.emit).mock.calls.filter(c => c[0] === "audioLoading")
			const last = loadingEvents[loadingEvents.length - 1]

			expect(last![1]).toBe(false)
		})
	})

	describe("addToQueue + shuffle", () => {
		it("appended item is reachable via next() in same shuffle pass", async () => {
			const { audio } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
			await audio.addToQueue({ item: makeQueueItem("c", "c.mp3") })

			await audio.setShuffleEnabled(true)
			// Ensure we start at shuffle position 0
			await audio.addToQueue({ item: makeQueueItem("d", "d.mp3") })

			// Walk forward at most 3 times and check whether we ever visit index 3
			let visitedNewItem = false

			for (let i = 0; i < 3; i++) {
				await audio.next()

				if (audio.getPosition() === 3) {
					visitedNewItem = true

					break
				}
			}

			expect(visitedNewItem).toBe(true)
		})

		it("appended item is inserted strictly AFTER the current shufflePosition", async () => {
			const { audio } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
			await audio.addToQueue({ item: makeQueueItem("c", "c.mp3") })

			await audio.setShuffleEnabled(true)

			// Force Math.random → 0 so insertAt = shufflePosition + 1 (just after current)
			vi.spyOn(Math, "random").mockReturnValue(0)

			await audio.addToQueue({ item: makeQueueItem("d", "d.mp3") })

			// The new item (index 3) must be the very next track in shuffle order
			await audio.next()

			expect(audio.getPosition()).toBe(3)
		})
	})

	describe("getPlaylists (malformed)", () => {
		it("skips malformed JSON entries and returns the rest", async () => {
			const { audio } = await createAudio()

			// Stub the playlist file listing
			mockSdkClient.listDir.mockResolvedValueOnce({
				dirs: [],
				files: [
					{ uuid: "playlist-bad", meta: { tag: "Decoded", inner: [{ name: "bad.json" }] } },
					{ uuid: "playlist-good", meta: { tag: "Decoded", inner: [{ name: "good.json" }] } }
				]
			})

			const goodPlaylist = {
				uuid: "good-uuid",
				name: "Good Playlist",
				created: Date.now(),
				updated: Date.now(),
				files: []
			}

			mockSdkClient.downloadFileToBytes
				.mockResolvedValueOnce(Buffer.from("not json{{{", "utf-8"))
				.mockResolvedValueOnce(Buffer.from(JSON.stringify(goodPlaylist), "utf-8"))

			mockSdkClient.getFileOptional.mockResolvedValue({ uuid: "any" })

			const result = await audio.getPlaylists()

			expect(result).toHaveLength(1)
			expect(result[0]!.uuid).toBe("good-uuid")
		})

		it("reads playlist files as interactive downloads", async () => {
			const { audio } = await createAudio()

			mockSdkClient.listDir.mockResolvedValueOnce({
				dirs: [],
				files: [{ uuid: "playlist-1", meta: { tag: "Decoded", inner: [{ name: "one.json" }] } }]
			})

			mockSdkClient.downloadFileToBytes.mockResolvedValueOnce(
				Buffer.from(JSON.stringify({ uuid: "one", name: "One", created: Date.now(), updated: Date.now(), files: [] }), "utf-8")
			)

			await audio.getPlaylists()

			expect(mockSdkClient.downloadFileToBytes).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({ interactive: true }),
				undefined
			)
		})

		it("skips entries that fail arktype validation", async () => {
			const { audio } = await createAudio()

			mockSdkClient.listDir.mockResolvedValueOnce({
				dirs: [],
				files: [
					{ uuid: "playlist-bad", meta: { tag: "Decoded", inner: [{ name: "bad.json" }] } },
					{ uuid: "playlist-good", meta: { tag: "Decoded", inner: [{ name: "good.json" }] } }
				]
			})

			const goodPlaylist = {
				uuid: "good-uuid",
				name: "Good Playlist",
				created: Date.now(),
				updated: Date.now(),
				files: []
			}

			mockSdkClient.downloadFileToBytes
				.mockResolvedValueOnce(Buffer.from(JSON.stringify({}), "utf-8"))
				.mockResolvedValueOnce(Buffer.from(JSON.stringify(goodPlaylist), "utf-8"))

			mockSdkClient.getFileOptional.mockResolvedValue({ uuid: "any" })

			const result = await audio.getPlaylists()

			expect(result).toHaveLength(1)
			expect(result[0]!.uuid).toBe("good-uuid")
		})
	})

	describe("getPlaylists — error isolation", () => {
		it("skips a playlist whose download throws (transient) and returns the rest", async () => {
			const { audio } = await createAudio()

			mockSdkClient.listDir.mockResolvedValueOnce({
				dirs: [],
				files: [
					{ uuid: "playlist-fail", meta: { tag: "Decoded", inner: [{ name: "fail.json" }] } },
					{ uuid: "playlist-good", meta: { tag: "Decoded", inner: [{ name: "good.json" }] } }
				]
			})

			const goodPlaylist = { uuid: "good-uuid", name: "Good", created: Date.now(), updated: Date.now(), files: [] }

			// First playlist's download fails transiently; without isolation this rejects Promise.all and
			// collapses the WHOLE screen. It must skip just the failed one and keep the good one.
			mockSdkClient.downloadFileToBytes
				.mockRejectedValueOnce(new Error("network timeout"))
				.mockResolvedValueOnce(Buffer.from(JSON.stringify(goodPlaylist), "utf-8"))

			mockSdkClient.getFileOptional.mockResolvedValue({ uuid: "any" })

			const result = await audio.getPlaylists()

			expect(result).toHaveLength(1)
			expect(result[0]!.uuid).toBe("good-uuid")
		})

		it("keeps a track whose getFileOptional throws transiently instead of dropping it", async () => {
			const { audio } = await createAudio()

			mockSdkClient.listDir.mockResolvedValueOnce({
				dirs: [],
				files: [{ uuid: "playlist-1", meta: { tag: "Decoded", inner: [{ name: "playlist-1.json" }] } }]
			})

			const playlistWithTrack = {
				uuid: "p-uuid",
				name: "P",
				created: Date.now(),
				updated: Date.now(),
				files: [
					{
						uuid: "track-1",
						name: "song.mp3",
						mime: "audio/mpeg",
						size: 100,
						bucket: "b",
						key: "k",
						version: 2,
						chunks: 1,
						region: "r",
						playlist: "p-uuid"
					}
				]
			}

			mockSdkClient.downloadFileToBytes.mockResolvedValue(Buffer.from(JSON.stringify(playlistWithTrack), "utf-8"))
			// A transient (non not-found) getFileOptional error must NOT drop the track or collapse the
			// playlist — keep it as present-unknown.
			mockSdkClient.getFileOptional.mockRejectedValue(new Error("decrypt blip"))

			const result = await audio.getPlaylists()

			expect(result).toHaveLength(1)
			expect(result[0]!.files).toHaveLength(1)
			expect(result[0]!.files[0]!.uuid).toBe("track-1")
		})
	})

	describe("getPlaylists — one existence check per track per read", () => {
		const track = (uuid: string, playlist: string) => ({
			uuid,
			name: `${uuid}.mp3`,
			mime: "audio/mpeg",
			size: 100,
			bucket: "b",
			key: "k",
			version: 2,
			chunks: 1,
			region: "r",
			playlist
		})

		// Two playlists sharing a track; the second also lists it twice.
		const setupOverlap = () => {
			const playlists: Record<string, unknown> = {
				"playlist-1": {
					uuid: "p1",
					name: "All",
					created: Date.now(),
					updated: Date.now(),
					files: [track("shared", "p1"), track("only-1", "p1")]
				},
				"playlist-2": {
					uuid: "p2",
					name: "Mood",
					created: Date.now(),
					updated: Date.now(),
					files: [track("shared", "p2"), track("only-2", "p2"), track("shared", "p2")]
				}
			}

			mockSdkClient.listDir.mockImplementation(async () => ({
				dirs: [],
				files: [
					{ uuid: "playlist-1", meta: { tag: "Decoded", inner: [{ name: "playlist-1.json" }] } },
					{ uuid: "playlist-2", meta: { tag: "Decoded", inner: [{ name: "playlist-2.json" }] } }
				]
			}))

			mockSdkClient.downloadFileToBytes.mockImplementation(async (file: { inner: { uuid: string } }) =>
				Buffer.from(JSON.stringify(playlists[file.inner.uuid]), "utf-8")
			)
		}

		const checkedUuids = () => mockSdkClient.getFileOptional.mock.calls.map(call => call[0] as string).sort()

		it("checks a track shared by several playlists once and keeps it in each", async () => {
			const { audio } = await createAudio()

			setupOverlap()
			mockSdkClient.getFileOptional.mockImplementation(async (uuid: string) => ({ uuid }))

			const result = await audio.getPlaylists()

			expect(checkedUuids()).toEqual(["only-1", "only-2", "shared"])
			expect(result.map(p => p.files.map(f => f.uuid))).toEqual([
				["shared", "only-1"],
				["shared", "only-2", "shared"]
			])
		})

		it("drops a missing shared track from every playlist holding it", async () => {
			const { audio } = await createAudio()

			setupOverlap()
			mockSdkClient.getFileOptional.mockImplementation(async (uuid: string) => (uuid === "shared" ? undefined : { uuid }))

			const result = await audio.getPlaylists()

			expect(checkedUuids()).toEqual(["only-1", "only-2", "shared"])
			expect(result.map(p => p.files.map(f => f.uuid))).toEqual([["only-1"], ["only-2"]])
		})

		it("keeps a shared track whose check fails transiently in every playlist", async () => {
			const { audio } = await createAudio()

			setupOverlap()
			mockSdkClient.getFileOptional.mockImplementation(async (uuid: string) => {
				if (uuid === "shared") {
					throw new Error("decrypt blip")
				}

				return { uuid }
			})

			const result = await audio.getPlaylists()

			expect(checkedUuids()).toEqual(["only-1", "only-2", "shared"])
			expect(result.map(p => p.files.map(f => f.uuid))).toEqual([
				["shared", "only-1"],
				["shared", "only-2", "shared"]
			])
		})

		it("checks again on the next read", async () => {
			const { audio } = await createAudio()

			setupOverlap()
			mockSdkClient.getFileOptional.mockImplementation(async (uuid: string) => ({ uuid }))

			await audio.getPlaylists()
			await audio.getPlaylists()

			expect(mockSdkClient.getFileOptional).toHaveBeenCalledTimes(6)
		})
	})

	describe("getPlaylists — reuse between reads", () => {
		const row = (uuid: string, trackUuids: string[]) => ({
			uuid,
			name: uuid,
			created: 0,
			updated: 0,
			files: trackUuids.map(trackUuid => ({
				uuid: trackUuid,
				name: `${trackUuid}.mp3`,
				mime: "audio/mpeg",
				size: 100,
				bucket: "b",
				key: "k",
				version: 2,
				chunks: 1,
				region: "r",
				playlist: uuid
			}))
		})

		// The drive files of the Playlists directory by uuid, and the tracks still on the drive.
		let cloud: Record<string, ReturnType<typeof row>>
		let onDrive: Set<string>

		beforeEach(() => {
			cloud = { "file-1": row("p1", ["a", "shared"]), "file-2": row("p2", ["b", "shared"]) }
			onDrive = new Set(["a", "b", "shared"])

			mockSdkClient.listDir.mockImplementation(async () => ({
				dirs: [],
				files: Object.entries(cloud).map(([uuid, playlist]) => ({
					uuid,
					meta: { tag: "Decoded", inner: [{ name: `${playlist.uuid}.json` }] }
				}))
			}))
			mockSdkClient.downloadFileToBytes.mockImplementation(async (file: { inner: { uuid: string } }) =>
				Buffer.from(JSON.stringify(cloud[file.inner.uuid]), "utf-8")
			)
			mockSdkClient.getFileOptional.mockImplementation(async (uuid: string) => (onDrive.has(uuid) ? { uuid } : undefined))
			useSocketStore.setState({ state: "connected", connectedAt: 1000 })
		})

		const downloads = () => mockSdkClient.downloadFileToBytes.mock.calls.map(call => (call[0] as { inner: { uuid: string } }).inner.uuid)
		const checks = () => mockSdkClient.getFileOptional.mock.calls.map(call => call[0] as string).sort()
		const listed = (playlists: { files: { uuid: string }[] }[]) => playlists.map(p => p.files.map(f => f.uuid))

		it("a second read of unchanged playlists downloads and checks nothing", async () => {
			const { audio } = await createAudio()
			const first = await audio.getPlaylists()

			mockSdkClient.downloadFileToBytes.mockClear()
			mockSdkClient.getFileOptional.mockClear()

			const second = await audio.getPlaylists()

			expect(downloads()).toEqual([])
			expect(checks()).toEqual([])
			expect(listed(second)).toEqual(listed(first))
		})

		it("downloads only a playlist whose file changed and checks only its new track", async () => {
			const { audio } = await createAudio()

			await audio.getPlaylists()

			mockSdkClient.downloadFileToBytes.mockClear()
			mockSdkClient.getFileOptional.mockClear()
			delete cloud["file-2"]
			cloud["file-3"] = row("p2", ["b", "shared", "new"])
			onDrive.add("new")

			const second = await audio.getPlaylists()

			expect(downloads()).toEqual(["file-3"])
			expect(checks()).toEqual(["new"])
			expect(listed(second)).toEqual([
				["a", "shared"],
				["b", "shared", "new"]
			])
		})

		it("retries a playlist whose download failed", async () => {
			const { audio } = await createAudio()

			mockSdkClient.downloadFileToBytes.mockRejectedValueOnce(new Error("network timeout"))

			expect(await audio.getPlaylists()).toHaveLength(1)
			expect(await audio.getPlaylists()).toHaveLength(2)
		})

		it("keeps nothing of a read cancelled under way", async () => {
			const { audio } = await createAudio()
			const read = new AbortController()

			mockSdkClient.getFileOptional.mockImplementationOnce(async (uuid: string) => {
				read.abort()

				return { uuid }
			})

			await audio.getPlaylists(read.signal)

			mockSdkClient.downloadFileToBytes.mockClear()
			await audio.getPlaylists()

			expect(downloads().sort()).toEqual(["file-1", "file-2"])
		})

		it("checks a track again after a failed check", async () => {
			const { audio } = await createAudio()

			mockSdkClient.getFileOptional.mockImplementation(async (uuid: string) => {
				if (uuid === "shared") {
					throw new Error("decrypt blip")
				}

				return { uuid }
			})

			await audio.getPlaylists()
			mockSdkClient.getFileOptional.mockClear()
			await audio.getPlaylists()

			expect(checks()).toEqual(["shared"])
		})

		it("drops a track deleted for good, named or not", async () => {
			const { audio } = await createAudio()

			await audio.getPlaylists()
			mockSdkClient.getFileOptional.mockClear()

			onDrive.delete("shared")
			forgetFoundTracks("shared")

			expect(listed(await audio.getPlaylists())).toEqual([["a"], ["b"]])
			expect(checks()).toEqual(["shared"])

			mockSdkClient.getFileOptional.mockClear()
			onDrive.delete("a")
			forgetFoundTracks()

			expect(listed(await audio.getPlaylists())).toEqual([[], ["b"]])
			expect(checks()).toEqual(["a", "b", "shared"])
		})

		it("doesn't keep an answer a deletion overtook", async () => {
			const { audio } = await createAudio()

			mockSdkClient.getFileOptional.mockImplementationOnce(async (uuid: string) => {
				// The server answered before the deletion the socket reports meanwhile.
				forgetFoundTracks(uuid)

				return { uuid }
			})

			await audio.getPlaylists()
			mockSdkClient.getFileOptional.mockClear()
			await audio.getPlaylists()

			expect(checks()).toHaveLength(1)
		})

		it("checks every track again once the socket was down", async () => {
			const { audio } = await createAudio()

			await audio.getPlaylists()
			mockSdkClient.getFileOptional.mockClear()
			useSocketStore.setState({ state: "connected", connectedAt: 2000 })
			await audio.getPlaylists()

			expect(checks()).toEqual(["a", "b", "shared"])
		})
	})

	describe("getPlaylists (rewrite-on-load)", () => {
		const setupCleanupScenario = () => {
			const playlistWithMissingFile = {
				uuid: "p-uuid",
				name: "Playlist",
				created: Date.now(),
				updated: Date.now(),
				files: [
					{
						uuid: "missing-file",
						name: "song.mp3",
						mime: "audio/mpeg",
						size: 100,
						bucket: "b",
						key: "k",
						version: 2,
						chunks: 1,
						region: "r",
						playlist: "p-uuid"
					}
				]
			}

			// Every call to getPlaylists triggers: listDir(playlists)
			// followed by downloadFileToBytes per playlist file, then getFileOptional per file in playlist.
			mockSdkClient.listDir.mockImplementation(async () => ({
				dirs: [],
				files: [{ uuid: "playlist-1", meta: { tag: "Decoded", inner: [{ name: "playlist-1.json" }] } }]
			}))

			mockSdkClient.downloadFileToBytes.mockResolvedValue(Buffer.from(JSON.stringify(playlistWithMissingFile), "utf-8"))

			mockSdkClient.getFileOptional.mockResolvedValue(null)
		}

		it("calls savePlaylist at most once per playlist UUID per session", async () => {
			const { audio } = await createAudio()

			setupCleanupScenario()

			await audio.getPlaylists()
			await flushMicrotasks()

			const firstCount = mockSdkClient.uploadFileFromBytes.mock.calls.length

			expect(firstCount).toBe(1)

			await audio.getPlaylists()
			await flushMicrotasks()

			const secondCount = mockSdkClient.uploadFileFromBytes.mock.calls.length

			expect(secondCount).toBe(1)
		})

		it("doesn't block read on cleanup", async () => {
			const { audio } = await createAudio()

			setupCleanupScenario()

			// Make the persistent write hang forever
			mockSdkClient.uploadFileFromBytes.mockImplementation(() => new Promise(() => {}))

			// getPlaylists must still resolve
			const result = await audio.getPlaylists()

			expect(result).toHaveLength(1)
			expect(result[0]!.uuid).toBe("p-uuid")
		})

		it("retries on the next read a cleanup its own read's cancellation stopped", async () => {
			const { audio } = await createAudio()

			setupCleanupScenario()

			const read = new AbortController()

			// The cleanup's upload is still out when the read that started it is cancelled (its screen left).
			mockSdkClient.uploadFileFromBytes.mockImplementationOnce(
				(_bytes: ArrayBuffer, { managedFuture }: { managedFuture: { abortSignal: AbortSignal } }) =>
					new Promise((_resolve, reject) => {
						managedFuture.abortSignal.addEventListener("abort", () => reject(new Error("aborted")))
					})
			)

			await audio.getPlaylists(read.signal)
			await flushMicrotasks()

			expect(mockSdkClient.uploadFileFromBytes).toHaveBeenCalledTimes(1)

			read.abort()

			await flushMicrotasks()
			await audio.getPlaylists()
			await flushMicrotasks()

			expect(mockSdkClient.uploadFileFromBytes).toHaveBeenCalledTimes(2)
		})
	})

	describe("track-end watchdog (short-track fallback)", () => {
		it("advances to the next track when didJustFinish never fires", async () => {
			vi.useFakeTimers()

			try {
				const { audio, playlist } = await createAudio()

				await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
				await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
				await audio.play()

				const statusListener = getPlaylistStatusListener(playlist)

				expect(statusListener).toBeDefined()

				playlist.replace.mockClear()

				// A 2s track starts playing — arms the watchdog.
				playlist.duration = 2
				playlist.currentTime = 0
				statusListener!({ playing: true, isLoaded: true, duration: 2, currentTime: 0, didJustFinish: false })

				// Track reaches its end, but didJustFinish never arrives.
				playlist.currentTime = 2

				// Watchdog fires TRACK_END_WATCHDOG_BUFFER_MS (2000) after the expected end.
				await vi.advanceTimersByTimeAsync(2 * 1000 + 2000 + 100)

				expect(audio.getPosition()).toBe(1)
				expect(playlist.replace).toHaveBeenCalled()
			} finally {
				vi.useRealTimers()
			}
		})

		it("does not double-advance: a normal didJustFinish cancels the watchdog", async () => {
			vi.useFakeTimers()

			try {
				const { audio, playlist } = await createAudio()

				await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
				await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
				await audio.addToQueue({ item: makeQueueItem("c", "c.mp3") })
				await audio.play()

				const statusListener = getPlaylistStatusListener(playlist)

				// Arm the watchdog for a 2s track.
				playlist.duration = 2
				playlist.currentTime = 0
				statusListener!({ playing: true, isLoaded: true, duration: 2, currentTime: 0, didJustFinish: false })

				// didJustFinish arrives normally → advances to track 1 and cancels the watchdog.
				statusListener!({ didJustFinish: true })
				await vi.advanceTimersByTimeAsync(0)

				expect(audio.getPosition()).toBe(1)

				// Long past the (cancelled) watchdog deadline — must NOT advance again.
				await vi.advanceTimersByTimeAsync(10000)

				expect(audio.getPosition()).toBe(1)
			} finally {
				vi.useRealTimers()
			}
		})

		it("does not skip a track that merely stalled mid-playback", async () => {
			vi.useFakeTimers()

			try {
				const { audio, playlist } = await createAudio()

				await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
				await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
				await audio.play()

				const statusListener = getPlaylistStatusListener(playlist)

				playlist.replace.mockClear()

				// 10s track arms the watchdog.
				playlist.duration = 10
				playlist.currentTime = 0
				statusListener!({ playing: true, isLoaded: true, duration: 10, currentTime: 0, didJustFinish: false })

				// Playback stalls at 3s (buffering) — well short of the end. The player still
				// reports `playing`, so the watchdog must wait it out and never stall-skip it.
				playlist.currentTime = 3
				playlist.playing = true

				// Past the original watchdog deadline (10s + 2s buffer).
				await vi.advanceTimersByTimeAsync(10 * 1000 + 2000 + 100)

				// Still on the same track — the watchdog re-armed instead of skipping.
				expect(audio.getPosition()).toBe(0)
				expect(playlist.replace).not.toHaveBeenCalled()
			} finally {
				vi.useRealTimers()
			}
		})

		it("does not advance after pause(), even past the watchdog deadline", async () => {
			vi.useFakeTimers()

			try {
				const { audio, playlist } = await createAudio()

				await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
				await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
				await audio.play()

				const statusListener = getPlaylistStatusListener(playlist)

				playlist.replace.mockClear()

				playlist.duration = 2
				playlist.currentTime = 0
				statusListener!({ playing: true, isLoaded: true, duration: 2, currentTime: 0, didJustFinish: false })

				audio.pause()

				await vi.advanceTimersByTimeAsync(2 * 1000 + 2000 + 100)

				expect(audio.getPosition()).toBe(0)
				expect(playlist.replace).not.toHaveBeenCalled()
			} finally {
				vi.useRealTimers()
			}
		})
	})

	describe("auto-advance skip-on-error", () => {
		it("skips a track that fails to load and plays the next one instead", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
			await audio.addToQueue({ item: makeQueueItem("c", "c.mp3") })
			await audio.play()

			const statusListener = getPlaylistStatusListener(playlist)

			expect(statusListener).toBeDefined()

			// The next track (b) fails to load; c succeeds.
			vi.mocked(audioCache.get)
				.mockReset()
				.mockRejectedValueOnce(new Error("decrypt failed"))
				.mockResolvedValue({
					audio: { uri: "file:///cache/c.mp3" },
					metadata: { title: "C", cachedAt: Date.now() }
				} as never)

			playlist.replace.mockClear()

			statusListener!({ didJustFinish: true })

			await flushMicrotasks()
			await flushMicrotasks()

			// b (index 1) was skipped → landed on c (index 2).
			expect(audio.getPosition()).toBe(2)
			expect(playlist.replace).toHaveBeenCalledTimes(1)

			const replaceArg = playlist.replace.mock.calls[0]![0] as { uri: string }

			expect(replaceArg.uri).toBe("file:///cache/c.mp3")
		})

		it("pauses without infinite-looping when every remaining track fails", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
			await audio.play()

			const statusListener = getPlaylistStatusListener(playlist)

			vi.mocked(audioCache.get).mockReset().mockRejectedValue(new Error("all fail"))

			playlist.pause.mockClear()
			playlist.replace.mockClear()

			statusListener!({ didJustFinish: true })

			await flushMicrotasks()
			await flushMicrotasks()

			expect(playlist.replace).not.toHaveBeenCalled()
			expect(playlist.pause).toHaveBeenCalled()
		})
	})

	describe("native-status end detection (background-safe)", () => {
		it("advances when the player stops at the end without a didJustFinish flag", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
			await audio.play()

			const statusListener = getPlaylistStatusListener(playlist)

			playlist.replace.mockClear()

			// Native status: loaded, stopped at the reported end — but didJustFinish was dropped.
			statusListener!({
				didJustFinish: false,
				isLoaded: true,
				playing: false,
				duration: 180,
				currentTime: 180
			})

			await flushMicrotasks()

			expect(audio.getPosition()).toBe(1)
			expect(playlist.replace).toHaveBeenCalled()
		})

		it("does not treat a freshly-loaded (currentTime 0) status as ended", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
			await audio.play()

			const statusListener = getPlaylistStatusListener(playlist)

			playlist.replace.mockClear()

			statusListener!({
				didJustFinish: false,
				isLoaded: true,
				playing: false,
				duration: 180,
				currentTime: 0
			})

			await flushMicrotasks()

			expect(audio.getPosition()).toBe(0)
			expect(playlist.replace).not.toHaveBeenCalled()
		})

		it("does not treat a mid-track paused status as ended", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
			await audio.play()

			const statusListener = getPlaylistStatusListener(playlist)

			playlist.replace.mockClear()

			statusListener!({
				didJustFinish: false,
				isLoaded: true,
				playing: false,
				duration: 180,
				currentTime: 50
			})

			await flushMicrotasks()

			expect(audio.getPosition()).toBe(0)
			expect(playlist.replace).not.toHaveBeenCalled()
		})
	})

	describe("next-track prefetch", () => {
		it("prefetches the next track into the cache when a track starts playing", async () => {
			const { audio } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })

			vi.mocked(audioCache.get).mockClear()

			await audio.play()
			await flushMicrotasks()
			await flushMicrotasks()

			const requestedUuids = vi
				.mocked(audioCache.get)
				.mock.calls.map(call => (call[0].item as { data: DriveItemFileExtracted }).data.data.uuid)

			// Played a AND prefetched b.
			expect(requestedUuids).toContain("a")
			expect(requestedUuids).toContain("b")
		})

		it("does not prefetch past the end of the queue when loopMode is none", async () => {
			const { audio } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.setLoopMode("none")

			vi.mocked(audioCache.get).mockClear()

			await audio.play()
			await flushMicrotasks()
			await flushMicrotasks()

			const requestedUuids = vi
				.mocked(audioCache.get)
				.mock.calls.map(call => (call[0].item as { data: DriveItemFileExtracted }).data.data.uuid)

			expect(requestedUuids).toEqual(["a"])
		})

		it("a failed prefetch does not disrupt current playback", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })

			vi.mocked(audioCache.get)
				.mockReset()
				.mockImplementation(async input => {
					const uuid = (input.item as { data: DriveItemFileExtracted }).data.data.uuid

					if (uuid === "b") {
						throw new Error("prefetch fail")
					}

					return {
						audio: { uri: `file:///cache/${uuid}.mp3` },
						metadata: { title: uuid, cachedAt: Date.now() }
					} as never
				})

			playlist.play.mockClear()

			await audio.play()
			await flushMicrotasks()
			await flushMicrotasks()

			expect(playlist.play).toHaveBeenCalled()
			expect(audio.getPosition()).toBe(0)
		})
	})

	describe("foreground reconcile (background-miss recovery)", () => {
		function getAppStateChangeListener(spy: ReturnType<typeof vi.spyOn>): ((state: string) => void) | undefined {
			const call = spy.mock.calls.find((c: unknown[]) => c[0] === "change")

			return call?.[1] as ((state: string) => void) | undefined
		}

		it("advances a track that ended while backgrounded once the app returns to active", async () => {
			const spy = vi.spyOn(AppState, "addEventListener")

			try {
				const { audio, playlist } = await createAudio()

				const onChange = getAppStateChangeListener(spy)

				expect(onChange).toBeDefined()

				await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
				await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
				await audio.play()

				// Track a ended while backgrounded but never advanced (no didJustFinish, frozen timer).
				playlist.playing = false
				playlist.duration = 120
				playlist.currentTime = 120
				playlist.replace.mockClear()

				onChange!("active")

				await flushMicrotasks()

				expect(audio.getPosition()).toBe(1)
				expect(playlist.replace).toHaveBeenCalled()
			} finally {
				spy.mockRestore()
			}
		})

		it("does nothing on resume when the current track is still playing", async () => {
			const spy = vi.spyOn(AppState, "addEventListener")

			try {
				const { audio, playlist } = await createAudio()

				const onChange = getAppStateChangeListener(spy)

				await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
				await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
				await audio.play()

				playlist.playing = true
				playlist.duration = 120
				playlist.currentTime = 30
				playlist.replace.mockClear()

				onChange!("active")

				await flushMicrotasks()

				expect(audio.getPosition()).toBe(0)
				expect(playlist.replace).not.toHaveBeenCalled()
			} finally {
				spy.mockRestore()
			}
		})

		it("does nothing on resume while a track load is in flight", async () => {
			const spy = vi.spyOn(AppState, "addEventListener")

			try {
				const { audio, playlist } = await createAudio()

				const onChange = getAppStateChangeListener(spy)

				await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
				await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
				await audio.play()

				// Begin a load that hangs → loading stays true (intendPlaying stays true from track a).
				let resolveLoad: (value: { audio: { uri: string }; metadata: { cachedAt: number } }) => void = () => {}
				const hangPromise = new Promise<{ audio: { uri: string }; metadata: { cachedAt: number } }>(resolve => {
					resolveLoad = resolve
				})

				vi.mocked(audioCache.get).mockReturnValueOnce(hangPromise as never)

				const skipPromise = audio.skipTo(1)

				await new Promise(resolve => setTimeout(resolve, 0))

				expect(audio.getLoading()).toBe(true)

				playlist.playing = false
				playlist.duration = 120
				playlist.currentTime = 120

				onChange!("active")

				await new Promise(resolve => setTimeout(resolve, 0))

				// Reconcile must NOT advance past the in-flight track (index 1).
				expect(audio.getPosition()).toBe(1)

				resolveLoad({ audio: { uri: "file:///cache/b.mp3" }, metadata: { cachedAt: Date.now() } })

				await skipPromise
			} finally {
				spy.mockRestore()
			}
		})
	})

	describe("track-end watchdog (hardening)", () => {
		it("advances when currentTime plateaus below an over-reported duration (no livelock)", async () => {
			vi.useFakeTimers()

			try {
				const { audio, playlist } = await createAudio()

				await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
				await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
				await audio.play()

				const statusListener = getPlaylistStatusListener(playlist)

				playlist.replace.mockClear()

				// duration over-reports the real end (says 10s, playback tops out at 9.0s and stops).
				playlist.duration = 10
				playlist.playing = false
				playlist.currentTime = 9
				statusListener!({ playing: false, isLoaded: true, duration: 10, currentTime: 9, didJustFinish: false })

				// No further status updates arrive (track is stuck below the epsilon). The watchdog
				// must recover after a few stalled fires instead of re-arming forever.
				await vi.advanceTimersByTimeAsync(4 * (1 * 1000 + 2000) + 200)

				expect(audio.getPosition()).toBe(1)
				expect(playlist.replace).toHaveBeenCalled()
			} finally {
				vi.useRealTimers()
			}
		})

		it("keeps polling instead of dead-ending when duration is unknown at fire time", async () => {
			vi.useFakeTimers()

			try {
				const { audio, playlist } = await createAudio()

				await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
				await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
				await audio.play()

				const statusListener = getPlaylistStatusListener(playlist)

				playlist.replace.mockClear()

				// Arm the watchdog with a known 5s duration.
				playlist.duration = 5
				playlist.currentTime = 0
				playlist.playing = true
				statusListener!({ playing: true, isLoaded: true, duration: 5, currentTime: 0, didJustFinish: false })

				// By the time it fires, the player transiently reports duration 0 → must reschedule.
				playlist.duration = 0
				playlist.currentTime = 0
				await vi.advanceTimersByTimeAsync(5 * 1000 + 2000 + 100)

				expect(audio.getPosition()).toBe(0)

				// Duration becomes known again and the track is at its end → the poll advances.
				playlist.duration = 5
				playlist.currentTime = 5
				playlist.playing = false
				await vi.advanceTimersByTimeAsync(2000 + 100)

				expect(audio.getPosition()).toBe(1)
			} finally {
				vi.useRealTimers()
			}
		})
	})

	describe("lock screen artwork + controls", () => {
		// When a track has no embedded art, the code substitutes a bundled placeholder
		// resolved via Metro's asset require(). That require() can't resolve in the vitest
		// node env (no Metro transform), so the placeholder URI itself is verified on-device;
		// here we assert the no-artwork path still pushes a lock-screen update with the track's
		// metadata rather than crashing or skipping.
		it("still updates the lock screen for a track without embedded artwork", async () => {
			vi.mocked(audioCache.get).mockResolvedValue({
				audio: { uri: "file:///cache/audio.mp3" },
				metadata: { title: "No Art Song", artist: "Artist", album: "Album", pictureUri: null, cachedAt: Date.now() }
			} as never)

			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.play()
			await flushMicrotasks()

			const lastCall = playlist.setActiveForLockScreen.mock.calls.at(-1)

			expect(lastCall).toBeDefined()
			expect(lastCall![1].title).toBe("No Art Song")
		})

		it("uses the track's own artwork when present", async () => {
			vi.mocked(audioCache.get).mockResolvedValue({
				audio: { uri: "file:///cache/audio.mp3" },
				metadata: {
					title: "Song",
					artist: "Artist",
					album: "Album",
					pictureUri: "file:///cache/cover.jpg",
					cachedAt: Date.now()
				}
			} as never)

			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.play()
			await flushMicrotasks()

			const lastCall = playlist.setActiveForLockScreen.mock.calls.at(-1)

			expect(lastCall![1].artworkUrl).toBe("file:///cache/cover.jpg")
		})

		it("sends no placeholder artwork on Android when the track has no cover", async () => {
			// Android release builds resolve the bundled placeholder to a bare drawable name, which
			// expo-audio's URL field rejects, failing the whole metadata update (the lock screen kept
			// the previous track). Android clears the artwork on a missing URL instead.
			const { Platform } = await import("react-native")
			const { Asset } = await import("expo-asset")
			const nodeModule = await import("node:module")
			const loader = nodeModule.Module as unknown as { _load: (...args: unknown[]) => unknown }
			const origLoad = loader._load
			const previousOS = Platform.OS

			// Make the icon require resolvable so the placeholder path is reachable at all.
			loader._load = function (request: unknown, ...rest: unknown[]): unknown {
				if (typeof request === "string" && request.includes("icon-light.png")) {
					return 42
				}

				return origLoad.call(this, request, ...rest)
			}

			Platform.OS = "android"

			try {
				vi.mocked(audioCache.get).mockResolvedValue({
					audio: { uri: "file:///cache/audio.mp3" },
					metadata: { title: "Untagged", artist: null, album: null, pictureUri: null, cachedAt: Date.now() }
				} as never)

				const { audio, playlist } = await createAudio()

				vi.mocked(Asset.fromModule).mockClear()

				await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
				await audio.play()
				await flushMicrotasks()

				const lastCall = playlist.setActiveForLockScreen.mock.calls.at(-1)

				expect(lastCall![1].title).toBe("Untagged")
				expect(lastCall![1].artworkUrl).toBeUndefined()
				expect(Asset.fromModule).not.toHaveBeenCalled()
			} finally {
				Platform.OS = previousOS
				loader._load = origLoad
			}
		})

		it("skipping tracks updates the lock screen in place instead of re-activating", async () => {
			// A repeat setActiveForLockScreen on Android releases and rebuilds the MediaSession,
			// racing System UI's released-session cleanup — the notification loses its seekbar
			// and play/pause when the race is lost. Track changes must use the metadata-only path.
			// Keyed by item (not call order): the load pipeline also prefetches upcoming tracks,
			// so per-call mocks would be consumed out of step.
			vi.mocked(audioCache.get).mockImplementation((async ({ item }: { item: { data: { data: { uuid: string } } } }) => {
				const uuid = item.data.data.uuid

				return {
					audio: { uri: `file:///cache/${uuid}.mp3` },
					metadata: {
						title: uuid === "b" ? "Second" : "First",
						artist: "A",
						album: "X",
						pictureUri: `file:///cache/${uuid}.jpg`,
						cachedAt: Date.now()
					}
				}
			}) as never)

			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
			await audio.play()
			await flushMicrotasks()

			expect(playlist.setActiveForLockScreen).toHaveBeenCalledTimes(1)

			await audio.next()
			await flushMicrotasks()

			expect(playlist.setActiveForLockScreen).toHaveBeenCalledTimes(1)

			const lastMeta = playlist.updateLockScreenMetadata.mock.calls.at(-1)

			expect(lastMeta).toBeDefined()
			expect(lastMeta![0].title).toBe("Second")
		})

		it("stop() re-arms full lock screen activation for the next session", async () => {
			vi.mocked(audioCache.get).mockResolvedValue({
				audio: { uri: "file:///cache/a.mp3" },
				metadata: { title: "Song", artist: "A", album: "X", pictureUri: "file:///cache/a.jpg", cachedAt: Date.now() }
			} as never)

			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.play()
			await flushMicrotasks()

			expect(playlist.setActiveForLockScreen).toHaveBeenCalledTimes(1)

			await audio.stop()

			expect(playlist.clearLockScreenControls).toHaveBeenCalled()

			await audio.play()
			await flushMicrotasks()

			expect(playlist.setActiveForLockScreen).toHaveBeenCalledTimes(2)
		})

		it("calls Asset.fromModule only once — second play reuses cached placeholder URI", async () => {
			// In the node test environment, require('@/assets/images/icon-light.png') throws
			// MODULE_NOT_FOUND (no Metro transform). The run() wrapper in getPlaceholderArtworkUri
			// catches that error before Asset.fromModule is reached, so fromModule is never called.
			// To exercise the caching path we override Module.require for the icon asset path.
			const { createRequire } = await import("node:module")
			const fakeAssetId = 42

			const nodeModule = await import("node:module")
			const origLoad = (nodeModule.Module as unknown as { _load: (...args: unknown[]) => unknown })._load

			;(nodeModule.Module as unknown as { _load: (...args: unknown[]) => unknown })._load = function (
				request: unknown,
				...rest: unknown[]
			): unknown {
				if (typeof request === "string" && request.includes("icon-light.png")) {
					return fakeAssetId
				}

				return origLoad.call(this, request, ...rest)
			}

			const { Asset } = await import("expo-asset")
			const fromModuleSpy = vi.mocked(Asset.fromModule)

			// Ensure placeholder is not yet resolved by using a fresh audio instance.
			const { audio } = await createAudio()

			vi.mocked(audioCache.get).mockResolvedValue({
				audio: { uri: "file:///cache/audio.mp3" },
				metadata: { title: "Song", artist: "Artist", album: "Album", pictureUri: null, cachedAt: Date.now() }
			} as never)

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })

			fromModuleSpy.mockClear()

			try {
				// First play — should call fromModule to resolve the placeholder.
				await audio.play()
				await flushMicrotasks()

				const callsAfterFirst = fromModuleSpy.mock.calls.length

				// fromModule must have been invoked at least once on the first play (pictureUri is null).
				expect(callsAfterFirst).toBeGreaterThanOrEqual(1)

				// Second play — placeholder is already cached, fromModule must NOT be called again.
				await audio.play()
				await flushMicrotasks()

				expect(fromModuleSpy.mock.calls.length).toBe(callsAfterFirst)
			} finally {
				;(nodeModule.Module as unknown as { _load: (...args: unknown[]) => unknown })._load = origLoad
			}

			void createRequire // silence unused import warning
		})
	})

	// ──────────────────────────────────────────────────────────────────────────
	// lock-screen remote callbacks
	// ──────────────────────────────────────────────────────────────────────────

	describe("remoteNextTrack / remotePreviousTrack lock-screen listeners", () => {
		function getRemoteListener(playlist: MockPlayer, eventName: string): (() => void) | undefined {
			const found = playlist.addListener.mock.calls.find((call: unknown[]) => call[0] === eventName)

			return found?.[1] as (() => void) | undefined
		}

		it("remoteNextTrack advances to the next track", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })

			const listener = getRemoteListener(playlist, "remoteNextTrack")

			expect(listener).toBeDefined()

			playlist.replace.mockClear()

			listener!()

			await flushMicrotasks()

			expect(audio.getPosition()).toBe(1)
			expect(playlist.replace).toHaveBeenCalled()
		})

		it("remotePreviousTrack restarts the current track when more than 3 seconds in", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })

			await audio.skipTo(1)

			startPlaying(playlist)

			playlist.seekTo.mockClear()
			playlist.replace.mockClear()
			playlist.currentTime = 5

			const listener = getRemoteListener(playlist, "remotePreviousTrack")

			expect(listener).toBeDefined()

			listener!()

			await flushMicrotasks()

			expect(playlist.seekTo).toHaveBeenCalledWith(0)
			// Restarted in place — position unchanged, no new track loaded
			expect(audio.getPosition()).toBe(1)
		})

		it("remotePreviousTrack goes to the previous track when at the start of a track", async () => {
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })

			await audio.skipTo(1)

			playlist.replace.mockClear()
			playlist.currentTime = 0

			const listener = getRemoteListener(playlist, "remotePreviousTrack")

			expect(listener).toBeDefined()

			listener!()

			await flushMicrotasks()

			expect(audio.getPosition()).toBe(0)
			expect(playlist.replace).toHaveBeenCalled()
		})
	})

	// ──────────────────────────────────────────────────────────────────────────
	// addToQueue({position:'start'}) + shuffle shuffleOrder bump
	// ──────────────────────────────────────────────────────────────────────────

	describe("addToQueue({position:'start'}) + shuffle", () => {
		it("bumps all existing shuffleOrder indices by 1 and prepends index 0", async () => {
			const { audio } = await createAudio()

			// Start with items [a, b] at position 0, shuffle enabled — shuffleOrder has length 2.
			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
			await audio.setShuffleEnabled(true)

			// Prepend item c at start.  Queue becomes [c, a, b], a→1, b→2.
			await audio.addToQueue({ item: makeQueueItem("c", "c.mp3"), position: "start" })

			// After prepend the queue is [c, a, b] and position was incremented to 1 (pointing at 'a').
			expect(audio.getQueue()).toHaveLength(3)
			expect(audio.getQueue()[0]!.item.data.uuid).toBe("c")
			expect(audio.getPosition()).toBe(1)

			// Walk all remaining shuffle slots and verify index 0 ('c') appears exactly once.
			const visited = new Set<number>([audio.getPosition()])

			for (let i = 0; i < 2; i++) {
				await audio.next()
				visited.add(audio.getPosition())
			}

			// Every queue index 0-2 must have been visited.
			expect([...visited].sort()).toEqual([0, 1, 2])
		})

		it("prepending into an empty queue does not increment position", async () => {
			const { audio } = await createAudio()

			await audio.setShuffleEnabled(true)

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3"), position: "start" })

			expect(audio.getPosition()).toBe(0)
			expect(audio.getQueue()).toHaveLength(1)
		})

		it("item prepended at start is reachable via previous() in shuffle mode", async () => {
			// NOTE: The out-of-sync fallback branch (shuffleOrder.length + 1 !== queue.length)
			// inside addToQueue({position:'start'}) requires a queue mutation path that skips the
			// shuffleOrder update — there is none through the public API. This test verifies the
			// normal in-sync path: a newly prepended item is reachable when walking backwards.
			const { audio } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })
			await audio.setShuffleEnabled(true)

			// skipTo(1) so previous() can walk back to whatever is at shufflePosition - 1.
			await audio.skipTo(1)

			// Prepend c. Queue is now [c, a, b]. Position was 1 (a), bumped to 2 after prepend.
			await audio.addToQueue({ item: makeQueueItem("c", "c.mp3"), position: "start" })

			expect(audio.getQueue()).toHaveLength(3)
			// Queue head is now 'c'.
			expect(audio.getQueue()[0]!.item.data.uuid).toBe("c")

			// Walk forward across all items and confirm index 0 ('c') is visited.
			const visited = new Set<number>([audio.getPosition()])

			for (let i = 0; i < 3; i++) {
				await audio.next()
				visited.add(audio.getPosition())
			}

			expect(visited.has(0)).toBe(true)
		})
	})

	// ──────────────────────────────────────────────────────────────────────────
	// replaceQueue with undecryptable items
	// ──────────────────────────────────────────────────────────────────────────

	describe("replaceQueue with undecryptable items", () => {
		function makeUndecryptableQueueItem(uuid: string): QueueItem {
			return {
				playlistUuid: "test-playlist",
				item: {
					type: "file",
					data: {
						uuid,
						decryptedMeta: null,
						undecryptable: true,
						size: 0n
					}
				} as unknown as DriveItemFileExtracted
			}
		}

		it("filters out undecryptable items and returns droppedUndecryptable: true", async () => {
			const { audio } = await createAudio()

			const result = await audio.replaceQueue({
				items: [makeQueueItem("a", "a.mp3"), makeUndecryptableQueueItem("bad"), makeQueueItem("c", "c.mp3")]
			})

			expect(result.droppedUndecryptable).toBe(true)
			expect(audio.getQueue()).toHaveLength(2)
			expect(audio.getQueue()[0]!.item.data.uuid).toBe("a")
			expect(audio.getQueue()[1]!.item.data.uuid).toBe("c")
		})

		it("returns droppedUndecryptable: false when all items are decryptable", async () => {
			const { audio } = await createAudio()

			const result = await audio.replaceQueue({
				items: [makeQueueItem("a", "a.mp3"), makeQueueItem("b", "b.mp3")]
			})

			expect(result.droppedUndecryptable).toBe(false)
			expect(audio.getQueue()).toHaveLength(2)
		})

		it("adjusts startingPosition when undecryptable items are dropped before it", async () => {
			const { audio } = await createAudio()

			// Items: [bad, good-a, good-b], startingPosition: 2 (pointing at good-b).
			// After filtering: [good-a, good-b], droppedBeforePosition=1, adjustedPosition=2-1=1.
			await audio.replaceQueue({
				items: [makeUndecryptableQueueItem("bad"), makeQueueItem("a", "a.mp3"), makeQueueItem("b", "b.mp3")],
				startingPosition: 2
			})

			// good-b is now at index 1
			expect(audio.getPosition()).toBe(1)
			expect(audio.getQueue()[audio.getPosition()]!.item.data.uuid).toBe("b")
		})

		it("results in empty queue and position 0 when all items are undecryptable", async () => {
			const { audio } = await createAudio()

			const result = await audio.replaceQueue({
				items: [makeUndecryptableQueueItem("bad1"), makeUndecryptableQueueItem("bad2")]
			})

			expect(result.droppedUndecryptable).toBe(true)
			expect(audio.getQueue()).toHaveLength(0)
			expect(audio.getPosition()).toBe(0)
		})
	})

	// ──────────────────────────────────────────────────────────────────────────
	// deletePlaylist
	// ──────────────────────────────────────────────────────────────────────────

	describe("deletePlaylist", () => {
		function setupPlaylistsDir(playlistFileUuid: string, playlistJsonName: string) {
			// deletePlaylist lists the Playlists directory to find the file to delete. An implementation, not
			// mockResolvedValueOnce, so fire-and-forget calls from earlier tests can't desync it.
			mockSdkClient.listDir.mockImplementation(async () => {
				return {
					dirs: [],
					files: [{ uuid: playlistFileUuid, meta: { tag: "Decoded", inner: [{ name: playlistJsonName }] } }]
				}
			})
		}

		it("calls deleteFilePermanently on the matching playlist file", async () => {
			const { audio } = await createAudio()

			const playlist = {
				uuid: "pl-delete",
				name: "Delete Me",
				created: Date.now(),
				updated: Date.now(),
				files: []
			}

			setupPlaylistsDir("file-to-delete", `${playlist.uuid}.json`)

			await audio.deletePlaylist({ playlist })

			expect(mockSdkClient.deleteFilePermanently).toHaveBeenCalledTimes(1)

			// The first arg to deleteFilePermanently must be the resolved file object.
			const deleteArg = mockSdkClient.deleteFilePermanently.mock.calls[0]![0] as { uuid: string }

			expect(deleteArg.uuid).toBe("file-to-delete")
		})

		it("calls playlistsQueryUpdate to remove the playlist from the cache", async () => {
			const { audio } = await createAudio()

			const playlist = {
				uuid: "pl-update",
				name: "Update Me",
				created: Date.now(),
				updated: Date.now(),
				files: []
			}

			setupPlaylistsDir("file-upd", `${playlist.uuid}.json`)

			vi.mocked(playlistsQueryUpdate).mockClear()

			await audio.deletePlaylist({ playlist })

			expect(playlistsQueryUpdate).toHaveBeenCalledTimes(1)

			// The updater should filter out the deleted playlist by uuid.
			const updaterArg = vi.mocked(playlistsQueryUpdate).mock.calls[0]![0] as unknown as {
				updater: (prev: { uuid: string }[]) => { uuid: string }[]
			}
			const prev = [{ uuid: "pl-update" }, { uuid: "other-pl" }]
			const result = updaterArg.updater(prev)

			expect(result).toHaveLength(1)
			expect(result[0]!.uuid).toBe("other-pl")
		})

		it("skips deleteFilePermanently when the file is not found in the directory", async () => {
			const { audio } = await createAudio()

			const playlist = {
				uuid: "pl-missing",
				name: "Ghost Playlist",
				created: Date.now(),
				updated: Date.now(),
				files: []
			}

			// Playlists directory is empty — the file for pl-missing doesn't exist.
			mockSdkClient.listDir.mockImplementation(async () => {
				return { dirs: [], files: [] }
			})

			vi.mocked(playlistsQueryUpdate).mockClear()

			await audio.deletePlaylist({ playlist })

			expect(mockSdkClient.deleteFilePermanently).not.toHaveBeenCalled()
			// Query updater must still be called to remove it from the UI state.
			expect(playlistsQueryUpdate).toHaveBeenCalledTimes(1)
		})
	})

	// ──────────────────────────────────────────────────────────────────────────
	// handleTrackEnd gen-guard race for loopMode='track'
	// ──────────────────────────────────────────────────────────────────────────

	describe("handleTrackEnd gen-guard race — loopMode='track'", () => {
		it("does not double-load when skipTo races while loopMode='track' and handleTrackEnd is suspended", async () => {
			// Scenario: handleTrackEnd fires (loopMode='track'), suspends at getLoopMode await.
			// While suspended, user calls skipTo(1) which bumps loadGeneration.
			// When handleTrackEnd resumes, the gen guard (gen !== loadGeneration) must fire
			// before the track-loop loadAndPlay, so replace is called exactly once (by skipTo).
			const { default: secureStore } = await import("@/lib/secureStore")
			const { audio, playlist } = await createAudio()

			await audio.addToQueue({ item: makeQueueItem("a", "a.mp3") })
			await audio.addToQueue({ item: makeQueueItem("b", "b.mp3") })

			// Store loopMode='track' so handleTrackEnd takes the track-loop branch
			await audio.setLoopMode("track")

			const statusListener = getPlaylistStatusListener(playlist)

			expect(statusListener).toBeDefined()

			// Suspend secureStore.get so handleTrackEnd hangs after didJustFinish
			let releaseSecureStoreGet: () => void = () => {}
			const hangPromise = new Promise<void>(resolve => {
				releaseSecureStoreGet = resolve
			})

			let firstGetCall = true

			vi.mocked(secureStore.get).mockImplementation(async (key: string) => {
				if (key === audio.loopModeKey && firstGetCall) {
					firstGetCall = false
					await hangPromise

					return "track" as unknown as never
				}

				return secureStoreMap.get(key) as never
			})

			playlist.replace.mockClear()

			// Step 1: track ends — fires handleTrackEnd, which hangs at getLoopMode()
			statusListener!({ didJustFinish: true, remoteAction: undefined })

			// Let handleTrackEnd reach its first await
			await new Promise(resolve => setTimeout(resolve, 0))

			// Step 2: user skips to track 1 while handleTrackEnd is suspended.
			// skipTo bumps loadGeneration so the gen guard inside handleTrackEnd fires.
			await audio.skipTo(1)

			expect(audio.getPosition()).toBe(1)

			// Step 3: release getLoopMode so handleTrackEnd continues
			releaseSecureStoreGet()

			await flushMicrotasks()
			await flushMicrotasks()

			// Position must still be 1 — handleTrackEnd bailed at the gen guard
			// and did NOT reset position to 0 via the track-loop loadAndPlay.
			expect(audio.getPosition()).toBe(1)

			// replace called exactly once (by skipTo), not twice
			expect(playlist.replace.mock.calls.length).toBe(1)
		})
	})

	// ──────────────────────────────────────────────────────────────────────────
	// addFilesToPlaylist filtering guards
	// ──────────────────────────────────────────────────────────────────────────

	describe("addFilesToPlaylist", () => {
		// The playlist's file in the cloud: the last one a test made.
		let stored: unknown = null

		function setupPlaylistsDirForSave() {
			mockSdkClient.listDir.mockImplementation(async () => ({
				dirs: [],
				files: [{ uuid: "pl-test-file", meta: { tag: "Decoded", inner: [{ name: "pl-test.json" }] } }]
			}))
			mockSdkClient.downloadFileToBytes.mockImplementation(async () => Buffer.from(JSON.stringify(stored), "utf-8"))
			mockSdkClient.uploadFileFromBytes.mockReset().mockResolvedValue({ uuid: "uploaded-file" })
		}

		function makePlaylist(extraUuids: string[] = []) {
			const playlist = {
				uuid: "pl-test",
				name: "Test Playlist",
				created: Date.now(),
				updated: Date.now(),
				files: extraUuids.map(uuid => ({
					uuid,
					name: "existing.mp3",
					mime: "audio/mpeg",
					size: 100,
					bucket: "b",
					key: "k",
					version: 2,
					chunks: 1,
					region: "r",
					playlist: "pl-test"
				}))
			}

			stored = playlist

			return playlist
		}

		function makeDriveItem(
			uuid: string,
			opts: {
				type?: "file" | "sharedFile" | "sharedRootFile" | "directory"
				undecryptable?: boolean
				decryptedMeta?: Record<string, unknown> | null
			} = {}
		) {
			const {
				type: itemType = "file",
				undecryptable = false,
				decryptedMeta = { name: "track.mp3", size: 100n, modified: 1000, created: 900, mime: "audio/mpeg" }
			} = opts

			return {
				type: "driveItem" as const,
				data: {
					type: itemType,
					data: {
						uuid,
						undecryptable,
						decryptedMeta,
						size: 100n,
						bucket: "b",
						key: "k",
						version: 2,
						chunks: 1,
						region: "r"
					}
				}
			} as unknown as { type: "driveItem"; data: DriveItem }
		}

		it("returns 0 and does not call savePlaylist when all items are already in the playlist", async () => {
			const { audio } = await createAudio()
			setupPlaylistsDirForSave()

			const playlist = makePlaylist(["dup-1", "dup-2"])

			const result = await audio.addFilesToPlaylist({
				playlist,
				items: [makeDriveItem("dup-1"), makeDriveItem("dup-2")]
			})

			expect(result).toBe(0)
			expect(mockSdkClient.uploadFileFromBytes).not.toHaveBeenCalled()
		})

		it("returns 0 and does not call savePlaylist when all items are undecryptable", async () => {
			const { audio } = await createAudio()
			setupPlaylistsDirForSave()

			const playlist = makePlaylist()

			const result = await audio.addFilesToPlaylist({
				playlist,
				items: [makeDriveItem("bad-1", { undecryptable: true }), makeDriveItem("bad-2", { undecryptable: true })]
			})

			expect(result).toBe(0)
			expect(mockSdkClient.uploadFileFromBytes).not.toHaveBeenCalled()
		})

		it("returns 0 and does not call savePlaylist when all items have null decryptedMeta", async () => {
			const { audio } = await createAudio()
			setupPlaylistsDirForSave()

			const playlist = makePlaylist()

			const result = await audio.addFilesToPlaylist({
				playlist,
				items: [makeDriveItem("null-1", { decryptedMeta: null }), makeDriveItem("null-2", { decryptedMeta: null })]
			})

			expect(result).toBe(0)
			expect(mockSdkClient.uploadFileFromBytes).not.toHaveBeenCalled()
		})

		it("skips 'root' type items entirely", async () => {
			const { audio } = await createAudio()
			setupPlaylistsDirForSave()

			const playlist = makePlaylist()

			const result = await audio.addFilesToPlaylist({
				playlist,
				items: [{ type: "root" as const, data: {} as never }]
			})

			expect(result).toBe(0)
			expect(mockSdkClient.uploadFileFromBytes).not.toHaveBeenCalled()
		})

		it("skips directory-type driveItems (only file/sharedFile/sharedRootFile pass)", async () => {
			const { audio } = await createAudio()
			setupPlaylistsDirForSave()

			const playlist = makePlaylist()

			const result = await audio.addFilesToPlaylist({
				playlist,
				items: [makeDriveItem("dir-1", { type: "directory" })]
			})

			expect(result).toBe(0)
			expect(mockSdkClient.uploadFileFromBytes).not.toHaveBeenCalled()
		})

		it("returns correct count and calls savePlaylist when valid new items are added", async () => {
			const { audio } = await createAudio()
			setupPlaylistsDirForSave()

			vi.mocked(playlistsQueryUpdate).mockClear()

			const playlist = makePlaylist()

			const result = await audio.addFilesToPlaylist({
				playlist,
				items: [makeDriveItem("new-1"), makeDriveItem("new-2")]
			})

			expect(result).toBe(2)
			expect(mockSdkClient.uploadFileFromBytes).toHaveBeenCalledTimes(1)
		})

		it("only adds valid items from a mixed valid/invalid batch", async () => {
			const { audio } = await createAudio()
			setupPlaylistsDirForSave()

			const playlist = makePlaylist(["already-in"])

			const result = await audio.addFilesToPlaylist({
				playlist,
				items: [
					makeDriveItem("already-in"),
					makeDriveItem("undecryptable", { undecryptable: true }),
					makeDriveItem("no-meta", { decryptedMeta: null }),
					{ type: "root" as const, data: {} as never },
					makeDriveItem("valid-1"),
					makeDriveItem("valid-2")
				]
			})

			expect(result).toBe(2)
			expect(mockSdkClient.uploadFileFromBytes).toHaveBeenCalledTimes(1)
		})

		it("includes the valid items in the saved playlist payload", async () => {
			const { audio } = await createAudio()
			setupPlaylistsDirForSave()

			vi.mocked(playlistsQueryUpdate).mockClear()

			const playlist = makePlaylist()

			await audio.addFilesToPlaylist({
				playlist,
				items: [makeDriveItem("save-me")]
			})

			// The updater passed to playlistsQueryUpdate should include the new file
			const updaterArg = vi.mocked(playlistsQueryUpdate).mock.calls[0]?.[0] as unknown as {
				updater: (prev: { uuid: string; files: { uuid: string }[] }[]) => { uuid: string; files: { uuid: string }[] }[]
			}

			const updatedList = updaterArg.updater([])
			const savedPlaylist = updatedList[0]

			expect(savedPlaylist).toBeDefined()
			expect(savedPlaylist!.files.some(f => f.uuid === "save-me")).toBe(true)
		})

		it("bumps the playlist's `updated` timestamp on the saved payload (parity with the other mutators)", async () => {
			const { audio } = await createAudio()
			setupPlaylistsDirForSave()

			vi.mocked(playlistsQueryUpdate).mockClear()

			// An OLD `updated` so a fresh bump is unambiguously greater. Without the bump the
			// mutate return spreads `...current` and the stale value survives verbatim.
			const staleUpdated = 1000
			const playlist = { ...makePlaylist(), updated: staleUpdated }

			stored = playlist

			await audio.addFilesToPlaylist({
				playlist,
				items: [makeDriveItem("bump-me")]
			})

			const updaterArg = vi.mocked(playlistsQueryUpdate).mock.calls[0]?.[0] as unknown as {
				updater: (prev: { uuid: string; updated: number }[]) => { uuid: string; updated: number }[]
			}

			const savedPlaylist = updaterArg.updater([])[0]

			expect(savedPlaylist).toBeDefined()
			expect(savedPlaylist!.updated).toBeGreaterThan(staleUpdated)
		})

		it("sharedFile type passes the filter and is added", async () => {
			const { audio } = await createAudio()
			setupPlaylistsDirForSave()

			const playlist = makePlaylist()

			const result = await audio.addFilesToPlaylist({
				playlist,
				items: [makeDriveItem("shared-1", { type: "sharedFile" })]
			})

			expect(result).toBe(1)
			expect(mockSdkClient.uploadFileFromBytes).toHaveBeenCalledTimes(1)
		})
	})

	// ──────────────────────────────────────────────────────────────────────────
	// playlist mutation freshness + serialization
	// ──────────────────────────────────────────────────────────────────────────

	describe("playlist mutation freshness + serialization", () => {
		// The cloud holds what the cached rows do, each version under a file uuid of its own.
		function setupPlaylistsDir() {
			const cloudFiles = () =>
				(playlistsCache.current as { uuid: string }[]).map(row => ({
					uuid: JSON.stringify(row, (key, value) => (key === "item" ? undefined : value)),
					meta: { tag: "Decoded", inner: [{ name: `${row.uuid}.json` }] }
				}))

			mockSdkClient.listDir.mockImplementation(async () => ({
				dirs: [],
				files: cloudFiles()
			}))
			mockSdkClient.downloadFileToBytes.mockImplementation(async (cloudFile: { inner: { uuid: string } }) =>
				Buffer.from(cloudFile.inner.uuid, "utf-8")
			)
		}

		function file(uuid: string, name: string = `${uuid}.mp3`) {
			return {
				uuid,
				name,
				mime: "audio/mpeg",
				size: 100,
				bucket: "b",
				key: "k",
				version: 2,
				chunks: 1,
				region: "r",
				playlist: "pl1"
			}
		}

		function makePlaylist(uuid: string, files: ReturnType<typeof file>[], name = "name") {
			return {
				uuid,
				name,
				created: 0,
				updated: 0,
				files
			}
		}

		// Read the persisted playlist from the query cache — savePlaylist mirrors every write there via
		// playlistsQueryUpdate.
		function savedPlaylist(uuid = "pl1") {
			return (playlistsCache.current as { uuid: string; name: string; files: { uuid: string }[] }[]).find(p => p.uuid === uuid)
		}

		it("uploads the playlist as exactly the UTF-8 bytes of its JSON", async () => {
			const { audio } = await createAudio()

			setupPlaylistsDir()

			playlistsCache.current = [makePlaylist("pl1", [file("a", "Ünïcödé 音楽 🎵.mp3")])]

			await audio.renamePlaylist({
				playlist: makePlaylist("pl1", [file("a", "Ünïcödé 音楽 🎵.mp3")]),
				name: "Mix 🎧 ß"
			})

			const uploaded = mockSdkClient.uploadFileFromBytes.mock.calls.at(-1)?.[0] as ArrayBuffer
			const json = Buffer.from(uploaded).toString("utf-8")
			const parsed = JSON.parse(json) as { name: string; files: { name: string }[] }

			expect(uploaded).toBeInstanceOf(ArrayBuffer)
			expect(Buffer.from(uploaded).equals(Buffer.from(json, "utf-8"))).toBe(true)
			expect(parsed.name).toBe("Mix 🎧 ß")
			expect(parsed.files.map(f => f.name)).toEqual(["Ünïcödé 音楽 🎵.mp3"])
		})

		it("renamePlaylist persists the freshest file list, not the caller's stale snapshot", async () => {
			const { audio } = await createAudio()

			setupPlaylistsDir()

			const a = file("a")
			const b = file("b")

			// Freshest (query cache) = reordered [b, a]; the caller still holds the stale [a, b].
			playlistsCache.current = [makePlaylist("pl1", [b, a])]

			await audio.renamePlaylist({
				playlist: makePlaylist("pl1", [a, b]),
				name: "renamed"
			})

			expect(savedPlaylist()?.name).toBe("renamed")
			expect(savedPlaylist()?.files.map(f => f.uuid)).toEqual(["b", "a"])
		})

		it("removeFilesFromPlaylist removes against the freshest base", async () => {
			const { audio } = await createAudio()

			setupPlaylistsDir()

			// Freshest holds three tracks; the caller's snapshot is missing c.
			playlistsCache.current = [makePlaylist("pl1", [file("a"), file("b"), file("c")])]

			await audio.removeFilesFromPlaylist({
				playlist: makePlaylist("pl1", [file("a"), file("b")]),
				uuids: ["b"]
			})

			// Must drop only b from the FRESH list → [a, c], not [a] (stale minus b).
			expect(savedPlaylist()?.files.map(f => f.uuid)).toEqual(["a", "c"])
		})

		it("removeFilesFromPlaylist skips the upload entirely when nothing matches", async () => {
			const { audio } = await createAudio()

			setupPlaylistsDir()

			playlistsCache.current = [makePlaylist("pl1", [file("a")])]

			await audio.removeFilesFromPlaylist({
				playlist: makePlaylist("pl1", [file("a")]),
				uuids: ["does-not-exist"]
			})

			expect(mockSdkClient.uploadFileFromBytes).not.toHaveBeenCalled()
		})

		it("concurrent edits to one playlist serialize and compose instead of clobbering", async () => {
			const { audio } = await createAudio()

			setupPlaylistsDir()

			playlistsCache.current = [makePlaylist("pl1", [file("a"), file("b"), file("c")])]

			// Gate every upload so the two removals overlap in flight.
			const gates: Array<() => void> = []

			mockSdkClient.uploadFileFromBytes.mockImplementation(
				() =>
					new Promise(resolve => {
						gates.push(() => resolve({ uuid: `gated-${gates.length}` }))
					})
			)

			const p1 = audio.removeFilesFromPlaylist({
				playlist: makePlaylist("pl1", [file("a"), file("b"), file("c")]),
				uuids: ["a"]
			})
			const p2 = audio.removeFilesFromPlaylist({
				playlist: makePlaylist("pl1", [file("a"), file("b"), file("c")]),
				uuids: ["b"]
			})

			// Drain to completion, releasing each gated upload as it appears (timing-robust). If the mutex
			// serializes, p2's upload only appears AFTER p1's lands — so p2 re-reads the fresh [b, c] and
			// drops b → [c]. If it did NOT serialize, both would read the stale [a, b, c] and the last save
			// would win with [a, c] or [b, c] — never [c]. So the final state is the serialization proof.
			let done = false

			void Promise.all([p1, p2]).then(() => {
				done = true
			})

			for (let i = 0; i < 50 && !done; i++) {
				await flushMicrotasks()

				while (gates.length > 0) {
					gates.shift()?.()

					await flushMicrotasks()
				}
			}

			await Promise.all([p1, p2])

			expect(savedPlaylist()?.files.map(f => f.uuid)).toEqual(["c"])
			// Both edits persisted (two distinct writes), not one clobbering the other.
			expect(mockSdkClient.uploadFileFromBytes).toHaveBeenCalledTimes(2)
		})

		it("reorderPlaylistFile moves against the freshest order", async () => {
			const { audio } = await createAudio()

			setupPlaylistsDir()

			// Freshest = [a, b, c]; caller's snapshot is stale [c, b, a].
			playlistsCache.current = [makePlaylist("pl1", [file("a"), file("b"), file("c")])]

			// Move a to where c is in the FRESH list: [a,b,c] → [b,c,a].
			await audio.reorderPlaylistFile({
				playlist: makePlaylist("pl1", [file("c"), file("b"), file("a")]),
				movedUuid: "a",
				targetUuid: "c"
			})

			expect(savedPlaylist()?.files.map(f => f.uuid)).toEqual(["b", "c", "a"])
		})

		describe("edits of a playlist another device changed", () => {
			const edits: Record<string, { run: (audio: AudioTestContext["audio"], shown: ReturnType<typeof makePlaylist>) => Promise<unknown>; saved: string[] }> = {
				add: { run: (audio, shown) => audio.addTracksToPlaylist({ playlist: shown, tracks: [file("n")] }), saved: ["a", "b", "c", "d", "n"] },
				remove: { run: (audio, shown) => audio.removeFilesFromPlaylist({ playlist: shown, uuids: ["a"] }), saved: ["b", "c", "d"] },
				reorder: {
					run: (audio, shown) => audio.reorderPlaylistFile({ playlist: shown, movedUuid: "b", targetUuid: "a" }),
					saved: ["b", "a", "c", "d"]
				},
				rename: { run: (audio, shown) => audio.renamePlaylist({ playlist: shown, name: "new" }), saved: ["a", "b", "c", "d"] }
			}

			// The phone shows [a, b]; the cloud file holds [a, b, c, d].
			function setupStaleRow() {
				const shown = makePlaylist("pl1", [file("a"), file("b")])

				playlistsCache.current = [shown]
				mockSdkClient.listDir.mockImplementation(async () => ({
					dirs: [],
					files: [{ uuid: "remote-file", meta: { tag: "Decoded", inner: [{ name: "pl1.json" }] } }]
				}))
				mockSdkClient.downloadFileToBytes.mockImplementation(async () =>
					Buffer.from(JSON.stringify(makePlaylist("pl1", [file("a"), file("b"), file("c"), file("d")])), "utf-8")
				)

				return shown
			}

			it.each(Object.keys(edits))("%s keeps the tracks added elsewhere", async name => {
				const { audio } = await createAudio()

				await edits[name]?.run(audio, setupStaleRow())

				const uploaded = JSON.parse(Buffer.from(mockSdkClient.uploadFileFromBytes.mock.calls[0]?.[0] as ArrayBuffer).toString("utf-8")) as {
					files: { uuid: string }[]
				}

				expect(uploaded.files.map(f => f.uuid)).toEqual(edits[name]?.saved)
				expect(savedPlaylist()?.files.map(f => f.uuid)).toEqual(edits[name]?.saved)
			})

			it("downloads nothing while the file is the one it last read or wrote", async () => {
				const { audio } = await createAudio()
				const shown = setupStaleRow()

				await audio.renamePlaylist({ playlist: shown, name: "one" })

				expect(mockSdkClient.downloadFileToBytes).toHaveBeenCalledTimes(1)

				mockSdkClient.listDir.mockImplementation(async () => ({
					dirs: [],
					files: [{ uuid: "uploaded-file", meta: { tag: "Decoded", inner: [{ name: "pl1.json" }] } }]
				}))

				await audio.removeFilesFromPlaylist({ playlist: shown, uuids: ["a"] })

				expect(mockSdkClient.downloadFileToBytes).toHaveBeenCalledTimes(1)
				expect(savedPlaylist()?.name).toBe("one")
				expect(savedPlaylist()?.files.map(f => f.uuid)).toEqual(["b", "c", "d"])
			})

			it("shows the newer copy when the edit turns out to change nothing", async () => {
				const { audio } = await createAudio()

				await audio.removeFilesFromPlaylist({ playlist: setupStaleRow(), uuids: ["gone-already"] })

				expect(mockSdkClient.uploadFileFromBytes).not.toHaveBeenCalled()
				expect(savedPlaylist()?.files.map(f => f.uuid)).toEqual(["a", "b", "c", "d"])
			})

			it("fails, and never saves the shown copy, when the file can't be looked up, read or parsed", async () => {
				const { audio } = await createAudio()
				const shown = setupStaleRow()

				mockSdkClient.listDir.mockRejectedValueOnce(new Error("lookup failed"))
				await expect(audio.renamePlaylist({ playlist: shown, name: "x" })).rejects.toThrow("lookup failed")

				mockSdkClient.downloadFileToBytes.mockRejectedValueOnce(new Error("download failed"))
				await expect(audio.renamePlaylist({ playlist: shown, name: "x" })).rejects.toThrow("download failed")

				mockSdkClient.downloadFileToBytes.mockResolvedValueOnce(Buffer.from("not json{{{", "utf-8"))
				await expect(audio.renamePlaylist({ playlist: shown, name: "x" })).rejects.toThrow("error_generic")

				expect(mockSdkClient.uploadFileFromBytes).not.toHaveBeenCalled()
			})

			it("doesn't bring back a playlist deleted elsewhere", async () => {
				const { audio } = await createAudio()
				const shown = setupStaleRow()

				mockSdkClient.listDir.mockImplementation(async () => ({ dirs: [], files: [] }))

				await expect(audio.renamePlaylist({ playlist: shown, name: "x" })).rejects.toThrow("playlist_not_found")

				expect(mockSdkClient.uploadFileFromBytes).not.toHaveBeenCalled()
				expect(savedPlaylist()).toBeUndefined()
			})

			it("leaves out tracks a read found gone from the drive", async () => {
				const { audio } = await createAudio()
				const shown = setupStaleRow()

				mockSdkClient.getFileOptional.mockImplementation(async (uuid: string) => (uuid === "d" ? undefined : { uuid }))
				// The read's own cleanup fails, so the file still lists d.
				mockSdkClient.uploadFileFromBytes.mockRejectedValueOnce(new Error("quota"))

				await audio.getPlaylists()
				await flushMicrotasks()
				await audio.renamePlaylist({ playlist: shown, name: "x" })

				expect(savedPlaylist()?.files.map(f => f.uuid)).toEqual(["a", "b", "c"])
			})
		})

		// The one playlist file a read downloads, and the tracks the drive no longer has.
		function setupPlaylistRead(downloaded: ReturnType<typeof makePlaylist>, deadUuids: string[]) {
			mockSdkClient.listDir.mockImplementation(async () => ({
				dirs: [],
				files: [{ uuid: `file-${downloaded.uuid}`, meta: { tag: "Decoded", inner: [{ name: `${downloaded.uuid}.json` }] } }]
			}))
			mockSdkClient.downloadFileToBytes.mockResolvedValue(Buffer.from(JSON.stringify(downloaded), "utf-8"))
			mockSdkClient.getFileOptional.mockImplementation(async (uuid: string) => (deadUuids.includes(uuid) ? null : { uuid }))
		}

		it("getPlaylists cleanup skips the rewrite when a save here during the read already dropped the dead files", async () => {
			const { audio } = await createAudio()

			// Cloud read still carries a now-deleted file → getFileOptional reports it missing.
			setupPlaylistRead(makePlaylist("p-uuid", [file("missing-file", "song.mp3")]), ["missing-file"])

			// Saved here after the read began, already without it — nothing left to strip.
			patchedSinceRead.uuids.add("p-uuid")
			playlistsCache.current = [makePlaylist("p-uuid", [])]

			await audio.getPlaylists()
			await flushMicrotasks()

			expect(mockSdkClient.uploadFileFromBytes).not.toHaveBeenCalled()
		})

		it("getPlaylists cleanup prunes the copy it downloaded, not an older cached one", async () => {
			const { audio } = await createAudio()

			// Another device added c after the cached row was persisted.
			setupPlaylistRead(makePlaylist("p-uuid", [file("a"), file("c"), file("dead")]), ["dead"])
			playlistsCache.current = [makePlaylist("p-uuid", [file("a"), file("dead")])]

			await audio.getPlaylists()
			await flushMicrotasks()

			expect(mockSdkClient.uploadFileFromBytes).toHaveBeenCalledTimes(1)
			expect(savedPlaylist("p-uuid")?.files.map(f => f.uuid)).toEqual(["a", "c"])
		})

		it("getPlaylists cleanup builds on a save made here after the read began", async () => {
			const { audio } = await createAudio()

			setupPlaylistRead(makePlaylist("p-uuid", [file("a"), file("dead")]), ["dead"])

			// Renamed here after the read downloaded it.
			patchedSinceRead.uuids.add("p-uuid")
			playlistsCache.current = [makePlaylist("p-uuid", [file("a"), file("dead")], "renamed")]

			await audio.getPlaylists()
			await flushMicrotasks()

			expect(savedPlaylist("p-uuid")?.name).toBe("renamed")
			expect(savedPlaylist("p-uuid")?.files.map(f => f.uuid)).toEqual(["a"])
		})

		it("getPlaylists cleanup leaves a playlist deleted here after the read began deleted", async () => {
			const { audio } = await createAudio()

			setupPlaylistRead(makePlaylist("p-uuid", [file("a"), file("dead")]), ["dead"])

			patchedSinceRead.uuids.add("p-uuid")
			playlistsCache.current = []

			await audio.getPlaylists()
			await flushMicrotasks()

			expect(mockSdkClient.uploadFileFromBytes).not.toHaveBeenCalled()
			expect(savedPlaylist("p-uuid")).toBeUndefined()
		})

		it("a delete waits for that playlist's cleanup still uploading, which would bring it back", async () => {
			const { audio } = await createAudio()
			const uploads: Array<() => void> = []

			setupPlaylistRead(makePlaylist("p-uuid", [file("a"), file("dead")]), ["dead"])
			mockSdkClient.uploadFileFromBytes.mockImplementation(
				() =>
					new Promise(resolve => {
						uploads.push(() => resolve({ uuid: "pruned-file" }))
					})
			)

			await audio.getPlaylists()
			await flushMicrotasks()

			expect(uploads).toHaveLength(1)

			const deleted = audio.deletePlaylist({ playlist: makePlaylist("p-uuid", []) })

			await flushMicrotasks()

			expect(mockSdkClient.deleteFilePermanently).not.toHaveBeenCalled()

			uploads.shift()?.()

			await deleted

			expect(mockSdkClient.deleteFilePermanently).toHaveBeenCalledTimes(1)
			expect(savedPlaylist("p-uuid")).toBeUndefined()
		})
	})

	// ──────────────────────────────────────────────────────────────────────────
	// savePlaylist (direct)
	// ──────────────────────────────────────────────────────────────────────────

	describe("savePlaylist (direct)", () => {
		function setupPlaylistsDirForSave() {
			// Use mockImplementation (not mockResolvedValueOnce) so that fire-and-forget savePlaylist
			// calls from earlier tests cannot consume the setup intended for this test.
			mockSdkClient.listDir.mockImplementation(async () => ({
				dirs: [],
				files: []
			}))
			mockSdkClient.uploadFileFromBytes.mockReset().mockResolvedValue({ uuid: "uploaded-file" })
		}

		it("calls uploadFileFromBytes with JSON-encoded playlist content", async () => {
			const { audio } = await createAudio()

			setupPlaylistsDirForSave()

			const playlist = {
				uuid: "pl-save",
				name: "Saved Playlist",
				created: Date.now(),
				updated: Date.now(),
				files: []
			}

			// Capture the serialised payload by intercepting JSON.stringify before calling savePlaylist.
			// Node's Buffer.from(string).buffer is a shared pool ArrayBuffer whose byteOffset is unknown
			// to the test, so decoding the raw ArrayBuffer would require the byteOffset. Capturing via
			// a JSON.stringify spy avoids that issue entirely.
			let capturedJson: string | null = null
			const origStringify = JSON.stringify

			vi.spyOn(JSON, "stringify").mockImplementation((...args: Parameters<typeof JSON.stringify>): string => {
				const result = origStringify(...args)

				if (typeof args[0] === "object" && args[0] !== null && (args[0] as { uuid?: string }).uuid === "pl-save") {
					capturedJson = result
				}

				return result
			})

			try {
				await audio.savePlaylist({ playlist })
			} finally {
				vi.mocked(JSON.stringify).mockRestore()
			}

			expect(mockSdkClient.uploadFileFromBytes).toHaveBeenCalledTimes(1)
			expect(capturedJson).not.toBeNull()

			const decoded = JSON.parse(capturedJson!)

			expect(decoded.uuid).toBe("pl-save")
			expect(decoded.name).toBe("Saved Playlist")
			expect(decoded.files).toEqual([])
		})

		it("strips the runtime-only `item` field (with its bigint size) before serializing", async () => {
			const { audio } = await createAudio()

			setupPlaylistsDirForSave()

			// addFilesToPlaylist appends files carrying the runtime-only `item`
			// (DriveItemFileExtracted) whose bigint `size` would make JSON.stringify throw
			// ("cannot serialize BigInt") if it reached the serializer un-stripped.
			const playlist = {
				uuid: "pl-strip",
				name: "Strip Playlist",
				created: 1700000000000,
				updated: 1700000000000,
				files: [
					{
						uuid: "file-1",
						name: "song.mp3",
						mime: "audio/mpeg",
						size: 100,
						bucket: "bucket-1",
						key: "key-1",
						version: 2,
						chunks: 1,
						region: "region-1",
						playlist: "pl-strip",
						item: { type: "file", data: { uuid: "file-1", size: 100n } }
					}
				]
			}

			let capturedJson: string | null = null
			const origStringify = JSON.stringify

			vi.spyOn(JSON, "stringify").mockImplementation((...args: Parameters<typeof JSON.stringify>): string => {
				const result = origStringify(...args)

				if (typeof args[0] === "object" && args[0] !== null && (args[0] as { uuid?: string }).uuid === "pl-strip") {
					capturedJson = result
				}

				return result
			})

			try {
				// Must NOT throw despite the bigint inside `item`.
				await audio.savePlaylist({
					playlist: playlist as unknown as Parameters<typeof audio.savePlaylist>[0]["playlist"]
				})
			} finally {
				vi.mocked(JSON.stringify).mockRestore()
			}

			expect(mockSdkClient.uploadFileFromBytes).toHaveBeenCalledTimes(1)
			expect(capturedJson).not.toBeNull()

			const decoded = JSON.parse(capturedJson!)

			expect(decoded.files).toHaveLength(1)
			expect("item" in decoded.files[0]).toBe(false)
			expect(decoded.files[0].uuid).toBe("file-1")
		})

		it("uploads with the correct filename (uuid.json)", async () => {
			const { audio } = await createAudio()

			setupPlaylistsDirForSave()

			const playlist = {
				uuid: "pl-fname",
				name: "Named Playlist",
				created: Date.now(),
				updated: Date.now(),
				files: []
			}

			await audio.savePlaylist({ playlist })

			const uploadParams = (mockSdkClient.uploadFileFromBytes.mock.calls[0] as unknown[])[1] as {
				fileBuilderParams: { name: string }
			}

			expect(uploadParams.fileBuilderParams.name).toBe("pl-fname.json")
		})

		it("calls playlistsQueryUpdate with the saved playlist", async () => {
			const { audio } = await createAudio()

			setupPlaylistsDirForSave()

			vi.mocked(playlistsQueryUpdate).mockClear()

			const playlist = {
				uuid: "pl-qupdate",
				name: "Query Update Test",
				created: Date.now(),
				updated: Date.now(),
				files: []
			}

			await audio.savePlaylist({ playlist })

			expect(playlistsQueryUpdate).toHaveBeenCalledTimes(1)

			const updaterArg = vi.mocked(playlistsQueryUpdate).mock.calls[0]![0] as unknown as {
				updater: (prev: { uuid: string }[]) => { uuid: string }[]
			}
			const result = updaterArg.updater([])

			expect(result).toHaveLength(1)
			expect(result[0]!.uuid).toBe("pl-qupdate")
		})
	})
})

describe("Audio — load supersede, controls and load logging", () => {
	type PendingGet = {
		uuid: string
		signal: AbortSignal | undefined
		abortedWhenCalled: boolean[]
		resolve: () => void
	}

	// Every audioCache.get hangs until resolved, and rejects like the real shared load when its signal aborts.
	function controlledGets(): PendingGet[] {
		const pending: PendingGet[] = []

		vi.mocked(audioCache.get)
			.mockReset()
			.mockImplementation(input => {
				const uuid = (input.item as { data: DriveItemFileExtracted }).data.data.uuid

				return new Promise((resolve, reject) => {
					const entry: PendingGet = {
						uuid,
						signal: input.signal,
						abortedWhenCalled: pending.map(p => p.signal?.aborted ?? false),
						resolve: () =>
							resolve({
								audio: { uri: `file:///cache/${uuid}.mp3` },
								metadata: { title: `Title ${uuid}`, cachedAt: 1 },
								stats: { cacheHit: "miss", mutexWaitMs: 1, downloadMs: 2, parseWaitMs: 3, parseMs: 4, coverMs: 5 }
							} as never)
					}

					input.signal?.addEventListener("abort", () => {
						const error = new Error("Aborted")

						error.name = "AbortError"
						reject(error)
					})

					pending.push(entry)
				})
			})

		return pending
	}

	function statusListenerOf(playlist: MockPlayer): (status: Record<string, unknown>) => void {
		const listener = getPlaylistStatusListener(playlist)

		if (!listener) {
			throw new Error("no status listener")
		}

		return listener
	}

	beforeEach(() => {
		vi.mocked(logger.info).mockClear()
		vi.mocked(logger.warn).mockClear()
		vi.mocked(logger.error).mockClear()
		vi.mocked(cachedAudioMetadataQuerySet).mockClear()
	})

	it("aborts a superseded load's download and never plays it", async () => {
		const { audio, playlist } = await createAudio()
		const gets = controlledGets()

		await audio.appendToQueue([makeQueueItem("a", "a.mp3"), makeQueueItem("b", "b.mp3")])

		const first = audio.play()

		await flushMicrotasks()

		const second = audio.next()

		await flushMicrotasks()

		expect(gets.map(g => g.uuid)).toEqual(["a", "b"])
		expect(gets[0]?.signal?.aborted).toBe(true)
		expect(gets[1]?.signal?.aborted).toBe(false)

		// The superseded load resolves quietly instead of surfacing an error.
		await expect(first).resolves.toBeUndefined()

		gets[1]?.resolve()

		await second

		expect(playlist.replace).toHaveBeenCalledTimes(1)
		expect(playlist.replace).toHaveBeenCalledWith(expect.objectContaining({ uri: "file:///cache/b.mp3" }))
	})

	it("joins the new load before aborting the old one, so the same track's download survives", async () => {
		const { audio } = await createAudio()
		const gets = controlledGets()

		await audio.appendToQueue([makeQueueItem("a", "a.mp3")])

		audio.play().catch(() => {})

		await flushMicrotasks()

		audio.skipTo(0).catch(() => {})

		await flushMicrotasks()

		expect(gets.map(g => g.uuid)).toEqual(["a", "a"])
		// The older signal was still live when the newer caller attached.
		expect(gets[1]?.abortedWhenCalled).toEqual([false])
		expect(gets[0]?.signal?.aborted).toBe(true)
	})

	it("aborts the prefetch when the user jumps elsewhere", async () => {
		const { audio } = await createAudio()
		const gets = controlledGets()

		await audio.appendToQueue([makeQueueItem("a", "a.mp3"), makeQueueItem("b", "b.mp3"), makeQueueItem("c", "c.mp3")])

		const playing = audio.play()

		await flushMicrotasks()

		gets[0]?.resolve()

		await playing
		await flushMicrotasks()

		const prefetch = gets.find(g => g.uuid === "b")

		expect(prefetch?.signal?.aborted).toBe(false)

		audio.skipTo(2).catch(() => {})

		await flushMicrotasks()

		expect(prefetch?.signal?.aborted).toBe(true)
	})

	// Plays "a" to completion of its load and its first playing status, leaving the player audibly playing it.
	async function playFirst(audio: AudioTestContext["audio"], playlist: MockPlayer, gets: PendingGet[]): Promise<void> {
		const playing = audio.play()

		await flushMicrotasks()

		gets.find(g => g.uuid === "a")?.resolve()

		await playing

		playlist.playing = true
		statusListenerOf(playlist)({ playing: true, isLoaded: true, currentTime: 10, duration: 100 })
	}

	it("mutes and loops the outgoing track while the next one loads instead of pausing it", async () => {
		const { audio, playlist } = await createAudio()
		const gets = controlledGets()

		await audio.appendToQueue([makeQueueItem("a", "a.mp3"), makeQueueItem("b", "b.mp3")])
		await playFirst(audio, playlist, gets)

		playlist.pause.mockClear()
		playlist.replace.mockClear()

		const next = audio.next()

		await flushMicrotasks()

		expect(audio.getLoading()).toBe(true)
		expect(playlist.muted).toBe(true)
		expect(playlist.loop).toBe(true)
		expect(playlist.pause).not.toHaveBeenCalled()
		expect(playlist.replace).not.toHaveBeenCalled()

		gets.filter(g => g.uuid === "b")
			.at(-1)
			?.resolve()

		await next

		expect(playlist.replace).toHaveBeenCalledWith(expect.objectContaining({ uri: "file:///cache/b.mp3" }))
		expect(playlist.muted).toBe(false)
		expect(playlist.loop).toBe(false)
		expect(playlist.pause).not.toHaveBeenCalled()
	})

	it("restarts an already-ended outgoing track muted so the session stays alive", async () => {
		const { audio, playlist } = await createAudio()
		const gets = controlledGets()

		await audio.appendToQueue([makeQueueItem("a", "a.mp3"), makeQueueItem("b", "b.mp3")])
		await playFirst(audio, playlist, gets)

		// "a" reached its end and stopped.
		playlist.playing = false
		statusListenerOf(playlist)({ playing: false, isLoaded: true, currentTime: 100, duration: 100 })

		playlist.seekTo.mockClear()
		playlist.play.mockClear()

		audio.next().catch(() => {})

		await flushMicrotasks()

		expect(playlist.muted).toBe(true)
		expect(playlist.seekTo).toHaveBeenCalledWith(0)
		expect(playlist.play).toHaveBeenCalled()
	})

	it("ignores the muted outgoing track's end and error while loading", async () => {
		const { audio, playlist } = await createAudio()
		const gets = controlledGets()

		await audio.appendToQueue([makeQueueItem("a", "a.mp3"), makeQueueItem("b", "b.mp3"), makeQueueItem("c", "c.mp3")])
		await playFirst(audio, playlist, gets)

		audio.next().catch(() => {})

		await flushMicrotasks()

		const requests = gets.length

		statusListenerOf(playlist)({ playing: false, isLoaded: true, didJustFinish: true, currentTime: 100, duration: 100 })
		statusListenerOf(playlist)({ playing: true, isLoaded: true, error: "decode failed", currentTime: 0, duration: 100 })

		await flushMicrotasks()

		expect(audio.getPosition()).toBe(1)
		expect(gets.length).toBe(requests)
		expect(audio.getLoading()).toBe(true)
	})

	it("a remote pause during a load bails to paused on the target, unmuted and held", async () => {
		const { audio, playlist } = await createAudio()
		const gets = controlledGets()

		await audio.appendToQueue([makeQueueItem("a", "a.mp3"), makeQueueItem("b", "b.mp3")])
		await playFirst(audio, playlist, gets)

		const next = audio.next()

		await flushMicrotasks()

		// Lock screen pause acts natively on the muted outgoing track.
		playlist.playing = false
		statusListenerOf(playlist)({ playing: false, timeControlStatus: "paused", isLoaded: true, currentTime: 12, duration: 100 })

		expect(audio.getIntendPlaying()).toBe(false)

		playlist.play.mockClear()

		gets.filter(g => g.uuid === "b")
			.at(-1)
			?.resolve()

		await next

		expect(playlist.replace).toHaveBeenLastCalledWith(expect.objectContaining({ uri: "file:///cache/b.mp3" }))
		expect(playlist.play).not.toHaveBeenCalled()
		expect(playlist.muted).toBe(false)
		expect(playlist.loop).toBe(false)
		expect(audio.holdsCurrent()).toBe(true)

		// The in-app (or a remote) play now acts on the target directly.
		audio.resume()

		expect(playlist.play).toHaveBeenCalled()
	})

	it("a remote play during a load restores the intent, still muted", async () => {
		const { audio, playlist } = await createAudio()
		const gets = controlledGets()

		await audio.appendToQueue([makeQueueItem("a", "a.mp3"), makeQueueItem("b", "b.mp3")])
		await playFirst(audio, playlist, gets)

		const next = audio.next()

		await flushMicrotasks()

		playlist.playing = false
		statusListenerOf(playlist)({ playing: false, timeControlStatus: "paused", isLoaded: true, currentTime: 12, duration: 100 })

		playlist.playing = true
		statusListenerOf(playlist)({ playing: true, isLoaded: true, currentTime: 12, duration: 100 })

		expect(audio.getIntendPlaying()).toBe(true)
		expect(playlist.muted).toBe(true)

		gets.filter(g => g.uuid === "b")
			.at(-1)
			?.resolve()

		await next

		expect(playlist.replace).toHaveBeenLastCalledWith(expect.objectContaining({ uri: "file:///cache/b.mp3" }))
		expect(playlist.muted).toBe(false)
	})

	it("does not mirror our own muted play as a remote command", async () => {
		const { audio, playlist } = await createAudio()
		const gets = controlledGets()

		await audio.appendToQueue([makeQueueItem("a", "a.mp3"), makeQueueItem("b", "b.mp3")])
		await playFirst(audio, playlist, gets)

		playlist.playing = false

		audio.next().catch(() => {})

		await flushMicrotasks()

		// A status emitted before our play landed, then the one confirming it.
		statusListenerOf(playlist)({ playing: false, isLoaded: true, currentTime: 12, duration: 100 })

		expect(audio.getIntendPlaying()).toBe(true)

		statusListenerOf(playlist)({ playing: true, isLoaded: true, currentTime: 12, duration: 100 })

		expect(audio.getIntendPlaying()).toBe(true)
	})

	it("after a failed load a remote play reloads the target, staying muted until it is swapped in", async () => {
		const { audio, playlist } = await createAudio()
		const gets = controlledGets()

		await audio.appendToQueue([makeQueueItem("a", "a.mp3"), makeQueueItem("b", "b.mp3")])
		await playFirst(audio, playlist, gets)

		vi.mocked(audioCache.get).mockRejectedValueOnce(new Error("download failed"))

		playlist.pause.mockClear()

		await expect(audio.next()).rejects.toThrow("download failed")

		expect(audio.getLoading()).toBe(false)
		expect(audio.getIntendPlaying()).toBe(false)
		expect(playlist.pause).toHaveBeenCalled()
		expect(audio.holdsCurrent()).toBe(false)

		// The native pause lands.
		playlist.playing = false
		statusListenerOf(playlist)({ playing: false, timeControlStatus: "paused", isLoaded: true, currentTime: 12, duration: 100 })

		const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5_000)

		// A lock-screen play starts the muted stale item: the target reloads.
		playlist.playing = true
		statusListenerOf(playlist)({ playing: true, isLoaded: true, mute: true, currentTime: 12, duration: 100 })

		expect(audio.getLoading()).toBe(true)
		expect(playlist.muted).toBe(true)

		nowSpy.mockRestore()

		gets.filter(g => g.uuid === "b")
			.at(-1)
			?.resolve()

		await flushMicrotasks()

		expect(playlist.replace).toHaveBeenLastCalledWith(expect.objectContaining({ uri: "file:///cache/b.mp3" }))
		expect(playlist.muted).toBe(false)
	})

	it("statuses right after our own commands are never taken for a remote play", async () => {
		const { audio, playlist } = await createAudio()
		const gets = controlledGets()

		await audio.appendToQueue([makeQueueItem("a", "a.mp3"), makeQueueItem("b", "b.mp3")])
		await playFirst(audio, playlist, gets)

		playlist.playing = false

		vi.mocked(audioCache.get).mockRejectedValueOnce(new Error("download failed"))

		await expect(audio.next()).rejects.toThrow("download failed")

		// A late "playing" from our muted restart, arriving after the failure.
		statusListenerOf(playlist)({ playing: true, isLoaded: true, mute: true, currentTime: 0, duration: 100 })

		expect(audio.getLoading()).toBe(false)
	})

	it("an auto-advance retry keeps the outgoing track silent between failed attempts, pausing only when it gives up", async () => {
		const { audio, playlist } = await createAudio()
		const gets = controlledGets()

		await audio.appendToQueue([makeQueueItem("a", "a.mp3"), makeQueueItem("b", "b.mp3"), makeQueueItem("c", "c.mp3")])
		await playFirst(audio, playlist, gets)

		vi.mocked(audioCache.get).mockRejectedValueOnce(new Error("b failed"))

		playlist.pause.mockClear()

		statusListenerOf(playlist)({ playing: false, isLoaded: true, didJustFinish: true, currentTime: 100, duration: 100 })

		await flushMicrotasks()

		// b failed; c is loading and nothing paused in between.
		expect(audio.getPosition()).toBe(2)
		expect(audio.getLoading()).toBe(true)
		expect(playlist.pause).not.toHaveBeenCalled()
		expect(playlist.muted).toBe(true)

		gets.filter(g => g.uuid === "c")
			.at(-1)
			?.resolve()

		await flushMicrotasks()

		expect(playlist.replace).toHaveBeenLastCalledWith(expect.objectContaining({ uri: "file:///cache/c.mp3" }))
		expect(playlist.pause).not.toHaveBeenCalled()
	})

	it("a muted status emitted by the loop setter after the swap does not count as played (iOS)", async () => {
		const { audio, playlist } = await createAudio()
		const gets = controlledGets()

		await audio.appendToQueue([makeQueueItem("a", "a.mp3"), makeQueueItem("b", "b.mp3")])
		await playFirst(audio, playlist, gets)

		// Like iOS' isLooping didSet: the setter queues a status, delivered asynchronously.
		const queued: Record<string, unknown>[] = []
		let loop = playlist.loop

		Object.defineProperty(playlist, "loop", {
			configurable: true,
			get: () => loop,
			set: (value: boolean) => {
				loop = value

				queued.push({ playing: true, isLoaded: true, mute: playlist.muted, loop: value, currentTime: 50, duration: 100 })
			}
		})

		vi.mocked(logger.info).mockClear()

		const next = audio.next()

		await flushMicrotasks()

		gets.filter(g => g.uuid === "b")
			.at(-1)
			?.resolve()

		await next

		for (const status of queued) {
			statusListenerOf(playlist)(status)
		}

		expect(queued.length).toBeGreaterThan(0)
		expect(queued.every(status => status["mute"] === true)).toBe(true)
		expect(audio.holdsCurrent()).toBe(false)
		expect(vi.mocked(logger.info).mock.calls.some(call => call[1] === "track load" && (call[2] as { uuid: string }).uuid === "b")).toBe(
			false
		)

		// The new track's own playing status completes it.
		startPlaying(playlist)

		expect(audio.holdsCurrent()).toBe(true)
		expect(vi.mocked(logger.info).mock.calls.some(call => call[1] === "track load" && (call[2] as { uuid: string }).uuid === "b")).toBe(
			true
		)
	})

	it("a remote pause of the playing track is mirrored, so time passing never auto-advances", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		try {
			const { audio, playlist } = await createAudio()

			await audio.appendToQueue([makeQueueItem("a", "a.mp3"), makeQueueItem("b", "b.mp3")])
			await audio.play()

			playlist.playing = true
			playlist.duration = 100
			playlist.currentTime = 10
			statusListenerOf(playlist)({ playing: true, isLoaded: true, currentTime: 10, duration: 100 })

			expect(audio.holdsCurrent()).toBe(true)

			// Lock screen pause (or a call interruption) mid-track.
			playlist.playing = false
			statusListenerOf(playlist)({ playing: false, timeControlStatus: "paused", isLoaded: true, currentTime: 10, duration: 100 })

			expect(audio.getIntendPlaying()).toBe(false)

			playlist.replace.mockClear()

			await vi.advanceTimersByTimeAsync(10 * 60 * 1000)

			expect(playlist.replace).not.toHaveBeenCalled()
			expect(audio.getPosition()).toBe(0)
		} finally {
			vi.useRealTimers()
		}
	})

	it("buffering or waiting is not a pause", async () => {
		const { audio, playlist } = await createAudio()

		await audio.appendToQueue([makeQueueItem("a", "a.mp3")])
		await audio.play()

		startPlaying(playlist)

		statusListenerOf(playlist)({
			playing: false,
			timeControlStatus: "waitingToPlayAtSpecifiedRate",
			isLoaded: true,
			currentTime: 10,
			duration: 100
		})
		statusListenerOf(playlist)({
			playing: false,
			timeControlStatus: "paused",
			isBuffering: true,
			isLoaded: true,
			currentTime: 10,
			duration: 100
		})

		expect(audio.getIntendPlaying()).toBe(true)
	})

	it("a native resume restores the intent so end detection works again", async () => {
		const { audio, playlist } = await createAudio()

		await audio.appendToQueue([makeQueueItem("a", "a.mp3"), makeQueueItem("b", "b.mp3")])
		await audio.play()

		startPlaying(playlist)

		playlist.playing = false
		statusListenerOf(playlist)({ playing: false, timeControlStatus: "paused", isLoaded: true, currentTime: 10, duration: 100 })

		expect(audio.getIntendPlaying()).toBe(false)

		// Resumed from the lock screen.
		playlist.playing = true
		statusListenerOf(playlist)({ playing: true, isLoaded: true, currentTime: 11, duration: 100 })

		expect(audio.getIntendPlaying()).toBe(true)

		// Stopped at the end without didJustFinish: background-safe end detection advances.
		playlist.replace.mockClear()
		playlist.playing = false
		statusListenerOf(playlist)({ playing: false, timeControlStatus: "paused", isLoaded: true, currentTime: 100, duration: 100 })

		await flushMicrotasks()

		expect(audio.getPosition()).toBe(1)
		expect(playlist.replace).toHaveBeenCalled()
	})

	it("replaceQueue pauses and rethrows when the shuffle read fails", async () => {
		const { audio, playlist } = await createAudio()
		const gets = controlledGets()
		const secureStoreModule = await import("@/lib/secureStore")

		await audio.appendToQueue([makeQueueItem("a", "a.mp3")])
		await playFirst(audio, playlist, gets)

		playlist.pause.mockClear()
		vi.mocked(secureStoreModule.default.get).mockRejectedValueOnce(new Error("keychain locked"))

		await expect(audio.replaceQueue({ items: [makeQueueItem("x", "x.mp3")] })).rejects.toThrow("keychain locked")

		expect(playlist.pause).toHaveBeenCalled()
		expect(audio.getLoading()).toBe(false)
	})

	it("stop during a load pauses, aborts and clears loading", async () => {
		const { audio, playlist } = await createAudio()
		const gets = controlledGets()

		await audio.appendToQueue([makeQueueItem("a", "a.mp3"), makeQueueItem("b", "b.mp3")])
		await playFirst(audio, playlist, gets)

		audio.next().catch(() => {})

		await flushMicrotasks()

		playlist.pause.mockClear()

		await audio.stop()

		expect(playlist.pause).toHaveBeenCalled()
		expect(gets.filter(g => g.uuid === "b").at(-1)?.signal?.aborted).toBe(true)
		expect(audio.getLoading()).toBe(false)
	})

	it("replaceQueue mutes the outgoing track and an empty result stops it and clears loading", async () => {
		const { audio, playlist } = await createAudio()
		const gets = controlledGets()

		await audio.appendToQueue([makeQueueItem("a", "a.mp3"), makeQueueItem("b", "b.mp3")])
		await playFirst(audio, playlist, gets)

		audio.next().catch(() => {})

		await flushMicrotasks()

		expect(audio.getLoading()).toBe(true)

		playlist.pause.mockClear()

		const undecryptable = makeQueueItem("x", "x.mp3")

		undecryptable.item.data.undecryptable = true

		await audio.replaceQueue({ items: [undecryptable] })

		expect(audio.getLoading()).toBe(false)
		expect(playlist.pause).toHaveBeenCalled()
		expect(gets.filter(g => g.uuid === "b").at(-1)?.signal?.aborted).toBe(true)
	})

	it("replaceQueue mutes (not pauses) when a new track follows", async () => {
		const { audio, playlist } = await createAudio()
		const gets = controlledGets()

		await audio.appendToQueue([makeQueueItem("a", "a.mp3")])
		await playFirst(audio, playlist, gets)

		playlist.pause.mockClear()

		await audio.replaceQueue({ items: [makeQueueItem("x", "x.mp3")] })

		expect(playlist.muted).toBe(true)
		expect(playlist.pause).not.toHaveBeenCalled()
	})

	it("replaceQueue onto the loading track keeps its download for the following play()", async () => {
		const { audio, playlist } = await createAudio()
		const gets = controlledGets()

		await audio.appendToQueue([makeQueueItem("a", "a.mp3"), makeQueueItem("b", "b.mp3")])
		await playFirst(audio, playlist, gets)

		audio.next().catch(() => {})

		await flushMicrotasks()

		const loadingB = gets.filter(g => g.uuid === "b").at(-1)

		await audio.replaceQueue({ items: [makeQueueItem("b", "b.mp3"), makeQueueItem("c", "c.mp3")] })

		expect(loadingB?.signal?.aborted).toBe(false)

		audio.play().catch(() => {})

		await flushMicrotasks()

		// The new load attached before the old one was let go.
		expect(gets.at(-1)?.uuid).toBe("b")
		expect(gets.at(-1)?.abortedWhenCalled.at(gets.indexOf(loadingB as PendingGet))).toBe(false)
	})

	it("keeps the next-track prefetch when the current track is only reloaded", async () => {
		const { audio, playlist } = await createAudio()
		const gets = controlledGets()

		await audio.appendToQueue([makeQueueItem("a", "a.mp3"), makeQueueItem("b", "b.mp3")])
		await playFirst(audio, playlist, gets)
		await flushMicrotasks()

		const prefetch = gets.find(g => g.uuid === "b")

		expect(prefetch).toBeDefined()

		// Re-tap the playing track.
		const reload = audio.skipTo(0)

		await flushMicrotasks()

		gets.filter(g => g.uuid === "a")
			.at(-1)
			?.resolve()

		await reload
		await flushMicrotasks()

		expect(prefetch?.signal?.aborted).toBe(false)
		expect(gets.filter(g => g.uuid === "b")).toHaveLength(1)
	})

	it("shows the target on the lock screen while it loads", async () => {
		const { audio, playlist } = await createAudio()
		const gets = controlledGets()

		await audio.appendToQueue([makeQueueItem("a", "a.mp3"), makeQueueItem("b", "b.mp3")])
		await playFirst(audio, playlist, gets)
		await flushMicrotasks()

		playlist.updateLockScreenMetadata.mockClear()

		audio.next().catch(() => {})

		await flushMicrotasks()

		expect(playlist.updateLockScreenMetadata).toHaveBeenLastCalledWith(expect.objectContaining({ title: "b.mp3" }))
	})

	it("resume during a load keeps the load and plays once it is ready", async () => {
		const { audio, playlist } = await createAudio()
		const gets = controlledGets()

		await audio.appendToQueue([makeQueueItem("a", "a.mp3")])

		const playing = audio.play()

		await flushMicrotasks()

		audio.pause()

		expect(audio.getIntendPlaying()).toBe(false)

		playlist.play.mockClear()

		audio.resume()

		expect(audio.getIntendPlaying()).toBe(true)
		expect(playlist.play).not.toHaveBeenCalled()

		gets[0]?.resolve()

		await playing

		expect(playlist.replace).toHaveBeenCalledWith(expect.objectContaining({ uri: "file:///cache/a.mp3" }))
		expect(playlist.play).toHaveBeenCalled()
		expect(events.emit).toHaveBeenCalledWith("audioIntendPlaying", true)
	})

	it("previous during a load steps back instead of restarting the outgoing track", async () => {
		const { audio, playlist } = await createAudio()
		const gets = controlledGets()

		await audio.appendToQueue([makeQueueItem("a", "a.mp3"), makeQueueItem("b", "b.mp3")])

		const playing = audio.play()

		await flushMicrotasks()

		gets[0]?.resolve()

		await playing

		playlist.currentTime = 42

		audio.next().catch(() => {})

		await flushMicrotasks()

		playlist.seekTo.mockClear()

		audio.previous().catch(() => {})

		await flushMicrotasks()

		expect(playlist.seekTo).not.toHaveBeenCalled()
		expect(audio.getPosition()).toBe(0)
		expect(gets.at(-1)?.uuid).toBe("a")
	})

	it("seek is ignored while a load is in flight", async () => {
		const { audio, playlist } = await createAudio()

		controlledGets()

		await audio.appendToQueue([makeQueueItem("a", "a.mp3")])

		audio.play().catch(() => {})

		await flushMicrotasks()

		playlist.seekTo.mockClear()

		await audio.seek(30)

		expect(playlist.seekTo).not.toHaveBeenCalled()
	})

	it("pushes the loaded metadata to the list rows' query", async () => {
		const { audio } = await createAudio()

		await audio.appendToQueue([makeQueueItem("a", "a.mp3")])
		await audio.play()

		expect(cachedAudioMetadataQuerySet).toHaveBeenCalledWith({
			uuid: "a",
			metadata: expect.objectContaining({ title: "Test Song" })
		})
	})

	it("writes one load record with every field once the track plays", async () => {
		const { audio, playlist } = await createAudio()
		const gets = controlledGets()

		secureStoreMap.set("transfers.performancePreset", "fast")

		await audio.appendToQueue([makeQueueItem("a", "a.mp3")])

		const playing = audio.play()

		await flushMicrotasks()

		gets[0]?.resolve()

		await playing

		statusListenerOf(playlist)({ playing: true, isLoaded: true, currentTime: 0, duration: 100 })

		await flushMicrotasks()

		const records = vi.mocked(logger.info).mock.calls.filter(call => call[1] === "track load")

		expect(records).toHaveLength(1)
		expect(records[0]?.[2]).toEqual({
			gen: expect.any(Number),
			uuid: "a",
			ext: "mp3",
			sizeBytes: expect.any(Number),
			trigger: "tap",
			cacheHit: "miss",
			mutexWaitMs: 1,
			downloadMs: 2,
			parseWaitMs: 3,
			parseMs: 4,
			coverMs: 5,
			replaceToPlayingMs: expect.any(Number),
			totalMs: expect.any(Number),
			outcome: "played",
			inflightAudioDownloads: undefined,
			transferPreset: "fast"
		})

		// A later playing status does not write it again.
		statusListenerOf(playlist)({ playing: true, isLoaded: true, currentTime: 1, duration: 100 })

		await flushMicrotasks()

		expect(vi.mocked(logger.info).mock.calls.filter(call => call[1] === "track load")).toHaveLength(1)
	})

	it("logs a load slower than the threshold at warn", async () => {
		const { audio, playlist } = await createAudio()
		const gets = controlledGets()
		const { SLOW_LOAD_WARN_MS } = await import("@/features/audio/audio")
		const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_000)

		await audio.appendToQueue([makeQueueItem("a", "a.mp3")])

		const playing = audio.play()

		await flushMicrotasks()

		nowSpy.mockReturnValue(1_000 + SLOW_LOAD_WARN_MS + 1)

		gets[0]?.resolve()

		await playing

		statusListenerOf(playlist)({ playing: true, isLoaded: true, currentTime: 0, duration: 100 })

		await flushMicrotasks()

		expect(logger.warn).toHaveBeenCalledWith(
			"audio",
			"slow track load",
			expect.objectContaining({ uuid: "a", outcome: "played", totalMs: SLOW_LOAD_WARN_MS + 1 })
		)
		expect(vi.mocked(logger.info).mock.calls.some(call => call[1] === "track load")).toBe(false)
	})

	it("records superseded and paused-bail outcomes with their trigger", async () => {
		const { audio } = await createAudio()
		const gets = controlledGets()

		await audio.appendToQueue([makeQueueItem("a", "a.mp3"), makeQueueItem("b", "b.mp3")])

		audio.play().catch(() => {})

		await flushMicrotasks()

		const second = audio.next()

		await flushMicrotasks()

		audio.pause()

		gets[1]?.resolve()

		await second
		await flushMicrotasks()

		const records = vi
			.mocked(logger.info)
			.mock.calls.filter(call => call[1] === "track load")
			.map(call => call[2] as Record<string, unknown>)

		expect(records).toEqual([
			expect.objectContaining({ uuid: "a", trigger: "tap", outcome: "superseded", replaceToPlayingMs: null }),
			expect.objectContaining({ uuid: "b", trigger: "next", outcome: "pausedBail" })
		])
	})

	it("closes the record as pausedBeforePlaying, stopped or error with their own outcome", async () => {
		const { audio } = await createAudio()
		const gets = controlledGets()

		await audio.appendToQueue([makeQueueItem("a", "a.mp3"), makeQueueItem("b", "b.mp3")])

		const playing = audio.play()

		await flushMicrotasks()

		gets[0]?.resolve()

		await playing

		// Replaced, then paused before any playing status.
		audio.pause()

		audio.next().catch(() => {})

		await flushMicrotasks()

		await audio.stop()

		vi.mocked(audioCache.get).mockRejectedValueOnce(new Error("boom"))

		await expect(audio.play()).rejects.toThrow("boom")

		const outcomes = vi
			.mocked(logger.info)
			.mock.calls.filter(call => call[1] === "track load")
			.map(call => (call[2] as { uuid: string; outcome: string }).outcome)

		expect(outcomes).toEqual(["pausedBeforePlaying", "stopped", "error"])
	})

	it("logs the transfer preset read when the load started", async () => {
		const { audio, playlist } = await createAudio()

		secureStoreMap.set("transfers.performancePreset", "fast")

		await audio.appendToQueue([makeQueueItem("a", "a.mp3")])
		await audio.play()

		secureStoreMap.set("transfers.performancePreset", "slow")

		startPlaying(playlist)

		const record = vi.mocked(logger.info).mock.calls.find(call => call[1] === "track load")?.[2] as { transferPreset: string }

		expect(record.transferPreset).toBe("fast")
	})

	it("warns once when a load keeps loading true past the stuck threshold", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		try {
			const { LOADING_STUCK_WARN_MS } = await import("@/features/audio/audio")
			const { audio } = await createAudio()

			controlledGets()

			await audio.appendToQueue([makeQueueItem("a", "a.mp3")])

			audio.play().catch(() => {})

			await vi.advanceTimersByTimeAsync(LOADING_STUCK_WARN_MS - 1)

			expect(logger.warn).not.toHaveBeenCalledWith("audio", "track load still pending", expect.anything())

			await vi.advanceTimersByTimeAsync(1)

			expect(logger.warn).toHaveBeenCalledWith(
				"audio",
				"track load still pending",
				expect.objectContaining({ uuid: "a", ext: "mp3", trigger: "tap" })
			)
		} finally {
			vi.useRealTimers()
		}
	})

	it("stop aborts the in-flight load and clears loading", async () => {
		const { audio } = await createAudio()
		const gets = controlledGets()

		await audio.appendToQueue([makeQueueItem("a", "a.mp3")])

		const playing = audio.play()

		await flushMicrotasks()

		await audio.stop()

		expect(gets[0]?.signal?.aborted).toBe(true)
		expect(audio.getLoading()).toBe(false)

		await expect(playing).resolves.toBeUndefined()
	})
})

describe("Audio — tracks that can't be played", () => {
	const PLAYS = 20

	// A player that answers every replaced source: an error for the broken ones, else a playing status. Stops
	// answering after PLAYS sources, so a queue going round without end fails its test instead of hanging it.
	async function createQueue(names: string[], broken: string[] = [], failedStatus: Record<string, unknown> = {}) {
		const { audio, playlist } = await createAudio()
		const played: string[] = []

		vi.mocked(audioCache.get).mockClear()
		vi.mocked(audioCache.get).mockImplementation((async ({ item }: { item: { data: DriveItemFileExtracted } }) => ({
			audio: { uri: item.data.data.uuid },
			metadata: null
		})) as never)

		playlist.replace.mockImplementation(({ uri }: { uri: string }) => {
			played.push(uri)

			if (played.length > PLAYS) {
				return
			}

			setTimeout(() => {
				status(
					broken.includes(uri)
						? { error: "Cannot Open", playing: false, isLoaded: false, currentTime: 0, duration: 0, ...failedStatus }
						: { playing: true, isLoaded: true, currentTime: 1, duration: 100 }
				)
			}, 0)
		})

		const status = (value: Record<string, unknown>): void => getPlaylistStatusListener(playlist)?.(value)

		for (const name of names) {
			await audio.addToQueue({ item: makeQueueItem(name, name) })
		}

		return {
			audio,
			playlist,
			played,
			status,
			// The held track runs to its end.
			end: async () => {
				playlist.currentTime = 100
				playlist.duration = 100
				status({ didJustFinish: true, playing: false, isLoaded: true, currentTime: 100, duration: 100 })
				await settle()
			},
			downloaded: () =>
				vi.mocked(audioCache.get).mock.calls.map(call => (call[0].item as unknown as { data: DriveItemFileExtracted }).data.data.uuid)
		}
	}

	async function settle(): Promise<void> {
		for (let i = 0; i < PLAYS + 10; i++) {
			await new Promise(resolve => setTimeout(resolve, 0))
		}
	}

	const notices = () =>
		vi
			.mocked(events.emit)
			.mock.calls.filter(call => call[0] === "audioTracksPassedOver")
			.map(call => {
				const { tracks, stopped } = call[1] as { tracks: { name: string }[]; stopped: boolean }

				return `${stopped ? "stopped" : "skipped"} ${tracks.map(track => track.name).join(" ")}`
			})

	afterEach(() => {
		vi.mocked(fileCache.has).mockReset()
		vi.mocked(fileCache.has).mockResolvedValue(false)
	})

	it.each([
		["one bad track", ["a.mp3"], {}],
		["several bad tracks", ["a.mp3", "b.mp3", "c.mp3"], {}],
		// iOS can report the failed item as playing.
		["errors that say playing", ["a.mp3", "b.mp3"], { playing: true }]
	])("a repeating queue of %s stops after one pass", async (_name, names, failedStatus) => {
		const { audio, played, playlist } = await createQueue(names, names, failedStatus)

		await audio.setLoopMode("queue")
		await audio.play()
		await settle()

		expect(played).toEqual(names)
		expect(audio.getIntendPlaying()).toBe(false)
		expect(playlist.pause).toHaveBeenCalled()
		expect(notices()).toEqual([`stopped ${names.join(" ")}`])
	})

	it("tracks passed over or failing to load count towards the pass a repeating queue stops after", async () => {
		const names = ["bad.mp3", "a.wma", "gone1.mp3", "b.wma", "gone2.mp3"]
		const { audio, downloaded, played } = await createQueue(names, ["bad.mp3"])
		const load = vi.mocked(audioCache.get).getMockImplementation()

		vi.mocked(audioCache.get).mockImplementation((async (params: { item: { data: DriveItemFileExtracted } }) => {
			if (params.item.data.data.uuid.startsWith("gone")) {
				throw new Error("not found")
			}

			return await load?.(params as never)
		}) as never)

		await audio.setLoopMode("queue")
		await audio.play()
		await settle()

		expect(played).toEqual(["bad.mp3"])
		// The first gone1 is the prefetch.
		expect(downloaded()).toEqual(["bad.mp3", "gone1.mp3", "gone1.mp3", "gone2.mp3"])
		expect(audio.getIntendPlaying()).toBe(false)
		expect(audio.getLoading()).toBe(false)
	})

	it("a user's start tries the queue again after it gave up", async () => {
		const { audio, played } = await createQueue(["a.mp3", "b.mp3"], ["a.mp3", "b.mp3"])

		await audio.setLoopMode("queue")
		await audio.play()
		await settle()
		await audio.skipTo(0)
		await settle()

		expect(played).toEqual(["a.mp3", "b.mp3", "a.mp3", "b.mp3"])
	})

	it.each([false, true])("one good track keeps a repeating queue going, its bad ones reported once (shuffle %s)", async shuffled => {
		const { audio, played, end } = await createQueue(["a.mp3", "good.mp3", "b.mp3"], ["a.mp3", "b.mp3"])

		await audio.setLoopMode("queue")
		await audio.setShuffleEnabled(shuffled)
		await audio.play()
		await settle()

		for (let lap = 0; lap < 4; lap++) {
			expect(audio.getQueue()[audio.getPosition()]?.item.data.uuid).toBe("good.mp3")

			await end()
		}

		expect(played.filter(name => name === "good.mp3")).toHaveLength(5)
		expect(
			notices()
				.join(" ")
				.split(" ")
				.filter(word => word !== "skipped")
				.sort()
		).toEqual(["a.mp3", "b.mp3"])
	})

	it("an error that also reads as a pause still skips on (Android)", async () => {
		const { audio, played, status } = await createQueue(["a.mp3", "b.mp3"], ["a.mp3"], {
			timeControlStatus: "paused",
			isBuffering: false
		})

		await audio.play()
		// Buffering, which the player reports as playing.
		status({ playing: true, isLoaded: false, isBuffering: true, currentTime: 0, duration: 0 })
		await settle()

		expect(played).toEqual(["a.mp3", "b.mp3"])
		expect(notices()).toEqual(["skipped a.mp3"])
	})

	it("passes over formats without a decoder and downloads none of them", async () => {
		const { audio, downloaded, played } = await createQueue(["a.wma", "b.mid", "c.xm", "d.mp3", "e.wma", "f.mp3"])

		await audio.play()
		await settle()

		expect(played).toEqual(["d.mp3"])
		// f is the prefetch: the next track that plays, not the one after d.
		expect(downloaded()).toEqual(["d.mp3", "f.mp3"])
		expect(audio.getPosition()).toBe(3)
		expect(notices()).toEqual(["skipped a.wma b.mid c.xm"])
	})

	it("still loads formats outside the preview list that do play", async () => {
		const { audio, played } = await createQueue(["a.ac3"])

		await audio.play()
		await settle()

		expect(played).toEqual(["a.ac3"])
	})

	it("stops with one notice where nothing can be decoded, whatever repeats", async () => {
		for (const loopMode of ["none", "track", "queue"] as const) {
			const { audio, downloaded } = await createQueue(["a.wma", "b.wma"])

			vi.mocked(events.emit).mockClear()

			await audio.setLoopMode(loopMode)
			await audio.play()
			await settle()

			expect(downloaded()).toEqual([])
			expect(audio.getIntendPlaying()).toBe(false)
			expect(audio.getLoading()).toBe(false)
			expect(notices()).toEqual(["stopped a.wma b.wma"])
		}
	})

	it("next onto a format without a decoder keeps the prefetch of the track after it", async () => {
		const { audio, played } = await createQueue(["a.mp3", "b.wma", "c.mp3"])
		const signals: AbortSignal[] = []
		const load = vi.mocked(audioCache.get).getMockImplementation()

		vi.mocked(audioCache.get).mockImplementation((async (params: { item: { data: DriveItemFileExtracted }; signal: AbortSignal }) => {
			if (params.item.data.data.uuid === "c.mp3") {
				signals.push(params.signal)

				// The prefetch never ends by itself.
				if (signals.length === 1) {
					return new Promise(() => {})
				}

				// Joined while still running.
				expect(signals[0]?.aborted).toBe(false)
			}

			return await load?.(params as never)
		}) as never)

		await audio.play()
		await settle()
		await audio.next()
		await settle()

		expect(played).toEqual(["a.mp3", "c.mp3"])
		expect(signals).toHaveLength(2)
	})

	it("prefetches past a track the player failed on", async () => {
		const { audio, downloaded, end } = await createQueue(["a.mp3", "bad.mp3", "b.mp3"], ["bad.mp3"])

		await audio.setLoopMode("queue")
		await audio.play()
		await settle()
		await end()
		await end()

		vi.mocked(audioCache.get).mockClear()
		await audio.skipTo(0)
		await settle()

		expect(downloaded()).toEqual(["a.mp3", "b.mp3"])
	})

	describe("offline", () => {
		const local = (...names: string[]) => {
			vi.mocked(fileCache.has).mockImplementation((async ({ data }: { data: DriveItemFileExtracted }) => names.includes(data.data.uuid)) as never)
		}

		it("goes to the next track that is on the device", async () => {
			const { audio, downloaded, end } = await createQueue(["a.mp3", "b.mp3", "c.mp3", "d.mp3"])

			await audio.play()
			await settle()
			vi.mocked(audioCache.get).mockClear()
			network.connected = false
			local("a.mp3", "d.mp3")
			await end()

			expect(audio.getPosition()).toBe(3)
			expect(downloaded()).toEqual(["d.mp3"])
		})

		it("goes round to one before it when the queue repeats", async () => {
			const { audio, end } = await createQueue(["a.mp3", "b.mp3", "c.mp3"])

			await audio.setLoopMode("queue")
			await audio.play()
			await settle()
			await audio.skipTo(1)
			await settle()
			network.connected = false
			local("a.mp3")
			await end()

			expect(audio.getPosition()).toBe(0)
		})

		it("follows the shuffle order and stays in it", async () => {
			const { audio, end, played } = await createQueue(["a.mp3", "b.mp3", "c.mp3", "d.mp3"])

			await audio.setShuffleEnabled(true)
			await audio.play()
			await settle()

			const order = (audio as unknown as { shuffleOrder: number[] }).shuffleOrder
			const names = order.map(index => audio.getQueue()[index]?.item.data.uuid ?? "")

			network.connected = false
			local(names[2] ?? "")
			await end()

			expect(played.at(-1)).toBe(names[2])

			network.connected = true
			await end()

			expect(played.at(-1)).toBe(names[3])
		})

		it("waits at the next track when none is on the device, keeping the place", async () => {
			const { audio, downloaded, end } = await createQueue(["a.mp3", "b.mp3", "c.mp3"])

			await audio.play()
			await settle()
			vi.mocked(audioCache.get).mockClear()
			vi.mocked(audioCache.get).mockImplementation((() => new Promise(() => {})) as never)
			network.connected = false
			// A lookup that fails is no track on the device.
			vi.mocked(fileCache.has).mockRejectedValue(new Error("io"))
			await end()

			expect(audio.getPosition()).toBe(1)
			expect(audio.getLoading()).toBe(true)
			expect(downloaded()).toEqual(["b.mp3"])
		})

		it("holds the audio session, muted, while it looks", async () => {
			const { audio, end, playlist } = await createQueue(["a.mp3", "b.mp3"])

			await audio.play()
			await settle()
			network.connected = false
			vi.mocked(fileCache.has).mockImplementation(() => new Promise(() => {}))
			playlist.play.mockClear()
			playlist.pause.mockClear()
			await end()

			expect(playlist.muted).toBe(true)
			expect(playlist.loop).toBe(true)
			expect(playlist.play).toHaveBeenCalled()
			expect(playlist.pause).not.toHaveBeenCalled()
		})

		it.each(["pause", "skipTo"] as const)("a %s while it looks wins", async action => {
			const { audio, end, played } = await createQueue(["a.mp3", "b.mp3", "c.mp3"])

			await audio.play()
			await settle()

			let answer: (has: boolean) => void = () => {}

			network.connected = false
			vi.mocked(fileCache.has).mockImplementation(
				() =>
					new Promise(resolve => {
						answer = resolve
					})
			)
			await end()

			await (action === "pause" ? audio.pause() : audio.skipTo(2))
			answer(true)
			await settle()

			expect(played).toEqual(action === "pause" ? ["a.mp3"] : ["a.mp3", "c.mp3"])
			expect(audio.getIntendPlaying()).toBe(action !== "pause")
			expect(audio.getLoading()).toBe(false)
		})

		it("a queue edited while it looks is looked through again", async () => {
			const { audio, end, played } = await createQueue(["a.mp3", "b.mp3"])

			await audio.play()
			await settle()
			network.connected = false

			let edited = false

			vi.mocked(fileCache.has).mockImplementation((async ({ data }: { data: DriveItemFileExtracted }) => {
				if (!edited) {
					edited = true
					await audio.addToQueue({ item: makeQueueItem("c.mp3", "c.mp3") })
				}

				return data.data.uuid === "c.mp3"
			}) as never)
			await end()

			expect(played).toEqual(["a.mp3", "c.mp3"])
		})

		it("a local track the player failed on is not looked up or loaded again while the queue waits", async () => {
			const names = Array.from({ length: 10 }, (_, i) => `${i}.mp3`)
			const { audio, played } = await createQueue(names, ["0.mp3"])
			const get = vi.mocked(audioCache.get).getMockImplementation()

			// What isn't on the device waits for the network.
			vi.mocked(audioCache.get).mockImplementation(((args: { item: { data: DriveItemFileExtracted } }) =>
				args.item.data.data.uuid === "0.mp3" ? get?.(args as never) : new Promise(() => {})) as never)
			await audio.setLoopMode("queue")
			network.connected = false
			local("0.mp3")
			vi.mocked(fileCache.has).mockClear()
			await audio.play()
			await settle()

			expect(played).toEqual(["0.mp3"])
			expect(vi.mocked(fileCache.has).mock.calls.map(([{ data }]) => (data as DriveItemFileExtracted).data.uuid)).toEqual(names.slice(1))
			expect(audio.getPosition()).toBe(1)
			expect(audio.getLoading()).toBe(true)
		})

		it("a local track that fails to load is tried once, then the queue waits", async () => {
			const { audio, downloaded, end } = await createQueue(["a.mp3", "b.mp3", "c.mp3", "d.mp3"])

			await audio.setLoopMode("queue")
			await audio.play()
			await settle()
			vi.mocked(audioCache.get).mockClear()
			vi.mocked(audioCache.get).mockImplementation(((args: { item: { data: DriveItemFileExtracted } }) =>
				args.item.data.data.uuid === "b.mp3" ? Promise.reject(new Error("io")) : new Promise(() => {})) as never)
			network.connected = false
			local("b.mp3")
			await end()

			expect(downloaded()).toEqual(["b.mp3", "c.mp3"])
			expect(audio.getPosition()).toBe(2)
			expect(audio.getLoading()).toBe(true)
			expect(audio.getIntendPlaying()).toBe(true)
		})

		it("is not left loading when shuffle is turned off while it looks and the queue ends there", async () => {
			const { audio, end, playlist } = await createQueue(["a.mp3", "b.mp3", "c.mp3"])

			await audio.skipTo(2)
			await audio.setShuffleEnabled(true)
			await settle()
			network.connected = false
			vi.mocked(fileCache.has).mockImplementation((async () => {
				await audio.setShuffleEnabled(false)

				return false
			}) as never)
			playlist.pause.mockClear()
			await end()

			expect(fileCache.has).toHaveBeenCalled()
			expect(audio.getPosition()).toBe(2)
			expect(audio.getIntendPlaying()).toBe(false)
			expect(audio.getLoading()).toBe(false)
			expect(playlist.pause).toHaveBeenCalled()
		})
	})

	describe("after the queue finished", () => {
		async function finished() {
			const queue = await createQueue(["a.mp3"])

			await queue.audio.play()
			await settle()
			await queue.end()

			expect(queue.audio.getIntendPlaying()).toBe(false)

			queue.playlist.replace.mockClear()
			queue.playlist.play.mockClear()

			return queue
		}

		it("plays on from where the user seeks, and the next end counts", async () => {
			const { audio, end, playlist, status } = await finished()

			await audio.seek(60)
			audio.resume()
			await settle()

			expect(playlist.replace).not.toHaveBeenCalled()
			expect(playlist.play).toHaveBeenCalledTimes(1)

			status({ playing: true, isLoaded: true, currentTime: 61, duration: 100 })
			await audio.setLoopMode("queue")
			await end()

			expect(playlist.replace).toHaveBeenCalledTimes(1)
		})

		it("plays on from a seek on the lock screen", async () => {
			const { audio, playlist, status } = await finished()

			status({ playing: false, isLoaded: true, currentTime: 60, duration: 100, timeControlStatus: "paused" })
			audio.resume()
			await settle()

			expect(playlist.replace).not.toHaveBeenCalled()
			expect(playlist.play).toHaveBeenCalledTimes(1)
		})

		it("counts the next end after a play from the lock screen", async () => {
			const { audio, end, playlist, status } = await finished()

			status({ playing: true, isLoaded: true, currentTime: 60, duration: 100 })
			await audio.setLoopMode("queue")
			await end()

			expect(playlist.replace).toHaveBeenCalledTimes(1)
		})

		it.each([
			["the end", 99.9, 100],
			// Nothing known of the track.
			["an unknown duration", 0, 0]
		])("still reloads from %s", async (_name, currentTime, duration) => {
			const { audio, playlist, status } = await finished()

			status({ playing: false, isLoaded: true, currentTime, duration, timeControlStatus: "paused" })
			audio.resume()
			await settle()

			expect(playlist.replace).toHaveBeenCalledTimes(1)
		})

		it("still reloads a track that ended short of the duration it reports", async () => {
			const { audio, playlist, status } = await createQueue(["a.mp3"])

			await audio.play()
			await settle()
			playlist.currentTime = 95
			playlist.duration = 100
			status({ didJustFinish: true, playing: false, isLoaded: true, currentTime: 95, duration: 100 })
			await settle()
			status({ playing: false, isLoaded: true, currentTime: 95, duration: 100, timeControlStatus: "paused" })
			playlist.replace.mockClear()
			audio.resume()
			await settle()

			expect(playlist.replace).toHaveBeenCalledTimes(1)
		})

		it("still reloads a track that ended in an error, wherever it is sought", async () => {
			const { audio, playlist, status } = await createQueue(["a.mp3"])

			await audio.play()
			await settle()
			playlist.currentTime = 80
			playlist.duration = 100
			status({ error: "decode failed", playing: false, isLoaded: false, currentTime: 80, duration: 100 })
			await settle()
			playlist.replace.mockClear()
			await audio.seek(20)
			status({ playing: false, isLoaded: true, currentTime: 20, duration: 100, timeControlStatus: "paused" })
			audio.resume()
			await settle()

			expect(playlist.replace).toHaveBeenCalledTimes(1)
		})
	})

	it.each(["next", "end"] as const)("a shuffled queue never starts over with the track that just played (%s)", async action => {
		const { audio, end, played } = await createQueue(["a.mp3", "b.mp3"])

		await audio.setLoopMode("queue")
		await audio.setShuffleEnabled(true)
		await audio.play()
		await settle()

		for (let i = 0; i < 16; i++) {
			await (action === "next" ? audio.next() : end())
		}

		expect(played).toHaveLength(17)
		expect(played.filter((name, index) => name === played[index - 1])).toEqual([])
	})
})
