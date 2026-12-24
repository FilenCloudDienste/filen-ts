import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { type TFunction } from "i18next"

// ---------------------------------------------------------------------------
// Hoisted mocks (must be hoisted before imports so vi.mock factories can use them)
// ---------------------------------------------------------------------------

const { mockConfirmedAction, fsMockInstances } = vi.hoisted(() => ({
	mockConfirmedAction: vi.fn((_opts: unknown) => async () => {}),
	// Every File/Directory the code under test constructs, in creation order — lets tests
	// reach the staging destination created inside an onPress closure (e.g. to flip
	// parentDirectory.exists or assert on its delete spy).
	fsMockInstances: [] as {
		uri: string
		exists: boolean
		parentDirectory: { exists: boolean; create: () => void; delete: () => void }
	}[]
}))

vi.mock("@/lib/confirmedAction", () => ({
	confirmedAction: mockConfirmedAction
}))

vi.mock("@filen/shared", async () => await import("@/tests/mocks/filenShared"))
// The root `.filen` guard reads the session cache and prompts natively; none of these items is the root `.filen`.
vi.mock("@/features/drive/dotFilenGuard", () => ({
	confirmDotFilenOperation: vi.fn(async () => true),
	includesRootDotFilen: () => false,
	isRootDotFilenItem: () => false
}))

vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))

vi.mock("@/lib/auth", () => ({
	default: { getSdkClients: vi.fn() }
}))

vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))

vi.mock("expo-router", () => ({
	router: { push: vi.fn(), back: vi.fn(), canGoBack: vi.fn(() => false) }
}))

vi.mock("@/components/ui/fullScreenLoadingModal", async () => await import("@/tests/mocks/fullScreenLoadingModal"))

vi.mock("@/features/drive/drive", () => ({
	default: {
		restore: vi.fn(),
		deletePermanently: vi.fn(),
		trash: vi.fn()
	}
}))

vi.mock("@/features/offline/resolveOfflineParent", () => ({ resolveOfflineParent: vi.fn() }))
vi.mock("@/features/offline/offline", () => ({
	default: { storeFile: vi.fn(), storeDirectory: vi.fn() }
}))

vi.mock("@/features/transfers/transfers", () => ({
	default: { download: vi.fn(), upload: vi.fn() }
}))

vi.mock("@/lib/tmp", () => ({
	newTmpDir: vi.fn(() => ({ uri: "file:///tmp/filen-test/" }))
}))

vi.mock("expo-file-system", () => ({
	File: class MockFile {
		uri: string
		name: string
		exists: boolean
		parentDirectory: { exists: boolean; create: () => void; delete: () => void }

		constructor(uri: string) {
			this.uri = uri
			this.name = uri.split("/").pop() ?? "file"
			this.exists = false
			this.parentDirectory = {
				exists: false,
				create: vi.fn(),
				delete: vi.fn()
			}

			this.delete = vi.fn()

			fsMockInstances.push(this)
		}

		delete = vi.fn()
	},
	Directory: class MockDirectory {
		uri: string
		exists: boolean
		parentDirectory: { exists: boolean; create: () => void; delete: () => void }

		constructor(uri: string) {
			this.uri = uri
			this.exists = false
			this.parentDirectory = {
				exists: false,
				create: vi.fn(),
				delete: vi.fn()
			}

			this.delete = vi.fn()

			fsMockInstances.push(this)
		}

		delete = vi.fn()
	},
	Paths: {
		// storageRoots reads Paths.document.uri (and appleSharedContainers) at module eval.
		document: { uri: "file:///document" },
		cache: { uri: "file:///cache" },
		join: (...parts: string[]) => parts.join("/"),
		extname: (name: string) => {
			const dot = name.lastIndexOf(".")

			return dot >= 0 ? name.slice(dot) : ""
		}
	}
}))

vi.mock("@/lib/share", () => ({
	shareTmpFile: vi.fn().mockResolvedValue({ success: true })
}))

vi.mock("@/lib/utils", () => ({
	resolveMimeType: vi.fn(() => "application/octet-stream"),
	unwrapSdkError: vi.fn(() => null)
}))

