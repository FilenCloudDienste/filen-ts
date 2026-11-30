import type { DesktopOffline } from "@filen/shared/desktop"
import { describe, expect, it } from "vitest"
import {
	CHANNELS,
	DRAG_CALLS,
	dragChannel,
	FILE_PROVIDER_CALLS,
	fileProviderChannel,
	MOUNTS_CALLS,
	mountsChannel,
	OFFLINE_CALLS,
	offlineChannel,
	SYNC_CALLS,
	syncChannel,
	TRANSFERS_CALLS,
	transfersChannel
} from "../shared/channels.ts"

describe("channels", () => {
	it("drag channel names are unique against SYNC_CALLS, MOUNTS_CALLS, FILE_PROVIDER_CALLS and TRANSFERS_CALLS", () => {
		const names = [
			...Object.values(CHANNELS),
			...SYNC_CALLS.map(syncChannel),
			...MOUNTS_CALLS.map(mountsChannel),
			...FILE_PROVIDER_CALLS.map(fileProviderChannel),
			...TRANSFERS_CALLS.map(transfersChannel),
			...DRAG_CALLS.map(dragChannel),
			...OFFLINE_CALLS.map(offlineChannel)
		]

		expect(DRAG_CALLS).toEqual(["prepare", "begin", "release"])
		expect(CHANNELS.dragState).toBe("drag:state")
		expect(new Set(names).size).toBe(names.length)
	})

	it("OFFLINE_CALLS names every DesktopOffline method but onEvents", () => {
		const methods: Record<Exclude<keyof DesktopOffline, "onEvents">, true> = {
			mark: true,
			unmark: true,
			items: true,
			listDirectory: true,
			search: true,
			syncNow: true,
			retry: true,
			removeAll: true
		}

		expect([...OFFLINE_CALLS].sort()).toEqual(Object.keys(methods).sort())
		expect(offlineChannel("mark")).toBe("offline:call:mark")
		expect(CHANNELS.offlineSubscribe).toBe("offline:subscribe")
		expect(CHANNELS.offlineEvents).toBe("offline:events")
	})
})
