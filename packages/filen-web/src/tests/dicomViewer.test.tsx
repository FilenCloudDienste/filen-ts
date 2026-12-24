// @vitest-environment jsdom

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import "@/lib/i18n"
import type { DicomInfo, DicomOpenResult, DicomStatus, DicomTagLevel } from "@/features/preview/lib/dicom/protocol"
import { linkedFileItem } from "@/tests/fixtures/sdk"
import { DicomViewer } from "@/features/preview/components/dicomViewer"

// The DICOM viewer's states: the image with its summary, window presets, Invert, Reset, Tags and (multi-frame) the
// scrubber and Page Down; the cards for a file that does not open and for an image it cannot draw, whose tags still
// show.

const remote = vi.hoisted(() => ({
	open: vi.fn<(...args: unknown[]) => Promise<DicomOpenResult>>(),
	show: vi.fn((_frame: number) => Promise.resolve("ok")),
	play: vi.fn(),
	setWindow: vi.fn(),
	setInvert: vi.fn(),
	reset: vi.fn(),
	attach: vi.fn(),
	setBudget: vi.fn(),
	tagValue: vi.fn((_path: readonly number[]) => Promise.resolve("the whole value")),
	tags: vi.fn((): Promise<DicomTagLevel> =>
		Promise.resolve({
			rows: [
				{
					tag: "(0010,0010)",
					vr: "PN",
					name: "Patient's Name",
					item: null,
					value: "Doe^Jane",
					truncated: false,
					length: 8,
					children: 0,
					isPrivate: false
				}
			],
			more: 0
		})
	)
}))
const worker = vi.hoisted(() => ({
	status: "ready",
	generation: 1,
	owned: { run: (call: (api: unknown) => unknown) => Promise.resolve(call(remote)) }
}))
const shellStatus = vi.hoisted(() => ({ push: (_status: DicomStatus): void => undefined, reload: (): void => undefined }))

// The device profile, refined from desktop to mobile by a test.
const device = vi.hoisted(() => {
	const profiles = { desktop: { mobile: false }, mobile: { mobile: true } }
	let current = profiles.desktop
	const listeners = new Set<() => void>()

	return {
		profile: () => current,
		subscribe: (listener: () => void) => {
			listeners.add(listener)

			return () => listeners.delete(listener)
		},
		refine: (mobile: boolean) => {
			current = mobile ? profiles.mobile : profiles.desktop

			for (const listener of listeners) listener()
		}
	}
})

vi.mock("@/lib/useDeviceProfile", async () => {
	const { useSyncExternalStore } = await import("react")

	return { useDeviceProfile: () => useSyncExternalStore(device.subscribe, device.profile) }
})

vi.mock("@/lib/workers/ownedWorker", async importOriginal => ({
	...(await importOriginal<typeof import("@/lib/workers/ownedWorker")>()),
	useOwnedWorker: () => worker
}))
vi.mock("@/features/preview/workers/dicom.worker.ts?worker", () => ({ default: vi.fn() }))
vi.mock("@/lib/sdk/client", () => ({ sdkApi: { cancelPreviewDownload: () => Promise.resolve() } }))
const bridge = vi.hoisted(() => {
	const open = () => ({
		channel: { buffer: new SharedArrayBuffer(8), port: new MessageChannel().port1, length: 10 },
		close: vi.fn()
	})

	return { open, openSource: vi.fn(() => Promise.resolve(open())) }
})

vi.mock("@/features/preview/lib/origin/syncSource", () => ({ openOriginSyncSource: bridge.openSource }))
vi.mock("@/features/preview/components/canvasViewerShell", () => ({
	CanvasViewerShell: ({
		toolbar,
		sidePanel,
		notice,
		onStatus,
		onReload
	}: {
		toolbar?: unknown
		sidePanel?: unknown
		notice?: unknown
		onStatus?: (status: DicomStatus) => void
		onReload?: () => void
	}) => {
		shellStatus.push = status => {
			onStatus?.(status)
		}
		shellStatus.reload = () => {
			onReload?.()
		}

		return (
			<div>
				{notice as never}
				{toolbar as never}
				{sidePanel as never}
			</div>
		)
	}
}))

