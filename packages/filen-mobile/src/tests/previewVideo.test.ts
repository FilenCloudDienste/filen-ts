// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { createElement } from "react"
import { render, cleanup, act, fireEvent } from "@testing-library/react"

const { player, listeners, queue, ensureHttpProviderHealthy, setIsAudioActiveAsync } = vi.hoisted(() => {
	const eventListeners = new Map<string, Set<(payload: unknown) => void>>()

	return {
		listeners: eventListeners,
		player: {
			status: "readyToPlay",
			playing: false,
			currentTime: 0,
			play: vi.fn(),
			pause: vi.fn(),
			release: vi.fn(),
			replaceAsync: vi.fn(async () => {}),
			addListener: (event: string, listener: (payload: unknown) => void) => {
				const set = eventListeners.get(event) ?? new Set()

				eventListeners.set(event, set.add(listener))

				return { remove: () => set.delete(listener) }
			}
		},
		queue: {
			intendPlaying: false,
			pause: vi.fn()
		},
		ensureHttpProviderHealthy: vi.fn(async () => {}),
		setIsAudioActiveAsync: vi.fn(async () => {})
	}
})

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("expo-video", () => ({ createVideoPlayer: () => player, VideoView: () => createElement("div", { "data-testid": "video" }) }))
vi.mock("expo", async () => {
	const { useState, useEffect } = await import("react")

	return {
		useEvent: (emitter: typeof player, event: string, initial: unknown) => {
			const [value, setValue] = useState(initial)

			useEffect(() => {
				const subscription = emitter.addListener(event, setValue)

				return () => {
					subscription.remove()
				}
			}, [emitter, event])

			return value
		}
	}
})
vi.mock("expo-audio", () => ({ setIsAudioActiveAsync }))
vi.mock("expo-keep-awake", () => ({ activateKeepAwakeAsync: async () => {}, deactivateKeepAwake: async () => {} }))
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }))
vi.mock("@/stores/useDrivePreview.store", () => ({ default: () => 0 }))
vi.mock("@/lib/secureStore", () => ({ useSecureStore: () => [true] }))
vi.mock("@/lib/playerVerdict", () => ({ recordPlayerVerdict: vi.fn() }))
vi.mock("@/constants", () => ({ PIP_ENABLED_SECURE_STORE_KEY: "pipEnabled", DEFAULT_PIP_ENABLED: true }))
vi.mock("@/components/http", () => ({ ensureHttpProviderHealthy }))
vi.mock("@/features/audio/audio", () => ({
	default: {
		getIntendPlaying: () => queue.intendPlaying,
		pause: () => {
			queue.intendPlaying = false

			queue.pause()
		}
	}
}))
vi.mock("@/components/ui/view", () => ({ default: (props: { children?: unknown }) => createElement("div", null, props.children as never) }))
vi.mock("@/components/drivePreview/useGalleryDimensions", () => ({ default: () => ({ width: 400, height: 800 }) }))
vi.mock("@/components/drivePreview/previewLoadingOverlay", () => ({
	default: (props: { status: string }) => createElement("div", { "data-testid": `overlay-${props.status}` })
}))
vi.mock("@/components/drivePreview/previewLoadFailedNotice", () => ({
	default: (props: { onRetry: () => void }) => createElement("button", { "data-testid": "retry", onClick: props.onRetry })
}))

import { AppState, Platform } from "react-native"
import PreviewVideo from "@/components/drivePreview/previewVideo"
import galleryVideoPlayers from "@/components/drivePreview/galleryVideoPlayers"
import useHttpStore from "@/stores/useHttp.store"
import usePipStore from "@/stores/usePip.store"

const OLD_URL = "http://127.0.0.1:18199/file?token=old"
const NEW_URL = "http://127.0.0.1:18199/file?token=new"

function element(fileUrl: string) {
	return createElement(PreviewVideo, { cacheKey: "a", fileUrl })
}

async function emit(event: "statusChange" | "playingChange", payload: unknown) {
	await act(async () => {
		for (const listener of listeners.get(event) ?? []) {
			listener(payload)
		}
	})
}

beforeEach(() => {
	vi.useFakeTimers()
	vi.clearAllMocks()
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string) => ({ ok: url === NEW_URL }))
	)

	player.status = "readyToPlay"
	player.playing = false
	player.currentTime = 0
	queue.intendPlaying = false
	Platform.OS = "ios"
	AppState.currentState = "active"
	useHttpStore.setState({ port: 18199, getFileUrl: () => OLD_URL })
})

afterEach(() => {
	cleanup()
	galleryVideoPlayers.releaseAll()
	listeners.clear()
	vi.useRealTimers()
	vi.unstubAllGlobals()
})

