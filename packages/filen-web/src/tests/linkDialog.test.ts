import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Dir, DirPublicLinkRW, File, FilePublicLink, SharedDir, SharedFile, SharingRole } from "@filen/sdk-rs"
import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import type { DriveItemLinkStatus } from "@/features/drive/queries/drive"
import {
	buildLinkUpdate,
	buildPublicLinkUrl,
	readLinkForm,
	resolveLinkHeroInfo,
	resolvePremiumGateState
} from "@/features/drive/components/linkDialog.logic"
import { testUuid } from "@/tests/support/uuid"
import { sharerRole } from "@/tests/fixtures/sdk"

const desktop = vi.hoisted(() => ({ platform: undefined as "darwin" | undefined }))

vi.mock("@/lib/desktop", () => ({ desktopPlatform: () => desktop.platform }))

beforeEach(() => {
	desktop.platform = undefined
})

function mockDirLink(overrides: Partial<DirPublicLinkRW> = {}): DirPublicLinkRW {
	return {
		linkUuid: testUuid("dir-link"),
		linkKey: "dir-link-key",
		linkKeyVersion: 1,
		password: { type: "none" },
		expiration: "never",
		enableDownload: true,
		salt: "dir-salt",
		...overrides
	}
}

function mockFileLink(overrides: Partial<FilePublicLink> = {}): FilePublicLink {
	return {
		linkUuid: testUuid("file-link"),
		password: { type: "none" },
		expiration: "never",
		downloadable: true,
		salt: "file-salt",
		...overrides
	}
}

function dirStatus(overrides: Partial<DirPublicLinkRW> = {}): DriveItemLinkStatus {
	return { type: "directory", status: mockDirLink(overrides) }
}

function fileStatus(overrides: Partial<FilePublicLink> = {}): DriveItemLinkStatus {
	return { type: "file", status: mockFileLink(overrides) }
}

// Local Dir/File fixtures mirror versionsDialog.test.ts / itemMenu.test.ts's own per-file
// convention: a plain Dir/File builder, narrowed into a DriveItem by a separate wrapper.
function mockDir(overrides: Partial<Dir> = {}): Dir {
	return {
		uuid: testUuid("dir-item"),
		parent: testUuid("parent"),
		color: "default",
		timestamp: 1_700_000_000_000n,
		favorited: false,
		meta: { type: "decoded", data: { name: "Documents" } },
		...overrides
	}
}

function mockFile(overrides: Partial<File> = {}): File {
	return {
		uuid: testUuid("file-item"),
		stableUUID: undefined,
		parent: testUuid("parent"),
		size: 1_024n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 1_700_000_000_000n,
		chunks: 1n,
		canMakeThumbnail: true,
		meta: {
			type: "decoded",
			data: { name: "report.pdf", mime: "application/pdf", modified: 1_700_000_000_000n, size: 1_024n, key: "filekey", version: 2 }
		},
		...overrides
	}
}

function dirItem(overrides: Partial<Dir> = {}): DriveItem {
	return narrowItem(mockDir(overrides))
}

function fileItem(overrides: Partial<File> = {}): DriveItem {
	return narrowItem(mockFile(overrides))
}

const SHARER: SharingRole = sharerRole(7, "receiver@filen.io")

// Shared-by-me arms: a root share narrows to sharedRootFile/sharedRootDirectory, a nested one (role
// spread on by the fetcher) to sharedFile/sharedDirectory.
function sharedRootFileItem(): DriveItem {
	return narrowItem({
		uuid: testUuid("shared-file"),
		size: 1_024n,
		region: "de-1",
		bucket: "filen-1",
		chunks: 1n,
		timestamp: 1_700_000_000_000n,
		meta: { type: "decoded", data: { name: "f", mime: "x", modified: 1n, size: 1n, key: "abc", version: 2 } },
		sharingRole: SHARER,
		sharedTag: true,
		canMakeThumbnail: false
	} satisfies SharedFile)
}

function sharedFileItem(): DriveItem {
	return narrowItem({
		...mockFile({ meta: { type: "decoded", data: { name: "f", mime: "x", modified: 1n, size: 1n, key: "abc", version: 2 } } }),
		sharingRole: SHARER
	})
}

