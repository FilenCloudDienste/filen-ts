// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach } from "vitest"
import { createElement } from "react"
import { render, cleanup, act } from "@testing-library/react"

type PlayerStatus = { isLoaded: boolean; error: string | null }

const { mockUseAudioMetadataQuery, mockUseFileUrlQuery, mockUseAudioPlayer, mockPlayer, statusListeners, statusHolder, onlineHolder } =
	vi.hoisted(() => {
		const listeners = new Set<(status: PlayerStatus) => void>()
		const player = {
			currentStatus: { playbackState: "ready" },
			addListener: (_event: string, listener: (status: PlayerStatus) => void) => {
				listeners.add(listener)

				return { remove: () => listeners.delete(listener) }
			}
		}

		return {
			mockUseAudioMetadataQuery: vi.fn(),
			mockUseFileUrlQuery: vi.fn(),
			mockUseAudioPlayer: vi.fn(() => player),
			mockPlayer: player,
			statusListeners: listeners,
			statusHolder: { status: {} as Record<string, unknown> },
			onlineHolder: { online: true }
		}
	})

// Any stub component renders its children; enough for the real PreviewAudio tree to mount.
async function passthrough(testId?: string) {
	const { createElement: h } = await import("react")

	return (props: { children?: unknown }) => h("div", testId ? { "data-testid": testId } : null, props.children as never)
}

vi.mock("react-native", async () => {
	const actual = await import("@/tests/mocks/reactNative")

	return {
		...actual,
		useWindowDimensions: () => ({ width: 400, height: 800, scale: 2, fontScale: 1 }),
		ActivityIndicator: await passthrough("spinner")
	}
})
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@/components/ui/view", async () => ({ default: await passthrough() }))
vi.mock("@/components/ui/animated", async () => ({ AnimatedView: await passthrough() }))
vi.mock("@/components/ui/text", async () => ({ default: await passthrough() }))
vi.mock("@/components/ui/pressables", async () => {
	const { createElement: h } = await import("react")

	return {
		PressableScale: (props: { children?: unknown; accessibilityRole?: string; accessibilityLabel?: string }) =>
			h("div", { role: props.accessibilityRole, "aria-label": props.accessibilityLabel }, props.children as never)
	}
})
vi.mock("@/components/ui/image", async () => ({ ImageBackground: await passthrough(), Image: await passthrough() }))
vi.mock("@expo/vector-icons/Ionicons", async () => ({ default: await passthrough() }))
vi.mock("uniwind", () => ({ useResolveClassNames: () => ({ color: "#fff" }) }))
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }))
vi.mock("react-native-gesture-handler", async () => ({
	GestureDetector: await passthrough(),
	usePanGesture: (config: unknown) => config,
	useTapGesture: (config: unknown) => config,
	useExclusiveGestures: (...gestures: unknown[]) => gestures
}))
vi.mock("react-native-reanimated", () => ({
	useSharedValue: (value: unknown) => ({ value }),
	useAnimatedStyle: () => ({}),
	useDerivedValue: (fn: () => unknown) => ({ value: fn() }),
	withSpring: (value: unknown) => value
}))
vi.mock("react-native-worklets", () => ({ scheduleOnRN: vi.fn() }))
vi.mock("expo-audio", () => ({
	useAudioPlayer: mockUseAudioPlayer,
	useAudioPlayerStatus: () => statusHolder.status
}))
vi.mock("@/features/audio/audio", () => ({ default: { setAudioMode: vi.fn(), pause: vi.fn() } }))
vi.mock("@/features/audio/queries/useAudioMetadata.query", () => ({ default: mockUseAudioMetadataQuery }))
vi.mock("@/queries/useFileUrl.query", () => ({ default: mockUseFileUrlQuery }))
vi.mock("@/hooks/useIsOnline", () => ({ default: () => onlineHolder.online }))
vi.mock("@/lib/decryption", () => ({ driveItemDisplayName: () => "song.mp3" }))
vi.mock("@/components/drivePreview/gallery", () => ({ galleryItemKey: () => "song-uuid" }))
vi.mock("@/components/drivePreview/unavailableOfflineNotice", async () => ({ default: await passthrough("offline-notice") }))
vi.mock("@filen/shared", async () => ({
	...(await import("@/tests/mocks/filenShared")),
	formatSecondsToMediaClock: () => "0:00",
	cn: (...parts: (string | undefined)[]) => parts.filter(Boolean).join(" ")
}))

import PreviewAudio from "@/components/drivePreview/previewAudio"

const item = {
	type: "drive",
	data: {
		type: "file",
		data: { uuid: "song-uuid", size: 1n, decryptedMeta: { name: "song.mp3" } }
	}
} as never

function renderAudio() {
	return render(createElement(PreviewAudio, { item }))
}

