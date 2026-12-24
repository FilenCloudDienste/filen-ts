import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

// offlineSync decision-table tests. The offline singleton (storage layer) is fully mocked — these
// tests exercise the orchestrator's DECISIONS (what gets removed/renamed/re-anchored/re-downloaded
// and what merely records an error), not filesystem behavior (covered by offline.test.ts). The
// <OfflineSync /> host component tests live in offlineSyncHost.test.ts.

vi.mock("expo-crypto", async () => await import("@/tests/mocks/expoCrypto"))

vi.mock("@/features/offline/offline", () => ({
	default: {
		listFiles: vi.fn(),
		listDirectories: vi.fn(),
		listBrokenStandaloneUuids: vi.fn(),
		listBrokenTreeUuids: vi.fn(),
		updateIndex: vi.fn(),
		reconcileTree: vi.fn(),
		updateTreeRootMeta: vi.fn(),
		renameStandaloneFile: vi.fn(),
		redownloadStandaloneFile: vi.fn(),
		removeItem: vi.fn(),
		storeFile: vi.fn(),
		getLocalFile: vi.fn(),
		getStandaloneRecordedDiskSize: vi.fn(),
		removeStandaloneDirectory: vi.fn(),
		removeTreeDirectory: vi.fn()
	}
}))

vi.mock("@/features/transfers/transfers", () => ({ default: { scopeSignal: vi.fn() } }))

vi.mock("@/lib/auth", () => ({
	default: {
		getSdkClients: vi.fn()
	}
}))

vi.mock("@/lib/secureStore", () => ({ default: { get: vi.fn() } }))

vi.mock("@react-native-community/netinfo", () => ({ default: { fetch: vi.fn() } }))

vi.mock("@tanstack/react-query", () => ({
	onlineManager: {
		isOnline: vi.fn()
	}
}))

vi.mock("@/lib/cache", () => ({
	default: {
		directoryUuidToAnySharedDirWithContext: new Map()
	}
}))

// Plain functions (NOT vi.fn) so vi.resetAllMocks() in primeDefaults never strips them.
// Test errors carry a `__kind` marker that unwrapSdkError surfaces as the SDK error kind.
vi.mock("@/lib/sdkErrors", () => ({
	unwrapSdkError: (error: unknown) => {
		const kind = (error as { __kind?: string } | null)?.__kind

		return kind
			? {
					kind: () => kind
				}
			: null
	},
	isNetworkClassError: (error: unknown) => isNetworkClassErrorKind((error as { __kind?: string } | null)?.__kind),
	isTlsVerificationError: (error: unknown) => (error as { __kind?: string } | null)?.__kind === "TlsVerification"
}))

vi.mock("@/lib/sdkUnwrap", async () => await import("@/tests/mocks/sdkUnwrapSynthetic"))

vi.mock("@filen/sdk-rs", async () => ({
	...(await import("@/tests/mocks/sdkRs")),
	ErrorKind: {
		FolderNotFound: "FolderNotFound",
		WrongPassword: "WrongPassword",
		Reqwest: "Reqwest"
	}
}))

import { isNetworkClassErrorKind } from "@filen/shared"
import { AppState } from "react-native"
import { OfflineSync, HEAL_BACKOFF_MS } from "@/features/offline/offlineSync"
import reachability from "@/lib/reachability"
import { deserialize, serialize } from "@/lib/serializer"
import { OFFLINE_FILES_DIRECTORY } from "@/lib/storageRoots"
import { AUTO_SYNC_MIN_INTERVAL_MS } from "@/constants"
import offline from "@/features/offline/offline"
import auth from "@/lib/auth"
import transfers from "@/features/transfers/transfers"
import { LEFT_FOREGROUND } from "@/features/transfers/leftForeground"
import secureStore from "@/lib/secureStore"
import NetInfo from "@react-native-community/netinfo"
import { onlineManager } from "@tanstack/react-query"
import useOfflineStore from "@/features/offline/store/useOffline.store"
import { type OfflineParent, type OfflineSyncError } from "@/features/offline/offlineHelpers"
import type { DriveItem } from "@/types"
import { uuidParent, makeTreeItem, makeFileItem, makeNormalParent, makeRemoteDir } from "@/tests/fixtures/offlineSync"
import { fs } from "@/tests/mocks/expoFileSystem"

const ROOT_UUID = "root-uuid"

type MockClient = {
	root: ReturnType<typeof vi.fn>
	getDirOptional: ReturnType<typeof vi.fn>
	getFileOptional: ReturnType<typeof vi.fn>
	getFileByStableUuidOptional: ReturnType<typeof vi.fn>
	listDir: ReturnType<typeof vi.fn>
	listSharedDir: ReturnType<typeof vi.fn>
	listInSharedRoot: ReturnType<typeof vi.fn>
}

const trashParent = {
	tag: "Trash"
} as const

function makeSharedTreeItem(uuid: string, name: string): DriveItem {
	return {
		type: "sharedDirectory",
		data: {
			uuid,
			decryptedMeta: {
				name,
				size: 0n,
				modified: 1000,
				created: 900
			},
			undecryptable: false
		}
	} as unknown as DriveItem
}

function makeSharedParent(uuid: string): OfflineParent {
	return {
		tag: "Shared",
		inner: [
			{
				dir: {
					tag: "Dir",
					inner: [
						{
							inner: {
								uuid
							}
						}
					]
				},
				shareInfo: "Receiver"
			}
		]
	} as unknown as OfflineParent
}

// Remote SDK File shape as getFileOptional / listing files return it (consumed by the unwrapFileMeta stub).
function makeRemoteFile(uuid: string, name: string, parent: unknown, size: bigint = 100n): unknown {
	return {
		uuid,
		parent,
		meta: {
			tag: "Decoded",
			inner: [
				{
					name,
					size
				}
			]
		}
	}
}

function syncErrors() {
	return useOfflineStore.getState().syncErrors
}

let client: MockClient

function primeDefaults(): MockClient {
	vi.resetAllMocks()
	fs.clear()

	const freshClient: MockClient = {
		root: vi.fn(() => ({
			uuid: ROOT_UUID
		})),
		getDirOptional: vi.fn(async () => undefined),
		getFileOptional: vi.fn(async () => undefined),
		getFileByStableUuidOptional: vi.fn(async () => undefined),
		listDir: vi.fn(async () => ({
			dirs: [],
			files: []
		})),
		listSharedDir: vi.fn(async () => ({
			dirs: [],
			files: []
		})),
		listInSharedRoot: vi.fn(async () => ({
			dirs: [],
			files: []
		}))
	}

	vi.mocked(offline.listFiles).mockResolvedValue([])
	vi.mocked(offline.listDirectories).mockResolvedValue({
		files: [],
		directories: []
	})
	vi.mocked(offline.listBrokenStandaloneUuids).mockResolvedValue([])
	vi.mocked(offline.listBrokenTreeUuids).mockResolvedValue([])
	vi.mocked(offline.updateIndex).mockResolvedValue(undefined)
	vi.mocked(offline.reconcileTree).mockResolvedValue([])
	vi.mocked(offline.updateTreeRootMeta).mockResolvedValue(undefined)
	vi.mocked(offline.renameStandaloneFile).mockResolvedValue(undefined)
	vi.mocked(offline.redownloadStandaloneFile).mockResolvedValue(true)
	vi.mocked(offline.removeItem).mockResolvedValue(undefined)
	vi.mocked(offline.storeFile).mockResolvedValue(true)
	vi.mocked(offline.getLocalFile).mockResolvedValue(null)
	vi.mocked(offline.getStandaloneRecordedDiskSize).mockResolvedValue(null)
	vi.mocked(offline.removeStandaloneDirectory).mockResolvedValue(undefined)
	vi.mocked(offline.removeTreeDirectory).mockResolvedValue(undefined)
	vi.mocked(auth.getSdkClients).mockImplementation(
		async () =>
			({
				authedSdkClient: freshClient
			}) as never
	)
	vi.mocked(transfers.scopeSignal).mockReturnValue(new AbortController().signal)
	vi.mocked(secureStore.get).mockResolvedValue(null)
	vi.mocked(NetInfo.fetch).mockResolvedValue({
		type: "wifi"
	} as never)
	vi.mocked(onlineManager.isOnline).mockReturnValue(true)

	useOfflineStore.setState({
		syncing: false,
		syncErrors: []
	})

	return freshClient
}

beforeEach(() => {
	client = primeDefaults()
})

function givenTrees(trees: { item: DriveItem; parent: OfflineParent }[]): void {
	vi.mocked(offline.listDirectories).mockResolvedValue({
		files: [],
		directories: trees
	})
}

function givenFiles(files: { item: DriveItem; parent: OfflineParent }[]): void {
	vi.mocked(offline.listFiles).mockResolvedValue(files)

	for (const file of files) {
		fs.set(standaloneDirectory(file.item.data.uuid), "dir")
	}
}

function standaloneDirectory(uuid: string): string {
	return `${OFFLINE_FILES_DIRECTORY.uri}/${uuid}`
}

async function runManualPass(): Promise<void> {
	await new OfflineSync().sync({
		manual: true
	})
}

// Automatic trigger (app start / foreground / reconnect): no manual flag. A fresh instance has
// lastCompletedAt = 0, so the auto min-interval never blocks the pass here.
async function runAutoPass(): Promise<void> {
	await new OfflineSync().sync()
}