vi.mock("@/lib/cache", () => ({
	default: { directoryUuidToAnyNormalDir: new Map() }
}))

vi.mock("@/features/drive/driveDownload", () => ({
	downloadDriveItemToDevice: vi.fn(),
	downloadFileItemToTmp: vi.fn(),
	ensureSaveToPhotosPermission: vi.fn(),
	saveDriveItemToPhotos: vi.fn()
}))

vi.mock("react-native-blob-util", () => ({
	default: {
		open: {
			file: vi.fn()
		}
	}
}))

// @/features/drive/driveSelectors imports @/constants (Platform.select) — stub it.
vi.mock("@/constants", () => ({
	EXPO_IMAGE_SUPPORTED_EXTENSIONS: new Set([".jpg", ".jpeg", ".png", ".gif", ".webp"]),
	EXPO_VIDEO_SUPPORTED_EXTENSIONS: new Set([".mp4", ".mov"])
}))

// @/lib/serializer is pulled in transitively.
vi.mock("@/lib/serializer", () => ({
	serializeRouteParam: (x: unknown) => JSON.stringify(x),
	deserialize: (x: string) => JSON.parse(x)
}))

// ---------------------------------------------------------------------------
// Imports (after vi.mock calls)
// ---------------------------------------------------------------------------

import { buildUndecryptableMenuButtons } from "@/features/drive/components/item/menuActionsUndecryptable"
import { confirmedDriveAction } from "@/features/drive/components/item/menuActionsShared"
import { buildDownloadSubButtons, buildExportButton, buildOpenWithButton } from "@/features/drive/components/item/menuActionsDownload"
import { downloadFileItemToTmp } from "@/features/drive/driveDownload"
import { Platform } from "react-native"
import type { DriveItem } from "@/types"
import type { DrivePath } from "@/hooks/useDrivePath"
import type { PreviewType } from "@/lib/previewType"
import type { OfflineParent } from "@/features/offline/offlineHelpers"

// ---------------------------------------------------------------------------
// Factory helpers
// ---------------------------------------------------------------------------

const t = ((key: string) => key) as unknown as TFunction

function makeFile(decryptedMeta: Record<string, unknown> | null = { name: "file.txt" }): DriveItem {
	return {
		type: "file",
		data: {
			uuid: "f1",
			undecryptable: false,
			decryptedMeta
		} as DriveItem["data"]
	} as DriveItem
}

function makeDirectory(decryptedMeta: Record<string, unknown> | null = { name: "dir" }): DriveItem {
	return {
		type: "directory",
		data: {
			uuid: "d1",
			undecryptable: false,
			decryptedMeta
		} as DriveItem["data"]
	} as DriveItem
}

function makeSharedRootDirectory(): DriveItem {
	return {
		type: "sharedRootDirectory",
		data: {
			uuid: "srd1",
			undecryptable: false,
			decryptedMeta: null
		} as DriveItem["data"]
	} as DriveItem
}

function makeSharedFile(decryptedMeta: Record<string, unknown> | null = { name: "shared.txt" }): DriveItem {
	return {
		type: "sharedFile",
		data: {
			uuid: "sf1",
			undecryptable: false,
			decryptedMeta
		} as DriveItem["data"]
	} as DriveItem
}

function makeDrivePath(type: DrivePath["type"]): DrivePath {
	return { type, uuid: null } as DrivePath
}

function makeOfflineParent(): OfflineParent {
	return { uuid: "parent-1", name: "parent" } as unknown as OfflineParent
}

// ---------------------------------------------------------------------------
// buildUndecryptableMenuButtons
// ---------------------------------------------------------------------------

