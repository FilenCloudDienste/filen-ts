import { vi, describe, it, expect, beforeEach } from "vitest"

vi.mock("expo-crypto", async () => await import("@/tests/mocks/expoCrypto"))

vi.mock("@filen/sdk-rs", async () => await import("@/tests/mocks/sdkRs"))

vi.mock("@/lib/auth", () => ({
	default: {
		getSdkClients: vi.fn()
	}
}))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

vi.mock("@/lib/signals", () => ({
	toSignalOpts: (signal?: AbortSignal) => (signal ? { signal } : undefined),
	wrapAbortSignalForSdk: vi.fn(s => s),
	disposeSdkAbortSignal: vi.fn()
}))

vi.mock("@/features/offline/offline", () => ({
	default: {
		getLocalFile: vi.fn().mockResolvedValue(null)
	}
}))

vi.mock("music-metadata", () => ({
	parseWebStream: vi.fn()
}))

vi.mock("expo-image", () => ({
	Image: {}
}))

vi.mock("@/constants", async () => await import("@/tests/mocks/constants"))

import { fs, File } from "@/tests/mocks/expoFileSystem"
import { serialize, deserialize } from "@/lib/serializer"
import { GC_AGE_MS } from "@/lib/cacheGc"
import auth from "@/lib/auth"
import offline from "@/features/offline/offline"
import fileCache from "@/lib/fileCache"
import audioCache, { type Metadata } from "@/features/audio/audioCache"
import { driveFileItem, wrapDrive } from "@/tests/fixtures/driveItems"
import type { CacheItem } from "@/types"

const AUDIO_BASE_DIR = "file:///shared/group.io.filen.app/audioCache/v2"
const FILE_CACHE_BASE_DIR = "file:///shared/group.io.filen.app/fileCache/v1"
const HOUR_MS = 60 * 60 * 1000

type AgedTrack = {
	item: CacheItem
	audioUri: string
	coverUri: string
	sidecarUri: string
}

function encode(value: unknown): Uint8Array {
	return new Uint8Array(new TextEncoder().encode(serialize(value)))
}

function writeAgedTrack(uuid: string): AgedTrack {
	const item = wrapDrive(driveFileItem("file", uuid, "song.mp3", "audio/mpeg"))
	const cachedAt = Date.now() - 25 * HOUR_MS
	const audioUri = `${FILE_CACHE_BASE_DIR}/${uuid}/${uuid}.mp3`
	const coverUri = `${AUDIO_BASE_DIR}/${uuid}.jpg`
	const sidecarUri = `${AUDIO_BASE_DIR}/${uuid}.filenmeta`

	fs.set(FILE_CACHE_BASE_DIR, "dir")
	fs.set(AUDIO_BASE_DIR, "dir")
	fs.set(`${FILE_CACHE_BASE_DIR}/${uuid}`, "dir")
	fs.set(audioUri, new Uint8Array([1, 2, 3]))
	fs.set(`${FILE_CACHE_BASE_DIR}/${uuid}/${uuid}.filenmeta`, encode({ ...item, cachedAt }))
	fs.set(coverUri, new Uint8Array([4, 5, 6]))
	fs.set(sidecarUri, encode({ title: "Song", artist: "Artist", pictureUri: coverUri, cachedAt } satisfies Metadata))

	return { item, audioUri, coverUri, sidecarUri }
}

// An explicit age, since the caches are singletons here: a default pass could be skipped as idle after an earlier test.
async function gcBoth(): Promise<void> {
	await Promise.all([audioCache.gc(GC_AGE_MS), fileCache.gc(GC_AGE_MS)])
}

beforeEach(() => {
	fs.clear()
	vi.clearAllMocks()
})

describe("a loaded track outlives the TTL of its first download", () => {
	it("keeps the audio, tags and cover of a track that was loaded, deletes one that was not", async () => {
		const loaded = writeAgedTrack("loaded")
		const unused = writeAgedTrack("unused")

		const { audio, metadata, stats } = await audioCache.get({ item: loaded.item })

		await gcBoth()

		expect(audio.uri).toBe(loaded.audioUri)
		expect(metadata?.title).toBe("Song")
		expect(stats.cacheHit).toBe("fileCache")
		expect(auth.getSdkClients).not.toHaveBeenCalled()

		for (const uri of [loaded.audioUri, loaded.coverUri, loaded.sidecarUri]) {
			expect(fs.has(uri)).toBe(true)
		}

		for (const uri of [unused.audioUri, unused.coverUri, unused.sidecarUri]) {
			expect(fs.has(uri)).toBe(false)
		}
	})

	it("keeps the tags and cover of a track played from the offline store", async () => {
		const track = writeAgedTrack("offline")
		const offlineUri = "file:///shared/offline/offline.mp3"

		fs.delete(track.audioUri)
		fs.set(offlineUri, new Uint8Array([1, 2, 3]))
		vi.mocked(offline.getLocalFile).mockResolvedValueOnce(new File(offlineUri) as never)

		const { metadata, stats } = await audioCache.get({ item: track.item })

		await gcBoth()

		expect(stats.cacheHit).toBe("offline")
		expect(metadata?.title).toBe("Song")
		expect(fs.has(track.coverUri)).toBe(true)
		expect(fs.has(track.sidecarUri)).toBe(true)
	})

	it("lets a sidecar whose cover is gone expire, so the next load parses the cover again", async () => {
		const track = writeAgedTrack("coverless")

		fs.delete(track.coverUri)

		await audioCache.get({ item: track.item })
		await gcBoth()

		expect(fs.has(track.audioUri)).toBe(true)
		expect(fs.has(track.sidecarUri)).toBe(false)
	})

	it("serves the hit and keeps the sidecar when neither refresh can be written", async () => {
		const track = writeAgedTrack("full-disk")
		const before = deserialize(new TextDecoder().decode(fs.get(track.sidecarUri) as Uint8Array))
		const writeSpy = vi.spyOn(File.prototype, "writeSync").mockImplementation(() => {
			throw new Error("ENOSPC")
		})

		try {
			const { audio, metadata } = await audioCache.get({ item: track.item })

			expect(writeSpy).toHaveBeenCalledTimes(2)
			expect(audio.uri).toBe(track.audioUri)
			expect(metadata?.title).toBe("Song")
		} finally {
			writeSpy.mockRestore()
		}

		expect(deserialize(new TextDecoder().decode(fs.get(track.sidecarUri) as Uint8Array))).toEqual(before)
	})

	it("downloads again when a gc deletes the bytes while the hit is being served", async () => {
		const track = writeAgedTrack("raced")
		const downloadFileToPath = vi.fn(async (_file: unknown, path: string) => {
			fs.set(`file://${path}`, new Uint8Array([7]))
		})

		vi.mocked(auth.getSdkClients).mockResolvedValue({ authedSdkClient: { downloadFileToPath } } as never)

		const originalTouch = fileCache.touch.bind(fileCache)
		const touchSpy = vi.spyOn(fileCache, "touch").mockImplementationOnce(async item => {
			await fileCache.gc(GC_AGE_MS)
			await originalTouch(item)
		})

		try {
			const { audio, metadata, stats } = await audioCache.get({ item: track.item })

			expect(downloadFileToPath).toHaveBeenCalledTimes(1)
			expect(audio.exists).toBe(true)
			expect(metadata?.title).toBe("Song")
			expect(stats.cacheHit).toBe("miss")
		} finally {
			touchSpy.mockRestore()
		}
	})
})