describe("offlineSync — normal trees (own cloud)", () => {
	it("1. alive & unchanged → reconcileTree with stored uuid/parent, no removeItem, no meta update", async () => {
		const parent = makeNormalParent("parent-1")
		const item = makeTreeItem("tree-1", "Tree", "parent-1")

		givenTrees([
			{
				item,
				parent
			}
		])
		client.getDirOptional.mockImplementation(async (uuid: string) =>
			uuid === "tree-1" ? makeRemoteDir("tree-1", "Tree", uuidParent("parent-1")) : undefined
		)

		await runManualPass()

		expect(vi.mocked(offline.reconcileTree)).toHaveBeenCalledTimes(1)

		const reconcileArgs = vi.mocked(offline.reconcileTree).mock.calls[0]?.[0]

		expect(reconcileArgs?.directory.data.uuid).toBe("tree-1")
		expect(reconcileArgs?.parent).toBe(parent)
		expect(reconcileArgs?.skipIndexUpdate).toBe(true)
		expect(vi.mocked(offline.updateTreeRootMeta)).not.toHaveBeenCalled()
		expect(vi.mocked(offline.removeItem)).not.toHaveBeenCalled()
		expect(vi.mocked(offline.updateIndex)).toHaveBeenCalledTimes(1)
		expect(syncErrors()).toEqual([])
	})

	it("2. renamed → updateTreeRootMeta with updated item, then reconcileTree", async () => {
		const parent = makeNormalParent("parent-1")

		givenTrees([
			{
				item: makeTreeItem("tree-1", "Old name", "parent-1"),
				parent
			}
		])
		client.getDirOptional.mockImplementation(async (uuid: string) =>
			uuid === "tree-1" ? makeRemoteDir("tree-1", "New name", uuidParent("parent-1")) : undefined
		)

		await runManualPass()

		expect(vi.mocked(offline.updateTreeRootMeta)).toHaveBeenCalledTimes(1)

		const updateArgs = vi.mocked(offline.updateTreeRootMeta).mock.calls[0]?.[0]

		expect(updateArgs?.uuid).toBe("tree-1")
		expect(updateArgs?.item.data.decryptedMeta?.name).toBe("New name")
		expect(updateArgs?.parent).toBe(parent)

		expect(vi.mocked(offline.reconcileTree)).toHaveBeenCalledTimes(1)
		expect(vi.mocked(offline.reconcileTree).mock.calls[0]?.[0]?.directory.data.decryptedMeta?.name).toBe("New name")

		const updateOrder = vi.mocked(offline.updateTreeRootMeta).mock.invocationCallOrder[0] ?? Infinity
		const reconcileOrder = vi.mocked(offline.reconcileTree).mock.invocationCallOrder[0] ?? -Infinity

		expect(updateOrder).toBeLessThan(reconcileOrder)
		expect(vi.mocked(offline.removeItem)).not.toHaveBeenCalled()
	})

	it("3. moved → parent re-anchored via getDirOptional(parentUuid), updateTreeRootMeta gets the new parent", async () => {
		givenTrees([
			{
				item: makeTreeItem("tree-1", "Tree", "parent-old"),
				parent: makeNormalParent("parent-old")
			}
		])
		client.getDirOptional.mockImplementation(async (uuid: string) => {
			if (uuid === "tree-1") {
				return makeRemoteDir("tree-1", "Tree", uuidParent("parent-new"))
			}

			if (uuid === "parent-new") {
				return makeRemoteDir("parent-new", "New parent", uuidParent(ROOT_UUID))
			}

			return undefined
		})

		await runManualPass()

		expect(client.getDirOptional).toHaveBeenCalledWith("parent-new", expect.anything())
		expect(vi.mocked(offline.updateTreeRootMeta)).toHaveBeenCalledTimes(1)

		const updateArgs = vi.mocked(offline.updateTreeRootMeta).mock.calls[0]?.[0] as unknown as {
			parent: {
				tag: string
				inner: [
					{
						tag: string
						inner: [
							{
								uuid: string
							}
						]
					}
				]
			}
		}

		expect(updateArgs.parent.tag).toBe("Normal")
		expect(updateArgs.parent.inner[0].tag).toBe("Dir")
		expect(updateArgs.parent.inner[0].inner[0].uuid).toBe("parent-new")

		// reconcileTree runs against the re-anchored parent too.
		expect(vi.mocked(offline.reconcileTree).mock.calls[0]?.[0]?.parent).toBe(
			vi.mocked(offline.updateTreeRootMeta).mock.calls[0]?.[0]?.parent
		)
		expect(vi.mocked(offline.removeItem)).not.toHaveBeenCalled()
	})

	it("4. trashed (parent === trash) → removeItem, no reconcile", async () => {
		const item = makeTreeItem("tree-1", "Tree", "parent-1")

		givenTrees([
			{
				item,
				parent: makeNormalParent("parent-1")
			}
		])
		client.getDirOptional.mockImplementation(async (uuid: string) =>
			uuid === "tree-1" ? makeRemoteDir("tree-1", "Tree", trashParent) : undefined
		)

		await runManualPass()

		expect(vi.mocked(offline.removeItem)).toHaveBeenCalledTimes(1)
		expect(vi.mocked(offline.removeItem)).toHaveBeenCalledWith(item)
		expect(vi.mocked(offline.reconcileTree)).not.toHaveBeenCalled()
		expect(vi.mocked(offline.updateTreeRootMeta)).not.toHaveBeenCalled()
	})

	it("5. deleted (getDirOptional → undefined) → removeItem", async () => {
		const item = makeTreeItem("tree-1", "Tree", "parent-1")

		givenTrees([
			{
				item,
				parent: makeNormalParent("parent-1")
			}
		])
		client.getDirOptional.mockResolvedValue(undefined)

		await runManualPass()

		expect(vi.mocked(offline.removeItem)).toHaveBeenCalledTimes(1)
		expect(vi.mocked(offline.removeItem)).toHaveBeenCalledWith(item)
		expect(vi.mocked(offline.reconcileTree)).not.toHaveBeenCalled()
	})

	it("6. lookup network-fails → listing error recorded, NO removeItem, NO reconcile", async () => {
		givenTrees([
			{
				item: makeTreeItem("tree-1", "Tree", "parent-1"),
				parent: makeNormalParent("parent-1")
			}
		])
		client.getDirOptional.mockRejectedValue(new Error("network down"))

		await runManualPass()

		expect(vi.mocked(offline.removeItem)).not.toHaveBeenCalled()
		expect(vi.mocked(offline.reconcileTree)).not.toHaveBeenCalled()
		expect(syncErrors()).toHaveLength(1)
		expect(syncErrors()[0]?.kind).toBe("listing")
		expect(syncErrors()[0]?.itemUuid).toBe("tree-1")
		expect(syncErrors()[0]?.topLevelUuid).toBe("tree-1")
	})

	// One-level trash containment: trashed dirs vanish from listings but getDirOptional keeps
	// resolving their CHILDREN as alive with a normal Uuid parent-tag — only the parent dir's own
	// parent-tag reveals the trash. Without the gate such trees were kept (and reconciled) forever.
	it("6b. alive tree whose CONTAINING directory is trashed → removeItem, no reconcile, no meta update", async () => {
		const item = makeTreeItem("tree-1", "Tree", "parent-1")

		givenTrees([
			{
				item,
				parent: makeNormalParent("parent-1")
			}
		])
		client.getDirOptional.mockImplementation(async (uuid: string) => {
			if (uuid === "tree-1") {
				return makeRemoteDir("tree-1", "Tree", uuidParent("parent-1"))
			}

			if (uuid === "parent-1") {
				// The parent dir itself sits in trash.
				return makeRemoteDir("parent-1", "Parent", trashParent)
			}

			return undefined
		})

		await runManualPass()

		expect(vi.mocked(offline.removeItem)).toHaveBeenCalledTimes(1)
		expect(vi.mocked(offline.removeItem)).toHaveBeenCalledWith(item)
		expect(vi.mocked(offline.reconcileTree)).not.toHaveBeenCalled()
		expect(vi.mocked(offline.updateTreeRootMeta)).not.toHaveBeenCalled()
		expect(syncErrors()).toEqual([])
	})

	it("6c. parent lookup network-fails → listing error, NOTHING removed, no reconcile", async () => {
		givenTrees([
			{
				item: makeTreeItem("tree-1", "Tree", "parent-1"),
				parent: makeNormalParent("parent-1")
			}
		])
		client.getDirOptional.mockImplementation(async (uuid: string) => {
			if (uuid === "tree-1") {
				return makeRemoteDir("tree-1", "Tree", uuidParent("parent-1"))
			}

			if (uuid === "parent-1") {
				throw new Error("network down")
			}

			return undefined
		})

		await runManualPass()

		expect(vi.mocked(offline.removeItem)).not.toHaveBeenCalled()
		expect(vi.mocked(offline.reconcileTree)).not.toHaveBeenCalled()
		expect(syncErrors()).toHaveLength(1)
		expect(syncErrors()[0]?.kind).toBe("listing")
		expect(syncErrors()[0]?.itemUuid).toBe("tree-1")
		expect(syncErrors()[0]?.message).toBe("network down")
	})

	it("6d. account-root-parented tree → NO extra parent lookup (exactly one getDirOptional, for the tree itself)", async () => {
		givenTrees([
			{
				item: makeTreeItem("tree-1", "Tree", ROOT_UUID),
				parent: makeNormalParent(ROOT_UUID)
			}
		])
		client.getDirOptional.mockImplementation(async (uuid: string) =>
			uuid === "tree-1" ? makeRemoteDir("tree-1", "Tree", uuidParent(ROOT_UUID)) : undefined
		)

		await runManualPass()

		// The account root can never be trashed — the gate must not spend a request on it.
		expect(client.getDirOptional).toHaveBeenCalledTimes(1)
		expect(client.getDirOptional).toHaveBeenCalledWith("tree-1", expect.anything())
		expect(vi.mocked(offline.reconcileTree)).toHaveBeenCalledTimes(1)
		expect(vi.mocked(offline.removeItem)).not.toHaveBeenCalled()
		expect(syncErrors()).toEqual([])
	})

	it("6e. two trees sharing a trashed parent → ONE parent lookup (per-pass cache), both removed", async () => {
		givenTrees([
			{
				item: makeTreeItem("tree-1", "Tree one", "parent-shared"),
				parent: makeNormalParent("parent-shared")
			},
			{
				item: makeTreeItem("tree-2", "Tree two", "parent-shared"),
				parent: makeNormalParent("parent-shared")
			}
		])
		client.getDirOptional.mockImplementation(async (uuid: string) => {
			if (uuid === "tree-1") {
				return makeRemoteDir("tree-1", "Tree one", uuidParent("parent-shared"))
			}

			if (uuid === "tree-2") {
				return makeRemoteDir("tree-2", "Tree two", uuidParent("parent-shared"))
			}

			if (uuid === "parent-shared") {
				return makeRemoteDir("parent-shared", "Parent", trashParent)
			}

			return undefined
		})

		await runManualPass()

		expect(vi.mocked(offline.removeItem)).toHaveBeenCalledTimes(2)
		expect(vi.mocked(offline.reconcileTree)).not.toHaveBeenCalled()
		expect(client.getDirOptional.mock.calls.filter(call => call[0] === "parent-shared")).toHaveLength(1)
		expect(syncErrors()).toEqual([])
	})
})

describe("offlineSync — shared trees (listing-based)", () => {
	it("7. present → reconcileTree; absent → removeItem; WrongPassword → removeItem; other failure → listing error + skip", async () => {
		// Present in the shared parent listing → reconcileTree, no removal.
		const sharedParent = makeSharedParent("sparent-1")

		givenTrees([
			{
				item: makeSharedTreeItem("stree-1", "Shared tree"),
				parent: sharedParent
			}
		])
		client.listSharedDir.mockResolvedValue({
			dirs: [makeRemoteDir("stree-1", "Shared tree", uuidParent("sparent-1"))],
			files: []
		})

		await runManualPass()

		expect(vi.mocked(offline.reconcileTree)).toHaveBeenCalledTimes(1)
		expect(vi.mocked(offline.reconcileTree).mock.calls[0]?.[0]?.directory.data.uuid).toBe("stree-1")
		expect(vi.mocked(offline.reconcileTree).mock.calls[0]?.[0]?.parent).toBe(sharedParent)
		expect(vi.mocked(offline.removeItem)).not.toHaveBeenCalled()

		// Absent from a clean listing → removeItem.
		client = primeDefaults()

		const absentItem = makeSharedTreeItem("stree-1", "Shared tree")

		givenTrees([
			{
				item: absentItem,
				parent: makeSharedParent("sparent-1")
			}
		])
		client.listSharedDir.mockResolvedValue({
			dirs: [],
			files: []
		})

		await runManualPass()

		expect(vi.mocked(offline.removeItem)).toHaveBeenCalledWith(absentItem)
		expect(vi.mocked(offline.reconcileTree)).not.toHaveBeenCalled()

		// WrongPassword (share revoked) → removeItem.
		client = primeDefaults()

		const revokedItem = makeSharedTreeItem("stree-1", "Shared tree")

		givenTrees([
			{
				item: revokedItem,
				parent: makeSharedParent("sparent-1")
			}
		])
		client.listSharedDir.mockRejectedValue({
			__kind: "WrongPassword"
		})

		await runManualPass()

		expect(vi.mocked(offline.removeItem)).toHaveBeenCalledWith(revokedItem)
		expect(vi.mocked(offline.reconcileTree)).not.toHaveBeenCalled()

		// Any other listing failure → listing error, NOTHING removed.
		client = primeDefaults()

		givenTrees([
			{
				item: makeSharedTreeItem("stree-1", "Shared tree"),
				parent: makeSharedParent("sparent-1")
			}
		])
		client.listSharedDir.mockRejectedValue(new Error("boom"))

		await runManualPass()

		expect(vi.mocked(offline.removeItem)).not.toHaveBeenCalled()
		expect(vi.mocked(offline.reconcileTree)).not.toHaveBeenCalled()
		expect(syncErrors()).toHaveLength(1)
		expect(syncErrors()[0]?.kind).toBe("listing")
		expect(syncErrors()[0]?.itemUuid).toBe("stree-1")
	})
})