describe("buildUndecryptableMenuButtons", () => {
	describe("drivePath.type='trash' + file", () => {
		it("returns [restore, deletePermanently] for a file", () => {
			const buttons = buildUndecryptableMenuButtons({
				item: makeFile(),
				drivePath: makeDrivePath("trash"),
				t
			})
			const ids = buttons.map(b => b.id)

			expect(ids).toEqual(["restore", "deletePermanently"])
		})

		it("returns [restore, deletePermanently] for a directory", () => {
			const buttons = buildUndecryptableMenuButtons({
				item: makeDirectory(),
				drivePath: makeDrivePath("trash"),
				t
			})
			const ids = buttons.map(b => b.id)

			expect(ids).toEqual(["restore", "deletePermanently"])
		})
	})

	describe("drivePath.type='trash' + non-file/dir type", () => {
		it("returns [] for sharedRootDirectory in trash", () => {
			const buttons = buildUndecryptableMenuButtons({
				item: makeSharedRootDirectory(),
				drivePath: makeDrivePath("trash"),
				t
			})

			expect(buttons).toHaveLength(0)
		})
	})

	describe("drivePath.type='drive' (non-restricted)", () => {
		it("returns [trash] for drive type", () => {
			const buttons = buildUndecryptableMenuButtons({
				item: makeFile(),
				drivePath: makeDrivePath("drive"),
				t
			})
			const ids = buttons.map(b => b.id)

			expect(ids).toEqual(["trash"])
		})

		it("returns [trash] for recents type", () => {
			const buttons = buildUndecryptableMenuButtons({
				item: makeFile(),
				drivePath: makeDrivePath("recents"),
				t
			})
			const ids = buttons.map(b => b.id)

			expect(ids).toEqual(["trash"])
		})

		it("returns [trash] for favorites type", () => {
			const buttons = buildUndecryptableMenuButtons({
				item: makeFile(),
				drivePath: makeDrivePath("favorites"),
				t
			})
			const ids = buttons.map(b => b.id)

			expect(ids).toEqual(["trash"])
		})
	})

	describe("drivePath.type='sharedIn' (restricted)", () => {
		it("returns [] for sharedIn type", () => {
			const buttons = buildUndecryptableMenuButtons({
				item: makeFile(),
				drivePath: makeDrivePath("sharedIn"),
				t
			})

			expect(buttons).toHaveLength(0)
		})
	})

	describe("share and link roots", () => {
		function idsFor(item: DriveItem, type: DrivePath["type"], uuid: string | null = null) {
			return buildUndecryptableMenuButtons({ item, drivePath: { ...makeDrivePath(type), uuid } as DrivePath, t }).map(b => b.id)
		}

		const sharedRootFile = { ...makeSharedFile(null), type: "sharedRootFile" } as DriveItem
		const sharedDirectory = { ...makeSharedRootDirectory(), type: "sharedDirectory" } as DriveItem

		it("offers only Remove share at the sharedIn root", () => {
			expect(idsFor(makeSharedRootDirectory(), "sharedIn")).toEqual(["removeShare"])
			expect(idsFor(sharedRootFile, "sharedIn")).toEqual(["removeShare"])
		})

		it("offers only Stop sharing at the sharedOut root", () => {
			expect(idsFor(makeSharedRootDirectory(), "sharedOut")).toEqual(["stopSharing"])
			expect(idsFor(sharedRootFile, "sharedOut")).toEqual(["stopSharing"])
		})

		it("offers Disable public link beside Trash at the links root", () => {
			expect(idsFor(makeFile(null), "links")).toEqual(["disablePublicLink", "trash"])
			expect(idsFor(makeDirectory(null), "links")).toEqual(["disablePublicLink", "trash"])
		})

		it("offers neither inside a shared or linked directory", () => {
			for (const type of ["sharedIn", "sharedOut"] as const) {
				expect(idsFor(makeSharedFile(null), type, "dir-1")).toEqual([])
				expect(idsFor(sharedDirectory, type, "dir-1")).toEqual([])
			}

			expect(idsFor(makeFile(null), "links", "dir-1")).toEqual(["trash"])
		})

		it.each([
			["sharedIn", sharedRootFile],
			["sharedOut", sharedRootFile],
			["links", makeFile(null)]
		] as const)("closes the preview after the %s action, and only from the preview", (type, item) => {
			for (const isPreview of [true, false]) {
				mockConfirmedAction.mockClear()
				buildUndecryptableMenuButtons({ item, drivePath: makeDrivePath(type), isPreview, t })

				const { dismiss } = mockConfirmedAction.mock.calls[0]?.[0] as { dismiss?: () => boolean }

				expect(dismiss?.() ?? false).toBe(isPreview)
			}
		})
	})

	describe("drivePath.type='offline' (restricted)", () => {
		it("returns [] for offline type", () => {
			const buttons = buildUndecryptableMenuButtons({
				item: makeFile(),
				drivePath: makeDrivePath("offline"),
				t
			})

			expect(buttons).toHaveLength(0)
		})
	})

	describe("drivePath.type='linked' (restricted)", () => {
		it("returns [] for linked type", () => {
			const buttons = buildUndecryptableMenuButtons({
				item: makeFile(),
				drivePath: makeDrivePath("linked"),
				t
			})

			expect(buttons).toHaveLength(0)
		})
	})

	describe("button properties", () => {
		it("restore button has requiresOnline=true", () => {
			const buttons = buildUndecryptableMenuButtons({
				item: makeFile(),
				drivePath: makeDrivePath("trash"),
				t
			})
			const restore = buttons.find(b => b.id === "restore")

			expect(restore?.requiresOnline).toBe(true)
		})

		it("deletePermanently button has destructive=true", () => {
			const buttons = buildUndecryptableMenuButtons({
				item: makeFile(),
				drivePath: makeDrivePath("trash"),
				t
			})
			const del = buttons.find(b => b.id === "deletePermanently")

			expect(del?.destructive).toBe(true)
		})

		it("trash button has requiresOnline=true and destructive=true", () => {
			const buttons = buildUndecryptableMenuButtons({
				item: makeFile(),
				drivePath: makeDrivePath("drive"),
				t
			})
			const trash = buttons.find(b => b.id === "trash")

			expect(trash?.requiresOnline).toBe(true)
			expect(trash?.destructive).toBe(true)
		})
	})
})

