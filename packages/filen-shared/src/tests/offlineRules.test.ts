import { expect, test } from "vitest"
import {
	classifyParentLookup,
	filesByNameKey,
	isGoneListingErrorKind,
	isGoneOrTrashed,
	isListingDegraded,
	isSyncableContextTag,
	nameCollisionKey,
	vanishedFileVerdict
} from "@filen/shared/offlineRules"
import { nameCollisionKey as rootNameCollisionKey } from "@filen/shared"

test("Trash parents and missing remotes are gone", () => {
	expect(isGoneOrTrashed(undefined)).toBe(true)
	expect(isGoneOrTrashed({ parent: { tag: "Trash" } })).toBe(true)
	expect(isGoneOrTrashed({ parent: { tag: "Uuid" } })).toBe(false)
})
test("a remote that is neither gone nor trashed narrows to its own type", () => {
	const aliveTag = (remote: { parent: { tag: string }; uuid: string } | undefined): string | null =>
		isGoneOrTrashed(remote) ? null : `${remote.uuid}:${remote.parent.tag}`

	expect(aliveTag({ parent: { tag: "Uuid" }, uuid: "u" })).toBe("u:Uuid")
	expect(aliveTag({ parent: { tag: "Trash" }, uuid: "u" })).toBeNull()
	expect(aliveTag(undefined)).toBeNull()
})
test("only FolderNotFound and WrongPassword make a listing gone", () => {
	expect(isGoneListingErrorKind("FolderNotFound")).toBe(true)
	expect(isGoneListingErrorKind("WrongPassword")).toBe(true)
	expect(isGoneListingErrorKind("Reqwest")).toBe(false)
	expect(isGoneListingErrorKind(undefined)).toBe(false)
})
test("scan errors or unreadable files degrade a listing", () => {
	expect(isListingDegraded({ scanErrors: 0, unreadableListedFiles: 0 })).toBe(false)
	expect(isListingDegraded({ scanErrors: 1, unreadableListedFiles: 0 })).toBe(true)
	expect(isListingDegraded({ scanErrors: 0, unreadableListedFiles: 1 })).toBe(true)
})
test("linked contexts are not syncable", () => {
	expect(isSyncableContextTag("Linked")).toBe(false)
	expect(isSyncableContextTag("Normal")).toBe(true)
	expect(isSyncableContextTag("Shared")).toBe(true)
})
test("parent lookups: the account root is alive, a trashed parent contains, a missing parent is unresolvable", () => {
	expect(classifyParentLookup(undefined, true)).toBe("alive")
	expect(classifyParentLookup({ parent: { tag: "Trash" } }, true)).toBe("alive")
	expect(classifyParentLookup({ parent: { tag: "Trash" } }, false)).toBe("trashContained")
	expect(classifyParentLookup(undefined, false)).toBe("unresolvable")
	expect(classifyParentLookup({ parent: { tag: "Uuid" } }, false)).toBe("alive")
})
test("files are keyed by NFC lowercase name, undecryptable ones left out, values kept as given", () => {
	const a = { id: "a", n: "Cafe\u0301.txt" }
	const map = filesByNameKey([a, { id: "b", n: null }], f => f.n)
	expect(map.get("café.txt")).toBe(a)
	expect(map.size).toBe(1)
})
test("the name key is the same binding as the root export", () => {
	expect(nameCollisionKey).toBe(rootNameCollisionKey)
})
const opts = { followable: true, degraded: false }
test("a vanished file with the same name key under another uuid is adopted", () => {
	const byName = filesByNameKey([{ uuid: "new", name: "REPORT.pdf" }], f => f.name)
	expect(vanishedFileVerdict({ uuid: "old", name: "report.pdf" }, byName, f => f.uuid, opts)).toEqual({
		kind: "adopt",
		match: { uuid: "new", name: "REPORT.pdf" }
	})
})
test("names are not trimmed: a trailing space is another name", () => {
	const byName = filesByNameKey([{ uuid: "new", name: "a.txt " }], f => f.name)
	expect(vanishedFileVerdict({ uuid: "old", name: "a.txt" }, byName, f => f.uuid, { followable: false, degraded: false })).toEqual({
		kind: "remove"
	})
})
test("without a match, own-drive files are followed by uuid and shared ones removed", () => {
	expect(vanishedFileVerdict({ uuid: "old", name: "a" }, new Map(), f => f, opts)).toEqual({ kind: "followByUuid" })
	expect(vanishedFileVerdict({ uuid: "old", name: null }, new Map(), f => f, { followable: false, degraded: false })).toEqual({
		kind: "remove"
	})
})
test("a degraded listing keeps an unmatched vanished file", () => {
	expect(vanishedFileVerdict({ uuid: "old", name: "a" }, new Map(), f => f, { followable: false, degraded: true })).toEqual({
		kind: "keep"
	})
})
test("a match under the same uuid is no adoption", () => {
	const byName = filesByNameKey([{ uuid: "old", name: "a" }], f => f.name)
	expect(vanishedFileVerdict({ uuid: "old", name: "a" }, byName, f => f.uuid, opts)).toEqual({ kind: "followByUuid" })
	expect(vanishedFileVerdict({ uuid: "old", name: "a" }, byName, f => f.uuid, { followable: false, degraded: true })).toEqual({
		kind: "keep"
	})
})
test("a degraded listing still adopts a match", () => {
	const byName = filesByNameKey([{ uuid: "new", name: "a" }], f => f.name)
	expect(vanishedFileVerdict({ uuid: "old", name: "a" }, byName, f => f.uuid, { followable: false, degraded: true })).toEqual({
		kind: "adopt",
		match: { uuid: "new", name: "a" }
	})
})