describe("offlineSync — standalone files", () => {
	it("8. renamed remotely → renameStandaloneFile with the updated item", async () => {
		const normalParent = makeNormalParent("parent-1")

		givenFiles([
			{
				item: makeFileItem("file-1", "old.txt"),
				parent: normalParent
			}
		])
		client.listDir.mockResolvedValue({
			dirs: [],
			files: [makeRemoteFile("file-1", "new.txt", uuidParent("parent-1"))]
		})
		// Healthy on disk (size matches) so the heal path stays quiet.
		vi.mocked(offline.getLocalFile).mockResolvedValue({
			size: 100
		} as never)

		await runManualPass()

		expect(vi.mocked(offline.renameStandaloneFile)).toHaveBeenCalledTimes(1)

		const renameArgs = vi.mocked(offline.renameStandaloneFile).mock.calls[0]?.[0]

		expect(renameArgs?.item.data.uuid).toBe("file-1")
		expect(renameArgs?.item.data.decryptedMeta?.name).toBe("new.txt")
		expect(renameArgs?.parent).toBe(normalParent)
		expect(vi.mocked(offline.redownloadStandaloneFile)).not.toHaveBeenCalled()
		expect(vi.mocked(offline.removeItem)).not.toHaveBeenCalled()
	})

	// Covers the deleted-data standalone too: listFiles is meta-keyed, so a standalone whose bytes
	// were deleted (meta intact) is listed here and getLocalFile → null routes it into this heal.
	it("9. missing on disk while remote alive → redownloadStandaloneFile; heal failure → download error, nothing removed", async () => {
		givenFiles([
			{
				item: makeFileItem("file-1", "doc.txt"),
				parent: makeNormalParent("parent-1")
			}
		])
		client.listDir.mockResolvedValue({
			dirs: [],
			files: [makeRemoteFile("file-1", "doc.txt", uuidParent("parent-1"))]
		})
		vi.mocked(offline.getLocalFile).mockResolvedValue(null)

		await runManualPass()

		expect(vi.mocked(offline.redownloadStandaloneFile)).toHaveBeenCalledTimes(1)
		expect(vi.mocked(offline.redownloadStandaloneFile).mock.calls[0]?.[0]?.item.data.uuid).toBe("file-1")
		expect(vi.mocked(offline.removeItem)).not.toHaveBeenCalled()
		expect(syncErrors()).toEqual([])

		// Heal failure → download error recorded, nothing removed.
		client = primeDefaults()
		givenFiles([
			{
				item: makeFileItem("file-1", "doc.txt"),
				parent: makeNormalParent("parent-1")
			}
		])
		client.listDir.mockResolvedValue({
			dirs: [],
			files: [makeRemoteFile("file-1", "doc.txt", uuidParent("parent-1"))]
		})
		vi.mocked(offline.getLocalFile).mockResolvedValue(null)
		vi.mocked(offline.redownloadStandaloneFile).mockRejectedValue(new Error("download failed"))

		await runManualPass()

		expect(vi.mocked(offline.removeItem)).not.toHaveBeenCalled()
		expect(syncErrors()).toHaveLength(1)
		expect(syncErrors()[0]?.kind).toBe("download")
		expect(syncErrors()[0]?.itemUuid).toBe("file-1")
	})

	it("9b. size mismatch on disk counts as missing → redownloadStandaloneFile", async () => {
		givenFiles([
			{
				item: makeFileItem("file-1", "doc.txt"),
				parent: makeNormalParent("parent-1")
			}
		])
		client.listDir.mockResolvedValue({
			dirs: [],
			files: [makeRemoteFile("file-1", "doc.txt", uuidParent("parent-1"), 100n)]
		})
		vi.mocked(offline.getLocalFile).mockResolvedValue({
			size: 42
		} as never)

		await runManualPass()

		expect(vi.mocked(offline.redownloadStandaloneFile)).toHaveBeenCalledTimes(1)
		expect(vi.mocked(offline.removeItem)).not.toHaveBeenCalled()
	})

	// Meta sizes are client-supplied and can drift from the actual remote content. Bytes matching
	// the RECORDED delivered size (FileOrDirectoryOfflineMeta.diskSize) are blessed: re-downloading
	// can only reproduce the same shortfall, so the heal must NOT fire — that loop is exactly what
	// the record exists to break.
	it("9b2. meta-size mismatch matching the recorded delivered size is blessed → no redownload", async () => {
		const normalParent = makeNormalParent("parent-1")

		givenFiles([
			{
				item: makeFileItem("file-1", "doc.txt"),
				parent: normalParent
			}
		])
		client.listDir.mockResolvedValue({
			dirs: [],
			files: [makeRemoteFile("file-1", "doc.txt", uuidParent("parent-1"), 100n)]
		})
		vi.mocked(offline.getLocalFile).mockResolvedValue({
			size: 42
		} as never)
		vi.mocked(offline.getStandaloneRecordedDiskSize).mockResolvedValue(42)

		await runManualPass()

		expect(vi.mocked(offline.getStandaloneRecordedDiskSize)).toHaveBeenCalledWith("file-1")
		expect(vi.mocked(offline.redownloadStandaloneFile)).not.toHaveBeenCalled()
		expect(vi.mocked(offline.removeItem)).not.toHaveBeenCalled()
	})

	// Pass modes: the standalone heal stat is disk verification — THOROUGH (manual)
	// passes only. Tests 9/9b above pin that it runs on manual; this pins that an automatic pass
	// skips it entirely while the listing-driven decisions (rename here) still apply.
	it("9c. AUTOMATIC pass skips the standalone heal stat (no getLocalFile, no redownload for a missing-on-disk file); listing-driven rename still applies", async () => {
		const normalParent = makeNormalParent("parent-1")

		givenFiles([
			{
				item: makeFileItem("file-1", "old.txt"),
				parent: normalParent
			}
		])
		client.listDir.mockResolvedValue({
			dirs: [],
			files: [makeRemoteFile("file-1", "new.txt", uuidParent("parent-1"))]
		})
		// Missing on disk — a thorough pass would heal this (test 9); the automatic pass must not
		// even stat.
		vi.mocked(offline.getLocalFile).mockResolvedValue(null)

		await runAutoPass()

		expect(vi.mocked(offline.getLocalFile)).not.toHaveBeenCalled()
		expect(vi.mocked(offline.redownloadStandaloneFile)).not.toHaveBeenCalled()
		expect(vi.mocked(offline.renameStandaloneFile)).toHaveBeenCalledTimes(1)
		expect(vi.mocked(offline.renameStandaloneFile).mock.calls[0]?.[0]?.item.data.decryptedMeta?.name).toBe("new.txt")
		expect(vi.mocked(offline.removeItem)).not.toHaveBeenCalled()
		expect(syncErrors()).toEqual([])
	})

	it("10. versioned (byName match, different uuid) → storeFile(new) THEN removeItem(old); storeFile failure → old kept + download error", async () => {
		const oldItem = makeFileItem("file-old", "Doc.TXT")
		const order: string[] = []

		givenFiles([
			{
				item: oldItem,
				parent: makeNormalParent("parent-1")
			}
		])
		client.listDir.mockResolvedValue({
			dirs: [],
			// Same name (case-insensitive) under a NEW uuid — a new version of the file.
			files: [makeRemoteFile("file-new", "doc.txt", uuidParent("parent-1"))]
		})
		vi.mocked(offline.storeFile).mockImplementation(async () => {
			order.push("storeFile")

			return true
		})
		vi.mocked(offline.removeItem).mockImplementation(async () => {
			order.push("removeItem")
		})

		await runManualPass()

		expect(order).toEqual(["storeFile", "removeItem"])
		expect(vi.mocked(offline.storeFile).mock.calls[0]?.[0]?.file.data.uuid).toBe("file-new")
		expect(vi.mocked(offline.storeFile).mock.calls[0]?.[0]?.skipIndexUpdate).toBe(true)
		// Background pass — the adoption download must not surface transfer UI progress.
		expect(vi.mocked(offline.removeItem)).toHaveBeenCalledWith(oldItem)
		expect(client.getFileOptional).not.toHaveBeenCalled()

		// storeFile failure → old copy kept (no removeItem), download error recorded.
		client = primeDefaults()
		givenFiles([
			{
				item: makeFileItem("file-old", "doc.txt"),
				parent: makeNormalParent("parent-1")
			}
		])
		client.listDir.mockResolvedValue({
			dirs: [],
			files: [makeRemoteFile("file-new", "doc.txt", uuidParent("parent-1"))]
		})
		vi.mocked(offline.storeFile).mockRejectedValue(new Error("store failed"))

		await runManualPass()

		expect(vi.mocked(offline.removeItem)).not.toHaveBeenCalled()
		expect(syncErrors()).toHaveLength(1)
		expect(syncErrors()[0]?.kind).toBe("download")
		expect(syncErrors()[0]?.itemUuid).toBe("file-old")
	})

	it("10b. version adoption ABORTED (storeFile resolves false) → old copy kept, NO removeItem, NO error", async () => {
		const oldItem = makeFileItem("file-old", "doc.txt")

		givenFiles([
			{
				item: oldItem,
				parent: makeNormalParent("parent-1")
			}
		])
		client.listDir.mockResolvedValue({
			dirs: [],
			files: [makeRemoteFile("file-new", "doc.txt", uuidParent("parent-1"))]
		})
		// storeFile resolves false = download aborted, nothing stored for the new uuid.
		vi.mocked(offline.storeFile).mockResolvedValue(false)

		await runManualPass()

		expect(vi.mocked(offline.storeFile)).toHaveBeenCalledTimes(1)
		expect(vi.mocked(offline.removeItem)).not.toHaveBeenCalled()
		// Abort is not an error — nothing lands in the error surface; the next pass retries.
		expect(syncErrors()).toEqual([])
	})

	it("adopts a new version whose name differs only in Unicode form", async () => {
		const oldItem = makeFileItem("file-old", "Café.txt")
		const order: string[] = []

		givenFiles([
			{
				item: oldItem,
				parent: makeNormalParent("parent-1")
			}
		])
		client.listDir.mockResolvedValue({
			dirs: [],
			files: [makeRemoteFile("file-new", "Café.txt", uuidParent("parent-1"))]
		})
		vi.mocked(offline.storeFile).mockImplementation(async () => {
			order.push("storeFile")

			return true
		})
		vi.mocked(offline.removeItem).mockImplementation(async () => {
			order.push("removeItem")
		})

		await runManualPass()

		expect(order).toEqual(["storeFile", "removeItem"])
		expect(vi.mocked(offline.storeFile).mock.calls[0]?.[0]?.file.data.uuid).toBe("file-new")
		expect(vi.mocked(offline.removeItem)).toHaveBeenCalledWith(oldItem)
		expect(client.getFileOptional).not.toHaveBeenCalled()
	})

	it("keeps a vanished standalone file when its parent listing held an unreadable file", async () => {
		givenFiles([
			{
				item: makeFileItem("file-1", "doc.txt"),
				parent: makeSharedParent("shared-parent")
			}
		])
		client.listSharedDir.mockResolvedValue({
			dirs: [],
			files: [
				{
					uuid: "file-unreadable",
					parent: uuidParent("shared-parent"),
					meta: {
						tag: "Encrypted",
						inner: ["ciphertext"]
					}
				}
			]
		})

		await runManualPass()

		expect(vi.mocked(offline.removeItem)).not.toHaveBeenCalled()
		expect(vi.mocked(offline.storeFile)).not.toHaveBeenCalled()
		expect(client.getFileOptional).not.toHaveBeenCalled()
	})

	it("keeps a vanished own-cloud standalone file without a by-uuid lookup when its parent listing held an unreadable file", async () => {
		givenFiles([
			{
				item: makeFileItem("file-1", "doc.txt"),
				parent: makeNormalParent("parent-1")
			}
		])
		client.listDir.mockResolvedValue({
			dirs: [],
			files: [
				{
					uuid: "file-unreadable",
					parent: uuidParent("parent-1"),
					meta: {
						tag: "Encrypted",
						inner: ["ciphertext"]
					}
				}
			]
		})

		await runManualPass()

		expect(vi.mocked(offline.removeItem)).not.toHaveBeenCalled()
		expect(vi.mocked(offline.storeFile)).not.toHaveBeenCalled()
		expect(vi.mocked(offline.renameStandaloneFile)).not.toHaveBeenCalled()
		expect(client.getFileOptional).not.toHaveBeenCalled()
	})

	it("does not adopt across a trailing space", async () => {
		givenFiles([
			{
				item: makeFileItem("file-old", "a.txt"),
				parent: makeNormalParent("parent-1")
			}
		])
		client.listDir.mockResolvedValue({
			dirs: [],
			files: [makeRemoteFile("file-new", "a.txt ", uuidParent("parent-1"))]
		})

		await runManualPass()

		expect(vi.mocked(offline.storeFile)).not.toHaveBeenCalled()
		expect(client.getFileOptional).toHaveBeenCalledWith("file-old", expect.anything())
	})

	it("11. moved (absent, no name match, getFileOptional → other parent) → renameStandaloneFile re-anchor, NOT removed", async () => {
		givenFiles([
			{
				item: makeFileItem("file-1", "doc.txt"),
				parent: makeNormalParent("parent-1")
			}
		])
		client.listDir.mockResolvedValue({
			dirs: [],
			files: []
		})
		client.getFileOptional.mockImplementation(async (uuid: string) =>
			uuid === "file-1" ? makeRemoteFile("file-1", "doc.txt", uuidParent("parent-other")) : undefined
		)
		client.getDirOptional.mockImplementation(async (uuid: string) =>
			uuid === "parent-other" ? makeRemoteDir("parent-other", "Other", uuidParent(ROOT_UUID)) : undefined
		)

		await runManualPass()

		expect(vi.mocked(offline.removeItem)).not.toHaveBeenCalled()
		expect(vi.mocked(offline.renameStandaloneFile)).toHaveBeenCalledTimes(1)

		const renameArgs = vi.mocked(offline.renameStandaloneFile).mock.calls[0]?.[0] as unknown as {
			item: DriveItem
			parent: {
				tag: string
				inner: [
					{
						tag: string
						inner: [
							{
								uuid: string
							}
						]
					}
				]
			}
		}

		expect(renameArgs.item.data.uuid).toBe("file-1")
		expect(renameArgs.parent.tag).toBe("Normal")
		expect(renameArgs.parent.inner[0].inner[0].uuid).toBe("parent-other")
	})

	// One-level trash containment: a file moved INTO a directory that itself sits in trash
	// must be removed like any trashed item — re-anchoring it to a trash-contained parent would
	// keep the copy (and the re-anchor) forever.
	it("11b. moved standalone whose NEW parent is trash-contained → removeItem, NOT re-anchored", async () => {
		const movedItem = makeFileItem("file-1", "doc.txt")

		givenFiles([
			{
				item: movedItem,
				parent: makeNormalParent("parent-1")
			}
		])
		client.listDir.mockResolvedValue({
			dirs: [],
			files: []
		})
		client.getFileOptional.mockImplementation(async (uuid: string) =>
			uuid === "file-1" ? makeRemoteFile("file-1", "doc.txt", uuidParent("parent-trashed")) : undefined
		)
		client.getDirOptional.mockImplementation(async (uuid: string) =>
			uuid === "parent-trashed" ? makeRemoteDir("parent-trashed", "Trashed dir", trashParent) : undefined
		)

		await runManualPass()

		expect(vi.mocked(offline.removeItem)).toHaveBeenCalledTimes(1)
		expect(vi.mocked(offline.removeItem)).toHaveBeenCalledWith(movedItem)
		expect(vi.mocked(offline.renameStandaloneFile)).not.toHaveBeenCalled()
		expect(syncErrors()).toEqual([])
	})

	it("12. trashed/deleted (getFileOptional → trash parent / undefined) → removeItem", async () => {
		const trashedItem = makeFileItem("file-trashed", "a.txt")
		const deletedItem = makeFileItem("file-deleted", "b.txt")

		givenFiles([
			{
				item: trashedItem,
				parent: makeNormalParent("parent-1")
			},
			{
				item: deletedItem,
				parent: makeNormalParent("parent-1")
			}
		])
		client.listDir.mockResolvedValue({
			dirs: [],
			files: []
		})
		client.getFileOptional.mockImplementation(async (uuid: string) =>
			uuid === "file-trashed" ? makeRemoteFile("file-trashed", "a.txt", trashParent) : undefined
		)

		await runManualPass()

		expect(vi.mocked(offline.removeItem)).toHaveBeenCalledTimes(2)
		expect(vi.mocked(offline.removeItem)).toHaveBeenCalledWith(trashedItem)
		expect(vi.mocked(offline.removeItem)).toHaveBeenCalledWith(deletedItem)
		expect(vi.mocked(offline.renameStandaloneFile)).not.toHaveBeenCalled()
	})

	it("13. in a shared parent and absent → removeItem WITHOUT any getFileOptional call", async () => {
		const sharedRootItem = makeFileItem("file-1", "doc.txt")

		givenFiles([
			{
				item: sharedRootItem,
				parent: "sharedInRoot"
			}
		])
		client.listInSharedRoot.mockResolvedValue({
			dirs: [],
			files: []
		})

		await runManualPass()

		expect(vi.mocked(offline.removeItem)).toHaveBeenCalledWith(sharedRootItem)
		expect(client.getFileOptional).not.toHaveBeenCalled()
	})

	describe("vanished from the shared-with-me root", () => {
		const role = (id: bigint) => ({ tag: "Sharer", inner: [{ email: "sharer@example.com", id }] })

		// A marked file as its meta holds it; `sharer` null: no sharing role in it.
		const marked = (sharer: bigint | null): DriveItem => {
			const item = makeFileItem("file-old", "Invoice.pdf")

			return {
				type: "sharedRootFile",
				data: { ...item.data, ...(sharer === null ? {} : { sharingRole: role(sharer) }) }
			} as unknown as DriveItem
		}

		const passWith = async (item: DriveItem, files: [uuid: string, sharer: bigint][]): Promise<void> => {
			givenFiles([{ item, parent: "sharedInRoot" }])
			client.listInSharedRoot.mockResolvedValue({
				dirs: [],
				files: files.map(([uuid, sharer]) => ({
					...(makeRemoteFile(uuid, "invoice.pdf", undefined) as object),
					sharingRole: role(sharer)
				}))
			})

			await runManualPass()
		}

		it.each<[string, bigint | null, [string, bigint][]]>([
			["its sharer's only file of that name", 1n, [["file-other", 2n], ["file-new", 1n], ["file-third", 3n]]],
			["the only file of that name when its sharer is unknown", null, [["file-new", 1n]]]
		])("adopts %s", async (_what, sharer, files) => {
			const item = marked(sharer)

			await passWith(item, files)

			expect(vi.mocked(offline.storeFile).mock.calls.map(call => call[0].file.data.uuid)).toEqual(["file-new"])
			expect(vi.mocked(offline.removeItem)).toHaveBeenCalledWith(item)
		})

		it.each<[string, bigint | null, [string, bigint][]]>([
			["another sharer's file", 1n, [["file-other", 2n]]],
			["one of two files of its sharer", 1n, [["file-a", 1n], ["file-b", 1n]]],
			["one of two sharers' files when its sharer is unknown", null, [["file-a", 1n], ["file-b", 2n]]]
		])("removes it and does not adopt %s", async (_what, sharer, files) => {
			const item = marked(sharer)

			await passWith(item, files)

			expect(vi.mocked(offline.storeFile)).not.toHaveBeenCalled()
			expect(vi.mocked(offline.removeItem)).toHaveBeenCalledWith(item)
		})
	})

	it("14. parent listing fails (generic) → all that parent's standalones get listing errors, no removals", async () => {
		givenFiles([
			{
				item: makeFileItem("file-1", "a.txt"),
				parent: makeNormalParent("parent-1")
			},
			{
				item: makeFileItem("file-2", "b.txt"),
				parent: makeNormalParent("parent-1")
			}
		])
		client.listDir.mockRejectedValue(new Error("listing exploded"))

		await runManualPass()

		// ONE deduped listing call for the shared parent.
		expect(client.listDir).toHaveBeenCalledTimes(1)
		expect(vi.mocked(offline.removeItem)).not.toHaveBeenCalled()
		expect(client.getFileOptional).not.toHaveBeenCalled()
		expect(syncErrors()).toHaveLength(2)
		expect(syncErrors().every(error => error.kind === "listing")).toBe(true)
		expect(
			syncErrors()
				.map(error => error.itemUuid)
				.sort()
		).toEqual(["file-1", "file-2"])
	})

	it("14b. own-cloud parent GONE but file moved elsewhere → by-uuid fallback re-anchors, NOT removed", async () => {
		givenFiles([
			{
				item: makeFileItem("file-1", "doc.txt"),
				parent: makeNormalParent("parent-gone")
			}
		])
		// The old parent directory itself is gone (FolderNotFound) — but the file was MOVED to
		// another own-cloud directory before that, so it must be re-anchored, not removed.
		client.listDir.mockRejectedValue({
			__kind: "FolderNotFound"
		})
		client.getFileOptional.mockImplementation(async (uuid: string) =>
			uuid === "file-1" ? makeRemoteFile("file-1", "doc.txt", uuidParent("parent-other")) : undefined
		)
		client.getDirOptional.mockImplementation(async (uuid: string) =>
			uuid === "parent-other" ? makeRemoteDir("parent-other", "Other", uuidParent(ROOT_UUID)) : undefined
		)

		await runManualPass()

		expect(vi.mocked(offline.removeItem)).not.toHaveBeenCalled()
		expect(vi.mocked(offline.renameStandaloneFile)).toHaveBeenCalledTimes(1)

		const renameArgs = vi.mocked(offline.renameStandaloneFile).mock.calls[0]?.[0] as unknown as {
			item: DriveItem
			parent: {
				tag: string
				inner: [
					{
						tag: string
						inner: [
							{
								uuid: string
							}
						]
					}
				]
			}
		}

		expect(renameArgs.item.data.uuid).toBe("file-1")
		expect(renameArgs.parent.tag).toBe("Normal")
		expect(renameArgs.parent.inner[0].inner[0].uuid).toBe("parent-other")
		expect(syncErrors()).toEqual([])
	})

	it("14c. own-cloud parent GONE and by-uuid says deleted/trashed → removeItem", async () => {
		const deletedItem = makeFileItem("file-deleted", "a.txt")
		const trashedItem = makeFileItem("file-trashed", "b.txt")

		givenFiles([
			{
				item: deletedItem,
				parent: makeNormalParent("parent-gone")
			},
			{
				item: trashedItem,
				parent: makeNormalParent("parent-gone")
			}
		])
		client.listDir.mockRejectedValue({
			__kind: "FolderNotFound"
		})
		client.getFileOptional.mockImplementation(async (uuid: string) =>
			uuid === "file-trashed" ? makeRemoteFile("file-trashed", "b.txt", trashParent) : undefined
		)

		await runManualPass()

		expect(vi.mocked(offline.removeItem)).toHaveBeenCalledTimes(2)
		expect(vi.mocked(offline.removeItem)).toHaveBeenCalledWith(deletedItem)
		expect(vi.mocked(offline.removeItem)).toHaveBeenCalledWith(trashedItem)
		expect(vi.mocked(offline.renameStandaloneFile)).not.toHaveBeenCalled()
	})

	it("14d. own-cloud parent GONE and by-uuid lookup fails → listing error, nothing removed", async () => {
		givenFiles([
			{
				item: makeFileItem("file-1", "doc.txt"),
				parent: makeNormalParent("parent-gone")
			}
		])
		client.listDir.mockRejectedValue({
			__kind: "FolderNotFound"
		})
		client.getFileOptional.mockRejectedValue(new Error("network down"))

		await runManualPass()

		expect(vi.mocked(offline.removeItem)).not.toHaveBeenCalled()
		expect(syncErrors()).toHaveLength(1)
		expect(syncErrors()[0]?.kind).toBe("listing")
		expect(syncErrors()[0]?.itemUuid).toBe("file-1")
	})

	it("14e. SHARED parent GONE → immediate removeItem, by-uuid fallback never attempted", async () => {
		const sharedItem = makeFileItem("file-1", "doc.txt")

		givenFiles([
			{
				item: sharedItem,
				parent: makeSharedParent("sparent-gone")
			}
		])
		client.listSharedDir.mockRejectedValue({
			__kind: "FolderNotFound"
		})

		await runManualPass()

		expect(vi.mocked(offline.removeItem)).toHaveBeenCalledWith(sharedItem)
		expect(client.getFileOptional).not.toHaveBeenCalled()
	})
})