function sharedDirItem(): DriveItem {
	return narrowItem({ ...({ inner: mockDir(), sharedTag: true } satisfies SharedDir), sharingRole: SHARER })
}

describe("readLinkForm", () => {
	it("dir link: maps enableDownload -> downloadEnabled", () => {
		expect(readLinkForm(mockDirLink({ enableDownload: true })).downloadEnabled).toBe(true)
		expect(readLinkForm(mockDirLink({ enableDownload: false })).downloadEnabled).toBe(false)
	})

	it("file link: maps downloadable -> downloadEnabled", () => {
		expect(readLinkForm(mockFileLink({ downloadable: true })).downloadEnabled).toBe(true)
		expect(readLinkForm(mockFileLink({ downloadable: false })).downloadEnabled).toBe(false)
	})

	it("passes expiration through unchanged", () => {
		expect(readLinkForm(mockDirLink({ expiration: "7d" })).expiration).toBe("7d")
		expect(readLinkForm(mockFileLink({ expiration: "30d" })).expiration).toBe("30d")
	})

	it("passwordSet is false for {type:'none'}", () => {
		expect(readLinkForm(mockDirLink({ password: { type: "none" } })).passwordSet).toBe(false)
	})

	it("passwordSet is true for a 'known' password", () => {
		expect(readLinkForm(mockFileLink({ password: { type: "known", data: "plaintext" } })).passwordSet).toBe(true)
	})

	it("passwordSet is true for a 'hashed' password (no plaintext available, still counts as set)", () => {
		expect(readLinkForm(mockDirLink({ password: { type: "hashed", data: "hashed-value" } })).passwordSet).toBe(true)
	})
})

describe("buildLinkUpdate — field-name asymmetry", () => {
	it("directory: downloadEnabled edit lands on enableDownload, not downloadable", () => {
		const current = dirStatus({ enableDownload: false })

		const next = buildLinkUpdate(current, { downloadEnabled: true })

		expect(next.type).toBe("directory")
		if (next.type === "directory") {
			expect(next.status.enableDownload).toBe(true)
			expect(next.status).not.toHaveProperty("downloadable")
		}
	})

	it("file: downloadEnabled edit lands on downloadable, not enableDownload", () => {
		const current = fileStatus({ downloadable: false })

		const next = buildLinkUpdate(current, { downloadEnabled: true })

		expect(next.type).toBe("file")
		if (next.type === "file") {
			expect(next.status.downloadable).toBe(true)
			expect(next.status).not.toHaveProperty("enableDownload")
		}
	})

	it("an omitted downloadEnabled edit leaves the current value untouched, per type", () => {
		const dirNext = buildLinkUpdate(dirStatus({ enableDownload: true }), {})
		const fileNext = buildLinkUpdate(fileStatus({ downloadable: false }), {})

		expect(dirNext.type === "directory" && dirNext.status.enableDownload).toBe(true)
		expect(fileNext.type === "file" && fileNext.status.downloadable).toBe(false)
	})
})

describe("buildLinkUpdate — password resolution", () => {
	it("untouched (edits.password omitted) resends the existing PasswordState verbatim, including 'hashed'", () => {
		const hashed = { type: "hashed", data: "existing-hash" } as const
		const current = dirStatus({ password: hashed })

		const next = buildLinkUpdate(current, { expiration: "1d" })

		expect(next.type === "directory" && next.status.password).toBe(hashed)
	})

	it("a new plaintext password resolves to a 'known' PasswordState carrying that plaintext", () => {
		const current = fileStatus({ password: { type: "none" } })

		const next = buildLinkUpdate(current, { password: { kind: "new", plaintext: "hunter2" } })

		if (next.type !== "file") {
			throw new Error("expected a file arm")
		}
		if (next.status.password.type !== "known") {
			throw new Error("expected a known password")
		}
		expect(next.status.password.data).toBe("hunter2")
	})

	it("clearing resolves to {type:'none'}, discarding whatever password existed before", () => {
		const hashed = { type: "hashed", data: "existing-hash" } as const
		const current = fileStatus({ password: hashed })

		const next = buildLinkUpdate(current, { password: { kind: "cleared" } })

		expect(next.type === "file" && next.status.password).toEqual({ type: "none" })
	})
})

