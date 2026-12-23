// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { cleanup, fireEvent, render } from "@testing-library/react"
import { createElement, type ReactNode } from "react"
import type { AudioStatus } from "expo-audio"

const mocks = vi.hoisted(() => ({
	queueItem: null as unknown,
	shownPlaying: false,
	loading: false,
	status: null as AudioStatus | null,
	holdsCurrent: false,
	audio: {
		pause: vi.fn(),
		resume: vi.fn(),
		getStatus: () => mocks.status,
		holdsCurrent: () => mocks.holdsCurrent
	},
	progress: {
		initial: -1,
		subscribe: null as ((onNext: (next: number) => void) => () => void) | null
	}
}))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@/lib/router", () => ({ router: { push: vi.fn() } }))
vi.mock("@/features/audio/audio", () => ({
	default: mocks.audio,
	useAudioQueue: () => ({ queueItem: mocks.queueItem }),
	useAudioShownPlaying: () => mocks.shownPlaying,
	useAudioLoading: () => mocks.loading
}))
vi.mock("@/features/audio/queries/useCachedAudioMetadata.query", () => ({ default: () => ({ status: "pending", data: undefined }) }))
vi.mock("@/lib/decryption", () => ({ driveItemDisplayName: () => "display.mp3" }))
vi.mock("react-native", () => ({
	ActivityIndicator: ({ accessibilityLabel }: { accessibilityLabel?: string }) =>
		createElement("span", { "data-testid": "spinner", "aria-label": accessibilityLabel })
}))
vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: () => ({ color: "#000" }) }))
vi.mock("@/components/ui/view", () => ({
	default: ({ children, className }: { children?: ReactNode; className?: string }) =>
		createElement("div", { "data-class": className }, children)
}))
vi.mock("@/components/ui/text", () => ({ default: ({ children }: { children?: ReactNode }) => createElement("span", null, children) }))
vi.mock("@/components/ui/audioThumbnail", () => ({ default: () => null }))
vi.mock("@/components/ui/pressables", () => ({
	PressableScale: ({
		children,
		onPress,
		className,
		accessibilityLabel,
		accessibilityRole
	}: {
		children?: ReactNode
		onPress?: () => void
		className?: string
		accessibilityLabel?: string
		accessibilityRole?: string
	}) =>
		createElement(
			"button",
			{ "aria-label": accessibilityLabel, role: accessibilityRole, "data-class": className, onClick: onPress },
			children
		)
}))
vi.mock("@expo/vector-icons/Ionicons", () => ({ default: ({ name }: { name: string }) => createElement("i", { "data-icon": name }) }))
vi.mock("@/components/floatingBar/progressBar", () => ({
	default: () => null,
	useProgressValue: (initial: number, subscribe: (onNext: (next: number) => void) => () => void) => {
		mocks.progress.initial = initial
		mocks.progress.subscribe = subscribe

		return { value: initial }
	}
}))

import AudioSlot from "@/components/floatingBar/audioSlot"
import events from "@/lib/events"
import { router } from "@/lib/router"

const TARGET = {
	playlistUuid: "pl",
	item: { type: "file", data: { uuid: "target", undecryptable: false, decryptedMeta: { name: "Target Track.mp3" } } }
}

function status(currentTime: number, duration: number): AudioStatus {
	return { isLoaded: true, playing: true, currentTime, duration } as AudioStatus
}

beforeEach(() => {
	vi.clearAllMocks()
	mocks.queueItem = TARGET
	mocks.shownPlaying = true
	mocks.loading = true
	mocks.status = status(50, 100)
	mocks.holdsCurrent = false
})

afterEach(() => {
	cleanup()
})

describe("AudioSlot", () => {
	it("renders nothing without a queue item", () => {
		mocks.queueItem = null

		const { container } = render(<AudioSlot />)

		expect(container.innerHTML).toBe("")
	})

	it("while loading: target title, a labelled spinner in a fixed 16pt box, and a usable pause", () => {
		const { container } = render(<AudioSlot />)
		const spinner = container.querySelector('[data-testid="spinner"]')

		expect(container.textContent).toContain("Target Track.mp3")
		expect(spinner?.getAttribute("aria-label")).toBe("audio_loading_track")
		expect(spinner?.parentElement?.getAttribute("data-class")).toContain("size-4")

		const toggle = container.querySelector('button[aria-label="pause"]')

		expect(toggle?.querySelector('i[data-icon="pause"]')).not.toBeNull()

		fireEvent.click(toggle as Element)

		expect(mocks.audio.pause).toHaveBeenCalled()
	})

	it("when not loading: no spinner, and play resumes", () => {
		mocks.loading = false
		mocks.shownPlaying = false

		const { container } = render(<AudioSlot />)

		expect(container.querySelector('[data-testid="spinner"]')).toBeNull()

		fireEvent.click(container.querySelector('button[aria-label="play"]') as Element)

		expect(mocks.audio.resume).toHaveBeenCalled()
	})

	// iOS hides every descendant of an accessibility element, so a nested toggle is unreachable with VoiceOver.
	it("keeps play/pause outside the pressable that opens the playlists", () => {
		const { container } = render(<AudioSlot />)
		const toggle = container.querySelector('button[aria-label="pause"]')
		const body = [...container.querySelectorAll("button")].find(button => button.textContent?.includes("Target Track.mp3"))

		expect(toggle).not.toBeNull()
		expect(body).toBeDefined()
		expect(body?.contains(toggle)).toBe(false)
		expect(body?.getAttribute("role")).toBe("button")

		fireEvent.click(body as Element)

		expect(router.push).toHaveBeenCalledWith("/playlists")
		expect(mocks.audio.pause).not.toHaveBeenCalled()
	})

	it("gives play/pause a 44pt wide target next to the body, with no dead gap or padding between them", () => {
		const { container } = render(<AudioSlot />)
		const toggle = container.querySelector('button[aria-label="pause"]')
		const row = toggle?.parentElement

		expect(toggle?.getAttribute("data-class")?.split(" ")).toContain("w-11")
		expect(row?.getAttribute("data-class")).not.toMatch(/\b(?:p[xytrbl]?|gap)-|\bitems-/)
	})
})

describe("AudioProgressBar", () => {
	it("shows 0 while the player does not hold the current track and real progress once it does", () => {
		render(<AudioSlot />)

		// Seeded from the outgoing track's status: gated to 0.
		expect(mocks.progress.initial).toBe(0)

		const values: number[] = []
		const unsubscribe = mocks.progress.subscribe?.(next => values.push(next))

		events.emit("audioStatus", status(80, 100))

		expect(values.at(-1)).toBe(0)

		events.emit("audioHoldsCurrent", true)

		expect(values.at(-1)).toBe(0.8)

		events.emit("audioStatus", status(90, 100))

		expect(values.at(-1)).toBe(0.9)

		events.emit("audioHoldsCurrent", false)

		expect(values.at(-1)).toBe(0)

		unsubscribe?.()
	})

	it("seeds real progress when the player holds the current track", () => {
		mocks.holdsCurrent = true

		render(<AudioSlot />)

		expect(mocks.progress.initial).toBe(0.5)
	})
})
