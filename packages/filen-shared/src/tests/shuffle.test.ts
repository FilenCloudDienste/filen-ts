import { describe, expect, it } from "vitest"
import { buildLapShuffleOrder, buildShuffleOrder } from "@filen/shared"

// A seeded generator, so every shape of an order is visited.
function seeded(seed: number): () => number {
	let state = seed

	return () => {
		state = (state * 16807) % 2147483647

		return (state - 1) / 2147483646
	}
}

function sorted(order: number[]): number[] {
	return order.toSorted((a, b) => a - b)
}

describe("buildShuffleOrder", () => {
	it("pins the current index first and holds every index once", () => {
		const order = buildShuffleOrder(6, 3, seeded(7))

		expect(order[0]).toBe(3)
		expect(sorted(order)).toEqual([0, 1, 2, 3, 4, 5])
	})
})

describe("buildLapShuffleOrder", () => {
	it.each([2, 3, 7])("never starts a lap of %i with the finished index", length => {
		const random = seeded(7)

		for (let lap = 0; lap < 200; lap++) {
			const finished = lap % length
			const order = buildLapShuffleOrder(length, finished, random)

			expect(order[0]).not.toBe(finished)
			expect(sorted(order)).toEqual(Array.from({ length }, (_, i) => i))
		}
	})

	it("repeats the only index of a one-entry lap", () => {
		expect(buildLapShuffleOrder(1, 0)).toEqual([0])
	})
})
