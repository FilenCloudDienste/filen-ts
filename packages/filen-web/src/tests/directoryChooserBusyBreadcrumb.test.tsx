// @vitest-environment jsdom

import { act, fireEvent, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import "@/lib/i18n"

// While a pick is checked or saved, the Photos and Videos choosers hold still: the breadcrumb can't move on, or the
// pick would finish under another directory's name.

let settleCheck: (verdict: unknown) => void = () => undefined

const pendingCheck = (): Promise<unknown> =>
	new Promise(resolve => {
		settleCheck = resolve
	})

vi.mock("@/features/drive/hooks/useDirectoryPicker", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/drive/hooks/useDirectoryPicker")>()),
	useDirectoryPicker: () => ({
		pathStack: ["media", "pics"],
		targetUuid: "pics",
		listingQuery: { status: "success", data: [], refetch: () => Promise.resolve() },
		items: [],
		namesQuery: { data: { media: "Media", pics: "Pictures" } },
		descend: () => undefined,
		goRoot: () => undefined,
		goTo: () => undefined
	})
}))

vi.mock("@/queries/account", () => ({ useAccountQuery: () => ({ data: { rootDirUuid: "root" } }) }))
vi.mock("@/lib/directoryRoots", () => ({ checkDirectoryRoot: pendingCheck }))
vi.mock("@/features/photos/lib/library", () => ({ addPhotosRoot: () => Promise.resolve() }))
vi.mock("@/features/videos/lib/library", () => ({ checkLibraryRoot: pendingCheck }))
vi.mock("@/features/videos/queries/library", () => ({ editLibraryConfig: () => Promise.resolve({ scanned: Promise.resolve() }) }))
vi.mock("@/features/videos/hooks/useVideoLibraryView", () => ({
	useVideoLibraryView: () => ({ roots: [{ uuid: "a" }] }),
	useVideoRootNames: () => new Map([["a", "Camera"]])
}))

const { DirectoryChooserDialog } = await import("@/features/photos/components/directoryChooserDialog")
const { AddDirectoryDialog } = await import("@/features/videos/components/addDirectoryDialog")

function crumbs(): HTMLButtonElement[] {
	return [...screen.getByRole("navigation").querySelectorAll("button")]
}

const REPLACE = { ok: false, reason: "nested", replace: ["a"] }

describe.each([
	{
		name: "Photos",
		confirm: /Choose this directory/,
		dialog: (
			<DirectoryChooserDialog
				roots={[{ uuid: "a", name: "Camera" }]}
				readOnly={false}
				onClose={() => undefined}
			/>
		)
	},
	{ name: "Videos", confirm: /Add “Pictures”/, dialog: <AddDirectoryDialog replacing={[]} /> }
])("the $name chooser's breadcrumb", ({ confirm, dialog }) => {
	beforeEach(() => {
		settleCheck = () => undefined
	})

	it("is disabled while a pick is checked, and enabled again after it", async () => {
		render(dialog)

		expect(crumbs().map(crumb => crumb.disabled)).toEqual([false, false, true])

		fireEvent.click(screen.getByRole("button", { name: confirm }))

		expect(crumbs().map(crumb => crumb.disabled)).toEqual([true, true, true])
		expect(crumbs().some(crumb => crumb.className.includes("hover:"))).toBe(false)

		await act(async () => {
			settleCheck(REPLACE)
			await Promise.resolve()
		})

		expect(screen.getByRole("alert")).toBeDefined()
		expect(crumbs().map(crumb => crumb.disabled)).toEqual([false, false, true])
	})
})
