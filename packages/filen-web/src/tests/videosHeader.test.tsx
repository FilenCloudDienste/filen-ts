// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { QueryClientProvider } from "@tanstack/react-query"
import "@/lib/i18n"
import type { LibraryConfigDoc } from "@filen/shared/videos"
import type { VideoRootStatus } from "@/workers/videoIndex/view.logic"
import type { VideoLibraryRootView } from "@/features/videos/lib/libraryView.logic"

// The scan line and its announcements: only a real scan is named as one; a directory waiting for the index gets Retry
// once opening the library, or applying an edit, is over without its scan having started.

const { library, updateLibraryConfig, directoryRootChain } = vi.hoisted(() => ({
	library: {
		open: vi.fn<() => Promise<void>>(),
		configure: vi.fn<() => Promise<{ scanned: Promise<void> }>>(),
		retry: vi.fn<(uuids: readonly string[]) => Promise<void>>(() => Promise.resolve()),
		stopScan: vi.fn(() => Promise.resolve())
	},
	updateLibraryConfig: vi.fn<() => Promise<unknown>>(),
	directoryRootChain: vi.fn<(uuid: string) => Promise<{ uuid: string; name: string }[] | null>>()
}))

vi.mock("@tanstack/react-router", () => ({ Link: () => null }))
vi.mock("@/lib/keymap/registry", () => ({ useBindings: () => ({}), useComboFor: () => "", isRecordingCombo: () => false }))
vi.mock("@/lib/sdk/client", () => ({ sdkApi: { directoryRootChain } }))
vi.mock("@/queries/client", async () => ({ queryClient: (await import("@/tests/testQueryClient")).createTestQueryClient() }))
vi.mock("@/queries/persist", () => ({ persister: undefined, noDiskPersister: undefined }))
vi.mock("@/features/videos/lib/index", () => {
	const snapshot = {}

	return {
		VIDEO_TITLE_DETAIL_KEY_PREFIX: ["videos", "title"],
		videoLibrary: { subscribe: () => () => undefined, getSnapshot: () => snapshot, ...library }
	}
})
vi.mock("@/features/videos/lib/library", () => ({
	LIBRARY_CONFIG_QUERY_KEY: ["videos", "config"],
	cachedLibraryConfig: () => undefined,
	fetchLibraryConfig: vi.fn(),
	updateLibraryConfig
}))
vi.mock("@/features/videos/components/videosDensityControls", () => ({ VideosDensityControls: () => null }))

import { queryClient } from "@/queries/client"
import { DIRECTORY_ROOT_CHAIN_KEY_PREFIX, type DirectoryRootChain } from "@/lib/directoryRoots"
import { videoRootPhase } from "@/features/videos/lib/libraryView.logic"
import { editLibraryConfig, useLibraryConfigQuery, useVideoLibrary } from "@/features/videos/queries/library"
import { VideosHeader } from "@/features/videos/components/videosHeader"

function rootView(uuid: string, patch: Partial<VideoRootStatus> | null): VideoLibraryRootView {
	const status: VideoRootStatus | undefined =
		patch === null
			? undefined
			: {
					uuid,
					name: "Films",
					type: "auto",
					state: "ready",
					walking: false,
					current: true,
					completeAt: 1,
					walkedEntries: 1,
					size: "normal",
					videos: 0,
					moved: false,
					incomplete: false,
					...patch
				}

	return { uuid, type: "auto", enabled: true, status, phase: videoRootPhase(status) }
}

function Layout({ roots }: { roots: readonly VideoLibraryRootView[] }) {
	useVideoLibrary()

	return (
		<QueryClientProvider client={queryClient}>
			<VideosHeader
				section={{ kind: "home" }}
				roots={roots}
			/>
		</QueryClientProvider>
	)
}

function ConfigQuery() {
	const configQuery = useLibraryConfigQuery()

	return (
		<button
			type="button"
			onClick={() => void configQuery.refetch()}
		>
			Try again
		</button>
	)
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (e: Error) => void } {
	let resolve: (value: T) => void = () => undefined
	let reject: (e: Error) => void = () => undefined
	const promise = new Promise<T>((res, rej) => {
		resolve = res
		reject = rej
	})

	return { promise, resolve, reject }
}

const announced = (): string => screen.getByRole("status").textContent.trim()
const retryButton = (): HTMLElement | null => screen.queryByRole("button", { name: "Retry" })
const chainOf = (uuid: string, name: string): NonNullable<DirectoryRootChain> => [
	{ uuid: "drive", name: "" },
	{ uuid, name }
]
const loading = { name: "", state: "loading", completeAt: 0 } as const

let opening = deferred()

beforeEach(() => {
	opening = deferred()
	library.open.mockImplementation(() => opening.promise)
	directoryRootChain.mockImplementation(() => Promise.resolve(null))
	queryClient.setQueryData([...DIRECTORY_ROOT_CHAIN_KEY_PREFIX, "a"], chainOf("a", "Films"))
})

afterEach(async () => {
	// What is under way counts for the page, not the mounted header.
	opening.resolve()
	await opening.promise.catch(() => undefined)
	cleanup()
	queryClient.clear()
	vi.clearAllMocks()
})

