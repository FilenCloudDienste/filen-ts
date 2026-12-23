// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { renderHook, act, cleanup } from "@testing-library/react"
import { AppState } from "react-native"

type Snapshot = { results: unknown[]; total: bigint; totalIsLowerBound: boolean; live: boolean }
type Window = { onSnapshot: (snapshot: Snapshot) => void; last: string }

// The real hook on the real DriveSearch, over a fake SDK that suppresses identical windows and runs
// refilters and reads one after the other, as the engine does.
const sdk = vi.hoisted(() => ({
	openMs: 0,
	refilterMs: 0,
	hits: (() => []) as (filter: string | undefined) => string[],
	opens: [] as { name: string | undefined; aborted: boolean }[],
	failOpen: false,
	filter: undefined as string | undefined,
	// The filter each window was first read with.
	windows: [] as (string | undefined)[],
	// While a resync applies its listing, a refilter is acknowledged but not run yet.
	applying: false,
	push: () => {},
	status: null as { onMessages: (messages: unknown[]) => void } | null
}))
const gates = vi.hoisted(() => ({ focused: true, active: true }))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@filen/sdk-rs", () => ({
	CacheSearchResult_Tags: { File: "File", Dir: "Dir" },
	DirMeta_Tags: { Decoded: "Decoded" },
	FileMeta_Tags: { Decoded: "Decoded" },
	DirColor_Tags: { Custom: "Custom" },
	CacheStatusMessage_Tags: { ResyncProgress: "ResyncProgress", SyncRootsDeleted: "SyncRootsDeleted", Errors: "Errors" },
	ResyncProgressMessage_Tags: { Started: "Started", Finished: "Finished" },
	CacheSearchItemType: { All: 0 },
	ErrorKind: {},
	FilenSdkError: { hasInner: () => false, getInner: () => null }
}))
vi.mock("@/lib/sdkUnwrap", () => ({
	unwrapFileMeta: (file: unknown) => file,
	unwrappedFileIntoDriveItem: (file: { uuid: string }) => ({ type: "file", data: { uuid: file.uuid } })
}))
vi.mock("@/lib/paths", () => ({ normalizeFilePathForSdk: (p: string) => p }))
vi.mock("@/lib/storageRoots", () => ({
	SDK_CACHE_DIRECTORY: { exists: true },
	SDK_CACHE_PARENT_DIRECTORY: { exists: false },
	SDK_CACHE_DB_FILE: { uri: "file:///cache.db" },
	SDK_CACHE_VERSION: 1
}))
vi.mock("@/hooks/useIsOnline", () => ({ default: () => true }))
vi.mock("@/hooks/useIsAppActive", () => ({ default: () => gates.active }))
vi.mock("expo-router", () => ({ useIsFocused: () => gates.focused }))
vi.mock("@/features/drive/store/useDrive.store", () => ({
	useDriveStore: { getState: () => ({ removeFromSelection: () => {}, selectedItems: [] }) }
}))
vi.mock("@/lib/auth", () => {
	const read = (filter: string | undefined): Snapshot => {
		const uuids = sdk.hits(filter)

		return {
			results: uuids.map(uuid => ({ parentPath: "", result: { tag: "File", inner: { file: { uuid, favorited: false } } } })),
			total: BigInt(uuids.length),
			totalIsLowerBound: false,
			live: true
		}
	}
	const wait = (ms: number) => (ms === 0 ? Promise.resolve() : new Promise<void>(resolve => setTimeout(resolve, ms)))

	const fakeSearch = (name: string | undefined) => {
		let filter = name
		const windows = new Set<Window>()
		let queue: Promise<void> = Promise.resolve()

		const push = () => {
			for (const window of windows) {
				const last = sdk.hits(filter).join()

				if (window.last !== last) {
					window.last = last
					window.onSnapshot(read(filter))
				}
			}
		}

		sdk.push = push

		return {
			close: async () => {
				windows.clear()
			},
			total: async () => read(filter).total,
			setConfig: (config: { name?: string }) => {
				queue = queue.then(async () => {
					await wait(sdk.refilterMs)
					filter = config.name
					sdk.filter = filter

					if (!sdk.applying) {
						push()
					}
				})

				return queue
			},
			getRange: (_start: bigint, _end: bigint, listener: { onSnapshot: Window["onSnapshot"] }) => {
				const opened = queue.then(async () => {
					await wait(sdk.refilterMs)

					const window = { onSnapshot: listener.onSnapshot, last: sdk.hits(filter).join() }

					windows.add(window)
					sdk.windows.push(filter)

					return { snapshot: read(filter), handle: { uniffiDestroy: () => windows.delete(window) } }
				})

				queue = opened.then(() => {})

				return opened
			}
		}
	}

	return {
		default: {
			getSdkClients: async () => ({
				authedSdkClient: {
					configureCache: async (_path: string, listener: typeof sdk.status) => {
						sdk.status = listener
					},
					root: () => ({ uuid: "root" }),
					createSearch: (_root: string, config: { name?: string }, { signal }: { signal: AbortSignal }) =>
						new Promise((resolve, reject) => {
							const open = { name: config.name, aborted: false }

							sdk.opens.push(open)
							sdk.filter = config.name
							signal.addEventListener("abort", () => {
								open.aborted = true
								reject(new Error("AbortError"))
							})

							if (sdk.failOpen) {
								reject(new Error("createSearch failed"))
							} else if (Number.isFinite(sdk.openMs)) {
								setTimeout(() => resolve(fakeSearch(config.name)), sdk.openMs)
							}
						})
				}
			})
		}
	}
})

