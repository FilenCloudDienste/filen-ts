// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { cleanup, fireEvent, render } from "@testing-library/react"
import { createElement, type ReactNode } from "react"

const mocks = vi.hoisted(() => ({
	state: {
		queueItem: null as unknown,
		loading: false,
		status: null as { playing: boolean; currentTime: number; duration: number } | null,
		loopMode: "none",
		shuffleEnabled: false
	},
	shownPlaying: false,
	holdsCurrent: false,
	audio: {
		next: vi.fn(async () => {}),
		previous: vi.fn(async () => {}),
		pause: vi.fn(),
		resume: vi.fn(),
		seek: vi.fn(async () => {}),
		clearQueue: vi.fn(async () => {}),
		setShuffleEnabled: vi.fn(async () => {}),
		setLoopMode: vi.fn(async () => {})
	},
	metadataQuery: { status: "pending", data: undefined as unknown }
}))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@/features/audio/audio", () => ({
	default: mocks.audio,
	useAudio: () => mocks.state,
	useAudioShownPlaying: () => mocks.shownPlaying,
	useAudioHoldsCurrent: () => mocks.holdsCurrent
}))
vi.mock("@/features/audio/queries/useCachedAudioMetadata.query", () => ({ default: () => mocks.metadataQuery }))
vi.mock("@/lib/decryption", () => ({ driveItemDisplayName: () => "display.mp3" }))
vi.mock("react-native", () => ({
	ActivityIndicator: ({ accessibilityLabel }: { accessibilityLabel?: string }) =>
		createElement("span", { "data-testid": "spinner", "aria-label": accessibilityLabel })
}))
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }))
vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: () => ({ color: "#000" }) }))
vi.mock("@/components/ui/view", () => {
	const Box = ({ children }: { children?: ReactNode }) => createElement("div", null, children)

	return { default: Box, CrossGlassContainerView: Box }
})
vi.mock("@/components/ui/text", () => ({ default: ({ children }: { children?: ReactNode }) => createElement("span", null, children) }))
vi.mock("@/components/ui/audioThumbnail", () => ({ default: () => null }))
vi.mock("@/components/ui/pressables", () => ({
	PressableScale: ({
		children,
		onPress,
		enabled,
		accessibilityLabel,
		accessibilityRole,
		accessibilityState
	}: {
		children?: ReactNode
		onPress?: () => void
		enabled?: boolean
		accessibilityLabel?: string
		accessibilityRole?: string
		accessibilityState?: { selected?: boolean }
	}) =>
		createElement(
			"button",
			{
				"data-enabled": String(enabled !== false),
				"data-role": accessibilityRole,
				"data-selected": accessibilityState?.selected === undefined ? undefined : String(accessibilityState.selected),
				"aria-label": accessibilityLabel,
				onClick: onPress
			},
			children
		)
}))
vi.mock("@expo/vector-icons/Ionicons", () => ({ default: ({ name }: { name: string }) => createElement("i", { "data-icon": name }) }))
vi.mock("@/components/drivePreview/previewAudio", () => ({
	AudioSlider: ({ currentTime, duration, onSeek }: { currentTime: number; duration: number; onSeek: (seconds: number) => void }) =>
		createElement("div", { "data-testid": "slider", "data-time": currentTime, "data-duration": duration, onClick: () => onSeek(30) }),
	FONT_TABULAR_NUMS: {}
}))

import PlaylistToolbar from "@/features/audio/components/playlistToolbar"

const TARGET = {
	playlistUuid: "pl",
	item: { type: "file", data: { uuid: "target", undecryptable: false, decryptedMeta: { name: "Target Track.mp3" } } }
}

function buttonWithIcon(container: HTMLElement, icon: string): HTMLButtonElement {
	const button = container.querySelector(`i[data-icon="${icon}"]`)?.closest("button")

	if (!button) {
		throw new Error(`no button with icon ${icon}`)
	}

	return button
}

beforeEach(() => {
	vi.clearAllMocks()
	mocks.state = {
		queueItem: TARGET,
		loading: true,
		status: { playing: false, currentTime: 80, duration: 200 },
		loopMode: "none",
		shuffleEnabled: false
	}
	mocks.shownPlaying = true
	mocks.holdsCurrent = false
	mocks.metadataQuery = { status: "pending", data: undefined }
})

afterEach(() => {
	cleanup()
})

