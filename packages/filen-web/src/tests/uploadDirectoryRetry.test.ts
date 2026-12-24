import { beforeEach, describe, expect, it, vi } from "vitest"
import { onlineManager } from "@tanstack/react-query"
import type { Dir, File as SdkFile, NormalDirsAndFiles, UserInfo, UuidStr } from "@filen/sdk-rs"
import type { ExternalToast } from "sonner"
import type { ErrorDTO } from "@/lib/sdk/errors"

// A directory that failed to be created or listed, and everything below it, run again: from the summary toast, from its
// row, and once an outage ended.
const { createDirectory, uploadFile, listDirectory, getUserInfo, toast } = vi.hoisted(() => ({
	createDirectory: vi.fn<(parentUuid: string | null, name: string) => Promise<Dir>>(),
	uploadFile: vi.fn<(parentUuid: string | null, transferId: string, file: File, runId?: string) => Promise<SdkFile>>(),
	listDirectory: vi.fn<(target: { uuid?: string }) => Promise<NormalDirsAndFiles>>(),
	getUserInfo: vi.fn<() => Promise<UserInfo>>(),
	toast: {
		success: vi.fn(),
		error: vi.fn<(title: string, options?: ExternalToast) => void>(),
		loading: vi.fn(() => "scan"),
		dismiss: vi.fn()
	}
}))

vi.mock("@/lib/sdk/client", () => ({
	sdkApi: {
		createDirectory,
		uploadFile,
		listDirectory,
		getUserInfo,
		openTransferRun: vi.fn(),
		releaseJob: vi.fn(),
		cancelTransfer: vi.fn(),
		setProgressSink: vi.fn()
	}
}))
vi.mock("@/queries/client", async () => ({ queryClient: (await import("@/tests/testQueryClient")).createTestQueryClient() }))
vi.mock("sonner", () => ({ toast }))
vi.mock("@/features/transfers/lib/transferStartToast", () => ({ toastTransferStarted: vi.fn() }))

import "@/lib/i18n"
import { defaultDirectoryUploadDeps, runDirectoryUpload, type DirectoryTree } from "@/features/drive/lib/uploadDirectory"
import { discardUploadClaims } from "@/features/drive/lib/uploadClaims"
import { narrowItem } from "@/features/drive/lib/item"
import { restartNetworkFailedTransfers } from "@/features/transfers/lib/autoRestart"
import { canRetry } from "@/features/transfers/lib/retry"
import { retryTransfers } from "@/features/transfers/lib/retryActions"
import { useTransfersStore, type Transfer } from "@/features/transfers/store/useTransfersStore"
import { useReminderStore } from "@/features/shell/store/useReminderStore"
import { queryClient } from "@/queries/client"
import { ACCOUNT_QUERY_KEY } from "@/queries/account"
import { discardListingPatches } from "@/features/drive/queries/drive"
import { testUserInfo } from "@/tests/support/userInfo"
import { testUuid } from "@/tests/support/uuid"

const ROOT = testUuid("retry-root")
const NETWORK: ErrorDTO = { species: "sdk", kind: "Reqwest", label: "Reqwest", message: "connection reset" }
const INVALID: ErrorDTO = { species: "sdk", kind: "InvalidName", label: "InvalidName", message: "invalid" }

function sdkDir(name: string, parent: string): Dir {
	return {
		uuid: testUuid(`${parent}/${name}`),
		parent: parent as UuidStr,
		color: "default",
		timestamp: 1n,
		favorited: false,
		meta: { type: "decoded", data: { name } }
	}
}

function sdkFile(name: string, parent: string): SdkFile {
	return {
		uuid: testUuid(`file-${name}-${parent}`),
		stableUUID: undefined,
		parent: parent as UuidStr,
		size: 4n,
		favorited: false,
		region: "",
		bucket: "",
		timestamp: 1n,
		chunks: 1n,
		canMakeThumbnail: false,
		meta: { type: "decoded", data: { name, mime: "text/plain", modified: 1n, size: 4n, key: "k", version: 2 } }
	}
}

