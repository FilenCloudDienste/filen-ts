import { vi, describe, it, expect, beforeEach } from "vitest"
import { type TFunction } from "i18next"

const h = vi.hoisted(() => ({
	dirs: new Map<string, unknown>(),
	linkAllowsDownload: vi.fn(() => true)
}))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@filen/shared", async () => await import("@/tests/mocks/filenShared"))
vi.mock("expo-crypto", () => ({ randomUUID: vi.fn(() => "mock-uuid") }))
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }))
vi.mock("@/lib/router", () => ({ router: { push: vi.fn() } }))
vi.mock("@/lib/alerts", () => ({ default: { error: vi.fn() } }))
vi.mock("@/features/homeScreen/homeScreenShortcuts", () => ({ default: { isSupported: () => true, pin: vi.fn(async () => true) } }))
vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))
vi.mock("@/lib/prompts", () => ({ default: { alert: vi.fn(), input: vi.fn() } }))
vi.mock("@/features/drive/queries/useDriveItemPublicLinkStatus.query", () => ({
	fetchData: vi.fn(),
	publicLinkUrlFromStatus: vi.fn()
}))
vi.mock("@/lib/serializer", () => ({ serializeRouteParam: vi.fn((x: unknown) => JSON.stringify(x)) }))
vi.mock("@/lib/previewType", () => ({
	getPreviewType: vi.fn(() => "other"),
	getDriveItemFileKind: vi.fn(() => ({ kind: "other", extension: "", source: "extension", ambiguous: false, sniffable: false }))
}))
vi.mock("@filen/sdk-rs", () => ({ AnyNormalDir_Tags: { Dir: "Dir", Root: "Root" } }))
vi.mock("@/lib/cache", () => ({
	default: {
		rootUuid: "root",
		cacheNewFile: vi.fn(),
		cacheNewNormalDir: vi.fn(),
		uuidToAnyDriveItem: new Map(),
		directoryUuidToAnyNormalDir: h.dirs
	}
}))
vi.mock("@/lib/sdkUnwrap", () => ({
	getRealDriveItemParent: vi.fn(() => null),
	makeDriveItemPublicLink: vi.fn(),
	unwrapParentUuid: vi.fn((parent: string | null) => parent ?? null),
	trashedFromParentUuid: vi.fn(() => null),
	normalParentUuidOf: vi.fn((item: { type: string; data: { parent?: string | null } }) =>
		item.type === "file" || item.type === "directory" ? (item.data.parent ?? null) : null
	)
}))
vi.mock("@/components/ui/fullScreenLoadingModal", () => ({ runWithLoading: vi.fn() }))
vi.mock("@/features/drive/drive", () => ({ default: { getRootUuid: vi.fn() } }))
vi.mock("@/features/offline/offline", () => ({ default: { isItemTopLevelStoredSync: vi.fn(() => false) } }))
vi.mock("@/features/contacts/contactsSelect", () => ({ selectContacts: vi.fn() }))
vi.mock("@/features/drive/store/useDrive.store", () => ({
	default: { getState: () => ({ toggleSelectedItem: vi.fn() }) }
}))
vi.mock("@/features/drive/driveSelectors", async () => {
	const actual = await vi.importActual<typeof import("@/features/drive/driveSelectors")>("@/features/drive/driveSelectors")

	return {
		isOwnEditableView: actual.isOwnEditableView,
		isOwnItemView: actual.isOwnItemView,
		offersItemInfo: actual.offersItemInfo,
		canNavigateIntoDirectory: vi.fn(() => false),
		hiddenFilterAppliesTo: vi.fn(() => false),
		isFileItem: (item: { type: string }) => item.type === "file" || item.type === "sharedFile" || item.type === "sharedRootFile",
		isDirectoryItem: (item: { type: string }) =>
			item.type === "directory" || item.type === "sharedDirectory" || item.type === "sharedRootDirectory",
		resolveDriveContainingDirectoryTarget: vi.fn(() => null),
		resolveDriveNavigationTarget: vi.fn(() => null),
		everyItemAlreadyIn: (items: { data: { parent?: string } }[], parentUuid: string) =>
			items.length > 0 && items.every(item => item.data.parent === parentUuid)
	}
})
vi.mock("@/lib/confirmedAction", () => ({ confirmedAction: vi.fn(() => async () => {}) }))
vi.mock("@/features/drive/components/hiddenNameNotice", () => ({ notifyIfNameIsHidden: vi.fn() }))
vi.mock("@/features/drive/components/item/menuActionsUndecryptable", () => ({
	buildUndecryptableMenuButtons: vi.fn(() => [{ id: "undecryptableOnly" }])
}))
vi.mock("@/features/drive/components/item/menuActionsDownload", () => ({
	buildDownloadSubButtons: vi.fn(() => []),
	buildExportButton: vi.fn(() => null),
	buildOpenWithButton: vi.fn(() => null)
}))
vi.mock("@/features/drive/driveSelectSession", () => ({ openDriveSelect: vi.fn(), selectCopyDestination: vi.fn() }))
vi.mock("@/features/drive/nameConflicts", () => ({ planMove: vi.fn(), runPlannedMove: vi.fn() }))
vi.mock("@/features/copy/copyRunner", () => ({ default: { start: vi.fn(() => "job-1") } }))
vi.mock("@/features/drive/linkedSave", () => ({
	buildSaveToCloudDriveButton: vi.fn(({ id, title }: { id: string; title: string }) => ({ id, title })),
	linkAllowsDownload: h.linkAllowsDownload
}))