// The server sets the expiry anew when the expiration changes and keeps it otherwise.
describe("buildLinkUpdate — reported expiry", () => {
	it.each([
		["directory", dirStatus({ expiration: "1h", expiresAt: 5n })],
		["file", fileStatus({ expiration: "1h", expiresAt: 5n })]
	] as const)("%s: ends with a changed expiration and stays with an unchanged one", (_type, current) => {
		expect(buildLinkUpdate(current, { expiration: "30d" }).status).not.toHaveProperty("expiresAt")
		expect(buildLinkUpdate(current, { expiration: "1h" }).status.expiresAt).toBe(5n)
		expect(buildLinkUpdate(current, { downloadEnabled: false }).status.expiresAt).toBe(5n)
	})
})

describe("buildLinkUpdate — passthrough fields", () => {
	it("directory: linkUuid, linkKey, linkKeyVersion, and salt survive an unrelated edit", () => {
		const current = dirStatus({ linkUuid: testUuid("stable"), linkKey: "stable-key", linkKeyVersion: 3, salt: "stable-salt" })

		const next = buildLinkUpdate(current, { expiration: "6h" })

		expect(next.type === "directory" && next.status.linkUuid).toBe(testUuid("stable"))
		expect(next.type === "directory" && next.status.linkKey).toBe("stable-key")
		expect(next.type === "directory" && next.status.linkKeyVersion).toBe(3)
		expect(next.type === "directory" && next.status.salt).toBe("stable-salt")
	})

	it("directory: an undefined linkKey survives unchanged (genuinely optional, not defaulted)", () => {
		const current = dirStatus({ linkKey: undefined, linkKeyVersion: undefined })

		const next = buildLinkUpdate(current, { expiration: "6h" })

		expect(next.type === "directory" && next.status.linkKey).toBeUndefined()
		expect(next.type === "directory" && next.status.linkKeyVersion).toBeUndefined()
	})

	it("file: linkUuid and salt survive an unrelated edit", () => {
		const current = fileStatus({ linkUuid: testUuid("stable"), salt: "stable-salt" })

		const next = buildLinkUpdate(current, { expiration: "14d" })

		expect(next.type === "file" && next.status.linkUuid).toBe(testUuid("stable"))
		expect(next.type === "file" && next.status.salt).toBe("stable-salt")
	})

	it("expiration passes through unchanged when omitted, updates when supplied", () => {
		const current = dirStatus({ expiration: "never" })

		expect(buildLinkUpdate(current, {}).status.expiration).toBe("never")
		expect(buildLinkUpdate(current, { expiration: "3d" }).status.expiration).toBe("3d")
	})
})

