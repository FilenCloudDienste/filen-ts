// @vitest-environment jsdom

// A real caller of the preview stream seam, for a file the desktop offline store holds: it streams from the store's
// copy and lets go of it by its own id, with no message to the service worker either way.
import { afterEach, expect, it, vi } from "vitest"
import type { DriveItem } from "@/features/drive/lib/item"

const { registerWithSw } = vi.hoisted(() => ({ registerWithSw: vi.fn() }))

vi.mock("@/features/drive/lib/saveDownload", () => ({ registerWithSw, holdWorkerAlive: vi.fn(), sendToSw: vi.fn() }))
vi.mock("@/lib/sdk/client", () => ({ sdkApi: {} }))
vi.mock("@/features/drive/lib/download", () => ({ narrowToAnyFile: (item: DriveItem) => item.data }))
vi.mock("@/features/offline/lib/offlineStore", () => ({
	isStoredFile: (uuid: string) => uuid === "file-uuid",
	onOfflineChanged: () => () => undefined
}))

import { renderHook, waitFor } from "@testing-library/react"
import { usePreviewStreamUrl } from "@/features/preview/hooks/usePreviewStreamUrl"

afterEach(() => {
	Reflect.deleteProperty(navigator, "serviceWorker")
})

it("a real caller (usePreviewStreamUrl) releases a local stream without a message", async () => {
	const controller = { postMessage: vi.fn() }

	Object.defineProperty(navigator, "serviceWorker", { value: Object.assign(new EventTarget(), { controller }), configurable: true })

	const item = { type: "file", data: { uuid: "file-uuid", size: 4_096n } } as unknown as DriveItem
	const { result, unmount } = renderHook(() => usePreviewStreamUrl(item, "clip.mp4", "video/mp4"))

	await waitFor(() => {
		expect(result.current.status).toBe("success")
	})

	const url = result.current.status === "success" ? result.current.url : ""

	expect(url.startsWith("/__offline/file-uuid?type=video%2Fmp4#")).toBe(true)

	unmount()
	// The last holder's release runs after the current task.
	await new Promise(resolve => setTimeout(resolve, 0))

	expect(registerWithSw).not.toHaveBeenCalled()
	expect(controller.postMessage).not.toHaveBeenCalled()
})