describe("offlineSync — gates & coalescing", () => {
	it("15. Wi-Fi-only ON + cellular → bails before any listing (manual included)", async () => {
		vi.mocked(secureStore.get).mockResolvedValue(true as never)
		vi.mocked(NetInfo.fetch).mockResolvedValue({
			type: "cellular"
		} as never)

		await runManualPass()

		expect(vi.mocked(offline.listFiles)).not.toHaveBeenCalled()
		expect(vi.mocked(offline.listDirectories)).not.toHaveBeenCalled()
		expect(client.listDir).not.toHaveBeenCalled()
		expect(vi.mocked(offline.updateIndex)).not.toHaveBeenCalled()
	})

	it("16. offline (onlineManager false) → bails", async () => {
		vi.mocked(onlineManager.isOnline).mockReturnValue(false)

		await runManualPass()

		expect(vi.mocked(offline.listFiles)).not.toHaveBeenCalled()
		expect(vi.mocked(offline.updateIndex)).not.toHaveBeenCalled()
	})

	it("17. coalescing: concurrent sync() joins the in-flight pass; auto within 60s no-ops; manual bypasses", async () => {
		let release: () => void = () => undefined
		const gate = new Promise<void>(resolve => {
			release = resolve
		})

		vi.mocked(offline.listFiles).mockImplementation(async () => {
			await gate

			return []
		})

		const sync = new OfflineSync()
		const first = sync.sync({
			manual: true
		})
		const second = sync.sync({
			manual: true
		})

		release()

		await Promise.all([first, second])

		// One runPass for both calls.
		expect(vi.mocked(offline.listFiles)).toHaveBeenCalledTimes(1)

		// Auto sync right after a completed pass no-ops (min interval).
		vi.mocked(offline.listFiles).mockResolvedValue([])

		await sync.sync()

		expect(vi.mocked(offline.listFiles)).toHaveBeenCalledTimes(1)

		// Manual bypasses the interval.
		await sync.sync({
			manual: true
		})

		expect(vi.mocked(offline.listFiles)).toHaveBeenCalledTimes(2)
	})

	// Documented coalescing trade (offlineSync.ts): a manual sync() arriving while
	// an AUTO pass is in flight JOINS that index-only pass — no queued second pass, no mid-flight
	// thorough upgrade. The user's next explicit trigger gets its own thorough pass.
	it("17b. a MANUAL sync joining an in-flight AUTO pass awaits it WITHOUT upgrading it to thorough (one pass, thorough: false)", async () => {
		givenTrees([
			{
				item: makeTreeItem("tree-1", "Tree", "parent-1"),
				parent: makeNormalParent("parent-1")
			}
		])
		client.getDirOptional.mockImplementation(async (uuid: string) =>
			uuid === "tree-1" ? makeRemoteDir("tree-1", "Tree", uuidParent("parent-1")) : undefined
		)

		let release: () => void = () => undefined
		const gate = new Promise<void>(resolve => {
			release = resolve
		})

		vi.mocked(offline.listFiles).mockImplementation(async () => {
			await gate

			return []
		})

		const sync = new OfflineSync()
		const auto = sync.sync()
		const manual = sync.sync({
			manual: true
		})

		// The joiner is parked on the in-flight pass — not resolved early, not starting its own.
		let manualSettled = false
		const manualTracked = manual.then(() => {
			manualSettled = true
		})

		await Promise.resolve()
		await Promise.resolve()
		await Promise.resolve()

		expect(manualSettled).toBe(false)

		release()

		await Promise.all([auto, manualTracked])

		// Exactly ONE pass ran for both callers…
		expect(vi.mocked(offline.listFiles)).toHaveBeenCalledTimes(1)
		expect(vi.mocked(offline.reconcileTree)).toHaveBeenCalledTimes(1)
		// …and the joined pass kept its AUTO mode — no mid-flight thorough upgrade.
		expect(vi.mocked(offline.reconcileTree).mock.calls[0]?.[0]?.thorough).toBe(false)
	})

	// The background task's deadline calls cancelBackground(). A background phase can JOIN a pass the
	// user started, and that pass must survive the deadline.
	describe("cancelBackground()", () => {
		function givenOneTree(): void {
			givenTrees([
				{
					item: makeTreeItem("tree-1", "Tree", "parent-1"),
					parent: makeNormalParent("parent-1")
				}
			])
			client.getDirOptional.mockImplementation(async (uuid: string) =>
				uuid === "tree-1" ? makeRemoteDir("tree-1", "Tree", uuidParent("parent-1")) : undefined
			)
		}

		it("leaves a pass the user started running", async () => {
			givenOneTree()

			const sync = new OfflineSync()

			vi.mocked(offline.listFiles).mockImplementationOnce(async () => {
				sync.cancelBackground()

				return []
			})

			const cancelSpy = vi.spyOn(sync, "cancel")

			await sync.sync({ manual: true })

			expect(cancelSpy).not.toHaveBeenCalled()
			expect(vi.mocked(offline.reconcileTree)).toHaveBeenCalled()
		})

		it("aborts a pass a background caller started", async () => {
			givenOneTree()

			const sync = new OfflineSync()
			const cancelSpy = vi.spyOn(sync, "cancel")

			vi.mocked(offline.listFiles).mockImplementationOnce(async () => {
				sync.cancelBackground()

				return []
			})

			await sync.sync({ background: true })

			expect(cancelSpy).toHaveBeenCalledTimes(1)
		})

		it("does nothing with no pass in flight", () => {
			const sync = new OfflineSync()
			const cancelSpy = vi.spyOn(sync, "cancel")

			sync.cancelBackground()

			expect(cancelSpy).not.toHaveBeenCalled()
		})
	})

	it("17c. cancel() mid-pass: an aborted AUTO pass leaves syncErrors untouched and does NOT stamp completion — the next auto sync runs immediately", async () => {
		givenTrees([
			{
				item: makeTreeItem("tree-1", "Tree", "parent-1"),
				parent: makeNormalParent("parent-1")
			}
		])
		client.getDirOptional.mockImplementation(async (uuid: string) =>
			uuid === "tree-1" ? makeRemoteDir("tree-1", "Tree", uuidParent("parent-1")) : undefined
		)

		// Stale error surface from a previous pass — an aborted pass must NOT replace it.
		const sentinel: OfflineSyncError = {
			id: "sentinel:listing",
			itemUuid: "sentinel",
			topLevelUuid: null,
			name: "sentinel",
			itemType: "file",
			kind: "listing",
			message: "stale",
			timestamp: Date.now()
		}

		useOfflineStore.setState({
			syncErrors: [sentinel]
		})

		const sync = new OfflineSync()

		vi.mocked(offline.listFiles).mockImplementationOnce(async () => {
			sync.cancel()

			return []
		})

		await sync.sync()

		// Aborted mid-pass: per-item work skipped, no index commit, error surface untouched.
		expect(vi.mocked(offline.reconcileTree)).not.toHaveBeenCalled()
		expect(vi.mocked(offline.updateIndex)).not.toHaveBeenCalled()
		expect(syncErrors()).toEqual([sentinel])

		// No lastCompletedAt bump — an immediate AUTO retry is NOT blocked by the min-interval,
		// and the completed retry replaces the stale error surface as usual.
		await sync.sync()

		expect(vi.mocked(offline.listFiles)).toHaveBeenCalledTimes(2)
		expect(vi.mocked(offline.reconcileTree)).toHaveBeenCalledTimes(1)
		expect(vi.mocked(offline.updateIndex)).toHaveBeenCalledTimes(1)
		expect(syncErrors()).toEqual([])
	})

	it("18. errors land in useOfflineStore.syncErrors and REPLACE the previous array", async () => {
		givenTrees([
			{
				item: makeTreeItem("tree-1", "Tree", "parent-1"),
				parent: makeNormalParent("parent-1")
			}
		])
		client.getDirOptional.mockRejectedValue(new Error("network down"))

		const sync = new OfflineSync()

		await sync.sync({
			manual: true
		})

		expect(syncErrors()).toHaveLength(1)
		expect(syncErrors()[0]?.kind).toBe("listing")

		// Next pass succeeds → the stale error is replaced by an empty array.
		client.getDirOptional.mockImplementation(async (uuid: string) =>
			uuid === "tree-1" ? makeRemoteDir("tree-1", "Tree", uuidParent("parent-1")) : undefined
		)

		await sync.sync({
			manual: true
		})

		expect(syncErrors()).toEqual([])
	})

	it("19b. foreground pass threads background: false into offline.reconcileTree", async () => {
		givenTrees([
			{
				item: makeTreeItem("tree-1", "Tree", "parent-1"),
				parent: makeNormalParent("parent-1")
			}
		])
		client.getDirOptional.mockImplementation(async (uuid: string) =>
			uuid === "tree-1" ? makeRemoteDir("tree-1", "Tree", uuidParent("parent-1")) : undefined
		)

		await runManualPass()

		expect(vi.mocked(offline.reconcileTree)).toHaveBeenCalledTimes(1)
		expect(vi.mocked(offline.reconcileTree)).toHaveBeenCalledWith(expect.objectContaining({ background: false }))
	})

	it("19c. background pass threads background: true into offline.reconcileTree", async () => {
		givenTrees([
			{
				item: makeTreeItem("tree-1", "Tree", "parent-1"),
				parent: makeNormalParent("parent-1")
			}
		])
		client.getDirOptional.mockImplementation(async (uuid: string) =>
			uuid === "tree-1" ? makeRemoteDir("tree-1", "Tree", uuidParent("parent-1")) : undefined
		)

		// Background budget selector uses getTreeMetaSize which stats the .filenmeta on disk.
		// Write a small placeholder so the tree passes the size gate and is selected.
		const metaPath = "file:///shared/group.io.filen.app/offline/v2/directories/tree-1/tree-1.filenmeta"

		fs.set(metaPath, new Uint8Array([1, 2, 3]))

		await new OfflineSync().sync({ background: true })

		fs.delete(metaPath)

		expect(vi.mocked(offline.reconcileTree)).toHaveBeenCalledTimes(1)
		expect(vi.mocked(offline.reconcileTree)).toHaveBeenCalledWith(expect.objectContaining({ background: true }))
	})

	it("19d. foreground pass threads background: false into offline.storeFile (version adoption)", async () => {
		givenFiles([
			{
				item: makeFileItem("file-old", "Doc.TXT"),
				parent: makeNormalParent("parent-1")
			}
		])
		client.listDir.mockResolvedValue({
			dirs: [],
			files: [makeRemoteFile("file-new", "doc.txt", uuidParent("parent-1"))]
		})

		await runManualPass()

		expect(vi.mocked(offline.storeFile)).toHaveBeenCalledWith(expect.objectContaining({ background: false }))
	})

	it("19e. background pass threads background: true into offline.storeFile (version adoption)", async () => {
		givenFiles([
			{
				item: makeFileItem("file-old", "Doc.TXT"),
				parent: makeNormalParent("parent-1")
			}
		])
		client.listDir.mockResolvedValue({
			dirs: [],
			files: [makeRemoteFile("file-new", "doc.txt", uuidParent("parent-1"))]
		})

		await new OfflineSync().sync({ background: true })

		expect(vi.mocked(offline.storeFile)).toHaveBeenCalledWith(expect.objectContaining({ background: true }))
	})
})

