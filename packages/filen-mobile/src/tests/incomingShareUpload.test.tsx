// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach } from "vitest"
import { act, cleanup, render } from "@testing-library/react"

const h = vi.hoisted(() => ({
	payloads: [] as { contentUri: string; originalName: string }[],
	held: [] as unknown[],
	read: vi.fn(async (): Promise<unknown[]> => []),
	upload: null as (() => Promise<void>) | null,
	goBack: vi.fn(),
	transfersUpload: vi.fn(async (_params: { name: string; localFileOrDir: { uri: string } }) => ({})),
	choose: vi.fn(async (): Promise<string | null> => null),
	selectDirectory: vi.fn(async (): Promise<unknown> => ({ tag: "Dir", inner: [{ uuid: "target" }] })),
	quotaRefusal: vi.fn(async (_sizes: number[]): Promise<string | null> => null)
}))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))
vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))
vi.mock("expo-crypto", async () => await import("@/tests/mocks/expoCrypto"))
vi.mock("@filen/sdk-rs", async () => await import("@/tests/mocks/sdkRs"))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }))
vi.mock("expo-sharing", () => ({
	useIncomingShare: () => ({ resolvedSharedPayloads: h.payloads, sharedPayloads: h.payloads, isResolving: false, error: null })
}))
vi.mock("expo-router", () => ({
	useNavigation: () => ({ addListener: () => () => {}, getParent: () => ({ goBack: h.goBack }) }),
	useFocusEffect: () => {}
}))
vi.mock("@expo/vector-icons/Ionicons", () => ({ default: () => null }))
vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: () => ({}) }))
vi.mock("@/hooks/useIsOnline", () => ({ default: () => true }))
vi.mock("@/components/ui/safeAreaView", () => ({ ScreenBody: () => null }))
vi.mock("@/components/ui/listEmpty", () => ({ default: () => null }))
vi.mock("@/components/ui/virtualList", () => ({ default: () => null }))
vi.mock("@/components/ui/image", () => ({ default: () => null }))
vi.mock("@/components/ui/listRow", () => ({ default: () => null }))
vi.mock("@/components/ui/text", () => ({ default: () => null }))
vi.mock("@/components/itemIcons", () => ({ FileIcon: () => null }))
vi.mock("@/components/ui/settingsHeader", () => ({
	default: ({ rightItems }: { rightItems?: { props: { onPress: () => Promise<void> } }[] }) => {
		h.upload = rightItems?.[0]?.props.onPress ?? null

		return null
	}
}))
vi.mock("@/components/ui/fullScreenLoadingModal", async () => await import("@/tests/mocks/fullScreenLoadingModal"))
vi.mock("@/lib/previewType", () => ({ getPreviewType: () => "unknown" }))
vi.mock("@/features/transfers/transfers", () => ({ default: { upload: h.transfersUpload } }))
vi.mock("@/features/transfers/quota", () => ({ uploadQuotaRefusal: h.quotaRefusal }))
vi.mock("@/features/drive/driveSelectSession", () => ({ selectDriveDirectory: h.selectDirectory }))
vi.mock("@/features/drive/queries/useDriveItems.query", () => ({
	driveItemsQueryReadNormalParent: h.read,
	driveItemsQueryGet: () => undefined
}))
vi.mock("@/queries/useAccount.query", () => ({ accountQueryGet: () => undefined }))
vi.mock("@/features/drive/drive", () => ({ default: {} }))
vi.mock("@/lib/prompts", () => ({ default: { choose: h.choose } }))
vi.mock("@/lib/unlockedForeground", () => ({ unlockedForegroundGate: { isOpen: () => true, whenOpen: async () => {} } }))
vi.mock("@/lib/cache", () => ({ default: { rootUuid: "root", uuidToAnyDriveItem: new Map() } }))
vi.mock("@/lib/sdkUnwrap", () => ({ normalParentUuidOf: () => null }))

import { fs, File } from "@/tests/mocks/expoFileSystem"
import alerts from "@/lib/alerts"
import { runWithLoading } from "@/components/ui/fullScreenLoadingModal"
import IncomingShare from "@/features/incomingShare/screens/incomingShare"
import useIncomingShareStore from "@/features/incomingShare/store/useIncomingShare.store"

function share(names: string[]): string[] {
	h.payloads = names.map((originalName, index) => ({ contentUri: `file:///shared/${index}/${originalName}`, originalName }))

	for (const { contentUri } of h.payloads) {
		fs.set(contentUri, new Uint8Array([1]))
	}

	return h.payloads.map(({ contentUri }) => contentUri)
}

