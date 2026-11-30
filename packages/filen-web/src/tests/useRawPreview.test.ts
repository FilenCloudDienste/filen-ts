// @vitest-environment jsdom

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest"
import { createElement, type ReactNode } from "react"
import { act, renderHook, waitFor } from "@testing-library/react"
import type { AnyFile, LinkedFile } from "@filen/sdk-rs"
import { onlineManager } from "@tanstack/react-query"
import { linkedFileItem } from "@/tests/fixtures/sdk"
import type { ByteOrigin } from "@/lib/sdk/byteOrigin"
import type { RawPreviewResult } from "@/features/preview/lib/rawPreview.logic"

const preview = { type: "noPreview" } as const
const fetchRawPreview = vi.fn(() => Promise.resolve(preview))
const fetchLinkedRawPreviewAnon = vi.fn(() => Promise.resolve(preview))
const fetchOriginRawPreview = vi.fn(() => Promise.resolve(preview))
const cancelPreviewDownload = vi.fn()
const makeLocalRawPreview = vi.fn<(uuid: string, size: number, token: string) => Promise<RawPreviewResult | null>>()
const cancelLocal = vi.fn()
const stored = new Set<string>()

vi.mock("@/lib/sdk/client", () => ({
	sdkApi: { fetchRawPreview, fetchLinkedRawPreviewAnon, fetchOriginRawPreview, cancelPreviewDownload },
	threadCount: () => 1
}))

vi.mock("@/lib/sdk/thumbnailSdk", () => ({
	thumbnailSdk: { makeLocalRawPreview, cancel: cancelLocal }
}))

vi.mock("@/features/offline/lib/offlineStore", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/offline/lib/offlineStore")>()),
	isStoredFile: (uuid: string) => stored.has(uuid)
}))

const { useRawPreview } = await import("@/features/preview/hooks/useRawPreview")
const { PreviewAccessModeProvider } = await import("@/features/preview/lib/accessMode")
const { PreviewByteOriginProvider } = await import("@/features/preview/lib/accessMode")
const { clearPreviewCache } = await import("@/features/preview/lib/previewCache")

function makeItem(uuid: LinkedFile["uuid"], name: string, size = 90_000_000n) {
	return linkedFileItem(name, { uuid, mime: { Decrypted: "image/x-nikon-nef" }, size, chunks: 90n, canMakeThumbnail: true })
}

