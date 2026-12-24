// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { type } from "arktype"
import type { AnyFile, File as SdkFile } from "@filen/sdk-rs"
import { testUuid } from "@/tests/support/uuid"

// A sign-out in another tab wipes the storage the tabs share, then has this one reload. Whatever this page writes in
// between would outlive the account.
const { rows, reads, sdkApi, remux } = vi.hoisted(() => ({
	rows: new Map<string, unknown>(),
	reads: { before: (): Promise<void> => Promise.resolve() },
	sdkApi: {
		storeThumbnail: vi.fn<(uuid: string, bytes: Uint8Array) => Promise<void>>(() => Promise.resolve()),
		copyThumbnails: vi.fn(() => Promise.resolve()),
		holdThumbnailWrites: vi.fn(() => Promise.resolve())
	},
	remux: { analyzeEdges: vi.fn() }
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi }))
vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: async (key: string) => {
		await reads.before()

		return rows.get(key) ?? null
	},
	kvSetJson: (key: string, value: unknown) => {
		rows.set(key, value)

		return Promise.resolve()
	},
	kvEntriesJson: () => Promise.resolve([]),
	kvKeys: () => Promise.resolve([]),
	kvDelete: () => Promise.resolve()
}))
vi.mock("@/features/drive/lib/thumbCache", () => ({ readThumbnailBlob: () => Promise.resolve(null), deleteThumbnail: vi.fn() }))
vi.mock("@/lib/media/remuxClient", () => ({
	holdRemuxWorker: () => Promise.resolve({ remote: remux, dead: new Promise<never>(() => undefined), release: () => undefined })
}))
vi.mock("@/lib/media/playback/sources", () => ({
	analysisRemuxSource: () => ({ openPort: () => Promise.resolve(new MessageChannel().port1), close: () => undefined })
}))

const PENDING_KEY = "filen.signOutPending"
const HOUR = 3_600

// The flag as another tab sets it: localStorage is shared, and only the other tabs hear the change.
function signOutElsewhere(): void {
	localStorage.setItem(PENDING_KEY, "1")
	window.dispatchEvent(new StorageEvent("storage", { key: PENDING_KEY, newValue: "1" }))
}

// The wipes are done there: the flag is cleared before the tabs are told to reload.
function wipesLandedElsewhere(): void {
	localStorage.removeItem(PENDING_KEY)
	window.dispatchEvent(new StorageEvent("storage", { key: PENDING_KEY, newValue: null }))
}

// A page of its own per test: a held page stays held until it reloads.
async function page() {
	vi.resetModules()

	const signOut = await import("@/lib/signOutPending")
	const tags = await import("@/features/audio/store/useTrackTagsStore")
	const edges = await import("@/features/audio/lib/trackEdges")
	const resume = await import("@/lib/media/videoResume")
	const thumbnails = await import("@/features/drive/lib/thumbnails")
	const { RecordStore } = await import("@/features/videos/lib/recordStore.logic")
	const { narrowItem } = await import("@/features/drive/lib/item")
	const kv = await import("@/lib/storage/adapter")
	const records = new RecordStore({
		prefix: "record.",
		schema: type({ at: "number" }),
		maxRecords: 10,
		memoryRecords: 10,
		writesPerSweep: 10,
		scope: "test",
		kv
	})

	// One write of each kind, and the thumbnail's url.
	const write = async (id: string): Promise<string | null> => {
		tags.putTrackTags(id, { title: "Title", artist: null, album: null, durationSec: 10, cover: false, parsed: true, at: 1 })
		resume.recordVideoResume({ stableUuid: id, uuid: id, size: 1_000 }, HOUR / 2, HOUR, false)
		records.put(id, { at: 1 })
		await edges.trackEdges.get(
			{ uuid: id, name: `${id}.mp3`, mime: "audio/mpeg", contentType: "audio/mpeg", file: { size: 1_000n } as unknown as AnyFile },
			"direct",
			new AbortController().signal
		)
		thumbnails.registerThumbGenerator("sdk", () => Promise.resolve({ type: "bytes", bytes: new Uint8Array([1, 2, 3]) }))

		const url = await thumbnails.getThumbnailUrl(
			narrowItem({
				uuid: testUuid(id),
				stableUUID: undefined,
				parent: testUuid("parent"),
				size: 1_024n,
				favorited: false,
				region: "de-1",
				bucket: "filen-1",
				timestamp: 1n,
				chunks: 1n,
				canMakeThumbnail: true,
				meta: { type: "decoded", data: { name: "photo.jpg", mime: "image/jpeg", modified: 1n, key: "k", size: 1_024n } }
			} as unknown as SdkFile)
		)

		thumbnails.reuseCopiedThumbnails([{ from: testUuid("source"), to: testUuid(`${id}-copy`) }])
		await new Promise(resolve => setTimeout(resolve, 0))

		return url
	}

	return { signOut, tags, write }
}

