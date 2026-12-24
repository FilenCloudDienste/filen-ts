import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import type { File as SdkFile, Dir, FilePublicLink, DirPublicLinkRW, UserInfo } from "@filen/sdk-rs"
import type { UploadName } from "@filen/shared"
import { fakeUploadNames } from "@/tests/support/uploadNames"

// Mock boundary matching upload.test.ts: the real sdk client/query client modules import a Vite
// `?worker` / touch an OPFS-backed persister, unresolvable/unwanted under node vitest.
const {
	createDirectory,
	findDirectoryUuid,
	uploadFile,
	getFileLinkStatus,
	getDirectoryLinkStatus,
	createFileLink,
	createDirectoryLink,
	getUserInfo,
	uploadNames
} = vi.hoisted(() => ({
	createDirectory: vi.fn<(parentUuid: string | null, name: string) => Promise<Dir>>(),
	findDirectoryUuid: vi.fn<(parentUuid: string | null, name: string) => Promise<string | undefined>>(),
	uploadFile: vi.fn<(parentUuid: string | null, transferId: string, file: File) => Promise<SdkFile>>(),
	getFileLinkStatus: vi.fn<(file: unknown) => Promise<FilePublicLink | undefined>>(),
	getDirectoryLinkStatus: vi.fn<(dir: unknown) => Promise<DirPublicLinkRW | undefined>>(),
	createFileLink: vi.fn<(file: unknown) => Promise<FilePublicLink>>(),
	createDirectoryLink: vi.fn<(dir: unknown, onProgress: unknown, onItems: unknown) => Promise<DirPublicLinkRW>>(),
	getUserInfo: vi.fn<() => Promise<UserInfo>>(),
	uploadNames: vi.fn<(names: string[]) => Promise<UploadName[]>>()
}))

vi.mock("@/lib/sdk/client", () => ({
	sdkApi: {
		createDirectory,
		findDirectoryUuid,
		uploadFile,
		getFileLinkStatus,
		getDirectoryLinkStatus,
		createFileLink,
		createDirectoryLink,
		getUserInfo,
		uploadNames,
		setProgressSink: vi.fn()
	}
}))

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }))

vi.mock("sonner", () => ({ toast: { error: toastError } }))

import { useReminderStore } from "@/features/shell/store/useReminderStore"
import { uploadAttachment, attachExistingDriveItem, preflightAttachments } from "@/features/chats/lib/attachments"
import { resetDotFilen } from "@/lib/dotFilen"
import { narrowItem } from "@/features/drive/lib/item"
import { useTransfersStore } from "@/features/transfers/store/useTransfersStore"
import { noop } from "@/lib/utils"
import { formatBytes } from "@filen/shared"
import { queryClient } from "@/queries/client"
import { ACCOUNT_QUERY_KEY, fetchAccount } from "@/queries/account"
import { driveListingQueryKey } from "@/features/drive/queries/drive"
import { testUuid } from "@/tests/support/uuid"
import { testUserInfo } from "@/tests/support/userInfo"

function mockDir(uuid: string): Dir {
	return {
		uuid: testUuid(uuid),
		parent: testUuid("root"),
		color: "default",
		timestamp: 0n,
		favorited: false,
		meta: { type: "decoded", data: { name: uuid } }
	}
}

function mockBrowserFile(name = "photo.jpg", size = 1_024): File {
	return new File([new Uint8Array(size)], name)
}

function mockSdkFile(overrides: Partial<SdkFile> = {}): SdkFile {
	return {
		uuid: testUuid("uploaded"),
		stableUUID: undefined,
		parent: testUuid("chat-uploads"),
		size: 1_024n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 1_700_000_000_000n,
		chunks: 1n,
		canMakeThumbnail: true,
		meta: {
			type: "decoded",
			data: {
				name: "photo.jpg",
				mime: "image/jpeg",
				modified: 1_700_000_000_000n,
				size: 1_024n,
				key: "the-decrypted-key",
				version: 2
			}
		},
		...overrides
	}
}

