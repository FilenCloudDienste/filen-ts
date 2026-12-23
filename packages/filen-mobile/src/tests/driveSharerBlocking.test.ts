import { describe, it, expect, vi } from "vitest"

vi.mock("@/lib/cache", () => ({
	default: {
		directoryUuidToAnySharedDirWithContext: {
			get: (uuid: string) =>
				uuid === "dir-cache" ? { dir: {}, shareInfo: { tag: "Receiver", inner: [{ id: 77n, email: "cache@x.com" }] } } : undefined
		}
	}
}))

import { driveRowKey, getSharerIdentity, isSharerBlocked } from "@/features/drive/driveSharer"
import { deriveBlockedUsers } from "@filen/shared"
import { type DriveItem } from "@/types"

const role = (id: bigint, email: string) => ({ tag: "Receiver", inner: [{ id, email }] }) as never

describe("getSharerIdentity", () => {
	it("reads sharingRole on a shared root file", () => {
		const item = { type: "sharedRootFile", data: { uuid: "f", sharingRole: role(10n, "a@x.com") } } as unknown as DriveItem

		expect(getSharerIdentity(item)).toEqual({ userId: 10n, email: "a@x.com" })
	})

	it("reads sharingRole on a non-root shared dir when present", () => {
		const item = { type: "sharedDirectory", data: { uuid: "d", sharingRole: role(20n, "b@x.com") } } as unknown as DriveItem

		expect(getSharerIdentity(item)).toEqual({ userId: 20n, email: "b@x.com" })
	})

	it("falls back to the shared-dir cache for a non-root dir without sharingRole", () => {
		const item = { type: "sharedDirectory", data: { uuid: "dir-cache" } } as unknown as DriveItem

		expect(getSharerIdentity(item)).toEqual({ userId: 77n, email: "cache@x.com" })
	})

	it("returns null for a normal file", () => {
		const item = { type: "file", data: { uuid: "n" } } as unknown as DriveItem

		expect(getSharerIdentity(item)).toBeNull()
	})
})

describe("driveRowKey", () => {
	const row = (type: string, sharingRole?: unknown) => ({ type, data: { uuid: "u", sharingRole } }) as unknown as DriveItem

	it.each(["sharedRootFile", "sharedRootDirectory"])("tells the rows of a %s shared with several people apart", type => {
		expect(driveRowKey(row(type, role(10n, "a@x.com")))).toBe("u:10")
		expect(driveRowKey(row(type, role(20n, "b@x.com")))).toBe("u:20")
	})

	it("is the uuid when the counterpart is unknown", () => {
		expect(driveRowKey(row("sharedRootFile"))).toBe("u")
	})

	it.each(["file", "directory", "sharedFile", "sharedDirectory"])("is the uuid for a %s", type => {
		expect(driveRowKey(row(type, role(10n, "a@x.com")))).toBe("u")
	})
})

describe("isSharerBlocked", () => {
	const blocked = deriveBlockedUsers([{ userId: 10n, email: "a@x.com" }])

	it("is true when the sharer is blocked", () => {
		const item = { type: "sharedRootFile", data: { uuid: "f", sharingRole: role(10n, "a@x.com") } } as unknown as DriveItem

		expect(isSharerBlocked(item, blocked)).toBe(true)
	})

	it("is false when the sharer is not blocked", () => {
		const item = { type: "sharedRootFile", data: { uuid: "f", sharingRole: role(20n, "b@x.com") } } as unknown as DriveItem

		expect(isSharerBlocked(item, blocked)).toBe(false)
	})

	it("is false when the item has no sharer", () => {
		const item = { type: "file", data: { uuid: "n" } } as unknown as DriveItem

		expect(isSharerBlocked(item, blocked)).toBe(false)
	})
})