import { createMenuButtons } from "@/features/drive/components/item/menuActions"
import { buildDownloadSubButtons } from "@/features/drive/components/item/menuActionsDownload"
import { buildUndecryptableMenuButtons } from "@/features/drive/components/item/menuActionsUndecryptable"
import { buildCopyMenuButton, offersCopy } from "@/features/drive/components/item/menuActionsCopy"
import { selectCopyDestination } from "@/features/drive/driveSelectSession"
import copyRunner from "@/features/copy/copyRunner"
import useDriveClipboardStore, { type DriveClipboardEntry } from "@/features/drive/store/useDriveClipboard.store"
import alerts from "@/lib/alerts"
import type { DrivePath, DrivePathType } from "@/hooks/useDrivePath"
import type { MenuButton } from "@/components/ui/menu"
import type { DriveItem } from "@/types"

const t = ((key: string) => key) as unknown as TFunction

// A Record so a new drive variant fails the typecheck until it is classified here. The hook module
// itself pulls expo-router and camera upload into the node test env.
const PATH_TYPE_KEYS: Record<DrivePathType, true> = {
	drive: true,
	sharedIn: true,
	recents: true,
	favorites: true,
	trash: true,
	sharedOut: true,
	offline: true,
	links: true,
	photos: true,
	linked: true
}
const DRIVE_PATH_TYPES = Object.keys(PATH_TYPE_KEYS) as DrivePathType[]

const ITEM_TYPES = ["file", "directory", "sharedFile", "sharedRootFile", "sharedDirectory", "sharedRootDirectory"] as const

function makeItem(type: DriveItem["type"], uuid = `${type}-1`, undecryptable = false): DriveItem {
	return {
		type,
		data: {
			uuid,
			undecryptable,
			favorited: false,
			decryptedMeta: { name: `${uuid}.bin`, size: 1n }
		}
	} as unknown as DriveItem
}

function makeDrivePath(type: DrivePathType): DrivePath {
	return { type, uuid: null } as DrivePath
}

function flatIds(buttons: MenuButton[]): string[] {
	return buttons.flatMap(button => [button.id, ...(button.subButtons ? flatIds(button.subButtons) : [])])
}

function find(buttons: MenuButton[], id: string): MenuButton | undefined {
	for (const button of buttons) {
		if (button.id === id) {
			return button
		}

		const nested = button.subButtons ? find(button.subButtons, id) : undefined

		if (nested) {
			return nested
		}
	}

	return undefined
}

const COPY_VIEWS: ReadonlySet<DrivePathType> = new Set(["drive", "favorites", "recents", "sharedIn", "sharedOut", "links", "photos", "offline"])
const MOVE_VIEWS: ReadonlySet<DrivePathType> = new Set(["drive", "favorites", "recents", "sharedOut", "links"])