async function upload(): Promise<void> {
	render(<IncomingShare />)

	await act(async () => {
		await h.upload?.()
	})
}

const tmpFiles = () => [...fs.keys()].filter(uri => uri.includes("/filen-tmp/"))

const uploadedNames = () => h.transfersUpload.mock.calls.map(([{ name }]) => name)

beforeEach(() => {
	cleanup()
	fs.clear()
	vi.restoreAllMocks()
	vi.clearAllMocks()
	h.read.mockReset().mockImplementation(async () => h.held)
	h.held = [{ type: "file", data: { uuid: "x", decryptedMeta: { name: "A.txt" } } }]
})

describe("IncomingShare upload names", () => {
	it("numbers same-named shared files without asking", async () => {
		share(["b.txt", "b.txt"])

		await upload()

		expect(h.choose).not.toHaveBeenCalled()
		expect(uploadedNames()).toEqual(["b.txt", "b (1).txt"])
	})

	it("Skip leaves out what clashes with the directory and deletes its file", async () => {
		const uris = share(["a.txt", "b.txt"])

		h.choose.mockResolvedValueOnce("skip")

		await upload()

		expect(uploadedNames()).toEqual(["b.txt"])
		expect(uris.some(uri => fs.has(uri))).toBe(false)
		expect(h.goBack).toHaveBeenCalledTimes(1)
	})

	it("reads a directory that doesn't answer at once behind the loader, so the screen can't be left meanwhile", async () => {
		let answer = (_: unknown[]): void => {}

		h.read.mockImplementationOnce(() => new Promise(resolve => (answer = resolve)))
		share(["b.txt"])
		render(<IncomingShare />)

		const done = h.upload?.()

		await vi.waitFor(() => expect(runWithLoading).toHaveBeenCalledTimes(1))
		expect(h.transfersUpload).not.toHaveBeenCalled()

		answer([])
		await act(async () => await done)

		expect(uploadedNames()).toEqual(["b.txt"])
	})

	it("asks about a name an earlier share is still uploading, and no more once it settled", async () => {
		let settle = (): void => {}

		h.transfersUpload.mockImplementationOnce(() => new Promise(resolve => (settle = () => resolve({}))))
		share(["b.txt"])
		render(<IncomingShare />)

		const first = h.upload?.()

		await vi.waitFor(() => expect(h.transfersUpload).toHaveBeenCalledTimes(1))
		cleanup()
		h.choose.mockResolvedValueOnce("keepBoth")
		share(["B.txt"])
		await upload()

		expect(h.choose).toHaveBeenCalledTimes(1)
		expect(uploadedNames()).toEqual(["b.txt", "B (1).txt"])

		settle()
		await act(async () => await first)
		cleanup()
		share(["b.txt"])
		await upload()

		expect(h.choose).toHaveBeenCalledTimes(1)
	})

	it("a failed file leaves the ones still uploading their files and names", async () => {
		const error = new Error("refused")
		let settle = (): void => {}

		h.transfersUpload
			.mockImplementationOnce(async () => {
				throw error
			})
			.mockImplementationOnce(() => new Promise(resolve => (settle = () => resolve({}))))
		share(["bad.txt", "b.txt"])
		render(<IncomingShare />)

		const first = h.upload?.()

		await vi.waitFor(() => expect(h.transfersUpload).toHaveBeenCalledTimes(2))
		await new Promise(resolve => setTimeout(resolve, 0))

		const [bad, sending] = h.transfersUpload.mock.calls.map(([{ localFileOrDir }]) => localFileOrDir.uri)

		expect(fs.has(bad ?? "")).toBe(false)
		expect(fs.has(sending ?? "")).toBe(true)

		cleanup()
		h.choose.mockResolvedValueOnce("skip")
		share(["B.txt"])
		await upload()

		expect(h.choose).toHaveBeenCalledTimes(1)

		settle()
		await act(async () => await first)

		expect(fs.has(sending ?? "")).toBe(false)
		expect(alerts.error).toHaveBeenCalledExactlyOnceWith(error)
	})

	it("a dismissed prompt leaves the share as it is", async () => {
		const uris = share(["a.txt", "b.txt"])

		await upload()

		expect(h.transfersUpload).not.toHaveBeenCalled()
		expect(uris.every(uri => fs.has(uri))).toBe(true)
		expect(h.goBack).not.toHaveBeenCalled()
	})
})

