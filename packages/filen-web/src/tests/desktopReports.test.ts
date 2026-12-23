// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest"

// The shell's bridge is read once, as lib/desktop.ts loads.
const app = vi.hoisted(() => {
	const app = { setUnloadHolds: vi.fn(), setAudioPlaying: vi.fn() }

	Object.defineProperty(window, "desktop", {
		configurable: true,
		value: { platform: "linux", app, onWindowState: () => () => undefined }
	})

	return app
})

vi.mock("@/lib/storage/kvBestEffort", () => ({ kvLoadOnce: () => () => Promise.resolve(), kvSetJsonQuiet: vi.fn() }))

const { holdUnload } = await import("@/lib/unloadGuard")
const { holdPageForPlayback } = await import("@/lib/desktop")
const { useAudioStore } = await import("@/features/audio/store/useAudioStore")

beforeEach(() => {
	vi.clearAllMocks()
})

describe("desktop shell reports", () => {
	it("reports every unload hold count change", () => {
		const releaseFirst = holdUnload()
		const releaseSecond = holdUnload()

		releaseFirst()
		releaseFirst()
		releaseSecond()

		expect(app.setUnloadHolds.mock.calls).toEqual([[1], [2], [1], [0]])
	})

	it("reports audio playback only when it starts or stops", () => {
		const { setStatus } = useAudioStore.getState()

		setStatus("loading")
		setStatus("playing")
		setStatus("paused")
		setStatus("idle")

		expect(app.setAudioPlaying.mock.calls).toEqual([[true], [false]])
	})
	it("keeps reporting playback while another player still holds it", () => {
		const { setStatus } = useAudioStore.getState()

		setStatus("playing")

		const release = holdPageForPlayback()

		// The audio player gives way to a video that started.
		setStatus("paused")
		expect(app.setAudioPlaying.mock.calls).toEqual([[true]])

		release()
		release()
		expect(app.setAudioPlaying.mock.calls).toEqual([[true], [false]])

		setStatus("playing")
		setStatus("idle")
		expect(app.setAudioPlaying.mock.calls).toEqual([[true], [false], [true], [false]])
	})
})