function mockFilePublicLink(overrides: Partial<FilePublicLink> = {}): FilePublicLink {
	return {
		linkUuid: testUuid("link"),
		password: { type: "none" },
		expiration: "never",
		downloadable: true,
		salt: "",
		...overrides
	}
}

function mockDirPublicLinkRW(overrides: Partial<DirPublicLinkRW> = {}): DirPublicLinkRW {
	return {
		linkUuid: testUuid("link"),
		linkKey: "the-dir-link-key",
		linkKeyVersion: 1,
		password: { type: "none" },
		expiration: "never",
		enableDownload: true,
		salt: "",
		...overrides
	}
}

beforeEach(async () => {
	vi.clearAllMocks()
	// A server read this page, as the boot's account query makes: the cached figures below count as recent.
	getUserInfo.mockResolvedValueOnce(testUserInfo({}))
	await fetchAccount()
	getUserInfo.mockClear()
	useTransfersStore.setState({ transfers: [] })
	// The `.filen` resolver memoizes the uploads-directory uuid for the tab's lifetime, so without this the
	// directory-creation tests can only ever pass in the one order where they run before the memo is
	// warm — which is why two of them failed under shuffle.
	resetDotFilen()
	// A fresh account unless a test says otherwise: neither `.filen` nor chat-uploads exists yet.
	findDirectoryUuid.mockResolvedValue(undefined)
	// Room to spare: the quota pre-flight passes from the cache without a read.
	queryClient.setQueryData(ACCOUNT_QUERY_KEY, { storageUsed: 0n, maxStorage: 1n << 40n })
})

afterEach(() => {
	vi.clearAllMocks()
})

describe("preflightAttachments", () => {
	beforeEach(() => {
		uploadNames.mockImplementation(fakeUploadNames)
	})

	it("leaves Icon\\r out and names a refused name by its encoding, in the same call as the quota read", async () => {
		const files = await preflightAttachments([mockBrowserFile("Icon\r", 1), mockBrowserFile("a:b.jpg", 1_024)])

		expect(uploadNames).toHaveBeenCalledExactlyOnceWith(["Icon\r", "a:b.jpg"])
		expect(files.map(file => [file.name, file.size])).toEqual([["a：b.jpg", 1_024]])
	})

	it("passes a pick that fits the cached account without an account read", async () => {
		const files = [mockBrowserFile("a.jpg", 1_024), mockBrowserFile("b.jpg", 1_024)]

		expect(await preflightAttachments(files)).toEqual(files)
		expect(getUserInfo).not.toHaveBeenCalled()
		expect(toastError).not.toHaveBeenCalled()
	})

	it("checks the pick as one total: refused after exactly one fresh read, with a single message", async () => {
		// Each file alone fits; together they do not.
		queryClient.setQueryData(ACCOUNT_QUERY_KEY, { storageUsed: 1_000n, maxStorage: 2_500n })
		getUserInfo.mockResolvedValueOnce(testUserInfo({ storageUsed: 1_000n, maxStorage: 2_500n }))

		expect(await preflightAttachments([mockBrowserFile("a.jpg", 1_024), mockBrowserFile("b.jpg", 1_024)])).toEqual([])
		expect(getUserInfo).toHaveBeenCalledOnce()
		// On the storage-full dialog every refusal shows, not a toast.
		expect(useReminderStore.getState().storageFullDetail).toContain(formatBytes(2_048))
		expect(toastError).not.toHaveBeenCalled()
		expect(createDirectory).not.toHaveBeenCalled()
		expect(uploadFile).not.toHaveBeenCalled()
	})
})

