import { beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import {
	ArchiveIcon,
	PackageOpenIcon,
	PencilIcon,
	FolderInputIcon,
	StarIcon,
	StarOffIcon,
	PaletteIcon,
	HistoryIcon,
	InfoIcon,
	HashIcon,
	LinkIcon,
	CopyIcon,
	UsersIcon,
	UserMinusIcon,
	Trash2Icon,
	RotateCcwIcon,
	DownloadIcon,
	CopyPlusIcon,
	ExternalLinkIcon,
	EyeIcon,
	FileTextIcon,
	FolderOpenIcon
} from "lucide-react"
import type { Dir, File, SharedDir, UuidStr } from "@filen/sdk-rs"
import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import { type DriveVariant } from "@/features/drive/lib/preferences"
import type { DriveItemLinkStatus } from "@/features/drive/queries/drive"
import { TEXT_MAX_BYTES } from "@/features/drive/lib/preview.logic"
import { linkedFileItem, mockSharedFile, mockSharedRootDir, sharerRole } from "@/tests/fixtures/sdk"

// selectionActions.ts's imports reach the query client — unwanted under node vitest.
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

// isFsaAvailable reads `window`, absent entirely under node vitest (a real call would throw) — kept
// REAL otherwise (via importOriginal) so save-download's own other exports stay genuine.
// downloadDescriptor no longer calls it at all (the service-worker zip path made download's enabled
// gate unconditional) — stubbed to both true and false below purely to prove that value no longer
// changes the outcome.
const { isFsaAvailableMock } = vi.hoisted(() => ({ isFsaAvailableMock: vi.fn() }))

vi.mock("@/features/drive/lib/saveDownload", async importOriginal => {
	const actual = await importOriginal<typeof import("@/features/drive/lib/saveDownload")>()
	return { ...actual, isFsaAvailable: isFsaAvailableMock }
})

import {
	canOpenItem,
	canWriteIntoItem,
	driveSelectionActions,
	separatorBefore,
	type DriveActionDescriptor,
	type DriveActionId
} from "@/features/drive/lib/selectionActions"
import type { OfflineMarks } from "@/features/offline/lib/offlineStore"
import { resolveCopyLinkAction } from "@/features/drive/components/itemMenu.logic"
import { previewMenuHiddenActionIds } from "@/features/preview/components/previewOverlay.logic"

// One item's menu, as the item menus build it.
function driveItemActions(
	item: DriveItem,
	variant: DriveVariant,
	options: { searchHit?: boolean; open?: boolean; isOnline?: boolean; offline?: OfflineMarks; desktop?: boolean } = {}
): DriveActionDescriptor[] {
	return driveSelectionActions([item], variant, { isOnline: true, ...options })
}

beforeEach(() => {
	isFsaAvailableMock.mockReturnValue(false)
})

// Local fixtures mirror item.test.ts / actions.test.ts's own per-file convention (each test file owns
// its minimal Dir/File shape rather than sharing one across files).
function mockDir(overrides: Partial<Dir> = {}): Dir {
	return {
		uuid: "11111111-1111-1111-1111-111111111111",
		parent: "22222222-2222-2222-2222-222222222222",
		color: "default",
		timestamp: 1_700_000_000_000n,
		favorited: false,
		meta: { type: "decoded", data: { name: "Documents" } },
		...overrides
	}
}

function mockFile(overrides: Partial<File> = {}): File {
	return {
		uuid: "33333333-3333-3333-3333-333333333333",
		stableUUID: undefined,
		parent: "22222222-2222-2222-2222-222222222222",
		size: 1_024n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 1_700_000_000_000n,
		chunks: 1n,
		canMakeThumbnail: true,
		meta: {
			type: "decoded",
			data: { name: "report.pdf", mime: "application/pdf", modified: 1_700_000_000_000n, size: 1_024n, key: "key", version: 2 }
		},
		...overrides
	}
}

function unknownFileItem(name = "archive.bin", size = 1_024n): DriveItem {
	return fileItem({
		size,
		meta: {
			type: "decoded",
			data: { name, mime: "application/octet-stream", modified: 1_700_000_000_000n, size, key: "key", version: 2 }
		}
	})
}

function dirItem(overrides: Partial<Dir> = {}): DriveItem {
	return narrowItem(mockDir(overrides))
}

function fileItem(overrides: Partial<File> = {}): DriveItem {
	return narrowItem(mockFile(overrides))
}

function mockSharedDir(overrides: Partial<SharedDir> = {}): SharedDir {
	return { inner: mockDir({ uuid: "66666666-6666-6666-6666-666666666666" }), sharedTag: true, ...overrides }
}

function sharedRootDirItem(): DriveItem {
	return narrowItem(mockSharedRootDir())
}

function sharedRootFileItem(): DriveItem {
	return narrowItem(mockSharedFile())
}

// Nested shared arms need a spread role to classify (see item.ts) — mirrors item.test.ts's own fixture.
function sharedDirItem(): DriveItem {
	return narrowItem({ ...mockSharedDir(), sharingRole: sharerRole(1, "a@filen.io") })
}

function sharedFileItem(): DriveItem {
	return narrowItem({ ...mockFile({ uuid: "77777777-7777-7777-7777-777777777777" }), sharingRole: sharerRole(1, "a@filen.io") })
}

function ids(item: DriveItem, variant: DriveVariant): string[] {
	return driveItemActions(item, variant).map(descriptor => descriptor.id)
}

// Pins the shared per-action label + icon facts (factored into ACTION_DEFS) so a drift in either the
// map or a builder's reference to it surfaces here — the id-only lists above prove ordering/gating
// but never which label or icon a descriptor carries.
function facts(item: DriveItem, variant: DriveVariant): { id: string; labelKey: string; icon: unknown }[] {
	return driveItemActions(item, variant).map(descriptor => ({ id: descriptor.id, labelKey: descriptor.labelKey, icon: descriptor.icon }))
}

describe("driveItemActions (item menu gating)", () => {
	it("drive variant, directory: rename/move/copy/compress/favorite/color/info/download/share/publicLink/trash, in that order (no versions)", () => {
		expect(ids(dirItem(), "drive")).toEqual([
			"rename",
			"move",
			"copy",
			"compress",
			"favorite",
			"color",
			"info",
			"copyId",
			"download",
			"share",
			"publicLink",
			"trash"
		])
	})

	it("drive variant, file: rename/move/copy/compress/favorite/versions/info/download/share/publicLink/trash, in that order (no color)", () => {
		expect(ids(fileItem(), "drive")).toEqual([
			"rename",
			"move",
			"copy",
			"compress",
			"favorite",
			"versions",
			"info",
			"copyId",
			"download",
			"share",
			"publicLink",
			"trash"
		])
	})

	it("recents variant mirrors drive's gating", () => {
		expect(ids(fileItem(), "recents")).toEqual(ids(fileItem(), "drive"))
	})

	it("favorites variant mirrors drive's gating", () => {
		expect(ids(dirItem(), "favorites")).toEqual(ids(dirItem(), "drive"))
	})

	// Share is offered on the owned surfaces (drive/recents/favorites/sharedOut/links) but never on
	// shared-with-me (you can't grant access to an item you don't own) — mirrors mobile's gating.
	it("share is present on every owned variant and absent on sharedIn", () => {
		expect(ids(fileItem(), "drive")).toContain("share")
		expect(ids(fileItem(), "recents")).toContain("share")
		expect(ids(fileItem(), "favorites")).toContain("share")
		expect(ids(fileItem(), "sharedOut")).toContain("share")
		expect(ids(fileItem(), "links")).toContain("share")
		expect(ids(fileItem(), "sharedIn")).not.toContain("share")
	})

	it("share dispatches its own contact-picker dialog kind", () => {
		expect(driveItemActions(dirItem(), "drive").find(d => d.id === "share")).toMatchObject({ run: "dialog", dialogKind: "share" })
	})

	it("trash variant: only restore/deletePermanently/info, regardless of type", () => {
		expect(ids(dirItem(), "trash")).toEqual(["restore", "deletePermanently", "info", "copyId"])
		expect(ids(fileItem(), "trash")).toEqual(["restore", "deletePermanently", "info", "copyId"])
	})

	it("undecryptable item outside trash: reduced to info/trash only (download excluded — can never decrypt)", () => {
		const undecryptable = narrowItem(mockFile({ meta: { type: "encrypted", data: "ciphertext" } }))
		expect(ids(undecryptable, "drive")).toEqual(["info", "copyId", "trash"])
		expect(ids(undecryptable, "favorites")).toEqual(["info", "copyId", "trash"])
	})

	it("undecryptable item in trash: identical to a normal trash-variant item (no further reduction)", () => {
		const undecryptable = narrowItem(mockDir({ meta: { type: "encrypted", data: "ciphertext" } }))
		expect(ids(undecryptable, "trash")).toEqual(["restore", "deletePermanently", "info", "copyId"])
	})

	it("favorite descriptor labels 'Favorite' when not yet favorited", () => {
		const descriptor = driveItemActions(dirItem({ favorited: false }), "drive").find(d => d.id === "favorite")
		expect(descriptor?.labelKey).toBe("driveActionFavorite")
	})

	it("favorite descriptor labels 'Unfavorite' when already favorited", () => {
		const descriptor = driveItemActions(dirItem({ favorited: true }), "drive").find(d => d.id === "favorite")
		expect(descriptor?.labelKey).toBe("driveActionUnfavorite")
	})

	it("favorite and restore run directly (no dialog)", () => {
		const favorite = driveItemActions(dirItem(), "drive").find(d => d.id === "favorite")
		const restore = driveItemActions(dirItem(), "trash").find(d => d.id === "restore")
		expect(favorite?.run).toBe("direct")
		expect(restore?.run).toBe("direct")
	})

	it("rename/move/color/versions/info dispatch their own matching dialog kind", () => {
		const dirDescriptors = driveItemActions(dirItem(), "drive")
		const fileDescriptors = driveItemActions(fileItem(), "drive")
		expect(dirDescriptors.find(d => d.id === "rename")).toMatchObject({ run: "dialog", dialogKind: "rename" })
		expect(dirDescriptors.find(d => d.id === "move")).toMatchObject({ run: "dialog", dialogKind: "move" })
		expect(dirDescriptors.find(d => d.id === "color")).toMatchObject({ run: "dialog", dialogKind: "color" })
		expect(fileDescriptors.find(d => d.id === "versions")).toMatchObject({ run: "dialog", dialogKind: "versions" })
		expect(dirDescriptors.find(d => d.id === "info")).toMatchObject({ run: "dialog", dialogKind: "info" })
	})

	it("public link dispatches the link dialog; copy link is the links view's alone", () => {
		const descriptors = driveItemActions(dirItem(), "drive")
		expect(descriptors.find(d => d.id === "publicLink")).toMatchObject({ run: "dialog", dialogKind: "link" })
		expect(descriptors.find(d => d.id === "copyLink")).toBeUndefined()
	})

	it("trash is recoverable (non-destructive); deletePermanently is destructive", () => {
		const trash = driveItemActions(dirItem(), "drive").find(d => d.id === "trash")
		const deletePermanently = driveItemActions(dirItem(), "trash").find(d => d.id === "deletePermanently")
		expect(trash).toMatchObject({ run: "dialog", dialogKind: "trash" })
		expect(trash?.destructive).toBeFalsy()
		expect(deletePermanently).toMatchObject({ run: "dialog", dialogKind: "delete", destructive: true })
	})

	it("returns a fresh array each call (callers may safely treat it as their own)", () => {
		const first = driveItemActions(dirItem(), "drive")
		const second = driveItemActions(dirItem(), "drive")
		expect(first).not.toBe(second)
		expect(first).toEqual(second)
	})
})

// links lists owned items that carry a public link (listLinkedItems) — an owned surface, so it keeps
// the full owner-mutating set EXCEPT move (canMoveVariant), plus Copy link, which only this view offers: a "move" in this cross-tree aggregation
// would silently reparent an item the user is viewing for its link. Link management (publicLink/
// copyLink), share, and download/info all behave as on every other owned surface — canShareVariant
// includes links (the top-level row is the user's own item, same share-with-contact flow as My Drive).
describe("driveItemActions — links variant gating", () => {
	it("directory: rename/copy/compress/favorite/color/info/download/share/publicLink/copyLink/disableLink/trash, in that order (no move)", () => {
		expect(ids(dirItem(), "links")).toEqual([
			"rename",
			"copy",
			"compress",
			"favorite",
			"color",
			"info",
			"copyId",
			"download",
			"share",
			"publicLink",
			"copyLink",
			"disableLink",
			"trash"
		])
	})

	it("file: rename/copy/compress/favorite/versions/info/download/share/publicLink/copyLink/disableLink/trash, in that order (no move)", () => {
		expect(ids(fileItem(), "links")).toEqual([
			"rename",
			"copy",
			"compress",
			"favorite",
			"versions",
			"info",
			"copyId",
			"download",
			"share",
			"publicLink",
			"copyLink",
			"disableLink",
			"trash"
		])
	})

	it("never offers move (the one action dropped versus drive/recents/favorites)", () => {
		expect(ids(dirItem(), "links")).not.toContain("move")
		expect(ids(fileItem(), "links")).not.toContain("move")
	})

	it("reaches link management (publicLink/copyLink both dispatch the link dialog)", () => {
		const descriptors = driveItemActions(dirItem(), "links")
		expect(descriptors.find(d => d.id === "publicLink")).toMatchObject({ run: "dialog", dialogKind: "link" })
		expect(descriptors.find(d => d.id === "copyLink")).toMatchObject({ run: "dialog", dialogKind: "link" })
	})

	it("an undecryptable links item reduces to info/disableLink/trash (a link is disabled by uuid)", () => {
		const undecryptable = narrowItem(mockFile({ meta: { type: "encrypted", data: "ciphertext" } }))
		expect(ids(undecryptable, "links")).toEqual(["info", "copyId", "disableLink", "trash"])
	})
})

// Unshare (removeSharedItem) is root-only — gated purely on item.type, never variant alone: only a
// sharedRootDirectory/sharedRootFile arm carries the raw shareSource removeSharedItem needs (item.ts).
describe("driveItemActions — unshare gating (shared-root arms only)", () => {
	it("offers unshare on a sharedRootDirectory (shared-with-others root)", () => {
		expect(ids(sharedRootDirItem(), "sharedOut")).toContain("unshare")
	})

	it("offers unshare on a sharedRootFile (shared-with-me root)", () => {
		expect(ids(sharedRootFileItem(), "sharedIn")).toContain("unshare")
	})

	it("never offers unshare on a nested sharedDirectory or sharedFile", () => {
		expect(ids(sharedDirItem(), "sharedIn")).not.toContain("unshare")
		expect(ids(sharedFileItem(), "sharedIn")).not.toContain("unshare")
	})

	it("never offers unshare on an owned item (drive/recents/favorites)", () => {
		expect(ids(dirItem(), "drive")).not.toContain("unshare")
		expect(ids(fileItem(), "recents")).not.toContain("unshare")
		expect(ids(dirItem(), "favorites")).not.toContain("unshare")
	})

	it("never offers unshare in the trash-reduced menu", () => {
		expect(ids(dirItem(), "trash")).not.toContain("unshare")
		expect(ids(fileItem(), "trash")).not.toContain("unshare")
	})

	it("keeps unshare AND trash (and info) for an undecryptable shared-root item — pure-uuid dispositions, no decrypted metadata needed", () => {
		const undecryptableRootDir = narrowItem(
			mockSharedRootDir({
				inner: {
					uuid: "88888888-8888-8888-8888-888888888888",
					color: "default",
					timestamp: 1_700_000_000_000n,
					meta: { type: "encrypted", data: "ciphertext" }
				}
			})
		)

		// Trash IS offered: sharedOut is owner-mutable (the item is the caller's own), so the
		// ownerMutable push runs same as any owned surface. Download stays absent regardless: an
		// undecryptable item's meta carries no content key, so it can never decrypt.
		expect(ids(undecryptableRootDir, "sharedOut")).toEqual(["info", "copyId", "trash", "unshare"])
	})

	it("unshare dispatches its own confirm dialog kind and is destructive-styled", () => {
		const descriptor = driveItemActions(sharedRootDirItem(), "sharedOut").find(d => d.id === "unshare")

		expect(descriptor).toMatchObject({ run: "dialog", dialogKind: "unshare", destructive: true, icon: UserMinusIcon })
	})

	it("unshare is the last action offered on a decryptable shared-root item, after info and copy (sharedIn has no owner actions)", () => {
		const descriptors = ids(sharedRootFileItem(), "sharedIn")

		expect(descriptors).toEqual(["info", "copyId", "download", "copy", "compress", "unshare"])
	})
})

// Copy reads the item and writes only into the caller's own drive, so it is offered wherever the item
// can be read: every owned surface, shared-in and shared-out alike, but never in the trash-reduced menu
// or for an undecryptable item (no key to read it with).
describe("driveItemActions — copy gating", () => {
	it("offers copy on every readable surface, owned and shared alike", () => {
		for (const variant of ["drive", "recents", "favorites", "links"] as const) {
			expect(ids(dirItem(), variant)).toContain("copy")
			expect(ids(fileItem(), variant)).toContain("copy")
		}

		for (const item of [sharedRootDirItem, sharedRootFileItem, sharedDirItem, sharedFileItem]) {
			expect(ids(item(), "sharedIn")).toContain("copy")
			expect(ids(item(), "sharedOut")).toContain("copy")
		}
	})

	it("sits right after move where the item is the caller's, and after download where it isn't", () => {
		expect(ids(fileItem(), "drive").slice(0, 3)).toEqual(["rename", "move", "copy"])
		expect(ids(sharedFileItem(), "sharedIn")).toEqual(["info", "copyId", "download", "copy", "compress"])
	})

	it("never offers copy in the trash-reduced menu", () => {
		expect(ids(dirItem(), "trash")).not.toContain("copy")
		expect(ids(fileItem(), "trash")).not.toContain("copy")
	})

	it("never offers copy for an undecryptable item — same reduction as download", () => {
		const undecryptableRootDir = narrowItem(
			mockSharedRootDir({
				inner: {
					uuid: "99999999-9999-9999-9999-999999999999",
					color: "default",
					timestamp: 1_700_000_000_000n,
					meta: { type: "encrypted", data: "ciphertext" }
				}
			})
		)

		expect(ids(undecryptableRootDir, "sharedIn")).not.toContain("copy")
		expect(ids(undecryptableRootDir, "sharedOut")).not.toContain("copy")
	})

	it("opens the destination picker in its copy mode and carries the copy label/icon", () => {
		const descriptor = driveItemActions(sharedRootFileItem(), "sharedIn").find(d => d.id === "copy")

		expect(descriptor).toMatchObject({ run: "dialog", dialogKind: "copy", labelKey: "driveActionCopy", icon: CopyPlusIcon })
	})
})

// sharedIn is the one shared surface exposing only sharing-scoped + read-only actions — every
// owner-mutating action (rename/move/copy/favorite/color/versions/publicLink/copyLink/trash) is gated off
// it regardless of root/nested item type, since the caller doesn't own the item (the SDK would reject
// the mutation). See isReadOnlySharedVariant.
describe("driveItemActions — sharedIn safe subset (read-only surface)", () => {
	const OWNER_ONLY_IDS = ["rename", "move", "favorite", "color", "versions", "publicLink", "copyLink", "trash"]

	it("sharedIn root: exactly info + download + import + unshare", () => {
		expect(ids(sharedRootDirItem(), "sharedIn")).toEqual(["info", "copyId", "download", "copy", "compress", "unshare"])
		expect(ids(sharedRootFileItem(), "sharedIn")).toEqual(["info", "copyId", "download", "copy", "compress", "unshare"])
	})

	it("sharedIn nested: exactly info + download + import (unshare stays root-only)", () => {
		expect(ids(sharedDirItem(), "sharedIn")).toEqual(["info", "copyId", "download", "copy", "compress"])
		expect(ids(sharedFileItem(), "sharedIn")).toEqual(["info", "copyId", "download", "copy", "compress"])
	})

	it("never offers an owner-mutating action, root or nested", () => {
		const sharedItems = [sharedRootDirItem(), sharedRootFileItem(), sharedDirItem(), sharedFileItem()]

		for (const item of sharedItems) {
			expect(ids(item, "sharedIn").filter(id => OWNER_ONLY_IDS.includes(id))).toEqual([])
		}
	})
})

// sharedOut items are the caller's OWN, merely shared out to someone else, so the FULL owner
// toolbar applies exactly as it does in My Drive (rename/move/copy/favorite/color|versions/publicLink/
// copyLink/trash), plus the sharing-scoped SHARE and the root-only UNSHARE. Mirrors
// itemMenu.logic.ts's own `ownerMutable = !isReadOnlySharedVariant(variant)` gate.
describe("driveItemActions — sharedOut full owner toolbar (owned surface)", () => {
	it("sharedOut root, directory: full owner set + share + unshare, in order (no Color: a share's directory has no color of its own to set)", () => {
		expect(ids(sharedRootDirItem(), "sharedOut")).toEqual([
			"rename",
			"move",
			"copy",
			"compress",
			"favorite",
			"info",
			"copyId",
			"download",
			"share",
			"publicLink",
			"trash",
			"unshare"
		])
	})

	it("sharedOut root, file: versions instead of color, otherwise identical", () => {
		expect(ids(sharedRootFileItem(), "sharedOut")).toEqual([
			"rename",
			"move",
			"copy",
			"compress",
			"favorite",
			"versions",
			"info",
			"copyId",
			"download",
			"share",
			"publicLink",
			"trash",
			"unshare"
		])
	})

	it("sharedOut nested, directory: same owner set minus unshare (root-only)", () => {
		expect(ids(sharedDirItem(), "sharedOut")).toEqual([
			"rename",
			"move",
			"copy",
			"compress",
			"favorite",
			"info",
			"copyId",
			"download",
			"share",
			"publicLink",
			"trash"
		])
	})

	it("sharedOut nested, file: versions instead of color, otherwise identical", () => {
		expect(ids(sharedFileItem(), "sharedOut")).toEqual([
			"rename",
			"move",
			"copy",
			"compress",
			"favorite",
			"versions",
			"info",
			"copyId",
			"download",
			"share",
			"publicLink",
			"trash"
		])
	})
})

// Download's single unifying ENABLED gate (mirrored in bulkActionBar.logic.ts and the drive
// keymap): present on every decryptable, non-trash item, enabled unconditionally now that the
// service-worker zip path covers every dir/multi selection too. PRESENCE has its own separate
// exclusions — trash (see the trash-variant test above) and undecryptable (below). Both FSA states
// are still exercised here as documentation that isFsaAvailable's value no longer matters.
describe("driveItemActions — download gating (enabled unconditionally, transport-agnostic since the sw zip path)", () => {
	it("is present and enabled for a file, regardless of FSA availability", () => {
		const descriptor = driveItemActions(fileItem(), "drive").find(d => d.id === "download")

		expect(descriptor).toMatchObject({ run: "direct", icon: DownloadIcon })
	})

	it("is present and enabled for a directory on a non-FSA browser (isFsaAvailable false) — the sw zip route covers it", () => {
		isFsaAvailableMock.mockReturnValue(false)
		const descriptor = driveItemActions(dirItem(), "drive").find(d => d.id === "download")

		expect(descriptor).toMatchObject({ run: "direct" })
	})

	it("is present and enabled for a directory when isFsaAvailable() is true", () => {
		isFsaAvailableMock.mockReturnValue(true)
		const descriptor = driveItemActions(dirItem(), "drive").find(d => d.id === "download")

		expect(descriptor).toMatchObject({ run: "direct" })
	})

	it("is absent from the trash-reduced menu (mirrors bulk-bar/keymap's own trash exclusion)", () => {
		expect(ids(fileItem(), "trash")).not.toContain("download")
		expect(ids(dirItem(), "trash")).not.toContain("download")
	})

	it("is absent for an undecryptable item regardless of file/directory type", () => {
		const undecryptableFile = narrowItem(mockFile({ meta: { type: "encrypted", data: "ciphertext" } }))
		const undecryptableDir = narrowItem(mockDir({ meta: { type: "encrypted", data: "ciphertext" } }))

		expect(driveItemActions(undecryptableFile, "drive").find(d => d.id === "download")).toBeUndefined()
		expect(driveItemActions(undecryptableDir, "drive").find(d => d.id === "download")).toBeUndefined()
	})
})

// Every descriptor derived from ACTION_DEFS, pinned to its label + icon across the variants that
// surface it: drive dir (rename/move/copy/compress/favorite/color/info/download/share/publicLink/trash), links (copyLink),
// drive file (versions), trash (restore/deletePermanently), sharedOut root (unshare), plus the
// favorited-state toggle. A wrong entry in ACTION_DEFS or a mis-wired builder reference fails here.
describe("driveItemActions — descriptor label/icon facts (ACTION_DEFS drift guard)", () => {
	it("drive variant, directory: each descriptor carries its expected label and icon", () => {
		expect(facts(dirItem(), "drive")).toEqual([
			{ id: "rename", labelKey: "driveActionRename", icon: PencilIcon },
			{ id: "move", labelKey: "driveActionMove", icon: FolderInputIcon },
			{ id: "copy", labelKey: "driveActionCopy", icon: CopyPlusIcon },
			{ id: "compress", labelKey: "driveActionCompress", icon: ArchiveIcon },
			{ id: "favorite", labelKey: "driveActionFavorite", icon: StarIcon },
			{ id: "color", labelKey: "driveActionColor", icon: PaletteIcon },
			{ id: "info", labelKey: "driveActionInfo", icon: InfoIcon },
			{ id: "copyId", labelKey: "driveActionCopyId", icon: HashIcon },
			{ id: "download", labelKey: "driveActionDownload", icon: DownloadIcon },
			{ id: "share", labelKey: "driveActionShare", icon: UsersIcon },
			{ id: "publicLink", labelKey: "driveActionPublicLink", icon: LinkIcon },
			{ id: "trash", labelKey: "driveActionTrash", icon: Trash2Icon }
		])
	})

	it("links variant: the copy-link descriptor carries its expected label and icon", () => {
		expect(facts(dirItem(), "links")).toContainEqual({ id: "copyLink", labelKey: "driveActionCopyLink", icon: CopyIcon })
	})

	it("drive variant, file: the versions descriptor carries its expected label and icon", () => {
		expect(facts(fileItem(), "drive")).toContainEqual({ id: "versions", labelKey: "driveActionVersions", icon: HistoryIcon })
	})

	it("favorited item: favorite toggles to the Unfavorite label and star-off icon", () => {
		expect(facts(dirItem({ favorited: true }), "drive")).toContainEqual({
			id: "favorite",
			labelKey: "driveActionUnfavorite",
			icon: StarOffIcon
		})
	})

	it("trash variant: restore/deletePermanently/info carry their expected labels and icons", () => {
		expect(facts(dirItem(), "trash")).toEqual([
			{ id: "restore", labelKey: "driveActionRestore", icon: RotateCcwIcon },
			{ id: "deletePermanently", labelKey: "driveActionDeletePermanently", icon: Trash2Icon },
			{ id: "info", labelKey: "driveActionInfo", icon: InfoIcon },
			{ id: "copyId", labelKey: "driveActionCopyId", icon: HashIcon }
		])
	})

	it("sharedOut root: the unshare descriptor carries its expected label and icon", () => {
		expect(facts(sharedRootDirItem(), "sharedOut")).toContainEqual({
			id: "unshare",
			labelKey: "driveActionUnshare",
			icon: UserMinusIcon
		})
	})
})

describe("driveItemActions — Open containing directory (search hits only)", () => {
	it("offers it right after Info and Copy ID for a search hit", () => {
		const offered = driveItemActions(fileItem(), "drive", { searchHit: true }).map(descriptor => descriptor.id)

		expect(offered).toContain("openContainingDirectory")
		expect(offered.indexOf("openContainingDirectory")).toBe(offered.indexOf("copyId") + 1)
	})

	it("never offers it outside a search hit", () => {
		expect(ids(fileItem(), "drive")).not.toContain("openContainingDirectory")
		expect(driveItemActions(fileItem(), "drive", { searchHit: false }).map(d => d.id)).not.toContain("openContainingDirectory")
	})

	it("never offers it in the trash variant — search is drive-variant only", () => {
		expect(driveItemActions(fileItem(), "trash", { searchHit: true }).map(d => d.id)).not.toContain("openContainingDirectory")
	})

	it("never offers it for an undecryptable item — its ancestor walk resolves nothing useful", () => {
		const undecryptable = fileItem({ meta: { type: "encrypted", data: "ciphertext" } })

		expect(driveItemActions(undecryptable, "drive", { searchHit: true }).map(d => d.id)).not.toContain("openContainingDirectory")
	})

	it("is offline-gated — its handler awaits the ancestor walk", () => {
		const descriptor = driveItemActions(fileItem(), "drive", { searchHit: true, isOnline: false }).find(
			d => d.id === "openContainingDirectory"
		)

		expect(descriptor?.enabled).toBe(false)
	})
})

describe("driveItemActions — Open (listing rows and tiles only)", () => {
	function openIds(item: DriveItem, variant: DriveVariant): string[] {
		return driveItemActions(item, variant, { open: true }).map(descriptor => descriptor.id)
	}

	it("leads the menu for a navigable directory and a previewable file", () => {
		expect(openIds(dirItem(), "drive")[0]).toBe("open")
		expect(openIds(fileItem(), "drive")[0]).toBe("open")
		expect(openIds(sharedDirItem(), "sharedIn")[0]).toBe("open")
		expect(openIds(sharedRootFileItem(), "sharedIn")[0]).toBe("open")
	})

	it("is absent unless the caller can open the item", () => {
		expect(ids(dirItem(), "drive")).not.toContain("open")
		expect(driveItemActions(fileItem(), "drive", { open: false }).map(d => d.id)).not.toContain("open")
	})

	it("is never offered for a trashed directory, which can't be browsed", () => {
		expect(openIds(dirItem(), "trash")).not.toContain("open")
	})

	it("is offered for a trashed file that still previews", () => {
		expect(openIds(fileItem(), "trash")[0]).toBe("open")
	})

	it("is never offered for a trashed audio file, which never plays", () => {
		const track = fileItem({
			meta: {
				type: "decoded",
				data: { name: "song.mp3", mime: "audio/mpeg", modified: 1_700_000_000_000n, size: 1_024n, key: "key", version: 2 }
			}
		})

		expect(openIds(track, "drive")[0]).toBe("open")
		expect(openIds(track, "trash")).not.toContain("open")
	})

	it("is never offered for a file without a preview", () => {
		const binary = fileItem({
			meta: {
				type: "decoded",
				data: {
					name: "archive.bin",
					mime: "application/octet-stream",
					modified: 1_700_000_000_000n,
					size: 1_024n,
					key: "key",
					version: 2
				}
			}
		})

		expect(canOpenItem(binary, "drive")).toBe(false)
		expect(openIds(binary, "drive")).not.toContain("open")
	})

	it("is never offered for an undecryptable item", () => {
		expect(openIds(dirItem({ meta: { type: "encrypted", data: "ciphertext" } }), "drive")).not.toContain("open")
		expect(openIds(fileItem({ meta: { type: "encrypted", data: "ciphertext" } }), "drive")).not.toContain("open")
	})

	it("uses the folder icon for a directory and the eye for a file, both labelled Open", () => {
		expect(driveItemActions(dirItem(), "drive", { open: true })[0]).toMatchObject({
			labelKey: "driveActionOpen",
			icon: FolderOpenIcon,
			run: "direct"
		})
		expect(driveItemActions(fileItem(), "drive", { open: true })[0]).toMatchObject({
			labelKey: "driveActionOpen",
			icon: EyeIcon,
			run: "direct"
		})
	})
})

describe("driveItemActions — Open as text (a file nothing recognises)", () => {
	function openIds(item: DriveItem, variant: DriveVariant): string[] {
		return driveItemActions(item, variant, { open: true }).map(descriptor => descriptor.id)
	}

	it("takes Open's place for a file of an unknown type within the text size cap", () => {
		expect(openIds(unknownFileItem(), "drive")[0]).toBe("openAsText")
		expect(openIds(unknownFileItem(), "drive")).not.toContain("open")
		expect(openIds(unknownFileItem("data.bin", TEXT_MAX_BYTES), "recents")[0]).toBe("openAsText")
		expect(openIds(unknownFileItem(), "trash")[0]).toBe("openAsText")
	})

	it("is labelled Open as text and opens through the dialog host", () => {
		expect(driveItemActions(unknownFileItem(), "drive", { open: true })[0]).toMatchObject({
			labelKey: "driveActionOpenAsText",
			icon: FileTextIcon,
			run: "dialog",
			dialogKind: "openAsText"
		})
	})

	// Past the text cap it opens in the large text viewer, read in ranges.
	it("is offered for a file over the text size cap too", () => {
		expect(openIds(unknownFileItem("huge.bin", TEXT_MAX_BYTES + 1n), "drive")).toContain("openAsText")
	})

	it("is never offered for a directory, a file of a known type or an undecryptable file", () => {
		expect(openIds(dirItem(), "drive")).not.toContain("openAsText")
		expect(openIds(fileItem(), "drive")).not.toContain("openAsText")
		// A LICENSE reads as text by its name, so it opens normally.
		expect(openIds(unknownFileItem("LICENSE"), "drive")[0]).toBe("open")
		expect(openIds(fileItem({ meta: { type: "encrypted", data: "ciphertext" } }), "drive")).not.toContain("openAsText")
	})

	// The preview overlay's header menu and the sidebar tree pass no `open`; multi-select uses the bulk menu.
	it("is absent unless the caller can open the item", () => {
		expect(driveItemActions(unknownFileItem(), "drive").map(descriptor => descriptor.id)).not.toContain("openAsText")
	})
})

describe("driveItemActions — Compress and Extract", () => {
	const ARCHIVE = (): DriveItem => unknownFileItem("backup.zip")

	it("leads an archive's menu with Extract and puts Compress right after Copy", () => {
		expect(ids(ARCHIVE(), "drive")).toEqual([
			"extract",
			"rename",
			"move",
			"copy",
			"compress",
			"favorite",
			"versions",
			"info",
			"copyId",
			"download",
			"share",
			"publicLink",
			"trash"
		])
	})

	// An archive opens into its browser.
	it("keeps Extract right under Open when the caller can open", () => {
		expect(
			driveItemActions(ARCHIVE(), "drive", { open: true })
				.map(d => d.id)
				.slice(0, 3)
		).toEqual(["open", "extract", "rename"])
	})

	it("recognises archives by their last extension, any case, and never a directory", () => {
		expect(ids(unknownFileItem("site.TAR.GZ"), "drive")[0]).toBe("extract")
		expect(ids(unknownFileItem("dump.zst"), "drive")[0]).toBe("extract")
		expect(ids(unknownFileItem("notes.bin"), "drive")).not.toContain("extract")
		expect(ids(dirItem({ meta: { type: "decoded", data: { name: "old.zip" } } }), "drive")).not.toContain("extract")
	})

	it("offers both on every owned listing and in Shared with me, read actions only there", () => {
		for (const variant of ["recents", "favorites", "links", "sharedOut"] as const) {
			expect(ids(ARCHIVE(), variant)).toEqual(expect.arrayContaining(["extract", "compress"]))
			expect(ids(dirItem(), variant)).toContain("compress")
		}

		expect(ids(ARCHIVE(), "sharedIn")).toEqual(["extract", "info", "copyId", "download", "copy", "compress"])
	})

	it("offers neither in the trash nor for an undecryptable item", () => {
		expect(ids(ARCHIVE(), "trash")).not.toContain("extract")
		expect(ids(ARCHIVE(), "trash")).not.toContain("compress")

		const undecryptable = fileItem({ meta: { type: "encrypted", data: "ciphertext" } })

		expect(ids(undecryptable, "drive")).toEqual(["info", "copyId", "trash"])
	})

	it("opens the options dialogs and carries the shared label and icon facts", () => {
		expect(facts(ARCHIVE(), "drive")).toContainEqual({ id: "extract", labelKey: "driveActionExtract", icon: PackageOpenIcon })
		expect(driveItemActions(ARCHIVE(), "drive").find(d => d.id === "extract")).toMatchObject({ run: "dialog", dialogKind: "extract" })
		expect(driveItemActions(ARCHIVE(), "drive").find(d => d.id === "compress")).toMatchObject({ run: "dialog", dialogKind: "compress" })
	})

	it("disables both offline", () => {
		const gated = driveItemActions(ARCHIVE(), "drive", { isOnline: false })

		expect(gated.filter(d => d.id === "extract" || d.id === "compress").map(d => d.enabled)).toEqual([false, false])
	})
})

describe("separatorBefore (open group rule)", () => {
	function rules(item: DriveItem, variant: DriveVariant, open: boolean): number[] {
		const descriptors = driveItemActions(item, variant, { open })

		return descriptors.flatMap((_, index) => (separatorBefore(descriptors, index) ? [index] : []))
	}

	it("draws one rule after Open, Open as text and Extract together, never inside the group", () => {
		const descriptors = driveItemActions(unknownFileItem("backup.zip"), "drive", { open: true })

		expect(rules(unknownFileItem("backup.zip"), "drive", true)).toEqual([
			2,
			descriptors.findIndex(d => d.id === "info"),
			descriptors.findIndex(d => d.id === "trash")
		])
	})

	it("rules off Extract alone where nothing opens (the preview header)", () => {
		expect(rules(unknownFileItem("backup.zip"), "sharedIn", false)).toEqual([1])
	})

	it("keeps the plain Open rule for other items", () => {
		const descriptors = driveItemActions(fileItem(), "drive", { open: true })

		expect(rules(fileItem(), "drive", true)).toEqual([
			1,
			descriptors.findIndex(d => d.id === "info"),
			descriptors.findIndex(d => d.id === "trash")
		])
	})
})

describe("canWriteIntoItem (the New submenu and a directory row's Paste)", () => {
	it("holds for a decryptable directory wherever the listing can write into it", () => {
		expect(canWriteIntoItem(dirItem(), "drive")).toBe(true)
		expect(canWriteIntoItem(sharedRootDirItem(), "sharedOut")).toBe(true)
	})

	it("never holds for a file, an undecryptable directory, or a listing without writes", () => {
		expect(canWriteIntoItem(fileItem(), "drive")).toBe(false)
		expect(canWriteIntoItem(dirItem({ meta: { type: "encrypted", data: "ciphertext" } }), "drive")).toBe(false)

		for (const variant of ["recents", "favorites", "trash", "links", "sharedIn"] as const) {
			expect(canWriteIntoItem(dirItem(), variant)).toBe(false)
		}
	})
})

describe("offline gating", () => {
	it("leaves every descriptor enabled while online", () => {
		expect(driveItemActions(dirItem(), "drive").filter(descriptor => descriptor.enabled === false)).toEqual([])
	})

	// The gate contract, classified per id rather than mirrored from the implementation's own set: a
	// Record over the whole DriveActionId union, so widening it forces a conscious "gated" (the handler
	// awaits an sdkApi call) or "readOnly" (a dialog rendering local metadata / its own query error
	// state, gating its network sub-actions inside) decision here. The expectation is then checked
	// against what the REAL builders offer, so an entry that claims "gated" but is missing from
	// OFFLINE_GATED_IDS fails rather than shipping ungated.
	const OFFLINE_EXPECTATION: Record<DriveActionId, "gated" | "readOnly"> = {
		// Mirrors the double-click, which isn't gated either: a cached listing or the preview's own error
		// state takes over offline.
		open: "readOnly",
		// The same preview overlay, in its text mode.
		openAsText: "readOnly",
		// Downloads the file first; a stored file is exempt (checked on its own below).
		openInDefaultApp: "gated",
		rename: "gated",
		move: "gated",
		favorite: "gated",
		color: "gated",
		versions: "readOnly",
		info: "readOnly",
		// The uuid is held locally; only the clipboard is written.
		copyId: "readOnly",
		openContainingDirectory: "gated",
		download: "gated",
		// Exports read the file over the network as Download does.
		downloadAs: "gated",
		// Marking downloads the item into the offline store; removing deletes local copies only.
		makeOffline: "gated",
		removeOffline: "readOnly",
		// Only the local play queue changes, as the double-click's handoff does.
		playNext: "readOnly",
		addToQueue: "readOnly",
		// Every pick writes a playlist file; the submenu's trigger greys out.
		addToPlaylist: "gated",
		copy: "gated",
		// Presets and quick extracts start SDK jobs at once; the submenus' triggers grey out.
		compress: "gated",
		extract: "gated",
		publicLink: "gated",
		copyLink: "gated",
		disableLink: "gated",
		share: "gated",
		unshare: "gated",
		trash: "gated",
		restore: "gated",
		deletePermanently: "gated"
	}

	const EMPTY_MARKS: OfflineMarks = { files: new Set(), directories: new Set(), roots: new Set() }
	const VARIANTS: DriveVariant[] = ["drive", "recents", "favorites", "trash", "links", "sharedIn", "sharedOut"]
	const ITEMS: (() => DriveItem)[] = [
		dirItem,
		fileItem,
		sharedRootDirItem,
		sharedRootFileItem,
		sharedDirItem,
		sharedFileItem,
		() => dirItem({ meta: { type: "encrypted", data: "ciphertext" } }),
		() => fileItem({ meta: { type: "encrypted", data: "ciphertext" } }),
		() => unknownFileItem(),
		() => unknownFileItem("backup.zip"),
		() => unknownFileItem("report.docx"),
		() => unknownFileItem("song.mp3")
	]
	const EVERY_DESCRIPTOR = VARIANTS.flatMap(variant =>
		ITEMS.flatMap(item =>
			[true, false].flatMap(searchHit => {
				const each = item()
				// Unmarked (Make available offline), then marked itself (Remove offline copy).
				const marked = { files: new Set<string>(), directories: new Set<string>(), roots: new Set([each.data.uuid]) }

				return [EMPTY_MARKS, marked].flatMap(offline =>
					driveItemActions(each, variant, { searchHit, open: true, isOnline: false, offline, desktop: true })
				)
			})
		)
	)

	it("offers every classified id somewhere, so the table cannot drift away from the builders", () => {
		expect([...new Set(EVERY_DESCRIPTOR.map(descriptor => descriptor.id))].sort()).toEqual(Object.keys(OFFLINE_EXPECTATION).sort())
	})

	it("gates exactly the ids classified as network writes, across every descriptor the real builders offer", () => {
		const misgated = EVERY_DESCRIPTOR.filter(
			descriptor => (OFFLINE_EXPECTATION[descriptor.id] === "gated") !== (descriptor.enabled === false)
		)

		expect([...new Set(misgated.map(descriptor => descriptor.id))]).toEqual([])
	})

	it("gives the offline reason on every gated entry", () => {
		for (const descriptor of EVERY_DESCRIPTOR.filter(each => each.enabled === false)) {
			expect(descriptor.disabledReasonKey).toBe("common:offlineActionDisabled")
		}
	})
})

// Copy-link's dispatch matrix — the item menu's real one-tap behavior, tested at this pure seam
// instead of itemMenu.tsx's onClick (DOM-dependent).
describe("resolveCopyLinkAction", () => {
	function fileLinkStatus(linkUuid = "55555555-5555-5555-5555-555555555555"): DriveItemLinkStatus {
		return {
			type: "file",
			status: {
				linkUuid: linkUuid as UuidStr,
				password: { type: "none" },
				expiration: "never",
				downloadable: true,
				salt: "salt"
			}
		}
	}

	it("no link yet (status null): opens the dialog, never touches the clipboard", async () => {
		const writeClipboard = vi.fn((_url: string) => Promise.resolve())

		const outcome = await resolveCopyLinkAction(fileItem(), null, writeClipboard)

		expect(outcome).toEqual({ action: "openDialog" })
		expect(writeClipboard).not.toHaveBeenCalled()
	})

	it("a link exists and its URL builds: copies the URL to the clipboard", async () => {
		const writeClipboard = vi.fn((_url: string) => Promise.resolve())
		const item = fileItem({
			meta: { type: "decoded", data: { name: "report.pdf", mime: "application/pdf", modified: 1n, size: 1n, key: "abc", version: 2 } }
		})

		const outcome = await resolveCopyLinkAction(item, fileLinkStatus(), writeClipboard)

		expect(outcome).toEqual({ action: "copied" })
		expect(writeClipboard).toHaveBeenCalledTimes(1)
		expect(writeClipboard.mock.calls[0]?.[0]).toContain("55555555-5555-5555-5555-555555555555")
	})

	it("a link exists but its URL can't be built (undecrypted key): opens the dialog instead of copying", async () => {
		const writeClipboard = vi.fn((_url: string) => Promise.resolve())
		const item = fileItem({ meta: { type: "encrypted", data: "ciphertext" } })

		const outcome = await resolveCopyLinkAction(item, fileLinkStatus(), writeClipboard)

		expect(outcome).toEqual({ action: "openDialog" })
		expect(writeClipboard).not.toHaveBeenCalled()
	})

	it("a link exists but the clipboard write rejects: surfaces the rejection, doesn't fall back to the dialog", async () => {
		const clipboardError = new Error("clipboard denied")
		const writeClipboard = vi.fn((_url: string): Promise<void> => Promise.reject(clipboardError))
		const item = fileItem({
			meta: { type: "decoded", data: { name: "report.pdf", mime: "application/pdf", modified: 1n, size: 1n, key: "abc", version: 2 } }
		})

		const outcome = await resolveCopyLinkAction(item, fileLinkStatus(), writeClipboard)

		expect(outcome).toEqual({ action: "clipboardError", error: clipboardError })
	})
})

describe("one item's offline entries on desktop", () => {
	const NONE = { files: new Set<string>(), directories: new Set<string>(), roots: new Set<string>() }

	function offered(item: DriveItem, variant: DriveVariant): DriveActionId[] {
		return driveSelectionActions([item], variant, { isOnline: true, offline: NONE }).map(descriptor => descriptor.id)
	}

	it("every markable arm offers Make available offline", () => {
		expect(offered(fileItem(), "drive")).toContain("makeOffline")
		expect(offered(dirItem(), "drive")).toContain("makeOffline")
		expect(offered(sharedRootFileItem(), "sharedIn")).toContain("makeOffline")
		expect(offered(sharedRootDirItem(), "sharedIn")).toContain("makeOffline")
		expect(offered(sharedDirItem(), "sharedIn")).toContain("makeOffline")
		// Shared by me holds the user's own items, a nested file included.
		expect(offered(sharedFileItem(), "sharedOut")).toContain("makeOffline")
		expect(offered(sharedRootFileItem(), "sharedOut")).toContain("makeOffline")
	})

	it("a file in a shared directory whose listing is not cached, an undecryptable item and a linked embed offer none", () => {
		expect(offered(sharedFileItem(), "sharedIn")).not.toContain("makeOffline")
		expect(offered(fileItem({ meta: { type: "encrypted", data: "ciphertext" } }), "drive")).not.toContain("makeOffline")
		expect(offered(linkedFileItem("a.bin"), "drive")).not.toContain("makeOffline")
	})
})

describe("Open in default app", () => {
	const ownFile = () => fileItem({ stableUUID: "44444444-4444-4444-4444-444444444444" })

	it("a browser gets no Open in default app", () => {
		expect(ids(ownFile(), "drive")).not.toContain("openInDefaultApp")
		// What a browser's callers pass (isDesktopApp() is false there).
		expect(driveItemActions(ownFile(), "drive", { desktop: false }).map(descriptor => descriptor.id)).not.toContain("openInDefaultApp")
	})

	it("a file offers Open in default app in the item menu and the preview menu; offline only a stored one is enabled", () => {
		const menu = driveItemActions(ownFile(), "drive", { open: true, desktop: true })

		expect(menu.map(descriptor => descriptor.id).slice(0, 2)).toEqual(["open", "openInDefaultApp"])
		expect(menu[1]).toMatchObject({ labelKey: "driveActionOpenInDefaultApp", icon: ExternalLinkIcon })
		expect(menu[1]?.enabled).toBeUndefined()
		// The rule after the open group falls after it.
		expect(separatorBefore(menu, 1)).toBe(false)
		expect(separatorBefore(menu, 2)).toBe(true)

		const preview = driveItemActions(ownFile(), "drive", { desktop: true }).filter(
			descriptor => !previewMenuHiddenActionIds().has(descriptor.id)
		)

		expect(preview[0]?.id).toBe("openInDefaultApp")

		const empty: OfflineMarks = { files: new Set(), directories: new Set(), roots: new Set() }
		const stored: OfflineMarks = { files: new Set([ownFile().data.uuid]), directories: new Set(), roots: new Set() }
		const offline = (marks: OfflineMarks) =>
			driveItemActions(ownFile(), "drive", { isOnline: false, offline: marks, desktop: true }).find(
				descriptor => descriptor.id === "openInDefaultApp"
			)

		expect(offline(empty)).toMatchObject({ enabled: false, disabledReasonKey: "common:offlineActionDisabled" })
		expect(offline(stored)?.enabled).toBeUndefined()
	})

	it("is offered for one decryptable file only, never in the trash", () => {
		const offered = (item: DriveItem, variant: DriveVariant) =>
			driveItemActions(item, variant, { desktop: true }).some(descriptor => descriptor.id === "openInDefaultApp")

		expect(offered(fileItem(), "drive")).toBe(true)
		expect(offered(sharedFileItem(), "sharedIn")).toBe(true)
		expect(offered(narrowItem(mockSharedFile({ uuid: "88888888-8888-8888-8888-888888888888" })), "sharedIn")).toBe(true)
		// An id main would refuse is never offered.
		expect(offered(sharedRootFileItem(), "sharedIn")).toBe(false)
		expect(offered(ownFile(), "trash")).toBe(false)
		expect(offered(dirItem(), "drive")).toBe(false)
		expect(offered(fileItem({ meta: { type: "encrypted", data: "ciphertext" } }), "drive")).toBe(false)
		expect(
			driveSelectionActions([ownFile(), fileItem({ uuid: "55555555-5555-5555-5555-555555555555" })], "drive", {
				isOnline: true,
				desktop: true
			}).some(descriptor => descriptor.id === "openInDefaultApp")
		).toBe(false)
	})
})