const item = makeItem("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "shot.NEF")

describe("useRawPreview", () => {
	beforeEach(() => {
		// Every test reads the same uuid; the session cache would otherwise answer all but the first.
		clearPreviewCache()
		fetchRawPreview.mockClear()
		fetchLinkedRawPreviewAnon.mockClear()
		fetchOriginRawPreview.mockClear()
		cancelPreviewDownload.mockClear()
		makeLocalRawPreview.mockReset()
		cancelLocal.mockClear()
		stored.clear()
	})

	afterEach(() => {
		onlineManager.setOnline(true)
	})

	it("authed reads the embedded preview through the authed worker method only", async () => {
		const { result } = renderHook(() => useRawPreview(item))

		await waitFor(() => {
			expect(result.current.status).toBe("success")
		})

		expect(result.current.status === "success" ? result.current.preview : null).toEqual(preview)
		expect(fetchRawPreview).toHaveBeenCalledTimes(1)
		expect(fetchLinkedRawPreviewAnon).not.toHaveBeenCalled()
	})

	it("anon (a public link) reads it through the UNAUTHENTICATED worker method only", async () => {
		const wrapper = ({ children }: { children: ReactNode }) => createElement(PreviewAccessModeProvider, { mode: "anon", children })
		const { result } = renderHook(() => useRawPreview(item), { wrapper })

		await waitFor(() => {
			expect(result.current.status).toBe("success")
		})

		expect(fetchLinkedRawPreviewAnon).toHaveBeenCalledTimes(1)
		expect(fetchRawPreview).not.toHaveBeenCalled()
	})

	it("cancels the in-flight extraction by its own token on unmount", async () => {
		fetchRawPreview.mockImplementationOnce(() => new Promise(() => undefined))
		const { unmount } = renderHook(() => useRawPreview(item))

		await waitFor(() => {
			expect(fetchRawPreview).toHaveBeenCalledTimes(1)
		})

		const token = (fetchRawPreview.mock.calls[0] as unknown[] | undefined)?.[1]
		unmount()

		expect(cancelPreviewDownload).toHaveBeenCalledWith(token)
	})

	// A favorite toggle or rename hands over a new object for the same uuid mid-fetch.
	it("keeps the in-flight extraction running when the same file arrives renamed", async () => {
		let finish: (value: typeof preview) => void = () => undefined
		fetchRawPreview.mockImplementationOnce(
			() =>
				new Promise(resolve => {
					finish = resolve
				})
		)

		const { result, rerender } = renderHook(({ current }) => useRawPreview(current), { initialProps: { current: item } })

		rerender({ current: makeItem(item.data.uuid, "renamed.NEF") })
		finish(preview)

		await waitFor(() => {
			expect(result.current.status).toBe("success")
		})

		expect(fetchRawPreview).toHaveBeenCalledTimes(1)
		expect(cancelPreviewDownload).not.toHaveBeenCalled()
	})

	it("cancels and refetches when the uuid changes", async () => {
		fetchRawPreview.mockImplementationOnce(() => new Promise(() => undefined))

		const { rerender } = renderHook(({ current }) => useRawPreview(current), { initialProps: { current: item } })

		rerender({ current: makeItem("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", "other.NEF") })

		await waitFor(() => {
			expect(fetchRawPreview).toHaveBeenCalledTimes(2)
		})

		expect(cancelPreviewDownload).toHaveBeenCalledTimes(1)
	})

	it("surfaces a worker rejection as the error state with a working retry", async () => {
		fetchRawPreview.mockImplementationOnce(() => Promise.reject(new Error("network down")))
		const { result } = renderHook(() => useRawPreview(item))

		await waitFor(() => {
			expect(result.current.status).toBe("error")
		})

		act(() => {
			result.current.refetch()
		})

		await waitFor(() => {
			expect(result.current.status).toBe("success")
		})
		expect(fetchRawPreview).toHaveBeenCalledTimes(2)
	})
	describe("a stored RAW", () => {
		const small = makeItem("cccccccc-cccc-cccc-cccc-cccccccccccc", "stored.NEF", 20_000_000n)
		const local = { type: "preview", blob: new Blob([new Uint8Array([1])], { type: "image/jpeg" }) } as const

		beforeEach(() => {
			stored.add(small.data.uuid)
		})

		async function settle(hook: { current: { status: string } }) {
			await waitFor(() => {
				expect(hook.current.status).toBe("success")
			})
		}

		it("offline, a stored RAW previews from the local copy", async () => {
			onlineManager.setOnline(false)
			makeLocalRawPreview.mockResolvedValue(local)

			const { result } = renderHook(() => useRawPreview(small))

			await settle(result)

			expect(result.current.status === "success" ? result.current.preview : null).toBe(local)
			expect(makeLocalRawPreview).toHaveBeenCalledWith(small.data.uuid, 20_000_000, expect.any(String))
			expect(fetchRawPreview).not.toHaveBeenCalled()
		})

		it("online, a stored RAW uses the SDK's ranged preview", async () => {
			const { result } = renderHook(() => useRawPreview(small))

			await settle(result)

			expect(makeLocalRawPreview).not.toHaveBeenCalled()
			expect(fetchRawPreview).toHaveBeenCalledTimes(1)
		})

		it("offline, a stored RAW above 64 MiB uses the SDK", async () => {
			onlineManager.setOnline(false)
			stored.add(item.data.uuid)

			const { result } = renderHook(() => useRawPreview(item))

			await settle(result)

			expect(makeLocalRawPreview).not.toHaveBeenCalled()
			expect(fetchRawPreview).toHaveBeenCalledTimes(1)
		})

		it("a 404 drops the uuid and reads through the SDK", async () => {
			onlineManager.setOnline(false)
			makeLocalRawPreview.mockResolvedValue(null)

			const { result } = renderHook(() => useRawPreview(small))

			await settle(result)

			expect(makeLocalRawPreview).toHaveBeenCalledTimes(1)
			expect(fetchRawPreview).toHaveBeenCalledTimes(1)
		})

		it("a failed local read reads through the SDK once", async () => {
			onlineManager.setOnline(false)
			makeLocalRawPreview.mockRejectedValue(new Error("decode failed"))

			const { result } = renderHook(() => useRawPreview(small))

			await settle(result)

			expect(fetchRawPreview).toHaveBeenCalledTimes(1)
		})

		it("a drive file served as an origin previews from the local copy", async () => {
			onlineManager.setOnline(false)
			makeLocalRawPreview.mockResolvedValue(local)

			const origin: ByteOrigin = { kind: "file", file: small.data as unknown as AnyFile }
			const wrapper = ({ children }: { children: ReactNode }) => createElement(PreviewByteOriginProvider, { origin, children })
			const { result } = renderHook(() => useRawPreview(small), { wrapper })

			await settle(result)

			expect(makeLocalRawPreview).toHaveBeenCalledTimes(1)
			expect(fetchOriginRawPreview).not.toHaveBeenCalled()
		})

		it("a public link's or an archive entry's RAW never reads locally", async () => {
			onlineManager.setOnline(false)

			const anon = ({ children }: { children: ReactNode }) => createElement(PreviewAccessModeProvider, { mode: "anon", children })
			const anonHook = renderHook(() => useRawPreview(small), { wrapper: anon })

			await settle(anonHook.result)

			const entry: ByteOrigin = {
				kind: "entry",
				reader: "r",
				entry: 0 as unknown as Extract<ByteOrigin, { kind: "entry" }>["entry"],
				size: 10,
				access: "mapped",
				anon: false,
				cacheKey: "k"
			}
			const inArchive = ({ children }: { children: ReactNode }) =>
				createElement(PreviewByteOriginProvider, { origin: entry, children })
			const entryHook = renderHook(() => useRawPreview(small), { wrapper: inArchive })

			await settle(entryHook.result)

			expect(fetchLinkedRawPreviewAnon).toHaveBeenCalledTimes(1)
			expect(fetchOriginRawPreview).toHaveBeenCalledTimes(1)
			expect(makeLocalRawPreview).not.toHaveBeenCalled()
		})

		it("an unmount cancels the local read by its token", async () => {
			onlineManager.setOnline(false)
			makeLocalRawPreview.mockImplementation(() => new Promise(() => undefined))

			const { unmount } = renderHook(() => useRawPreview(small))

			await waitFor(() => {
				expect(makeLocalRawPreview).toHaveBeenCalledTimes(1)
			})

			unmount()

			expect(cancelLocal).toHaveBeenCalledWith(makeLocalRawPreview.mock.calls[0]?.[2])
		})
	})
})
