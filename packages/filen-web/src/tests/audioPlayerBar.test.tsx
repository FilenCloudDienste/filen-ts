// @vitest-environment jsdom

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import "@/lib/i18n"
import type { AnyFile } from "@filen/sdk-rs"
import type { QueueTrack } from "@/features/audio/store/audioQueue"

// The real singleton wires the DOM element, the Media Session and kv on import: only what the bar and its queue popover
// call is stubbed, and a clear empties the store as the engine does.
const { audioEngine, audioMediaSession } = vi.hoisted(() => ({
	audioEngine: { clearQueue: vi.fn(), queueSnapshot: vi.fn(() => null) },
	audioMediaSession: { active: true }
}))

vi.mock("@/features/audio/lib/audioEngine", () => ({ audioEngine, audioMediaSession }))
vi.mock("@/features/audio/lib/playlists", () => ({ queueTracksFromPlaylist: vi.fn() }))
vi.mock("@/features/audio/lib/formatFailureNotice", () => ({ playbackErrorLabel: () => "" }))
vi.mock("@/lib/storage/preference", () => ({
	kvPreference: () => ({ get: () => new Promise(() => undefined), set: () => Promise.resolve() })
}))

const { useAudioStore } = await import("@/features/audio/store/useAudioStore")
const { AudioPlayerBar } = await import("@/features/audio/components/audioPlayerBar")
const { AUDIO_ACTIONS } = await import("@/features/audio/lib/keymap")
const { MEDIA_ACTIONS } = await import("@/lib/media/keymap")
const { registerAction } = await import("@/lib/keymap/registry")

const TRACK: QueueTrack = {
	uuid: "t1",
	name: "one.mp3",
	mime: "audio/mpeg",
	contentType: "audio/mpeg",
	file: {} as unknown as AnyFile
}

beforeAll(() => {
	for (const def of [...AUDIO_ACTIONS, ...MEDIA_ACTIONS]) {
		// Unassigned by default: bound here as a user binds it.
		registerAction(def.id === "audio.toggleQueue" ? { ...def, defaultCombo: "alt+q" } : def)
	}
})

beforeEach(() => {
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe(): void {
				return undefined
			}
			unobserve(): void {
				return undefined
			}
			disconnect(): void {
				return undefined
			}
		}
	)
	audioMediaSession.active = true
	audioEngine.clearQueue.mockImplementation(() => {
		useAudioStore.getState().reset()
	})
	useAudioStore.setState({ queue: [TRACK], currentIndex: 0, status: "paused" })
})

afterEach(() => {
	cleanup()
	document.body.replaceChildren()
	useAudioStore.getState().reset()
})

function queueShown(): boolean {
	return document.querySelector('[data-slot="popover-content"][data-open]') !== null
}

async function pressQueueKey(): Promise<void> {
	const key = { key: "q", code: "KeyQ", altKey: true }

	await act(async () => {
		const target = document.activeElement ?? document.body

		fireEvent.keyDown(target, key)
		fireEvent.keyUp(target, key)
		await Promise.resolve()
	})
}

function openLayer(role: "dialog" | "menu"): void {
	const layer = document.createElement("div")

	layer.setAttribute("role", role)
	layer.setAttribute("data-open", "")
	document.body.append(layer)
}

describe("the queue popover's key", () => {
	it("opens the queue and closes it again", async () => {
		render(<AudioPlayerBar />)

		await pressQueueKey()
		expect(queueShown()).toBe(true)

		await pressQueueKey()
		expect(queueShown()).toBe(false)

		await pressQueueKey()
		expect(queueShown()).toBe(true)
	})

	it.each(["dialog", "menu"] as const)("stands down under another open %s, the queue shown or not", async role => {
		render(<AudioPlayerBar />)

		await pressQueueKey()
		openLayer(role)
		await pressQueueKey()
		expect(queueShown()).toBe(true)

		cleanup()
		render(<AudioPlayerBar />)
		await pressQueueKey()
		expect(queueShown()).toBe(false)
	})

	it("stands down while a video player holds the Media Session, and with no queue", async () => {
		render(<AudioPlayerBar />)

		audioMediaSession.active = false
		await pressQueueKey()
		expect(queueShown()).toBe(false)

		audioMediaSession.active = true
		act(() => {
			useAudioStore.setState({ queue: [] })
		})
		await pressQueueKey()
		act(() => {
			useAudioStore.setState({ queue: [TRACK] })
		})
		expect(queueShown()).toBe(false)
	})
})

describe("the queue popover after a clear", () => {
	it("stays closed when the next queue brings the bar back", () => {
		render(<AudioPlayerBar />)

		fireEvent.click(screen.getByRole("button", { name: "Show queue" }))
		expect(queueShown()).toBe(true)

		fireEvent.click(screen.getByRole("button", { name: "Clear queue" }))
		expect(screen.queryByRole("region")).toBeNull()

		act(() => {
			useAudioStore.setState({ queue: [TRACK], currentIndex: 0 })
		})

		expect(screen.getByRole("region")).toBeTruthy()
		expect(queueShown()).toBe(false)
	})
})
