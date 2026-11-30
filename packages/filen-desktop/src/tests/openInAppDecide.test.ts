import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import {
	type CloudState,
	copyState,
	type CopyAction,
	decideCopy,
	nodeKind,
	readSnapshot,
	unlinkFile,
	WATCH_MS
} from "../main/openInApp/decide.ts"
import type { JournalEntry } from "../main/openInApp/journal.ts"

const UUID = "11111111-1111-4111-8111-111111111111"
const PARENT = { uuid: "33333333-3333-4333-8333-333333333333", ref: { variant: "AnyNormalDir.Root" as const, value: "{}" } }
const CLOUD: Record<CloudState["verdict"], CloudState> = {
	offline: { verdict: "offline" },
	same: { verdict: "same", uuid: UUID, name: "report.docx", parent: PARENT },
	newer: { verdict: "newer", uuid: "44444444-4444-4444-8444-444444444444", name: "report.docx", parent: PARENT },
	fileGone: { verdict: "fileGone" },
	parentGone: { verdict: "parentGone" },
	invalid: { verdict: "invalid" }
}
const YOUNG = WATCH_MS - 1
const OLD = WATCH_MS

type Copy = "unchanged" | "changed" | "deleted"

const TABLE_ROWS: [Copy, CloudState["verdict"], number, CopyAction][] = [
	["deleted", "offline", YOUNG, "drop"],
	["deleted", "same", YOUNG, "drop"],
	["deleted", "newer", YOUNG, "drop"],
	["deleted", "fileGone", YOUNG, "drop"],
	["deleted", "parentGone", YOUNG, "drop"],
	["deleted", "invalid", YOUNG, "drop"],
	["unchanged", "offline", YOUNG, "wait"],
	["unchanged", "offline", OLD, "wait"],
	["unchanged", "same", YOUNG, "watch"],
	["unchanged", "same", OLD, "drop"],
	["unchanged", "newer", YOUNG, "stale"],
	["unchanged", "newer", OLD, "stale"],
	["unchanged", "fileGone", YOUNG, "drop"],
	["unchanged", "parentGone", YOUNG, "drop"],
	["unchanged", "invalid", YOUNG, "ask"],
	["changed", "offline", YOUNG, "wait"],
	["changed", "same", YOUNG, "upload"],
	["changed", "newer", YOUNG, "uploadEditedCopy"],
	["changed", "fileGone", YOUNG, "ask"],
	["changed", "parentGone", YOUNG, "ask"],
	["changed", "invalid", YOUNG, "ask"]
]

function entry(change: Partial<JournalEntry> = {}): JournalEntry {
	return {
		id: "a",
		userId: "1",
		path: "/data/open/a/report.docx",
		sessionId: "session-a",
		uuid: UUID,
		stableUuid: "22222222-2222-4222-8222-222222222222",
		name: "report.docx",
		writable: true,
		openedAt: 0,
		opened: { size: 10, mtimeNs: "1700000000123456789" },
		uploaded: null,
		state: "watching",
		attention: null,
		...change
	}
}

describe("decideCopy", () => {
	test.each(TABLE_ROWS)("%s + %s (age %d) → %s", (copy, cloud, age, action) => {
		expect(decideCopy(copy, CLOUD[cloud], age, false)).toBe(action)
	})

	test("an edit older than 24 h is still uploaded", () => {
		expect(decideCopy("changed", CLOUD.same, OLD * 10, false)).toBe("upload")
		expect(decideCopy("changed", CLOUD.newer, OLD * 10, false)).toBe("uploadEditedCopy")
	})

	test("a changed stale copy uploads as an edited copy", () => {
		expect(decideCopy("changed", CLOUD.same, YOUNG, true)).toBe("uploadEditedCopy")
		expect(decideCopy("changed", CLOUD.newer, OLD, true)).toBe("uploadEditedCopy")
		// It still waits for the network, and a gone file still keeps the edit and asks.
		expect(decideCopy("changed", CLOUD.offline, YOUNG, true)).toBe("wait")
		expect(decideCopy("changed", CLOUD.fileGone, YOUNG, true)).toBe("ask")
		expect(decideCopy("unchanged", CLOUD.newer, YOUNG, true)).toBe("stale")
	})
})

describe("copyState", () => {
	test("copy state compares mtime in nanoseconds and size against the last uploaded snapshot", () => {
		const opened = { size: 10, mtimeNs: "1700000000123456789" }
		const uploaded = { size: 12, mtimeNs: "1700000000999999999" }

		expect(copyState(entry(), opened)).toBe("unchanged")
		// One nanosecond apart: beyond a double's precision at this magnitude.
		expect(copyState(entry(), { size: 10, mtimeNs: "1700000000123456790" })).toBe("changed")
		expect(copyState(entry(), { size: 11, mtimeNs: opened.mtimeNs })).toBe("changed")
		expect(copyState(entry({ uploaded }), uploaded)).toBe("unchanged")
		expect(copyState(entry({ uploaded }), opened)).toBe("changed")
		expect(copyState(entry(), null)).toBe("deleted")
	})
})

describe("readSnapshot", () => {
	let dir = ""

	beforeEach(async () => {
		dir = await mkdtemp(path.join(tmpdir(), "open-snapshot-"))
	})

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true })
	})

	test("a regular file's size and nanosecond mtime", async () => {
		const file = path.join(dir, "report.docx")

		await writeFile(file, "hello")

		const snapshot = await readSnapshot(file)

		expect(snapshot?.size).toBe(5)
		expect(snapshot?.mtimeNs).toMatch(/^[1-9]\d*$/)
	})

	test("a copy that is no longer a regular file counts as deleted", async () => {
		const target = path.join(dir, "target.docx")
		const link = path.join(dir, "link.docx")
		const sub = path.join(dir, "sub")

		await writeFile(target, "hello")
		await symlink(target, link)
		await mkdir(sub)

		expect(await readSnapshot(link)).toBeNull()
		expect(await readSnapshot(sub)).toBeNull()
		expect(await readSnapshot(path.join(dir, "missing.docx"))).toBeNull()
		expect(await readSnapshot(path.join(target, "below"))).toBeNull()
		expect(copyState(entry(), await readSnapshot(link))).toBe("deleted")
	})

	test("nodeKind tells a package directory from nothing; unlinkFile deletes regular files only", async () => {
		const file = path.join(dir, "report.docx")
		const bundle = path.join(dir, "deck.key")

		await writeFile(file, "hello")
		await mkdir(bundle)
		await writeFile(path.join(bundle, "Index.zip"), "edits")

		expect(await nodeKind(file)).toBe("file")
		expect(await nodeKind(bundle)).toBe("other")
		expect(await nodeKind(path.join(dir, "missing"))).toBeNull()

		await expect(unlinkFile(bundle)).rejects.toMatchObject({ code: "EISDIR" })
		expect(await readdir(bundle)).toEqual(["Index.zip"])
		await unlinkFile(file)
		expect(await nodeKind(file)).toBeNull()
		await unlinkFile(file)
	})
})
