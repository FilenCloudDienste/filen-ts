import { vi, describe, it, expect, beforeEach } from "vitest"

const { mockRouterPush } = vi.hoisted(() => ({
	mockRouterPush: vi.fn()
}))

vi.mock("expo-router", () => ({
	router: {
		push: mockRouterPush
	}
}))

vi.mock("@/lib/router", () => ({
	router: {
		push: mockRouterPush
	}
}))

vi.mock("@/lib/utils", () => ({}))

vi.mock("@/constants", async () => await import("@/tests/mocks/constants"))
vi.mock("@filen/sdk-rs", () => ({}))

import { useDrivePreviewStore } from "@/stores/useDrivePreview.store"
import type { GalleryItemTagged } from "@/components/drivePreview/gallery"
import type { DrivePath } from "@/hooks/useDrivePath"
import fileKindVerdicts from "@/lib/fileKindVerdicts"
import {
	makeDrivePath,
	makeDriveGalleryItem,
	makeInitialDriveItem,
	makeInitialExternalItem,
	resetDrivePreviewStore
} from "@/tests/fixtures/drivePreview"

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("useDrivePreviewStore.open — uncovered spec cases", () => {
	beforeEach(() => {
		resetDrivePreviewStore()
		mockRouterPush.mockClear()
	})

	describe("null decryptedMeta exclusion", () => {
		it("excludes drive items with null decryptedMeta from the gallery filter (regular drive path)", () => {
			const nullMetaItem = makeDriveGalleryItem("null-meta", "photo.jpg", "file", null)
			const validItem = makeDriveGalleryItem("valid", "valid.jpg")
			const items: GalleryItemTagged[] = [nullMetaItem, validItem]

			useDrivePreviewStore.getState().open({
				items,
				initialItem: makeInitialDriveItem("valid", "valid.jpg")
			})

			const state = useDrivePreviewStore.getState()
			const uuids = state.items.map(i => (i as Extract<GalleryItemTagged, { type: "drive" }>).data.data.uuid)

			expect(uuids).not.toContain("null-meta")
			expect(uuids).toContain("valid")
		})

		// The photos grid filters with isPhotoGridItem (photosUtils.test.ts pins its exclusions) and hands
		// that list over; the store does not classify it a second time.
		it("passes the photos grid list through unchanged, in order", () => {
			const photosDrivePath = makeDrivePath("photos")
			const items: GalleryItemTagged[] = [
				makeDriveGalleryItem("vid1", "clip.mp4"),
				makeDriveGalleryItem("raw1", "shot.cr2"),
				makeDriveGalleryItem("jpg1", "photo.jpg")
			]

			useDrivePreviewStore.getState().open({
				items,
				initialItem: makeInitialDriveItem("raw1", "shot.cr2", photosDrivePath)
			})

			const state = useDrivePreviewStore.getState()

			expect(state.items).toEqual(items)
			expect(state.currentIndex).toBe(1)
			expect(uuidOf(state.currentItem)).toBe("raw1")
			expect(mockRouterPush).toHaveBeenCalledTimes(1)
		})

		it("returns early (no navigation) when the only matching item has null decryptedMeta and initialItem is missing", () => {
			// Only item is a null-meta item; it gets filtered out, so initialScrollIndex will be -1
			const nullMetaItem = makeDriveGalleryItem("null-meta", "photo.jpg", "file", null)
			const items: GalleryItemTagged[] = [nullMetaItem]

			useDrivePreviewStore.getState().open({
				items,
				initialItem: makeInitialDriveItem("null-meta", "photo.jpg")
			})

			// initItem is undefined (filtered out), so open() returns early
			expect(useDrivePreviewStore.getState().currentItem).toBeNull()
			expect(useDrivePreviewStore.getState().currentIndex).toBeNull()
			expect(mockRouterPush).not.toHaveBeenCalled()
		})
	})

	describe("svg inclusion (image-equivalent for gallery membership)", () => {
		it("includes a .svg item in the gallery filter (regular drive path) and resolves it as the opened item", () => {
			const svgItem = makeDriveGalleryItem("svg1", "logo.svg")
			const jpgItem = makeDriveGalleryItem("jpg1", "photo.jpg")
			const items: GalleryItemTagged[] = [svgItem, jpgItem]

			useDrivePreviewStore.getState().open({
				items,
				initialItem: makeInitialDriveItem("svg1", "logo.svg")
			})

			const state = useDrivePreviewStore.getState()
			const uuids = state.items.map(i => (i as Extract<GalleryItemTagged, { type: "drive" }>).data.data.uuid)

			expect(uuids).toContain("svg1")
			// initialScrollIndex must resolve (not -1), else open() bails with a null currentItem.
			expect((state.currentItem as Extract<GalleryItemTagged, { type: "drive" }>).data.data.uuid).toBe("svg1")
		})

	})

	describe("directory and sharedDirectory exclusion", () => {
		it("excludes items of type 'directory' from the gallery filter even if the filename would match an image extension", () => {
			// A directory named "photo.jpg" would match getPreviewType → "image",
			// but the filter must reject it because item.data.type is "directory"
			const dirItem = makeDriveGalleryItem("dir1", "photo.jpg", "directory")
			const fileItem = makeDriveGalleryItem("file1", "other.jpg")
			const items: GalleryItemTagged[] = [dirItem, fileItem]

			useDrivePreviewStore.getState().open({
				items,
				initialItem: makeInitialDriveItem("file1", "other.jpg")
			})

			const state = useDrivePreviewStore.getState()
			const uuids = state.items.map(i => (i as Extract<GalleryItemTagged, { type: "drive" }>).data.data.uuid)

			expect(uuids).not.toContain("dir1")
			expect(uuids).toContain("file1")
		})

		it("excludes items of type 'sharedDirectory' from the gallery filter", () => {
			const sharedDirItem = makeDriveGalleryItem("sdir1", "photo.jpg", "sharedDirectory")
			const fileItem = makeDriveGalleryItem("file1", "other.jpg")
			const items: GalleryItemTagged[] = [sharedDirItem, fileItem]

			useDrivePreviewStore.getState().open({
				items,
				initialItem: makeInitialDriveItem("file1", "other.jpg")
			})

			const state = useDrivePreviewStore.getState()
			const uuids = state.items.map(i => (i as Extract<GalleryItemTagged, { type: "drive" }>).data.data.uuid)

			expect(uuids).not.toContain("sdir1")
			expect(uuids).toContain("file1")
		})
	})

	describe("drivePath state after open()", () => {
		it("sets drivePath to null when initialItem is of type 'external'", () => {
			const items: GalleryItemTagged[] = [makeDriveGalleryItem("img1", "photo.jpg")]

			useDrivePreviewStore.getState().open({
				items,
				initialItem: makeInitialExternalItem()
			})

			expect(useDrivePreviewStore.getState().drivePath).toBeNull()
		})

		it("sets drivePath to initialItem.data.drivePath when initialItem is of type 'drive'", () => {
			const drivePath = makeDrivePath("drive")
			const items: GalleryItemTagged[] = [makeDriveGalleryItem("img1", "photo.jpg")]

			useDrivePreviewStore.getState().open({
				items,
				initialItem: makeInitialDriveItem("img1", "photo.jpg", drivePath)
			})

			expect(useDrivePreviewStore.getState().drivePath).toEqual(drivePath)
		})

		it("sets drivePath to the photos drive path when opening from the photos tab", () => {
			const photosDrivePath = makeDrivePath("photos")
			const items: GalleryItemTagged[] = [makeDriveGalleryItem("img1", "photo.jpg")]

			useDrivePreviewStore.getState().open({
				items,
				initialItem: makeInitialDriveItem("img1", "photo.jpg", photosDrivePath)
			})

			expect(useDrivePreviewStore.getState().drivePath).toEqual(photosDrivePath)
		})
	})

	describe("unknown preview type exclusion", () => {
		it("excludes items with unknown preview type from the regular drive gallery", () => {
			const unknownItem = makeDriveGalleryItem("unknown1", "archive.zip")
			const imageItem = makeDriveGalleryItem("img1", "photo.jpg")
			const items: GalleryItemTagged[] = [unknownItem, imageItem]

			useDrivePreviewStore.getState().open({
				items,
				initialItem: makeInitialDriveItem("img1", "photo.jpg")
			})

			const state = useDrivePreviewStore.getState()
			const uuids = state.items.map(i => (i as Extract<GalleryItemTagged, { type: "drive" }>).data.data.uuid)

			expect(uuids).not.toContain("unknown1")
			expect(uuids).toContain("img1")
		})
	})

	describe("opening on an unknown file", () => {
		it.each(["archive.zip", "budget.xlsx", "setup.exe", "noextension"])("opens %s alone, on its no-preview page", name => {
			useDrivePreviewStore.getState().open({
				items: [makeDriveGalleryItem("img1", "photo.jpg"), makeDriveGalleryItem("unknown1", name)],
				initialItem: makeInitialDriveItem("unknown1", name)
			})

			const state = useDrivePreviewStore.getState()

			expect(state.items).toHaveLength(1)
			expect(uuidOf(state.currentItem)).toBe("unknown1")
			expect(state.currentIndex).toBe(0)
			expect(mockRouterPush).toHaveBeenCalledTimes(1)
		})

		it("opens nothing for a file without decrypted metadata", () => {
			const nullMetaItem = makeDriveGalleryItem("null-meta", "archive.zip", "file", null)

			useDrivePreviewStore.getState().open({
				items: [nullMetaItem],
				initialItem: {
					type: "drive",
					data: {
						item: nullMetaItem.data as never,
						drivePath: makeDrivePath()
					}
				}
			})

			expect(useDrivePreviewStore.getState().currentItem).toBeNull()
			expect(mockRouterPush).not.toHaveBeenCalled()
		})
	})

	describe("showAsText", () => {
		it("switches the open no-preview page to the text viewer in place", () => {
			useDrivePreviewStore.getState().open({
				items: [],
				initialItem: makeInitialDriveItem("bin1", "data.bin")
			})
			useDrivePreviewStore.getState().showAsText("bin1")

			const state = useDrivePreviewStore.getState()

			expect(state.items).toEqual([expect.objectContaining({ type: "drive", asText: true })])
			expect(state.currentItem).toMatchObject({ type: "drive", asText: true })
			expect(state.currentIndex).toBe(0)
			expect(mockRouterPush).toHaveBeenCalledTimes(1)
		})

		it("leaves every other page alone", () => {
			useDrivePreviewStore.getState().open({
				items: [],
				initialItem: makeInitialDriveItem("bin1", "data.bin")
			})
			useDrivePreviewStore.getState().showAsText("other")

			expect(useDrivePreviewStore.getState().currentItem).not.toHaveProperty("asText")
			expect(useDrivePreviewStore.getState().items[0]).not.toHaveProperty("asText")
		})
	})

	describe("open as text", () => {
		it("opens just that file, flagged as text, whatever the list holds", () => {
			const initialItem = makeInitialDriveItem("bin1", "data.bin")

			useDrivePreviewStore.getState().open({
				items: [],
				initialItem: {
					type: "drive",
					data: initialItem.type === "drive" ? { ...initialItem.data, asText: true } : (undefined as never)
				}
			})

			const state = useDrivePreviewStore.getState()

			expect(state.items).toHaveLength(1)
			expect(state.items[0]).toMatchObject({ type: "drive", asText: true })
			expect(state.currentItem).toBe(state.items[0])
			expect(mockRouterPush).toHaveBeenCalledTimes(1)
		})

		it("never flags an ordinary open as text", () => {
			useDrivePreviewStore.getState().open({
				items: [],
				initialItem: makeInitialDriveItem("txt1", "notes.txt")
			})

			const state = useDrivePreviewStore.getState()

			expect(state.items).toHaveLength(1)
			expect(state.items[0]).not.toHaveProperty("asText")
		})
	})

	// Membership reads the same type as the renderer: name first, then the stored mime.
	describe("mime-typed membership", () => {
		it("admits an extension-less video by its mime, and still drops an unknown one", () => {
			const clip = makeDriveGalleryItem("clip1", "clip", "file", { name: "clip", size: 0n, mime: "video/mp4" } as never)
			const blob = makeDriveGalleryItem("blob1", "blob", "file", {
				name: "blob",
				size: 0n,
				mime: "application/octet-stream"
			} as never)
			const photo = makeDriveGalleryItem("img1", "photo.jpg")

			useDrivePreviewStore.getState().open({
				items: [clip, blob, photo],
				initialItem: makeInitialDriveItem("img1", "photo.jpg")
			})

			const uuids = useDrivePreviewStore
				.getState()
				.items.map(i => (i as Extract<GalleryItemTagged, { type: "drive" }>).data.data.uuid)

			expect(uuids).toEqual(["clip1", "img1"])
		})

		it("opens a LICENSE on its own, as the text/code types do", () => {
			useDrivePreviewStore.getState().open({
				items: [makeDriveGalleryItem("img1", "photo.jpg"), makeDriveGalleryItem("lic1", "LICENSE")],
				initialItem: makeInitialDriveItem("lic1", "LICENSE")
			})

			expect(useDrivePreviewStore.getState().items).toHaveLength(1)
		})
	})

	describe("regular drive gallery", () => {
		it("includes a non-jpg image classified as image", () => {
			const gifItem = makeDriveGalleryItem("gif1", "photo.gif")
			const jpgItem = makeDriveGalleryItem("jpg1", "photo.jpg")
			const items: GalleryItemTagged[] = [gifItem, jpgItem]

			useDrivePreviewStore.getState().open({
				items,
				initialItem: makeInitialDriveItem("jpg1", "photo.jpg", makeDrivePath("drive"))
			})

			const state = useDrivePreviewStore.getState()
			const uuids = state.items.map(i => (i as Extract<GalleryItemTagged, { type: "drive" }>).data.data.uuid)

			expect(uuids).toContain("gif1")
			expect(uuids).toContain("jpg1")
		})
	})

	// RAW camera files carry an extension the expo-image set does NOT contain; they are admitted on
	// the strength of their "rawImage" classification alone (the preview is the SDK-extracted JPEG).
	describe("rawImage admission", () => {
		it("keeps a .nef in the regular drive gallery and can open ON it", () => {
			useDrivePreviewStore.getState().open({
				items: [makeDriveGalleryItem("jpg1", "photo.jpg"), makeDriveGalleryItem("raw1", "shot.nef")],
				initialItem: makeInitialDriveItem("raw1", "shot.nef", makeDrivePath("drive"))
			})

			const state = useDrivePreviewStore.getState()

			expect(state.items.map(i => (i as Extract<GalleryItemTagged, { type: "drive" }>).data.data.uuid)).toEqual(["jpg1", "raw1"])
			expect(state.currentIndex).toBe(1)
			expect(mockRouterPush).toHaveBeenCalledTimes(1)
		})

		it("opens a chat RAW attachment (linked drive path, single item) into the gallery", () => {
			// internalAttachment.tsx routes only "unknown" to openLinkedFile; a rawImage attachment
			// goes through linkedFileIntoDriveItem → open() with a `linked` drive path.
			useDrivePreviewStore.getState().open({
				items: [makeDriveGalleryItem("raw1", "shot.dng")],
				initialItem: makeInitialDriveItem("raw1", "shot.dng", { type: "linked", uuid: null } as DrivePath)
			})

			const state = useDrivePreviewStore.getState()

			expect(state.items).toHaveLength(1)
			expect(state.currentIndex).toBe(0)
			expect(mockRouterPush).toHaveBeenCalledTimes(1)
		})
	})

	// -------------------------------------------------------------------------
	// Re-entry guard: open() while already open must be a no-op
	// -------------------------------------------------------------------------
	describe("re-entry guard (currentIndex / currentItem !== null)", () => {
		it("does not call router.push a second time when store is already open (guard via currentIndex)", () => {
			const items: GalleryItemTagged[] = [makeDriveGalleryItem("img1", "photo.jpg")]
			const initialItem = makeInitialDriveItem("img1", "photo.jpg")

			// First open — should succeed and set currentIndex to a non-null value
			useDrivePreviewStore.getState().open({ items, initialItem })

			expect(mockRouterPush).toHaveBeenCalledTimes(1)

			const stateAfterFirst = useDrivePreviewStore.getState()
			expect(stateAfterFirst.currentIndex).toBe(0)
			expect(stateAfterFirst.currentItem).not.toBeNull()

			// Second open with a different item — guard must block it
			const items2: GalleryItemTagged[] = [makeDriveGalleryItem("img2", "other.jpg")]
			const initialItem2 = makeInitialDriveItem("img2", "other.jpg")

			useDrivePreviewStore.getState().open({ items: items2, initialItem: initialItem2 })

			// router.push must still have been called exactly once
			expect(mockRouterPush).toHaveBeenCalledTimes(1)

			// State must not have been overwritten — original items and index survive
			const stateAfterSecond = useDrivePreviewStore.getState()
			const uuids = stateAfterSecond.items.map(i => (i as Extract<GalleryItemTagged, { type: "drive" }>).data.data.uuid)
			expect(uuids).toContain("img1")
			expect(uuids).not.toContain("img2")
			expect(stateAfterSecond.currentIndex).toBe(0)
		})

		it("does not call router.push when only currentItem is non-null (guard via currentItem arm)", () => {
			const items: GalleryItemTagged[] = [makeDriveGalleryItem("img1", "photo.jpg")]
			const initialItem = makeInitialDriveItem("img1", "photo.jpg")

			// Manually pre-set currentItem only (currentIndex stays null)
			useDrivePreviewStore.setState({
				currentItem: makeDriveGalleryItem("existing", "existing.jpg"),
				currentIndex: null
			})

			useDrivePreviewStore.getState().open({ items, initialItem })

			// Guard fires because currentItem !== null
			expect(mockRouterPush).not.toHaveBeenCalled()

			// Pre-set currentItem must not have been overwritten
			const state = useDrivePreviewStore.getState()
			const currentUuid = (state.currentItem as Extract<GalleryItemTagged, { type: "drive" }>).data.data.uuid
			expect(currentUuid).toBe("existing")
		})

		it("does not call router.push when only currentIndex is non-null (guard via currentIndex arm alone)", () => {
			const items: GalleryItemTagged[] = [makeDriveGalleryItem("img1", "photo.jpg")]
			const initialItem = makeInitialDriveItem("img1", "photo.jpg")

			// Manually pre-set currentIndex only (currentItem stays null)
			useDrivePreviewStore.setState({
				currentIndex: 5,
				currentItem: null
			})

			useDrivePreviewStore.getState().open({ items, initialItem })

			// Guard fires because currentIndex !== null
			expect(mockRouterPush).not.toHaveBeenCalled()

			// currentIndex must remain the pre-set value, not the new call's value
			expect(useDrivePreviewStore.getState().currentIndex).toBe(5)
		})
	})
})