describe("PlaylistToolbar while a track loads", () => {
	it("shows the target track instead of 'not playing'", () => {
		const { container } = render(<PlaylistToolbar />)

		expect(container.textContent).toContain("Target Track.mp3")
		expect(container.textContent).not.toContain("not_playing")
		expect(container.querySelector('[data-testid="spinner"]')?.getAttribute("aria-label")).toBe("audio_loading_track")
	})

	it("shows the target's cached metadata when its sidecar exists", () => {
		mocks.metadataQuery = { status: "success", data: { title: "Cached Title", artist: "Cached Artist", cachedAt: 1 } }

		const { container } = render(<PlaylistToolbar />)

		expect(container.textContent).toContain("Cached Title")
		expect(container.textContent).toContain("Cached Artist")
	})

	it("keeps skip, pause and close usable, and pressing them reaches the player", () => {
		const { container } = render(<PlaylistToolbar />)

		for (const icon of ["play-skip-forward", "play-skip-back", "pause", "close"]) {
			expect(buttonWithIcon(container, icon).dataset["enabled"]).toBe("true")
		}

		fireEvent.click(buttonWithIcon(container, "play-skip-forward"))
		fireEvent.click(buttonWithIcon(container, "play-skip-back"))
		fireEvent.click(buttonWithIcon(container, "pause"))

		expect(mocks.audio.next).toHaveBeenCalled()
		expect(mocks.audio.previous).toHaveBeenCalled()
		expect(mocks.audio.pause).toHaveBeenCalled()
	})

	it("does not show the outgoing track's progress", () => {
		const { getByTestId } = render(<PlaylistToolbar />)

		expect(getByTestId("slider").dataset["time"]).toBe("0")
		expect(getByTestId("slider").dataset["duration"]).toBe("0")
	})

	it("resumes when the shown state is paused", () => {
		mocks.shownPlaying = false

		const { container } = render(<PlaylistToolbar />)

		fireEvent.click(buttonWithIcon(container, "play"))

		expect(mocks.audio.resume).toHaveBeenCalled()
	})
})

describe("PlaylistToolbar seek and progress gate", () => {
	it("ignores a seek while the player does not hold the current track", () => {
		const { getByTestId } = render(<PlaylistToolbar />)

		fireEvent.click(getByTestId("slider"))

		expect(mocks.audio.seek).not.toHaveBeenCalled()
	})

	it("shows 0 progress on a mismatch even when not loading (after a bailed load)", () => {
		mocks.state = { ...mocks.state, loading: false }

		const { getByTestId } = render(<PlaylistToolbar />)

		expect(getByTestId("slider").dataset["time"]).toBe("0")
	})
})

describe("PlaylistToolbar while playing", () => {
	beforeEach(() => {
		mocks.state = { ...mocks.state, loading: false, status: { playing: true, currentTime: 80, duration: 200 } }
		mocks.holdsCurrent = true
	})

	it("shows real progress, no spinner, and seeks", () => {
		const { getByTestId, container } = render(<PlaylistToolbar />)

		expect(getByTestId("slider").dataset["time"]).toBe("80")
		expect(getByTestId("slider").dataset["duration"]).toBe("200")
		expect(container.querySelector('[data-testid="spinner"]')).toBeNull()

		fireEvent.click(getByTestId("slider"))

		expect(mocks.audio.seek).toHaveBeenCalledWith(30)
	})

	it("labels its controls for screen readers", () => {
		const { container } = render(<PlaylistToolbar />)
		const labels = Array.from(container.querySelectorAll("button")).map(button => button.getAttribute("aria-label"))

		expect(labels).toEqual(expect.arrayContaining(["audio_clear_queue", "audio_previous_track", "pause", "audio_next_track"]))
	})

	it("gives every control a role and a label", () => {
		const { container } = render(<PlaylistToolbar />)
		const buttons = Array.from(container.querySelectorAll("button"))

		expect(buttons).toHaveLength(6)

		for (const button of buttons) {
			expect(button.dataset["role"]).toBe("button")
			expect(button.getAttribute("aria-label")).toBeTruthy()
		}
	})

	it.each([true, false])("exposes shuffle as a control with selected=%s", shuffleEnabled => {
		mocks.state = { ...mocks.state, shuffleEnabled }

		const { container } = render(<PlaylistToolbar />)
		const button = buttonWithIcon(container, "shuffle-outline")

		expect(button.getAttribute("aria-label")).toBe("audio_shuffle")
		expect(button.dataset["selected"]).toBe(String(shuffleEnabled))
	})

	it.each([
		["none", "audio_repeat_off"],
		["queue", "audio_repeat_all"],
		["track", "audio_repeat_track"]
	])("names the repeat mode %s in the label", (loopMode, label) => {
		mocks.state = { ...mocks.state, loopMode }

		const { container } = render(<PlaylistToolbar />)

		expect(buttonWithIcon(container, "repeat-outline").getAttribute("aria-label")).toBe(label)
	})
})

describe("PlaylistToolbar without a queue item", () => {
	it("disables every control and shows not playing", () => {
		mocks.state = { ...mocks.state, queueItem: null, loading: false }
		mocks.shownPlaying = false

		const { container } = render(<PlaylistToolbar />)

		for (const icon of ["play-skip-forward", "play-skip-back", "play", "close"]) {
			expect(buttonWithIcon(container, icon).dataset["enabled"]).toBe("false")
		}

		expect(container.textContent).toContain("not_playing")
	})
})