beforeEach(() => {
	vi.clearAllMocks()
	h.linkAllowsDownload.mockReturnValue(true)
	useDriveClipboardStore.getState().clear()
})

describe("add to home screen entry", () => {
	for (const pathType of DRIVE_PATH_TYPES) {
		it.each(ITEM_TYPES)(`${pathType} × %s`, itemType => {
			const ids = flatIds(createMenuButtons({ item: makeItem(itemType), drivePath: makeDrivePath(pathType), isStoredOffline: false, t }))

			// The account's own directories, where they can be opened in the drive tab.
			expect(ids.includes("addToHomeScreen")).toBe(itemType === "directory" && MOVE_VIEWS.has(pathType))
		})
	}

	it("is not offered in a picker", () => {
		const drivePath = { ...makeDrivePath("drive"), selectOptions: {} } as DrivePath
		const ids = flatIds(createMenuButtons({ item: makeItem("directory"), drivePath, isStoredOffline: false, t }))

		expect(ids).not.toContain("addToHomeScreen")
	})
})

describe("item menu Copy submenu gating", () => {
	for (const pathType of DRIVE_PATH_TYPES) {
		for (const itemType of ITEM_TYPES) {
			it(`${pathType} × ${itemType}`, () => {
				const buttons = createMenuButtons({
					item: makeItem(itemType),
					drivePath: makeDrivePath(pathType),
					isStoredOffline: false,
					t
				})
				const ids = flatIds(buttons)
				const own = itemType === "file" || itemType === "directory"

				// Duplicate ids blank the native menu.
				expect(new Set(ids).size).toBe(ids.length)

				if (!COPY_VIEWS.has(pathType)) {
					expect(ids).not.toContain("copyMenu")

					return
				}

				const copyMenu = find(buttons, "copyMenu")

				expect(copyMenu?.subButtons?.map(button => button.id)).toEqual(
					own && MOVE_VIEWS.has(pathType) ? ["copyToClipboard", "cutToClipboard", "copyTo"] : ["copyToClipboard", "copyTo"]
				)

				// Cut exactly where Move is, and the submenu right after it.
				expect(ids.includes("cutToClipboard")).toBe(ids.includes("move"))

				if (ids.includes("move")) {
					const topIds = buttons.map(button => button.id)

					expect(topIds.indexOf("copyMenu")).toBe(topIds.indexOf("move") + 1)
				}
			})
		}
	}

	it("offers no Copy for an undecryptable item", () => {
		const buttons = createMenuButtons({
			item: makeItem("file", "u1", true),
			drivePath: makeDrivePath("drive"),
			isStoredOffline: false,
			t
		})

		expect(flatIds(buttons)).not.toContain("copyMenu")
	})

	it("gates only 'Copy to…' on the network", () => {
		const button = buildCopyMenuButton({ items: [makeItem("file")], withCut: true, bulk: false, t })

		expect(button.requiresOnline).toBeFalsy()
		expect(button.subButtons?.map(sub => [sub.id, sub.requiresOnline === true])).toEqual([
			["copyToClipboard", false],
			["cutToClipboard", false],
			["copyTo", true]
		])
	})

	it("offersCopy matches every view but the trash and link views", () => {
		for (const pathType of DRIVE_PATH_TYPES) {
			expect(offersCopy(makeDrivePath(pathType))).toBe(COPY_VIEWS.has(pathType))
		}
	})
})

describe("link-view rows", () => {
	for (const itemType of ["file", "directory"] as const) {
		it(`${itemType}: Save to Cloud Drive only when the link is saveable, never clipboard Copy or Import`, () => {
			const idsFor = (linkSaveable: boolean) =>
				flatIds(
					createMenuButtons({
						item: makeItem(itemType),
						drivePath: makeDrivePath("linked"),
						isStoredOffline: false,
						linkSaveable,
						t
					})
				)

			expect(idsFor(true)).toContain("saveToCloudDrive")
			expect(idsFor(false)).not.toContain("saveToCloudDrive")

			for (const ids of [idsFor(true), idsFor(false)]) {
				expect(ids).not.toContain("copyMenu")
				expect(ids).not.toContain("import")
			}
		})
	}

	it("ignores linkSaveable outside link views", () => {
		const ids = flatIds(createMenuButtons({ item: makeItem("file"), drivePath: makeDrivePath("drive"), isStoredOffline: false, linkSaveable: true, t }))

		expect(ids).not.toContain("saveToCloudDrive")
	})
})

