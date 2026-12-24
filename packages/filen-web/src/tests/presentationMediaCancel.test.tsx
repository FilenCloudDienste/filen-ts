// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, waitFor } from "@testing-library/react"
import type { File as SdkFile, UuidStr } from "@filen/sdk-rs"
import { slideRef, type DeckOp, type InsertedMedia } from "@filen/office/core/presentation"
import type { CommandResult, MediaRefusal } from "@filen/office/dom/presentation"
import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import type { DriveFilePickerDialogProps } from "@/features/drive/components/driveFilePickerDialog"
import type { PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import { useMediaInsert } from "@/features/presentation/hooks/useMediaInsert"
import "@/lib/i18n"

// Insert ▸ Video or Audio from the drive, cancelled by closing the picker: the worker's read of the whole medium ends
// with it, and once the medium is in, its port stays open for the save.

const sdk = vi.hoisted(() => ({ openRangePort: vi.fn(), cancelPreviewDownload: vi.fn() }))
const toasts = vi.hoisted(() => ({ error: vi.fn(), dismiss: vi.fn() }))
const picker = vi.hoisted(() => ({ props: undefined as unknown }))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: sdk }))
vi.mock("sonner", () => ({ toast: { ...toasts, loading: () => "reading" } }))
vi.mock("@/features/drive/components/driveFilePickerDialog", () => ({
	DriveFilePickerDialog: (props: unknown) => {
		picker.props = props

		return null
	}
}))
vi.mock("@/features/preview/lib/previewStream", () => ({
	holdPreviewStreamAlive: () => () => undefined,
	registerPortStream: () => Promise.resolve(""),
	releasePreviewStream: () => undefined,
	previewStreamUrl: () => Promise.resolve("/sw/preview/clip"),
	previewStreamIdOf: (url: string) => url
}))
vi.mock("@/features/presentation/lib/poster", () => ({
	canvasImage: () => Promise.resolve({ bytes: new Uint8Array([1]), contentType: "image/png", width: 256, height: 256 }),
	posterFromSource: () => Promise.resolve({ bytes: new Uint8Array([1]), contentType: "image/png", width: 256, height: 256 })
}))
vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))

const ref = slideRef(256)
const SONG: DriveItem = narrowItem({
	uuid: "song-0000-0000-0000-000000000000" as UuidStr,
	stableUUID: undefined,
	parent: "parent-0000-0000-0000-000000000000" as UuidStr,
	size: 1000n,
	favorited: false,
	region: "de-1",
	bucket: "filen-1",
	timestamp: 0n,
	chunks: 1n,
	canMakeThumbnail: false,
	meta: { type: "decoded", data: { name: "song.mp3", mime: "audio/mpeg", modified: 0n, size: 1000n, key: "key", version: 2 } }
} satisfies SdkFile)

type Registered = InsertedMedia | MediaRefusal

const probes: HTMLMediaElement[] = []

// The picker open on a deck whose worker answers registerMedia as `register` does.
function pickFromDrive(
	register: () => Promise<Registered>,
	command: (op: DeckOp) => Promise<CommandResult> = () => Promise.resolve({ ok: true, revision: 1, dirty: true })
) {
	const registerMedia = vi.fn(register)
	const editor = {
		info: { editable: true, size: { cx: 12_192_000, cy: 6_858_000 }, format: "pptx" },
		render: { ref, layers: [] },
		selection: { getSnapshot: () => ({ slide: ref, ids: [] }), selectNew: () => () => undefined },
		command,
		session: { registerMedia }
	} as unknown as PresentationRibbonEditor

	function Host() {
		const insert = useMediaInsert(editor)

		return (
			<>
				<button
					type="button"
					onClick={() => {
						insert.fromDrive("audio")
					}}
				/>
				{insert.elements}
			</>
		)
	}

	const view = render(<Host />)

	act(() => {
		view.getByRole("button").click()
	})

	const pick = (picker.props as DriveFilePickerDialogProps).onPick
	const closing = new AbortController()

	return { registerMedia, closing, picked: pick(SONG, closing.signal) }
}