const INFO: DicomInfo = {
	image: "ok",
	modality: "CT",
	rows: 2,
	columns: 3,
	frames: 1,
	frameTimeMs: 100,
	windowed: true,
	windows: [{ center: 40, width: 400, explanation: null }],
	hounsfield: true
}

const FRAME: DicomStatus = { frame: 0, window: null, atDefault: true, playing: false, failure: null, reduced: false }

// The tag list's virtualizer sizes its viewport off layout, which jsdom leaves 0 (no rows at all).
beforeAll(() => {
	Object.defineProperty(HTMLElement.prototype, "clientHeight", {
		configurable: true,
		get(this: HTMLElement) {
			return this.getAttribute("role") === "tree" ? 600 : 0
		}
	})
	Object.defineProperty(HTMLElement.prototype, "clientWidth", {
		configurable: true,
		get(this: HTMLElement) {
			return this.getAttribute("role") === "tree" ? 300 : 0
		}
	})
})

afterAll(() => {
	Reflect.deleteProperty(HTMLElement.prototype, "clientHeight")
	Reflect.deleteProperty(HTMLElement.prototype, "clientWidth")
})

afterEach(() => {
	cleanup()
})

function renderViewer(result: DicomOpenResult): void {
	remote.open.mockResolvedValue(result)
	render(<DicomViewer item={linkedFileItem("IM0001.dcm")} />)
}

