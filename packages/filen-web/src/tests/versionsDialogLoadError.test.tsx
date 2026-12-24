// @vitest-environment jsdom

// A failed read of a file's versions offers another try, and never takes away the versions already held.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import type { FileVersion } from "@filen/sdk-rs"
import "@/lib/i18n"
import { stubElementSize } from "@/tests/stubElementSize"

const { query, refetch } = vi.hoisted(() => ({
	query: { data: undefined as FileVersion[] | undefined },
	refetch: vi.fn(() => Promise.resolve())
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: {} }))
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("@/features/drive/queries/drive", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/drive/queries/drive")>()),
	useFileVersionsQuery: () => ({ status: "error", error: new Error("Gateway down"), data: query.data, refetch })
}))

import { VersionsDialog } from "@/features/drive/components/versionsDialog"
import { narrowItem } from "@/features/drive/lib/item"
import { mockFile } from "@/tests/fixtures/sdk"
import { testUuid } from "@/tests/support/uuid"

const file = narrowItem(mockFile({ uuid: testUuid("current") }))

const OLDER: FileVersion = {
	uuid: testUuid("older"),
	stableUUID: testUuid("file"),
	region: "de-1",
	bucket: "filen-1",
	chunks: 1n,
	timestamp: 1_600_000_000_000n,
	size: 512n,
	metadata: {
		type: "decoded",
		data: { name: "report.pdf", mime: "application/pdf", modified: 1_600_000_000_000n, size: 512n, key: "key", version: 2 }
	}
}

let restoreSize: () => void = () => undefined

beforeAll(() => {
	restoreSize = stubElementSize({ clientHeight: 400, clientWidth: 400 })
})

afterAll(() => {
	restoreSize()
})

afterEach(() => {
	cleanup()
	query.data = undefined
	refetch.mockClear()
})

function renderDialog(): void {
	if (file.type !== "file") {
		throw new Error("expected a file item")
	}

	render(
		<VersionsDialog
			file={file}
			onClose={vi.fn()}
		/>
	)
}

describe("VersionsDialog when its read fails", () => {
	it("says why and reads again on Try again", () => {
		renderDialog()

		expect(screen.getByText("Gateway down")).toBeTruthy()

		fireEvent.click(screen.getByRole("button", { name: "Try again" }))

		expect(refetch).toHaveBeenCalledOnce()
	})

	it("keeps the versions it holds", () => {
		query.data = [OLDER]
		renderDialog()

		expect(screen.queryByRole("button", { name: "Try again" })).toBeNull()
		expect(screen.getAllByRole("listitem")).toHaveLength(1)
		expect(screen.getByRole<HTMLButtonElement>("button", { name: "Restore this version" }).disabled).toBe(false)
	})
})