// The remote uuid of a path below the target.
function at(path: string): string {
	return path === "" ? ROOT : path.split("/").reduce<string>((parent, name) => testUuid(`${parent}/${name}`), ROOT)
}

function tree(dirs: string[], files: string[], extra: Partial<DirectoryTree> = {}): DirectoryTree {
	return {
		rootParentUuid: ROOT,
		dirs,
		files: files.map(relPath => ({ file: new File(["1234"], relPath.slice(relPath.lastIndexOf("/") + 1)), relPath })),
		...extra
	}
}

function run(args: DirectoryTree): Promise<void> {
	return runDirectoryUpload(defaultDirectoryUploadDeps, args)
}

function creates(): string[] {
	return createDirectory.mock.calls.map(([parent, name]) => `${parent ?? "root"}/${name}`)
}

function uploads(): string[] {
	return uploadFile.mock.calls.map(([parent, , file]) => `${parent ?? "root"}/${file.name}`).sort()
}

function rows(): Transfer[] {
	return useTransfersStore.getState().transfers
}

function failedDirectoryRows(): Transfer[] {
	return rows().filter(row => row.retry?.kind === "directory")
}

// The creates of these paths fail once each.
function failOnce(dto: ErrorDTO, ...paths: string[]): void {
	const failing = new Set(paths.map(path => at(path)))

	createDirectory.mockImplementation((parent, name) => {
		const dir = sdkDir(name, parent ?? "root")

		// The worker boundary's error shape: an Error carrying the DTO.
		return failing.delete(dir.uuid) ? Promise.reject(Object.assign(new Error(dto.message), { dto })) : Promise.resolve(dir)
	})
}

// Clicks the last summary's Retry failed, its calls the only ones left to look at.
function clickRetry(): void {
	const action = toast.error.mock.lastCall?.[1]?.action as { onClick: (event: unknown) => void } | undefined

	vi.clearAllMocks()
	action?.onClick(undefined)
}

async function settled(): Promise<void> {
	await vi.waitFor(() => {
		expect(toast.success.mock.calls.length + toast.error.mock.calls.length).toBeGreaterThan(0)
	})
}

beforeEach(() => {
	vi.clearAllMocks()
	queryClient.clear()
	discardListingPatches()
	discardUploadClaims()
	onlineManager.setOnline(true)
	useTransfersStore.setState({ transfers: [], uploadBatches: {} })
	useReminderStore.getState().closeStorageFull()
	queryClient.setQueryData(ACCOUNT_QUERY_KEY, { storageUsed: 0n, maxStorage: 1n << 40n })
	listDirectory.mockResolvedValue({ dirs: [], files: [] })
	createDirectory.mockImplementation((parent, name) => Promise.resolve(sdkDir(name, parent ?? "root")))
	uploadFile.mockImplementation((parent, _id, file) => Promise.resolve(sdkFile(file.name, parent ?? "root")))
})

