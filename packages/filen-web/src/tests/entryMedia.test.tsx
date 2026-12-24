// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { AnyFile } from "@filen/sdk-rs"
import type { ByteOrigin, EntryAccessKind } from "@/lib/sdk/byteOrigin"
import "@/lib/i18n"

// An archive entry's video or audio: a mapped or seekable one streams from its range port, a seekable one
// with the seek note under the player, one read only whole (or one the service worker cannot serve, small
// enough) from one Blob; one the browser cannot play names its codecs from a probe of its stream's head, or of the Blob
// it plays. A tracker module decodes through the synthesizer's stream.

type StreamResult = { status: "success"; url: string; refetch: () => void } | { status: "pending" | "error"; refetch: () => void }

const {
	readOriginProbe,
	streamUrl,
	downloadOriginBytes,
	cancelPreviewDownload,
	openDecodedAudioStream,
	holdPreviewStreamAlive,
	releaseStreamHold
} = vi.hoisted(() => ({
	readOriginProbe: vi.fn((): Promise<null> => Promise.resolve(null)),
	streamUrl: vi.fn((): StreamResult => ({ status: "success", url: "/sw/entry", refetch: () => undefined })),
	downloadOriginBytes: vi.fn(() => Promise.resolve(new Uint8Array([1, 2, 3]))),
	cancelPreviewDownload: vi.fn(() => Promise.resolve()),
	openDecodedAudioStream: vi.fn(() => Promise.resolve({ url: "/sw/pcm", info: { id: "pcm" }, release: vi.fn() })),
	holdPreviewStreamAlive: vi.fn<() => () => void>(),
	releaseStreamHold: vi.fn<() => void>()
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { readOriginProbe, downloadOriginBytes, cancelPreviewDownload } }))
vi.mock("@/features/preview/hooks/usePreviewStreamUrl", () => ({ usePreviewStreamUrl: streamUrl }))
vi.mock("@/lib/media/playback/audioStream", async importOriginal => ({
	...(await importOriginal<typeof import("@/lib/media/playback/audioStream")>()),
	openDecodedAudioStream
}))
vi.mock("@/features/preview/lib/previewStream", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/preview/lib/previewStream")>()),
	isMediaStreamAvailable: () => true,
	holdPreviewStreamAlive
}))

const holdPageWhilePlaying = vi.hoisted(() => vi.fn<(media: HTMLMediaElement | null) => void>())

vi.mock("@/lib/media/useHoldPageWhilePlaying", () => ({ useHoldPageWhilePlaying: holdPageWhilePlaying }))

const { MediaViewer } = await import("@/features/preview/components/mediaViewer")
const { PreviewByteOriginProvider } = await import("@/features/preview/lib/accessMode")
const { archiveEntryItem } = await import("@/features/archive/lib/entryItem")
const { entryLeaseOrigin } = await import("@/features/archive/lib/archiveHandle")
const { bytesOrigin } = await import("@/lib/sdk/byteOrigin")
const { clearPreviewCache, getPreviewBytes } = await import("@/features/preview/lib/previewCache")

const ARCHIVE = { uuid: "a0000000-0000-0000-0000-000000000000" } as unknown as AnyFile
const MiB = 1024 * 1024

beforeAll(() => {
	URL.createObjectURL = vi.fn(() => "blob:entry")
	URL.revokeObjectURL = vi.fn()
})

beforeEach(() => {
	holdPreviewStreamAlive.mockImplementation(() => releaseStreamHold)
})

// The element gives up with a MediaError of `code`.
function failElement(element: HTMLElement, code: number): void {
	Object.defineProperty(element, "error", { value: { code }, configurable: true })
	fireEvent.error(element)
}

function showOrigin(origin: ByteOrigin, name = "clip.mp4", category: "video" | "audio" = "video", size = 1000) {
	return render(
		<PreviewByteOriginProvider origin={origin}>
			<MediaViewer
				item={archiveEntryItem(ARCHIVE.uuid, 3, name, size, Number.NaN)}
				category={category}
				alt={name}
			/>
		</PreviewByteOriginProvider>
	)
}

function show(access: EntryAccessKind, size = 1000): { origin: ByteOrigin; unmount: () => void } {
	const origin = entryLeaseOrigin("lease", ARCHIVE.uuid, false, 3, size, access)
	const { unmount } = showOrigin(origin, "clip.mp4", "video", size)

	return { origin, unmount }
}

afterEach(() => {
	cleanup()
	clearPreviewCache()
	vi.clearAllMocks()
	streamUrl.mockImplementation(() => ({ status: "success", url: "/sw/entry", refetch: () => undefined }))
})

