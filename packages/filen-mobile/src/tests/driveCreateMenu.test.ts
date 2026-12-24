import { vi, describe, it, expect, beforeEach } from "vitest"

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

// driveCreateMenu imports components/hiddenNameNotice, which reaches driveHiddenItems -> secureStore
// -> expo-secure-store; the stub keeps the module graph loadable, with the preference off by default.
// isHiddenName comes from @filen/shared (see filenShared mock).
const m = vi.hoisted(() => ({ hideHiddenItems: false }))

vi.mock("@/features/drive/driveHiddenItems", () => ({
	readHideHiddenItems: async () => m.hideHiddenItems
}))
vi.mock("@filen/shared", async () => await import("@/tests/mocks/filenShared"))

vi.mock("@/features/copy/copyRunner", () => ({ default: { start: vi.fn() } }))

vi.mock("@filen/sdk-rs", async () => await import("@/tests/mocks/sdkRs"))

vi.mock("@/lib/cache", () => ({
	default: {
		rootUuid: null as string | null,
		directoryUuidToAnyNormalDir: new Map<string, unknown>(),
		uuidToAnyDriveItem: new Map<string, unknown>()
	}
}))

vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))

vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))

vi.mock("@/lib/prompts", () => ({
	default: {
		alert: vi.fn(),
		input: vi.fn()
	}
}))

vi.mock("@/components/ui/fullScreenLoadingModal", () => ({
	runWithLoading: async (fn: () => Promise<unknown>) => {
		try {
			return { success: true, data: await fn() }
		} catch (error) {
			return { success: false, error }
		}
	}
}))

vi.mock("@/features/drive/drive", () => ({
	default: {
		createDirectory: vi.fn()
	}
}))

// clipboardMenu imports nameConflicts, which reaches the drive and account queries -> SQLite.
vi.mock("@/features/drive/nameConflicts", () => ({
	planMove: vi.fn(),
	runPlannedMove: vi.fn()
}))

import {
	getDriveParent,
	canShowDriveCreateMenu,
	buildDriveCreateMenuButtons,
	promptAndCreateDirectory
} from "@/features/drive/components/driveCreateMenu"
import type { UseDriveUpload } from "@/features/drive/hooks/useDriveUpload"
import type { DriveItem } from "@/types"
import type { TFunction } from "i18next"
import cache from "@/lib/cache"
import prompts from "@/lib/prompts"
import alerts from "@/lib/alerts"
import drive from "@/features/drive/drive"
import type { DrivePath } from "@/hooks/useDrivePath"
import type { AnyNormalDir } from "@filen/sdk-rs"

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ROOT_UUID = "11111111-1111-4111-8111-111111111111"
const DIR_UUID = "22222222-2222-4222-8222-222222222222"

const drivePathAt = (uuid: string | null): DrivePath => ({ type: "drive", uuid })

beforeEach(() => {
	vi.clearAllMocks()
	m.hideHiddenItems = false
	cache.rootUuid = null
	cache.directoryUuidToAnyNormalDir.clear()
})

// ---------------------------------------------------------------------------
// getDriveParent — root resolution
// ---------------------------------------------------------------------------

describe("getDriveParent", () => {
	// The index redirect / start-screen href mounts the drive tab at
	// /tabs/drive/<rootUuid>, so at the root the route param IS the root uuid.
	// The root directory is never present in directoryUuidToAnyNormalDir, so this
	// case must short-circuit to AnyNormalDir.Root like the listing query does.
	it("resolves the root parent when the route carries the explicit root uuid", () => {
		cache.rootUuid = ROOT_UUID

		const parent = getDriveParent(drivePathAt(ROOT_UUID)) as { tag: string; inner: { uuid: string }[] } | null

		expect(parent?.tag).toBe("Root")
		expect(parent?.inner[0]?.uuid).toBe(ROOT_UUID)
	})

	it("resolves the root parent when the route has no uuid (native-tab nav)", () => {
		cache.rootUuid = ROOT_UUID

		const parent = getDriveParent(drivePathAt(null)) as { tag: string; inner: { uuid: string }[] } | null

		expect(parent?.tag).toBe("Root")
		expect(parent?.inner[0]?.uuid).toBe(ROOT_UUID)
	})

	it("returns the cached directory for a non-root uuid", () => {
		cache.rootUuid = ROOT_UUID

		const cachedDir = { tag: "Dir" } as unknown as AnyNormalDir

		cache.directoryUuidToAnyNormalDir.set(DIR_UUID, cachedDir)

		expect(getDriveParent(drivePathAt(DIR_UUID))).toBe(cachedDir)
	})

	it("returns null for an uncached non-root uuid", () => {
		cache.rootUuid = ROOT_UUID

		expect(getDriveParent(drivePathAt(DIR_UUID))).toBeNull()
	})

	it("returns null at the root when the root uuid is not cached yet", () => {
		expect(getDriveParent(drivePathAt(null))).toBeNull()
	})
})

// ---------------------------------------------------------------------------
// canShowDriveCreateMenu — the header menu / empty-state CTA gate at the root
// ---------------------------------------------------------------------------