describe("a directory that could not be created", () => {
	it("is named by one row, whatever is below it, and retried from the summary into the parent that exists", async () => {
		failOnce(INVALID, "a/sub")

		await run(tree(["a", "a/sub", "a/sub/deep"], ["a/x.txt", "a/sub/y.txt", "a/sub/deep/z.txt"]))

		expect(uploads()).toEqual([`${at("a")}/x.txt`])
		expect(failedDirectoryRows()).toMatchObject([
			{ name: "a/sub", status: "error", size: 8, parentUuid: at("a"), error: { kind: "InvalidName" } }
		])
		expect(rows()).toHaveLength(2)

		clickRetry()
		await settled()

		expect(creates()).toEqual([`${at("a")}/sub`, `${at("a/sub")}/deep`])
		expect(uploads()).toEqual([`${at("a/sub")}/y.txt`, `${at("a/sub/deep")}/z.txt`].sort())
		expect(failedDirectoryRows()).toEqual([])
		expect(toast.success).toHaveBeenCalledExactlyOnceWith("4 items uploaded")
	})

	it("is retried under the name its conflict gave it when it is a top-level one, encoded names below it kept", async () => {
		failOnce(INVALID, "Photos (1)")

		await run(tree(["Photos (1)", "Photos (1)/a:b"], ["Photos (1)/a:b/c.txt"], { remoteNames: new Map([["a:b", "a：b"]]) }))
		clickRetry()
		await settled()

		expect(creates()).toEqual([`${ROOT}/Photos (1)`, `${at("Photos (1)")}/a：b`])
		expect(uploads()).toEqual([`${at("Photos (1)/a：b")}/c.txt`])
	})

	it("gives several one summary", async () => {
		failOnce(INVALID, "a/one", "a/two", "b")

		await run(tree(["a", "a/one", "a/two", "b"], ["a/one/1.txt", "a/two/2.txt", "b/3.txt"]))

		expect(
			failedDirectoryRows()
				.map(row => row.name)
				.sort()
		).toEqual(["a/one", "a/two", "b"])

		clickRetry()
		await settled()
		await new Promise(resolve => setTimeout(resolve, 0))

		expect(toast.success).toHaveBeenCalledExactlyOnceWith("6 items uploaded")
		expect(uploads()).toEqual([`${at("a/one")}/1.txt`, `${at("a/two")}/2.txt`, `${at("b")}/3.txt`].sort())
	})

	it("is retried by its row's own Retry, refused offline with the row kept", async () => {
		failOnce(INVALID, "a")
		await run(tree(["a"], ["a/x.txt"]))

		const [row] = failedDirectoryRows()

		if (row === undefined) {
			throw new Error("no row")
		}

		expect(canRetry(row)).toBe(true)
		onlineManager.setOnline(false)
		retryTransfers([row])
		expect(failedDirectoryRows()).toHaveLength(1)

		onlineManager.setOnline(true)
		vi.clearAllMocks()
		retryTransfers([row])
		await settled()

		expect(uploads()).toEqual([`${at("a")}/x.txt`])
		expect(failedDirectoryRows()).toEqual([])
	})

	it("starts nothing on a retry that does not fit the storage left", async () => {
		failOnce(INVALID, "a")
		await run(tree(["a"], ["a/x.txt"]))
		vi.clearAllMocks()
		queryClient.setQueryData(ACCOUNT_QUERY_KEY, { storageUsed: 0n, maxStorage: 1n })
		getUserInfo.mockResolvedValue(testUserInfo({ storageUsed: 0n, maxStorage: 1n }))

		retryTransfers(rows())
		await vi.waitFor(() => {
			expect(useReminderStore.getState().storageFullRequested).toBe(true)
		})

		expect(createDirectory).not.toHaveBeenCalled()
	})

	it("keeps the row of a directory whose retry does not fit, from the summary and from the row", async () => {
		failOnce(INVALID, "a")
		await run(tree(["a"], ["a/x.txt"]))

		const kept = failedDirectoryRows()

		queryClient.setQueryData(ACCOUNT_QUERY_KEY, { storageUsed: 0n, maxStorage: 1n })
		getUserInfo.mockResolvedValue(testUserInfo({ storageUsed: 0n, maxStorage: 1n }))

		for (const retry of [
			clickRetry,
			() => {
				retryTransfers(kept)
			}
		]) {
			useReminderStore.getState().closeStorageFull()
			retry()
			await vi.waitFor(() => {
				expect(useReminderStore.getState().storageFullRequested).toBe(true)
			})
		}

		expect(kept).toHaveLength(1)
		expect(failedDirectoryRows()).toEqual(kept)
		expect(createDirectory).not.toHaveBeenCalled()

		// Refused twice, it still runs once there is room.
		queryClient.setQueryData(ACCOUNT_QUERY_KEY, { storageUsed: 0n, maxStorage: 1n << 40n })
		await vi.waitFor(() => {
			retryTransfers(kept)

			expect(createDirectory).toHaveBeenCalledOnce()
		})
		await settled()

		expect(uploads()).toEqual([`${at("a")}/x.txt`])
		expect(failedDirectoryRows()).toEqual([])
	})

	it("leaves no row of a cancelled run", async () => {
		createDirectory.mockImplementation(() => {
			useTransfersStore.getState().cancelUploadBatches(new Set(Object.keys(useTransfersStore.getState().uploadBatches)))

			return Promise.reject(new Error("aborted"))
		})

		await run(tree(["a"], ["a/x.txt"]))

		expect(rows()).toEqual([])
	})
})