describe("entry media", () => {
	it("streams a mapped entry from its range port, with no seek note", () => {
		show("mapped")

		expect(screen.getByLabelText("clip.mp4").getAttribute("src")).toBe("/sw/entry")
		expect(screen.queryByText(/seeking may pause/)).toBeNull()
	})

	it("keeps a hidden desktop window's page while the entry plays", () => {
		show("mapped")

		expect(holdPageWhilePlaying).toHaveBeenLastCalledWith(screen.getByLabelText("clip.mp4"))
	})

	it("keeps the service worker alive while a streamed entry's player is mounted", () => {
		const { unmount } = show("mapped")

		expect(holdPreviewStreamAlive).toHaveBeenCalledOnce()
		expect(releaseStreamHold).not.toHaveBeenCalled()

		unmount()
		expect(releaseStreamHold).toHaveBeenCalledOnce()
	})

	it("says under a seekable entry's player that a seek may pause", () => {
		show("seekable")

		expect(screen.getByText("Compressed in the archive · seeking may pause while it reads")).toBeTruthy()
	})

	it("probes a streamed entry's head through its origin when the browser cannot play it, and cancels it on unmount", async () => {
		readOriginProbe.mockReturnValueOnce(new Promise(() => undefined))

		const { origin, unmount } = show("mapped")

		failElement(screen.getByLabelText("clip.mp4"), 3)
		await vi.waitFor(() => {
			expect(readOriginProbe).toHaveBeenCalledWith(origin, "authed", "card", expect.any(String))
		})

		const token = (readOriginProbe.mock.calls[0] as unknown[] | undefined)?.[3]

		unmount()
		expect(cancelPreviewDownload).toHaveBeenCalledWith(token)
	})

	it("names the format a streamed entry the browser cannot play holds", async () => {
		show("mapped")

		failElement(screen.getByLabelText("clip.mp4"), 3)
		expect(await screen.findByText(/format/i)).toBeTruthy()
	})

	it("offers Retry for a stream that broke, naming no format, and registers it again", async () => {
		const refetch = vi.fn()

		streamUrl.mockImplementation(() => ({ status: "success", url: "/sw/entry", refetch }))
		show("mapped")

		failElement(screen.getByLabelText("clip.mp4"), 2)
		fireEvent.click(await screen.findByRole("button", { name: "Try again" }))

		expect(refetch).toHaveBeenCalledOnce()
		expect(readOriginProbe).not.toHaveBeenCalled()
	})

	describe("a stream that broke at 0:42", () => {
		const entry = (index: number, name: string) => (
			<PreviewByteOriginProvider origin={entryLeaseOrigin("lease", ARCHIVE.uuid, false, index, 1000, "mapped")}>
				<MediaViewer
					item={archiveEntryItem(ARCHIVE.uuid, index, name, 1000, Number.NaN)}
					category="video"
					alt={name}
				/>
			</PreviewByteOriginProvider>
		)

		// Broken and retried: the stream is being registered again, and `settle` ends that with `result`.
		async function retryBroken(playing: boolean) {
			const refetch = (): void => {
				streamUrl.mockImplementation(() => ({ status: "pending", refetch }))
			}

			streamUrl.mockImplementation(() => ({ status: "success", url: "/sw/entry", refetch }))

			const { rerender } = render(entry(3, "clip.mp4"))
			const video = screen.getByLabelText<HTMLVideoElement>("clip.mp4")

			Object.defineProperty(video, "paused", { value: !playing })
			video.currentTime = 42
			failElement(video, 2)
			fireEvent.click(await screen.findByRole("button", { name: "Try again" }))
			expect(screen.queryByLabelText("clip.mp4")).toBeNull()

			return {
				rerender,
				settle: (result: StreamResult) => {
					streamUrl.mockImplementation(() => result)
					rerender(entry(3, "clip.mp4"))
				}
			}
		}

		it("goes on from there on Retry, and starts another entry at its beginning", async () => {
			const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve())
			const { rerender, settle } = await retryBroken(true)

			settle({ status: "success", url: "/sw/again", refetch: () => undefined })

			const retried = screen.getByLabelText<HTMLVideoElement>("clip.mp4")

			expect(retried.getAttribute("src")).toBe("/sw/again")
			expect(retried.currentTime).toBe(42)
			expect(play).toHaveBeenCalledOnce()

			rerender(entry(4, "other.mp4"))
			expect(screen.getByLabelText<HTMLVideoElement>("other.mp4").currentTime).toBe(0)
			expect(play).toHaveBeenCalledOnce()
		})

		it("goes on from there, paused as it was, in a buffer when it cannot be registered again", async () => {
			const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve())
			const { settle } = await retryBroken(false)

			settle({ status: "error", refetch: () => undefined })

			const buffered = await screen.findByLabelText<HTMLVideoElement>("clip.mp4")

			expect(buffered.getAttribute("src")).toBe("blob:entry")
			expect(buffered.currentTime).toBe(42)
			expect(play).not.toHaveBeenCalled()
		})
	})

	it("reads the stream to tell a source that is gone from a format, once", async () => {
		const read = vi.fn(() => Promise.resolve(new Response(null, { status: 404 })))

		vi.stubGlobal("fetch", read)
		show("mapped")

		const element = screen.getByLabelText("clip.mp4")

		failElement(element, 4)
		fireEvent.error(element)

		expect(await screen.findByText("This file couldn't be played.")).toBeTruthy()
		expect(read).toHaveBeenCalledOnce()
		expect(read).toHaveBeenCalledWith("/sw/entry", expect.anything())
		expect(readOriginProbe).not.toHaveBeenCalled()
		vi.unstubAllGlobals()
	})

	it("plays an entry read only whole from one Blob, kept out of the preview cache, and probes that Blob", async () => {
		show("whole")

		const element = await screen.findByLabelText("clip.mp4")

		expect(element.getAttribute("src")).toBe("blob:entry")
		expect(downloadOriginBytes).toHaveBeenCalledTimes(1)
		expect(getPreviewBytes(null, `${ARCHIVE.uuid}#3`)).toBeUndefined()

		fireEvent.error(element)
		expect(await screen.findByText(/format/i)).toBeTruthy()
		expect(readOriginProbe).not.toHaveBeenCalled()
	})

	it("plays an attachment from the Blob its holder has, reading nothing", async () => {
		showOrigin(bytesOrigin(new Blob([new Uint8Array([1, 2, 3])]), "mail/1"))

		expect((await screen.findByLabelText("clip.mp4")).getAttribute("src")).toBe("blob:entry")
		expect(downloadOriginBytes).not.toHaveBeenCalled()
	})

	it("plays a small streamable entry from a buffer where the service worker cannot serve it", async () => {
		streamUrl.mockImplementation(() => ({ status: "error", refetch: () => undefined }))
		show("mapped")

		expect((await screen.findByLabelText("clip.mp4")).getAttribute("src")).toBe("blob:entry")
		expect(downloadOriginBytes).toHaveBeenCalledTimes(1)
	})

	it("says a large one cannot be streamed there, reading nothing", () => {
		streamUrl.mockImplementation(() => ({ status: "error", refetch: () => undefined }))
		show("mapped", 65 * MiB)

		expect(screen.getByText(/stream/i)).toBeTruthy()
		expect(downloadOriginBytes).not.toHaveBeenCalled()
	})

	it("serves an attachment's synthesizer source from its Blob on the page, never through the SDK worker", async () => {
		const { originRemuxSource } = await import("@/lib/media/playback/sources")
		const source = originRemuxSource(bytesOrigin(new Blob([new Uint8Array([1, 2, 3])]), "mail/2"), "authed")
		const port = await source.openPort()

		expect(port).toBeInstanceOf(MessagePort)
		expect(cancelPreviewDownload).not.toHaveBeenCalled()
		source.close()
		port.close()
	})

	it("decodes a tracker module through the synthesizer from its origin", async () => {
		const origin = entryLeaseOrigin("lease", ARCHIVE.uuid, false, 3, 1000, "whole")

		showOrigin(origin, "song.mod", "audio")

		await vi.waitFor(() => {
			expect(openDecodedAudioStream).toHaveBeenCalledWith(expect.objectContaining({ origin }))
		})
		expect((openDecodedAudioStream.mock.calls[0] as unknown[] | undefined)?.[0]).toHaveProperty("synth")
		expect((await screen.findByLabelText("song.mod")).getAttribute("src")).toBe("/sw/pcm")
		expect(downloadOriginBytes).not.toHaveBeenCalled()
	})

	it("goes on from where a tracker module's stream broke on Retry, and starts another module at its beginning", async () => {
		const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve())
		const origin = entryLeaseOrigin("lease", ARCHIVE.uuid, false, 3, 1000, "whole")
		const song = (index: number, name: string) => (
			<PreviewByteOriginProvider origin={origin}>
				<MediaViewer
					item={archiveEntryItem(ARCHIVE.uuid, index, name, 1000, Number.NaN)}
					category="audio"
					alt={name}
				/>
			</PreviewByteOriginProvider>
		)
		const { rerender } = render(song(3, "song.mod"))
		const audio = await screen.findByLabelText<HTMLAudioElement>("song.mod")

		Object.defineProperty(audio, "paused", { value: false })
		audio.currentTime = 42
		fireEvent.error(audio)
		fireEvent.click(await screen.findByRole("button", { name: "Try again" }))

		expect((await screen.findByLabelText<HTMLAudioElement>("song.mod")).currentTime).toBe(42)
		expect(play).toHaveBeenCalledOnce()
		expect(openDecodedAudioStream).toHaveBeenCalledTimes(2)

		rerender(song(4, "other.mod"))

		await vi.waitFor(() => {
			expect(openDecodedAudioStream).toHaveBeenCalledTimes(3)
		})
		expect((await screen.findByLabelText<HTMLAudioElement>("other.mod")).currentTime).toBe(0)
		expect(play).toHaveBeenCalledOnce()
	})
})
