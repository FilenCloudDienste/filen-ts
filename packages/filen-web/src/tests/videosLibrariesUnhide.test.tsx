// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { activeLibraryOverrides, emptyLibraryConfig, withLibraryOverride, type LibraryConfigDoc, type Stamp } from "@filen/shared/videos"
import "@/lib/i18n"
import type { VideoLibraryRootView } from "@/features/videos/lib/libraryView.logic"
import type { VideoCorrectionTarget } from "@/workers/videoIndex/view.logic"

// Show again in the Libraries dialog: the title's correction may be stored under another of its files, so where it is
// comes from the library's worker. And the rows of directories that are gone from the drive.

const { state, editLibraryConfig, correctionTargets, toastError } = vi.hoisted(() => ({
	state: {
		online: true,
		chain: null as { uuid: string; name: string }[] | null | undefined,
		roots: [] as unknown[],
		names: new Map<string, string>()
	},
	editLibraryConfig: vi.fn<(edit: (doc: LibraryConfigDoc, stamp: Stamp) => LibraryConfigDoc) => Promise<unknown>>(() =>
		Promise.resolve({ scanned: Promise.resolve() })
	),
	correctionTargets: vi.fn<(ids: string[]) => Promise<VideoCorrectionTarget[]>>(),
	toastError: vi.fn()
}))

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }))
vi.mock("sonner", () => ({ toast: { error: toastError } }))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => state.online }))
vi.mock("@/lib/directoryRoots", () => ({ useDirectoryRootChainQuery: () => ({ data: state.chain }) }))
vi.mock("@/features/videos/lib/index", () => ({ videoLibrary: { correctionTargets, rescan: vi.fn() } }))
vi.mock("@/features/videos/queries/library", () => ({ editLibraryConfig }))
vi.mock("@/features/videos/queries/catalog", () => ({
	useCatalogHiddenQuery: () => ({ data: [{ id: "new", title: "Arrival", year: 2016 }] })
}))
vi.mock("@/features/videos/hooks/useVideoLibraryView", () => ({
	useVideoLibraryView: () => ({ snapshot: { summary: { byRoot: new Map(), hiddenCount: 1 } }, roots: state.roots }),
	useVideoRootNames: () => state.names
}))

const { LibrariesDialog } = await import("@/features/videos/components/librariesDialog")
const { TooltipProvider } = await import("@/components/ui/tooltip")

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
	Object.assign(state, { online: true, chain: null, roots: [], names: new Map() })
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
	it("offers no change offline", () => {
		state.online = false
		render(<LibrariesDialog />)

		expect(unhide().hasAttribute("disabled")).toBe(true)
	})
})

describe("LibrariesDialog directories gone from the drive", () => {
	const GONE = "Not found. It may have been moved to the trash or deleted."

	function show(root: Partial<VideoLibraryRootView>): void {
		state.roots = [{ uuid: "old", type: "auto", enabled: false, phase: "loading", status: undefined, ...root }]
		render(
			<TooltipProvider>
				<LibrariesDialog />
			</TooltipProvider>
		)
	}

	it("names a turned-off one, says why, and names it in the removal", async () => {
		show({})

		expect(screen.getByRole("group", { name: "Not found" })).toBeTruthy()
		expect(screen.getByRole("switch", { name: "Include Not found in Videos" })).toBeTruthy()
		expect(screen.getByText(GONE)).toBeTruthy()

		fireEvent.click(screen.getByRole("button", { name: /Not found/ }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Remove from Videos" }))

		expect(await screen.findByText("Remove Not found?")).toBeTruthy()
	})

	it("keeps a name the index still has", () => {
		state.names = new Map([["old", "Old films"]])
		show({ enabled: true, phase: "missing" })

		expect(screen.getByRole("group", { name: "Old films" })).toBeTruthy()
		expect(screen.getAllByText(GONE)).toHaveLength(1)
	})

	it("says nothing while the directory isn't resolved", () => {
		state.chain = undefined
		show({})

		expect(screen.queryByText(/Not found/)).toBeNull()
	})
})
