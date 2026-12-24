// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { onlineManager } from "@tanstack/react-query"
import type { File, NormalDirsAndFiles, UuidStr } from "@filen/sdk-rs"
import { REACHABILITY_PROBE } from "@filen/shared/reachability"
import { convertedCopyName } from "@/features/drive/lib/copyName"

const { cancelPreviewDownload, listDirectory, nameExistsInDirectory, uploadFileBytes } = vi.hoisted(() => ({
	cancelPreviewDownload: vi.fn<(token: string) => Promise<void>>(() => Promise.resolve()),
	listDirectory: vi.fn<(target: unknown) => Promise<NormalDirsAndFiles>>(),
	nameExistsInDirectory: vi.fn<(parent: string | null, name: string) => Promise<boolean>>(),
	uploadFileBytes:
		vi.fn<(parent: string | null, data: Uint8Array, name: string, mime: string, options: { abortToken?: string }) => Promise<File>>()
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { cancelPreviewDownload, listDirectory, nameExistsInDirectory, uploadFileBytes } }))
vi.mock("@/queries/client", async () => ({ queryClient: (await import("@/tests/testQueryClient")).createTestQueryClient() }))
vi.mock("@/features/drive/lib/actions", () => ({ currentRootUuid: () => "root" }))
vi.mock("@/features/drive/lib/quota", () => ({
	checkUploadQuota: () => Promise.resolve({ status: "fits" }),
	quotaExceededMessage: () => ""
}))

import { queryClient } from "@/queries/client"
import { OFFLINE_QUERY_ERROR } from "@/queries/queryNow"
import { discardListingPatches, driveListingQueryOptions } from "@/features/drive/queries/drive"
import { OFFLINE_GIVE_UP_MS, uploadConvertedCopy } from "@/features/drive/lib/convertedCopy"
import { narrowItem } from "@/features/drive/lib/item"
import { socketAuthenticated } from "@/lib/sdk/socketSession"
import { testUuid } from "@/tests/support/uuid"

function mockFile(name: string, parent: UuidStr): File {
	return {
		uuid: testUuid(`converted-${name}`),
		stableUUID: undefined,
		parent,
		size: 3n,
		favorited: false,
		region: "",
		bucket: "",
		timestamp: 1_700_000_000_000n,
		chunks: 1n,
		canMakeThumbnail: false,
		meta: { type: "decoded", data: { name, mime: "application/msword", modified: 1n, size: 3n, key: "k", version: 2 } }
	}
}

describe("convertedCopyName", () => {
	it("takes the file's name with the new extension", async () => {
		expect(await convertedCopyName("report.doc", "docx", () => Promise.resolve(false))).toBe("report.docx")
		expect(await convertedCopyName("Template.DOT", "docx", () => Promise.resolve(false))).toBe("Template.docx")
		expect(await convertedCopyName("noextension", "docx", () => Promise.resolve(false))).toBe("noextension.docx")
	})

	it("counts on past taken names, never reusing one", async () => {
		const taken = new Set(["report.docx", "report (2).docx"])

		expect(await convertedCopyName("report.doc", "docx", name => Promise.resolve(taken.has(name)))).toBe("report (3).docx")
	})

	it("cuts the base to stay within the drive's 255 bytes, from the whole base for each counter", async () => {
		const free = () => Promise.resolve(false)

		expect(await convertedCopyName(`${"a".repeat(250)}.doc`, "docx", free)).toBe(`${"a".repeat(250)}.docx`)
		expect(await convertedCopyName(`${"a".repeat(251)}.doc`, "docx", free)).toBe(`${"a".repeat(250)}.docx`)
		expect(await convertedCopyName(`${"文".repeat(84)}.md`, "docx", free)).toBe(`${"文".repeat(83)}.docx`)

		const taken = new Set([`${"a".repeat(250)}.docx`, `${"a".repeat(246)} (2).docx`])

		expect(await convertedCopyName(`${"a".repeat(251)}.doc`, "docx", name => Promise.resolve(taken.has(name)))).toBe(
			`${"a".repeat(246)} (3).docx`
		)
	})
})

