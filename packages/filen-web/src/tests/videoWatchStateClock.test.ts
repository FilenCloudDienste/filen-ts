import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { WATCH_STATE_FILE_NAME, itemKey } from "@filen/shared/videos"
import type { File as SdkFile } from "@filen/sdk-rs"

// The real accessor reads `window` at import, which the node environment has none of; the session store imports it.
vi.mock("@/lib/desktop", () => ({ desktopBridge: () => undefined }))

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: vi.fn(),
	kvSetJson: vi.fn(),
	kvKeys: vi.fn(),
	kvEntriesJson: vi.fn(),
	kvDelete: vi.fn(),
	kvDeletePrefix: vi.fn()
}))
vi.mock("@/queries/account", () => ({ accountQueryGet: () => undefined }))

import { WatchStateEngine, type WatchItem } from "@/features/videos/lib/watchState"
import { META_KV_KEY, emptyWatchMeta, type WatchMeta } from "@/features/videos/lib/watchState.logic"
import { memoryKv } from "@/tests/support/memoryKv"
import { driveEvent, driveFile, hexUuid } from "@/tests/support/videoDrive"

const ACCOUNT = hexUuid()
const VIDEOS_DIR = hexUuid()
const T0 = 1_800_000_000_000
const AHEAD = T0 + 30 * 86_400_000

let engine: WatchStateEngine
let uploads: number
let hide: () => void
let peer: Pick<BroadcastChannel, "onmessage" | "postMessage" | "close">

// A page opened with the meta row a clock that ran ahead left behind.
function openWith(meta: Partial<WatchMeta>): void {
	const { kv, rows } = memoryKv()
	let head: SdkFile | undefined

	rows.set(META_KV_KEY, { ...emptyWatchMeta(ACCOUNT), gc: T0, ...meta })
	uploads = 0
	peer = { onmessage: null, postMessage: () => undefined, close: () => undefined }
	engine = new WatchStateEngine({
		kv: { ...kv, kvDeletePrefix: () => Promise.resolve() },
		sdk: {
			account: () => Promise.resolve(ACCOUNT),
			videosDir: () => Promise.resolve(VIDEOS_DIR),
			findVideosDir: () => Promise.resolve(VIDEOS_DIR),
			knownVideosDir: () => VIDEOS_DIR,
			noteSystemFile: () => undefined,
			getFileByStableUuid: () => Promise.resolve(head),
			listDirectory: () => Promise.resolve(head === undefined ? [] : [head]),
			download: () => Promise.reject(new Error("unused")),
			upload: ({ bytes }) => {
				uploads++
				head = driveFile(VIDEOS_DIR, WATCH_STATE_FILE_NAME, { size: bytes.length, timestamp: Date.now() })

				return Promise.resolve(head)
			},
			cancel: () => undefined,
			listVersions: () => Promise.resolve([]),
			deleteVersion: () => Promise.resolve()
		},
		host: {
			versioningEnabled: () => false,
			storage: () => null,
			random: () => 0,
			signOutPending: () => false,
			attach: ({ hidden }) => {
				hide = hidden

				return () => undefined
			},
			channel: () => peer as BroadcastChannel
		}
	})
}

async function advance(ms: number): Promise<void> {
	await vi.advanceTimersByTimeAsync(ms)

	for (let round = 0; round < 3; round++) {
		await new Promise(resolve => {
			setImmediate(resolve)
		})
		await engine.idle()
	}
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
	vi.setSystemTime(T0)
})

afterEach(async () => {
	engine.hold()
	await advance(0)
	vi.useRealTimers()
})

function movie(): WatchItem {
	return { stableUuid: hexUuid(), uuid: hexUuid(), size: 1_000, itemClass: "movie" }
}

describe("watch-state uploads after the clock was set back", () => {
	it("uploads a mark whatever upload times and backoff were stored", async () => {
		openWith({ up: [AHEAD], bo: 30_000, bu: AHEAD })
		await engine.markWatched({ stableUuids: [hexUuid()] })
		await advance(2_000)

		expect(uploads).toBe(1)
	})

	it("uploads on pause", async () => {
		openWith({ up: [AHEAD] })

		const item = movie()

		await engine.open()
		engine.reportProgress({ item, pos: 1_000, dur: 6_000, playing: true })
		await advance(20_000)
		engine.reportProgress({ item, pos: 1_040, dur: 6_000, playing: false })
		await advance(0)

		expect(uploads).toBe(1)
	})
})

describe("watch state in a page open while the clock is set back", () => {
	it("still saves the position when the page goes away", async () => {
		openWith({})

		const item = movie()

		await engine.open()
		vi.setSystemTime(AHEAD)
		engine.reportProgress({ item, pos: 1_000, dur: 6_000, playing: true })
		hide()
		await advance(0)
		vi.setSystemTime(T0)
		engine.reportProgress({ item, pos: 1_040, dur: 6_000, playing: true })
		engine.reportProgress({ item, pos: 1_045, dur: 6_000, playing: true })
		hide()
		await advance(0)

		expect(engine.getSnapshot().doc.items[itemKey(item.stableUuid)]?.p?.pos).toBe(1_045)
	})

	it("stops holding saves for a tab that never reported back", async () => {
		openWith({})
		await engine.markWatched({ stableUuids: [hexUuid()] })
		await advance(2_000)
		vi.setSystemTime(AHEAD)
		peer.onmessage?.call(peer as BroadcastChannel, new MessageEvent("message", { data: { type: "flushing", a: ACCOUNT } }))
		vi.setSystemTime(T0 + 60_000)
		engine.handleDriveEvent(driveEvent(1n, { type: "fileNew", file: driveFile(VIDEOS_DIR, WATCH_STATE_FILE_NAME) }))

		expect(engine.getSnapshot().unsynced).toBe(true)
	})
})