import { useDriveSearch } from "@/features/drive/hooks/useDriveSearch"
import driveSearch from "@/features/drive/driveSearch"
import type { DrivePath } from "@/hooks/useDrivePath"
import { useAppStore } from "@/stores/useApp.store"

// In steps, as React renders only between them.
async function advance(ms: number): Promise<void> {
	for (let passed = 0; passed < ms; passed += 50) {
		await act(async () => {
			await vi.advanceTimersByTimeAsync(Math.min(50, ms - passed))
		})
	}
}

function render() {
	const { result, rerender } = renderHook(() => useDriveSearch({ drivePath: { type: "drive", uuid: "sub" } as DrivePath }))

	return {
		result,
		rerender,
		type: (query: string) => {
			act(() => {
				result.current.setSearchQuery(query)
			})
		},
		shown: () => [result.current.status, ...result.current.searchResults.map(item => item.data.uuid)]
	}
}

function setActive(active: boolean): void {
	gates.active = active
	AppState.currentState = active ? "active" : "inactive"
}

async function resync(tag: "Started" | "Finished"): Promise<void> {
	await act(async () => {
		sdk.status?.onMessages([{ tag: "ResyncProgress", inner: { progress: { tag, inner: { roots: ["sub"] } } } }])
	})
}

beforeEach(() => {
	vi.useFakeTimers()
	sdk.openMs = 0
	sdk.refilterMs = 0
	sdk.hits = () => []
	sdk.opens = []
	sdk.failOpen = false
	sdk.windows = []
	sdk.applying = false
	gates.focused = true
	setActive(true)
	useAppStore.setState({ biometricUnlocked: true })
})

afterEach(async () => {
	cleanup()
	await driveSearch.closeActive()
	vi.useRealTimers()
})