beforeEach(() => {
	cleanup()
	onlineHolder.online = true
	mockPlayer.currentStatus.playbackState = "ready"
	statusHolder.status = { isLoaded: true, isBuffering: false, playing: false, currentTime: 0, duration: 10 }
	mockUseAudioPlayer.mockClear()
	mockUseAudioMetadataQuery.mockReset()
	mockUseFileUrlQuery.mockReset()
	mockUseFileUrlQuery.mockImplementation((_source: unknown, options: { enabled: boolean }) =>
		options.enabled
			? { status: "success", fetchStatus: "idle", data: "file:///cache/song.mp3" }
			: { status: "pending", fetchStatus: "idle" }
	)
})

describe("PreviewAudio — playback source", () => {
	it("holds the URL lookup until the tags are read (which pulls the file local)", () => {
		mockUseAudioMetadataQuery.mockReturnValue({ status: "pending", fetchStatus: "fetching" })

		const { getByTestId } = renderAudio()

		expect(mockUseFileUrlQuery).toHaveBeenCalledWith(expect.objectContaining({ type: "drive" }), { enabled: false })
		expect(getByTestId("spinner")).toBeTruthy()
		expect(mockUseAudioPlayer).not.toHaveBeenCalled()
	})

	it("then plays the URL resolved after the tags, i.e. the file-cache copy", () => {
		mockUseAudioMetadataQuery.mockReturnValue({ status: "success", fetchStatus: "idle", data: null })

		renderAudio()

		expect(mockUseFileUrlQuery).toHaveBeenCalledWith(expect.objectContaining({ type: "drive" }), { enabled: true })
		expect(mockUseAudioPlayer).toHaveBeenCalled()

		for (const [source] of mockUseAudioPlayer.mock.calls as unknown as [string][]) {
			expect(source).toBe("file:///cache/song.mp3")
		}
	})

	it("shows the offline notice when the tags can't be read offline", () => {
		onlineHolder.online = false
		mockUseAudioMetadataQuery.mockReturnValue({ status: "error", fetchStatus: "idle" })

		const { getByTestId } = renderAudio()

		expect(getByTestId("offline-notice")).toBeTruthy()
		expect(mockUseAudioPlayer).not.toHaveBeenCalled()
	})

	it("shows the offline notice when the tags are cached but the bytes are not reachable", () => {
		mockUseAudioMetadataQuery.mockReturnValue({ status: "success", fetchStatus: "idle", data: null })
		mockUseFileUrlQuery.mockReturnValue({ status: "success", fetchStatus: "idle", data: null })

		const { getByTestId } = renderAudio()

		expect(getByTestId("offline-notice")).toBeTruthy()
		expect(mockUseAudioPlayer).not.toHaveBeenCalled()
	})
})

describe("PreviewAudio — labels", () => {
	it.each([
		[{ title: "Interview, part 2", artist: null }, "unknown_artist", "Interview, part 2"],
		[{ title: null, artist: "Jane Doe" }, "Jane Doe", "song"],
		[{ title: "Interview", artist: "Jane Doe" }, "Jane Doe", "Interview"],
		// Records written by older versions hold empty strings.
		[{ title: "", artist: "" }, "unknown_artist", "song"],
		[null, "unknown_artist", "song"]
	])("resolves the artist and the title of %o separately", (metadata, artist, title) => {
		mockUseAudioMetadataQuery.mockReturnValue({ status: "success", fetchStatus: "idle", data: metadata })

		const { container } = renderAudio()

		expect(container.textContent).toContain(`${artist}${title}0:00`)
	})

	it("names the play button after what it does", () => {
		mockUseAudioMetadataQuery.mockReturnValue({ status: "success", fetchStatus: "idle", data: null })

		const { getByRole, rerender } = renderAudio()

		expect(getByRole("button").getAttribute("aria-label")).toBe("play")

		statusHolder.status = { ...statusHolder.status, playing: true }
		rerender(createElement(PreviewAudio, { item: { ...(item as object) } as never }))

		expect(getByRole("button").getAttribute("aria-label")).toBe("pause")
	})
})

describe("PreviewAudio — playback failure", () => {
	function emit(...statuses: PlayerStatus[]) {
		act(() => {
			for (const status of statuses) {
				for (const listener of statusListeners) {
					listener(status)
				}
			}
		})
	}

	beforeEach(() => {
		statusHolder.status = { isLoaded: false, isBuffering: false, playing: false, currentTime: 0, duration: 0 }
		mockUseAudioMetadataQuery.mockReturnValue({ status: "success", fetchStatus: "idle", data: null })
	})

	it("replaces the spinner with the failure message although the next status clears the error", () => {
		const { queryByTestId, container } = renderAudio()

		expect(queryByTestId("spinner")).not.toBeNull()

		emit({ isLoaded: false, error: "Source error" }, { isLoaded: false, error: null })

		expect(queryByTestId("spinner")).toBeNull()
		expect(container.textContent).toBe("preview_load_failed")
	})

	it("returns to the player once it reports a loaded source", () => {
		const { container } = renderAudio()

		emit({ isLoaded: false, error: "Source error" })
		emit({ isLoaded: true, error: null })

		expect(container.textContent).not.toContain("preview_load_failed")
	})

	it("shows the failure of a player that failed before the listener was attached", () => {
		mockPlayer.currentStatus.playbackState = "idle"

		expect(renderAudio().container.textContent).toBe("preview_load_failed")
	})
})