describe("the Videos header's scan line", () => {
	it("shows and announces nothing while an unchanged library loads from its snapshots", async () => {
		const { rerender } = render(<Layout roots={[rootView("a", null)]} />)

		expect(screen.queryByText(/Scanning/)).toBeNull()
		expect(retryButton()).toBeNull()

		rerender(<Layout roots={[rootView("a", { videos: 0 })]} />)
		rerender(<Layout roots={[rootView("a", { videos: 3 })]} />)
		await act(async () => {
			opening.resolve()
			await opening.promise
		})

		expect(screen.queryByText(/Scanning/)).toBeNull()
		expect(announced()).toBe("")
	})

	it("names a first scan while it runs, and announces its start and its end", () => {
		const { rerender } = render(<Layout roots={[rootView("a", null)]} />)

		rerender(<Layout roots={[rootView("a", loading)]} />)
		expect(announced()).toBe("")

		rerender(<Layout roots={[rootView("a", { ...loading, walking: true })]} />)
		expect(screen.getAllByText("Scanning “Films”…").length).toBeGreaterThan(0)
		expect(screen.getByRole("button", { name: "Stop scanning" })).toBeTruthy()
		expect(announced()).toBe("Scanning “Films”…")

		rerender(<Layout roots={[rootView("a", { videos: 3 })]} />)
		expect(announced()).toBe("Films scanned: 3 videos")
	})

	it("announces a first scan once its name is known, and only once", async () => {
		const chain = deferred<DirectoryRootChain>()

		queryClient.clear()
		directoryRootChain.mockReturnValue(chain.promise)

		const { rerender } = render(<Layout roots={[rootView("a", loading)]} />)

		rerender(<Layout roots={[rootView("a", { ...loading, walking: true })]} />)
		expect(announced()).toBe("")

		await act(async () => {
			chain.resolve(chainOf("a", "Films"))
			await chain.promise
		})
		await waitFor(() => {
			expect(announced()).toBe("Scanning “Films”…")
		})

		const text = screen.getByRole("status").textContent

		// The snapshot naming it as well changes nothing.
		rerender(<Layout roots={[rootView("a", { ...loading, name: "Films", walking: true })]} />)
		expect(screen.getByRole("status").textContent).toBe(text)

		rerender(<Layout roots={[rootView("a", { videos: 3 })]} />)
		expect(announced()).toBe("Films scanned: 3 videos")
	})

	it("announces one of the scans started together, not each as its name arrives", async () => {
		const chains = { a: deferred<DirectoryRootChain>(), b: deferred<DirectoryRootChain>() }

		queryClient.clear()
		directoryRootChain.mockImplementation(uuid => (uuid === "a" ? chains.a : chains.b).promise)

		const { rerender } = render(<Layout roots={[rootView("a", loading), rootView("b", loading)]} />)

		rerender(<Layout roots={[rootView("a", { ...loading, walking: true }), rootView("b", { ...loading, walking: true })]} />)

		await act(async () => {
			chains.b.resolve(chainOf("b", "Shows"))
			await chains.b.promise
		})
		await waitFor(() => {
			expect(announced()).toBe("Scanning “Shows”…")
		})

		await act(async () => {
			chains.a.resolve(chainOf("a", "Films"))
			await chains.a.promise
		})
		await screen.findByText("Scanning “Films” and 1 more…")
		expect(announced()).toBe("Scanning “Shows”…")
	})

	it("doesn't announce a scan already running when the header appears", async () => {
		queryClient.clear()
		directoryRootChain.mockResolvedValue(chainOf("a", "Films"))
		render(<Layout roots={[rootView("a", { ...loading, walking: true })]} />)

		await screen.findByText("Scanning “Films”…")
		expect(announced()).toBe("")
	})

	it("holds Retry back while the configuration's query opens the library again", async () => {
		const tree = (
			<QueryClientProvider client={queryClient}>
				<ConfigQuery />
				<Layout roots={[rootView("a", null)]} />
			</QueryClientProvider>
		)

		render(tree)
		await act(async () => {
			opening.reject(new Error("offline"))
			await opening.promise.catch(() => undefined)
		})
		expect(await screen.findByRole("button", { name: "Retry" })).toBeTruthy()

		opening = deferred()
		fireEvent.click(screen.getByRole("button", { name: "Try again" }))
		await waitFor(() => {
			expect(retryButton()).toBeNull()
		})

		await act(async () => {
			opening.reject(new Error("offline"))
			await opening.promise.catch(() => undefined)
		})
		expect(await screen.findByRole("button", { name: "Retry" })).toBeTruthy()
	})

	it("offers Retry once opening failed without starting the scan", async () => {
		render(<Layout roots={[rootView("a", null)]} />)

		expect(retryButton()).toBeNull()

		await act(async () => {
			opening.reject(new Error("offline"))
			await opening.promise.catch(() => undefined)
		})

		fireEvent.click(await screen.findByRole("button", { name: "Retry" }))
		expect(library.retry).toHaveBeenCalledWith(["a"])
	})

	it("holds Retry back while an added directory is applied, and offers it when that failed", async () => {
		opening.resolve()

		const { rerender } = render(<Layout roots={[]} />)

		await act(async () => {
			await opening.promise
		})

		const saving = deferred<{ doc: LibraryConfigDoc }>()
		const configuring = deferred<{ scanned: Promise<void> }>()

		updateLibraryConfig.mockReturnValue(saving.promise)
		library.configure.mockReturnValue(configuring.promise)

		const edited = editLibraryConfig(doc => doc)

		rerender(<Layout roots={[rootView("a", null)]} />)
		expect(retryButton()).toBeNull()

		await act(async () => {
			saving.resolve({ doc: {} as LibraryConfigDoc })
			await edited
		})
		expect(retryButton()).toBeNull()

		await act(async () => {
			configuring.reject(new Error("worker gone"))
			await edited.then(({ scanned }) => scanned).catch(() => undefined)
		})
		expect(await screen.findByRole("button", { name: "Retry" })).toBeTruthy()
	})
})
