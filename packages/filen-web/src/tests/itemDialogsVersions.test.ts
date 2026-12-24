// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
import { createElement } from "react"
import type { SharedFile } from "@filen/sdk-rs"
import "@/lib/i18n"

vi.mock("@/lib/sdk/client", () => ({ sdkApi: {} }))
vi.mock("@/queries/client", async () => {
	const { QueryClient } = await import("@tanstack/react-query")

	return { queryClient: new QueryClient() }
})
vi.mock("@/features/drive/components/versionsDialog", () => ({
	VersionsDialog: ({ file }: { file: { data: { uuid: string } } }) => createElement("p", null, `versions of ${file.data.uuid}`)
}))

import { narrowItem } from "@/features/drive/lib/item"
import { ItemDialog } from "@/features/drive/components/itemDialogs"
import { testUuid } from "@/tests/support/uuid"
import { mockDir, receiverRole } from "@/tests/fixtures/sdk"

afterEach(cleanup)

const SHARED: SharedFile = {
	uuid: testUuid("f"),
	size: 1n,
	region: "de-1",
	bucket: "filen-1",
	timestamp: 1n,
	chunks: 1n,
	canMakeThumbnail: false,
	meta: { type: "decoded", data: { name: "a.txt", mime: "text/plain", modified: 1n, size: 1n, key: "k", version: 2 } },
	sharedTag: true,
	sharingRole: receiverRole(7, "bob@filen.io")
}

describe("ItemDialog versions", () => {
	it("opens for a file shared out on its own, whose menu offers it", () => {
		render(createElement(ItemDialog, { kind: "versions", items: [narrowItem(SHARED)], variant: "sharedOut", onClose: vi.fn() }))

		expect(screen.getByText(`versions of ${SHARED.uuid}`)).toBeTruthy()
	})

	it("shows nothing for a directory", () => {
		const { container } = render(
			createElement(ItemDialog, { kind: "versions", items: [narrowItem(mockDir())], variant: "drive", onClose: vi.fn() })
		)

		expect(container.innerHTML).toBe("")
	})
})
