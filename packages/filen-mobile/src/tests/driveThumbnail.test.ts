// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { createElement } from "react"
import { render, cleanup, waitFor, act } from "@testing-library/react"

const { mockGenerate, mockCanGenerate, mockHasThumbnail, mockIsUnavailable, mockInvalidateFile, appStateListeners, policy, focus } =
	vi.hoisted(() => ({
		mockGenerate: vi.fn(),
		mockCanGenerate: vi.fn(() => true),
		mockHasThumbnail: vi.fn(() => false),
		mockIsUnavailable: vi.fn(() => false),
		mockInvalidateFile: vi.fn(),
		appStateListeners: new Set<(state: string) => void>(),
		policy: {
			mode: "all",
			listeners: new Set<() => void>()
		},
		focus: {
			focused: true,
			effects: new Set<() => void | (() => void)>()
		}
	}))

// The shared react-native mock discards AppState handlers; capture them so the AppState-active
// re-entry point can be fired for real.
vi.mock("react-native", async () => {
	const actual = await import("@/tests/mocks/reactNative")

	return {
		...actual,
		AppState: {
			currentState: "active",
			addEventListener: (_type: string, handler: (state: string) => void) => {
				appStateListeners.add(handler)

				return {
					remove: () => {
						appStateListeners.delete(handler)
					}
				}
			}
		}
	}
})

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

vi.mock("@/lib/thumbnails", () => ({
	default: {
		generate: mockGenerate,
		canGenerate: mockCanGenerate,
		hasThumbnail: mockHasThumbnail,
		isUnavailable: mockIsUnavailable,
		invalidateFile: mockInvalidateFile
	}
}))

vi.mock("@/lib/thumbnailPolicy", () => ({
	default: {
		getMode: () => policy.mode,
		subscribe: (listener: () => void) => {
			policy.listeners.add(listener)

			return () => {
				policy.listeners.delete(listener)
			}
		}
	}
}))

vi.mock("@/lib/thumbnailsHelpers", () => ({
	getPath: (item: { data: { uuid: string } }) => `file:///shared/group.io.filen.app/thumbnails/v4/${item.data.uuid}.webp`
}))

vi.mock("@filen/sdk-rs", () => ({
	DirColor: { Default: { new: () => ({ tag: "Default" }) } }
}))

// Real state so the null → FileIcon / string → Image transitions are observable.
vi.mock("@shopify/flash-list", async () => {
	const { useState } = await import("react")

	return {
		useRecyclingState: (init: unknown) => useState(typeof init === "function" ? (init as () => unknown)() : init)
	}
})

vi.mock("expo-router", async () => {
	const { useEffect } = await import("react")

	return {
		useFocusEffect: (effect: () => void | (() => void)) => {
			useEffect(() => {
				focus.effects.add(effect)

				const blur = focus.focused ? effect() : undefined

				return () => {
					focus.effects.delete(effect)
					blur?.()
				}
			}, [effect])
		}
	}
})

vi.mock("@/stores/useHttp.store", () => ({
	default: {
		subscribe: vi.fn(() => () => {})
	}
}))

vi.mock("@/components/ui/image", async () => {
	const { createElement: h } = await import("react")

	return {
		default: (props: { source: { uri: string } }) => h("img", { "data-testid": "thumbnail-image", src: props.source.uri })
	}
})

vi.mock("@/components/itemIcons", async () => {
	const { createElement: h } = await import("react")

	return {
		FileIcon: (props: { name: string }) => h("div", { "data-testid": "file-icon", "data-name": props.name }),
		DirectoryIcon: () => h("div", { "data-testid": "directory-icon" })
	}
})

import { onlineManager } from "@tanstack/react-query"
import Thumbnail from "@/features/drive/components/item/thumbnail"

const item = {
	type: "file" as const,
	data: {
		uuid: "raw-uuid",
		size: 1024n,
		canMakeThumbnail: true,
		undecryptable: false,
		decryptedMeta: { name: "shot.cr2" }
	}
} as never

function renderThumbnail() {
	return render(createElement(Thumbnail, { item, size: { icon: 38, thumbnail: 38 } }))
}

async function flushRetryWindow(): Promise<void> {
	// The retry loop sleeps 1s between attempts; a real 1.2s wait proves no second attempt fires.
	await new Promise(resolve => setTimeout(resolve, 1200))
}

async function fireAppStateActive(): Promise<void> {
	await act(async () => {
		for (const listener of appStateListeners) {
			listener("active")
		}

		await Promise.resolve()
	})
}