describe("canShowDriveCreateMenu", () => {
	it("shows the create menu at the drive root mounted with the explicit root uuid", () => {
		cache.rootUuid = ROOT_UUID

		const drivePath = drivePathAt(ROOT_UUID)
		const parent = getDriveParent(drivePath)

		expect(
			canShowDriveCreateMenu({
				drivePath,
				parent,
				selectionMode: false
			})
		).toBe(true)
	})

	it.each<[string, Partial<DrivePath>]>([
		["a linked directory", { type: "linked" }],
		["a directory shared with the user", { type: "sharedIn" }],
		["an offline directory", { type: "offline" }],
		["a picker", { type: "drive", selectOptions: {} as DrivePath["selectOptions"] }]
	])("hides the create menu in %s, even with a resolved parent", (_, context) => {
		expect(
			canShowDriveCreateMenu({
				drivePath: { uuid: DIR_UUID, ...context } as DrivePath,
				parent: { tag: "Dir" } as unknown as AnyNormalDir,
				selectionMode: false
			})
		).toBe(false)
	})

	it("hides the create menu while items are selected", () => {
		cache.rootUuid = ROOT_UUID

		const drivePath = drivePathAt(ROOT_UUID)
		const parent = getDriveParent(drivePath)

		expect(
			canShowDriveCreateMenu({
				drivePath,
				parent,
				selectionMode: true
			})
		).toBe(false)
	})
})

// ---------------------------------------------------------------------------
// buildDriveCreateMenuButtons — Paste + Clear clipboard (header and empty-state Add menu)
// ---------------------------------------------------------------------------

describe("buildDriveCreateMenuButtons clipboard entries", () => {
	const t = ((key: string) => key) as unknown as TFunction
	const upload = {} as UseDriveUpload
	const files = [{ type: "file", data: { uuid: "f1", parent: DIR_UUID } } as unknown as DriveItem]

	function ids(drivePath: DrivePath, clipboard: Parameters<typeof buildDriveCreateMenuButtons>[0]["clipboard"]) {
		cache.rootUuid = ROOT_UUID

		return buildDriveCreateMenuButtons({ t, parent: getDriveParent(drivePath), upload, drivePath, clipboard }).map(button => [
			button.id,
			button.disabled === true
		])
	}

	it("adds nothing while the clipboard is empty", () => {
		expect(ids(drivePathAt(null), null)).toEqual([
			["createFolder", false],
			["upload", false]
		])
	})

	it("adds Paste and Clear clipboard after the create actions", () => {
		expect(ids(drivePathAt(null), { mode: "copy", items: files })).toEqual([
			["createFolder", false],
			["upload", false],
			["paste", false],
			["clearClipboard", false]
		])
	})

	it("disables a cut paste outside the drive view", () => {
		const favoritesPath: DrivePath = { type: "favorites", uuid: DIR_UUID }

		cache.directoryUuidToAnyNormalDir.set(DIR_UUID, { tag: "Dir", inner: [{ uuid: "other" }] } as unknown as AnyNormalDir)

		expect(ids(favoritesPath, { mode: "cut", items: files }).find(([id]) => id === "paste")).toEqual(["paste", true])
		expect(ids(favoritesPath, { mode: "copy", items: files }).find(([id]) => id === "paste")).toEqual(["paste", false])
	})
})

// ---------------------------------------------------------------------------
// promptAndCreateDirectory — shared by the create menu and the drive-select toolbar
// ---------------------------------------------------------------------------

describe("promptAndCreateDirectory", () => {
	const t = ((key: string) => key) as unknown as TFunction
	const parent = { tag: "Root", inner: [{ uuid: ROOT_UUID }] } as unknown as AnyNormalDir

	it("creates the trimmed name under the parent", async () => {
		vi.mocked(prompts.input).mockResolvedValueOnce({ cancelled: false, value: "  Docs  " } as never)

		await promptAndCreateDirectory({ parent, t })

		expect(drive.createDirectory).toHaveBeenCalledWith({ name: "Docs", parent })
		expect(alerts.error).not.toHaveBeenCalled()
	})

	it("does nothing when the prompt is cancelled or the name is blank", async () => {
		vi.mocked(prompts.input).mockResolvedValueOnce({ cancelled: true } as never)
		vi.mocked(prompts.input).mockResolvedValueOnce({ cancelled: false, value: "   " } as never)

		await promptAndCreateDirectory({ parent, t })
		await promptAndCreateDirectory({ parent, t })

		expect(drive.createDirectory).not.toHaveBeenCalled()
	})

	it("surfaces a failed create", async () => {
		const error = new Error("boom")

		vi.mocked(prompts.input).mockResolvedValueOnce({ cancelled: false, value: "Docs" } as never)
		vi.mocked(drive.createDirectory).mockRejectedValueOnce(error)

		await promptAndCreateDirectory({ parent, t })

		expect(alerts.error).toHaveBeenCalledWith(error)
	})

	it("says a hidden name won't be listed, unless the caller's listing does not filter", async () => {
		m.hideHiddenItems = true
		vi.mocked(prompts.input).mockResolvedValue({ cancelled: false, value: ".archive" } as never)

		await promptAndCreateDirectory({ parent, t, appliesHere: false })

		expect(alerts.normal).not.toHaveBeenCalled()

		await promptAndCreateDirectory({ parent, t })

		expect(alerts.normal).toHaveBeenCalledExactlyOnceWith("created_item_is_hidden")
	})

	it.each([
		["drive", 1],
		["favorites", 0],
		["links", 0],
		["sharedOut", 0]
	] as const)("from the create menu of a %s directory gives %i hidden-name notices", async (type, notices) => {
		m.hideHiddenItems = true
		vi.mocked(prompts.input).mockResolvedValue({ cancelled: false, value: ".archive" } as never)

		await buildDriveCreateMenuButtons({
			t,
			parent,
			upload: {} as UseDriveUpload,
			drivePath: { type, uuid: DIR_UUID },
			clipboard: null
		})
			.find(button => button.id === "createFolder")
			?.onPress?.()

		expect(drive.createDirectory).toHaveBeenCalledTimes(1)
		expect(alerts.normal).toHaveBeenCalledTimes(notices)
	})
})
