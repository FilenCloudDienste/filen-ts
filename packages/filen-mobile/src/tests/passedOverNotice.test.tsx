// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { act, cleanup, render } from "@testing-library/react"

const app = vi.hoisted(() => ({ unlockedForeground: true }))

vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))
vi.mock("@/lib/decryption", () => ({ driveItemDisplayName: vi.fn() }))
vi.mock("@/hooks/useIsUnlockedForeground", () => ({ default: () => app.unlockedForeground }))
vi.mock("react-i18next", () => {
	const t = (key: string, options: Record<string, unknown>) => `${key} ${JSON.stringify(options)}`

	return { useTranslation: () => ({ t }) }
})

import PassedOverNotice from "@/features/audio/components/passedOverNotice"
import alerts from "@/lib/alerts"
import events from "@/lib/events"

const track = (name: string) => ({ uuid: `uuid-${name}`, name })

const passOver = (names: string[], stopped: boolean) =>
	act(() => {
		events.emit("audioTracksPassedOver", { tracks: names.map(track), stopped })
	})

const shown = () => vi.mocked(alerts.notice).mock.calls.map(call => call[0])

describe("PassedOverNotice", () => {
	beforeEach(() => {
		app.unlockedForeground = true
		vi.mocked(alerts.notice).mockClear()
	})

	afterEach(cleanup)

	it("names one track and counts several, skipped or stopped at", () => {
		render(<PassedOverNotice />)

		passOver(["a"], false)
		passOver(["a", "b"], false)
		passOver(["a"], true)
		passOver(["a", "b", "c"], true)

		expect(shown()).toEqual([
			'audio_track_skipped {"name":"a"}',
			'audio_tracks_skipped {"count":2}',
			'audio_track_unplayable {"name":"a"}',
			'audio_tracks_unplayable {"count":3}'
		])
	})

	it("holds what happens in the background or behind the lock for one notice on return", () => {
		app.unlockedForeground = false

		const { rerender } = render(<PassedOverNotice />)

		passOver(["a"], false)
		passOver(["a", "b"], true)

		expect(shown()).toEqual([])

		app.unlockedForeground = true
		rerender(<PassedOverNotice />)

		expect(shown()).toEqual(['audio_tracks_unplayable {"count":2}'])

		app.unlockedForeground = false
		rerender(<PassedOverNotice />)
		app.unlockedForeground = true
		rerender(<PassedOverNotice />)

		expect(shown()).toHaveLength(1)
	})
})
