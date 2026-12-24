// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, renderHook } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import type { File, UuidStr } from "@filen/sdk-rs"
import type { PreviewOverlayProps } from "@/features/preview/components/previewOverlay"

// A file moved elsewhere while a dialog host shows it: whether its slot stays, and what the overlay is told of it.

const { overlayProps } = vi.hoisted(() => ({ overlayProps: { current: null as PreviewOverlayProps | null } }))

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))
vi.mock("@tanstack/react-router", () => ({ useRouterState: () => "/recents" }))
vi.mock("@/features/preview/components/previewOverlay", () => ({
	PreviewOverlay: (props: PreviewOverlayProps) => {
		overlayProps.current = props

		return null
	}
}))

import "@/lib/i18n"
import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import { useDriveDialogHost } from "@/features/drive/hooks/useDriveDialogHost"
import { usePhotosDialogHost } from "@/features/photos/hooks/usePhotosDialogHost"
import { emitPreviewItemMoved } from "@/features/preview/lib/previewReconcile"
import { testUuid } from "@/tests/support/uuid"

function image(label: string, parent: UuidStr = testUuid("parent")): DriveItem {
	return narrowItem({
		uuid: testUuid(label),
		stableUUID: undefined,
		parent,
		size: 1n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 0n,
		chunks: 1n,
		canMakeThumbnail: true,
		meta: { type: "decoded", data: { name: `${label}.jpg`, mime: "image/jpeg", modified: 0n, size: 1n, key: "k", version: 2 } }
	} satisfies File)
}

interface Host {
	openPreview: (items: DriveItem[], index: number) => void
	isDialogOpen: boolean
	renderActiveDialog: () => React.ReactNode
}

// The overlay as the host renders it after "a", on screen, moved to another directory; null once closed.
function propsAfterMove(useHost: () => Host): PreviewOverlayProps | null {
	const { result } = renderHook(useHost)

	act(() => {
		result.current.openPreview([image("a")], 0)
	})
	act(() => {
		emitPreviewItemMoved(image("a", testUuid("elsewhere")))
	})

	render(<>{result.current.renderActiveDialog()}</>)

	return overlayProps.current
}

afterEach(() => {
	cleanup()
	overlayProps.current = null
})

describe("a file moved while it is previewed", () => {
	it("stays open, in its new directory, from a listing that keeps its row", () => {
		const props = propsAfterMove(() => useDriveDialogHost({ variant: "recents", hiddenNoticeApplies: false, keepsMoved: true }))

		expect(props).toMatchObject({ keepsMoved: true, index: 0, items: [{ data: { parent: testUuid("elsewhere") } }] })
	})

	it("stays open from Photos", () => {
		const props = propsAfterMove(() => usePhotosDialogHost({ rootUuids: [testUuid("parent")], selectedItems: [] }))

		expect(props).toMatchObject({ keepsMoved: true, index: 0, items: [{ data: { parent: testUuid("elsewhere") } }] })
	})

	it("leaves the preview of the directory it left", () => {
		expect(propsAfterMove(() => useDriveDialogHost({ variant: "drive", hiddenNoticeApplies: false }))).toBeNull()
	})
})
