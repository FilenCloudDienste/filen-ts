import { vi, describe, it, expect, beforeEach } from "vitest"
import { UniffiEnum } from "uniffi-bindgen-react-native"

// The real query client, persister and serializer over rows shaped like the SDK's (enum instances, bigints,
// ArrayBuffers): what TanStack's default sharing can't match. Only the native edges are stubbed.

const { executeBatch } = vi.hoisted(() => ({ executeBatch: vi.fn(async (_commands: unknown[]) => undefined) }))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/constants", async () => await import("@/tests/mocks/constants"))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))
vi.mock("@/lib/auth", () => ({ default: { logout: vi.fn() } }))
vi.mock("@/lib/unlockedForeground", () => ({ isUnlockedForeground: () => true }))
vi.mock("@/lib/reachability", () => ({ default: { requestProbe: vi.fn() } }))
vi.mock("@/lib/connectionTrust", () => ({ default: { markUnverified: vi.fn() } }))
vi.mock("@filen/sdk-rs", () => ({ ErrorKind: {} }))
vi.mock("@/lib/sdkErrors", () => ({
	isNetworkClassError: () => false,
	isTlsVerificationError: () => false,
	unwrapSdkError: () => null
}))
vi.mock("@/lib/sqlite", () => ({
	default: {
		openDb: async () => ({ executeBatch }),
		kvAsync: { removeByPrefixRange: async () => undefined }
	}
}))

import queryClient, { queryClientPersisterKv, queryUpdater } from "@/queries/client"
import { DRIVE_ITEMS_QUERY_KEY, shareDriveRows } from "@/queries/driveRowSharing"
import { serialize, deserialize } from "@/lib/serializer"
import type { DriveItem } from "@/types"

const typeName = Symbol.for("typeName")

// As the generated bindings build them: a class per variant, a type name symbol, a tag and a frozen inner.
function variant(name: string, tag: string) {
	return class extends UniffiEnum {
		public readonly [typeName] = name
		public readonly tag = tag
		public readonly inner?: readonly unknown[]

		public constructor(...inner: unknown[]) {
			super(name, tag)

			if (inner.length > 0) {
				this.inner = Object.freeze(inner)
			}
		}
	}
}

const ParentUuid = variant("ParentUuid", "Uuid")
const Trash = variant("ParentUuid", "Trash")
const FileMeta = variant("FileMeta", "Decoded")
const DirMeta = variant("DirMeta", "Decoded")
const DefaultColor = variant("DirColor", "Default")
const CustomColor = variant("DirColor", "Custom")
const Receiver = variant("SharingRole", "Receiver")

function file(n: number, overrides: Record<string, unknown> = {}, meta: Record<string, unknown> = {}): DriveItem {
	const decryptedMeta = {
		name: `photo-${n}.jpg`,
		mime: "image/jpeg",
		created: undefined,
		modified: BigInt(1_700_000_000_000 + n),
		hash: new Uint8Array([n % 256, 1, 2, 3]).buffer,
		size: 10n,
		key: "key",
		version: 2,
		...meta
	}

	return {
		type: "file",
		data: {
			uuid: `f${n}`,
			stableUuid: undefined,
			parent: new ParentUuid("camera"),
			meta: new FileMeta(decryptedMeta),
			size: 10n,
			favorited: false,
			timestamp: BigInt(n),
			decryptedMeta,
			undecryptable: false,
			...overrides
		}
	} as unknown as DriveItem
}

function directory(uuid: string, color: unknown): DriveItem {
	const decryptedMeta = { name: uuid, created: 1n }

	return {
		type: "directory",
		data: {
			uuid,
			parent: new ParentUuid("root"),
			color,
			meta: new DirMeta(decryptedMeta),
			decryptedMeta,
			size: 0n,
			undecryptable: false
		}
	} as unknown as DriveItem
}

function files(count: number): DriveItem[] {
	return Array.from({ length: count }, (_, i) => file(i))
}

const driveKey = [DRIVE_ITEMS_QUERY_KEY, { path: { type: "drive", uuid: "dir" } }]
const photosKey = [DRIVE_ITEMS_QUERY_KEY, { path: { type: "photos", uuid: "camera" } }]