describe("offlineSync — broken standalone metas", () => {
	// makeRemoteFile defaults to size 100n — dataFileSize: 100 is the RIGHT-size case, so the
	// cheap meta rewrite is allowed to bless the existing bytes.
	it("19. own-cloud alive WITH right-size data file → renameStandaloneFile rebuild; undefined → removeStandaloneDirectory", async () => {
		vi.mocked(offline.listBrokenStandaloneUuids).mockResolvedValue([
			{
				uuid: "broken-alive",
				hasDataFile: true,
				dataFileSize: 100
			},
			{
				uuid: "broken-gone",
				hasDataFile: true,
				dataFileSize: 100
			}
		])
		client.getFileOptional.mockImplementation(async (uuid: string) =>
			uuid === "broken-alive" ? makeRemoteFile("broken-alive", "rescued.txt", uuidParent("parent-1")) : undefined
		)
		client.getDirOptional.mockImplementation(async (uuid: string) =>
			uuid === "parent-1" ? makeRemoteDir("parent-1", "Parent", uuidParent(ROOT_UUID)) : undefined
		)

		await runManualPass()

		expect(vi.mocked(offline.renameStandaloneFile)).toHaveBeenCalledTimes(1)

		const renameArgs = vi.mocked(offline.renameStandaloneFile).mock.calls[0]?.[0]

		expect(renameArgs?.item.data.uuid).toBe("broken-alive")
		expect(renameArgs?.item.data.decryptedMeta?.name).toBe("rescued.txt")
		// Data file present — the cheap meta rewrite suffices, no download.
		expect(vi.mocked(offline.redownloadStandaloneFile)).not.toHaveBeenCalled()
		expect(vi.mocked(offline.removeStandaloneDirectory)).toHaveBeenCalledTimes(1)
		expect(vi.mocked(offline.removeStandaloneDirectory)).toHaveBeenCalledWith("broken-gone")
		expect(syncErrors()).toEqual([])
	})

	it("19b. broken lookup failure → listing error, dir left for the next pass", async () => {
		vi.mocked(offline.listBrokenStandaloneUuids).mockResolvedValue([
			{
				uuid: "broken-1",
				hasDataFile: true,
				dataFileSize: 100
			}
		])
		client.getFileOptional.mockRejectedValue(new Error("network down"))

		await runManualPass()

		expect(vi.mocked(offline.removeStandaloneDirectory)).not.toHaveBeenCalled()
		expect(vi.mocked(offline.renameStandaloneFile)).not.toHaveBeenCalled()
		expect(syncErrors()).toHaveLength(1)
		expect(syncErrors()[0]?.kind).toBe("listing")
		expect(syncErrors()[0]?.itemUuid).toBe("broken-1")
	})

	it("19c. broken dir WITHOUT data file + remote alive → redownloadStandaloneFile (bytes + meta), NOT rename", async () => {
		vi.mocked(offline.listBrokenStandaloneUuids).mockResolvedValue([
			{
				uuid: "broken-no-data",
				hasDataFile: false,
				dataFileSize: null
			}
		])
		client.getFileOptional.mockImplementation(async (uuid: string) =>
			uuid === "broken-no-data" ? makeRemoteFile("broken-no-data", "rescued.txt", uuidParent("parent-1")) : undefined
		)
		client.getDirOptional.mockImplementation(async (uuid: string) =>
			uuid === "parent-1" ? makeRemoteDir("parent-1", "Parent", uuidParent(ROOT_UUID)) : undefined
		)

		await runManualPass()

		// renameStandaloneFile no-ops without a data file — the dir would stay broken forever.
		expect(vi.mocked(offline.renameStandaloneFile)).not.toHaveBeenCalled()
		expect(vi.mocked(offline.redownloadStandaloneFile)).toHaveBeenCalledTimes(1)

		const healArgs = vi.mocked(offline.redownloadStandaloneFile).mock.calls[0]?.[0] as unknown as {
			item: DriveItem
			parent: {
				tag: string
				inner: [
					{
						tag: string
						inner: [
							{
								uuid: string
							}
						]
					}
				]
			}
			signal: AbortSignal
		}

		expect(healArgs.item.data.uuid).toBe("broken-no-data")
		expect(healArgs.item.data.decryptedMeta?.name).toBe("rescued.txt")
		expect(healArgs.parent.tag).toBe("Normal")
		expect(healArgs.parent.inner[0].inner[0].uuid).toBe("parent-1")
		expect(healArgs.signal).toBeInstanceOf(AbortSignal)
		expect(vi.mocked(offline.removeStandaloneDirectory)).not.toHaveBeenCalled()
		expect(syncErrors()).toEqual([])
	})

	// The heal must not bless wrong-size bytes: a meta rewrite around a partial/stale data
	// file would commit a standalone whose bytes never matched the remote meta.
	it("19d. broken dir with data file at the WRONG size → redownloadStandaloneFile, NOT rename-bless", async () => {
		vi.mocked(offline.listBrokenStandaloneUuids).mockResolvedValue([
			{
				uuid: "broken-wrong-size",
				hasDataFile: true,
				dataFileSize: 42
			}
		])
		client.getFileOptional.mockImplementation(async (uuid: string) =>
			uuid === "broken-wrong-size" ? makeRemoteFile("broken-wrong-size", "rescued.txt", uuidParent("parent-1"), 100n) : undefined
		)
		client.getDirOptional.mockImplementation(async (uuid: string) =>
			uuid === "parent-1" ? makeRemoteDir("parent-1", "Parent", uuidParent(ROOT_UUID)) : undefined
		)

		await runManualPass()

		expect(vi.mocked(offline.renameStandaloneFile)).not.toHaveBeenCalled()
		expect(vi.mocked(offline.redownloadStandaloneFile)).toHaveBeenCalledTimes(1)
		expect(vi.mocked(offline.redownloadStandaloneFile).mock.calls[0]?.[0]?.item.data.uuid).toBe("broken-wrong-size")
		expect(vi.mocked(offline.removeStandaloneDirectory)).not.toHaveBeenCalled()
		expect(syncErrors()).toEqual([])
	})

	// One-level trash containment also applies to the broken-standalone rebuild: a parent dir
	// that itself sits in trash means the file is trash-contained — remove the leftover dir
	// instead of rebuilding a meta anchored inside trash.
	it("19e. broken dir whose resolved parent is trash-contained → removeStandaloneDirectory, no rebuild", async () => {
		vi.mocked(offline.listBrokenStandaloneUuids).mockResolvedValue([
			{
				uuid: "broken-trash-contained",
				hasDataFile: true,
				dataFileSize: 100
			}
		])
		client.getFileOptional.mockImplementation(async (uuid: string) =>
			uuid === "broken-trash-contained"
				? makeRemoteFile("broken-trash-contained", "doc.txt", uuidParent("parent-trashed"), 100n)
				: undefined
		)
		client.getDirOptional.mockImplementation(async (uuid: string) =>
			uuid === "parent-trashed" ? makeRemoteDir("parent-trashed", "Trashed dir", trashParent) : undefined
		)

		await runManualPass()

		expect(vi.mocked(offline.removeStandaloneDirectory)).toHaveBeenCalledTimes(1)
		expect(vi.mocked(offline.removeStandaloneDirectory)).toHaveBeenCalledWith("broken-trash-contained")
		expect(vi.mocked(offline.renameStandaloneFile)).not.toHaveBeenCalled()
		expect(vi.mocked(offline.redownloadStandaloneFile)).not.toHaveBeenCalled()
		expect(syncErrors()).toEqual([])
	})
})

describe("offlineSync — broken tree metas", () => {
	it("20. own-cloud alive → ONE reconcileTree with the rebuilt root item and resolved parent; reconcile errors propagated", async () => {
		vi.mocked(offline.listBrokenTreeUuids).mockResolvedValue(["broken-tree"])
		client.getDirOptional.mockImplementation(async (uuid: string) => {
			if (uuid === "broken-tree") {
				return makeRemoteDir("broken-tree", "Rescued tree", uuidParent("parent-1"))
			}

			if (uuid === "parent-1") {
				return makeRemoteDir("parent-1", "Parent", uuidParent(ROOT_UUID))
			}

			return undefined
		})
		vi.mocked(offline.reconcileTree).mockResolvedValue([
			{
				id: "broken-tree:listing",
				itemUuid: "broken-tree",
				topLevelUuid: "broken-tree",
				name: "Rescued tree",
				itemType: "directory",
				kind: "listing",
				message: "degraded",
				degraded: true,
				timestamp: Date.now()
			}
		])

		await runManualPass()

		// The unreadable-meta reconcile path rebuilds the meta nearly free (hash-skips bytes).
		expect(vi.mocked(offline.reconcileTree)).toHaveBeenCalledTimes(1)

		const reconcileArgs = vi.mocked(offline.reconcileTree).mock.calls[0]?.[0] as unknown as {
			directory: DriveItem
			parent: {
				tag: string
				inner: [
					{
						tag: string
						inner: [
							{
								uuid: string
							}
						]
					}
				]
			}
			skipIndexUpdate: boolean
			signal: AbortSignal
		}

		expect(reconcileArgs.directory.data.uuid).toBe("broken-tree")
		expect(reconcileArgs.directory.data.decryptedMeta?.name).toBe("Rescued tree")
		expect(reconcileArgs.parent.tag).toBe("Normal")
		expect(reconcileArgs.parent.inner[0].inner[0].uuid).toBe("parent-1")
		expect(reconcileArgs.skipIndexUpdate).toBe(true)
		expect(reconcileArgs.signal).toBeInstanceOf(AbortSignal)
		expect(vi.mocked(offline.removeTreeDirectory)).not.toHaveBeenCalled()

		// Reconcile errors bubble into the pass error surface.
		expect(syncErrors()).toHaveLength(1)
		expect(syncErrors()[0]?.id).toBe("broken-tree:listing")
	})

	it("20b. deleted (undefined) or trashed → removeTreeDirectory, no reconcile", async () => {
		vi.mocked(offline.listBrokenTreeUuids).mockResolvedValue(["broken-deleted", "broken-trashed"])
		client.getDirOptional.mockImplementation(async (uuid: string) =>
			uuid === "broken-trashed" ? makeRemoteDir("broken-trashed", "Trashed tree", trashParent) : undefined
		)

		await runManualPass()

		expect(vi.mocked(offline.removeTreeDirectory)).toHaveBeenCalledTimes(2)
		expect(vi.mocked(offline.removeTreeDirectory)).toHaveBeenCalledWith("broken-deleted")
		expect(vi.mocked(offline.removeTreeDirectory)).toHaveBeenCalledWith("broken-trashed")
		expect(vi.mocked(offline.reconcileTree)).not.toHaveBeenCalled()
		expect(syncErrors()).toEqual([])
	})

	it("20c. lookup failure → listing error only, dir left for the next pass", async () => {
		vi.mocked(offline.listBrokenTreeUuids).mockResolvedValue(["broken-tree"])
		client.getDirOptional.mockRejectedValue(new Error("network down"))

		await runManualPass()

		expect(vi.mocked(offline.removeTreeDirectory)).not.toHaveBeenCalled()
		expect(vi.mocked(offline.reconcileTree)).not.toHaveBeenCalled()
		expect(syncErrors()).toHaveLength(1)
		expect(syncErrors()[0]?.kind).toBe("listing")
		expect(syncErrors()[0]?.itemUuid).toBe("broken-tree")
		expect(syncErrors()[0]?.topLevelUuid).toBe("broken-tree")
	})

	// One-level trash containment for the broken-tree rebuild: rebuilding a tree whose parent
	// dir sits in trash would re-download bytes for a trashed tree every pass.
	it("20d. broken tree whose resolved parent is trash-contained → removeTreeDirectory, no reconcile", async () => {
		vi.mocked(offline.listBrokenTreeUuids).mockResolvedValue(["broken-tree"])
		client.getDirOptional.mockImplementation(async (uuid: string) => {
			if (uuid === "broken-tree") {
				return makeRemoteDir("broken-tree", "Tree", uuidParent("parent-trashed"))
			}

			if (uuid === "parent-trashed") {
				return makeRemoteDir("parent-trashed", "Trashed dir", trashParent)
			}

			return undefined
		})

		await runManualPass()

		expect(vi.mocked(offline.removeTreeDirectory)).toHaveBeenCalledTimes(1)
		expect(vi.mocked(offline.removeTreeDirectory)).toHaveBeenCalledWith("broken-tree")
		expect(vi.mocked(offline.reconcileTree)).not.toHaveBeenCalled()
		expect(syncErrors()).toEqual([])
	})
})

