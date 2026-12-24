// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, renderHook, waitFor } from "@testing-library/react"
import { onlineManager } from "@tanstack/react-query"
import type { VideoProbe } from "@filen/shared/videos"
import { mergeProbe } from "@/features/videos/lib/probeService.logic"
import type { VideoFileRef, VideoPartView } from "@/workers/videoIndex/view.logic"

// The detail page offline, over the real probe service and NFO reader: what the device holds is shown, nothing is
// asked of the network, and what it lacks is read once the connection is back.

const { sdkApi, playableFiles, storedFiles } = vi.hoisted(() => ({
	storedFiles: new Set<string>(),
	sdkApi: { readVideoProbe: vi.fn(), downloadFileBytes: vi.fn() },
	playableFiles: vi.fn((ids: string[]) => Promise.resolve(ids.map(id => ({ uuid: id, stableUUID: id, size: 10n }))))
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi }))
vi.mock("@/lib/storage/adapter", async () => (await import("@/tests/support/memoryKv")).memoryKv().kv)
vi.mock("@/features/offline/lib/offlineStore", () => ({ isStoredFile: (uuid: string) => storedFiles.has(uuid) }))
vi.mock("@/features/drive/lib/contentVerdicts", () => ({ adoptProbeRecords: vi.fn() }))
vi.mock("@/features/videos/lib/index", () => ({ videoLibrary: { playableFiles } }))
vi.mock("@/lib/media/playback/capabilities", () => ({ playbackCapabilities: {} }))
vi.mock("@/queries/client", async () => ({ queryClient: (await import("@/tests/testQueryClient")).createTestQueryClient() }))
vi.mock("@/queries/persist", () => ({ noDiskPersister: undefined }))

import { queryClient } from "@/queries/client"
import { queryClientWrapper } from "@/tests/testQueryClient"
import { useDetailProbeQuery, useNfoQuery } from "@/features/videos/queries/detail"
import { nfoRecords, resetNfoReader } from "@/features/videos/lib/nfoReader"
import { probeService } from "@/features/videos/lib/probeService"
import { probeRecords } from "@/features/videos/lib/records"

const PROBE = { container: "mp4", index: "none", durationSec: 60, video: null, audio: [], subs: [] } as unknown as VideoProbe
const NFO = new TextEncoder().encode("<movie><plot>From the file</plot></movie>")

function ref(uuid: string): VideoFileRef {
	return { stableUuid: uuid, uuid, name: uuid, size: 10 }
}

function part(uuid: string): VideoPartView {
	return { file: ref(uuid), unsupported: false } as unknown as VideoPartView
}

const wrapper = queryClientWrapper(queryClient)

beforeEach(() => {
	queryClient.mount()
	sdkApi.readVideoProbe.mockResolvedValue(PROBE)
	sdkApi.downloadFileBytes.mockResolvedValue(NFO)
	onlineManager.setOnline(false)
})

afterEach(() => {
	cleanup()
	queryClient.clear()
	queryClient.unmount()
	probeService.reset()
	resetNfoReader()
	storedFiles.clear()
	onlineManager.setOnline(true)
})

describe("detail page offline", () => {
	it("shows the stored probe and NFO without a request", async () => {
		probeRecords.put("stored", mergeProbe(null, "full", PROBE, 1))
		nfoRecords.put("stored", { nfo: { plot: "Stored", genres: [], cast: [] }, at: 1 })

		const probe = renderHook(() => useDetailProbeQuery(part("stored")), { wrapper })
		const nfo = renderHook(() => useNfoQuery(ref("stored")), { wrapper })

		await waitFor(() => {
			expect(probe.result.current.data).toEqual(PROBE)
			expect(nfo.result.current.data?.plot).toBe("Stored")
		})
		expect(sdkApi.readVideoProbe).not.toHaveBeenCalled()
		expect(sdkApi.downloadFileBytes).not.toHaveBeenCalled()
	})

	it("reads an NFO never read before from its stored copy", async () => {
		storedFiles.add("kept")

		const nfo = renderHook(() => useNfoQuery(ref("kept")), { wrapper })

		await waitFor(() => {
			expect(nfo.result.current.data?.plot).toBe("From the file")
		})
		expect(sdkApi.downloadFileBytes).toHaveBeenCalledTimes(1)
	})

	it("ends the wait for what was never read, and reads it once back online", async () => {
		const probe = renderHook(() => useDetailProbeQuery(part("fresh")), { wrapper })
		const nfo = renderHook(() => useNfoQuery(ref("fresh")), { wrapper })

		await waitFor(() => {
			expect(probe.result.current.data).toBeNull()
			expect(nfo.result.current.status).toBe("error")
		})
		expect(sdkApi.readVideoProbe).not.toHaveBeenCalled()
		expect(sdkApi.downloadFileBytes).not.toHaveBeenCalled()

		onlineManager.setOnline(true)

		await waitFor(() => {
			expect(probe.result.current.data).toEqual(PROBE)
			expect(nfo.result.current.data?.plot).toBe("From the file")
		})
		expect(sdkApi.readVideoProbe).toHaveBeenCalledTimes(1)
		expect(sdkApi.downloadFileBytes).toHaveBeenCalledTimes(1)
	})
})
