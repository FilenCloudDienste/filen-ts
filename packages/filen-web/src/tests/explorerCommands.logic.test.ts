import { describe, expect, it, vi } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import type { Dir, File } from "@filen/sdk-rs"
import type { DesktopExplorerCommand } from "@filen/shared/desktop"

// The real sdk client module imports a Vite `?worker`, unresolvable under node vitest; every case injects its own deps.
vi.mock("@/lib/sdk/client", () => ({ sdkApi: {} }))
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))

import { resolveExplorerCommand } from "@/features/desktop/lib/explorerCommands.logic"
import type { EventItemLookupDeps } from "@/features/settings/lib/eventItemActions"
import { testUuid } from "@/tests/support/uuid"

const DOCS = testUuid("docs")
const STABLE = testUuid("stable")
const OLD = testUuid("old")
const HEAD = testUuid("head")
const DIR = testUuid("dir")

function rawFile(overrides: Partial<File> = {}): File {
	return {
		uuid: HEAD,
		stableUUID: STABLE,
		parent: DOCS,
		size: 1n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 0n,
		chunks: 1n,
		canMakeThumbnail: false,
		meta: { type: "decoded", data: { name: "a.txt", mime: "text/plain", modified: 0n, size: 1n, key: "k", version: 2 } },
		...overrides
	}
}

function rawDir(overrides: Partial<Dir> = {}): Dir {
	return {
		uuid: DIR,
		parent: DOCS,
		color: "default",
		timestamp: 0n,
		favorited: false,
		meta: { type: "decoded", data: { name: "dir" } },
		...overrides
	}
}

function deps(overrides: Partial<EventItemLookupDeps> = {}): EventItemLookupDeps {
	return {
		getFile: vi.fn(() => Promise.resolve(undefined)),
		getFileByStableUuid: vi.fn(() => Promise.resolve(undefined)),
		getDirectory: vi.fn(() => Promise.resolve(undefined)),
		...overrides
	}
}

const SHARE_FILE: DesktopExplorerCommand = { action: "share", item: { type: "file", uuid: OLD, stableUuid: STABLE } }
const VERSIONS_FILE: DesktopExplorerCommand = { action: "versions", item: { type: "file", uuid: OLD, stableUuid: STABLE } }
const SHARE_DIR: DesktopExplorerCommand = { action: "share", item: { type: "directory", uuid: DIR } }

describe("resolveExplorerCommand", () => {
	it("opens a file's link and version dialogs on its current version, found by its stable id", async () => {
		const d = deps({ getFileByStableUuid: vi.fn(() => Promise.resolve(rawFile())) })

		const link = await resolveExplorerCommand(SHARE_FILE, d)
		const versions = await resolveExplorerCommand(VERSIONS_FILE, d)

		expect(link).toMatchObject({ type: "open", kind: "link", item: { type: "file", data: { uuid: HEAD } } })
		expect(versions).toMatchObject({ type: "open", kind: "versions", item: { type: "file", data: { uuid: HEAD } } })
		expect(d.getFileByStableUuid).toHaveBeenCalledWith(STABLE)
		expect(d.getFile).not.toHaveBeenCalled()
	})

	it("opens a directory's link dialog", async () => {
		const d = deps({ getDirectory: vi.fn(() => Promise.resolve(rawDir())) })

		expect(await resolveExplorerCommand(SHARE_DIR, d)).toMatchObject({
			type: "open",
			kind: "link",
			item: { type: "directory", data: { uuid: DIR } }
		})
		expect(d.getDirectory).toHaveBeenCalledWith(DIR)
	})

	it("is gone for an item the drive no longer holds or holds in the trash", async () => {
		expect(await resolveExplorerCommand(SHARE_FILE, deps())).toEqual({ type: "gone" })
		expect(await resolveExplorerCommand(SHARE_DIR, deps())).toEqual({ type: "gone" })
		expect(
			await resolveExplorerCommand(
				SHARE_FILE,
				deps({ getFileByStableUuid: vi.fn(() => Promise.resolve(rawFile({ parent: "trash" }))) })
			)
		).toEqual({ type: "gone" })
		expect(
			await resolveExplorerCommand(SHARE_DIR, deps({ getDirectory: vi.fn(() => Promise.resolve(rawDir({ parent: "trash" }))) }))
		).toEqual({
			type: "gone"
		})
	})

	it("hands a lookup that failed back as an error", async () => {
		const failure = new Error("offline")

		expect(await resolveExplorerCommand(SHARE_FILE, deps({ getFileByStableUuid: vi.fn(() => Promise.reject(failure)) }))).toEqual({
			type: "error",
			error: failure
		})
	})
})