beforeEach(() => {
	rows.clear()
	reads.before = () => Promise.resolve()
	localStorage.clear()
	URL.createObjectURL = vi.fn(() => "blob:thumbnail")
	URL.revokeObjectURL = vi.fn()
	remux.analyzeEdges.mockResolvedValue({
		status: "ok",
		durationSec: 200,
		inStartMs: 1450,
		outEndFromEndMs: 2950,
		fadeOutFromEndMs: 11_000,
		boundary: { headDb: -70, tailDb: -80 }
	})
})

afterEach(() => {
	localStorage.clear()
})

describe("a page's writes around a sign-out", () => {
	it("land while no sign-out runs", async () => {
		const { write } = await page()

		await expect(write("a")).resolves.toBe("blob:thumbnail")

		expect([...rows.keys()].sort()).toEqual(["audio.v1.edges.a", "audio.v1.tags.a", "media.videoResume.v1", "record.a"])
		expect(sdkApi.storeThumbnail).toHaveBeenCalledOnce()
		expect(sdkApi.copyThumbnails).toHaveBeenCalledOnce()
		expect(sdkApi.holdThumbnailWrites).not.toHaveBeenCalled()
	})

	it("stop for good once another tab signs out, the first write coming only after the flag is cleared", async () => {
		const { tags, write } = await page()

		signOutElsewhere()
		wipesLandedElsewhere()

		// The page still shows what it holds.
		await expect(write("a")).resolves.toBe("blob:thumbnail")
		expect(tags.getTrackTags("a")).toBeDefined()

		expect([...rows.keys()]).toEqual([])
		expect(sdkApi.storeThumbnail).not.toHaveBeenCalled()
		expect(sdkApi.copyThumbnails).not.toHaveBeenCalled()
		// The worker stores audio covers itself.
		expect(sdkApi.holdThumbnailWrites).toHaveBeenCalled()
	})

	it("stop for good at a write that finds the flag set, its event missed", async () => {
		const { write } = await page()

		localStorage.setItem(PENDING_KEY, "1")
		await write("a")
		localStorage.removeItem(PENDING_KEY)
		await write("b")

		expect([...rows.keys()]).toEqual([])
		expect(sdkApi.storeThumbnail).not.toHaveBeenCalled()
		expect(sdkApi.holdThumbnailWrites).toHaveBeenCalled()
	})

	it("stop for a video's resume position whose list was being read as another tab signed out", async () => {
		await page()

		const { loadVideoResume, recordVideoResume } = await import("@/lib/media/videoResume")

		await loadVideoResume()

		let answer = (): void => undefined

		reads.before = () =>
			new Promise(resolve => {
				answer = resolve
			})
		recordVideoResume({ stableUuid: "a", uuid: "a", size: 1_000 }, HOUR / 2, HOUR, false)
		await new Promise(resolve => setTimeout(resolve, 0))
		signOutElsewhere()
		wipesLandedElsewhere()
		answer()
		await new Promise(resolve => setTimeout(resolve, 0))

		expect([...rows.keys()]).toEqual([])
	})

	it("go on in a page that opened with the flag set, once its boot cleared it", async () => {
		localStorage.setItem(PENDING_KEY, "1")

		const { write } = await page()

		localStorage.removeItem(PENDING_KEY)
		await write("a")

		expect(rows.size).toBe(4)
	})

	it("stop for playlists and their track checks too", async () => {
		const writePlaylist = async (): Promise<void> => {
			const records = await import("@/features/audio/lib/playlistRecords")
			const listed = new Map([["f", { uuid: "p", name: "Mix", created: 1, updated: 1, files: [] }]])

			records.storePlaylistFiles(listed)
			records.notePlaylistTracksChecked("p")
			records.storePlaylistChecks(listed)
		}

		await page()
		await writePlaylist()
		expect([...rows.keys()].sort()).toEqual(["audio.v1.playlists.checks", "audio.v1.playlists.file.f"])

		rows.clear()
		await page()
		signOutElsewhere()
		wipesLandedElsewhere()
		await writePlaylist()
		expect([...rows.keys()]).toEqual([])
	})

	it("tell each listener once", async () => {
		const { signOut } = await page()
		const listener = vi.fn()
		const removed = vi.fn()

		signOut.onSignOutWritesHeld(listener)
		signOut.onSignOutWritesHeld(removed)()
		signOut.holdSignOutWrites()
		signOutElsewhere()

		expect(signOut.signOutWritesHeld()).toBe(true)
		expect(listener).toHaveBeenCalledOnce()
		expect(removed).not.toHaveBeenCalled()
	})
})