function rowsOf(key: unknown[]): DriveItem[] {
	return queryClient.getQueryData<DriveItem[]>(key) ?? []
}

async function read(key: unknown[], rows: DriveItem[]): Promise<void> {
	await queryClient.fetchQuery({ queryKey: key, queryFn: async () => rows })
	// The persister stores a finished read from a scheduled notification.
	await new Promise(resolve => setTimeout(resolve, 5))
}

async function writes(): Promise<number> {
	await queryClientPersisterKv.flushNow()

	return executeBatch.mock.calls.flatMap(([commands]) => commands).length
}

beforeEach(async () => {
	await queryClientPersisterKv.flushNow()
	queryClient.clear()
	queryClientPersisterKv.clear()
	executeBatch.mockClear()
})

describe("a re-read of a drive listing", () => {
	it("that returned the same content keeps the listing and writes nothing", async () => {
		await read(driveKey, files(50))

		const held = rowsOf(driveKey)

		expect(await writes()).toBe(1)

		await read(driveKey, files(50))

		expect(rowsOf(driveKey)).toBe(held)
		expect(await writes()).toBe(1)
	})

	it("matches rows restored from the store, whose enums are bare and whose undefined fields are gone", async () => {
		const restored = deserialize<DriveItem[]>(serialize(files(20)))

		queryClient.setQueryData(driveKey, restored)
		await read(driveKey, files(20))

		expect(rowsOf(driveKey)).toBe(restored)
	})

	it("still refreshes the stored stamp once it is a week old", async () => {
		queryUpdater.set(driveKey, files(3), Date.now() - 8 * 86_400_000)
		await new Promise(resolve => setTimeout(resolve, 5))

		const held = rowsOf(driveKey)

		expect(await writes()).toBe(1)

		await read(driveKey, files(3))

		expect(rowsOf(driveKey)).toBe(held)
		expect(await writes()).toBe(2)
	})

	it("replaces only the row that changed", async () => {
		await read(driveKey, files(5))

		const held = rowsOf(driveKey)
		const fresh = files(5)

		fresh[2] = file(2, {}, { name: "renamed.jpg" })
		await read(driveKey, fresh)

		expect(rowsOf(driveKey)).toEqual(fresh)
		expect(rowsOf(driveKey).map((row, i) => row === held[i])).toEqual([true, true, false, true, true])
	})

	it("in another order keeps every row, and the server's order", async () => {
		await read(driveKey, files(5))

		const held = rowsOf(driveKey)

		await read(driveKey, files(5).toReversed())

		expect(rowsOf(driveKey)).not.toBe(held)
		expect(rowsOf(driveKey).map(row => held.indexOf(row))).toEqual([4, 3, 2, 1, 0])
	})
})

// A row's menu offers what the link context allows that only the read caches, and is rebuilt for a new row only.
it("a re-read of a linked listing replaces its rows", async () => {
	const linkedKey = [DRIVE_ITEMS_QUERY_KEY, { path: { type: "linked", uuid: "sub", linked: { uuid: "link" } } }]

	await read(linkedKey, [directory("dir", new DefaultColor())])

	const [held] = rowsOf(linkedKey)

	await read(linkedKey, [directory("dir", new DefaultColor())])

	expect(rowsOf(linkedKey)[0]).not.toBe(held)
	expect(rowsOf(linkedKey)).toEqual([held])
})

describe("the Photos listing, which the SDK's walk returns in a random order", () => {
	it("is unchanged when only the order differs", async () => {
		await read(photosKey, files(50))

		const held = rowsOf(photosKey)

		expect(await writes()).toBe(1)

		await read(photosKey, files(50).toReversed())

		expect(rowsOf(photosKey)).toBe(held)
		expect(await writes()).toBe(1)
	})

	it("is not taken for unchanged when a row was replaced by a repeat of another", async () => {
		await read(photosKey, files(3))
		await read(photosKey, [file(1), file(0), file(1)])

		expect(rowsOf(photosKey).map(row => row.data.uuid)).toEqual(["f1", "f0", "f1"])
	})
})

