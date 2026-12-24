// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, renderHook } from "@testing-library/react"
import { onlineManager } from "@tanstack/react-query"
import type { ArtLoadRequest, ArtResult } from "@/features/videos/lib/artwork"

// A card's artwork lifecycle: a download waits for the dwell on screen, keeps following the card's visibility for its
// rank, is cancelled when the card leaves, and a revoked image never shows again.

const { loader, visibility, revoke } = vi.hoisted(() => ({
	revoke: { fn: (_url: string): void => undefined },
	loader: {
		loadLocal: vi.fn<(request: ArtLoadRequest) => Promise<ArtResult | "network" | null>>(),
		load: vi.fn<(request: ArtLoadRequest) => Promise<ArtResult | null>>()
	},
	visibility: { listener: null as ((inView: boolean) => void) | null, unobserved: 0 }
}))

vi.mock("@/features/videos/lib/artwork", () => ({ artLoader: loader }))
vi.mock("@/features/videos/lib/cardObserver", () => ({
	visibleCardObserver: () => ({
		observe: (_element: Element, listener: (inView: boolean) => void) => {
			visibility.listener = listener

			return () => {
				visibility.unobserved++
				visibility.listener = null
			}
		}
	})
}))
vi.mock("@/features/videos/lib/index", () => ({
	videoLibrary: {
		titleArt: () =>
			Promise.resolve({
				candidates: [{ source: "sidecar", file: 0 }, { source: "typographic" }],
				fileUuid: () => "poster",
				resolveFile: () => Promise.resolve(null)
			}),
		itemArt: () => Promise.resolve(null)
	}
}))

import { useVideoArt } from "@/features/videos/hooks/useVideoArt"
import { CARD_PROBE_DWELL_MS, PROBE_RANK } from "@/features/videos/lib/probeService.logic"

const element = document.createElement("div")

const IMAGE: ArtResult = {
	type: "image",
	blob: new Blob([new Uint8Array([1])]),
	source: "frame",
	width: 1,
	height: 1,
	fit: "cover",
	dominant: null
}
const TEXT: ArtResult = { type: "typographic", title: "Up", colour: [0, 0, 0] }

function params(near: boolean) {
	return { titleId: "t", stableUuid: null, slot: "p" as const, title: "Up", near, element }
}

async function flush(): Promise<void> {
	await act(async () => {
		await vi.advanceTimersByTimeAsync(0)
	})
}

// A card on screen past the dwell, its load answered.
async function renderLoaded() {
	loader.loadLocal.mockResolvedValue("network")

	const hook = renderHook(({ near }: { near: boolean }) => useVideoArt(params(near)), { initialProps: { near: true } })

	await flush()
	act(() => {
		visibility.listener?.(true)
	})
	await act(async () => {
		await vi.advanceTimersByTimeAsync(CARD_PROBE_DWELL_MS)
	})

	return hook
}

async function setOnline(online: boolean): Promise<void> {
	onlineManager.setOnline(online)
	await flush()
}

beforeEach(() => {
	vi.useFakeTimers()
	visibility.listener = null
	visibility.unobserved = 0
	URL.createObjectURL = vi.fn(() => "blob:art")
	revoke.fn = vi.fn()
	URL.revokeObjectURL = revoke.fn
})

afterEach(() => {
	cleanup()
	onlineManager.setOnline(true)
	loader.loadLocal.mockReset()
	loader.load.mockReset()
	vi.useRealTimers()
})

describe("useVideoArt", () => {
	it("downloads after the dwell, re-ranks with visibility while loading, and cancels when the card leaves", async () => {
		loader.loadLocal.mockResolvedValue("network")
		loader.load.mockReturnValue(new Promise(() => undefined))

		const hook = renderHook(({ near }: { near: boolean }) => useVideoArt(params(near)), { initialProps: { near: true } })

		await flush()
		act(() => {
			visibility.listener?.(true)
		})
		await act(async () => {
			await vi.advanceTimersByTimeAsync(CARD_PROBE_DWELL_MS)
		})

		const request = loader.load.mock.calls[0]?.[0]

		expect(request?.rank?.()).toBe(PROBE_RANK.visible)

		act(() => {
			visibility.listener?.(false)
		})

		expect(request?.rank?.()).toBe(PROBE_RANK.nearViewport)
		expect(loader.load).toHaveBeenCalledTimes(1)
		expect(request?.signal?.aborted).toBe(false)

		hook.rerender({ near: false })

		expect(request?.signal?.aborted).toBe(true)
		expect(visibility.unobserved).toBe(1)
	})

	it("never shows a revoked image when the card comes near again", async () => {
		loader.loadLocal.mockResolvedValueOnce({
			type: "image",
			blob: new Blob([new Uint8Array([1])]),
			source: "sidecar",
			width: 1,
			height: 1,
			fit: "cover",
			dominant: null
		})

		const hook = renderHook(({ near }: { near: boolean }) => useVideoArt(params(near)), { initialProps: { near: true } })

		await flush()

		expect(hook.result.current).toMatchObject({ kind: "image", url: "blob:art" })

		hook.rerender({ near: false })

		expect(revoke.fn).toHaveBeenCalledWith("blob:art")

		loader.loadLocal.mockReturnValueOnce(new Promise(() => undefined))
		hook.rerender({ near: true })

		expect(hook.result.current).toEqual({ kind: "none" })
	})
	it("loads again once back online when an outage left it without an image", async () => {
		onlineManager.setOnline(false)
		loader.load.mockResolvedValueOnce(TEXT)

		const hook = await renderLoaded()

		expect(hook.result.current).toEqual({ kind: "text" })

		// Still nothing after the first reconnect, which the next outage cut short: that one is waited out too.
		loader.load.mockImplementationOnce(() => {
			onlineManager.setOnline(false)

			return Promise.resolve(TEXT)
		})
		await setOnline(true)

		expect(loader.load).toHaveBeenCalledTimes(2)
		expect(hook.result.current).toEqual({ kind: "text" })

		loader.load.mockResolvedValueOnce(IMAGE)
		await setOnline(true)

		expect(loader.load).toHaveBeenCalledTimes(3)
		expect(hook.result.current).toMatchObject({ kind: "image", url: "blob:art" })

		await setOnline(false)
		await setOnline(true)

		expect(loader.load).toHaveBeenCalledTimes(3)
	})

	it("doesn't load again for a card without an image online, or one gone before the reconnect", async () => {
		loader.load.mockResolvedValue(TEXT)

		await renderLoaded()
		await setOnline(false)
		await setOnline(true)

		expect(loader.load).toHaveBeenCalledTimes(1)

		cleanup()
		onlineManager.setOnline(false)

		const hook = await renderLoaded()

		expect(loader.load).toHaveBeenCalledTimes(2)

		hook.rerender({ near: false })
		await setOnline(true)

		expect(loader.load).toHaveBeenCalledTimes(2)
	})
})
