import { vi, describe, it, expect, beforeEach } from "vitest"

const { mockCacheMap, mockGetCachedMetadata, mockGet, mockGetMetadata, mockQuerySet } = vi.hoisted(() => ({
	mockCacheMap: new Map<string, unknown>(),
	mockGetCachedMetadata: vi.fn(),
	mockGet: vi.fn(),
	mockGetMetadata: vi.fn(),
	mockQuerySet: vi.fn()
}))

vi.mock("@filen/shared", async () => await import("@/tests/mocks/filenShared"))

vi.mock("@filen/sdk-rs", async () => await import("@/tests/mocks/sdkRs"))

vi.mock("@/lib/cache", () => ({
	default: {
		uuidToAnyDriveItem: mockCacheMap
	}
}))

vi.mock("@/lib/fileCache", () => ({
	default: {}
}))

vi.mock("@/queries/client", () => ({
	queryUpdater: {
		set: mockQuerySet,
		get: vi.fn()
	}
}))

vi.mock("@/features/audio/audioCache", () => ({
	default: {
		getCachedMetadata: mockGetCachedMetadata,
		getMetadata: mockGetMetadata,
		get: mockGet
	},
	// A cover path containing "missing" stands for an evicted cover file.
	isMetadataServable: (data: { pictureUri?: string | null } | null | undefined) => !!data && !data.pictureUri?.includes("missing")
}))

import { type Query } from "@tanstack/react-query"
import { sortParams } from "@filen/shared"
import {
	BASE_QUERY_KEY,
	NULL_METADATA_RETRY_MS,
	cachedAudioMetadataQuerySet,
	fetchData,
	refetchUnlessServable
} from "@/features/audio/queries/useCachedAudioMetadata.query"
import { fetchData as fetchFullData } from "@/features/audio/queries/useAudioMetadata.query"
import { type Metadata } from "@/features/audio/audioCache"
import { fileSourceItems } from "@/tests/fixtures/driveItems"

const { makeFileItem } = fileSourceItems({ file: "track.mp3", sharedFile: "shared.mp3", sharedRootFile: "root.mp3" }, "audio/mpeg")

const METADATA: NonNullable<Metadata> = {
	title: "Row Title",
	artist: "Row Artist",
	album: null,
	date: null,
	duration: 10,
	pictureUri: null,
	pictureBlurhash: null,
	cachedAt: 1
}

function queryState(state: { status: "success" | "error" | "pending"; data?: Metadata; dataUpdatedAt?: number }): Query<Metadata, Error> {
	return { state: { dataUpdatedAt: 0, ...state } } as unknown as Query<Metadata, Error>
}

describe("useCachedAudioMetadata.query", () => {
	beforeEach(() => {
		mockCacheMap.clear()
		mockGetCachedMetadata.mockReset().mockResolvedValue(null)
		mockGet.mockReset()
		mockGetMetadata.mockReset().mockResolvedValue(METADATA)
		mockQuerySet.mockReset()
	})

	describe("fetchData (list rows)", () => {
		it("reads the sidecar only and never starts a download on a missing sidecar", async () => {
			const item = makeFileItem("row-uuid")

			mockCacheMap.set("row-uuid", item)

			await expect(fetchData({ type: "drive", data: { uuid: "row-uuid" } })).resolves.toBeNull()

			expect(mockGetCachedMetadata).toHaveBeenCalledWith({ item: { type: "drive", data: item } })
			expect(mockGet).not.toHaveBeenCalled()
			expect(mockGetMetadata).not.toHaveBeenCalled()
		})

		it("throws when the drive item cannot be resolved", async () => {
			await expect(fetchData({ type: "drive", data: { uuid: "unknown" } })).rejects.toThrow("Drive item not found or is not a file")
		})
	})

	describe("cachedAudioMetadataQuerySet (sidecar written)", () => {
		it("writes the metadata into the row query for that uuid", () => {
			cachedAudioMetadataQuerySet({ uuid: "row-uuid", metadata: METADATA })

			expect(mockQuerySet).toHaveBeenCalledWith([BASE_QUERY_KEY, sortParams({ type: "drive", data: { uuid: "row-uuid" } })], METADATA)
		})

		it("skips null metadata", () => {
			cachedAudioMetadataQuerySet({ uuid: "row-uuid", metadata: null })

			expect(mockQuerySet).not.toHaveBeenCalled()
		})

		it("is fed by the drive preview's full load", async () => {
			mockCacheMap.set("preview-uuid", makeFileItem("preview-uuid"))

			await fetchFullData({ type: "drive", data: { uuid: "preview-uuid" } })

			expect(mockQuerySet).toHaveBeenCalledWith(
				[BASE_QUERY_KEY, sortParams({ type: "drive", data: { uuid: "preview-uuid" } })],
				METADATA
			)
		})
	})

	describe("refetchUnlessServable", () => {
		it("does not refetch null metadata within the retry window", () => {
			expect(
				refetchUnlessServable(
					queryState({ status: "success", data: null, dataUpdatedAt: 1_000 }),
					1_000 + NULL_METADATA_RETRY_MS - 1
				)
			).toBe(false)
		})

		it("retries null metadata once the window passed", () => {
			expect(
				refetchUnlessServable(queryState({ status: "success", data: null, dataUpdatedAt: 1_000 }), 1_000 + NULL_METADATA_RETRY_MS)
			).toBe("always")
		})

		it("never refetches servable metadata", () => {
			expect(refetchUnlessServable(queryState({ status: "success", data: METADATA }), Number.MAX_SAFE_INTEGER)).toBe(false)
		})

		it("refetches when the cover file is gone", () => {
			expect(refetchUnlessServable(queryState({ status: "success", data: { ...METADATA, pictureUri: "file:///missing.jpg" } }))).toBe(
				"always"
			)
		})

		it("refetches after an error or before any data", () => {
			expect(refetchUnlessServable(queryState({ status: "error" }))).toBe("always")
			expect(refetchUnlessServable(queryState({ status: "pending" }))).toBe("always")
		})
	})
})