describe("uploadAttachment", () => {
	it("returns an error outcome when the chat-uploads directory itself can't be created/found", async () => {
		createDirectory.mockRejectedValueOnce(new Error("parent directory not found"))

		const outcome = await uploadAttachment(mockBrowserFile())

		expect(outcome.status).toBe("error")
		expect(uploadFile).not.toHaveBeenCalled()
	})

	it("uploads into the idempotent .filen/chat-uploads directory, then creates a link and returns its url", async () => {
		createDirectory.mockResolvedValueOnce(mockDir("dot-filen")).mockResolvedValueOnce(mockDir("chat-uploads"))
		const uploaded = mockSdkFile()
		uploadFile.mockResolvedValueOnce(uploaded)
		const link = mockFilePublicLink()
		createFileLink.mockResolvedValueOnce(link)

		const outcome = await uploadAttachment(mockBrowserFile())

		// `.filen` is found missing; the chat-uploads under a `.filen` just created needs no find.
		expect(findDirectoryUuid).toHaveBeenCalledExactlyOnceWith(null, ".filen")
		expect(createDirectory).toHaveBeenNthCalledWith(1, null, ".filen")
		expect(createDirectory).toHaveBeenNthCalledWith(2, testUuid("dot-filen"), "chat-uploads")
		expect(uploadFile).toHaveBeenCalledOnce()
		expect(uploadFile.mock.calls[0]?.[0]).toBe(testUuid("chat-uploads"))
		expect(createFileLink).toHaveBeenCalledOnce()
		expect(outcome.status).toBe("success")
		expect(outcome.status === "success" && outcome.url.startsWith("https://app.filen.io/f/")).toBe(true)
		// The composer pre-flights the pick; the upload itself never reads the account, only patches it.
		expect(getUserInfo).not.toHaveBeenCalled()
		expect(queryClient.getQueryData<UserInfo>(ACCOUNT_QUERY_KEY)?.storageUsed).toBe(1_024n)
		// Nobody browses the chat-uploads directory, so the upload leaves no listing behind for it.
		expect(queryClient.getQueryData(driveListingQueryKey({ variant: "drive", uuid: testUuid("chat-uploads") }))).toBeUndefined()
	})

	it("uploads into an existing .filen/chat-uploads found by name, creating nothing", async () => {
		findDirectoryUuid.mockResolvedValueOnce(testUuid("dot-filen")).mockResolvedValueOnce(testUuid("chat-uploads"))
		uploadFile.mockResolvedValueOnce(mockSdkFile())
		createFileLink.mockResolvedValueOnce(mockFilePublicLink())

		expect((await uploadAttachment(mockBrowserFile())).status).toBe("success")

		expect(findDirectoryUuid.mock.calls).toEqual([
			[null, ".filen"],
			[testUuid("dot-filen"), "chat-uploads"]
		])
		expect(createDirectory).not.toHaveBeenCalled()
		expect(uploadFile.mock.calls[0]?.[0]).toBe(testUuid("chat-uploads"))
	})

	it("creates the link straight away, with no link-status read, for the just-uploaded file", async () => {
		createDirectory.mockResolvedValueOnce(mockDir("dot-filen")).mockResolvedValueOnce(mockDir("chat-uploads"))
		uploadFile.mockResolvedValueOnce(mockSdkFile())
		createFileLink.mockResolvedValueOnce(mockFilePublicLink())

		const outcome = await uploadAttachment(mockBrowserFile())

		expect(getFileLinkStatus).not.toHaveBeenCalled()
		expect(createFileLink).toHaveBeenCalledOnce()
		expect(outcome.status).toBe("success")
	})

	it("uploads under a unique name so a repeated name never versions an earlier attachment", async () => {
		createDirectory.mockResolvedValueOnce(mockDir("dot-filen")).mockResolvedValueOnce(mockDir("chat-uploads"))
		uploadFile.mockResolvedValueOnce(mockSdkFile())
		createFileLink.mockResolvedValueOnce(mockFilePublicLink())
		// Past any stamp an earlier test issued, so the stamp is exactly this clock.
		vi.spyOn(Date, "now").mockReturnValue(9_000_000_000_123)

		try {
			await uploadAttachment(mockBrowserFile("image.png", 2_048))
		} finally {
			vi.mocked(Date.now).mockRestore()
		}

		const sent = uploadFile.mock.calls[0]?.[2]

		expect(sent?.name).toBe("image.9000000000123.png")
		expect(sent?.size).toBe(2_048)
		// The transfers panel keeps the name the user picked.
		expect(useTransfersStore.getState().transfers[0]?.name).toBe("image.png")
	})

	it("gives same-name uploads started in one millisecond distinct names", async () => {
		createDirectory.mockResolvedValueOnce(mockDir("dot-filen")).mockResolvedValueOnce(mockDir("chat-uploads"))
		uploadFile.mockResolvedValueOnce(mockSdkFile()).mockResolvedValueOnce(mockSdkFile())
		createFileLink.mockResolvedValueOnce(mockFilePublicLink()).mockResolvedValueOnce(mockFilePublicLink())

		await Promise.all([uploadAttachment(mockBrowserFile("image.png")), uploadAttachment(mockBrowserFile("image.png"))])

		const names = uploadFile.mock.calls.map(call => call[2].name)

		expect(new Set(names).size).toBe(2)
	})

	it("keeps a long name within the drive's 255 bytes", async () => {
		createDirectory.mockResolvedValueOnce(mockDir("dot-filen")).mockResolvedValueOnce(mockDir("chat-uploads"))
		uploadFile.mockResolvedValueOnce(mockSdkFile())
		createFileLink.mockResolvedValueOnce(mockFilePublicLink())

		// 253 bytes.
		await uploadAttachment(mockBrowserFile(`${"あ".repeat(83)}.mp4`))

		const name = uploadFile.mock.calls[0]?.[2].name ?? ""

		expect(name).toMatch(/^あ+\.\d{13}\.mp4$/)
		expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(255)
	})

	it("shares one directory lookup across a multi-file pick's concurrent uploads", async () => {
		createDirectory.mockResolvedValueOnce(mockDir("dot-filen")).mockResolvedValueOnce(mockDir("chat-uploads"))
		uploadFile.mockResolvedValueOnce(mockSdkFile()).mockResolvedValueOnce(mockSdkFile()).mockResolvedValueOnce(mockSdkFile())
		createFileLink
			.mockResolvedValueOnce(mockFilePublicLink())
			.mockResolvedValueOnce(mockFilePublicLink())
			.mockResolvedValueOnce(mockFilePublicLink())

		const outcomes = await Promise.all([
			uploadAttachment(mockBrowserFile("a.jpg")),
			uploadAttachment(mockBrowserFile("b.jpg")),
			uploadAttachment(mockBrowserFile("c.jpg"))
		])

		expect(createDirectory).toHaveBeenCalledTimes(2)
		expect(findDirectoryUuid).toHaveBeenCalledOnce()
		expect(uploadFile.mock.calls.map(call => call[0])).toEqual([
			testUuid("chat-uploads"),
			testUuid("chat-uploads"),
			testUuid("chat-uploads")
		])
		expect(outcomes.every(outcome => outcome.status === "success")).toBe(true)
	})

	it("retries the directory lookup after a failed one instead of memoizing the failure", async () => {
		createDirectory
			.mockRejectedValueOnce(new Error("network down"))
			.mockResolvedValueOnce(mockDir("dot-filen"))
			.mockResolvedValueOnce(mockDir("chat-uploads"))
		uploadFile.mockResolvedValueOnce(mockSdkFile())
		createFileLink.mockResolvedValueOnce(mockFilePublicLink())

		expect((await uploadAttachment(mockBrowserFile())).status).toBe("error")
		expect((await uploadAttachment(mockBrowserFile())).status).toBe("success")
		expect(createDirectory).toHaveBeenCalledTimes(3)
	})

	it("never lets a lookup that resolves after a reset re-seed the memo", async () => {
		let resolveDotFilen: (dir: Dir) => void = noop
		createDirectory
			.mockReturnValueOnce(
				new Promise<Dir>(resolve => {
					resolveDotFilen = resolve
				})
			)
			.mockResolvedValueOnce(mockDir("old-uploads"))
			.mockResolvedValueOnce(mockDir("dot-filen"))
			.mockResolvedValueOnce(mockDir("new-uploads"))
		uploadFile.mockResolvedValueOnce(mockSdkFile()).mockResolvedValueOnce(mockSdkFile())
		createFileLink.mockResolvedValueOnce(mockFilePublicLink()).mockResolvedValueOnce(mockFilePublicLink())

		const stale = uploadAttachment(mockBrowserFile())

		resetDotFilen()
		resolveDotFilen(mockDir("old-dot-filen"))
		await stale

		await uploadAttachment(mockBrowserFile())

		expect(uploadFile.mock.calls.map(call => call[0])).toEqual([testUuid("old-uploads"), testUuid("new-uploads")])
	})

	it("surfaces the SERVER's own error label, unaltered, when link creation is premium-gated (the FREE e2e account's expected path)", async () => {
		createDirectory.mockResolvedValueOnce(mockDir("dot-filen")).mockResolvedValueOnce(mockDir("chat-uploads"))
		uploadFile.mockResolvedValueOnce(mockSdkFile())
		createFileLink.mockRejectedValueOnce({ species: "sdk", label: "Please upgrade to premium.", message: "premium required" })

		const outcome = await uploadAttachment(mockBrowserFile())

		expect(outcome).toEqual({
			status: "error",
			dto: { species: "sdk", label: "Please upgrade to premium.", message: "premium required" }
		})
	})

	it("returns an error outcome, never calling createFileLink, when the upload itself fails", async () => {
		createDirectory.mockResolvedValueOnce(mockDir("dot-filen")).mockResolvedValueOnce(mockDir("chat-uploads"))
		uploadFile.mockRejectedValueOnce(new Error("network down"))

		const outcome = await uploadAttachment(mockBrowserFile())

		expect(outcome.status).toBe("error")
		expect(getFileLinkStatus).not.toHaveBeenCalled()
		expect(createFileLink).not.toHaveBeenCalled()
	})

	it("reports a cancelled upload as cancelled, leaving no transfer row and creating no link", async () => {
		createDirectory.mockResolvedValueOnce(mockDir("dot-filen")).mockResolvedValueOnce(mockDir("chat-uploads"))
		uploadFile.mockRejectedValueOnce({
			species: "sdk",
			kind: "Cancelled",
			label: "Operation was cancelled",
			message: "Operation was cancelled"
		})

		expect(await uploadAttachment(mockBrowserFile())).toEqual({ status: "cancelled" })
		expect(useTransfersStore.getState().transfers).toEqual([])
		expect(createFileLink).not.toHaveBeenCalled()
	})
})

