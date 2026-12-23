// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { cleanup, render } from "@testing-library/react"
import { type ReactNode } from "react"

const m = vi.hoisted(() => ({ storedOffline: false }))

vi.mock("@filen/shared", () => ({ formatBytes: (bytes: number) => `${bytes} B` }))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@expo/vector-icons/Ionicons", () => ({ default: () => null }))
vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: () => ({ color: "#000" }) }))
vi.mock("@/components/ui/view", () => ({ default: ({ children }: { children?: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/ui/text", () => ({ default: ({ children }: { children?: ReactNode }) => <span>{children}</span> }))
vi.mock("@/lib/time", () => ({ simpleDate: () => "date" }))
vi.mock("@/lib/previewType", () => ({ getDriveItemPreviewType: () => "pdf" }))
vi.mock("@/features/drive/queries/useDirectorySize.query", () => ({ default: () => ({ data: undefined }) }))
vi.mock("@/features/drive/utils", () => ({
	rawUploadTimestamp: () => 0,
	pickDisplayTimestamp: () => 0,
	directorySizeTypeForDrivePath: () => "normal"
}))
vi.mock("@/features/offline/hooks/useIsItemStoredOffline", () => ({
	default: (item: unknown) => item !== null && m.storedOffline
}))

import { Information } from "@/features/drive/components/information"
import type { DriveItem } from "@/types"

const item = { type: "file", data: { uuid: "f1", size: 1n, decryptedMeta: null } } as unknown as DriveItem

beforeEach(() => {
	m.storedOffline = false
})

afterEach(() => {
	cleanup()
})

describe("Information offline status", () => {
	it.each([
		[true, "yes"],
		[false, "no"]
	])("reads as text when stored is %s", (stored, text) => {
		m.storedOffline = stored

		const { getByText } = render(<Information item={item} />)
		const row = getByText("offline_status").parentElement

		// The value sits in a text node: React Native rejects a bare string inside a View.
		expect(getByText(text).tagName).toBe("SPAN")
		expect(row?.contains(getByText(text))).toBe(true)
	})

	it("is left out for a linked item", () => {
		const { queryByText } = render(
			<Information
				item={item}
				linked={true}
			/>
		)

		expect(queryByText("offline_status")).toBeNull()
	})
})