// ---------------------------------------------------------------------------
// confirmedDriveAction dismiss predicate
// ---------------------------------------------------------------------------

describe("confirmedDriveAction", () => {
	beforeEach(() => {
		mockConfirmedAction.mockClear()
	})

	it("passes dismiss=undefined when dismissOnSuccess=false", () => {
		confirmedDriveAction({
			item: makeFile(),
			promptTitle: "title",
			promptMessage: "message",
			promptOkText: "ok",
			action: async () => {},
			dismissOnSuccess: false
		})

		expect(mockConfirmedAction).toHaveBeenCalledTimes(1)
		const callArgs = mockConfirmedAction.mock.calls[0]?.[0] as { dismiss: unknown }

		expect(callArgs.dismiss).toBeUndefined()
	})

	it("passes a dismiss function returning true when dismissOnSuccess=true and item is a file", () => {
		confirmedDriveAction({
			item: makeFile(),
			promptTitle: "title",
			promptMessage: "message",
			promptOkText: "ok",
			action: async () => {},
			dismissOnSuccess: true
		})

		expect(mockConfirmedAction).toHaveBeenCalledTimes(1)
		const callArgs = mockConfirmedAction.mock.calls[0]?.[0] as { dismiss: (() => boolean) | undefined }

		expect(typeof callArgs.dismiss).toBe("function")
		expect(callArgs.dismiss?.()).toBe(true)
	})

	it("passes a dismiss function returning false when dismissOnSuccess=true and item is a directory", () => {
		confirmedDriveAction({
			item: makeDirectory(),
			promptTitle: "title",
			promptMessage: "message",
			promptOkText: "ok",
			action: async () => {},
			dismissOnSuccess: true
		})

		expect(mockConfirmedAction).toHaveBeenCalledTimes(1)
		const callArgs = mockConfirmedAction.mock.calls[0]?.[0] as { dismiss: (() => boolean) | undefined }

		expect(typeof callArgs.dismiss).toBe("function")
		expect(callArgs.dismiss?.()).toBe(false)
	})

	it("dismiss function returns true for sharedFile (previewable file type)", () => {
		confirmedDriveAction({
			item: makeSharedFile(),
			promptTitle: "title",
			promptMessage: "message",
			promptOkText: "ok",
			action: async () => {},
			dismissOnSuccess: true
		})

		const callArgs = mockConfirmedAction.mock.calls[0]?.[0] as { dismiss: (() => boolean) | undefined }

		// sharedFile is a previewable file type, so dismiss returns true (closes the
		// sharedIn/sharedOut/links gallery preview after remove-share / disable-link).
		expect(callArgs.dismiss?.()).toBe(true)
	})

	it("dismiss function returns true for sharedRootFile (previewable file type)", () => {
		confirmedDriveAction({
			item: { type: "sharedRootFile", data: { uuid: "srf1", undecryptable: false, decryptedMeta: null } } as DriveItem,
			promptTitle: "title",
			promptMessage: "message",
			promptOkText: "ok",
			action: async () => {},
			dismissOnSuccess: true
		})

		const callArgs = mockConfirmedAction.mock.calls[0]?.[0] as { dismiss: (() => boolean) | undefined }

		expect(callArgs.dismiss?.()).toBe(true)
	})

	it("dismiss function returns false for sharedRootDirectory (directories aren't previewed)", () => {
		confirmedDriveAction({
			item: makeSharedRootDirectory(),
			promptTitle: "title",
			promptMessage: "message",
			promptOkText: "ok",
			action: async () => {},
			dismissOnSuccess: true
		})

		const callArgs = mockConfirmedAction.mock.calls[0]?.[0] as { dismiss: (() => boolean) | undefined }

		expect(callArgs.dismiss?.()).toBe(false)
	})

	it("forwards promptTitle, promptMessage, promptOkText to confirmedAction", () => {
		confirmedDriveAction({
			item: makeFile(),
			promptTitle: "Delete forever?",
			promptMessage: "Cannot be undone",
			promptOkText: "Delete",
			action: async () => {},
			dismissOnSuccess: false
		})

		const callArgs = mockConfirmedAction.mock.calls[0]?.[0] as {
			promptTitle: string
			promptMessage: string
			promptOkText: string
		}

		expect(callArgs.promptTitle).toBe("Delete forever?")
		expect(callArgs.promptMessage).toBe("Cannot be undone")
		expect(callArgs.promptOkText).toBe("Delete")
	})
})