describe("link-view Download", () => {
	const idsFor = (itemType: "file" | "directory", pathType: DrivePathType) =>
		flatIds(createMenuButtons({ item: makeItem(itemType), drivePath: makeDrivePath(pathType), isStoredOffline: false, linkSaveable: true, t }))

	beforeEach(() => {
		vi.mocked(buildDownloadSubButtons).mockReturnValue([{ id: "downloadToDevice", title: "download_to_device" }])
	})

	it("tells the download which view it starts from", () => {
		idsFor("directory", "linked")

		expect(buildDownloadSubButtons).toHaveBeenLastCalledWith(expect.objectContaining({ drivePath: makeDrivePath("linked") }))
	})

	it("reads the account's own link as its own drive", () => {
		createMenuButtons({ item: makeItem("directory"), drivePath: makeDrivePath("linked"), isStoredOffline: false, linkOwned: true, t })

		expect(buildDownloadSubButtons).toHaveBeenLastCalledWith(expect.objectContaining({ drivePath: undefined }))
	})

	for (const itemType of ["file", "directory"] as const) {
		it(`${itemType}: offered while the link allows downloads, and nothing under it is built when it doesn't`, () => {
			expect(idsFor(itemType, "linked")).toEqual(expect.arrayContaining(["download", "downloadToDevice"]))
			expect(h.linkAllowsDownload).toHaveBeenLastCalledWith(makeDrivePath("linked"), makeItem(itemType))

			h.linkAllowsDownload.mockReturnValue(false)
			vi.mocked(buildDownloadSubButtons).mockClear()

			const ids = idsFor(itemType, "linked")

			expect(ids).not.toContain("download")
			expect(ids).not.toContain("downloadToDevice")
			expect(buildDownloadSubButtons).not.toHaveBeenCalled()
		})
	}

	it("the gate is the link's alone: a view it lets through keeps Download", () => {
		expect(idsFor("file", "drive")).toContain("download")
	})
})

// The menu of a kept row is not built again once a read has cached its directory.
describe("make available offline", () => {
	const item = { type: "file", data: { ...makeItem("file").data, parent: "dir-1" } } as unknown as DriveItem

	it.each(["drive", "favorites", "recents", "links", "photos"] as const)("names an uncached directory by uuid in %s", pathType => {
		vi.mocked(buildDownloadSubButtons).mockClear()
		createMenuButtons({ item, drivePath: makeDrivePath(pathType), isStoredOffline: false, t })

		expect(buildDownloadSubButtons).toHaveBeenCalledWith(
			expect.objectContaining({ parentForOfflineStorage: { kind: "uuid", uuid: "dir-1" } })
		)
	})

	it("has no directory for a link's file", () => {
		vi.mocked(buildDownloadSubButtons).mockClear()
		createMenuButtons({ item, drivePath: makeDrivePath("linked"), isStoredOffline: false, t })

		expect(buildDownloadSubButtons).toHaveBeenCalledWith(expect.objectContaining({ parentForOfflineStorage: null }))
	})
})

describe("trash-view Download", () => {
	beforeEach(() => {
		vi.mocked(buildDownloadSubButtons).mockReturnValue([{ id: "downloadToDevice", title: "download_to_device" }])
	})

	it("is offered for a file but not for a directory, which the server refuses to list there", () => {
		const idsFor = (itemType: "file" | "directory") =>
			flatIds(createMenuButtons({ item: makeItem(itemType), drivePath: makeDrivePath("trash"), isStoredOffline: false, t }))

		expect(idsFor("file")).toEqual(expect.arrayContaining(["download", "downloadToDevice"]))
		expect(idsFor("directory")).not.toContain("download")
		expect(idsFor("directory")).toEqual(expect.arrayContaining(["restore", "deletePermanently"]))
	})
})

