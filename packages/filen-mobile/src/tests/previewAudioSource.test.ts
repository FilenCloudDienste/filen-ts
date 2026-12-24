// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { createElement } from "react"
import { render, cleanup, act } from "@testing-library/react"

type PlayerStatus = {
	isLoaded: boolean
	error: string | null
	currentTime?: number
	duration?: number
	timeControlStatus?: string
	didJustFinish?: boolean
}

const {
	mockUseAudioMetadataQuery,
	mockUseFileUrlQuery,
	mockUseFileUriQuery,
	mockEnsureHttpProviderHealthy,
	mockUseAudioPlayer,
	mockPlayer,
	statusListeners,
	statusHolder,
	onlineHolder,
	nameHolder
} = vi.hoisted(() => {
	const listeners = new Set<(status: PlayerStatus) => void>()
	const player = {
		currentStatus: { playbackState: "ready" },
		play: vi.fn(),
		seekTo: vi.fn(),
		addListener: (_event: string, listener: (status: PlayerStatus) => void) => {
			listeners.add(listener)

			return { remove: () => listeners.delete(listener) }
		}
	}

	return {
		mockUseAudioMetadataQuery: vi.fn(),
		mockUseFileUrlQuery: vi.fn(),
		mockUseFileUriQuery: vi.fn(),
		mockEnsureHttpProviderHealthy: vi.fn(async () => {}),
		mockUseAudioPlayer: vi.fn((_source: string) => player),
		mockPlayer: player,
		statusListeners: listeners,
		statusHolder: { status: {} as Record<string, unknown> },
		onlineHolder: { online: true },
		nameHolder: { name: "song.mp3" }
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
		PressableScale: (props: { children?: unknown; accessibilityRole?: string; accessibilityLabel?: string; onPress?: () => void }) =>
			h("div", { role: props.accessibilityRole, "aria-label": props.accessibilityLabel, onClick: props.onPress }, props.children as never)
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
vi.mock("@/queries/useFileUri.query", () => ({ default: mockUseFileUriQuery }))
vi.mock("@/components/http", () => ({ ensureHttpProviderHealthy: mockEnsureHttpProviderHealthy }))
vi.mock("@/hooks/useIsOnline", () => ({ default: () => onlineHolder.online }))
vi.mock("@/lib/decryption", () => ({ driveItemDisplayName: () => nameHolder.name }))
vi.mock("@/components/drivePreview/gallery", () => ({ galleryItemKey: () => "song-uuid" }))
vi.mock("@/components/drivePreview/unavailableOfflineNotice", async () => ({ default: await passthrough("offline-notice") }))
vi.mock("@filen/shared", async () => ({
	...(await import("@/tests/mocks/filenShared")),
	formatSecondsToMediaClock: () => "0:00",
	cn: (...parts: (string | undefined)[]) => parts.filter(Boolean).join(" ")
}))

import { AppState } from "react-native"
import { Paths } from "expo-file-system"
import PreviewAudio from "@/components/drivePreview/previewAudio"
import useHttpStore from "@/stores/useHttp.store"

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
	nameHolder.name = "song.mp3"
	mockPlayer.currentStatus.playbackState = "ready"
	statusHolder.status = { isLoaded: true, isBuffering: false, playing: false, currentTime: 0, duration: 10 }
	mockUseAudioPlayer.mockReset()
	mockUseAudioPlayer.mockImplementation(() => mockPlayer)
	mockUseAudioMetadataQuery.mockReset()
	mockUseFileUrlQuery.mockReset()
	mockUseFileUriQuery.mockReset()
	mockUseFileUriQuery.mockReturnValue({ status: "pending", fetchStatus: "idle", data: undefined })
	mockEnsureHttpProviderHealthy.mockClear()
	mockPlayer.play.mockClear()
	mockPlayer.seekTo.mockClear()
	AppState.currentState = "active"
	useHttpStore.setState({ getFileUrl: null })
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

	it("reports a URL that could not be resolved, with a retry of that lookup", () => {
		const refetch = vi.fn()

		mockUseAudioMetadataQuery.mockReturnValue({ status: "success", fetchStatus: "idle", data: null })
		mockUseFileUrlQuery.mockReturnValue({ status: "error", fetchStatus: "idle", data: undefined, refetch })

		const { container, queryByTestId, getByText } = renderAudio()

		expect(queryByTestId("spinner")).toBeNull()
		expect(container.textContent).toContain("preview_load_failed")

		act(() => getByText("retry").click())

		expect(refetch).toHaveBeenCalledTimes(1)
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

	it.each([
		["Sale: 50% off.mp3", "Sale: 50% off"],
		["Song: #1 hit.mp3", "Song: #1 hit"]
	])("titles an untagged %s by its whole file name", (name, title) => {
		nameHolder.name = name
		mockUseAudioMetadataQuery.mockReturnValue({ status: "success", fetchStatus: "idle", data: null })

		// Parsing a name as a URL drops its "scheme" and throws on a bare percent.
		const parseSpy = vi.spyOn(Paths, "parse")
		const { container } = renderAudio()

		expect(container.textContent).toContain(`unknown_artist${title}0:00`)
		expect(parseSpy).not.toHaveBeenCalled()

		parseSpy.mockRestore()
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

describe("PreviewAudio — streamed source", () => {
	const STREAM_URL = "http://127.0.0.1:18199/file?token=a"
	const LOCAL_URI = "file:///cache/song.m4b"

	// A player per source, as useAudioPlayer creates them.
	function createPlayer() {
		const listeners = new Set<(status: PlayerStatus) => void>()

		return {
			currentStatus: { playbackState: "ready" },
			play: vi.fn(),
			seekTo: vi.fn(),
			addListener: (_event: string, listener: (status: PlayerStatus) => void) => {
				listeners.add(listener)

				return { remove: () => listeners.delete(listener) }
			},
			emit: (status: PlayerStatus) => {
				act(() => {
					for (const listener of listeners) {
						listener(status)
					}
				})
			},
			// Lets the check of the failed URL settle.
			fail: async (error: string) => {
				await act(async () => {
					for (const listener of listeners) {
						listener({ isLoaded: false, error })
					}
				})
			}
		}
	}

	let players: Map<string, ReturnType<typeof createPlayer>>
	let fileUrl: { status: string; fetchStatus: string; data: string }
	// What the provider still serves: a restarted one answers 404 for older URLs, a dead one not at all.
	let provider: { up: boolean; urls: string[] }

	function player(url: string): ReturnType<typeof createPlayer> {
		const existing = players.get(url) ?? createPlayer()

		players.set(url, existing)

		return existing
	}

	function freshElement() {
		return createElement(PreviewAudio, { item: { ...(item as object) } as never })
	}

	function localCopyEnabled(): boolean {
		return mockUseFileUriQuery.mock.lastCall?.[1].enabled
	}

	// A started download is not cancelled by disabling its query again, so one render is enough.
	function localCopyRequested(): boolean {
		return mockUseFileUriQuery.mock.calls.some(([, options]) => options.enabled)
	}

	beforeEach(() => {
		players = new Map()
		fileUrl = { status: "success", fetchStatus: "idle", data: STREAM_URL }
		provider = { up: true, urls: [STREAM_URL] }

		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) => {
				if (!provider.up) {
					throw new TypeError("Network request failed")
				}

				return { ok: provider.urls.includes(url) }
			})
		)

		useHttpStore.setState({ getFileUrl: () => STREAM_URL })
		mockUseAudioPlayer.mockImplementation((source: string) => player(source) as never)
		mockUseAudioMetadataQuery.mockReturnValue({ status: "success", fetchStatus: "idle", data: null })
		mockUseFileUrlQuery.mockImplementation(() => fileUrl)
		mockUseFileUriQuery.mockImplementation((_source: unknown, options: { enabled: boolean }) =>
			options.enabled
				? { status: "success", fetchStatus: "idle", data: { uri: LOCAL_URI } }
				: { status: "pending", fetchStatus: "idle", data: undefined }
		)
	})

	afterEach(() => {
		vi.unstubAllGlobals()
		mockEnsureHttpProviderHealthy.mockImplementation(async () => {})
	})

	it("plays the downloaded copy when the player refuses the stream, and fails only when that is refused too", async () => {
		const { container } = renderAudio()

		expect(localCopyEnabled()).toBe(false)

		await player(STREAM_URL).fail("Cannot Open")

		expect(mockUseAudioPlayer.mock.lastCall?.[0]).toBe(LOCAL_URI)
		expect(container.textContent).not.toContain("preview_load_failed")

		player(LOCAL_URI).emit({ isLoaded: false, error: "Cannot Open" })

		expect(container.textContent).toBe("preview_load_failed")
	})

	it("keeps loading while the copy downloads and reports a failed download", async () => {
		mockUseFileUriQuery.mockReturnValue({ status: "pending", fetchStatus: "fetching", data: undefined })
		statusHolder.status = { ...statusHolder.status, isLoaded: false }

		const { container, rerender, queryByTestId } = renderAudio()

		await player(STREAM_URL).fail("Cannot Open")

		expect(queryByTestId("spinner")).not.toBeNull()
		expect(container.textContent).not.toContain("preview_load_failed")

		mockUseFileUriQuery.mockReturnValue({ status: "error", fetchStatus: "idle", data: undefined })
		rerender(freshElement())

		expect(container.textContent).toContain("preview_load_failed")

		onlineHolder.online = false
		rerender(freshElement())

		expect(queryByTestId("offline-notice")).not.toBeNull()
	})

	it("downloads nothing when the stream failed with its provider, also before the new URL is requested", async () => {
		const { rerender } = renderAudio()
		const restart = () => {
			provider = { up: true, urls: [`${STREAM_URL}2`] }
			useHttpStore.setState({ getFileUrl: () => `${STREAM_URL}2` })
		}

		provider.up = false
		act(() => useHttpStore.setState({ getFileUrl: null }))
		mockEnsureHttpProviderHealthy.mockImplementation(async () => restart())

		await player(STREAM_URL).fail("Could not connect")

		// The URL query is invalidated only after the restart: it is still idle in this render.
		act(restart)

		fileUrl = { ...fileUrl, fetchStatus: "fetching" }
		rerender(freshElement())

		fileUrl = { status: "success", fetchStatus: "idle", data: `${STREAM_URL}2` }
		rerender(freshElement())

		expect(mockUseAudioPlayer.mock.lastCall?.[0]).toBe(`${STREAM_URL}2`)
		expect(localCopyRequested()).toBe(false)
	})

	it("downloads nothing when the socket died under a provider that still counts as up", async () => {
		renderAudio()

		provider.up = false
		mockEnsureHttpProviderHealthy.mockImplementation(async () => {
			provider = { up: true, urls: [`${STREAM_URL}2`] }
		})

		await player(STREAM_URL).fail("Could not connect")

		expect(localCopyRequested()).toBe(false)
		expect(mockEnsureHttpProviderHealthy).toHaveBeenCalledTimes(1)
	})

	it("asks again when a provider that is up gave no answer", async () => {
		renderAudio()

		provider.up = false
		mockEnsureHttpProviderHealthy.mockImplementation(async () => {
			provider.up = true
		})

		await player(STREAM_URL).fail("Cannot Open")

		expect(mockUseAudioPlayer.mock.lastCall?.[0]).toBe(LOCAL_URI)
	})

	it("downloads the copy when the provider cannot be restarted", async () => {
		renderAudio()

		provider.up = false
		act(() => useHttpStore.setState({ getFileUrl: null }))

		await player(STREAM_URL).fail("Could not connect")

		expect(mockUseAudioPlayer.mock.lastCall?.[0]).toBe(LOCAL_URI)
	})

	it("leaves a stream that failed in the background alone until the app returns", async () => {
		const { rerender } = renderAudio()

		AppState.currentState = "background"
		rerender(freshElement())

		await player(STREAM_URL).fail("Cannot Open")

		expect(fetch).not.toHaveBeenCalled()
		expect(mockEnsureHttpProviderHealthy).not.toHaveBeenCalled()
		expect(localCopyRequested()).toBe(false)

		AppState.currentState = "active"
		await act(async () => rerender(freshElement()))

		expect(mockUseAudioPlayer.mock.lastCall?.[0]).toBe(LOCAL_URI)
	})

	it.each([
		["paused", 0],
		["playing", 1]
	])("goes on where a %s stream was when the provider issues a new URL", (timeControlStatus, plays) => {
		const { rerender } = renderAudio()

		player(STREAM_URL).emit({ isLoaded: true, error: null, currentTime: 0, duration: 100, timeControlStatus: "paused" })
		player(STREAM_URL).emit({ isLoaded: true, error: null, currentTime: 42, duration: 100, timeControlStatus })

		fileUrl = { ...fileUrl, data: `${STREAM_URL}2` }
		rerender(freshElement())

		const next = player(`${STREAM_URL}2`)

		next.emit({ isLoaded: false, error: null })

		expect(next.seekTo).not.toHaveBeenCalled()

		next.emit({ isLoaded: true, error: null, currentTime: 0, duration: 100, timeControlStatus: "paused" })
		next.emit({ isLoaded: true, error: null, currentTime: 42, duration: 100, timeControlStatus })

		expect(next.seekTo.mock.calls).toEqual([[42]])
		expect(next.play).toHaveBeenCalledTimes(plays)
	})

	it("holds the provider only while a stream plays", () => {
		statusHolder.status = { ...statusHolder.status, timeControlStatus: "playing" }

		const { rerender, unmount } = renderAudio()
		const held = () => useHttpStore.getState().activeAudioStreams

		expect(held()).toBe(1)

		statusHolder.status = { ...statusHolder.status, timeControlStatus: "paused" }
		rerender(freshElement())

		expect(held()).toBe(0)

		statusHolder.status = { ...statusHolder.status, timeControlStatus: "waitingToPlayAtSpecifiedRate" }
		rerender(freshElement())

		expect(held()).toBe(1)

		fileUrl = { ...fileUrl, data: LOCAL_URI }
		rerender(freshElement())

		expect(held()).toBe(0)

		fileUrl = { ...fileUrl, data: STREAM_URL }
		rerender(freshElement())
		unmount()

		expect(held()).toBe(0)
	})

	it("recovers the provider when a stream resumes in the background", () => {
		statusHolder.status = { ...statusHolder.status, timeControlStatus: "paused" }

		const { rerender } = renderAudio()

		AppState.currentState = "background"
		statusHolder.status = { ...statusHolder.status, timeControlStatus: "playing" }
		rerender(freshElement())

		expect(mockEnsureHttpProviderHealthy).toHaveBeenCalledTimes(1)
	})
})