describe("a local patch", () => {
	it("that removes rows keeps every other row", () => {
		queryUpdater.set(driveKey, files(100))

		const held = rowsOf(driveKey)

		queryUpdater.set(
			driveKey,
			held.filter((_, i) => i !== 0 && i !== 50)
		)

		expect(rowsOf(driveKey)).toHaveLength(98)
		expect(rowsOf(driveKey).every(row => held.includes(row))).toBe(true)
	})

	it("whose echo carries the same row again changes nothing", () => {
		const added = file(9)

		queryUpdater.set(driveKey, [...files(3), added])

		const held = rowsOf(driveKey)

		queryUpdater.set(driveKey, [...held.filter(row => row !== added), file(9)])

		expect(rowsOf(driveKey)).toBe(held)
	})

	it("shows a rename, a favourite, a colour, a new parent and a new hash", () => {
		const cases: [DriveItem, DriveItem][] = [
			[file(1), file(1, {}, { name: "other.jpg" })],
			[file(1), file(1, { favorited: true })],
			[file(1), file(1, { parent: new ParentUuid("elsewhere") })],
			[file(1), file(1, { parent: new Trash("camera") })],
			[file(1), file(1, { stableUuid: "lineage" })],
			[file(1, { stableUuid: "lineage" }), file(1)],
			[file(1), file(1, { timestamp: 2n })],
			[file(1), file(1, {}, { hash: new Uint8Array([1, 1, 2, 4]).buffer })],
			[file(1), file(1, {}, { hash: undefined })],
			[file(1), file(1, { addedLater: 1 })],
			[directory("d", new DefaultColor()), directory("d", new CustomColor("#ff0000"))],
			[directory("d", new CustomColor("#ff0000")), directory("d", new CustomColor("#00ff00"))]
		]

		for (const [before, after] of cases) {
			queryClient.clear()
			queryUpdater.set(driveKey, [file(0), before])
			queryUpdater.set(driveKey, prev => (prev as DriveItem[]).map(row => (row === before ? after : row)))

			expect(rowsOf(driveKey)[1]).toBe(after)
		}
	})

	it("compares binary views by their bytes", () => {
		const row = (...bytes: number[]) => file(1, { thumbnail: new Uint8Array([0, ...bytes]).subarray(1) })
		const held = [row(1, 2, 3)]

		expect(shareDriveRows(held, [row(1, 2, 3)])).toBe(held)
		expect(shareDriveRows(held, [row(1, 2, 4)])).not.toBe(held)
		expect(shareDriveRows(held, [row(1, 2)])).not.toBe(held)
	})

	it("replaces a row holding a value it can't compare", () => {
		const before = file(1, { seen: new Date(0) })
		const after = file(1, { seen: new Date(0) })

		expect(shareDriveRows([before], [after])).toEqual([after])
		expect(shareDriveRows([before], [after])[0]).toBe(after)
	})
})

describe("Shared with others, which lists an item once per receiver", () => {
	const shared = (uuid: string, receiver: string) => file(0, { uuid, sharingRole: new Receiver({ email: receiver }) })

	it("keeps an unchanged listing", () => {
		const held = [shared("x", "a"), shared("x", "b"), shared("y", "a")]

		expect(shareDriveRows(held, [shared("x", "a"), shared("x", "b"), shared("y", "a")])).toBe(held)
	})

	it("never merges or drops the rows of one item", () => {
		const held = [shared("x", "a"), shared("x", "b"), shared("y", "a")]
		const fresh = [shared("y", "a"), shared("x", "b"), shared("x", "c")]
		const next = shareDriveRows(held, fresh)

		expect(next).toEqual(fresh)
		expect(next[0]).toBe(held[2])
	})
})

it("tells its caller which fresh rows it dropped for held ones", () => {
	const held = files(3)
	const fresh = files(3)
	const kept: [DriveItem, DriveItem][] = []

	fresh[1] = file(1, { favorited: true })
	shareDriveRows(held, fresh, { onKept: (row, dropped) => kept.push([row, dropped]) })

	expect(kept.map(([row, dropped]) => [held.indexOf(row), fresh.indexOf(dropped)])).toEqual([
		[0, 0],
		[2, 2]
	])
})
