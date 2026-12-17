import { beforeEach, describe, expect, it, vi } from "vitest"
import { clearPreviewCache, keepDisplayBitmap, previewCacheEpoch, takeDisplayBitmap } from "@/features/preview/lib/previewCache"

// The display bitmaps kept for revisits: at most three, within two display frames' pixels, each closed as it is dropped.

// Each fake's close spy, by the fake.
const closes = new WeakMap<ImageBitmap, ReturnType<typeof vi.fn>>()

function bitmap(width = 100, height = 100): ImageBitmap {
	const close = vi.fn()
	const fake = { width, height, close }

	closes.set(fake, close)

	return fake
}

function closeOf(fake: ImageBitmap | undefined): ReturnType<typeof vi.fn> | undefined {
	return fake === undefined ? undefined : closes.get(fake)
}

function keep(uuid: string, kept: ImageBitmap): void {
	keepDisplayBitmap("scope", uuid, "heic:4096", kept, previewCacheEpoch())
}

beforeEach(() => {
	clearPreviewCache()
})

describe("display bitmaps", () => {
	it("hands a kept bitmap over once, without closing it", () => {
		const kept = bitmap()

		keep("a", kept)

		expect(takeDisplayBitmap("scope", "a", "heic:4096")).toBe(kept)
		expect(takeDisplayBitmap("scope", "a", "heic:4096")).toBeUndefined()
		expect(takeDisplayBitmap("scope", "a", "heic:2048")).toBeUndefined()
		expect(closeOf(kept)).not.toHaveBeenCalled()
	})

	it("keeps the last three, closing the oldest", () => {
		const all = ["a", "b", "c", "d"].map(uuid => {
			const kept = bitmap()

			keep(uuid, kept)

			return kept
		})

		expect(closeOf(all[0])).toHaveBeenCalledOnce()
		expect(takeDisplayBitmap("scope", "a", "heic:4096")).toBeUndefined()
		expect(takeDisplayBitmap("scope", "d", "heic:4096")).toBe(all[3])
	})

	// The desktop profile: two 4096×3072 frames.
	it("holds no more pixels than two display frames", () => {
		const first = bitmap(4096, 3072)
		const second = bitmap(4096, 3072)

		keep("a", first)
		keep("b", second)

		expect(closeOf(first)).not.toHaveBeenCalled()

		keep("c", bitmap(100, 100))

		expect(closeOf(first)).toHaveBeenCalledOnce()
		expect(closeOf(second)).not.toHaveBeenCalled()
	})

	it("closes every bitmap on clear, and one kept from before a clear at once", () => {
		const kept = bitmap()
		const epoch = previewCacheEpoch()

		keep("a", kept)
		clearPreviewCache()

		expect(closeOf(kept)).toHaveBeenCalledOnce()

		const late = bitmap()

		keepDisplayBitmap("scope", "b", "heic:4096", late, epoch)

		expect(closeOf(late)).toHaveBeenCalledOnce()
		expect(takeDisplayBitmap("scope", "b", "heic:4096")).toBeUndefined()
	})

	it("keeps nothing without a cache scope", () => {
		const kept = bitmap()

		keepDisplayBitmap(null, "a", "heic:4096", kept, previewCacheEpoch())

		expect(closeOf(kept)).toHaveBeenCalledOnce()
		expect(takeDisplayBitmap(null, "a", "heic:4096")).toBeUndefined()
	})
})