describe("DicomViewer", () => {
	it("draws the image with its summary, presets, Invert, Reset and Tags", async () => {
		renderViewer({ info: INFO, failure: null })

		expect(await screen.findByText("CT · 3×2")).toBeTruthy()
		await vi.waitFor(() => {
			expect(remote.show).toHaveBeenCalledWith(0)
		})

		for (const name of ["Window: Default", "Invert", "Reset", "Tags"]) {
			expect(screen.getByRole("button", { name }), name).toBeTruthy()
		}

		expect(screen.queryByRole("slider")).toBeNull()

		act(() => {
			shellStatus.push({
				frame: 0,
				window: { center: 40, width: 400 },
				atDefault: false,
				playing: false,
				failure: null,
				reduced: false
			})
		})
		expect(screen.getByText("W 400 L 40")).toBeTruthy()
		expect(screen.getByRole("button", { name: "Window: Soft tissue" })).toBeTruthy()

		fireEvent.click(screen.getByRole("button", { name: "Tags" }))
		expect(await screen.findByText("Doe^Jane")).toBeTruthy()
		expect(screen.getByRole("tree", { name: "DICOM tags" })).toBeTruthy()
	})

	it("owns its tag rows as treeitems of the tree, and names a row's chevron as its expand control", async () => {
		remote.tags.mockResolvedValueOnce({
			rows: [
				{
					tag: "(0008,1115)",
					vr: "SQ",
					name: "Referenced Series Sequence",
					item: null,
					value: null,
					truncated: false,
					length: 24,
					children: 1,
					isPrivate: false
				}
			],
			more: 0
		})
		renderViewer({ info: INFO, failure: null })
		fireEvent.click(await screen.findByRole("button", { name: "Tags" }))

		const tree = screen.getByRole("tree", { name: "DICOM tags" })

		await vi.waitFor(() => {
			expect(within(tree).getAllByRole("treeitem").length).toBeGreaterThan(0)
		})
		expect(within(tree).queryByRole("list")).toBeNull()
		expect(within(tree).queryByRole("listitem")).toBeNull()
		fireEvent.click(within(tree).getByRole("button", { name: "Expand Referenced Series Sequence" }))
		expect(within(tree).getByRole("button", { name: "Collapse Referenced Series Sequence" })).toBeTruthy()
	})

	it("counts an empty sequence or item as empty, not as binary or unread data", async () => {
		const sequence = { vr: "SQ", item: null, value: null, truncated: false, children: 0, isPrivate: false } as const

		remote.tags.mockResolvedValueOnce({
			rows: [
				{ ...sequence, tag: "(0008,1111)", name: "Empty, explicit", length: 0 },
				{ ...sequence, tag: "(0008,1115)", name: "Empty, undefined length", length: -1 },
				{ ...sequence, tag: "(0008,1120)", name: "Empty, implicit", length: 0, value: "" },
				{ ...sequence, tag: "(0008,1140)", name: "Not itemised", length: 24 },
				{ ...sequence, tag: "(FFFE,E000)", vr: "", name: null, item: 1, length: 0 },
				{ ...sequence, tag: "(0028,3006)", vr: "OW", name: "Binary value", length: 24 },
				{ ...sequence, tag: "(7FE0,0010)", vr: "OB", name: "Pixel Data", length: -1 }
			],
			more: 0
		})
		renderViewer({ info: INFO, failure: null })
		fireEvent.click(await screen.findByRole("button", { name: "Tags" }))
		await screen.findByText("Empty, explicit")

		const values = screen.getAllByRole("treeitem").map(row => row.querySelector("button + span > span:last-child")?.textContent)

		expect(values).toEqual(["0 items", "0 items", "0 items", "Binary, 24 B", "0 elements", "Binary, 24 B", "Not read"])
	})

	it("draws the image again after Reload only once the new worker opened the file", async () => {
		const first = worker.owned
		let opened: (result: DicomOpenResult) => void = () => undefined
		const reopen = vi.fn(
			() =>
				new Promise<DicomOpenResult>(done => {
					opened = done
				})
		)

		renderViewer({ info: INFO, failure: null })
		await screen.findByText("CT · 3×2")
		await vi.waitFor(() => {
			expect(remote.show).toHaveBeenCalledWith(0)
		})
		remote.show.mockClear()
		remote.tags.mockClear()

		try {
			worker.owned = { run: call => Promise.resolve(call({ ...remote, open: reopen })) }
			worker.generation = 2
			act(() => {
				shellStatus.reload()
			})
			await vi.waitFor(() => {
				expect(reopen).toHaveBeenCalledTimes(1)
			})
			expect(screen.queryByText("CT · 3×2")).toBeNull()
			expect(remote.show).not.toHaveBeenCalled()
			expect(remote.tags).not.toHaveBeenCalled()

			act(() => {
				opened({ info: INFO, failure: null })
			})
			expect(await screen.findByText("CT · 3×2")).toBeTruthy()
			await vi.waitFor(() => {
				expect(remote.show).toHaveBeenCalledWith(0)
			})
		} finally {
			worker.owned = first
			worker.generation = 1
		}
	})

	it("steps a multi-frame image with Page Down and the scrubber", async () => {
		renderViewer({ info: { ...INFO, frames: 3 }, failure: null })

		expect(await screen.findByText("CT · 3×2 · 3 frames")).toBeTruthy()
		expect(screen.getByText("1 / 3")).toBeTruthy()

		fireEvent.keyDown(screen.getByRole("button", { name: "Next frame" }), { key: "PageDown", code: "PageDown" })
		await vi.waitFor(() => {
			expect(remote.show).toHaveBeenCalledWith(1)
		})

		fireEvent.click(screen.getByRole("button", { name: "Play" }))
		expect(remote.play).toHaveBeenCalledWith(true)
	})

	it("steps from the frame asked for while an earlier one is still loading", async () => {
		const pending: (() => void)[] = []

		renderViewer({ info: { ...INFO, frames: 9 }, failure: null })
		await screen.findByText("1 / 9")
		await vi.waitFor(() => {
			expect(remote.show).toHaveBeenCalledWith(0)
		})
		await act(async () => {
			await Promise.resolve()
		})
		remote.show.mockClear()
		remote.show.mockImplementation(
			() =>
				new Promise(resolve => {
					pending.push(() => {
						resolve("ok")
					})
				})
		)

		try {
			const next = screen.getByRole("button", { name: "Next frame" })
			const slider = screen.getByLabelText("Frame")

			// Both presses before a render.
			act(() => {
				for (let i = 0; i < 2; i++) {
					next.dispatchEvent(new KeyboardEvent("keydown", { key: "PageDown", code: "PageDown", bubbles: true, cancelable: true }))
				}
			})
			act(() => {
				next.click()
				next.click()
			})
			expect(remote.show.mock.calls).toEqual([[1]])
			expect(slider.getAttribute("aria-valuenow")).toBe("4")
			expect(slider.getAttribute("aria-valuetext")).toBe("5 / 9")
			expect(screen.getByText("5 / 9")).toBeTruthy()

			// The first lands: the scrubber stays on the frame asked for, also once that one resolved without its status.
			await act(async () => {
				pending.shift()?.()
				await Promise.resolve()
			})
			act(() => {
				shellStatus.push({ ...FRAME, frame: 1 })
			})
			expect(remote.show.mock.calls).toEqual([[1], [4]])
			expect(screen.getByText("5 / 9")).toBeTruthy()
			await act(async () => {
				pending.shift()?.()
				await Promise.resolve()
			})
			expect(screen.getByText("5 / 9")).toBeTruthy()

			// Its status hands the scrubber back to the worker's, failed or not.
			act(() => {
				shellStatus.push({ ...FRAME, frame: 4, failure: "damaged" })
			})
			expect(screen.getByText("5 / 9")).toBeTruthy()
			act(() => {
				shellStatus.push({ ...FRAME, frame: 5, playing: true })
			})
			expect(screen.getByText("6 / 9")).toBeTruthy()

			// Play drops a request still waiting: it would pause the playback.
			act(() => {
				shellStatus.push({ ...FRAME, frame: 5 })
			})
			remote.show.mockClear()
			fireEvent.click(next)
			fireEvent.click(next)
			expect(screen.getByText("8 / 9")).toBeTruthy()
			fireEvent.click(screen.getByRole("button", { name: "Play" }))
			expect(screen.getByText("6 / 9")).toBeTruthy()
			await act(async () => {
				pending.shift()?.()
				await Promise.resolve()
			})
			expect(remote.show.mock.calls).toEqual([[6]])
		} finally {
			remote.show.mockReset()
			remote.show.mockImplementation(() => Promise.resolve("ok"))
		}
	})

	it("asks for the frame on screen again when the slider is dragged away and back", async () => {
		let land: () => void = () => undefined

		renderViewer({ info: { ...INFO, frames: 9 }, failure: null })
		await screen.findByText("1 / 9")
		await act(async () => {
			await Promise.resolve()
		})
		remote.show.mockClear()
		remote.show.mockImplementationOnce(
			() =>
				new Promise(resolve => {
					land = () => {
						resolve("ok")
					}
				})
		)

		const slider = screen.getByLabelText("Frame")

		fireEvent.change(slider, { target: { value: "6" } })
		expect(screen.getByText("7 / 9")).toBeTruthy()
		fireEvent.change(slider, { target: { value: "0" } })
		expect(screen.getByText("1 / 9")).toBeTruthy()
		await act(async () => {
			land()
			await Promise.resolve()
		})
		expect(remote.show.mock.calls).toEqual([[6], [0]])
	})

	it("goes back to the frame shown when the one asked for could not be requested", async () => {
		renderViewer({ info: { ...INFO, frames: 3 }, failure: null })
		await screen.findByText("1 / 3")
		await act(async () => {
			await Promise.resolve()
		})
		remote.show.mockImplementationOnce(() => Promise.reject(new Error("the worker is gone")))
		fireEvent.click(screen.getByRole("button", { name: "Next frame" }))
		expect(screen.getByText("2 / 3")).toBeTruthy()
		expect(await screen.findByText("1 / 3")).toBeTruthy()
	})

	it("shows a frame that failed as a notice on a multi-frame image, as a card with the tags on a single frame", async () => {
		renderViewer({ info: INFO, failure: null })
		await screen.findByText("CT · 3×2")

		act(() => {
			shellStatus.push({ frame: 0, window: null, atDefault: true, playing: false, failure: "mismatch", reduced: false })
		})
		expect(screen.getByText("Pixel data doesn't match its header.")).toBeTruthy()
		expect(screen.queryByRole("button", { name: "Try again" })).toBeNull()

		// The file's tags are still a button away, and the card one more.
		fireEvent.click(screen.getByRole("button", { name: "Tags" }))
		expect(await screen.findByText("Patient's Name")).toBeTruthy()
		fireEvent.click(screen.getByRole("button", { name: "Image" }))
		expect(await screen.findByText("Pixel data doesn't match its header.")).toBeTruthy()
	})

	it("offers Try again, which opens the file in a new worker, when a single frame could not be read", async () => {
		const first = worker.owned
		const reopen = vi.fn(() => Promise.resolve<DicomOpenResult>({ info: INFO, failure: null }))

		renderViewer({ info: INFO, failure: null })
		await screen.findByText("CT · 3×2")
		act(() => {
			shellStatus.push({ ...FRAME, failure: "unreadable" })
		})
		expect(screen.getByText("This frame couldn't be shown.")).toBeTruthy()
		// The card holds one action beside Download.
		expect(screen.queryByRole("button", { name: "Tags" })).toBeNull()

		try {
			worker.owned = { run: call => Promise.resolve(call({ ...remote, open: reopen })) }
			worker.generation = 2
			fireEvent.click(screen.getByRole("button", { name: "Try again" }))
			expect(await screen.findByText("CT · 3×2")).toBeTruthy()
			expect(reopen).toHaveBeenCalledTimes(1)
			expect(screen.queryByText("This frame couldn't be shown.")).toBeNull()
		} finally {
			worker.owned = first
			worker.generation = 1
		}
	})

	it.each([
		["notDicom", "This file couldn't be read as DICOM."],
		["damaged", "This DICOM file is damaged."],
		["tooLarge", "This file is too large to preview."]
	] as const)("shows the %s card", async (failure, message) => {
		renderViewer({ info: null, failure })

		expect(await screen.findByText(message)).toBeTruthy()
		expect(screen.queryByRole("button", { name: "Try again" })).toBeNull()
	})

	it("offers Try again when the file could not be read", async () => {
		renderViewer({ info: null, failure: "unreadable" })

		fireEvent.click(await screen.findByRole("button", { name: "Try again" }))
		await vi.waitFor(() => {
			expect(remote.open).toHaveBeenCalledTimes(2)
		})
	})

	it("sends a refined device profile's budget to the open file instead of opening it again", async () => {
		remote.open.mockClear()
		renderViewer({ info: INFO, failure: null })
		await vi.waitFor(() => {
			expect(remote.open).toHaveBeenCalledTimes(1)
		})
		expect(remote.open.mock.calls[0]?.[1]).toEqual({ decodeBytes: 1024 * 1024 * 1024 })

		act(() => {
			device.refine(true)
		})
		await vi.waitFor(() => {
			expect(remote.setBudget).toHaveBeenLastCalledWith({ decodeBytes: 384 * 1024 * 1024 })
		})
		expect(remote.open).toHaveBeenCalledTimes(1)
		device.refine(false)
	})

	it("copies the whole of a value its row shows cut, from the worker", async () => {
		const writeText = vi.fn((_text: string) => Promise.resolve())

		Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
		remote.tags.mockResolvedValueOnce({
			rows: [
				{
					tag: "(0008,1030)",
					vr: "LO",
					name: "Study Description",
					item: null,
					value: "the whole…",
					truncated: true,
					length: 2048,
					children: 0,
					isPrivate: false
				}
			],
			more: 0
		})
		renderViewer({ info: INFO, failure: null })
		fireEvent.click(await screen.findByRole("button", { name: "Tags" }))
		fireEvent.click(await screen.findByRole("button", { name: "Copy value" }))
		await vi.waitFor(() => {
			expect(writeText).toHaveBeenCalledWith("the whole value")
		})
		expect(remote.tagValue).toHaveBeenCalledWith([0])
		Reflect.deleteProperty(navigator, "clipboard")
	})

	it("closes a bridge that opens only once the viewer is gone", async () => {
		const opened = bridge.open()
		let resolve: (value: typeof opened) => void = () => undefined

		bridge.openSource.mockImplementationOnce(
			() =>
				new Promise(done => {
					resolve = done
				})
		)
		remote.open.mockClear()
		render(<DicomViewer item={linkedFileItem("IM0001.dcm")} />)
		await vi.waitFor(() => {
			expect(bridge.openSource).toHaveBeenCalled()
		})
		cleanup()
		resolve(opened)
		await vi.waitFor(() => {
			expect(opened.close).toHaveBeenCalledTimes(1)
		})
		expect(remote.open).not.toHaveBeenCalled()
	})

	it("keeps the tags a button away when the image cannot be drawn", async () => {
		renderViewer({ info: { ...INFO, image: "unsupported" }, failure: null })

		fireEvent.click(await screen.findByRole("button", { name: "Tags" }))
		expect(await screen.findByText("Patient's Name")).toBeTruthy()
		fireEvent.click(screen.getByRole("button", { name: "Image" }))
		expect(await screen.findByText("This image's encoding can't be shown here.")).toBeTruthy()
	})
})