// ---------------------------------------------------------------------------
// preview-context dismiss threading (buildUndecryptableMenuButtons)
// ---------------------------------------------------------------------------

describe("buildUndecryptableMenuButtons dismiss", () => {
	beforeEach(() => {
		mockConfirmedAction.mockClear()
	})

	it("never self-dismisses deletePermanently — the gallery owns preview navigation via driveItemRemoved", () => {
		buildUndecryptableMenuButtons({
			item: makeFile(),
			drivePath: makeDrivePath("trash"),
			t
		})

		// trash branch builds [restore (no confirmedAction), deletePermanently (call #0)].
		// A self-pop on top of the gallery's own driveItemRemoved handling double-navigated
		// (closed the preview instead of advancing) — mirrors the decryptable actions.
		const callArgs = mockConfirmedAction.mock.calls[0]?.[0] as { dismiss: (() => boolean) | undefined }

		expect(callArgs.dismiss).toBeUndefined()
	})

	it("never self-dismisses the trash action (drive variant)", () => {
		buildUndecryptableMenuButtons({
			item: makeFile(),
			drivePath: makeDrivePath("drive"),
			t
		})

		const callArgs = mockConfirmedAction.mock.calls[0]?.[0] as { dismiss: (() => boolean) | undefined }

		expect(callArgs.dismiss).toBeUndefined()
	})

	it("styles the trash confirm like the decryptable menu (not destructive)", () => {
		buildUndecryptableMenuButtons({
			item: makeFile(),
			drivePath: makeDrivePath("drive"),
			t
		})

		const callArgs = mockConfirmedAction.mock.calls[0]?.[0] as { promptDestructive: boolean }

		expect(callArgs.promptDestructive).toBe(false)
	})
})

// ---------------------------------------------------------------------------
// buildDownloadSubButtons
// ---------------------------------------------------------------------------