describe("attachExistingDriveItem", () => {
	it("skips upload entirely and creates a fresh link for an item with none yet", async () => {
		const item = narrowItem(mockSdkFile())
		getFileLinkStatus.mockResolvedValueOnce(undefined)
		createFileLink.mockResolvedValueOnce(mockFilePublicLink())

		const outcome = await attachExistingDriveItem(item)

		expect(uploadFile).not.toHaveBeenCalled()
		expect(createFileLink).toHaveBeenCalledOnce()
		expect(outcome.status).toBe("success")
	})

	it("reuses an existing link's url without creating a second one", async () => {
		const item = narrowItem(mockSdkFile())
		getFileLinkStatus.mockResolvedValueOnce(mockFilePublicLink())

		const outcome = await attachExistingDriveItem(item)

		expect(createFileLink).not.toHaveBeenCalled()
		expect(outcome.status).toBe("success")
	})

	it("builds a DIRECTORY-shaped (/d/) url for a directory item, via createDirectoryLink", async () => {
		const item = narrowItem(mockDir("shared-dir"))
		getDirectoryLinkStatus.mockResolvedValueOnce(undefined)
		createDirectoryLink.mockResolvedValueOnce(mockDirPublicLinkRW())

		const outcome = await attachExistingDriveItem(item)

		expect(createDirectoryLink).toHaveBeenCalledOnce()
		expect(outcome.status).toBe("success")
		expect(outcome.status === "success" && outcome.url.startsWith("https://app.filen.io/d/")).toBe(true)
	})
})