describe("PreviewVideo — provider restart", () => {
	it("moves the player to the URL the restarted provider issued", async () => {
		const { rerender } = render(element(OLD_URL))

		await act(async () => {})

		expect(player.replaceAsync).not.toHaveBeenCalled()

		player.currentTime = 42

		await act(async () => rerender(element(NEW_URL)))

		expect(player.replaceAsync).toHaveBeenCalledWith(NEW_URL)
		expect(player.currentTime).toBe(42)
	})

	it("does so too for a retained player whose page mounts again", async () => {
		render(element(OLD_URL)).unmount()

		await act(async () => {
			render(element(NEW_URL))
		})

		expect(player.replaceAsync).toHaveBeenCalledWith(NEW_URL)
	})

	it("probes the provider when a video in PiP plays on in the background, whatever the player's status", async () => {
		render(element(OLD_URL))

		usePipStore.getState().setActiveKey("a")
		AppState.currentState = "background"
		player.status = "loading"

		await emit("playingChange", { isPlaying: true })

		expect(ensureHttpProviderHealthy).toHaveBeenCalledTimes(1)
	})
})

describe("PreviewVideo — music queue", () => {
	it("iOS: holds the video until the session deactivated by the queue's pause is active again", async () => {
		queue.intendPlaying = true

		render(element(NEW_URL))
		player.play.mockClear()

		expect(queue.pause).not.toHaveBeenCalled()

		await emit("playingChange", { isPlaying: true })

		expect(queue.pause).toHaveBeenCalledTimes(1)
		expect(player.pause).toHaveBeenCalledTimes(1)
		expect(player.play).not.toHaveBeenCalled()

		// expo-audio deactivates the session 100 ms after its pause.
		await act(async () => vi.advanceTimersByTimeAsync(100))

		expect(setIsAudioActiveAsync).not.toHaveBeenCalled()

		await act(async () => vi.advanceTimersByTimeAsync(100))

		expect(setIsAudioActiveAsync).toHaveBeenCalledWith(true)
		expect(player.play).toHaveBeenCalledTimes(1)
		expect(setIsAudioActiveAsync.mock.invocationCallOrder[0]).toBeLessThan(player.play.mock.invocationCallOrder[0] ?? 0)
	})

	it("Android: pauses the queue without touching the video", async () => {
		Platform.OS = "android"
		queue.intendPlaying = true

		render(element(NEW_URL))
		await emit("playingChange", { isPlaying: true })

		expect(queue.pause).toHaveBeenCalledTimes(1)
		expect(player.pause).not.toHaveBeenCalled()
	})

	it("leaves a paused queue and the video alone", async () => {
		render(element(NEW_URL))
		await emit("playingChange", { isPlaying: true })

		expect(queue.pause).not.toHaveBeenCalled()
		expect(player.pause).not.toHaveBeenCalled()
	})
})

describe("PreviewVideo — failure", () => {
	it("offers a Retry over the mounted video that reloads it and shows the spinner until it is ready", async () => {
		const { getByTestId, queryByTestId } = render(element(NEW_URL))

		player.play.mockClear()
		player.currentTime = 7

		await emit("statusChange", { status: "error" })

		expect(getByTestId("video")).toBeTruthy()

		await act(async () => {
			fireEvent.click(getByTestId("retry"))
		})

		expect(ensureHttpProviderHealthy).toHaveBeenCalledTimes(1)
		expect(player.replaceAsync).toHaveBeenCalledWith(NEW_URL)
		expect(player.currentTime).toBe(7)
		expect(player.play).toHaveBeenCalledTimes(1)

		await emit("statusChange", { status: "loading" })

		expect(queryByTestId("retry")).toBeNull()
		expect(getByTestId("overlay-loading")).toBeTruthy()

		await emit("statusChange", { status: "readyToPlay" })

		expect(queryByTestId("overlay-loading")).toBeNull()
	})

	it("does not start a retried video that was paged away from while the provider was checked", async () => {
		const { getByTestId } = render(element(NEW_URL))
		let finishCheck: () => void = () => {}

		ensureHttpProviderHealthy.mockImplementationOnce(() => new Promise<void>(resolve => (finishCheck = resolve)))

		await emit("statusChange", { status: "error" })

		await act(async () => {
			fireEvent.click(getByTestId("retry"))
		})

		player.play.mockClear()
		galleryVideoPlayers.pauseAllExcept("b")

		await act(async () => finishCheck())

		expect(player.pause).toHaveBeenCalledTimes(1)
		expect(player.play).not.toHaveBeenCalled()
		expect(player.replaceAsync).toHaveBeenCalledWith(NEW_URL)
	})
})