describe("buildPublicLinkUrl", () => {
	it("file: uses the item's own decrypted metadata key (hex-encoded), the NEW /f/ prefix, a literal-# fragment, and the link's uuid", () => {
		const item = fileItem({
			meta: { type: "decoded", data: { name: "f", mime: "x", modified: 1n, size: 1n, key: "abc", version: 2 } }
		})
		const status = fileStatus({ linkUuid: testUuid("link") })

		const url = buildPublicLinkUrl(item, status)

		expect(url).toBe(`https://app.filen.io/f/${testUuid("link")}#616263`)
	})

	it("directory: uses the link's own linkKey (hex-encoded), the NEW /d/ prefix, a literal-# fragment, and the link's uuid", () => {
		const item = dirItem()
		const status = dirStatus({ linkUuid: testUuid("link"), linkKey: "abc" })

		const url = buildPublicLinkUrl(item, status)

		expect(url).toBe(`https://app.filen.io/d/${testUuid("link")}#616263`)
	})

	it("directory: returns null when the link has no linkKey yet", () => {
		const item = dirItem()
		const status = dirStatus({ linkKey: undefined })

		expect(buildPublicLinkUrl(item, status)).toBeNull()
	})

	it("file: returns null when the item is undecryptable (no metadata key available)", () => {
		const item = fileItem({ meta: { type: "encrypted", data: "ciphertext" } })
		const status = fileStatus()

		expect(buildPublicLinkUrl(item, status)).toBeNull()
	})

	it("builds the URL for Shared-by-me files, root and nested, from the item's own metadata key", () => {
		const status = fileStatus({ linkUuid: testUuid("link") })

		for (const item of [sharedRootFileItem(), sharedFileItem()]) {
			expect(item.type).not.toBe("file")
			expect(buildPublicLinkUrl(item, status)).toBe(`https://app.filen.io/f/${testUuid("link")}#616263`)
		}
	})

	it("builds the URL for a Shared-by-me directory from the link's linkKey", () => {
		const item = sharedDirItem()

		expect(item.type).toBe("sharedDirectory")
		expect(buildPublicLinkUrl(item, dirStatus({ linkUuid: testUuid("link"), linkKey: "abc" }))).toBe(
			`https://app.filen.io/d/${testUuid("link")}#616263`
		)
	})

	it("builds against the origin this app is served from in a browser", () => {
		vi.stubGlobal("location", { origin: "https://staging.example.com" })

		expect(buildPublicLinkUrl(dirItem(), dirStatus({ linkUuid: testUuid("link"), linkKey: "abc" }))).toBe(
			`https://staging.example.com/d/${testUuid("link")}#616263`
		)
	})

	it("builds against the web app in the desktop app, whose own origin no recipient can open", () => {
		desktop.platform = "darwin"
		vi.stubGlobal("location", { origin: "filen://app" })

		const item = fileItem({
			meta: { type: "decoded", data: { name: "f", mime: "x", modified: 1n, size: 1n, key: "abc", version: 2 } }
		})

		expect(buildPublicLinkUrl(item, fileStatus({ linkUuid: testUuid("link") }))).toBe(
			`https://app.filen.io/f/${testUuid("link")}#616263`
		)
		expect(buildPublicLinkUrl(dirItem(), dirStatus({ linkUuid: testUuid("link"), linkKey: "abc" }))).toBe(
			`https://app.filen.io/d/${testUuid("link")}#616263`
		)
	})

	it("returns null on an item/status type mismatch rather than reading a field that doesn't exist", () => {
		const item = dirItem()
		const mismatchedStatus = fileStatus()

		expect(buildPublicLinkUrl(item, mismatchedStatus)).toBeNull()
	})
})

describe("resolvePremiumGateState", () => {
	it("is 'loading' when isPro is undefined (the account query hasn't resolved yet)", () => {
		expect(resolvePremiumGateState(undefined, "pending")).toBe("loading")
	})

	it("is 'error' when the account read failed with nothing cached, rather than an endless spinner", () => {
		expect(resolvePremiumGateState(undefined, "error")).toBe("error")
	})

	it("keeps a cached answer through a failed refetch", () => {
		expect(resolvePremiumGateState(true, "error")).toBe("allowed")
		expect(resolvePremiumGateState(false, "error")).toBe("gated")
	})

	it("is 'gated' for a resolved, non-premium account", () => {
		expect(resolvePremiumGateState(false, "success")).toBe("gated")
	})

	it("is 'allowed' for a resolved, premium account", () => {
		expect(resolvePremiumGateState(true, "success")).toBe("allowed")
	})
})

describe("resolveLinkHeroInfo", () => {
	it("directory: type label is driveItemTypeDirectory and there is no size line", () => {
		const item = dirItem({ meta: { type: "decoded", data: { name: "Documents" } } })

		const hero = resolveLinkHeroInfo(item)

		expect(hero.name).toBe("Documents")
		expect(hero.typeLabelKey).toBe("driveItemTypeDirectory")
		expect(hero.sizeLabel).toBeNull()
	})

	it("file: type label is driveItemTypeFile and the size line is the formatted byte size", () => {
		const item = fileItem({
			size: 2048n,
			meta: {
				type: "decoded",
				data: { name: "report.pdf", mime: "application/pdf", modified: 1n, size: 2048n, key: "k", version: 2 }
			}
		})

		const hero = resolveLinkHeroInfo(item)

		expect(hero.name).toBe("report.pdf")
		expect(hero.typeLabelKey).toBe("driveItemTypeFile")
		expect(hero.sizeLabel).not.toBeNull()
	})

	it("falls back to the raw uuid when the name hasn't decrypted", () => {
		const item = dirItem({ uuid: testUuid("undecrypted"), meta: { type: "encrypted", data: "ciphertext" } })

		expect(resolveLinkHeroInfo(item).name).toBe(testUuid("undecrypted"))
	})
})