describe("destructive entries", () => {
	const TRASH_VIEWS: ReadonlySet<DrivePathType> = new Set(["drive", "favorites", "recents", "sharedOut", "links", "photos"])
	const REMOVABLE_SHARES: ReadonlySet<DriveItem["type"]> = new Set(["sharedRootDirectory", "sharedRootFile", "sharedFile"])

	for (const pathType of DRIVE_PATH_TYPES) {
		it.each(ITEM_TYPES)(`${pathType} × %s: only what the call behind it accepts`, itemType => {
			const own = itemType === "file" || itemType === "directory"
			const idsAt = (uuid: string | null) =>
				flatIds(
					createMenuButtons({
						item: makeItem(itemType),
						drivePath: { ...makeDrivePath(pathType), uuid } as DrivePath,
						isStoredOffline: false,
						t
					})
				)
			const root = idsAt(null)
			const nested = idsAt("dir-1")

			expect(root.includes("trash")).toBe(own && TRASH_VIEWS.has(pathType))
			expect(nested.includes("trash")).toBe(own && TRASH_VIEWS.has(pathType))
			expect(root.includes("removeShare")).toBe(pathType === "sharedIn" && REMOVABLE_SHARES.has(itemType))
			expect(root.includes("stopSharing")).toBe(pathType === "sharedOut" && REMOVABLE_SHARES.has(itemType))
			expect(root.includes("disablePublicLink")).toBe(pathType === "links" && own)

			for (const id of ["removeShare", "stopSharing", "disablePublicLink"]) {
				expect(nested).not.toContain(id)
			}
		})
	}

	it("tells the undecryptable menu whether it is shown in the preview", () => {
		createMenuButtons({
			item: makeItem("file", "u1", true),
			drivePath: makeDrivePath("links"),
			isStoredOffline: false,
			isPreview: true,
			t
		})

		expect(buildUndecryptableMenuButtons).toHaveBeenCalledWith(expect.objectContaining({ isPreview: true }))
	})
})

describe("directory-row Paste into", () => {
	const PASTE_VIEWS: ReadonlySet<DrivePathType> = new Set(["drive", "favorites", "recents", "links", "sharedOut"])
	const copied = { mode: "copy" as const, items: [{ type: "file", data: { uuid: "src", parent: "root" } } as unknown as DriveItem] }

	for (const pathType of DRIVE_PATH_TYPES) {
		for (const itemType of ITEM_TYPES) {
			it(`${pathType} × ${itemType}`, () => {
				const item = makeItem(itemType)

				h.dirs.set(item.data.uuid, { tag: "Dir", inner: [{ uuid: item.data.uuid }] })

				const ids = flatIds(
					createMenuButtons({
						item,
						drivePath: makeDrivePath(pathType),
						isStoredOffline: false,
						clipboard: copied,
						t
					})
				)

				expect(new Set(ids).size).toBe(ids.length)
				expect(ids.includes("pasteInto")).toBe(itemType === "directory" && PASTE_VIEWS.has(pathType))
			})
		}
	}

	it("offers no paste without a clipboard, and a cut only in the drive view", () => {
		const item = makeItem("directory", "target")

		h.dirs.set("target", { tag: "Dir", inner: [{ uuid: "target" }] })

		const idsFor = (pathType: DrivePathType, clipboard: DriveClipboardEntry | null) =>
			flatIds(createMenuButtons({ item, drivePath: makeDrivePath(pathType), isStoredOffline: false, clipboard, t }))
		const cut = { ...copied, mode: "cut" as const }

		expect(idsFor("drive", null)).not.toContain("pasteInto")
		expect(idsFor("drive", cut)).toContain("pasteInto")
		expect(idsFor("favorites", cut)).not.toContain("pasteInto")
	})
})