describe("buildDownloadSubButtons", () => {
	const baseDownloadArgs = {
		isStoredOffline: false,
		parentForOfflineStorage: null as OfflineParent | null,
		previewType: null as PreviewType | null,
		t
	}

	describe("downloadToDevice gating", () => {
		it("includes downloadToDevice when decryptedMeta is present (file)", () => {
			const buttons = buildDownloadSubButtons({
				...baseDownloadArgs,
				item: makeFile({ name: "test.txt" })
			})
			const ids = buttons.map(b => b.id)

			expect(ids).toContain("downloadToDevice")
		})

		it("omits downloadToDevice when decryptedMeta is null", () => {
			const buttons = buildDownloadSubButtons({
				...baseDownloadArgs,
				item: makeFile(null)
			})
			const ids = buttons.map(b => b.id)

			expect(ids).not.toContain("downloadToDevice")
		})

		it("includes downloadToDevice for directory with decryptedMeta", () => {
			const buttons = buildDownloadSubButtons({
				...baseDownloadArgs,
				item: makeDirectory({ name: "mydir" })
			})
			const ids = buttons.map(b => b.id)

			expect(ids).toContain("downloadToDevice")
		})

		it("omits downloadToDevice for directory with null decryptedMeta", () => {
			const buttons = buildDownloadSubButtons({
				...baseDownloadArgs,
				item: makeDirectory(null)
			})
			const ids = buttons.map(b => b.id)

			expect(ids).not.toContain("downloadToDevice")
		})

		it("includes downloadToDevice for sharedFile with decryptedMeta", () => {
			const buttons = buildDownloadSubButtons({
				...baseDownloadArgs,
				item: makeSharedFile({ name: "shared.txt" })
			})
			const ids = buttons.map(b => b.id)

			expect(ids).toContain("downloadToDevice")
		})
	})

	describe("makeAvailableOffline gating", () => {
		it("includes makeAvailableOffline when parentForOfflineStorage is set and !isStoredOffline", () => {
			const buttons = buildDownloadSubButtons({
				...baseDownloadArgs,
				item: makeFile(),
				parentForOfflineStorage: makeOfflineParent(),
				isStoredOffline: false
			})
			const ids = buttons.map(b => b.id)

			expect(ids).toContain("makeAvailableOffline")
		})

		it("omits makeAvailableOffline when parentForOfflineStorage is null", () => {
			const buttons = buildDownloadSubButtons({
				...baseDownloadArgs,
				item: makeFile(),
				parentForOfflineStorage: null,
				isStoredOffline: false
			})
			const ids = buttons.map(b => b.id)

			expect(ids).not.toContain("makeAvailableOffline")
		})

		it("omits makeAvailableOffline when isStoredOffline=true", () => {
			const buttons = buildDownloadSubButtons({
				...baseDownloadArgs,
				item: makeFile(),
				parentForOfflineStorage: makeOfflineParent(),
				isStoredOffline: true
			})
			const ids = buttons.map(b => b.id)

			expect(ids).not.toContain("makeAvailableOffline")
		})
	})

	describe("saveToPhotos gating", () => {
		it("includes saveToPhotos for file item + previewType=image + decryptedMeta", () => {
			const buttons = buildDownloadSubButtons({
				...baseDownloadArgs,
				item: makeFile({ name: "photo.jpg" }),
				previewType: "image"
			})
			const ids = buttons.map(b => b.id)

			expect(ids).toContain("saveToPhotos")
		})

		it("includes saveToPhotos for file item + previewType=video + decryptedMeta", () => {
			const buttons = buildDownloadSubButtons({
				...baseDownloadArgs,
				item: makeFile({ name: "video.mp4" }),
				previewType: "video"
			})
			const ids = buttons.map(b => b.id)

			expect(ids).toContain("saveToPhotos")
		})

		it("omits saveToPhotos for a RAW camera file (previewType=rawImage)", () => {
			const buttons = buildDownloadSubButtons({
				...baseDownloadArgs,
				item: makeFile({ name: "shot.cr2" }),
				previewType: "rawImage"
			})
			const ids = buttons.map(b => b.id)

			expect(ids).not.toContain("saveToPhotos")
		})

		it("omits saveToPhotos for an SVG on iOS only, whose photo library cannot decode it", () => {
			const idsFor = () =>
				buildDownloadSubButtons({
					...baseDownloadArgs,
					item: makeFile({ name: "logo.svg" }),
					previewType: "svg"
				}).map(b => b.id)

			expect(idsFor()).not.toContain("saveToPhotos")
			// Still exportable and downloadable.
			expect(idsFor()).toEqual(expect.arrayContaining(["downloadToDevice", "export"]))

			Platform.OS = "android"

			try {
				expect(idsFor()).toContain("saveToPhotos")
			} finally {
				Platform.OS = "ios"
			}
		})

		it("omits saveToPhotos when previewType='text'", () => {
			const buttons = buildDownloadSubButtons({
				...baseDownloadArgs,
				item: makeFile({ name: "doc.txt" }),
				previewType: "text"
			})
			const ids = buttons.map(b => b.id)

			expect(ids).not.toContain("saveToPhotos")
		})

		it("omits saveToPhotos when previewType=null", () => {
			const buttons = buildDownloadSubButtons({
				...baseDownloadArgs,
				item: makeFile({ name: "file.txt" }),
				previewType: null
			})
			const ids = buttons.map(b => b.id)

			expect(ids).not.toContain("saveToPhotos")
		})

		it("omits saveToPhotos when decryptedMeta is null even for image previewType", () => {
			const buttons = buildDownloadSubButtons({
				...baseDownloadArgs,
				item: makeFile(null),
				previewType: "image"
			})
			const ids = buttons.map(b => b.id)

			expect(ids).not.toContain("saveToPhotos")
		})

		it("omits saveToPhotos for directory (not a file item)", () => {
			const buttons = buildDownloadSubButtons({
				...baseDownloadArgs,
				item: makeDirectory({ name: "dir" }),
				previewType: "image"
			})
			const ids = buttons.map(b => b.id)

			expect(ids).not.toContain("saveToPhotos")
		})
	})

	describe("export gating", () => {
		it("includes export for file item with decryptedMeta", () => {
			const buttons = buildDownloadSubButtons({
				...baseDownloadArgs,
				item: makeFile({ name: "file.txt" })
			})
			const ids = buttons.map(b => b.id)

			expect(ids).toContain("export")
		})

		it("omits export for directory item", () => {
			const buttons = buildDownloadSubButtons({
				...baseDownloadArgs,
				item: makeDirectory({ name: "dir" })
			})
			const ids = buttons.map(b => b.id)

			expect(ids).not.toContain("export")
		})

		it("omits export when decryptedMeta is null", () => {
			const buttons = buildDownloadSubButtons({
				...baseDownloadArgs,
				item: makeFile(null)
			})
			const ids = buttons.map(b => b.id)

			expect(ids).not.toContain("export")
		})
	})

	describe("open with gating (Android only)", () => {
		afterEach(() => {
			Platform.OS = "ios"
		})

		it("omits openWith on iOS even for a file with decryptedMeta", () => {
			Platform.OS = "ios"

			const buttons = buildDownloadSubButtons({
				...baseDownloadArgs,
				item: makeFile({ name: "file.txt" })
			})
			const ids = buttons.map(b => b.id)

			expect(ids).not.toContain("openWith")
		})

		it("includes openWith on Android for a file with decryptedMeta", () => {
			Platform.OS = "android"

			const buttons = buildDownloadSubButtons({
				...baseDownloadArgs,
				item: makeFile({ name: "file.txt" })
			})
			const ids = buttons.map(b => b.id)

			expect(ids).toContain("openWith")
		})

		it("omits openWith on Android for a directory item", () => {
			Platform.OS = "android"

			const buttons = buildDownloadSubButtons({
				...baseDownloadArgs,
				item: makeDirectory({ name: "dir" })
			})
			const ids = buttons.map(b => b.id)

			expect(ids).not.toContain("openWith")
		})

		it("omits openWith on Android when decryptedMeta is null", () => {
			Platform.OS = "android"

			const buttons = buildDownloadSubButtons({
				...baseDownloadArgs,
				item: makeFile(null)
			})
			const ids = buttons.map(b => b.id)

			expect(ids).not.toContain("openWith")
		})
	})

	describe("import", () => {
		it("is never offered: link views save through the copy engine instead", () => {
			for (const item of [makeFile({ name: "file.txt" }), makeSharedFile(), makeDirectory()]) {
				const ids = buildDownloadSubButtons({ ...baseDownloadArgs, item }).map(b => b.id)

				expect(ids).not.toContain("import")
			}
		})
	})

	describe("empty result", () => {
		it("returns [] when decryptedMeta=null and no offline parent", () => {
			const buttons = buildDownloadSubButtons({
				...baseDownloadArgs,
				item: makeFile(null),
				parentForOfflineStorage: null,
				previewType: null
			})

			expect(buttons).toHaveLength(0)
		})
	})

	describe("button properties", () => {
		it("downloadToDevice has requiresOnline=true", () => {
			const buttons = buildDownloadSubButtons({
				...baseDownloadArgs,
				item: makeFile()
			})
			const btn = buttons.find(b => b.id === "downloadToDevice")

			expect(btn?.requiresOnline).toBe(true)
		})

		it("makeAvailableOffline has requiresOnline=true", () => {
			const buttons = buildDownloadSubButtons({
				...baseDownloadArgs,
				item: makeFile(),
				parentForOfflineStorage: makeOfflineParent()
			})
			const btn = buttons.find(b => b.id === "makeAvailableOffline")

			expect(btn?.requiresOnline).toBe(true)
		})
	})
})