describe("offlineSync — pass modes (manual ⟹ thorough)", () => {
	// Drives all three reconcileTree call sites in one pass: a normal own-cloud tree, a shared
	// (listed) tree, and a broken-meta tree heal.
	function givenAllThreeTreeKinds(): void {
		givenTrees([
			{
				item: makeTreeItem("tree-1", "Tree", "parent-1"),
				parent: makeNormalParent("parent-1")
			},
			{
				item: makeSharedTreeItem("stree-1", "Shared tree"),
				parent: makeSharedParent("sparent-1")
			}
		])
		client.listSharedDir.mockResolvedValue({
			dirs: [makeRemoteDir("stree-1", "Shared tree", uuidParent("sparent-1"))],
			files: []
		})
		vi.mocked(offline.listBrokenTreeUuids).mockResolvedValue(["broken-1"])
		client.getDirOptional.mockImplementation(async (uuid: string) => {
			if (uuid === "tree-1") {
				return makeRemoteDir("tree-1", "Tree", uuidParent("parent-1"))
			}

			if (uuid === "broken-1") {
				return makeRemoteDir("broken-1", "Broken tree", uuidParent("parent-1"))
			}

			if (uuid === "parent-1") {
				return makeRemoteDir("parent-1", "Parent", uuidParent(ROOT_UUID))
			}

			return undefined
		})
	}

	it("21. every reconcileTree call receives thorough: true on a manual pass and thorough: false on an automatic pass", async () => {
		givenAllThreeTreeKinds()

		await runManualPass()

		expect(vi.mocked(offline.reconcileTree)).toHaveBeenCalledTimes(3)

		for (const call of vi.mocked(offline.reconcileTree).mock.calls) {
			expect(call[0]?.thorough).toBe(true)
		}

		expect(syncErrors()).toEqual([])

		// Same shape on an AUTOMATIC trigger → index-only.
		client = primeDefaults()
		givenAllThreeTreeKinds()

		await runAutoPass()

		expect(vi.mocked(offline.reconcileTree)).toHaveBeenCalledTimes(3)

		for (const call of vi.mocked(offline.reconcileTree).mock.calls) {
			expect(call[0]?.thorough).toBe(false)
		}

		expect(syncErrors()).toEqual([])
	})

	// Escalation independence: `thorough` is derived per-call from the trigger (manual === true),
	// never from instance state — a completed MANUAL pass must not leak thorough-ness into the
	// next AUTOMATIC pass on the SAME OfflineSync instance. (Tmp-rescue crash escalation lives
	// INSIDE reconcileTree and is pinned by offline.test.ts.)
	it("22. thorough never sticks: an AUTO pass after a completed MANUAL pass on the same instance still gets thorough: false", async () => {
		givenTrees([
			{
				item: makeTreeItem("tree-1", "Tree", "parent-1"),
				parent: makeNormalParent("parent-1")
			}
		])
		client.getDirOptional.mockImplementation(async (uuid: string) =>
			uuid === "tree-1" ? makeRemoteDir("tree-1", "Tree", uuidParent("parent-1")) : undefined
		)

		const sync = new OfflineSync()

		await sync.sync({
			manual: true
		})

		expect(vi.mocked(offline.reconcileTree)).toHaveBeenCalledTimes(1)
		expect(vi.mocked(offline.reconcileTree).mock.calls[0]?.[0]?.thorough).toBe(true)

		// Jump past the auto min-interval so the AUTO pass actually runs on the SAME instance.
		const later = Date.now() + AUTO_SYNC_MIN_INTERVAL_MS + 1_000
		const nowSpy = vi.spyOn(Date, "now").mockReturnValue(later)

		await sync.sync()

		nowSpy.mockRestore()

		expect(vi.mocked(offline.reconcileTree)).toHaveBeenCalledTimes(2)
		expect(vi.mocked(offline.reconcileTree).mock.calls[1]?.[0]?.thorough).toBe(false)
	})
})

describe("offlineSync — per-item failure isolation", () => {
	// runGuarded: an unexpected REJECTION from an offline method (lock/setup errors — distinct
	// from the OfflineSyncError arrays reconcileTree RETURNS) is converted into a `store` error
	// for that item, and the rest of the pass still completes and commits its index update.
	it("23. a reconcileTree rejection becomes a store error for that tree while the rest of the pass completes", async () => {
		givenTrees([
			{
				item: makeTreeItem("tree-1", "Tree", "parent-1"),
				parent: makeNormalParent("parent-1")
			},
			{
				item: makeTreeItem("tree-2", "Other tree", "parent-1"),
				parent: makeNormalParent("parent-1")
			}
		])
		client.getDirOptional.mockImplementation(async (uuid: string) => {
			if (uuid === "tree-1") {
				return makeRemoteDir("tree-1", "Tree", uuidParent("parent-1"))
			}

			if (uuid === "tree-2") {
				return makeRemoteDir("tree-2", "Other tree", uuidParent("parent-1"))
			}

			return undefined
		})
		vi.mocked(offline.reconcileTree).mockImplementation(async ({ directory }) => {
			if (directory.data.uuid === "tree-1") {
				throw new Error("lock acquisition failed")
			}

			return []
		})

		await runManualPass()

		// Both trees were attempted, the pass completed and committed its single index update.
		expect(vi.mocked(offline.reconcileTree)).toHaveBeenCalledTimes(2)
		expect(vi.mocked(offline.updateIndex)).toHaveBeenCalledTimes(1)

		expect(syncErrors()).toHaveLength(1)
		expect(syncErrors()[0]?.kind).toBe("store")
		expect(syncErrors()[0]?.itemUuid).toBe("tree-1")
		expect(syncErrors()[0]?.topLevelUuid).toBe("tree-1")
		expect(syncErrors()[0]?.message).toBe("lock acquisition failed")
	})
})

describe("offlineSync — own-cloud trees and their parent's listing", () => {
	const parent = makeNormalParent("parent-1")

	function givenSiblings(count: number): void {
		givenTrees(
			Array.from({ length: count }, (_, i) => ({
				item: makeTreeItem(`tree-${i}`, `Tree ${i}`, "parent-1"),
				parent
			}))
		)
	}

	// A standalone offline file of the user's own in parent-1: that parent is listed for it anyway.
	function givenStandaloneInParent(): void {
		givenFiles([
			{
				item: makeFileItem("file-1", "a.txt"),
				parent
			}
		])
	}

	const standaloneListed = makeRemoteFile("file-1", "a.txt", uuidParent("parent-1"))

	function treeLookups(): unknown[][] {
		return client.getDirOptional.mock.calls.filter(call => String(call[0]).startsWith("tree-"))
	}

	beforeEach(() => {
		// parent-1 resolves alive under the root (the one-level trash gate's lookup).
		client.getDirOptional.mockImplementation(async (uuid: string) =>
			uuid === "parent-1" ? makeRemoteDir("parent-1", "Parent", uuidParent(ROOT_UUID)) : undefined
		)
	})

	it("sibling trees never list their parent (often the root, of any size): one lookup per tree", async () => {
		givenSiblings(3)
		client.getDirOptional.mockImplementation(async (uuid: string) => {
			if (uuid.startsWith("tree-")) {
				return makeRemoteDir(uuid, `Tree ${uuid.slice("tree-".length)}`, uuidParent("parent-1"))
			}

			return uuid === "parent-1" ? makeRemoteDir("parent-1", "Parent", uuidParent(ROOT_UUID)) : undefined
		})

		await runAutoPass()

		expect(client.listDir).not.toHaveBeenCalled()
		expect(treeLookups()).toHaveLength(3)
		expect(vi.mocked(offline.reconcileTree)).toHaveBeenCalledTimes(3)
		expect(vi.mocked(offline.removeItem)).not.toHaveBeenCalled()
		expect(syncErrors()).toEqual([])
	})

	it("a parent listed anyway (for a standalone file there) answers its trees: no per-tree lookup", async () => {
		givenSiblings(3)
		givenStandaloneInParent()
		client.listDir.mockResolvedValue({
			dirs: [0, 1, 2].map(i => makeRemoteDir(`tree-${i}`, `Tree ${i}`, uuidParent("parent-1"))),
			files: [standaloneListed]
		})

		await runAutoPass()

		expect(client.listDir).toHaveBeenCalledTimes(1)
		expect(treeLookups()).toHaveLength(0)
		expect(vi.mocked(offline.reconcileTree)).toHaveBeenCalledTimes(3)
		expect(vi.mocked(offline.removeItem)).not.toHaveBeenCalled()
		expect(syncErrors()).toEqual([])
	})

	it("a lone tree keeps its by-uuid lookup and never lists its parent", async () => {
		givenSiblings(1)
		client.getDirOptional.mockImplementation(async (uuid: string) => {
			if (uuid === "tree-0") {
				return makeRemoteDir("tree-0", "Tree 0", uuidParent("parent-1"))
			}

			return uuid === "parent-1" ? makeRemoteDir("parent-1", "Parent", uuidParent(ROOT_UUID)) : undefined
		})

		await runAutoPass()

		expect(client.listDir).not.toHaveBeenCalled()
		expect(treeLookups()).toHaveLength(1)
	})

	it("a rename seen in the parent's listing updates the root meta", async () => {
		givenSiblings(2)
		givenStandaloneInParent()
		client.listDir.mockResolvedValue({
			dirs: [makeRemoteDir("tree-0", "Renamed", uuidParent("parent-1")), makeRemoteDir("tree-1", "Tree 1", uuidParent("parent-1"))],
			files: [standaloneListed]
		})

		await runAutoPass()

		expect(treeLookups()).toHaveLength(0)
		expect(vi.mocked(offline.updateTreeRootMeta)).toHaveBeenCalledTimes(1)
		expect(vi.mocked(offline.updateTreeRootMeta).mock.calls[0]?.[0]?.item.data.decryptedMeta?.name).toBe("Renamed")
	})

	it("a tree absent from the listing (moved away) falls back to one lookup that follows the move", async () => {
		givenSiblings(2)
		givenStandaloneInParent()
		client.listDir.mockResolvedValue({
			dirs: [makeRemoteDir("tree-0", "Tree 0", uuidParent("parent-1"))],
			files: [standaloneListed]
		})
		client.getDirOptional.mockImplementation(async (uuid: string) => {
			if (uuid === "tree-1") {
				return makeRemoteDir("tree-1", "Tree 1", uuidParent("parent-new"))
			}

			if (uuid === "parent-new" || uuid === "parent-1") {
				return makeRemoteDir(uuid, "Parent", uuidParent(ROOT_UUID))
			}

			return undefined
		})

		await runAutoPass()

		expect(treeLookups()).toEqual([["tree-1", expect.anything()]])
		expect(vi.mocked(offline.removeItem)).not.toHaveBeenCalled()
		expect(vi.mocked(offline.updateTreeRootMeta)).toHaveBeenCalledTimes(1)

		const reanchored = vi.mocked(offline.updateTreeRootMeta).mock.calls[0]?.[0] as unknown as {
			uuid: string
			parent: { inner: [{ inner: [{ uuid: string }] }] }
		}

		expect(reanchored.uuid).toBe("tree-1")
		expect(reanchored.parent.inner[0].inner[0].uuid).toBe("parent-new")
	})

	it("a parent listing that is gone does not remove its trees: each is looked up and kept where it moved", async () => {
		givenSiblings(2)
		givenStandaloneInParent()
		client.listDir.mockRejectedValue({ __kind: "FolderNotFound" })
		client.getDirOptional.mockImplementation(async (uuid: string) => {
			if (uuid.startsWith("tree-")) {
				return makeRemoteDir(uuid, uuid === "tree-0" ? "Tree 0" : "Tree 1", uuidParent("parent-new"))
			}

			return uuid === "parent-new" ? makeRemoteDir("parent-new", "New", uuidParent(ROOT_UUID)) : undefined
		})
		// The standalone file moved along with them.
		client.getFileOptional.mockImplementation(async (uuid: string) =>
			uuid === "file-1" ? makeRemoteFile("file-1", "a.txt", uuidParent("parent-new")) : undefined
		)

		await runAutoPass()

		expect(vi.mocked(offline.removeItem)).not.toHaveBeenCalled()
		expect(treeLookups()).toHaveLength(2)
		expect(vi.mocked(offline.updateTreeRootMeta)).toHaveBeenCalledTimes(2)
	})
})

describe("offlineSync — heal backoff for broken metas whose parent stays unresolvable", () => {
	const t0 = new Date("2026-01-01T00:00:00Z").getTime()

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] })
		vi.setSystemTime(t0)

		vi.mocked(offline.listBrokenStandaloneUuids).mockResolvedValue([{ uuid: "broken-1", hasDataFile: true, dataFileSize: 100 }])
		// Alive, but its parent resolves to nothing: undecidable, the dir is left alone.
		client.getFileOptional.mockImplementation(async () => makeRemoteFile("broken-1", "orphan.txt", uuidParent("parent-gone")))
		client.getDirOptional.mockImplementation(async () => undefined)
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	function lookups(): number {
		return client.getFileOptional.mock.calls.length
	}

	it("an automatic pass 2 minutes later skips the lookup but keeps the error on the surface", async () => {
		const sync = new OfflineSync()

		await sync.sync()

		expect(lookups()).toBe(1)
		expect(syncErrors()).toHaveLength(1)

		vi.setSystemTime(t0 + 2 * 60 * 1000)

		await sync.sync()

		expect(lookups()).toBe(1)
		expect(syncErrors()).toHaveLength(1)
		expect(syncErrors()[0]?.itemUuid).toBe("broken-1")
	})

	it("a manual pass looks again, and so does an automatic one after the window", async () => {
		const sync = new OfflineSync()

		await sync.sync()

		vi.setSystemTime(t0 + 2 * 60 * 1000)

		await sync.sync({ manual: true })

		expect(lookups()).toBe(2)

		vi.setSystemTime(t0 + 2 * 60 * 1000 + HEAL_BACKOFF_MS + 1)

		await sync.sync()

		expect(lookups()).toBe(3)
	})

	it("a failed request is not backed off (it may be transient)", async () => {
		client.getFileOptional.mockRejectedValue(new Error("network down"))

		const sync = new OfflineSync()

		await sync.sync()

		vi.setSystemTime(t0 + 2 * 60 * 1000)

		await sync.sync()

		expect(lookups()).toBe(2)
	})

	it("an item that resolved leaves the backoff: broken again later, it is looked up at once", async () => {
		const sync = new OfflineSync()

		await sync.sync()

		// The parent resolves now; the manual pass rebuilds the meta.
		client.getDirOptional.mockImplementation(async (uuid: string) =>
			uuid === "parent-gone" ? makeRemoteDir("parent-gone", "Back", uuidParent(ROOT_UUID)) : undefined
		)
		vi.setSystemTime(t0 + 60 * 1000)

		await sync.sync({ manual: true })

		expect(vi.mocked(offline.renameStandaloneFile)).toHaveBeenCalledTimes(1)

		// Broken again, parent unresolvable again, within the old window.
		client.getDirOptional.mockImplementation(async () => undefined)
		vi.setSystemTime(t0 + 2 * 60 * 1000 + 1)

		await sync.sync()

		expect(lookups()).toBe(3)
	})

	it("broken trees follow the same backoff", async () => {
		vi.mocked(offline.listBrokenStandaloneUuids).mockResolvedValue([])
		vi.mocked(offline.listBrokenTreeUuids).mockResolvedValue(["broken-tree"])
		client.getDirOptional.mockImplementation(async (uuid: string) =>
			uuid === "broken-tree" ? makeRemoteDir("broken-tree", "Orphan", uuidParent("parent-gone")) : undefined
		)

		const sync = new OfflineSync()

		await sync.sync()

		vi.setSystemTime(t0 + 2 * 60 * 1000)

		await sync.sync()

		expect(client.getDirOptional.mock.calls.filter(call => call[0] === "broken-tree")).toHaveLength(1)
		expect(syncErrors()).toHaveLength(1)
		expect(vi.mocked(offline.removeTreeDirectory)).not.toHaveBeenCalled()
	})
})

