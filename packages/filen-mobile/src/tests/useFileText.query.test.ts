import { vi, describe, it, expect, beforeEach } from "vitest"

const { mockResolveFile, mockUseQuery } = vi.hoisted(() => ({
	mockResolveFile: vi.fn(),
	mockUseQuery: vi.fn()
}))

vi.mock("@tanstack/react-query", () => ({ useQuery: mockUseQuery }))

vi.mock("react-native-quick-crypto", async () => await import("@/tests/mocks/reactNativeQuickCrypto"))

vi.mock("@filen/shared", async () => await import("@/tests/mocks/filenShared"))

vi.mock("@filen/sdk-rs", async () => await import("@/tests/mocks/sdkRs"))

vi.mock("@/queries/fileSource", () => ({
	resolveFile: mockResolveFile,
	fileSourceKey: (source: unknown) => source
}))

import { fetchData, useFileTextQuery } from "@/queries/useFileText.query"
import { type UseFileTextQueryParams } from "@/queries/useFileText.query"

/** Create a minimal File-like object whose bytes() resolves to the given content. */
function makeFileLike(content: string | Uint8Array) {
	return {
		bytes: vi.fn().mockResolvedValue(typeof content === "string" ? new TextEncoder().encode(content) : content),
		exists: true,
		uri: "file:///cache/test.txt"
	}
}

describe("fetchData (useFileText.query)", () => {
	beforeEach(() => {
		mockResolveFile.mockReset()
	})

	it("decodes the file's bytes as UTF-8", async () => {
		const content = "hello from the file — with UTF-8: 【,】, 『,』"
		mockResolveFile.mockResolvedValueOnce(makeFileLike(content))

		const params: UseFileTextQueryParams = {
			type: "external",
			data: { url: "https://cdn.example.com/note.txt", name: "note.txt" }
		}
		const result = await fetchData(params)

		expect(result).toBe(content)
	})

	it("returns an empty string for an empty file", async () => {
		mockResolveFile.mockResolvedValueOnce(makeFileLike(""))

		const params: UseFileTextQueryParams = {
			type: "external",
			data: { url: "https://cdn.example.com/empty.txt", name: "empty.txt" }
		}
		const result = await fetchData(params)

		expect(result).toBe("")
	})

	it("never throws on undecodable bytes — lossy replacement instead (AppleDouble sidecar regression)", async () => {
		// AppleDouble magic + an invalid UTF-8 sequence: file.text() used to throw the iOS
		// "text encoding of its contents can't be determined" Cocoa error for this shape.
		mockResolveFile.mockResolvedValueOnce(makeFileLike(new Uint8Array([0x00, 0x05, 0x16, 0x07, 0xff, 0xfe, 0x41])))

		const params: UseFileTextQueryParams = {
			type: "external",
			data: { url: "https://cdn.example.com/._sidecar.txt", name: "._sidecar.txt" }
		}
		const result = await fetchData(params)

		expect(result.includes("\u0000")).toBe(true)
		expect(result.includes("�")).toBe(true)
		expect(result.endsWith("A")).toBe(true)
	})

	it("propagates an error thrown by resolveFile", async () => {
		mockResolveFile.mockRejectedValueOnce(new Error("Drive item not found or is not a file"))

		const params: UseFileTextQueryParams = { type: "drive", data: { uuid: "ghost-uuid" } }

		await expect(fetchData(params)).rejects.toThrow("Drive item not found or is not a file")
	})

	it("forwards the AbortSignal to resolveFile", async () => {
		const content = "signal test"
		mockResolveFile.mockResolvedValueOnce(makeFileLike(content))

		const signal = new AbortController().signal
		const params: UseFileTextQueryParams = {
			type: "external",
			data: { url: "https://cdn.example.com/x.txt", name: "x.txt" }
		}

		await fetchData({ ...params, signal })

		expect(mockResolveFile).toHaveBeenCalledWith({ ...params, signal }, signal)
	})

	it("reads the resolved file's bytes exactly once", async () => {
		const fileLike = makeFileLike("exactly once")
		mockResolveFile.mockResolvedValueOnce(fileLike)

		const params: UseFileTextQueryParams = {
			type: "drive",
			data: { uuid: "some-uuid" }
		}

		await fetchData(params)

		expect(fileLike.bytes).toHaveBeenCalledOnce()
	})
})

describe("useFileTextQuery", () => {
	const params: UseFileTextQueryParams = { type: "drive", data: { uuid: "some-uuid" } }

	it("fetches unless the caller disables it", () => {
		useFileTextQuery(params)
		useFileTextQuery(params, { enabled: false })

		expect(mockUseQuery.mock.calls.map(([options]) => options.enabled)).toEqual([true, false])
	})
})
