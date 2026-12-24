// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"

// The file entry's read is held until the test releases it, so changes can land before the load does.
const { kvStore, held } = vi.hoisted(() => ({
	kvStore: new Map<string, unknown>(),
	held: { release: (): void => undefined, gate: null as Promise<void> | null }
}))

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: async (key: string) => {
		if (key.startsWith("spreadsheet.sizes.v1.") && held.gate !== null) {
			await held.gate
		}

		return kvStore.get(key) ?? null
	},
	kvSetJson: (key: string, value: unknown) => {
		kvStore.set(key, value)

		return Promise.resolve()
	},
	kvDelete: (key: string) => {
		kvStore.delete(key)

		return Promise.resolve()
	}
}))

import { useSizeLayer, type SizeLayerHandle } from "@/features/spreadsheet/hooks/useSizeLayer"

const KEY = { kind: "stable", id: "f1" } as const

function stored(): unknown {
	return kvStore.get("spreadsheet.sizes.v1.f1")
}

function sorted(cols: Iterable<[number, number]> | undefined): [number, number][] {
	return [...(cols ?? [])].sort((a, b) => a[0] - b[0])
}

function storedCols(): [number, number][] {
	return sorted((stored() as { sheets: Record<string, { cols: [number, number][] }> } | undefined)?.sheets["0"]?.cols)
}

const insertAt = (at: number) => ({ type: "insert", axis: "cols", at, count: 1 }) as const
const deleteAt = (at: number) => ({ type: "delete", axis: "cols", at, count: 1 }) as const

async function settle(): Promise<void> {
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, 0))
	})
}

beforeEach(() => {
	kvStore.clear()
	held.gate = null
})