describe("uploadConvertedCopy", () => {
	const parent = testUuid("converted-parent")

	beforeEach(() => {
		queryClient.clear()
		discardListingPatches()
		socketAuthenticated()
		cancelPreviewDownload.mockClear()
		listDirectory.mockReset()
		nameExistsInDirectory.mockReset()
		uploadFileBytes.mockReset()
		uploadFileBytes.mockImplementation((_parent, _data, name) => Promise.resolve(mockFile(name, parent)))
	})

	afterEach(() => {
		vi.useRealTimers()
		onlineManager.setOnline(true)
	})

	it("uploads nothing offline, though the directory's names are held", async () => {
		const source = mockFile("report.doc", parent)

		listDirectory.mockResolvedValue({ dirs: [], files: [source] })
		await queryClient.query(driveListingQueryOptions("drive", parent))
		onlineManager.setOnline(false)

		expect(await uploadConvertedCopy(narrowItem(source), new Uint8Array(3), "docx")).toEqual({
			status: "error",
			dto: OFFLINE_QUERY_ERROR
		})
		expect(uploadFileBytes).not.toHaveBeenCalled()
	})

	// An upload begun online that answers only through `finish`.
	async function pendingSave(): Promise<{
		saving: ReturnType<typeof uploadConvertedCopy>
		settled: () => boolean
		finish: () => void
	}> {
		vi.useFakeTimers()

		const source = mockFile("report.doc", parent)
		const upload = Promise.withResolvers<File>()
		let settled = false

		listDirectory.mockResolvedValue({ dirs: [], files: [source] })
		uploadFileBytes.mockReturnValue(upload.promise)

		const saving = uploadConvertedCopy(narrowItem(source), new Uint8Array(3), "docx").finally(() => {
			settled = true
		})

		await vi.advanceTimersByTimeAsync(0)
		expect(uploadFileBytes).toHaveBeenCalledOnce()

		return {
			saving,
			settled: () => settled,
			finish: () => {
				upload.resolve(mockFile("report.docx", parent))
			}
		}
	}

	it("rides out a drop that the repeated reachability check heals, however late it answers", async () => {
		const { saving, settled, finish } = await pendingSave()

		onlineManager.setOnline(false)
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.unreachableIntervalMs + REACHABILITY_PROBE.timeoutMs)
		onlineManager.setOnline(true)
		await vi.advanceTimersByTimeAsync(OFFLINE_GIVE_UP_MS * 2)

		expect(settled()).toBe(false)
		expect(cancelPreviewDownload).not.toHaveBeenCalled()

		finish()
		expect(await saving).toMatchObject({ status: "saved", name: "report.docx" })
	})

	it("ends an upload whose connection stays away", async () => {
		const { saving } = await pendingSave()

		onlineManager.setOnline(false)
		await vi.advanceTimersByTimeAsync(OFFLINE_GIVE_UP_MS)

		expect(await saving).toEqual({ status: "error", dto: OFFLINE_QUERY_ERROR })
		expect(cancelPreviewDownload).toHaveBeenCalledExactlyOnceWith(uploadFileBytes.mock.calls[0]?.[4].abortToken)
	})

	it("does not count the time in a hidden tab, which repeats no reachability check", async () => {
		const { saving, settled } = await pendingSave()
		const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")

		onlineManager.setOnline(false)
		await vi.advanceTimersByTimeAsync(OFFLINE_GIVE_UP_MS * 2)
		expect(settled()).toBe(false)

		visibility.mockReturnValue("visible")
		document.dispatchEvent(new Event("visibilitychange"))
		await vi.advanceTimersByTimeAsync(OFFLINE_GIVE_UP_MS)

		expect(await saving).toEqual({ status: "error", dto: OFFLINE_QUERY_ERROR })
	})

	it("answers every candidate from the directory's current cached listing, without a name lookup", async () => {
		const source = mockFile("report.doc", parent)

		listDirectory.mockResolvedValue({
			dirs: [],
			files: [source, mockFile("Report.DOCX", parent), mockFile("report (2).docx", parent), mockFile("report (3).docx", parent)]
		})
		await queryClient.query(driveListingQueryOptions("drive", parent))

		const outcome = await uploadConvertedCopy(narrowItem(source), new Uint8Array(3), "docx")

		expect(outcome).toMatchObject({ status: "saved", name: "report (4).docx" })
		expect(listDirectory).toHaveBeenCalledOnce()
		expect(nameExistsInDirectory).not.toHaveBeenCalled()
		expect(uploadFileBytes).toHaveBeenCalledOnce()
	})

	it("answers an error outcome when the directory's names cannot be read, uploading nothing", async () => {
		listDirectory.mockRejectedValue(new Error("parent gone"))

		const outcome = await uploadConvertedCopy(narrowItem(mockFile("report.doc", parent)), new Uint8Array(3), "docx")

		expect(outcome.status).toBe("error")
		expect(outcome.status === "error" ? outcome.dto : null).not.toBeNull()
		expect(uploadFileBytes).not.toHaveBeenCalled()
	})
})