describe("drive search over a slow open", () => {
	it.each([
		{ openMs: 600, keys: ["report"], gap: 0, windows: ["report"] },
		{ openMs: 1200, keys: ["r", "re", "rep", "repo"], gap: 200, windows: ["repo"] },
		// Opened while the last key still waits for its debounce: the next filter's identical window is
		// suppressed, so it is read again.
		{ openMs: 1200, keys: ["r", "re", "rep"], gap: 500, windows: ["re", "rep"] }
	])("opens once and shows the latest query ($keys.length keys, open takes $openMs ms)", async ({ openMs, keys, gap, windows }) => {
		sdk.openMs = openMs

		const { type, shown } = render()

		for (const key of keys) {
			type(key)
			await advance(gap)
		}

		await advance(2_000)

		expect(sdk.opens).toEqual([{ name: keys[0], aborted: false }])
		expect(sdk.windows).toEqual(windows)
		expect(sdk.filter).toBe(keys.at(-1))
		expect(shown()).toEqual(["settled"])

		await advance(15_000)

		expect(shown()).toEqual(["settled"])
	})

	it.each([false, true])("shows matches when the first window lands in a debounce and a resync runs (applying: %s)", async applying => {
		sdk.openMs = 700
		sdk.hits = () => ["f1"]

		const { type, shown } = render()

		type("repor")
		await advance(600)
		type("report")
		await resync("Started")
		sdk.applying = applying
		await advance(1_000)

		expect(shown()).toEqual(["background", "f1"])

		sdk.applying = false
		await resync("Finished")
		await advance(16_000)

		expect(sdk.opens).toHaveLength(1)
		expect(shown()).toEqual(["settled", "f1"])
	})

	it("restarts a hung open when the field is cleared and the term typed again", async () => {
		sdk.openMs = Infinity
		sdk.hits = () => ["f1"]

		const { type, shown } = render()

		type("report")
		await advance(16_000)

		expect(shown()).toEqual(["terminal"])

		sdk.openMs = 200
		type("")
		await advance(500)
		type("report")
		await advance(1_000)

		expect(sdk.opens).toHaveLength(2)
		expect(shown()).toEqual(["settled", "f1"])
	})

	it("does not report an open that a tab switch aborted as failed", async () => {
		sdk.openMs = 700

		const { type, rerender, shown } = render()

		type("report")
		await advance(100)
		gates.focused = false
		rerender()
		await advance(100)
		gates.focused = true
		rerender()
		await advance(100)

		expect(shown()).toEqual(["warming"])
		expect(sdk.opens).toHaveLength(2)

		await advance(1_000)

		expect(shown()).toEqual(["settled"])
	})

	it("does not report an open that a short interruption aborted as failed", async () => {
		sdk.openMs = 4_000
		sdk.hits = () => ["f1"]

		const { type, rerender, shown } = render()

		type("report")

		for (const active of [false, true, false, true]) {
			await advance(500)
			setActive(active)
			rerender()
		}

		await advance(3_000)

		expect(shown()).toEqual(["warming"])
		expect(sdk.opens.map(open => open.aborted)).toEqual([true, true, false])

		await advance(1_500)

		expect(shown()).toEqual(["settled", "f1"])
	})

	it("opens again when the query was cleared while a reopen was aborted", async () => {
		sdk.hits = filter => [`${filter}-hit`]

		const { type, rerender, shown } = render()

		type("a")
		await advance(1_000)
		sdk.openMs = 900

		for (const active of [false, true, false]) {
			setActive(active)
			rerender()
			await advance(50)
		}

		type("")
		setActive(true)
		rerender()
		await advance(500)
		type("b")
		await advance(2_000)

		expect(shown()).toEqual(["settled", "b-hit"])
	})

	it("opens again on the next query after a reopen failed over an older search", async () => {
		sdk.hits = filter => [`${filter}-hit`]

		const { type, rerender, shown } = render()

		type("a")
		await advance(1_000)
		sdk.failOpen = true

		for (const active of [false, true]) {
			setActive(active)
			rerender()
			await advance(50)
		}

		await advance(500)

		expect(shown()).toEqual(["terminal"])

		sdk.failOpen = false
		type("b")
		await advance(2_000)

		expect(shown()).toEqual(["settled", "b-hit"])
	})
})