// ---------------------------------------------------------------------------
// Session handover: the leaving window
//
// A gallery that has committed to leaving keeps its data in the store for the
// length of the pop animation (it is still painting it). Before, the re-entry
// guard could not tell that from a visible preview, so the very common "close
// the preview, tap the next photo" gesture was swallowed for ~300-500ms.
// ---------------------------------------------------------------------------

function uuidOf(item: GalleryItemTagged | null): string | null {
	return item && item.type === "drive" ? item.data.data.uuid : null
}

describe("useDrivePreviewStore — session handover", () => {
	beforeEach(() => {
		resetDrivePreviewStore()
		mockRouterPush.mockClear()
	})

	it("still drops a second open while the preview is VISIBLE (a double-fired tap)", () => {
		useDrivePreviewStore.getState().open({
			items: [makeDriveGalleryItem("img1", "first.jpg")],
			initialItem: makeInitialDriveItem("img1", "first.jpg")
		})

		useDrivePreviewStore.getState().open({
			items: [makeDriveGalleryItem("img2", "second.jpg")],
			initialItem: makeInitialDriveItem("img2", "second.jpg")
		})

		expect(mockRouterPush).toHaveBeenCalledTimes(1)
		expect(useDrivePreviewStore.getState().pendingOpen).toBeNull()
		expect(uuidOf(useDrivePreviewStore.getState().currentItem)).toBe("img1")
	})

	it("parks an open that lands while the gallery is leaving instead of dropping it", () => {
		useDrivePreviewStore.getState().open({
			items: [makeDriveGalleryItem("img1", "first.jpg")],
			initialItem: makeInitialDriveItem("img1", "first.jpg")
		})

		useDrivePreviewStore.getState().setLeaving(true)

		useDrivePreviewStore.getState().open({
			items: [makeDriveGalleryItem("img2", "second.jpg")],
			initialItem: makeInitialDriveItem("img2", "second.jpg")
		})

		// The outgoing gallery still owns the screen until it unmounts, so nothing navigates yet and
		// its data stays intact to paint the pop animation.
		expect(mockRouterPush).toHaveBeenCalledTimes(1)
		expect(uuidOf(useDrivePreviewStore.getState().currentItem)).toBe("img1")
		expect(useDrivePreviewStore.getState().pendingOpen).not.toBeNull()
	})

	it("endSession() replays the parked open, so the swallowed tap opens its item", () => {
		useDrivePreviewStore.getState().open({
			items: [makeDriveGalleryItem("img1", "first.jpg")],
			initialItem: makeInitialDriveItem("img1", "first.jpg")
		})

		useDrivePreviewStore.getState().setLeaving(true)
		useDrivePreviewStore.getState().open({
			items: [makeDriveGalleryItem("img2", "second.jpg")],
			initialItem: makeInitialDriveItem("img2", "second.jpg")
		})

		useDrivePreviewStore.getState().endSession()

		const state = useDrivePreviewStore.getState()

		expect(mockRouterPush).toHaveBeenCalledTimes(2)
		expect(uuidOf(state.currentItem)).toBe("img2")
		expect(state.currentIndex).toBe(0)
		expect(state.pendingOpen).toBeNull()
		expect(state.isLeaving).toBe(false)
	})

	it("keeps only the newest parked open — the user's last tap wins", () => {
		useDrivePreviewStore.getState().open({
			items: [makeDriveGalleryItem("img1", "first.jpg")],
			initialItem: makeInitialDriveItem("img1", "first.jpg")
		})

		useDrivePreviewStore.getState().setLeaving(true)

		for (const uuid of ["img2", "img3"]) {
			useDrivePreviewStore.getState().open({
				items: [makeDriveGalleryItem(uuid, `${uuid}.jpg`)],
				initialItem: makeInitialDriveItem(uuid, `${uuid}.jpg`)
			})
		}

		useDrivePreviewStore.getState().endSession()

		expect(uuidOf(useDrivePreviewStore.getState().currentItem)).toBe("img3")
	})

	it("drops the parked open when the dismissal is blocked (unsaved-changes cancel)", () => {
		useDrivePreviewStore.getState().open({
			items: [makeDriveGalleryItem("img1", "first.jpg")],
			initialItem: makeInitialDriveItem("img1", "first.jpg")
		})

		// The gallery committed to leaving, then the unsaved-changes guard vetoed the pop.
		useDrivePreviewStore.getState().setLeaving(true)
		useDrivePreviewStore.getState().open({
			items: [makeDriveGalleryItem("img2", "second.jpg")],
			initialItem: makeInitialDriveItem("img2", "second.jpg")
		})
		useDrivePreviewStore.getState().setLeaving(false)

		expect(useDrivePreviewStore.getState().pendingOpen).toBeNull()

		// The gallery is live again, so a later legitimate close must not resurrect that tap.
		useDrivePreviewStore.getState().endSession()

		expect(mockRouterPush).toHaveBeenCalledTimes(1)
		expect(useDrivePreviewStore.getState().currentItem).toBeNull()
	})

	it("endSession() with nothing parked just clears the session", () => {
		useDrivePreviewStore.getState().open({
			items: [makeDriveGalleryItem("img1", "first.jpg")],
			initialItem: makeInitialDriveItem("img1", "first.jpg")
		})

		useDrivePreviewStore.getState().endSession()

		const state = useDrivePreviewStore.getState()

		expect(mockRouterPush).toHaveBeenCalledTimes(1)
		expect(state.currentItem).toBeNull()
		expect(state.currentIndex).toBeNull()
		expect(state.items).toEqual([])
	})
})