describe("offlineSync — stored metas follow the remote item", () => {
	const parent = makeNormalParent("parent-1")

	// As the SDK hands it out: a real hash buffer, and `created` present but undefined.
	function remoteFile(fields: Record<string, unknown> = {}): unknown {
		const file = makeRemoteFile("file-1", "doc.txt", uuidParent("parent-1")) as { meta: { inner: [object] } }

		return {
			...file,
			favorited: true,
			stableUuid: "stable-1",
			canMakeThumbnail: true,
			meta: {
				tag: "Decoded",
				inner: [{ ...file.meta.inner[0], mime: "text/plain", hash: new Uint8Array([1, 2, 3]).buffer }]
			},
			...fields
		}
	}

	function storedFile(fields: Record<string, unknown> = {}): DriveItem {
		const item = makeFileItem("file-1", "doc.txt")

		return {
			...item,
			data: {
				...item.data,
				favorited: true,
				stableUuid: "stable-1",
				canMakeThumbnail: true,
				decryptedMeta: { ...item.data.decryptedMeta, mime: "text/plain", hash: new Uint8Array([1, 2, 3]).buffer },
				...fields
			}
		} as unknown as DriveItem
	}

	it.each<[string, Record<string, unknown>]>([
		["favourite", { favorited: false }],
		["missing stableUuid", { stableUuid: undefined }]
	])("a standalone file with a stale %s is rewritten once, then never again", async (_what, stale) => {
		// The storage layer keeps the item as JSON.
		let stored = deserialize<DriveItem>(serialize(storedFile(stale)))

		vi.mocked(offline.renameStandaloneFile).mockImplementation(async ({ item }) => {
			stored = deserialize<DriveItem>(serialize(item))
		})
		vi.mocked(offline.listFiles).mockImplementation(async () => [{ item: stored, parent }])
		client.listDir.mockImplementation(async () => ({ dirs: [], files: [remoteFile()] }))

		await runAutoPass()

		expect(vi.mocked(offline.renameStandaloneFile)).toHaveBeenCalledTimes(1)
		expect(vi.mocked(offline.renameStandaloneFile).mock.calls[0]?.[0]?.parent).toBe(parent)
		expect(stored.data).toMatchObject({ favorited: true, stableUuid: "stable-1" })

		await runAutoPass()

		expect(vi.mocked(offline.renameStandaloneFile)).toHaveBeenCalledTimes(1)
		expect(vi.mocked(offline.redownloadStandaloneFile)).not.toHaveBeenCalled()
	})

	it("an unchanged file whose stored item lost its undefined fields in JSON is not rewritten", async () => {
		const remote = remoteFile({ stableUuid: undefined })

		givenFiles([{ item: deserialize<DriveItem>(serialize(storedFile({ stableUuid: undefined }))), parent }])
		client.listDir.mockResolvedValue({ dirs: [], files: [remote] })

		await runAutoPass()

		expect(vi.mocked(offline.renameStandaloneFile)).not.toHaveBeenCalled()
	})

	it("a file inside a share keeps its meta: shared items have another shape", async () => {
		givenFiles([{ item: storedFile({ favorited: false }), parent: makeSharedParent("sparent-1") }])
		client.listSharedDir.mockResolvedValue({ dirs: [], files: [remoteFile()] })

		await runAutoPass()

		expect(vi.mocked(offline.renameStandaloneFile)).not.toHaveBeenCalled()
	})

	it.each<[string, Record<string, unknown>]>([
		["favourite", { favorited: true, color: { tag: "Default" } }],
		["colour", { favorited: false, color: { tag: "Custom", inner: ["#ff0000"] } }]
	])("a directory whose %s changed gets its root meta rewritten once, then never again", async (_what, fields) => {
		const base = makeTreeItem("tree-1", "Tree", "parent-1")
		let stored = { ...base, data: { ...base.data, favorited: false, color: { tag: "Default" } } } as unknown as DriveItem

		vi.mocked(offline.updateTreeRootMeta).mockImplementation(async ({ item }) => {
			stored = deserialize<DriveItem>(serialize(item))
		})
		vi.mocked(offline.listDirectories).mockImplementation(async () => ({ files: [], directories: [{ item: stored, parent }] }))
		client.getDirOptional.mockImplementation(async (uuid: string) =>
			uuid === "tree-1" ? { ...(makeRemoteDir("tree-1", "Tree", uuidParent("parent-1")) as object), ...fields } : undefined
		)

		await runAutoPass()

		expect(vi.mocked(offline.updateTreeRootMeta)).toHaveBeenCalledTimes(1)
		expect(vi.mocked(offline.updateTreeRootMeta).mock.calls[0]?.[0]?.parent).toBe(parent)
		expect(stored.data).toMatchObject(fields)

		await runAutoPass()

		expect(vi.mocked(offline.updateTreeRootMeta)).toHaveBeenCalledTimes(1)
		expect(vi.mocked(offline.reconcileTree)).toHaveBeenCalledTimes(2)
	})
})

describe("offlineSync — sharing role of a stored shared subdirectory", () => {
	// makeSharedParent's shareInfo.
	const ROLE = "Receiver"

	function givenSharedTree(role: string | undefined, listedName: string): void {
		const item = makeSharedTreeItem("stree-1", "Shared tree")

		givenTrees([
			{
				item: { ...item, data: { ...item.data, ...(role ? { sharingRole: role } : {}) } } as unknown as DriveItem,
				parent: makeSharedParent("sparent-1")
			}
		])
		// SharedDir carries no role.
		client.listSharedDir.mockResolvedValue({
			dirs: [{ inner: makeRemoteDir("stree-1", listedName, uuidParent("sparent-1")), sharedTag: true }],
			files: []
		})
	}

	const reconciled = () => vi.mocked(offline.reconcileTree).mock.calls[0]?.[0]?.directory.data
	const rewritten = () => vi.mocked(offline.updateTreeRootMeta).mock.calls.map(call => call[0].item.data)

	it("reaches reconcileTree without a meta write when nothing changed", async () => {
		givenSharedTree(ROLE, "Shared tree")

		await runAutoPass()

		expect(reconciled()).toMatchObject({ uuid: "stree-1", sharingRole: ROLE })
		expect(rewritten()).toEqual([])
	})

	it("survives a rename", async () => {
		givenSharedTree(ROLE, "Renamed")

		await runAutoPass()

		expect(rewritten()).toEqual([expect.objectContaining({ sharingRole: ROLE })])
		expect(reconciled()).toMatchObject({ sharingRole: ROLE })
	})

	it("is restored from the stored parent in a meta written without it, though the tree is unchanged", async () => {
		givenSharedTree(undefined, "Shared tree")

		await runAutoPass()

		expect(rewritten()).toEqual([expect.objectContaining({ uuid: "stree-1", sharingRole: ROLE })])
		expect(reconciled()).toMatchObject({ sharingRole: ROLE })
	})
})

describe("offlineSync — own file edited and also renamed or moved", () => {
	const oldParent = makeNormalParent("parent-1")

	function storedWith(stableUuid: string | undefined): DriveItem {
		const item = makeFileItem("file-old", "report.docx")

		return { ...item, data: { ...item.data, ...(stableUuid ? { stableUuid } : {}) } } as unknown as DriveItem
	}

	function remote(uuid: string, name: string, parent: unknown): unknown {
		return { ...(makeRemoteFile(uuid, name, parent) as object), stableUuid: "stable-1" }
	}

	const removed = () => vi.mocked(offline.removeItem).mock.calls.map(call => call[0].data.uuid)
	const storedUuids = () => vi.mocked(offline.storeFile).mock.calls.map(call => call[0].file.data.uuid)

	beforeEach(() => {
		// The archived version answers for its own uuid as if alive, old name and parent included.
		client.getFileOptional.mockImplementation(async () => remote("file-old", "report.docx", uuidParent("parent-1")))
		client.getDirOptional.mockImplementation(async (uuid: string) =>
			uuid === "parent-1" || uuid === "parent-2" ? makeRemoteDir(uuid, "Parent", uuidParent(ROOT_UUID)) : undefined
		)
	})

	it("stores the head under the head's parent, then removes the old copy, from one lookup", async () => {
		givenFiles([{ item: storedWith("stable-1"), parent: oldParent }])
		client.getFileByStableUuidOptional.mockResolvedValue(remote("file-new", "report final.docx", uuidParent("parent-2")))

		await runAutoPass()

		expect(client.getFileByStableUuidOptional).toHaveBeenCalledWith("stable-1", expect.anything())
		expect(client.getFileOptional).not.toHaveBeenCalled()
		expect(storedUuids()).toEqual(["file-new"])
		expect(removed()).toEqual(["file-old"])
		expect(vi.mocked(offline.renameStandaloneFile)).not.toHaveBeenCalled()

		const storeArgs = vi.mocked(offline.storeFile).mock.calls[0]?.[0] as unknown as {
			parent: { inner: [{ inner: [{ uuid: string }] }] }
			skipIndexUpdate: boolean
		}

		expect(storeArgs.parent.inner[0].inner[0].uuid).toBe("parent-2")
		expect(storeArgs.skipIndexUpdate).toBe(true)
		expect(vi.mocked(offline.storeFile).mock.invocationCallOrder[0]).toBeLessThan(
			vi.mocked(offline.removeItem).mock.invocationCallOrder[0] ?? 0
		)
	})

	it("follows the file although an unread file in the listing may be anything", async () => {
		givenFiles([{ item: storedWith("stable-1"), parent: oldParent }])
		client.listDir.mockResolvedValue({
			dirs: [],
			files: [{ uuid: "file-unreadable", parent: uuidParent("parent-1"), meta: { tag: "Encrypted", inner: ["ciphertext"] } }]
		})
		client.getFileByStableUuidOptional.mockResolvedValue(remote("file-new", "report final.docx", uuidParent("parent-1")))

		await runAutoPass()

		expect(storedUuids()).toEqual(["file-new"])
		expect(removed()).toEqual(["file-old"])
		expect(vi.mocked(offline.storeFile).mock.invocationCallOrder[0]).toBeLessThan(
			vi.mocked(offline.removeItem).mock.invocationCallOrder[0] ?? 0
		)
	})

	it("a meta without a stableUuid finds the head through the archived version's answer", async () => {
		givenFiles([{ item: storedWith(undefined), parent: oldParent }])
		client.getFileByStableUuidOptional.mockResolvedValue(remote("file-new", "report final.docx", uuidParent("parent-1")))

		await runAutoPass()

		expect(client.getFileOptional).toHaveBeenCalledWith("file-old", expect.anything())
		expect(client.getFileByStableUuidOptional).toHaveBeenCalledWith("stable-1", expect.anything())
		expect(storedUuids()).toEqual(["file-new"])
		expect(removed()).toEqual(["file-old"])
	})

	it("the same uuid under another parent is a plain move", async () => {
		givenFiles([{ item: storedWith("stable-1"), parent: oldParent }])
		client.getFileByStableUuidOptional.mockResolvedValue(remote("file-old", "report.docx", uuidParent("parent-2")))

		await runAutoPass()

		expect(vi.mocked(offline.renameStandaloneFile)).toHaveBeenCalledTimes(1)
		expect(storedUuids()).toEqual([])
		expect(removed()).toEqual([])
	})

	it.each<[string, () => unknown]>([
		["is missing", () => undefined],
		["is trashed", () => remote("file-new", "report final.docx", trashParent)],
		["sits in a trashed directory", () => remote("file-new", "report final.docx", uuidParent("parent-trashed"))]
	])("removes the copy when the head %s", async (_what, head) => {
		givenFiles([{ item: storedWith("stable-1"), parent: oldParent }])
		client.getFileByStableUuidOptional.mockResolvedValue(head())
		client.getDirOptional.mockImplementation(async (uuid: string) => makeRemoteDir(uuid, "Trashed", trashParent))

		await runAutoPass()

		expect(removed()).toEqual(["file-old"])
		expect(storedUuids()).toEqual([])
	})

	it.each<[string, () => void, boolean]>([
		["the lookup fails", () => client.getFileByStableUuidOptional.mockRejectedValue(new Error("boom")), true],
		[
			"the head does not decrypt",
			() =>
				client.getFileByStableUuidOptional.mockResolvedValue({
					uuid: "file-new",
					stableUuid: "stable-1",
					parent: uuidParent("parent-1"),
					meta: { tag: "Encrypted", inner: ["ciphertext"] }
				}),
			false
		],
		[
			"the head's parent does not resolve",
			() =>
				client.getFileByStableUuidOptional.mockResolvedValue(remote("file-new", "report final.docx", uuidParent("parent-gone"))),
			true
		],
		[
			"the download is cut off",
			() => {
				client.getFileByStableUuidOptional.mockResolvedValue(remote("file-new", "report final.docx", uuidParent("parent-1")))
				vi.mocked(offline.storeFile).mockResolvedValue(false)
			},
			false
		]
	])("keeps the copy when %s", async (_what, given, reported) => {
		givenFiles([{ item: storedWith("stable-1"), parent: oldParent }])
		given()

		await runAutoPass()

		expect(removed()).toEqual([])
		expect(vi.mocked(offline.renameStandaloneFile)).not.toHaveBeenCalled()
		expect(syncErrors().map(error => error.itemUuid)).toEqual(reported ? ["file-old"] : [])
	})
})

describe("offlineSync — an item removed while its new version is adopted", () => {
	beforeEach(() => {
		givenFiles([{ item: makeFileItem("file-old", "doc.txt"), parent: makeNormalParent("parent-1") }])
		client.listDir.mockResolvedValue({ dirs: [], files: [makeRemoteFile("file-new", "doc.txt", uuidParent("parent-1"))] })
	})

	const removed = () => vi.mocked(offline.removeItem).mock.calls.map(call => call[0].data.uuid)

	it("before the download: the new version is not stored", async () => {
		fs.delete(standaloneDirectory("file-old"))

		await runAutoPass()

		expect(vi.mocked(offline.storeFile)).not.toHaveBeenCalled()
	})

	it("during the download: the new version goes too", async () => {
		vi.mocked(offline.storeFile).mockImplementation(async () => {
			fs.delete(standaloneDirectory("file-old"))
			fs.set(standaloneDirectory("file-new"), "dir")

			return true
		})

		await runAutoPass()

		expect(removed()).toEqual(["file-new"])
	})

	it("during the download, with the new version already stored on its own: that copy stays", async () => {
		fs.set(standaloneDirectory("file-new"), "dir")
		vi.mocked(offline.storeFile).mockImplementation(async () => {
			fs.delete(standaloneDirectory("file-old"))

			return true
		})

		await runAutoPass()

		expect(removed()).toEqual([])
	})
})

