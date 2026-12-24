// @vitest-environment jsdom

// The tree tells a level waiting for the connection by "pending, not fetching": the levels as the real query hook
// hands them over must never look so while a first read runs.
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@testing-library/react"
import { onlineManager } from "@tanstack/react-query"
import type { NormalDirsAndFiles } from "@filen/sdk-rs"

const { listDirectory } = vi.hoisted(() => ({
	listDirectory: vi.fn<(target: unknown) => Promise<NormalDirsAndFiles>>(() => Promise.resolve({ dirs: [], files: [] }))
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { listDirectory } }))
vi.mock("@/queries/client", async () => ({ queryClient: (await import("@/tests/testQueryClient")).createTestQueryClient() }))

import { queryClient } from "@/queries/client"
import { queryClientWrapper } from "@/tests/testQueryClient"
import { useDirectoryTreeLevelsQuery } from "@/features/drive/queries/drive"
import { treeLevelLoading } from "@/features/drive/lib/directoryTree.logic"
import { testUuid } from "@/tests/support/uuid"

afterEach(() => {
	onlineManager.setOnline(true)
	queryClient.clear()
})

function renderLevels(parents: readonly (string | null)[]) {
	// Each render's levels: whether each one is loading, null for one that is no longer pending.
	const seen: (boolean | null)[][] = []
	const view = renderHook(
		({ observed }) => {
			seen.push(useDirectoryTreeLevelsQuery(observed).map(level => (level.status === "pending" ? treeLevelLoading(level) : null)))
		},
		{ initialProps: { observed: parents }, wrapper: queryClientWrapper(queryClient) }
	)

	return { seen, rerender: view.rerender }
}

describe("a tree level's first read", () => {
	it("is loading from its first render while online, for a level added later too", async () => {
		const { seen, rerender } = renderLevels([null])

		expect(seen[0]).toEqual([true])

		rerender({ observed: [null, testUuid("opened")] })

		await waitFor(() => {
			expect(seen.at(-1)).toEqual([null, null])
		})

		expect(seen.flat()).not.toContain(false)
	})

	it("is not loading offline, and is once the connection returns", async () => {
		onlineManager.setOnline(false)

		const { seen } = renderLevels([null])

		await waitFor(() => {
			expect(seen.at(-1)).toEqual([false])
		})

		expect(seen.flat()).not.toContain(true)

		let answer: (listing: NormalDirsAndFiles) => void = () => undefined

		listDirectory.mockReturnValueOnce(
			new Promise(resolve => {
				answer = resolve
			})
		)
		act(() => {
			onlineManager.setOnline(true)
		})

		await waitFor(() => {
			expect(seen.at(-1)).toEqual([true])
		})

		answer({ dirs: [], files: [] })

		await waitFor(() => {
			expect(seen.at(-1)).toEqual([null])
		})
	})
})
