// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { activeLibraryOverrides, emptyLibraryConfig, withLibraryOverride, type LibraryConfigDoc, type Stamp } from "@filen/shared/videos"
import "@/lib/i18n"
import type { VideoCorrectionTarget } from "@/workers/videoIndex/view.logic"

// Show again in the Libraries dialog: the title's correction may be stored under another of its files, so where it is
// comes from the library's worker.

const { editLibraryConfig, correctionTargets, toastError } = vi.hoisted(() => ({
	editLibraryConfig: vi.fn<(edit: (doc: LibraryConfigDoc, stamp: Stamp) => LibraryConfigDoc) => Promise<unknown>>(() =>
		Promise.resolve({ scanned: Promise.resolve() })
	),
	correctionTargets: vi.fn<(ids: string[]) => Promise<VideoCorrectionTarget[]>>(),
	toastError: vi.fn()
}))

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }))
vi.mock("sonner", () => ({ toast: { error: toastError } }))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => true }))
vi.mock("@/lib/directoryRoots", () => ({ useDirectoryRootChainQuery: () => ({ data: null }) }))
vi.mock("@/features/videos/lib/index", () => ({ videoLibrary: { correctionTargets, rescan: vi.fn() } }))
vi.mock("@/features/videos/queries/library", () => ({ editLibraryConfig }))
vi.mock("@/features/videos/queries/catalog", () => ({
	useCatalogHiddenQuery: () => ({ data: [{ id: "new", title: "Arrival", year: 2016 }] })
}))
vi.mock("@/features/videos/hooks/useVideoLibraryView", () => ({
	useVideoLibraryView: () => ({ snapshot: { summary: { byRoot: new Map(), hiddenCount: 1 } }, roots: [] }),
	useVideoRootNames: () => new Map<string, string>()
}))

const { LibrariesDialog } = await import("@/features/videos/components/librariesDialog")

const TARGET: VideoCorrectionTarget = {
	title: {
		id: "new",
		kind: "movie",
		title: "Arrival",
		sortName: "Arrival",
		year: 2016,
		mergeKey: "",
		roots: [],
		dateAdded: 0,
		poster: null,
		backdrop: null,
		logo: null,
		primary: null,
		container: "mkv",
		height: 0,
		unsupported: false,
		disc: false,
		versionCount: 2,
		extraCount: 0,
		seasonCount: 0,
		episodeCount: 0,
		hidden: true
	},
	overrideKey: "s:old",
	autoMergedRoots: 1
}

function unhide(): HTMLElement {
	return screen.getByRole("button", { name: "Show in Videos again" })
}

afterEach(() => {
	cleanup()
	vi.clearAllMocks()
})

describe("LibrariesDialog hidden titles", () => {
	it("removes the hiding from the key the worker names", async () => {
		correctionTargets.mockResolvedValueOnce([TARGET])
		render(<LibrariesDialog />)
		fireEvent.click(unhide())

		await waitFor(() => {
			expect(editLibraryConfig).toHaveBeenCalledOnce()
		})
		expect(correctionTargets).toHaveBeenCalledExactlyOnceWith(["new"])

		const doc = withLibraryOverride({
			doc: emptyLibraryConfig(),
			key: "s:old",
			override: { title: "The Arrival", hidden: true },
			stamp: { t: 1, d: "w" },
			at: 1
		})
		const edited = editLibraryConfig.mock.calls[0]?.[0](doc, { t: 2, d: "w" })

		expect(edited === undefined ? null : activeLibraryOverrides(edited)).toEqual({ "s:old": { title: "The Arrival" } })
	})

	it("says so and stays usable when the key can't be read", async () => {
		correctionTargets.mockRejectedValueOnce(new Error("worker gone"))
		render(<LibrariesDialog />)
		fireEvent.click(unhide())

		await waitFor(() => {
			expect(toastError).toHaveBeenCalledOnce()
		})
		expect(editLibraryConfig).not.toHaveBeenCalled()
		await waitFor(() => {
			expect(unhide().hasAttribute("disabled")).toBe(false)
		})
	})
})
