import type * as Napi from "@filen/sdk-rs"
import { describe, expect, test } from "vitest"
import {
	OFFLINE_EVENT_TYPES,
	decodedDirMeta,
	decodedFileMeta,
	driveIdVerdict,
	parentUuidOf,
	touchOf,
	wasmColor
} from "../native/offline/events.ts"

// Mirrors the napi DriveEvent union; a tag added there must be added here (and to OFFLINE_EVENT_TYPES).
const DRIVE_EVENT_TAGS = [
	"FileNew",
	"FileRestore",
	"FileMove",
	"FileTrash",
	"FileArchived",
	"FileArchiveRestored",
	"FileDeletedPermanent",
	"FileMetadataChanged",
	"FolderSubCreated",
	"FolderMove",
	"FolderTrash",
	"FolderRestore",
	"FolderColorChanged",
	"FolderMetadataChanged",
	"FolderDeletedPermanent",
	"ItemFavorite",
	"TrashEmpty",
	"DeleteAll",
	"DeleteVersioned"
] as const satisfies readonly Napi.DriveEvent["tag"][]

// Compile-time check that the list above names every tag of the union.
const everyTag: Exclude<Napi.DriveEvent["tag"], (typeof DRIVE_EVENT_TAGS)[number]> extends never ? true : false = true

const lowerFirst = (value: string): string => value.charAt(0).toLowerCase() + value.slice(1)

const parentUuid = (uuid: string): Napi.ParentUuid => ({ tag: "Uuid", inner: [uuid] })

const fileMeta = (name: string): Napi.FileMeta => ({
	tag: "Decoded",
	inner: [{ name, mime: "text/plain", created: 1_000n, modified: 2_000n, size: 3n, key: "k", version: 2 as Napi.FileEncryptionVersion }]
})

const napiFile = (uuid: string, parent: Napi.ParentUuid, meta: Napi.FileMeta): Napi.File => ({
	uuid,
	stableUuid: `stable-${uuid}`,
	meta,
	parent,
	size: 3n,
	favorited: false,
	region: "r",
	bucket: "b",
	timestamp: 1n,
	chunks: 1n,
	canMakeThumbnail: false
})

const napiDir = (uuid: string, parent: Napi.ParentUuid, meta: Napi.DirMeta): Napi.Dir => ({
	uuid,
	parent,
	color: { tag: "Default" },
	timestamp: 1n,
	favorited: false,
	meta
})

const fileNew = (uuid: string, parent: Napi.ParentUuid, name: string): Napi.DriveEvent => ({
	tag: "FileNew",
	inner: [{ file: napiFile(uuid, parent, fileMeta(name)) }]
})