describe("Copy submenu actions", () => {
	const items = [makeItem("file", "a"), makeItem("directory", "b")]

	function sub(id: string, onDone?: () => void): MenuButton {
		const button = find([buildCopyMenuButton({ items, withCut: true, bulk: false, onDone, t })], id)

		if (!button?.onPress) {
			throw new Error(`no ${id}`)
		}

		return button
	}

	it("Copy and Cut put the items on the clipboard with their mode", () => {
		const onDone = vi.fn()

		sub("copyToClipboard", onDone).onPress?.()

		expect(useDriveClipboardStore.getState().entry).toEqual({ mode: "copy", items })

		sub("cutToClipboard", onDone).onPress?.()

		expect(useDriveClipboardStore.getState().entry).toEqual({ mode: "cut", items })
		expect(onDone).toHaveBeenCalledTimes(2)
	})

	it("'Copy to…' starts ONE job for every item into the picked directory", async () => {
		const picked = { destinationDir: { tag: "Dir" }, destination: { uuid: "dest", name: "Dest" } }
		const onDone = vi.fn()

		vi.mocked(selectCopyDestination).mockResolvedValueOnce(picked as never)

		await sub("copyTo", onDone).onPress?.()

		expect(selectCopyDestination).toHaveBeenCalledWith(items)
		expect(copyRunner.start).toHaveBeenCalledTimes(1)
		expect(copyRunner.start).toHaveBeenCalledWith({ items, ...picked })
		expect(onDone).toHaveBeenCalledTimes(1)
		expect(useDriveClipboardStore.getState().entry).toBeNull()
	})

	it("'Copy to…' starts nothing when the picker is dismissed", async () => {
		const onDone = vi.fn()

		vi.mocked(selectCopyDestination).mockResolvedValueOnce(null)

		await sub("copyTo", onDone).onPress?.()

		expect(copyRunner.start).not.toHaveBeenCalled()
		expect(onDone).not.toHaveBeenCalled()
	})

	it("'Copy to…' alerts when the job can't start", async () => {
		const onDone = vi.fn()
		const error = new Error("Invalid item type")

		vi.mocked(selectCopyDestination).mockResolvedValueOnce({ destinationDir: {}, destination: { uuid: null, name: "drive" } } as never)
		vi.mocked(copyRunner.start).mockImplementationOnce(() => {
			throw error
		})

		await sub("copyTo", onDone).onPress?.()

		expect(alerts.error).toHaveBeenCalledWith(error)
		expect(onDone).not.toHaveBeenCalled()
	})
})

// The selection comes in as a prop: a store read here would be invisible to the callers' compiler memo keys.
describe("select button", () => {
	const selectButton = (isSelected: boolean | undefined) =>
		createMenuButtons({ item: makeItem("file"), drivePath: makeDrivePath("drive"), isStoredOffline: false, isSelected, t }).find(
			button => button.id === "select" || button.id === "deselect"
		)

	it("isSelected=true produces a checked deselect button", () => {
		expect(selectButton(true)).toMatchObject({ id: "deselect", title: "deselect", checked: true })
	})

	it("isSelected false or omitted produces an unchecked select button", () => {
		for (const isSelected of [false, undefined]) {
			const button = selectButton(isSelected)

			expect(button).toMatchObject({ id: "select", title: "select" })
			expect(button?.checked).toBeFalsy()
		}
	})

	it("is suppressed in the preview", () => {
		const ids = flatIds(
			createMenuButtons({ item: makeItem("file"), drivePath: makeDrivePath("drive"), isStoredOffline: false, isPreview: true, isSelected: true, t })
		)

		expect(ids).not.toContain("select")
		expect(ids).not.toContain("deselect")
	})

	it("is left out of a menu with no list behind it, and kept for the rows of a directory link", () => {
		for (const isSelected of [false, true]) {
			const linked = (selectable?: boolean) =>
				flatIds(
					createMenuButtons({ item: makeItem("file"), drivePath: makeDrivePath("linked"), isStoredOffline: false, isSelected, selectable, t })
				)
			const id = isSelected ? "deselect" : "select"

			expect(linked()).toContain(id)
			expect(linked(false)).toEqual(linked().filter(other => other !== id))
		}
	})
})
