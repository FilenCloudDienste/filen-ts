// @vitest-environment jsdom

import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import type { File, FileMeta, SharingRole } from "@filen/sdk-rs"
import type { DriveVariant } from "@/features/drive/lib/preferences"
import { testUuid } from "@/tests/support/uuid"
import type { PresentationSaveEdits } from "@/features/drive/lib/previewSave.logic"
import type { TextBuffer } from "@/features/preview/lib/textFile"

const { toast, runPreviewSave, nameExistsInDirectory, listings, cachedListings, logError } = vi.hoisted(() => ({
	logError: vi.fn(),
	toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
	runPreviewSave: vi.fn(),
	nameExistsInDirectory: vi.fn(() => Promise.resolve(false)),
	// Whether the listings were read this session (else restored from disk).
	listings: { current: true },
	// The cached listings, by `${variant}:${uuid}`.
	cachedListings: new Map<string, unknown[]>()
}))

vi.mock("sonner", () => ({ toast }))
vi.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string, args?: { base?: string; date?: string; ext?: string }) =>
			key === "previewConflictCopyName" && args !== undefined
				? `${args.base ?? ""} (conflicted copy ${args.date ?? ""})${args.ext ?? ""}`
				: key
	})
}))
vi.mock("@/lib/i18n", () => ({ i18n: { t: (key: string) => key } }))
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("@/lib/sdk/client", () => ({ sdkApi: { nameExistsInDirectory, uploadFileBytes: vi.fn() } }))
vi.mock("@/features/drive/lib/previewSave.logic", async () => {
	const actual = await vi.importActual<typeof import("@/features/drive/lib/previewSave.logic")>("@/features/drive/lib/previewSave.logic")

	return { SaveRefusedError: actual.SaveRefusedError, withOwnDirectory: actual.withOwnDirectory, runPreviewSave }
})
vi.mock("@/lib/log", () => ({ log: { error: logError, warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock("@/features/drive/lib/actions", () => ({ currentRootUuid: () => "root" }))
vi.mock("@/features/drive/queries/drive", () => ({
	driveListingQueryOptions: vi.fn(),
	driveListingQueryUpdate: vi.fn(),
	flushListingCreates: vi.fn(),
	listingRowsVerified: () => listings.current,
	cachedListing: (variant: string, uuid: string | null) => cachedListings.get(`${variant}:${uuid ?? ""}`),
	normalizeParentUuid: (parent: string) => parent
}))

const { usePreviewRemoteChanges } = await import("@/features/preview/hooks/usePreviewRemoteChanges")
const { narrowItem } = await import("@/features/drive/lib/item")
const { emitPreviewFileMetaChanged, emitPreviewFileRevised, emitPreviewItemMoved, emitPreviewItemRemoved } =
	await import("@/features/preview/lib/previewReconcile")
const { setPreviewDirty, usePreviewUnsavedGuardStore } = await import("@/features/preview/store/usePreviewUnsavedGuard")
const { emitPreviewItemRestored, emitPreviewResync, keepPreviewEventsUntil, subscribePreviewReconcile } =
	await import("@/features/preview/lib/previewReconcile")
const { driveListingQueryOptions } = await import("@/features/drive/queries/drive")
const { clearPreviewCache, getPreviewBytes } = await import("@/features/preview/lib/previewCache")
const { queryClient } = await import("@/queries/client")

type DriveItem = ReturnType<typeof narrowItem>

function meta(name: string): FileMeta {
	return { type: "decoded", data: { name, mime: "text/plain", modified: 0n, size: 1n, key: "k", version: 2 } }
}

// A file of a shared directory, as the shared listings hold it.
function sharedFile(label: string, overrides: Partial<File> = {}): DriveItem {
	const owned = file(label, overrides)

	if (owned.type !== "file") {
		throw new Error("not a file")
	}

	return narrowItem({ ...owned.data, sharingRole: { type: "sharer" } as unknown as SharingRole })
}

function file(label: string, overrides: Partial<File> = {}): DriveItem {
	return narrowItem({
		uuid: testUuid(label),
		stableUUID: "lineage" as File["stableUUID"],
		parent: testUuid("parent"),
		size: 1n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 0n,
		chunks: 1n,
		canMakeThumbnail: false,
		meta: meta("notes.txt"),
		...overrides
	})
}

function nameOf(item: DriveItem | undefined): string | undefined {
	return item?.type === "file" && item.data.meta.type === "decoded" ? item.data.meta.data.name : undefined
}

function setup(
	items = [file("a"), file("b", { stableUUID: "other" as File["stableUUID"] })],
	index = 0,
	readEdits?: () => Promise<Uint8Array | PresentationSaveEdits | null>,
	variant: DriveVariant = "drive"
) {
	const savedRef = { current: new Map<string, DriveItem>() as ReadonlyMap<string, DriveItem> }
	const commitSaved = vi.fn((frozenUuid: string, item: DriveItem) => {
		savedRef.current = new Map(savedRef.current).set(frozenUuid, item)
	})
	const contentRef = {
		current: {
			text: () => "mine",
			bytes: () => ({ bytes: new TextEncoder().encode("mine") }),
			explain: () => undefined
		} as TextBuffer | null
	}
	const onItemRemoved = vi.fn()
	const hook = renderHook(
		(props: { items: DriveItem[]; index: number }) =>
			usePreviewRemoteChanges({
				variant,
				items: props.items,
				index: props.index,
				savedRef,
				commitSaved,
				contentRef,
				readEdits:
					readEdits ??
					(() => {
						const text = contentRef.current?.text()

						return Promise.resolve(text === undefined ? null : new TextEncoder().encode(text))
					}),
				onItemRemoved
			}),
		{ initialProps: { items, index } }
	)

	return { hook, savedRef, commitSaved, onItemRemoved }
}

// The listing a lookup reads, counting the reads and naming the listings read.
function serveListing(listing: DriveItem[]): { reads: () => number; read: string[] } {
	let reads = 0
	const read: string[] = []

	vi.mocked(driveListingQueryOptions).mockImplementation(
		(variant, uuid) =>
			({
				queryKey: ["drive", "listing", { variant, uuid }],
				queryFn: () => {
					reads++
					read.push(`${variant}:${uuid ?? ""}`)

					return Promise.resolve(listing)
				}
			}) as unknown as ReturnType<typeof driveListingQueryOptions>
	)

	return { reads: () => reads, read }
}

async function flush(): Promise<void> {
	await act(async () => {
		for (let i = 0; i < 5; i++) {
			await new Promise(resolve => setTimeout(resolve, 0))
		}
	})
}

beforeEach(() => {
	vi.clearAllMocks()
	// The directory a new file is named in: empty unless a test serves its own.
	queryClient.clear()
	serveListing([])
	listings.current = true
	cachedListings.clear()
	usePreviewUnsavedGuardStore.getState().clear()
	setPreviewDirty(true)
})

describe("usePreviewRemoteChanges", () => {
	it("opened on a row whose newer version is still queued for its listing, shows that version", () => {
		setPreviewDirty(false)
		let land: () => void = () => undefined

		keepPreviewEventsUntil(
			done => {
				land = done
			},
			() => {
				emitPreviewFileRevised({ item: file("a1") })
			}
		)
		onTestFinished(() => {
			land()
		})

		const { commitSaved } = setup()

		expect(commitSaved).toHaveBeenCalledExactlyOnceWith(testUuid("a"), file("a1"))
	})

	it("saving mine as a new file follows the newest revision that arrived during the upload", async () => {
		const { hook, commitSaved } = setup()
		const upload = Promise.withResolvers<{ status: "success"; item: DriveItem }>()

		runPreviewSave.mockReturnValueOnce(upload.promise)

		act(() => {
			emitPreviewFileRevised({ item: file("a1") })
		})

		expect(hook.result.current.prompt).toMatchObject({ kind: "revised", theirs: { data: { uuid: testUuid("a1") } } })

		let saving: Promise<void> = Promise.resolve()

		act(() => {
			saving = hook.result.current.saveMineAsNewFile()
		})

		await act(async () => {
			await Promise.resolve()
			emitPreviewFileRevised({ item: file("a2") })
		})

		await act(async () => {
			upload.resolve({ status: "success", item: file("copy", { stableUUID: "copy" as File["stableUUID"] }) })
			await saving
		})

		expect(commitSaved.mock.lastCall?.[0]).toBe(testUuid("a"))
		expect(commitSaved.mock.lastCall?.[1].data.uuid).toBe(testUuid("a2"))
		expect(hook.result.current.prompt).toBeNull()
	})

	it("never asks about the user's own trash of the file on screen", () => {
		const { hook } = setup()

		hook.result.current.expectOwnChange(testUuid("a"), "remove")

		act(() => {
			emitPreviewItemRemoved(testUuid("a"))
		})

		expect(hook.result.current.prompt).toBeNull()
	})

	it("still asks about a trash made elsewhere while a move of its own is only expected", () => {
		const { hook } = setup()

		hook.result.current.expectOwnChange(testUuid("a"), "move")

		act(() => {
			emitPreviewItemRemoved(testUuid("a"))
		})

		expect(hook.result.current.prompt).toEqual({ kind: "deleted", frozenUuid: testUuid("a") })
	})

	it("drops a prompt whose slot left the pager instead of showing it over the next file", () => {
		const { hook } = setup()

		act(() => {
			emitPreviewItemRemoved(testUuid("a"))
		})

		expect(hook.result.current.prompt).not.toBeNull()

		hook.rerender({ items: [file("b", { stableUUID: "other" as File["stableUUID"] })], index: 0 })

		expect(hook.result.current.prompt).toBeNull()
	})

	it("follows the user's own move without announcing it, and announces one made elsewhere", () => {
		const { hook, commitSaved } = setup()

		hook.result.current.expectOwnChange(testUuid("a"), "move")

		act(() => {
			emitPreviewItemMoved(file("a", { parent: testUuid("elsewhere") }))
		})

		expect(commitSaved).toHaveBeenCalledTimes(1)
		expect(toast).not.toHaveBeenCalled()

		act(() => {
			emitPreviewItemMoved(file("a", { parent: testUuid("third") }))
		})

		expect(toast).toHaveBeenCalledWith("preview:previewMovedElsewhere")
	})

	it("shows the user's own version restore of a clean file unannounced", () => {
		setPreviewDirty(false)
		const { hook, commitSaved } = setup()

		hook.result.current.expectOwnChange(testUuid("a"), "restore")

		act(() => {
			emitPreviewFileRevised({ item: file("a-restored"), previousUuid: testUuid("a") })
		})

		expect(commitSaved.mock.lastCall?.[0]).toBe(testUuid("a"))
		expect(commitSaved.mock.lastCall?.[1].data.uuid).toBe(testUuid("a-restored"))
		expect(toast).not.toHaveBeenCalled()
	})

	it("shows the user's own version restore of a Shared by me file, whose row has no lineage id", () => {
		setPreviewDirty(false)
		const { hook, commitSaved } = setup([sharedFile("a", { stableUUID: undefined })], 0, undefined, "sharedOut")

		hook.result.current.expectOwnChange(testUuid("a"), "restore")

		act(() => {
			emitPreviewFileRevised({ item: file("a-restored"), previousUuid: testUuid("a") })
		})

		expect(commitSaved).toHaveBeenCalledExactlyOnceWith(testUuid("a"), file("a-restored"))
		expect(toast).not.toHaveBeenCalled()
	})

	it("carries a rename into a slot shown through an override, so a later save keeps the file's new name", () => {
		const { savedRef, commitSaved } = setup()

		commitSaved(testUuid("a"), file("a1"))
		commitSaved.mockClear()

		act(() => {
			emitPreviewFileMetaChanged(testUuid("a1"), meta("renamed.txt"))
		})

		expect(commitSaved).toHaveBeenCalledTimes(1)
		expect(nameOf(savedRef.current.get(testUuid("a")))).toBe("renamed.txt")
	})

	it("holds a trash made elsewhere during its own save, and asks about it only once the save failed", () => {
		const { hook, onItemRemoved } = setup()

		hook.result.current.saveStarted()

		act(() => {
			emitPreviewItemRemoved(testUuid("a"))
		})

		expect(hook.result.current.prompt).toBeNull()

		act(() => {
			hook.result.current.saveSettled(null)
		})

		expect(hook.result.current.prompt).toEqual({ kind: "deleted", frozenUuid: testUuid("a") })
		expect(onItemRemoved).not.toHaveBeenCalled()
	})

	it("drops a trash held during its own save once the save landed: the slot shows the saved file", () => {
		const { hook, commitSaved, onItemRemoved } = setup()

		hook.result.current.saveStarted()

		act(() => {
			emitPreviewItemRemoved(testUuid("a"))
		})

		act(() => {
			commitSaved(testUuid("a"), file("a1"))
			setPreviewDirty(false)
			hook.result.current.saveSettled(file("a1"))
		})

		expect(hook.result.current.prompt).toBeNull()
		expect(onItemRemoved).not.toHaveBeenCalled()
	})

	it.each([
		[
			"trashed",
			() => {
				emitPreviewItemRemoved(testUuid("a"))
			}
		],
		[
			"moved",
			() => {
				emitPreviewItemMoved(file("a", { parent: testUuid("elsewhere") }))
			}
		]
	])("drops a file %s elsewhere while its edits were saved as a copy, once their editor closed", (_, leave) => {
		const { hook, commitSaved, onItemRemoved } = setup()

		hook.result.current.saveStarted()
		act(leave)
		expect(onItemRemoved).not.toHaveBeenCalled()

		// As the image editor ends a copy that landed.
		act(() => {
			setPreviewDirty(false)
			hook.result.current.editsGone()
			hook.result.current.saveSettled(null)
		})

		expect(hook.result.current.prompt).toBeNull()
		expect(commitSaved).not.toHaveBeenCalled()
		expect(onItemRemoved).toHaveBeenCalledExactlyOnceWith(testUuid("a"))
	})

	it("drops a file trashed elsewhere during its export once that failed, its editor closed or left meanwhile", () => {
		const { hook, onItemRemoved } = setup()

		hook.result.current.saveStarted(testUuid("a"))

		act(() => {
			emitPreviewItemRemoved(testUuid("a"))
		})
		// Continue in background, then on to the next file, edited there.
		act(() => {
			setPreviewDirty(false)
			hook.result.current.editsGone()
		})
		hook.rerender({ items: [file("a"), file("b", { stableUUID: "other" as File["stableUUID"] })], index: 1 })
		act(() => {
			setPreviewDirty(true)
			hook.result.current.saveSettled(null, testUuid("a"))
		})

		expect(hook.result.current.prompt).toBeNull()
		expect(onItemRemoved).toHaveBeenCalledExactlyOnceWith(testUuid("a"))
	})

	it("keeps a file trashed elsewhere during a save that failed while its open editor reads clean, until the user steps away", () => {
		const { hook, onItemRemoved } = setup()

		hook.result.current.saveStarted()

		act(() => {
			emitPreviewItemRemoved(testUuid("a"))
		})
		act(() => {
			setPreviewDirty(false)
			hook.result.current.saveSettled(null)
		})

		expect(hook.result.current.prompt).toBeNull()
		expect(onItemRemoved).not.toHaveBeenCalled()

		hook.rerender({ items: [file("a"), file("b", { stableUUID: "other" as File["stableUUID"] })], index: 1 })

		expect(onItemRemoved).toHaveBeenCalledExactlyOnceWith(testUuid("a"))
	})

	it("follows a move held during a save that failed while its open editor reads clean", () => {
		const { hook, commitSaved, onItemRemoved } = setup()
		const moved = file("a", { parent: testUuid("elsewhere") })

		hook.result.current.saveStarted()

		act(() => {
			emitPreviewItemMoved(moved)
		})
		act(() => {
			setPreviewDirty(false)
			hook.result.current.saveSettled(null)
		})

		expect(commitSaved).toHaveBeenCalledExactlyOnceWith(testUuid("a"), moved)
		expect(onItemRemoved).not.toHaveBeenCalled()
	})

	it("forgets a held trash when the file is restored before the save settles", () => {
		const { hook } = setup()

		hook.result.current.saveStarted()

		act(() => {
			emitPreviewItemRemoved(testUuid("a"))
			emitPreviewItemRestored(testUuid("a"))
			hook.result.current.saveSettled(null)
		})

		expect(hook.result.current.prompt).toBeNull()
	})

	it("shows a newer version saved elsewhere once a spreadsheet reports its saved edits clean", () => {
		const { hook, commitSaved } = setup()

		hook.result.current.saveStarted()

		act(() => {
			emitPreviewFileRevised({ item: file("a1") })
			emitPreviewFileRevised({ item: file("a2") })
		})

		// The save made a1; a2 came after it. The spreadsheet has not reported its dirty bit yet.
		act(() => {
			commitSaved(testUuid("a"), file("a1"))
			hook.result.current.saveSettled(file("a1"))
		})

		expect(hook.result.current.prompt).toMatchObject({ kind: "revised", afterSave: true, theirs: { data: { uuid: testUuid("a2") } } })

		act(() => {
			setPreviewDirty(false)
		})

		expect(hook.result.current.prompt).toBeNull()
		expect(commitSaved.mock.lastCall?.[1].data.uuid).toBe(testUuid("a2"))
		expect(toast).toHaveBeenCalledWith("preview:previewUpdatedElsewhere")
	})

	// The video's export (a) carries on as a transfer; the user goes on to the text file (b), whose own changes are judged
	// as they come.
	function setupBehindExport() {
		const items = [file("a"), file("b", { stableUUID: "other" as File["stableUUID"] })]
		const context = setup(items)

		context.hook.result.current.saveStarted(testUuid("a"))
		context.hook.rerender({ items, index: 1 })

		return context
	}

	it("asks at once about another file's version while an export runs in the background, its own saves settled alone", () => {
		const { hook, commitSaved } = setupBehindExport()
		const b1 = file("b1", { stableUUID: "other" as File["stableUUID"] })

		hook.result.current.saveStarted()

		act(() => {
			emitPreviewFileRevised({ item: b1 })
			commitSaved(testUuid("b"), b1)
			hook.result.current.saveSettled(b1)
		})

		// The text save's own echo is the user's.
		expect(hook.result.current.prompt).toBeNull()

		// The export still runs: a version of the text saved elsewhere is asked about all the same.
		act(() => {
			emitPreviewFileRevised({ item: file("b2", { stableUUID: "other" as File["stableUUID"] }) })
		})

		expect(hook.result.current.prompt).toEqual({
			kind: "revised",
			frozenUuid: testUuid("b"),
			theirs: file("b2", { stableUUID: "other" as File["stableUUID"] })
		})

		act(() => {
			hook.result.current.saveSettled(file("a1"), testUuid("a"))
		})

		expect(hook.result.current.prompt).toMatchObject({ kind: "revised", theirs: { data: { uuid: testUuid("b2") } } })
		expect(toast).not.toHaveBeenCalledWith("previewSaveReplacedNewer")
	})

	it("tells at once that a save went over a newer version, though an export of another file still runs", () => {
		const { hook, commitSaved } = setupBehindExport()
		const b2 = file("b2", { stableUUID: "other" as File["stableUUID"] })

		hook.result.current.saveStarted()

		act(() => {
			emitPreviewFileRevised({ item: file("b1", { stableUUID: "other" as File["stableUUID"] }) })
			commitSaved(testUuid("b"), b2)
			hook.result.current.saveSettled(b2)
		})

		expect(toast).toHaveBeenCalledWith("previewSaveReplacedNewer")
	})

	it("shows a clean file's newer version at once while an export of another file runs", () => {
		setPreviewDirty(false)
		const { commitSaved } = setupBehindExport()

		act(() => {
			emitPreviewFileRevised({ item: file("b-theirs", { stableUUID: "other" as File["stableUUID"] }) })
		})

		expect(commitSaved.mock.lastCall?.[0]).toBe(testUuid("b"))
		expect(commitSaved.mock.lastCall?.[1].data.uuid).toBe(testUuid("b-theirs"))
		expect(toast).toHaveBeenCalledWith("preview:previewUpdatedElsewhere")
	})

	it("asks at once about an edited file trashed elsewhere while an export of another file runs", () => {
		const { hook } = setupBehindExport()

		act(() => {
			emitPreviewItemRemoved(testUuid("b"))
		})

		expect(hook.result.current.prompt).toEqual({ kind: "deleted", frozenUuid: testUuid("b") })
	})

	it("keeps what an export's own slot holds until that export ends, whatever else is saved meanwhile", () => {
		const { hook, commitSaved } = setup()

		hook.result.current.saveStarted(testUuid("a"))

		act(() => {
			emitPreviewFileRevised({ item: file("theirs") })
			emitPreviewItemRemoved(testUuid("a"))
		})
		hook.rerender({ items: [file("a"), file("b", { stableUUID: "other" as File["stableUUID"] })], index: 1 })
		hook.result.current.saveStarted()

		act(() => {
			hook.result.current.saveSettled(null)
		})

		expect(commitSaved).not.toHaveBeenCalled()
		expect(hook.result.current.prompt).toBeNull()

		// The export failed: the version saved elsewhere stands.
		act(() => {
			hook.result.current.saveSettled(null, testUuid("a"))
		})

		expect(commitSaved.mock.lastCall?.[0]).toBe(testUuid("a"))
		expect(commitSaved.mock.lastCall?.[1].data.uuid).toBe(testUuid("theirs"))
	})

	it("settles the overlay's own save on the slot it started on, though another is on screen by then", () => {
		const items = [file("a"), file("b", { stableUUID: "other" as File["stableUUID"] })]
		const { hook, commitSaved } = setup(items)

		hook.result.current.saveStarted()

		act(() => {
			emitPreviewFileRevised({ item: file("theirs") })
		})
		hook.rerender({ items, index: 1 })

		act(() => {
			hook.result.current.saveSettled(null)
		})

		expect(commitSaved.mock.lastCall?.[0]).toBe(testUuid("a"))
		expect(commitSaved.mock.lastCall?.[1].data.uuid).toBe(testUuid("theirs"))
	})

	it("settles held versions against each file's own save when two saves overlap", () => {
		const { hook, commitSaved } = setup()

		hook.result.current.saveStarted()
		hook.result.current.saveStarted()

		act(() => {
			emitPreviewFileRevised({ item: file("theirs") })
			emitPreviewFileRevised({ item: file("a1") })
			emitPreviewFileRevised({ item: file("a2") })
			commitSaved(testUuid("a"), file("a2"))
			hook.result.current.saveSettled(file("a1"))
		})

		// One save still runs: nothing is judged yet.
		expect(toast).not.toHaveBeenCalled()

		act(() => {
			hook.result.current.saveSettled(file("a2"))
		})

		// "theirs" came before the saves and went under them; both echoes are the user's own.
		expect(toast).toHaveBeenCalledWith("previewSaveReplacedNewer")
		expect(hook.result.current.prompt).toBeNull()
	})

	it("loading theirs does not also show them through the clean-after-save path", () => {
		const { hook, commitSaved } = setup()

		hook.result.current.saveStarted()

		act(() => {
			emitPreviewFileRevised({ item: file("a1") })
			emitPreviewFileRevised({ item: file("a2") })
			commitSaved(testUuid("a"), file("a1"))
			hook.result.current.saveSettled(file("a1"))
		})
		expect(hook.result.current.prompt).toMatchObject({ kind: "revised", afterSave: true })
		commitSaved.mockClear()

		act(() => {
			hook.result.current.loadTheirs()
		})

		expect(commitSaved).toHaveBeenCalledTimes(1)
		expect(toast).not.toHaveBeenCalledWith("preview:previewUpdatedElsewhere")
	})

	it("uploads a new file once however often it is asked while the first upload runs", async () => {
		const { hook } = setup()
		const upload = Promise.withResolvers<{ status: "success"; item: DriveItem }>()

		runPreviewSave.mockReturnValue(upload.promise)

		act(() => {
			emitPreviewItemRemoved(testUuid("a"))
		})

		let first: Promise<void> = Promise.resolve()

		act(() => {
			first = hook.result.current.saveMineAsNewFile()
			void hook.result.current.saveMineAsNewFile()
		})

		await act(async () => {
			upload.resolve({ status: "success", item: file("copy", { stableUUID: "copy" as File["stableUUID"] }) })
			await first
		})

		expect(runPreviewSave).toHaveBeenCalledTimes(1)
	})

	it("keeps asking while an open entry reads clean on its way into the session", () => {
		const { hook, commitSaved } = setup()

		act(() => {
			emitPreviewFileRevised({ item: file("theirs") })
		})
		act(() => {
			setPreviewDirty(false)
		})
		act(() => {
			setPreviewDirty(true)
		})

		expect(hook.result.current.prompt).toMatchObject({ kind: "revised" })
		expect(commitSaved).not.toHaveBeenCalled()
	})

	it("drops a file gone elsewhere unasked once the edits asked about went with their editor", () => {
		const { hook, onItemRemoved } = setup()

		act(() => {
			emitPreviewItemRemoved(testUuid("a"))
		})
		expect(hook.result.current.prompt).toMatchObject({ kind: "deleted" })
		act(() => {
			setPreviewDirty(false)
			hook.result.current.editsGone()
		})

		expect(hook.result.current.prompt).toBeNull()
		expect(onItemRemoved).toHaveBeenCalledWith(testUuid("a"))
	})

	it("shows the newer version unasked once the edits asked about went with their editor, but not under their upload as a new file", async () => {
		const { hook, commitSaved } = setup()
		const upload = Promise.withResolvers<{ status: "error"; dto: null }>()

		runPreviewSave.mockReturnValue(upload.promise)

		act(() => {
			emitPreviewFileRevised({ item: file("theirs") })
		})

		let written: Promise<void> = Promise.resolve()

		act(() => {
			written = hook.result.current.saveMineAsNewFile()
		})
		act(() => {
			setPreviewDirty(false)
			hook.result.current.editsGone()
		})

		expect(hook.result.current.prompt).toMatchObject({ kind: "revised" })
		expect(commitSaved).not.toHaveBeenCalled()

		await act(async () => {
			upload.resolve({ status: "error", dto: null })
			await written
		})

		expect(hook.result.current.prompt).toBeNull()
		expect(commitSaved.mock.lastCall?.[1].data.uuid).toBe(testUuid("theirs"))
		expect(toast).toHaveBeenCalledWith("preview:previewUpdatedElsewhere")
	})

	it("after a reconnect, applies a rename made meanwhile to the pager", async () => {
		const events: string[] = []
		const unsubscribe = subscribePreviewReconcile(event => {
			events.push(event.type)
		})

		serveListing([file("a", { meta: meta("renamed.txt") })])
		setup()

		act(() => {
			emitPreviewResync()
		})
		await flush()

		expect(events).toContain("fileMeta")
		unsubscribe()
	})

	it("after a reconnect, asks about a file no longer in its directory", async () => {
		serveListing([])
		const { hook } = setup()

		act(() => {
			emitPreviewResync()
		})
		await flush()

		expect(hook.result.current.prompt).toEqual({ kind: "deleted", frozenUuid: testUuid("a") })
	})

	it("after a reconnect, drops a clean slot no longer in its directory from the pager", async () => {
		setPreviewDirty(false)
		serveListing([])
		const { onItemRemoved } = setup()

		act(() => {
			emitPreviewResync()
		})
		await flush()

		expect(onItemRemoved).toHaveBeenCalledWith(testUuid("a"))
	})

	it("looks a slot up once per reconnect, an off-screen one when it comes on screen", async () => {
		setPreviewDirty(false)
		const b = file("b", { stableUUID: "other" as File["stableUUID"] })
		const listing = serveListing([file("a"), file("b2", { stableUUID: "other" as File["stableUUID"] })])
		const { hook, commitSaved } = setup([file("a"), b])

		act(() => {
			emitPreviewResync()
		})
		await flush()

		expect(listing.reads()).toBe(1)
		expect(commitSaved).not.toHaveBeenCalled()

		hook.rerender({ items: [file("a"), b], index: 1 })
		await flush()

		expect(listing.reads()).toBe(2)
		expect(commitSaved.mock.lastCall?.[0]).toBe(testUuid("b"))
		expect(commitSaved.mock.lastCall?.[1].data.uuid).toBe(testUuid("b2"))

		hook.rerender({ items: [file("a"), b], index: 0 })
		hook.rerender({ items: [file("a"), b], index: 1 })
		await flush()

		expect(listing.reads()).toBe(2)
	})

	it("looks up a slot opened from a listing restored from disk, showing the version saved since", async () => {
		setPreviewDirty(false)
		listings.current = false

		// The file was saved again (by this user before a reload, or elsewhere): the restored row names the
		// version before.
		const listing = serveListing([file("a2"), file("b", { stableUUID: "other" as File["stableUUID"] })])
		const { hook, commitSaved } = setup()

		await flush()

		expect(listing.reads()).toBe(1)
		expect(commitSaved.mock.lastCall?.[0]).toBe(testUuid("a"))
		expect(commitSaved.mock.lastCall?.[1].data.uuid).toBe(testUuid("a2"))

		// Once per slot until a reconnect.
		hook.rerender({ items: [file("a"), file("b", { stableUUID: "other" as File["stableUUID"] })], index: 0 })
		await flush()

		expect(listing.reads()).toBe(1)
	})

	it("shows this tab's own save from before a reload unannounced, and one made elsewhere announced", async () => {
		const { recordOwnSave } = await import("@/features/preview/lib/ownSaves")

		setPreviewDirty(false)
		listings.current = false
		recordOwnSave(testUuid("a2"))
		serveListing([file("a2")])

		const own = setup()

		await flush()

		expect(own.commitSaved.mock.lastCall?.[1].data.uuid).toBe(testUuid("a2"))
		expect(toast).not.toHaveBeenCalledWith("preview:previewUpdatedElsewhere")
		own.hook.unmount()

		serveListing([file("a3")])

		const elsewhere = setup()

		await flush()

		expect(elsewhere.commitSaved.mock.lastCall?.[1].data.uuid).toBe(testUuid("a3"))
		expect(toast).toHaveBeenCalledWith("preview:previewUpdatedElsewhere")
	})

	it("asks before showing a newer version over unsaved edits made in a slot from a restored listing", async () => {
		listings.current = false
		serveListing([file("a2")])

		const { hook, commitSaved } = setup()

		await flush()

		expect(hook.result.current.prompt?.kind).toBe("revised")
		expect(commitSaved).not.toHaveBeenCalled()
	})

	it("looks up a slot opened from a restored recents listing in that listing, once, showing the version saved since", async () => {
		setPreviewDirty(false)
		listings.current = false
		cachedListings.set("recents:", [file("a"), file("b", { stableUUID: "other" as File["stableUUID"] })])

		const listing = serveListing([file("a2"), file("b", { stableUUID: "other" as File["stableUUID"] })])
		const { hook, commitSaved } = setup(undefined, undefined, undefined, "recents")

		await flush()

		expect(listing.read).toEqual(["recents:"])
		expect(commitSaved.mock.lastCall?.[0]).toBe(testUuid("a"))
		expect(commitSaved.mock.lastCall?.[1].data.uuid).toBe(testUuid("a2"))

		// Not again for the slot, nor after a reconnect: the listing rereads on every mount and focus.
		act(() => {
			emitPreviewResync()
		})
		hook.rerender({ items: [file("a"), file("b", { stableUUID: "other" as File["stableUUID"] })], index: 0 })
		await flush()

		expect(listing.reads()).toBe(1)
	})

	it("keeps a slot from a restored favorites listing its fresh read no longer holds", async () => {
		setPreviewDirty(false)
		listings.current = false
		cachedListings.set("favorites:", [file("a")])
		serveListing([])

		const { onItemRemoved, commitSaved } = setup(undefined, undefined, undefined, "favorites")

		await flush()

		expect(onItemRemoved).not.toHaveBeenCalled()
		expect(commitSaved).not.toHaveBeenCalled()
	})

	it("looks up a file of a restored shared directory listing in it, showing the version saved since", async () => {
		setPreviewDirty(false)
		listings.current = false
		cachedListings.set(`sharedOut:${testUuid("parent")}`, [sharedFile("a")])

		const listing = serveListing([sharedFile("a2")])
		const { commitSaved } = setup([sharedFile("a")], 0, undefined, "sharedOut")

		await flush()

		expect(listing.read).toEqual([`sharedOut:${testUuid("parent")}`])
		expect(commitSaved.mock.lastCall?.[1].data.uuid).toBe(testUuid("a2"))
	})

	it("looks up a file shared on its own in the restored shared root listing", async () => {
		setPreviewDirty(false)
		listings.current = false
		cachedListings.set("sharedIn:", [sharedFile("a", { meta: meta("old.txt") })])

		const events: string[] = []
		const unsubscribe = subscribePreviewReconcile(event => {
			events.push(event.type)
		})
		const listing = serveListing([sharedFile("a")])

		setup([sharedFile("a", { meta: meta("old.txt") })], 0, undefined, "sharedIn")

		await flush()

		expect(listing.read).toEqual(["sharedIn:"])
		// Renamed since.
		expect(events).toContain("fileMeta")
		unsubscribe()
	})

	it("never looks up a slot of a variant whose listing was read this session, or that its listing does not hold", async () => {
		cachedListings.set("links:", [file("other")])

		const listing = serveListing([file("a2")])

		listings.current = true
		setup(undefined, undefined, undefined, "recents").hook.unmount()
		// A chat's link opens with the links variant, its file in no listing.
		listings.current = false
		setup(undefined, undefined, undefined, "links")
		await flush()

		expect(listing.reads()).toBe(0)
	})

	it("reopens on a file saved anew from its own upload, not a download of it", async () => {
		clearPreviewCache()
		// A spreadsheet's bytes: jsdom's TextEncoder returns another realm's Uint8Array, which the cache
		// refuses.
		const { hook, commitSaved } = setup(undefined, undefined, () => Promise.resolve(Uint8Array.of(1, 2, 3)))
		const saved = file("new", { stableUUID: "new" as File["stableUUID"] })

		runPreviewSave.mockResolvedValueOnce({ status: "success", item: saved })

		act(() => {
			emitPreviewItemRemoved(testUuid("a"))
		})

		await act(async () => {
			await hook.result.current.saveMineAsNewFile()
		})

		expect(commitSaved.mock.lastCall?.[1].data.uuid).toBe(testUuid("new"))
		expect(getPreviewBytes("authed", testUuid("new"))).toEqual(Uint8Array.of(1, 2, 3))
	})

	it("keeps no copy of a conflicted copy the preview does not go on to show", async () => {
		clearPreviewCache()
		const { hook } = setup()

		runPreviewSave.mockResolvedValueOnce({ status: "success", item: file("copy", { stableUUID: "copy" as File["stableUUID"] }) })

		act(() => {
			emitPreviewFileRevised({ item: file("a1") })
		})

		await act(async () => {
			await hook.result.current.saveMineAsNewFile()
		})

		expect(getPreviewBytes("authed", testUuid("copy"))).toBeUndefined()
	})

	// A deck's edits are a save its session streams to the upload: its copy goes over the port, never as bytes.
	function deckEdits(
		announced: boolean,
		result: "written" | "unchanged"
	): PresentationSaveEdits & { closed: () => boolean; commits: () => number } {
		let closed = false
		let commits = 0

		return {
			kind: "port",
			port: { close: () => (closed = true) } as unknown as MessagePort,
			announced: Promise.resolve(announced),
			result: Promise.resolve(result === "written" ? { kind: "written", bytes: 3, revision: 2, notices: [] } : { kind: "unchanged" }),
			commit: () => {
				commits++

				return Promise.resolve({ dirty: false })
			},
			closed: () => closed,
			commits: () => commits
		}
	}

	it("keeps a deck's edits as a conflicted copy uploaded from its session's port, without moving the session onto it", async () => {
		clearPreviewCache()
		const edits = deckEdits(true, "written")
		const { hook, commitSaved } = setup(undefined, undefined, () => Promise.resolve(edits))
		const theirs = file("a1")

		runPreviewSave.mockResolvedValueOnce({ status: "success", item: file("copy", { stableUUID: "copy" as File["stableUUID"] }) })

		act(() => {
			emitPreviewFileRevised({ item: theirs })
		})

		await act(async () => {
			await hook.result.current.saveMineAsNewFile()
		})

		expect(runPreviewSave.mock.lastCall?.[1]).toMatchObject({
			content: { port: edits.port },
			asNewFile: expect.stringContaining("(conflicted copy ") as unknown
		})
		expect(edits.commits()).toBe(0)
		expect(commitSaved.mock.lastCall?.[1].data.uuid).toBe(testUuid("a1"))
		expect(getPreviewBytes("authed", testUuid("copy"))).toBeUndefined()
		expect(toast.success).toHaveBeenCalled()
	})

	it("opens no upload for a deck whose session has nothing to write, and says the copy failed", async () => {
		const edits = deckEdits(false, "unchanged")
		const { hook } = setup(undefined, undefined, () => Promise.resolve(edits))

		act(() => {
			emitPreviewFileRevised({ item: file("a1") })
		})

		await act(async () => {
			await hook.result.current.saveMineAsNewFile()
		})

		expect(runPreviewSave).not.toHaveBeenCalled()
		expect(edits.closed()).toBe(true)
		expect(toast.error).toHaveBeenCalledWith("previewSaveAsNewFileFailed")
	})

	it("names a new file from one listing read, however many names are taken, without a name lookup per candidate", async () => {
		vi.useFakeTimers({ toFake: ["Date"] })
		vi.setSystemTime(new Date(2026, 10, 18, 14, 3))

		try {
			const stamp = "2026-11-18 14-03"
			const listing = serveListing([
				file("a", { meta: meta("Notes.TXT") }),
				file("c1", { meta: meta(`notes (conflicted copy ${stamp}).txt`) }),
				file("c2", { meta: meta(`notes (conflicted copy ${stamp} 2).txt`) })
			])
			const { hook } = setup(undefined, undefined, () => Promise.resolve(Uint8Array.of(1)))

			runPreviewSave.mockResolvedValueOnce({ status: "success", item: file("copy", { stableUUID: "copy" as File["stableUUID"] }) })

			act(() => {
				emitPreviewItemRemoved(testUuid("a"))
			})

			await act(async () => {
				await hook.result.current.saveMineAsNewFile()
			})

			expect(runPreviewSave.mock.lastCall?.[1]).toMatchObject({ asNewFile: `notes (conflicted copy ${stamp} 3).txt` })
			expect(listing.reads()).toBe(1)
			expect(nameExistsInDirectory).not.toHaveBeenCalled()
		} finally {
			vi.useRealTimers()
		}
	})

	it("aborts a deck's save and lets its written file go when the directory's names cannot be read", async () => {
		const { SAVE_PORT_CHUNK, savePortWriter } = await import("@filen/shared/savePort")
		const channel = new MessageChannel()
		// The session's writer, blocked until the upload pulls (it never will).
		const writer = savePortWriter(channel.port1)
		const blocked = writer.write(new Uint8Array(SAVE_PORT_CHUNK)).then(
			() => "written",
			() => "aborted"
		)
		const abandon = vi.fn(() => Promise.resolve())
		const edits: PresentationSaveEdits = {
			kind: "port",
			port: channel.port2,
			announced: Promise.resolve(true),
			result: blocked.then(() => ({ kind: "written", bytes: 3, revision: 2, notices: [] })),
			commit: () => Promise.resolve({ dirty: false }),
			abandon
		}
		const { hook } = setup(undefined, undefined, () => Promise.resolve(edits))

		vi.mocked(driveListingQueryOptions).mockImplementation(
			(variant, uuid) =>
				({
					queryKey: ["drive", "listing", { variant, uuid, failing: true }],
					queryFn: () => Promise.reject(new Error("parent gone")),
					retry: false
				}) as unknown as ReturnType<typeof driveListingQueryOptions>
		)

		act(() => {
			emitPreviewFileRevised({ item: file("a1") })
		})

		await act(async () => {
			await hook.result.current.saveMineAsNewFile()
		})

		await expect(blocked).resolves.toBe("aborted")
		await expect(writer.aborted).resolves.toBe("cancelled")
		expect(abandon).toHaveBeenCalledOnce()
		expect(runPreviewSave).not.toHaveBeenCalled()
		expect(toast.error.mock.calls).toEqual([["previewSaveAsNewFileFailed"]])
	})

	it("drops a deleted file kept on screen from the pager once the user steps away from it", () => {
		const { hook, onItemRemoved } = setup()

		act(() => {
			emitPreviewItemRemoved(testUuid("a"))
		})
		act(() => {
			hook.result.current.keepMine()
		})

		expect(onItemRemoved).not.toHaveBeenCalled()

		// Stepping away asks first, and a discard clears the edits with the step.
		act(() => {
			setPreviewDirty(false)
			hook.rerender({ items: [file("a"), file("b", { stableUUID: "other" as File["stableUUID"] })], index: 1 })
		})

		expect(onItemRemoved).toHaveBeenCalledExactlyOnceWith(testUuid("a"))
	})

	it("keeps a deleted file kept on screen through an undo back to clean, and forgets it once restored", () => {
		const b = file("b", { stableUUID: "other" as File["stableUUID"] })
		const { hook, onItemRemoved } = setup()

		act(() => {
			emitPreviewItemRemoved(testUuid("a"))
		})
		act(() => {
			hook.result.current.keepMine()
		})
		// An undo back to the saved content reports clean; the slot, and its redo history, stay.
		act(() => {
			setPreviewDirty(false)
		})

		expect(onItemRemoved).not.toHaveBeenCalled()

		act(() => {
			emitPreviewItemRestored(testUuid("a"))
		})
		act(() => {
			hook.rerender({ items: [file("a"), b], index: 1 })
		})

		expect(onItemRemoved).not.toHaveBeenCalled()
	})

	// "Keep mine", or a video's "Save mine as new", answers the question; the edits it kept go with their editor later.
	it("drops a deleted file kept on screen once the edits it was kept for went with their editor", () => {
		const { hook, onItemRemoved } = setup()

		act(() => {
			emitPreviewItemRemoved(testUuid("a"))
		})
		act(() => {
			hook.result.current.keepMine()
		})
		act(() => {
			setPreviewDirty(false)
			hook.result.current.editsGone()
		})

		expect(onItemRemoved).toHaveBeenCalledExactlyOnceWith(testUuid("a"))
	})

	it("shows the version edits were kept over once they went with their editor, as it stands by then", () => {
		const { hook, savedRef, commitSaved } = setup()

		act(() => {
			emitPreviewFileRevised({ item: file("a1") })
		})
		act(() => {
			hook.result.current.keepMine()
		})
		act(() => {
			emitPreviewFileMetaChanged(testUuid("a1"), meta("renamed.txt"))
			emitPreviewItemMoved(file("a1", { parent: testUuid("elsewhere"), meta: meta("renamed.txt") }))
		})

		expect(commitSaved).not.toHaveBeenCalled()

		act(() => {
			setPreviewDirty(false)
			hook.result.current.editsGone()
		})

		const shown = savedRef.current.get(testUuid("a"))

		expect(shown?.data.uuid).toBe(testUuid("a1"))
		expect(shown?.data.parent).toBe(testUuid("elsewhere"))
		expect(nameOf(shown)).toBe("renamed.txt")
		expect(toast).toHaveBeenCalledExactlyOnceWith("preview:previewUpdatedElsewhere")
	})

	it("drops the slot once its edits went when the version they were kept over was trashed meanwhile, unless it was restored", () => {
		for (const restored of [false, true]) {
			const { hook, commitSaved, onItemRemoved } = setup()

			setPreviewDirty(true)
			act(() => {
				emitPreviewFileRevised({ item: file("a1") })
			})
			act(() => {
				hook.result.current.keepMine()
			})
			act(() => {
				emitPreviewItemRemoved(testUuid("a1"))

				if (restored) {
					emitPreviewItemRestored(testUuid("a1"))
				}
			})
			act(() => {
				setPreviewDirty(false)
				hook.result.current.editsGone()
			})

			expect(onItemRemoved).toHaveBeenCalledTimes(restored ? 0 : 1)
			expect(commitSaved).toHaveBeenCalledTimes(restored ? 1 : 0)
			hook.unmount()
		}
	})

	it("applies what edits were kept over only once the save their editor left behind ended without a new version", () => {
		for (const landed of [false, true]) {
			const { hook, savedRef, commitSaved, onItemRemoved } = setup()

			setPreviewDirty(true)
			act(() => {
				emitPreviewFileRevised({ item: file("a1") })
			})
			act(() => {
				hook.result.current.keepMine()
			})
			hook.result.current.saveStarted()
			act(() => {
				setPreviewDirty(false)
				hook.result.current.editsGone()
			})

			expect(commitSaved).not.toHaveBeenCalled()

			act(() => {
				if (landed) {
					commitSaved(testUuid("a"), file("mine"))
				}

				hook.result.current.saveSettled(landed ? file("mine") : null)
			})

			expect(savedRef.current.get(testUuid("a"))?.data.uuid).toBe(testUuid(landed ? "mine" : "a1"))
			expect(onItemRemoved).not.toHaveBeenCalled()
			hook.unmount()
		}
	})

	it("shows the version edits were kept over, unannounced, once the user stepped away from them, not on an undo", () => {
		const { hook, savedRef, commitSaved } = setup()

		act(() => {
			emitPreviewFileRevised({ item: file("a1") })
		})
		act(() => {
			hook.result.current.keepMine()
		})
		act(() => {
			setPreviewDirty(false)
		})

		expect(commitSaved).not.toHaveBeenCalled()

		hook.rerender({ items: [file("a"), file("b", { stableUUID: "other" as File["stableUUID"] })], index: 1 })

		expect(savedRef.current.get(testUuid("a"))?.data.uuid).toBe(testUuid("a1"))
		expect(toast).not.toHaveBeenCalled()
	})

	// A version restore puts the version's own uuid back.
	it.each([
		["a newer version, saved over and restored here", "revised", "here"],
		["its deletion, saved over and restored here", "deleted", "here"],
		["a newer version, restored elsewhere", "revised", "elsewhere"],
		["a newer version, restored while the socket was down", "revised", "unheard"]
	])("keeps showing the version edits were kept on over %s", async (_, over, restored) => {
		const { hook, savedRef, commitSaved, onItemRemoved } = setup()
		const other = file("b", { stableUUID: "other" as File["stableUUID"] })
		const shown = (): string => savedRef.current.get(testUuid("a"))?.data.uuid ?? testUuid("a")

		act(() => {
			if (over === "revised") {
				emitPreviewFileRevised({ item: file("a1") })
			} else {
				emitPreviewItemRemoved(testUuid("a"))
			}
		})
		act(() => {
			hook.result.current.keepMine()
		})

		if (restored === "here") {
			act(() => {
				hook.result.current.saveStarted()
			})
			act(() => {
				commitSaved(testUuid("a"), file("a2"))
				setPreviewDirty(false)
				hook.result.current.saveSettled(file("a2"))
			})
			act(() => {
				emitPreviewFileRevised({ item: file("a"), previousUuid: testUuid("a2") })
			})
		} else if (restored === "elsewhere") {
			act(() => {
				emitPreviewFileRevised({ item: file("a"), previousUuid: testUuid("a1") })
			})
		} else {
			serveListing([file("a"), other])
			act(() => {
				emitPreviewResync()
			})
			await flush()
		}

		expect(shown()).toBe(testUuid("a"))

		toast.mockClear()
		act(() => {
			setPreviewDirty(false)
			hook.result.current.editsGone()
		})
		hook.rerender({ items: [file("a"), other], index: 1 })

		expect(shown()).toBe(testUuid("a"))
		expect(toast).not.toHaveBeenCalled()
		expect(onItemRemoved).not.toHaveBeenCalled()
	})

	it("keeps a deleted file whose edits are still being saved in the pager when the user steps away, until that fails", () => {
		const { hook, onItemRemoved } = setup()

		act(() => {
			emitPreviewItemRemoved(testUuid("a"))
		})
		act(() => {
			hook.result.current.keepMine()
		})
		hook.result.current.saveStarted(testUuid("a"))
		act(() => {
			setPreviewDirty(false)
			hook.rerender({ items: [file("a"), file("b", { stableUUID: "other" as File["stableUUID"] })], index: 1 })
		})

		expect(onItemRemoved).not.toHaveBeenCalled()

		act(() => {
			hook.result.current.saveSettled(null, testUuid("a"))
		})

		expect(onItemRemoved).toHaveBeenCalledExactlyOnceWith(testUuid("a"))
	})

	// The editor refused to write its edits (a character the file's encoding cannot hold): its own reason, once, and no
	// failure logged or toasted.
	it("tells why an editor refused to write a copy, without a failure", async () => {
		const { SaveRefusedError } = await vi.importActual<typeof import("@/features/drive/lib/previewSave.logic")>(
			"@/features/drive/lib/previewSave.logic"
		)
		const { hook } = setup(undefined, undefined, () => Promise.reject(new SaveRefusedError("previewTextUnencodableSaveAsNew")))

		logError.mockClear()
		toast.error.mockClear()

		act(() => {
			emitPreviewFileRevised({ item: file("a1") })
		})

		await act(async () => {
			await hook.result.current.saveMineAsNewFile()
		})

		expect(toast.error.mock.calls).toEqual([["previewTextUnencodableSaveAsNew"]])
		expect(logError).not.toHaveBeenCalled()
		expect(runPreviewSave).not.toHaveBeenCalled()
		// Its Keep mine leads back to the editor.
		expect(hook.result.current.prompt).toMatchObject({ kind: "revised" })
	})

	it("goes back to the editor when it refused to write a deleted file's edits, which stay", async () => {
		const { SaveRefusedError } = await vi.importActual<typeof import("@/features/drive/lib/previewSave.logic")>(
			"@/features/drive/lib/previewSave.logic"
		)
		const { hook, commitSaved, onItemRemoved } = setup(undefined, undefined, () =>
			Promise.reject(new SaveRefusedError("previewSheetTextUnsent"))
		)

		act(() => {
			emitPreviewItemRemoved(testUuid("a"))
		})
		expect(hook.result.current.prompt).toEqual({ kind: "deleted", frozenUuid: testUuid("a") })

		await act(async () => {
			await hook.result.current.saveMineAsNewFile()
		})

		expect(toast.error.mock.calls).toEqual([["previewSheetTextUnsent"]])
		expect(hook.result.current).toMatchObject({ prompt: null, pending: false })
		expect(usePreviewUnsavedGuardStore.getState().dirty).toBe(true)
		expect(commitSaved).not.toHaveBeenCalled()
		expect(onItemRemoved).not.toHaveBeenCalled()

		// A save of them never lands on its name, which another file took meanwhile; a file still there is saved as ever.
		serveListing([file("other", { stableUUID: "unrelated" as File["stableUUID"], meta: meta("Notes.txt") })])
		queryClient.clear()
		await expect(hook.result.current.newFileForGone(testUuid("a"), file("a"))).resolves.toMatchObject({
			item: { data: { uuid: testUuid("a") } },
			name: expect.stringMatching(/^notes \(conflicted copy .*\)\.txt$/) as unknown
		})
		serveListing([])
		queryClient.clear()
		await expect(hook.result.current.newFileForGone(testUuid("a"), file("a"))).resolves.toMatchObject({ name: "notes.txt" })
		expect(hook.result.current.newFileForGone(testUuid("a"), file("saved"))).toBeNull()
		expect(hook.result.current.newFileForGone(testUuid("b"), file("b"))).toBeNull()

		// The gone file leaves the pager with the user, as one kept by choice does.
		act(() => {
			setPreviewDirty(false)
			hook.rerender({ items: [file("a"), file("b", { stableUUID: "other" as File["stableUUID"] })], index: 1 })
		})
		expect(onItemRemoved).toHaveBeenCalledExactlyOnceWith(testUuid("a"))
	})
})