describe("useSizeLayer", () => {
	it("keeps both of two changes made before a re-render", async () => {
		const { result } = renderHook(() => useSizeLayer(KEY))

		await settle()

		act(() => {
			result.current.update(0, "cols", [[1, 80]])
			result.current.update(0, "cols", [[2, 90]])
		})
		await settle()

		expect([...(result.current.layer.get(0)?.cols ?? [])]).toEqual([
			[1, 80],
			[2, 90]
		])
		expect(stored()).toEqual({
			sheets: {
				"0": {
					cols: [
						[1, 80],
						[2, 90]
					],
					rows: []
				}
			}
		})
	})

	it("keeps the stored sizes when a change lands before they load", async () => {
		kvStore.set("spreadsheet.sizes.v1.f1", { sheets: { "0": { cols: [[0, 50]], rows: [] } } })
		held.gate = new Promise(resolve => {
			held.release = resolve
		})

		const { result } = renderHook(() => useSizeLayer(KEY))

		act(() => {
			result.current.update(0, "cols", [[3, 70]])
		})

		// Nothing is written over the stored entry before it has been read.
		expect(stored()).toEqual({ sheets: { "0": { cols: [[0, 50]], rows: [] } } })

		held.release()
		await settle()

		expect(stored()).toEqual({
			sheets: {
				"0": {
					cols: [
						[0, 50],
						[3, 70]
					],
					rows: []
				}
			}
		})
	})

	it("honours a reset made before the stored sizes load", async () => {
		kvStore.set("spreadsheet.sizes.v1.f1", { sheets: { "0": { cols: [[0, 50]], rows: [] } } })
		held.gate = new Promise(resolve => {
			held.release = resolve
		})

		const { result } = renderHook(() => useSizeLayer(KEY))

		act(() => {
			result.current.update(0, "cols", [[0, null]])
		})
		held.release()
		await settle()

		expect(result.current.layer.get(0)).toBeUndefined()
		expect(stored()).toBeUndefined()
	})

	describe("with rows or columns moved", () => {
		const unmoved: [number, number][] = [
			[1, 300],
			[2, 40]
		]

		// The file open, with `unmoved` kept beside it.
		async function opened() {
			kvStore.set("spreadsheet.sizes.v1.f1", { sheets: { "0": { cols: unmoved, rows: [] } } })

			const view = renderHook(() => useSizeLayer(KEY))

			await settle()

			return {
				...view,
				shown: () => sorted(view.result.current.layer.get(0)?.cols),
				act: async (run: (handle: SizeLayerHandle) => void) => {
					act(() => {
						run(view.result.current)
					})
					await settle()
				}
			}
		}

		it("stores a shift with the save of its content, never before", async () => {
			const view = await opened()

			await view.act(sizes => {
				sizes.follow(0, { ...deleteAt(0), revert: false })
			})

			expect(view.shown()).toEqual([
				[0, 300],
				[1, 40]
			])
			expect(storedCols()).toEqual(unmoved)

			let store = (): void => undefined

			await view.act(sizes => {
				store = sizes.capture()
			})
			expect(storedCols()).toEqual(unmoved)

			// The view may close as its save ends.
			view.unmount()
			store()
			await settle()

			expect(storedCols()).toEqual([
				[0, 300],
				[1, 40]
			])
		})

		it("leaves the stored sizes alone when the shift is never saved", async () => {
			const view = await opened()

			await view.act(sizes => {
				sizes.follow(0, { ...deleteAt(1), revert: false })
			})
			view.unmount()
			await settle()

			expect(storedCols()).toEqual(unmoved)
		})

		it("stores a resize made after an unsaved shift where the stored content has it", async () => {
			const view = await opened()

			await view.act(sizes => {
				sizes.follow(0, { ...deleteAt(0), revert: false })
				sizes.follow(0, { ...insertAt(1), revert: false })
				// The inserted column, the old third (reset) and the old fifth.
				sizes.update(0, "cols", [
					[1, 70],
					[2, null],
					[4, 90]
				])
			})

			expect(view.shown()).toEqual([
				[0, 300],
				[1, 70],
				[4, 90]
			])
			expect(storedCols()).toEqual([
				[1, 300],
				[4, 90]
			])
		})

		it("keeps a shift made while its save was stored for the next one", async () => {
			const view = await opened()
			let store = (): void => undefined

			await view.act(sizes => {
				sizes.follow(0, { ...deleteAt(0), revert: false })
				store = sizes.capture()
				sizes.follow(0, { ...insertAt(0), revert: false })
				sizes.update(0, "cols", [
					[0, 50],
					[3, 60]
				])
				store()
			})

			expect(view.shown()).toEqual([
				[0, 50],
				[1, 300],
				[2, 40],
				[3, 60]
			])
			expect(storedCols()).toEqual([
				[0, 300],
				[1, 40],
				[2, 60]
			])
		})

		it("stores the saved shift although it was undone meanwhile", async () => {
			const view = await opened()
			let store = (): void => undefined

			await view.act(sizes => {
				sizes.follow(0, { ...deleteAt(0), revert: false })
				store = sizes.capture()
				sizes.follow(0, { ...deleteAt(0), revert: true })
				store()
			})

			expect(view.shown()).toEqual([
				[1, 300],
				[2, 40]
			])
			expect(storedCols()).toEqual([
				[0, 300],
				[1, 40]
			])
		})

		it("holds an undo past the save back as another unsaved shift, until it is redone", async () => {
			const view = await opened()
			const saved = [
				[0, 300],
				[1, 40]
			]

			await view.act(sizes => {
				sizes.follow(0, { ...deleteAt(0), revert: false })
				sizes.capture()()
				sizes.follow(0, { ...deleteAt(0), revert: true })
			})
			expect(storedCols()).toEqual(saved)

			await view.act(sizes => {
				sizes.follow(0, { ...deleteAt(0), revert: false })
				sizes.update(0, "cols", [[1, 45]])
			})
			expect(view.shown()).toEqual([
				[0, 300],
				[1, 45]
			])
			expect(storedCols()).toEqual([
				[0, 300],
				[1, 45]
			])
		})

		it("shows a saved inserted column's size again once its undo is redone", async () => {
			const view = await opened()
			const saved = [
				[1, 70],
				[2, 300],
				[3, 40]
			]

			await view.act(sizes => {
				sizes.follow(0, { ...insertAt(1), revert: false })
				sizes.update(0, "cols", [[1, 70]])
				sizes.capture()()
				sizes.follow(0, { ...insertAt(1), revert: true })
				sizes.follow(0, { ...insertAt(1), revert: false })
			})
			expect(view.shown()).toEqual(saved)

			await view.act(sizes => {
				sizes.capture()()
			})
			expect(storedCols()).toEqual(saved)
		})

		it("shows an inserted column's size again when its undo is redone while its save is stored", async () => {
			const view = await opened()

			await view.act(sizes => {
				sizes.follow(0, { ...insertAt(1), revert: false })
				sizes.update(0, "cols", [[1, 70]])

				const store = sizes.capture()

				sizes.follow(0, { ...insertAt(1), revert: true })
				sizes.follow(0, { ...insertAt(1), revert: false })
				store()
			})

			expect(view.shown()).toEqual([
				[1, 70],
				[2, 300],
				[3, 40]
			])
			expect(storedCols()).toEqual(view.shown())
		})

		it("keeps a size on its column when one of two deletes at one place is undone past a save", async () => {
			const view = await opened()

			await view.act(sizes => {
				sizes.update(0, "cols", [[2, null]])
				sizes.follow(0, { ...deleteAt(1), revert: false })
				sizes.follow(0, { ...deleteAt(1), revert: false })
				sizes.capture()()
				sizes.follow(0, { ...deleteAt(1), revert: true })
				sizes.capture()()
			})
			expect(storedCols()).toEqual([])

			await view.act(sizes => {
				sizes.follow(0, { ...deleteAt(1), revert: true })
				sizes.capture()()
			})
			expect(storedCols()).toEqual([[1, 300]])
		})

		it("shows the stored sizes again once every unsaved shift is undone, and stores resizes at once", async () => {
			const view = await opened()

			await view.act(sizes => {
				// Twice the same column: the second delete takes no size out.
				sizes.follow(0, { ...deleteAt(1), revert: false })
				sizes.update(0, "cols", [[1, null]])
				sizes.follow(0, { ...deleteAt(1), revert: false })
				sizes.follow(0, { ...deleteAt(1), revert: true })
				sizes.follow(0, { ...deleteAt(1), revert: true })
			})
			expect(view.shown()).toEqual([[1, 300]])

			await view.act(sizes => {
				sizes.update(0, "cols", [[2, 80]])
			})
			expect(storedCols()).toEqual([
				[1, 300],
				[2, 80]
			])
		})

		it("replays a shift made before the stored sizes load without storing it", async () => {
			kvStore.set("spreadsheet.sizes.v1.f1", { sheets: { "0": { cols: unmoved, rows: [] } } })
			held.gate = new Promise(resolve => {
				held.release = resolve
			})

			const { result } = renderHook(() => useSizeLayer(KEY))

			act(() => {
				result.current.follow(0, { ...deleteAt(0), revert: false })
			})
			held.release()
			await settle()

			expect(sorted(result.current.layer.get(0)?.cols)).toEqual([
				[0, 300],
				[1, 40]
			])
			expect(storedCols()).toEqual(unmoved)
		})
	})
})