describe("drive search refilters", () => {
	beforeEach(() => {
		sdk.hits = filter => [`${filter}-hit`]
	})

	it("does not show the previous query's rows while the refilter for a retyped name still runs", async () => {
		const { type, shown } = render()

		type("z")
		await advance(1_000)

		expect(shown()).toEqual(["settled", "z-hit"])

		sdk.refilterMs = 800
		type("a")
		await advance(360)
		type("ab")
		await advance(50)
		type("a")
		await advance(360)

		expect(shown()).toEqual(["warming"])

		await advance(3_000)

		expect(shown()).toEqual(["settled", "a-hit"])
	})

	it("does not show the previous query's rows when a refilter lands while a newer key waits", async () => {
		const { type, shown } = render()

		type("z")
		await advance(1_000)
		sdk.refilterMs = 100
		type("a")
		await advance(100)
		type("ab")
		await advance(100)

		expect(shown()).toEqual(["warming"])

		await advance(1_000)

		expect(shown()).toEqual(["settled", "ab-hit"])
	})

	it.each([
		// The outdated refilter's snapshot lands in the debounce, so its window is read again.
		{ keys: ["abc", "a"], gap: 450, refilterMs: 300, shows: "a-hit" },
		// Its snapshot lands once the next refilter was issued.
		{ keys: ["abc", "a"], gap: 350, refilterMs: 700, shows: "a-hit" },
		{ keys: ["abc", "a", "abc"], gap: 350, refilterMs: 700, shows: "abc-hit" }
	])("shows only the latest query's rows while outdated refilters settle ($keys, $refilterMs ms each)", async options => {
		const { keys, gap, refilterMs, shows } = options
		const { type, shown } = render()

		type("b")
		await advance(1_000)
		sdk.refilterMs = refilterMs

		const seen = new Set<string>()

		for (const key of keys) {
			type(key)

			for (let passed = 0; passed < gap; passed += 50) {
				await advance(50)
				seen.add(shown().join())
			}
		}

		for (let passed = 0; passed < 5_000; passed += 50) {
			await advance(50)
			seen.add(shown().join())
		}

		expect([...seen]).toEqual(["warming", `settled,${shows}`])
	})

	it("shows the new query's rows while a resync holds the refilter back", async () => {
		const { type, shown } = render()

		type("z")
		await advance(1_000)
		await resync("Started")
		sdk.applying = true
		type("a")
		await advance(400)

		expect(shown()).toEqual(["background", "a-hit"])
	})

	it("does not show the previous query's rows when the read after a resync lands under a newer query", async () => {
		const { type, shown } = render()

		type("a")
		await advance(1_000)
		await resync("Started")
		sdk.refilterMs = 300
		type("b")
		await advance(250)
		// The read after the resync finds more for the previous query.
		sdk.hits = filter => [`${filter}-hit`, `${filter}-new`]
		await resync("Finished")

		const seen = new Set<string>()

		for (let passed = 0; passed < 3_000; passed += 50) {
			await advance(50)
			seen.add(shown().slice(1).join())
		}

		expect([...seen]).toEqual(["", "b-hit,b-new"])
		expect(shown()).toEqual(["settled", "b-hit", "b-new"])
	})

	it.each([0, 100])("shows what the read after a resync finds when another resync ends %i ms into it", async overlapMs => {
		const { type, shown } = render()

		type("a")
		await advance(1_000)
		sdk.refilterMs = 300
		await resync("Started")
		sdk.hits = filter => [`${filter}-hit`, `${filter}-new`]
		await resync("Finished")
		await advance(overlapMs)
		await resync("Started")
		await resync("Finished")
		await advance(2_000)

		expect(shown()).toEqual(["settled", "a-hit", "a-new"])
		// Its window was shown, not read again.
		expect(sdk.windows).toEqual(["a"])
	})

	it("catches up with an update that landed before the query was typed back", async () => {
		let uuids = ["f1"]

		sdk.hits = () => uuids

		const { type, shown } = render()

		type("report")
		await advance(1_000)
		type("reports")
		uuids = ["f1", "f2"]
		act(() => {
			sdk.push()
		})
		type("report")
		await advance(1_000)

		expect(shown()).toEqual(["settled", "f1", "f2"])
	})
})