describe("drive Thumbnail — settled contract", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		appStateListeners.clear()
		mockCanGenerate.mockReturnValue(true)
		mockHasThumbnail.mockReturnValue(false)
		mockIsUnavailable.mockReturnValue(false)
		policy.mode = "all"
		focus.focused = true
	})

	afterEach(() => {
		cleanup()
	})

	async function setMode(mode: string): Promise<void> {
		await act(async () => {
			policy.mode = mode

			for (const listener of policy.listeners) {
				listener()
			}

			await Promise.resolve()
		})
	}

	it("mounts no generator while thumbnails are turned off, and generates once they are back on", async () => {
		policy.mode = "none"
		mockGenerate.mockResolvedValue("file:///shared/group.io.filen.app/thumbnails/v4/raw-uuid.webp")

		const { container } = renderThumbnail()

		await new Promise(resolve => setTimeout(resolve, 0))

		expect(appStateListeners.size).toBe(0)
		expect(mockGenerate).not.toHaveBeenCalled()
		expect(container.querySelector("[data-testid='file-icon']")).not.toBeNull()

		await setMode("all")

		await waitFor(() => expect(container.querySelector("[data-testid='thumbnail-image']")).not.toBeNull())
		expect(mockGenerate).toHaveBeenCalledTimes(1)
	})

	it("generates nothing on a screen behind another when thumbnails are turned back on, until it is focused", async () => {
		policy.mode = "none"
		focus.focused = false
		mockGenerate.mockResolvedValue("file:///shared/group.io.filen.app/thumbnails/v4/raw-uuid.webp")

		const { container } = renderThumbnail()

		await setMode("all")
		await fireAppStateActive()
		await new Promise(resolve => setTimeout(resolve, 0))

		expect(mockGenerate).not.toHaveBeenCalled()

		await act(async () => {
			for (const effect of focus.effects) {
				effect()
			}
		})

		await waitFor(() => expect(container.querySelector("[data-testid='thumbnail-image']")).not.toBeNull())
		expect(mockGenerate).toHaveBeenCalledTimes(1)
	})

	it("still renders a cached thumbnail while thumbnails are turned off", async () => {
		policy.mode = "none"
		mockHasThumbnail.mockReturnValue(true)

		const { container } = renderThumbnail()

		expect(container.querySelector("[data-testid='thumbnail-image']")).not.toBeNull()
	})

	it("picks up a thumbnail another screen made, in a cell mounted without one, after thumbnails are turned off", async () => {
		mockGenerate.mockResolvedValue(null)

		const { container } = renderThumbnail()

		await waitFor(() => expect(mockGenerate).toHaveBeenCalledTimes(1))

		mockHasThumbnail.mockReturnValue(true)
		mockGenerate.mockResolvedValue("file:///shared/group.io.filen.app/thumbnails/v4/raw-uuid.webp")

		await setMode("none")

		await waitFor(() => expect(container.querySelector("[data-testid='thumbnail-image']")).not.toBeNull())
	})

	it("aborts a running generation when Wi-Fi drops to mobile data, and generates when Wi-Fi is back", async () => {
		const signals: AbortSignal[] = []

		mockGenerate.mockImplementation(({ signal }: { signal: AbortSignal }) => {
			signals.push(signal)

			return policy.mode === "all" && signals.length > 1
				? Promise.resolve("file:///shared/group.io.filen.app/thumbnails/v4/raw-uuid.webp")
				: policy.mode === "all"
					? new Promise(() => {})
					: Promise.resolve(null)
		})

		const { container } = renderThumbnail()

		await waitFor(() => expect(signals.length).toBe(1))

		await setMode("localOnly")

		expect(signals[0]?.aborted).toBe(true)
		await waitFor(() => expect(signals.length).toBe(2))
		expect(container.querySelector("[data-testid='file-icon']")).not.toBeNull()

		await setMode("all")

		await waitFor(() => expect(container.querySelector("[data-testid='thumbnail-image']")).not.toBeNull())
	})

	it("renders the FileIcon without mounting the generator when the lib already settled the uuid", async () => {
		mockIsUnavailable.mockReturnValue(true)

		const { container } = renderThumbnail()

		await new Promise(resolve => setTimeout(resolve, 0))

		expect(mockGenerate).not.toHaveBeenCalled()
		expect(container.querySelector("[data-testid='file-icon']")).not.toBeNull()
	})

	it("renders the FileIcon and runs no retry iteration once generate() resolves null", async () => {
		mockGenerate.mockResolvedValue(null)

		const { container } = renderThumbnail()

		await waitFor(() => expect(mockGenerate).toHaveBeenCalledTimes(1))
		await flushRetryWindow()

		expect(mockGenerate).toHaveBeenCalledTimes(1)
		expect(container.querySelector("[data-testid='file-icon']")).not.toBeNull()
		expect(container.querySelector("[data-testid='thumbnail-image']")).toBeNull()
		expect(mockInvalidateFile).not.toHaveBeenCalled()
	}, 5000)

	it("does not re-enter generate() on AppState active while the lib still says unavailable, but DOES once the online flip cleared it", async () => {
		mockGenerate.mockResolvedValue(null)

		const { container } = renderThumbnail()

		await waitFor(() => expect(mockGenerate).toHaveBeenCalledTimes(1))

		// The lib settled the uuid (session verdict) — the bail list reads the Set synchronously.
		mockIsUnavailable.mockReturnValue(true)

		await fireAppStateActive()
		await new Promise(resolve => setTimeout(resolve, 0))

		expect(mockGenerate).toHaveBeenCalledTimes(1)

		// subscribeRecovery() cleared the session Set on reconnect — the next entry point regenerates.
		mockIsUnavailable.mockReturnValue(false)
		mockGenerate.mockResolvedValue("file:///shared/group.io.filen.app/thumbnails/v4/raw-uuid.webp")

		await fireAppStateActive()

		await waitFor(() => expect(container.querySelector("[data-testid='thumbnail-image']")).not.toBeNull())
		expect(mockGenerate).toHaveBeenCalledTimes(2)
	}, 5000)

	async function setOnline(online: boolean): Promise<void> {
		await act(async () => {
			onlineManager.setOnline(online)

			await Promise.resolve()
		})
	}

	// The reconnect's read of the listing keeps an unchanged row's item, so no new prop starts it.
	it("generates again when the network returns, for a row that failed offline and one settled before", async () => {
		await setOnline(false)
		mockGenerate.mockRejectedValue(new Error("offline"))

		const failed = renderThumbnail()

		await waitFor(() => expect(mockGenerate).toHaveBeenCalledTimes(3), { timeout: 4000 })
		mockIsUnavailable.mockReturnValue(true)

		const settled = renderThumbnail()

		await fireAppStateActive()
		expect(mockGenerate).toHaveBeenCalledTimes(3)

		mockIsUnavailable.mockReturnValue(false)
		mockGenerate.mockResolvedValue("file:///shared/group.io.filen.app/thumbnails/v4/raw-uuid.webp")
		await setOnline(true)

		await waitFor(() => {
			expect(failed.container.querySelector("[data-testid='thumbnail-image']")).not.toBeNull()
			expect(settled.container.querySelector("[data-testid='thumbnail-image']")).not.toBeNull()
		})
		expect(mockGenerate).toHaveBeenCalledTimes(5)
	}, 6000)

	it("asks for nothing when the network returns while a screen behind another shows the row, or it has its thumbnail", async () => {
		await setOnline(false)
		focus.focused = false
		renderThumbnail()
		await setOnline(true)

		expect(mockGenerate).not.toHaveBeenCalled()

		focus.focused = true
		mockGenerate.mockResolvedValue("file:///shared/group.io.filen.app/thumbnails/v4/raw-uuid.webp")

		const { container } = renderThumbnail()

		await waitFor(() => expect(container.querySelector("[data-testid='thumbnail-image']")).not.toBeNull())
		await setOnline(false)
		await setOnline(true)

		expect(mockGenerate).toHaveBeenCalledTimes(1)
	})

	it("generates a video frame at the width its caller asks for", async () => {
		mockGenerate.mockResolvedValue(null)

		render(createElement(Thumbnail, { item, size: { icon: 0, thumbnail: 200 }, generateWidth: 768 }))

		await waitFor(() => expect(mockGenerate).toHaveBeenCalledWith(expect.objectContaining({ item, width: 768 })))
	})

	it("renders the Image when generate() resolves a path", async () => {
		mockGenerate.mockResolvedValue("file:///shared/group.io.filen.app/thumbnails/v4/raw-uuid.webp")

		const { container } = renderThumbnail()

		await waitFor(() => expect(container.querySelector("[data-testid='thumbnail-image']")).not.toBeNull())

		expect(container.querySelector("[data-testid='thumbnail-image']")?.getAttribute("src")).toBe(
			"file:///shared/group.io.filen.app/thumbnails/v4/raw-uuid.webp"
		)
		expect(mockGenerate).toHaveBeenCalledTimes(1)
	})

	it("still retries a thrown (transient) error", async () => {
		mockGenerate
			.mockRejectedValueOnce(new Error("network"))
			.mockResolvedValue("file:///shared/group.io.filen.app/thumbnails/v4/raw-uuid.webp")

		const { container } = renderThumbnail()

		await waitFor(() => expect(container.querySelector("[data-testid='thumbnail-image']")).not.toBeNull(), { timeout: 3000 })

		expect(mockGenerate).toHaveBeenCalledTimes(2)
	}, 5000)

	it("renders the FileIcon without mounting the generator for an item the lib can never thumbnail", async () => {
		mockCanGenerate.mockReturnValue(false)

		const { container } = renderThumbnail()

		await new Promise(resolve => setTimeout(resolve, 0))

		expect(appStateListeners.size).toBe(0)
		expect(mockGenerate).not.toHaveBeenCalled()
		expect(container.querySelector("[data-testid='file-icon']")?.getAttribute("data-name")).toBe("shot.cr2")
	})

	it("still renders a cached thumbnail for an item the lib can no longer thumbnail", async () => {
		mockCanGenerate.mockReturnValue(false)
		mockHasThumbnail.mockReturnValue(true)

		const { container } = renderThumbnail()

		await new Promise(resolve => setTimeout(resolve, 0))

		expect(mockGenerate).not.toHaveBeenCalled()
		expect(container.querySelector("[data-testid='thumbnail-image']")?.getAttribute("src")).toBe(
			"file:///shared/group.io.filen.app/thumbnails/v4/raw-uuid.webp"
		)
	})
})
