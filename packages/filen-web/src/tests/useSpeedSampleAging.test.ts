// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, renderHook } from "@testing-library/react"
import { useSpeedSampleAging, useTransfersAggregate, useTransfersStore, type Transfer } from "@/features/transfers/store/useTransfersStore"

function uploading(id: string): Transfer {
	return {
		id,
		direction: "upload",
		name: "file.txt",
		size: 1_000,
		bytesTransferred: 0,
		status: "uploading",
		paused: false,
		parentUuid: null,
		startedAt: 0
	}
}

beforeEach(() => {
	vi.useFakeTimers()
	vi.setSystemTime(10_000)
	useTransfersStore.setState({ transfers: [], speedSamples: [], rowSpeedSamples: {} })
})

afterEach(() => {
	cleanup()
	vi.useRealTimers()
})

describe("useSpeedSampleAging", () => {
	it("runs no timer while no window holds samples", () => {
		renderHook(() => {
			useSpeedSampleAging()
		})

		expect(vi.getTimerCount()).toBe(0)
	})

	it("ages a stalled transfer's samples out, then stops ticking", () => {
		useTransfersStore.setState({ transfers: [uploading("a")] })

		renderHook(() => {
			useSpeedSampleAging()
		})

		act(() => {
			useTransfersStore.getState().setProgress("a", 100)
			vi.advanceTimersByTime(500)
			useTransfersStore.getState().setProgress("a", 200)
		})

		expect(vi.getTimerCount()).toBe(1)

		act(() => {
			vi.advanceTimersByTime(21_000)
		})

		expect(useTransfersStore.getState().rowSpeedSamples).toEqual({})
		expect(useTransfersStore.getState().speedSamples).toEqual([])
		expect(vi.getTimerCount()).toBe(0)
	})
})

describe("useTransfersAggregate", () => {
	it("renders once per store write while a transfer is stalled, though every read of the clock differs", () => {
		let now = 10_000
		let renders = 0
		const clock = vi.spyOn(Date, "now").mockImplementation(() => now++)

		useTransfersStore.setState({
			transfers: [{ ...uploading("a"), bytesTransferred: 200 }],
			speedSamples: [
				{ timestamp: 1_000, totalBytes: 0 },
				{ timestamp: 5_000, totalBytes: 200 }
			]
		})

		const { result } = renderHook(() => {
			renders++

			return useTransfersAggregate()
		})

		expect(renders).toBe(1)
		expect(result.current).toMatchObject({ activeCount: 1, percent: 20 })
		expect(result.current.speed).toBeGreaterThan(0)

		act(() => {
			useTransfersStore.getState().add(uploading("b"))
		})

		expect(renders).toBe(2)
		expect(result.current).toMatchObject({ activeCount: 2, percent: 10 })

		clock.mockRestore()
	})
})