function token(): string {
	return sdk.openRangePort.mock.calls[0]?.[2] as string
}

beforeEach(() => {
	probes.length = 0
	sdk.openRangePort.mockResolvedValue(undefined)
	vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined)
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
		() => new Proxy({}, { get: () => () => undefined, set: () => true }) as never
	)
	vi.spyOn(HTMLMediaElement.prototype, "src", "set").mockImplementation(function (this: HTMLMediaElement) {
		probes.push(this)
	})
})

afterEach(() => {
	cleanup()
	vi.restoreAllMocks()
	vi.clearAllMocks()
})

// The probe's element reads the medium's header.
async function probed(): Promise<void> {
	await waitFor(() => {
		expect(probes).toHaveLength(1)
	})
	await act(async () => {
		probes[0]?.dispatchEvent(new Event("loadedmetadata"))
		await Promise.resolve()
	})
}

describe("closing the drive picker while a medium is read", () => {
	it("ends the worker's read and takes the toast away, saying nothing", async () => {
		let end: (answer: Registered) => void = () => undefined
		const { registerMedia, closing, picked } = pickFromDrive(
			() =>
				new Promise(resolve => {
					end = resolve
				})
		)

		// The worker's read fails once its port is cut.
		sdk.cancelPreviewDownload.mockImplementation(() => {
			end({ kind: "refused", reason: "notFound" })
		})
		await probed()
		expect(registerMedia).toHaveBeenCalledTimes(1)
		closing.abort()

		expect(sdk.cancelPreviewDownload.mock.calls).toEqual([[token()]])
		await picked
		expect(toasts.dismiss).toHaveBeenCalledWith("reading")
		expect(toasts.error).not.toHaveBeenCalled()
	})

	it("starts no read when it closes before the port is open", async () => {
		let opened: () => void = () => undefined

		sdk.openRangePort.mockImplementation(
			() =>
				new Promise<void>(resolve => {
					opened = resolve
				})
		)

		const { registerMedia, closing, picked } = pickFromDrive(() => new Promise(() => undefined))

		await waitFor(() => {
			expect(sdk.openRangePort).toHaveBeenCalledTimes(1)
		})
		closing.abort()
		opened()
		await picked

		expect(sdk.cancelPreviewDownload.mock.calls).toEqual([[token()]])
		expect(registerMedia).not.toHaveBeenCalled()
		expect(probes).toHaveLength(0)
		expect(toasts.dismiss).toHaveBeenCalledWith("reading")
		expect(toasts.error).not.toHaveBeenCalled()
	})

	it("opens no port when it closes before the stream is registered", async () => {
		const { registerMedia, closing, picked } = pickFromDrive(() => new Promise(() => undefined))

		closing.abort()
		await picked

		expect(sdk.openRangePort).not.toHaveBeenCalled()
		expect(registerMedia).not.toHaveBeenCalled()
	})

	it("keeps the port the save reads through once the medium is registered", async () => {
		const ops: DeckOp[] = []
		const closed: { by?: AbortController } = {}
		const { closing, picked } = pickFromDrive(
			() => Promise.resolve({ id: 1, kind: "audio", contentType: "audio/mpeg", size: 1000 } as unknown as InsertedMedia),
			op => {
				ops.push(op)
				// The dialog goes while the insert is on its way, as its unmount after the pick does.
				closed.by?.abort()

				return Promise.resolve({ ok: true, revision: 1, dirty: true })
			}
		)

		closed.by = closing
		await probed()
		await picked

		expect(ops).toMatchObject([{ family: "media", kind: "insert", media: { id: 1 } }])
		expect(closing.signal.aborted).toBe(true)
		expect(sdk.cancelPreviewDownload).not.toHaveBeenCalled()
	})
})