describe("offline drive events", () => {
	test("every DriveEvent tag is subscribed", () => {
		expect(everyTag).toBe(true)

		for (const tag of DRIVE_EVENT_TAGS) {
			expect(OFFLINE_EVENT_TYPES).toContain(lowerFirst(tag))
		}

		expect(OFFLINE_EVENT_TYPES).toContain("driveMalformed")
		expect(OFFLINE_EVENT_TYPES).toContain("authSuccess")
		expect(OFFLINE_EVENT_TYPES).toContain("reconnecting")
	})

	test("a file event touches its parent before itself and carries its decoded name", () => {
		expect(touchOf(fileNew("f", parentUuid("p"), "A.txt"))).toEqual({ kind: "items", parents: ["p"], uuids: ["f"], newName: "A.txt" })

		const restored = napiFile("f", parentUuid("p"), fileMeta("B.txt"))

		expect(touchOf({ tag: "FileRestore", inner: [{ file: restored }] })).toEqual({
			kind: "items",
			parents: ["p"],
			uuids: ["f"],
			newName: "B.txt"
		})
		expect(touchOf({ tag: "FileMove", inner: [{ file: restored }] })).toEqual({
			kind: "items",
			parents: ["p"],
			uuids: ["f"],
			newName: "B.txt"
		})
	})

	test("an undecryptable new file touches without a name", () => {
		const file = napiFile("f", parentUuid("p"), { tag: "Encrypted", inner: ["x"] })

		expect(touchOf({ tag: "FileNew", inner: [{ file }] })).toEqual({ kind: "items", parents: ["p"], uuids: ["f"], newName: null })
	})

	test("a trash parent is not a touched parent", () => {
		const file = napiFile("f", { tag: "Trash", inner: ["t"] }, fileMeta("A.txt"))

		expect(touchOf({ tag: "FileMove", inner: [{ file }] })).toEqual({ kind: "items", parents: [], uuids: ["f"], newName: "A.txt" })
	})

	test("a restored version touches the current uuid and the restored one", () => {
		const file = napiFile("old", parentUuid("p"), fileMeta("A.txt"))

		expect(touchOf({ tag: "FileArchiveRestored", inner: [{ currentUuid: "cur", file }] })).toEqual({
			kind: "items",
			parents: ["p"],
			uuids: ["cur", "old"],
			newName: "A.txt"
		})
	})

	test("a versioning edit touches both uuids", () => {
		expect(touchOf({ tag: "FileArchived", inner: [{ uuid: "a", stableUuid: "s", newUuid: "b" }] })).toEqual({
			kind: "items",
			parents: [],
			uuids: ["a", "b"],
			newName: null
		})
		expect(touchOf({ tag: "FileTrash", inner: [{ uuid: "a", stableUuid: "s" }] })).toEqual({
			kind: "items",
			parents: [],
			uuids: ["a"],
			newName: null
		})
		expect(touchOf({ tag: "FileDeletedPermanent", inner: [{ uuid: "a", versioned: false }] })).toEqual({
			kind: "items",
			parents: [],
			uuids: ["a"],
			newName: null
		})
	})

	test("directory events touch their parent and themselves", () => {
		const dir = napiDir("d", parentUuid("p"), { tag: "Decoded", inner: [{ name: "D" }] })

		for (const tag of ["FolderSubCreated", "FolderMove", "FolderRestore"] as const) {
			expect(touchOf({ tag, inner: [{ dir }] })).toEqual({ kind: "items", parents: ["p"], uuids: ["d"], newName: null })
		}

		expect(touchOf({ tag: "FolderTrash", inner: [{ parent: "p", uuid: "d" }] })).toEqual({
			kind: "items",
			parents: ["p"],
			uuids: ["d"],
			newName: null
		})
		expect(touchOf({ tag: "FolderDeletedPermanent", inner: [{ uuid: "d" }] })).toEqual({
			kind: "items",
			parents: [],
			uuids: ["d"],
			newName: null
		})
	})

	test("decoded renames and colour changes are applied as metadata", () => {
		expect(touchOf({ tag: "FolderMetadataChanged", inner: [{ uuid: "d", meta: { tag: "Decoded", inner: [{ name: "N" }] } }] })).toEqual(
			{
				kind: "meta",
				uuid: "d",
				patch: { name: "N" }
			}
		)
		expect(
			touchOf({ tag: "FolderMetadataChanged", inner: [{ uuid: "d", meta: { tag: "Decoded", inner: [{ name: "N", created: 5n }] } }] })
		).toEqual({ kind: "meta", uuid: "d", patch: { name: "N", created: 5 } })
		expect(touchOf({ tag: "FileMetadataChanged", inner: [{ uuid: "f", metadata: fileMeta("R.txt") }] })).toEqual({
			kind: "meta",
			uuid: "f",
			patch: { name: "R.txt", mime: "text/plain", lastModified: 2_000, created: 1_000 }
		})
		expect(touchOf({ tag: "FolderColorChanged", inner: [{ uuid: "d", color: { tag: "Blue" } }] })).toEqual({
			kind: "meta",
			uuid: "d",
			patch: { color: "blue" }
		})
	})

	test("an undecryptable rename falls back to a touch", () => {
		expect(touchOf({ tag: "FileMetadataChanged", inner: [{ uuid: "f", metadata: { tag: "Encrypted", inner: ["x"] } }] })).toEqual({
			kind: "items",
			parents: [],
			uuids: ["f"],
			newName: null
		})
		expect(touchOf({ tag: "FolderMetadataChanged", inner: [{ uuid: "d", meta: { tag: "RSAEncrypted", inner: ["x"] } }] })).toEqual({
			kind: "items",
			parents: [],
			uuids: ["d"],
			newName: null
		})
	})

	test("favourites, emptied trash and deleted versions touch nothing; delete-all touches everything", () => {
		const item = {
			tag: "Dir",
			inner: [napiDir("d", parentUuid("p"), { tag: "Decoded", inner: [{ name: "D" }] })]
		} as unknown as Napi.NonRootItem

		expect(touchOf({ tag: "ItemFavorite", inner: [{ item }] })).toEqual({ kind: "none" })
		expect(touchOf({ tag: "TrashEmpty" })).toEqual({ kind: "none" })
		expect(touchOf({ tag: "DeleteVersioned" })).toEqual({ kind: "none" })
		expect(touchOf({ tag: "DeleteAll" })).toEqual({ kind: "all" })
	})

	test("ids: first, next, duplicate, gap", () => {
		expect(driveIdVerdict(null, 5n)).toBe("first")
		expect(driveIdVerdict(5n, 6n)).toBe("next")
		expect(driveIdVerdict(5n, 5n)).toBe("duplicate")
		expect(driveIdVerdict(5n, 8n)).toBe("gap")
		expect(driveIdVerdict(5n, 2n)).toBe("gap")
	})

	test("a redelivered id is a duplicate", () => {
		expect(driveIdVerdict(9_007_199_254_740_993n, 9_007_199_254_740_993n)).toBe("duplicate")
		expect(driveIdVerdict(9_007_199_254_740_993n, 9_007_199_254_740_994n)).toBe("next")
	})

	test("only Decoded metadata names an item", () => {
		const raw = new Uint8Array([1])

		expect(decodedFileMeta(fileMeta("A"))?.name).toBe("A")
		expect(decodedDirMeta({ tag: "Decoded", inner: [{ name: "D" }] })?.name).toBe("D")

		for (const meta of [
			{ tag: "DecryptedUTF8", inner: ["{}"] },
			{ tag: "DecryptedRaw", inner: [raw] },
			{ tag: "Encrypted", inner: ["x"] },
			{ tag: "RSAEncrypted", inner: ["x"] }
		] satisfies (Napi.FileMeta & Napi.DirMeta)[]) {
			expect(decodedFileMeta(meta)).toBeNull()
			expect(decodedDirMeta(meta)).toBeNull()
		}
	})

	test("only a uuid parent is a parent", () => {
		expect(parentUuidOf({ tag: "Uuid", inner: ["p"] })).toBe("p")
		expect(parentUuidOf({ tag: "Trash", inner: ["t"] })).toBeNull()
		expect(parentUuidOf({ tag: "Recents" })).toBeNull()
		expect(parentUuidOf({ tag: "Favorites" })).toBeNull()
		expect(parentUuidOf({ tag: "Links" })).toBeNull()
	})

	test("colours are lowercase tags, a custom colour its value", () => {
		expect(wasmColor({ tag: "Default" })).toBe("default")
		expect(wasmColor({ tag: "Gray" })).toBe("gray")
		expect(wasmColor({ tag: "Custom", inner: ["#AbCdEf"] })).toBe("#AbCdEf")
	})
})