// ---------------------------------------------------------------------------
// Each open is its own navigation target
//
// The guarded router (src/lib/router.ts) drops a repeat of the SAME target
// within 500ms. Pushing the bare "/drivePreview" string made every open
// identical, so a second one inside that window was dropped AFTER the store had
// been seeded — leaving a session with no screen, which the re-entry guard then
// pinned forever.
// ---------------------------------------------------------------------------

describe("useDrivePreviewStore.open — navigation identity", () => {
	beforeEach(() => {
		resetDrivePreviewStore()
		mockRouterPush.mockClear()
	})

	it("pushes a distinct target for each session so the router dedupe cannot collapse two opens", () => {
		useDrivePreviewStore.getState().open({
			items: [makeDriveGalleryItem("img1", "first.jpg")],
			initialItem: makeInitialDriveItem("img1", "first.jpg")
		})

		useDrivePreviewStore.getState().endSession()

		useDrivePreviewStore.getState().open({
			items: [makeDriveGalleryItem("img2", "second.jpg")],
			initialItem: makeInitialDriveItem("img2", "second.jpg")
		})

		expect(mockRouterPush).toHaveBeenCalledTimes(2)

		const [first, second] = mockRouterPush.mock.calls

		expect(first?.[0]).toMatchObject({ pathname: "/drivePreview" })
		expect(second?.[0]).toMatchObject({ pathname: "/drivePreview" })
		expect(JSON.stringify(first?.[0])).not.toBe(JSON.stringify(second?.[0]))
	})

	describe("contentScrolled (header scrim)", () => {
		it("starts unscrolled, so the scrim is not painted before the document has moved", () => {
			expect(useDrivePreviewStore.getState().contentScrolled).toBe(false)
		})

		it("clears on reset, so the next preview does not open behind a stale scrim", () => {
			useDrivePreviewStore.getState().setContentScrolled(true)

			expect(useDrivePreviewStore.getState().contentScrolled).toBe(true)

			useDrivePreviewStore.getState().reset()

			expect(useDrivePreviewStore.getState().contentScrolled).toBe(false)
		})

		it("clears when the gallery unmounts, which is the path a real close takes", () => {
			// endSession() is what the gallery calls on unmount; it resets and replays any parked open.
			// A flag surviving THAT is what would carry a scrim from a scrolled file onto the next one.
			useDrivePreviewStore.getState().setContentScrolled(true)

			useDrivePreviewStore.getState().endSession()

			expect(useDrivePreviewStore.getState().contentScrolled).toBe(false)
		})
	})

	describe("content verdicts", () => {
		function sized(uuid: string, name: string, size: bigint): GalleryItemTagged {
			const item = makeDriveGalleryItem(uuid, name) as Extract<GalleryItemTagged, { type: "drive" }>

			return { ...item, data: { ...item.data, data: { ...item.data.data, size } } as never }
		}

		it("pins each page to the verdict the store holds when the gallery opens", () => {
			fileKindVerdicts.record("voice", "audio")

			useDrivePreviewStore.getState().open({
				items: [makeDriveGalleryItem("voice", "voice.mp4"), makeDriveGalleryItem("clip", "clip.mp4")],
				initialItem: makeInitialDriveItem("clip", "clip.mp4")
			})

			expect(useDrivePreviewStore.getState().items).toMatchObject([{ verdict: "audio" }, {}])
			expect(useDrivePreviewStore.getState().items[1]).not.toHaveProperty("verdict")
		})

		it("opens an unchecked .ts alone, behind its gate, and pins what the gate found", () => {
			const stream = sized("stream", "capture.ts", 4n * 1024n * 1024n)

			useDrivePreviewStore.getState().open({
				items: [stream, makeDriveGalleryItem("photo", "photo.jpg")],
				initialItem: {
					type: "drive",
					data: { item: (stream as Extract<GalleryItemTagged, { type: "drive" }>).data, drivePath: makeDrivePath() }
				}
			})

			expect(useDrivePreviewStore.getState().items).toHaveLength(1)

			useDrivePreviewStore.getState().pinVerdict("stream", "transportStream")
			// A pinned page is never pinned again.
			useDrivePreviewStore.getState().pinVerdict("stream", "notTransportStream")

			expect(useDrivePreviewStore.getState().items[0]).toMatchObject({ verdict: "transportStream" })
			expect(useDrivePreviewStore.getState().currentItem).toMatchObject({ verdict: "transportStream" })
		})

		it("pins a stream the platform does not play as unplayable, never as a verdict", () => {
			const stream = sized("bdav", "capture.ts", 4n * 1024n * 1024n)

			useDrivePreviewStore.getState().open({
				items: [stream],
				initialItem: {
					type: "drive",
					data: { item: (stream as Extract<GalleryItemTagged, { type: "drive" }>).data, drivePath: makeDrivePath() }
				}
			})

			useDrivePreviewStore.getState().pinVerdict("bdav", "unplayable")
			useDrivePreviewStore.getState().pinVerdict("bdav", "transportStream")

			expect(useDrivePreviewStore.getState().currentItem).toMatchObject({ unplayable: true })
			expect(useDrivePreviewStore.getState().currentItem).not.toHaveProperty("verdict")
		})

		it("opens a stream it found unplayable before straight to its no-preview page, with no read", () => {
			const stream = sized("bdav-again", "capture.ts", 4n * 1024n * 1024n)
			const open = () =>
				useDrivePreviewStore.getState().open({
					items: [stream],
					initialItem: {
						type: "drive",
						data: { item: (stream as Extract<GalleryItemTagged, { type: "drive" }>).data, drivePath: makeDrivePath() }
					}
				})

			open()
			useDrivePreviewStore.getState().pinVerdict("bdav-again", "unplayable")
			useDrivePreviewStore.getState().endSession()
			open()

			expect(useDrivePreviewStore.getState().items).toHaveLength(1)
			expect(useDrivePreviewStore.getState().currentItem).toMatchObject({ unplayable: true })
		})

		// iOS: a stream reads as unknown, so the file stays out of the media gallery.
		it("opens a file a read found to be a stream the platform does not play alone, as on its first open", () => {
			const stream = sized("ios-stream", "capture.ts", 4n * 1024n * 1024n)

			fileKindVerdicts.record("ios-stream", "transportStream")

			useDrivePreviewStore.getState().open({
				items: [stream, makeDriveGalleryItem("photo", "photo.jpg")],
				initialItem: {
					type: "drive",
					data: { item: (stream as Extract<GalleryItemTagged, { type: "drive" }>).data, drivePath: makeDrivePath() }
				}
			})

			expect(useDrivePreviewStore.getState().items).toHaveLength(1)
			expect(useDrivePreviewStore.getState().currentItem).toMatchObject({ verdict: "transportStream" })
			expect(mockRouterPush).toHaveBeenCalledTimes(1)
		})
	})
})
