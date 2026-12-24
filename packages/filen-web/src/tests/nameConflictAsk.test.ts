// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"

vi.mock("@/lib/sdk/client", () => ({ sdkApi: {} }))
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))

import "@/lib/i18n"
import { askNameConflicts, useNameConflictAsk } from "@/features/drive/lib/nameConflictAsk"
import type { ConflictOperation, NameConflict } from "@/features/drive/lib/nameConflicts"
import { queryClient } from "@/queries/client"
import { ACCOUNT_QUERY_KEY } from "@/queries/account"

const CONFLICTS: NameConflict[] = [{ index: 0, name: "report.pdf", isDirectory: false, existing: "file" }]

// What the prompt of `operation` says about a replaced file's version. Settled, so the next ask is shown.
async function versioningShown(operation: ConflictOperation): Promise<boolean | undefined> {
	const { result, unmount } = renderHook(() => useNameConflictAsk())
	const asked = askNameConflicts({ operation, parentUuid: null, conflicts: CONFLICTS })

	await vi.waitFor(() => {
		expect(result.current?.operation).toBe(operation)
	})

	const ask = result.current

	await act(async () => {
		ask?.settle(null)
		await asked
	})
	unmount()

	return ask?.versioning
}

beforeEach(() => {
	queryClient.clear()
})

describe("askNameConflicts", () => {
	it("says a move keeps the replaced file's version whatever the account's setting, an upload only with it on", async () => {
		queryClient.setQueryData(ACCOUNT_QUERY_KEY, { versioningEnabled: false })

		expect(await versioningShown("move")).toBe(true)
		expect(await versioningShown("upload")).toBe(false)

		queryClient.setQueryData(ACCOUNT_QUERY_KEY, { versioningEnabled: true })

		expect(await versioningShown("move")).toBe(true)
		expect(await versioningShown("upload")).toBe(true)
	})
})