describe("offlineSync — broken metas are healed only while still broken", () => {
	it("passes onlyIfBroken from both heals, and from nothing else", async () => {
		givenTrees([{ item: makeTreeItem("tree-1", "Tree", ROOT_UUID), parent: makeNormalParent(ROOT_UUID) }])
		givenFiles([{ item: makeFileItem("file-1", "doc.txt"), parent: makeNormalParent("parent-1") }])
		client.listDir.mockResolvedValue({ dirs: [], files: [makeRemoteFile("file-1", "doc.txt", uuidParent("parent-1"))] })
		vi.mocked(offline.listBrokenStandaloneUuids).mockResolvedValue([{ uuid: "broken-file", hasDataFile: false, dataFileSize: null }])
		vi.mocked(offline.listBrokenTreeUuids).mockResolvedValue(["broken-tree"])
		client.getFileOptional.mockImplementation(async (uuid: string) => makeRemoteFile(uuid, "rescued.txt", uuidParent(ROOT_UUID)))
		client.getDirOptional.mockImplementation(async (uuid: string) => makeRemoteDir(uuid, "Tree", uuidParent(ROOT_UUID)))

		await runManualPass()

		const flags = (calls: unknown[][], uuidOf: (args: Record<string, { data: { uuid: string } }>) => string | undefined) =>
			Object.fromEntries(
				calls.map(([args]) => [
					uuidOf(args as Record<string, { data: { uuid: string } }>),
					(args as { onlyIfBroken?: boolean }).onlyIfBroken
				])
			)

		expect(flags(vi.mocked(offline.redownloadStandaloneFile).mock.calls, args => args["item"]?.data.uuid)).toEqual({
			"file-1": undefined,
			"broken-file": true
		})
		expect(flags(vi.mocked(offline.reconcileTree).mock.calls, args => args["directory"]?.data.uuid)).toEqual({
			"tree-1": undefined,
			"broken-tree": true
		})
	})
})

describe("offlineSync — a pass that did not finish does not hold back the next one", () => {
	const networkError = { __kind: "Reqwest", message: "network down" }

	// Whether an automatic sync right after an automatic pass runs again.
	async function runsAgain(): Promise<boolean> {
		const sync = new OfflineSync()

		await sync.sync()

		const passes = vi.mocked(offline.listFiles).mock.calls.length

		await sync.sync()

		return vi.mocked(offline.listFiles).mock.calls.length > passes
	}

	const file = () => givenFiles([{ item: makeFileItem("file-1", "doc.txt"), parent: makeNormalParent("parent-1") }])
	const tree = () => {
		givenTrees([{ item: makeTreeItem("tree-1", "Tree", "parent-1"), parent: makeNormalParent("parent-1") }])
		client.getDirOptional.mockImplementation(async (uuid: string) =>
			uuid === "tree-1" ? makeRemoteDir("tree-1", "Tree", uuidParent("parent-1")) : undefined
		)
	}

	it.each<[string, () => void]>([
		[
			"a parent listing",
			() => {
				file()
				client.listDir.mockRejectedValue(networkError)
			}
		],
		[
			"a tree lookup",
			() => {
				tree()
				client.getDirOptional.mockRejectedValue(networkError)
			}
		],
		[
			"a parent lookup",
			() => {
				tree()
				client.getDirOptional.mockImplementation(async (uuid: string) => {
					if (uuid === "tree-1") {
						return makeRemoteDir("tree-1", "Tree", uuidParent("parent-1"))
					}

					throw networkError
				})
			}
		],
		[
			"a file lookup",
			() => {
				file()
				client.getFileOptional.mockRejectedValue(networkError)
			}
		],
		[
			"a broken item's lookup",
			() => {
				vi.mocked(offline.listBrokenTreeUuids).mockResolvedValue(["broken-tree"])
				client.getDirOptional.mockRejectedValue(networkError)
			}
		]
	])("%s failing on the network", async (_what, given) => {
		given()

		expect(await runsAgain()).toBe(true)
		expect(syncErrors()).toHaveLength(1)
	})

	it("requests answered by a captive portal's certificate", async () => {
		file()
		client.listDir.mockRejectedValue({ __kind: "TlsVerification", message: "certificate rejected" })

		expect(await runsAgain()).toBe(true)
	})

	describe("an automatic sync that joined it", () => {
		// Passes that ran after a second sync() joined the first pass, whose listing settles with `listing`.
		async function passesAfterJoin({
			listing,
			first,
			joined,
			before
		}: {
			listing: () => Promise<unknown>
			first?: Parameters<OfflineSync["sync"]>[0]
			joined?: Parameters<OfflineSync["sync"]>[0]
			before?: (sync: OfflineSync) => void
		}): Promise<number> {
			const sync = new OfflineSync()
			let settleListing: () => void = () => undefined

			file()
			client.listDir.mockImplementation(async () => {
				await new Promise<void>(resolve => {
					settleListing = resolve
				})

				return await listing()
			})

			const pass = sync.sync(first)

			await vi.waitFor(() => expect(client.listDir).toHaveBeenCalledTimes(1))

			const join = sync.sync(joined)

			before?.(sync)
			client.listDir.mockImplementation(listing)
			settleListing()

			await Promise.all([pass, join])
			await new Promise<void>(resolve => setImmediate(resolve))

			return vi.mocked(offline.listFiles).mock.calls.length
		}

		const failing = () => Promise.reject(networkError)

		beforeEach(() => {
			AppState.currentState = "active"
		})

		afterEach(() => {
			AppState.currentState = "active"
		})

		it("runs once after it, also when that pass fails too", async () => {
			expect(await passesAfterJoin({ listing: failing })).toBe(2)
		})

		it("runs after an incomplete background pass, unbudgeted", async () => {
			expect(await passesAfterJoin({ listing: failing, first: { background: true } })).toBe(2)
			// Only a foreground pass reports its errors.
			expect(syncErrors()).toHaveLength(1)
		})

		it("does not run after a completed pass", async () => {
			expect(
				await passesAfterJoin({
					listing: async () => ({ dirs: [], files: [makeRemoteFile("file-1", "doc.txt", uuidParent("parent-1"))] })
				})
			).toBe(1)
		})

		it.each<[string, Omit<Parameters<typeof passesAfterJoin>[0], "listing">]>([
			["a manual sync", { joined: { manual: true } }],
			["a background sync", { joined: { background: true } }],
			["a logout", { before: sync => sync.cancel() }],
			["the app going to the background", { before: () => (AppState.currentState = "background") }]
		])("does not run for %s", async (_what, given) => {
			expect(await passesAfterJoin({ listing: failing, ...given })).toBe(1)
		})

		describe("whose download was cut off", () => {
			const newVersion = async () => ({ dirs: [], files: [makeRemoteFile("file-new", "doc.txt", uuidParent("parent-1"))] })
			const unchanged = async () => ({ dirs: [], files: [makeRemoteFile("file-1", "doc.txt", uuidParent("parent-1"))] })
			let scope: AbortController

			function givenCutOffTree(errors: Partial<OfflineSyncError>[]): void {
				tree()
				vi.mocked(offline.reconcileTree).mockImplementation(async ({ onIncomplete }) => {
					onIncomplete?.()

					return errors as OfflineSyncError[]
				})
			}

			beforeEach(() => {
				scope = new AbortController()
				vi.mocked(transfers.scopeSignal).mockImplementation(() => scope.signal)
				vi.mocked(offline.storeFile).mockResolvedValue(false)
			})

			const leaveApp = () => {
				scope.abort(LEFT_FOREGROUND)
				scope = new AbortController()
			}

			it("does not run when the user cancelled the transfer", async () => {
				expect(await passesAfterJoin({ listing: newVersion })).toBe(1)
			})

			it("does not run when the user cancelled every transfer", async () => {
				expect(await passesAfterJoin({ listing: newVersion, before: () => scope.abort() })).toBe(1)
			})

			it("runs once when leaving the app stopped it", async () => {
				expect(await passesAfterJoin({ listing: newVersion, before: leaveApp })).toBe(2)
			})

			it("does not run after leaving the app when nothing was cut off", async () => {
				expect(await passesAfterJoin({ listing: unchanged, before: leaveApp })).toBe(1)
			})

			it.each<[string, Partial<OfflineSyncError>[], number]>([
				["does not run for a tree the user cancelled", [], 1],
				["does not run for a cancelled tree with a known damaged file", [{ kind: "download", degraded: true }], 1],
				["runs for a tree that failed on the network", [{ kind: "download", message: "network down" }], 2]
			])("%s", async (_what, errors, passes) => {
				givenCutOffTree(errors)

				expect(await passesAfterJoin({ listing: unchanged })).toBe(passes)
			})
		})
	})

	it("a tree whose reconcile was cut off", async () => {
		tree()
		vi.mocked(offline.reconcileTree).mockImplementation(async ({ onIncomplete }) => {
			onIncomplete?.()

			return []
		})

		expect(await runsAgain()).toBe(true)
	})

	it("a new version whose download was cut off", async () => {
		file()
		client.listDir.mockResolvedValue({ dirs: [], files: [makeRemoteFile("file-new", "doc.txt", uuidParent("parent-1"))] })
		vi.mocked(offline.storeFile).mockResolvedValue(false)

		expect(await runsAgain()).toBe(true)
	})

	it("an incomplete manual pass also lifts the interval of the completed pass before it", async () => {
		const sync = new OfflineSync()

		await sync.sync()

		tree()
		client.getDirOptional.mockRejectedValue(networkError)

		await sync.sync({ manual: true })
		await sync.sync()

		expect(vi.mocked(offline.listFiles)).toHaveBeenCalledTimes(3)
	})

	it.each<[string, () => void]>([
		["a permanent listing error", () => client.listDir.mockRejectedValue({ __kind: "Server", message: "boom" })],
		[
			"a degraded listing",
			() =>
				client.listDir.mockResolvedValue({
					dirs: [],
					files: [{ uuid: "file-x", parent: uuidParent("parent-1"), meta: { tag: "Encrypted", inner: ["ciphertext"] } }]
				})
		]
	])("%s still completes the pass", async (_what, given) => {
		file()
		given()

		expect(await runsAgain()).toBe(false)
	})
})

describe("offlineSync — Wi-Fi only while a pass runs", () => {
	let sync: OfflineSync
	let releases: (() => void)[] = []

	function givenHeldTree(): void {
		givenTrees([{ item: makeTreeItem("tree-1", "Tree", ROOT_UUID), parent: makeNormalParent(ROOT_UUID) }])
		client.getDirOptional.mockImplementation(async () => makeRemoteDir("tree-1", "Tree", uuidParent(ROOT_UUID)))
		vi.mocked(offline.reconcileTree).mockImplementation(async () => {
			await new Promise<void>(resolve => {
				releases.push(resolve)
			})

			return []
		})
	}

	const passes = () => vi.mocked(offline.reconcileTree).mock.calls.length
	const passSignal = (pass: number) => vi.mocked(offline.reconcileTree).mock.calls[pass]?.[0]?.signal
	const settle = () => new Promise<void>(resolve => setImmediate(resolve))

	beforeEach(async () => {
		// Resumes the pass an earlier test left skipped on mobile data, outside of what this one counts.
		reachability.setInterface(true, "wifi")
		await settle()

		client = primeDefaults()
		sync = new OfflineSync()
		releases = []
		AppState.currentState = "active"
		vi.mocked(secureStore.get).mockResolvedValue(true as never)
		givenHeldTree()
	})

	afterEach(() => {
		sync.cancel()
		AppState.currentState = "active"
	})

	it("stops the pass on mobile data and resumes it once Wi-Fi is back and the pass has unwound", async () => {
		const first = sync.sync({ manual: true })

		await vi.waitFor(() => expect(passes()).toBe(1))

		reachability.setInterface(false, "none")

		expect(passSignal(0)?.aborted).toBe(false)

		reachability.setInterface(true, "cellular")

		expect(passSignal(0)?.aborted).toBe(true)

		// Back before the stopped pass unwound: a sync now would only join it.
		reachability.setInterface(true, "wifi")
		await settle()

		expect(passes()).toBe(1)

		releases[0]?.()
		await first
		await vi.waitFor(() => expect(passes()).toBe(2))

		// What the stopped pass had already stored is in the index before the next pass runs.
		expect(vi.mocked(offline.updateIndex)).toHaveBeenCalledTimes(1)
		expect(passSignal(1)?.aborted).toBe(false)
		// Resumed as an automatic pass.
		expect(vi.mocked(offline.reconcileTree).mock.calls[1]?.[0]?.thorough).toBe(false)

		releases[1]?.()
		await vi.waitFor(() => expect(useOfflineStore.getState().syncing).toBe(false))

		// Resumed once: later changes between other networks start nothing.
		reachability.setInterface(true, "ethernet")
		await settle()

		expect(passes()).toBe(2)
	})

	it("resumes a pass the start gate skipped, not between networks", async () => {
		reachability.setInterface(true, "cellular")
		vi.mocked(NetInfo.fetch).mockResolvedValue({ type: "cellular" } as never)

		await sync.sync()

		expect(vi.mocked(offline.listFiles)).not.toHaveBeenCalled()

		vi.mocked(NetInfo.fetch).mockResolvedValue({ type: "wifi" } as never)
		reachability.setInterface(false, "none")
		await settle()

		expect(passes()).toBe(0)

		reachability.setInterface(true, "wifi")
		await vi.waitFor(() => expect(passes()).toBe(1))

		releases[0]?.()
	})

	it("a switch during the start check stops the pass before it reads anything", async () => {
		vi.mocked(NetInfo.fetch).mockImplementation(async () => {
			reachability.setInterface(true, "cellular")

			return { type: "wifi" } as never
		})

		await sync.sync()

		expect(vi.mocked(offline.listFiles)).not.toHaveBeenCalled()
	})

	it.each<[string, () => void]>([
		["after a logout", () => sync.cancel()],
		["in the background", () => (AppState.currentState = "background")]
	])("does not resume %s", async (_what, given) => {
		const first = sync.sync()

		await vi.waitFor(() => expect(passes()).toBe(1))

		reachability.setInterface(true, "cellular")
		given()
		releases[0]?.()
		await first

		reachability.setInterface(true, "wifi")
		await settle()

		expect(passes()).toBe(1)
	})

	it("a logout while the stopped pass unwinds leaves the index alone", async () => {
		const first = sync.sync()

		await vi.waitFor(() => expect(passes()).toBe(1))

		reachability.setInterface(true, "cellular")
		sync.cancel()
		releases[0]?.()
		await first

		expect(vi.mocked(offline.updateIndex)).not.toHaveBeenCalled()
	})

	it("keeps running on mobile data with the setting off", async () => {
		vi.mocked(secureStore.get).mockResolvedValue(null)

		const pass = sync.sync()

		await vi.waitFor(() => expect(passes()).toBe(1))

		reachability.setInterface(true, "cellular")

		expect(passSignal(0)?.aborted).toBe(false)

		releases[0]?.()
		await pass
	})
})