// ---------------------------------------------------------------------------
// buildExportButton — reusable Export action (download → OS share sheet) shared
// by the Download and Share submenus. The caller supplies the id so the same
// action can appear in both without colliding on the menu's unique-id rule.
// ---------------------------------------------------------------------------

describe("buildExportButton", () => {
	it("returns an export button for a file with decryptedMeta", () => {
		const btn = buildExportButton({ item: makeFile({ name: "file.txt" }), id: "export", t })

		expect(btn).not.toBeNull()
		expect(btn?.id).toBe("export")
		expect(btn?.title).toBe("export")
		expect(btn?.icon).toBe("export")
		expect(btn?.requiresOnline).toBe(true)
		expect(typeof btn?.onPress).toBe("function")
	})

	it("uses the provided id (so the action can live under both Download and Share)", () => {
		const btn = buildExportButton({ item: makeFile({ name: "file.txt" }), id: "shareExport", t })

		expect(btn?.id).toBe("shareExport")
	})

	it("returns a button for a sharedFile with decryptedMeta", () => {
		const btn = buildExportButton({ item: makeSharedFile({ name: "shared.txt" }), id: "export", t })

		expect(btn?.id).toBe("export")
	})

	it("returns null for a directory (not a file item)", () => {
		const btn = buildExportButton({ item: makeDirectory({ name: "dir" }), id: "export", t })

		expect(btn).toBeNull()
	})

	it("returns null when decryptedMeta is null", () => {
		const btn = buildExportButton({ item: makeFile(null), id: "export", t })

		expect(btn).toBeNull()
	})
	// Export is a bulk download; only Android's Open with is interactive.
	it("downloads in bulk, without asking for an interactive download", async () => {
		vi.mocked(downloadFileItemToTmp).mockResolvedValueOnce(null)

		const item = makeFile({ name: "file.txt" })

		await buildExportButton({ item, id: "export", t })?.onPress?.()

		expect(vi.mocked(downloadFileItemToTmp)).toHaveBeenCalledWith(item)
	})
})

describe("buildOpenWithButton", () => {
	it("asks for an interactive download on Android (the user waits on it)", async () => {
		const previousOS = Platform.OS

		Platform.OS = "android"

		try {
			vi.mocked(downloadFileItemToTmp).mockResolvedValueOnce(null)

			const item = makeFile({ name: "file.txt" })

			await buildOpenWithButton({ item, id: "openWith", t })?.onPress?.()

			expect(vi.mocked(downloadFileItemToTmp)).toHaveBeenCalledWith(item, { interactive: true })
		} finally {
			Platform.OS = previousOS
		}
	})
})