describe("what a retry writes over", () => {
	// The create landed before its answer was lost, or the directory was made elsewhere meanwhile.
	const heldFile = { dirs: [], files: [sdkFile("x.txt", at("a/sub"))] }

	it.each([
		["skip", []],
		["keepBoth", ["x (1).txt"]],
		["replace", ["x.txt"]]
	] as const)("follows the merge's own policy: %s", async (nested, names) => {
		createDirectory.mockRejectedValueOnce(new Error("lost"))
		const merged = narrowItem(sdkDir("a", ROOT))

		await run(tree(["a", "a/sub"], ["a/sub/x.txt"], { merges: new Map([["a", merged]]), nested: new Map([["a", nested]]) }))
		listDirectory.mockResolvedValue(heldFile)
		clickRetry()
		await settled().catch(() => undefined)

		expect(uploadFile.mock.calls.map(([, , file]) => file.name)).toEqual(names)
	})

	it("replaces nothing where no conflict was ever answered", async () => {
		failOnce(INVALID, "a")
		await run(tree(["a"], ["a/x.txt"]))
		listDirectory.mockResolvedValue(heldFile)
		clickRetry()
		await settled()

		expect(uploadFile.mock.calls.map(([, , file]) => file.name)).toEqual(["x (1).txt"])
	})
})

describe("a merged directory that could not be listed", () => {
	it("is retried with its policy, its listing read again", async () => {
		const merged = narrowItem(sdkDir("a", ROOT))

		listDirectory.mockRejectedValueOnce(new Error("unreachable"))
		await run(tree(["a"], ["a/x.txt", "a/new.txt"], { merges: new Map([["a", merged]]), nested: "skip" }))

		expect(uploadFile).not.toHaveBeenCalled()
		expect(failedDirectoryRows()).toMatchObject([{ name: "a", parentUuid: ROOT }])

		listDirectory.mockResolvedValue({ dirs: [], files: [sdkFile("x.txt", at("a"))] })
		clickRetry()
		await settled()

		expect(uploads()).toEqual([`${at("a")}/new.txt`])
	})
})

describe("the restart after an outage", () => {
	it("restarts a directory that failed on the network, once, and none that failed for another reason", async () => {
		const failures = new Map([
			[at("a"), NETWORK],
			[at("b"), INVALID]
		])

		createDirectory.mockImplementation((parent, name) => {
			const dto = failures.get(testUuid(`${parent ?? "root"}/${name}`))

			return Promise.reject(Object.assign(new Error("failed"), { dto }))
		})
		await run(tree(["a", "b"], ["a/x.txt"]))
		vi.clearAllMocks()

		restartNetworkFailedTransfers(Date.now())
		await settled()

		expect(creates()).toEqual([`${ROOT}/a`])
		// Failed on the network again: its row waits for the user.
		expect(failedDirectoryRows()).toHaveLength(2)
		expect(failedDirectoryRows().every(row => row.networkFailedAt === undefined && canRetry(row))).toBe(true)
	})

	it("does not restart a file of a restarted directory again", async () => {
		failOnce(NETWORK, "a")
		uploadFile.mockRejectedValue(Object.assign(new Error("failed"), { dto: NETWORK }))
		await run(tree(["a"], ["a/x.txt"]))
		vi.clearAllMocks()

		restartNetworkFailedTransfers(Date.now())
		await settled()

		const file = rows().find(row => row.retry?.kind === "upload")

		expect(file).toMatchObject({ name: "a/x.txt", status: "error" })
		expect(file?.networkFailedAt).toBeUndefined()
	})
})
