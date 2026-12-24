import { describe, expect, it } from "vitest"
import { shareRows } from "@/queries/shareRows"

interface Row {
	id: string
	size: bigint
	meta: { name: string }
}

function row(id: string, name = id): Row {
	return { id, size: 1n, meta: { name } }
}

const byId = (item: Row): string => item.id

describe("shareRows", () => {
	const prev = ["a", "b", "c", "d", "e"].map(id => row(id))
	const [a, b, c, d, e] = prev as [Row, Row, Row, Row, Row]

	it("returns the previous list when every row is the same or equal, in the same order", () => {
		expect(shareRows(prev, [...prev], byId)).toBe(prev)
		expect(shareRows(prev, structuredClone(prev), byId)).toBe(prev)
	})

	it.each<[string, Row[]]>([
		["rows left", [b, d]],
		["a row was added first", [row("new"), a, b, c, d, e]],
		["rows changed places", [d, a, e, b, c]],
		["equal copies in another order", structuredClone([e, c, a, b])],
		["everything left", []]
	])("keeps each known row, in the new order: %s", (_, next) => {
		const shared = shareRows(prev, next, byId)

		expect(shared).toEqual(next)
		expect(shared.every(item => item.id === "new" || prev.includes(item))).toBe(true)
	})

	it("a changed row is new and keeps its unchanged parts, wherever it moved", () => {
		const shared = shareRows(prev, [b, c, { ...a, size: 2n, meta: { name: "a" } }, d, e], byId)

		expect(shared.map(byId)).toEqual(["b", "c", "a", "d", "e"])
		expect(shared[2]).not.toBe(a)
		expect(shared[2]?.meta).toBe(a.meta)
		expect([shared[0], shared[1], shared[3], shared[4]]).toEqual([b, c, d, e])
		expect(shared[3]).toBe(d)
	})
})