describe("IncomingShare staging", () => {
	it("uploads the files that could be staged and reports the one that could not", async () => {
		const uris = share(["b.txt", "gone.txt", "c.txt"])

		fs.delete(uris[1] ?? "")

		await upload()

		expect(uploadedNames()).toEqual(["b.txt", "c.txt"])
		expect(alerts.error).toHaveBeenCalledTimes(1)
		expect(h.goBack).toHaveBeenCalledTimes(1)
		expect(uris.some(uri => fs.has(uri))).toBe(false)
		expect(tmpFiles()).toEqual([])
	})

	it("closes the screen without an upload when nothing could be staged, and frees the names", async () => {
		const uris = share(["b.txt", "c.txt"])

		uris.forEach(uri => fs.delete(uri))

		await upload()

		expect(h.quotaRefusal).not.toHaveBeenCalled()
		expect(h.transfersUpload).not.toHaveBeenCalled()
		expect(alerts.error).toHaveBeenCalledTimes(2)
		expect(h.goBack).toHaveBeenCalledTimes(1)
		expect(tmpFiles()).toEqual([])

		cleanup()
		share(["b.txt"])
		await upload()

		expect(h.choose).not.toHaveBeenCalled()
		expect(uploadedNames()).toEqual(["b.txt"])
	})

	it("deletes what a move that failed partway left in tmp", async () => {
		const [bad] = share(["bad.txt", "b.txt"])
		const move = File.prototype.move

		vi.spyOn(File.prototype, "move").mockImplementation(async function (this: File, destination, options) {
			if (this.uri !== bad) {
				return await move.call(this, destination, options)
			}

			fs.set(destination.uri, new Uint8Array([1]))

			throw new Error("No space left on device")
		})

		await upload()

		expect(uploadedNames()).toEqual(["b.txt"])
		expect(tmpFiles()).toEqual([])
	})

	it("keeps a source that several payloads share until every copy has settled", async () => {
		const uri = "file:///shared/same.txt"

		h.payloads = ["b.txt", "c.txt", "d.txt"].map(originalName => ({ contentUri: uri, originalName }))
		fs.set(uri, new Uint8Array([1]))

		const copy = File.prototype.copy
		let copies = 0

		vi.spyOn(File.prototype, "copy").mockImplementation(async function (this: File, destination, options) {
			copies += 1

			if (copies === 1) {
				throw new Error("No space left on device")
			}

			await new Promise(resolve => setTimeout(resolve, 5))
			await copy.call(this, destination, options)
		})

		await upload()

		expect(uploadedNames()).toEqual(["c.txt", "d.txt"])
		expect(fs.has(uri)).toBe(false)
		expect(tmpFiles()).toEqual([])
	})
})

describe("IncomingShare second share", () => {
	it("stays open for a share that arrived while the picker was open, which can be saved while the first uploads", async () => {
		let pick = (): void => {}
		let settle = (): void => {}

		h.selectDirectory.mockImplementationOnce(
			() => new Promise(resolve => (pick = () => resolve({ tag: "Dir", inner: [{ uuid: "target" }] })))
		)
		h.transfersUpload.mockImplementationOnce(() => new Promise(resolve => (settle = () => resolve({}))))
		share(["b.txt"])

		const { rerender } = render(<IncomingShare />)
		const first = h.upload?.()

		await vi.waitFor(() => expect(h.selectDirectory).toHaveBeenCalledTimes(1))

		const second = "file:///shared/second/c.txt"

		h.payloads = [{ contentUri: second, originalName: "c.txt" }]
		fs.set(second, new Uint8Array([1]))
		rerender(<IncomingShare />)
		pick()

		await vi.waitFor(() => expect(uploadedNames()).toEqual(["b.txt"]))

		expect(h.goBack).not.toHaveBeenCalled()
		expect(fs.has(second)).toBe(true)

		await act(async () => {
			await h.upload?.()
		})

		expect(uploadedNames()).toEqual(["b.txt", "c.txt"])
		expect(h.goBack).toHaveBeenCalledTimes(1)

		settle()
		await act(async () => await first)

		expect(tmpFiles()).toEqual([])
	})

	it("tells the handler for as long as it is mounted", () => {
		const { unmount } = render(<IncomingShare />)

		expect(useIncomingShareStore.getState().screenMounted).toBe(true)

		unmount()

		expect(useIncomingShareStore.getState().screenMounted).toBe(false)
	})
})
