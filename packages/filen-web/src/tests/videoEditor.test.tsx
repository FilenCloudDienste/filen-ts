// @vitest-environment jsdom

import { isMacPlatform } from "@filen/shared/keymap"
import { cloneElement, createRef } from "react"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import "@/lib/i18n"
import type { DriveItem } from "@/features/drive/lib/item"
import type { VideoEditRecipe } from "@/features/preview/videoEdit/types"
import { identityVideoRecipe } from "@/features/preview/videoEdit/lib/recipe"
import { useTransfersStore } from "@/features/transfers/store/useTransfersStore"
import { makeTransfer } from "@/tests/fixtures/transfers"
import { PREVIEW_ACTIONS } from "@/features/preview/lib/keymap"
import { registerAction } from "@/lib/keymap/registry"
import { FILTER_PRESETS } from "@/features/preview/imageEdit/lib/filters"
import { FAKE_PLAN, fakeVideoEditClient } from "@/tests/support/fakeVideoEditClient"

// The video editor over a fake client: the Save popover says what the plan says (fast or re-encode, size and time,
// drops, HDR, the original's fate, the targets in the plan's order, options this browser cannot do disabled), a
// snapped cut shows its chip and Make precise asks for precise cuts, the trim handles step a frame, a second and to
// their bounds from the keyboard, Mod+Z and Mod+Shift+Z undo and redo, an export shows its progress and continues in the
// background as a transfer, a failed one retries with the same edits, and offline nothing can be saved.

const state = vi.hoisted(() => ({ online: true }))
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn() }))

vi.mock("sonner", () => ({ toast }))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => state.online }))
vi.mock("@/features/preview/hooks/usePreviewVideo", () => ({ usePreviewVideo: () => ({ controller: null, snapshot: null }) }))

const { VideoEditor } = await import("@/features/preview/videoEdit/components/videoEditor")

type VideoFrameSaveOutcome = Awaited<ReturnType<Parameters<typeof VideoEditor>[0]["onSaveFrame"]>>

type VideoEditorCommands = NonNullable<Parameters<typeof VideoEditor>[0]["commandsRef"]["current"]>

const ITEM = { type: "file", data: { uuid: "video-1" } } as unknown as DriveItem
const COPY = { type: "file", data: { uuid: "copy-1" } } as unknown as DriveItem

class FakeResizeObserver {
	observe = vi.fn()
	unobserve = vi.fn()
	disconnect = vi.fn()
}

function mount(options: Parameters<typeof fakeVideoEditClient>[0] = {}) {
	const fake = fakeVideoEditClient(options)
	const onDirtyChange = vi.fn()
	const onExit = vi.fn()
	const onSaveSettled = vi.fn()
	const onSaveStarted = vi.fn((target: string) => (saved: DriveItem | null) => {
		onSaveSettled(saved, target)
	})
	const onCancel = vi.fn()
	const onSaveFrame = vi.fn((_blob: Blob, _extension: "jpg"): Promise<VideoFrameSaveOutcome> =>
		Promise.resolve({ status: "success", name: "clip (edited).jpg" })
	)
	const commandsRef = createRef<VideoEditorCommands | null>()
	const element = (
		<VideoEditor
			client={fake.client}
			info={fake.info}
			item={ITEM}
			name="clip.mp4"
			title="clip.mp4"
			onDirtyChange={onDirtyChange}
			onCancel={onCancel}
			onExit={onExit}
			onSaveStarted={onSaveStarted}
			onSaveFrame={onSaveFrame}
			commandsRef={commandsRef}
		/>
	)
	const view = render(element)
	const root = view.container.querySelector<HTMLElement>("[data-preview-surface]")

	if (root === null) {
		throw new Error("no editor root")
	}

	return { ...fake, onDirtyChange, onExit, onSaveStarted, onSaveSettled, onCancel, onSaveFrame, commandsRef, element, view, root }
}

function lastPlanned(plans: readonly VideoEditRecipe[]): VideoEditRecipe {
	const recipe = plans.at(-1)

	if (recipe === undefined) {
		throw new Error("nothing planned")
	}

	return recipe
}

function startHandle(): HTMLElement {
	return screen.getByRole("slider", { name: "Start of part 1" })
}

// Trims a frame off the start, which makes the editor dirty.
function trimAFrame(): void {
	fireEvent.keyDown(startHandle(), { key: "ArrowRight" })
}

function playhead(): HTMLVideoElement {
	const video = document.querySelector("video")

	if (video === null) {
		throw new Error("no video")
	}

	return video
}

// The Crop tab's aspect chips shown as chosen.
function pressedAspects(): string[] {
	return ["Free", "Original", "Square", "16:9", "9:16", "4:3"].filter(
		name => screen.getByRole("button", { name }).getAttribute("aria-pressed") === "true"
	)
}

async function openSave(): Promise<HTMLElement> {
	const trigger = screen.getAllByRole("button", { name: "Save" })[0]

	if (trigger === undefined) {
		throw new Error("no Save")
	}

	fireEvent.click(trigger)

	return await screen.findByRole("dialog")
}

const mac = isMacPlatform()

function modKey(root: HTMLElement, key: string, shift = false): void {
	fireEvent.keyDown(root, { key, code: `Key${key.toUpperCase()}`, ctrlKey: !mac, metaKey: mac, shiftKey: shift })
}

beforeAll(() => {
	for (const def of PREVIEW_ACTIONS) {
		registerAction(def)
	}
})

beforeEach(() => {
	state.online = true
	toast.success.mockClear()
	toast.error.mockClear()
	vi.stubGlobal("ResizeObserver", FakeResizeObserver)
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
	HTMLMediaElement.prototype.pause = vi.fn()
	HTMLMediaElement.prototype.play = vi.fn(() => Promise.resolve())
	Element.prototype.setPointerCapture = vi.fn()
	Element.prototype.releasePointerCapture = vi.fn()
	Element.prototype.hasPointerCapture = vi.fn(() => true)
})

afterEach(() => {
	vi.unstubAllGlobals()
})

describe("VideoEditor", () => {
	it("starts with the edits its client was opened with, unsaved, and Revert drops them", async () => {
		const initialRecipe: VideoEditRecipe = { ...identityVideoRecipe(100), keep: [{ start: 5, end: 90 }] }
		const { plans, onDirtyChange } = mount({ initialRecipe })

		expect(startHandle().getAttribute("aria-valuetext")).toBe("00:05.00")
		expect(onDirtyChange).toHaveBeenLastCalledWith(true)
		await waitFor(() => {
			expect(lastPlanned(plans)).toEqual(initialRecipe)
		})

		fireEvent.click(screen.getByRole("button", { name: "Revert" }))
		expect(startHandle().getAttribute("aria-valuetext")).toBe("00:00.00")
		expect(onDirtyChange).toHaveBeenLastCalledWith(false)
	})

	it("marks its root as a preview surface and plans the untouched recipe", async () => {
		const { plans, onDirtyChange } = mount()

		await waitFor(() => {
			expect(plans.length).toBeGreaterThan(0)
		})

		expect(lastPlanned(plans).keep).toEqual([{ start: 0, end: 100 }])
		expect(onDirtyChange).not.toHaveBeenCalled()
		expect(screen.getAllByRole("button", { name: "Save" })[0]).toHaveProperty("disabled", true)
	})

	it("trims from the keyboard a frame, a second, and to the bound at a time", async () => {
		const { plans, onDirtyChange } = mount()

		trimAFrame()

		await waitFor(() => {
			expect(lastPlanned(plans).keep[0]?.start).toBeCloseTo(0.04)
		})
		expect(onDirtyChange).toHaveBeenLastCalledWith(true)
		expect(startHandle().getAttribute("aria-valuetext")).toBe("00:00.04")

		fireEvent.keyDown(startHandle(), { key: "ArrowRight", shiftKey: true })
		expect(startHandle().getAttribute("aria-valuetext")).toBe("00:01.04")

		fireEvent.keyDown(startHandle(), { key: "PageUp" })
		expect(startHandle().getAttribute("aria-valuetext")).toBe("00:11.04")

		const end = screen.getByRole("slider", { name: "End of part 1" })

		fireEvent.keyDown(end, { key: "Home" })
		// The end stops a minimum length after the start.
		expect(end.getAttribute("aria-valuetext")).toBe("00:11.14")
	})

	it("undoes and redoes with Mod+Z and Mod+Shift+Z, and Revert goes back to the original", async () => {
		const { root, onDirtyChange } = mount()

		trimAFrame()
		await new Promise(resolve => setTimeout(resolve, 600))
		fireEvent.keyDown(startHandle(), { key: "ArrowRight", shiftKey: true })
		expect(startHandle().getAttribute("aria-valuetext")).toBe("00:01.04")

		modKey(root, "z")
		expect(startHandle().getAttribute("aria-valuetext")).toBe("00:00.04")

		modKey(root, "z")
		expect(startHandle().getAttribute("aria-valuetext")).toBe("00:00.00")
		expect(onDirtyChange).toHaveBeenLastCalledWith(false)

		modKey(root, "z", true)
		expect(startHandle().getAttribute("aria-valuetext")).toBe("00:00.04")

		fireEvent.click(screen.getByRole("button", { name: "Revert" }))
		expect(startHandle().getAttribute("aria-valuetext")).toBe("00:00.00")
	})

	it("keeps the redo steps for a choice that changes nothing", () => {
		const { root } = mount()

		trimAFrame()
		modKey(root, "z")

		const redo = screen.getByRole("button", { name: "Redo" })

		expect(redo).toHaveProperty("disabled", false)

		fireEvent.click(screen.getByRole("tab", { name: "Crop" }))
		fireEvent.click(screen.getByRole("button", { name: "Reset" }))
		expect(redo).toHaveProperty("disabled", false)
		expect(screen.getByRole("button", { name: "Undo" })).toHaveProperty("disabled", true)

		modKey(root, "z", true)
		expect(startHandle().getAttribute("aria-valuetext")).toBe("00:00.04")
	})

	it("keeps a text box a shorter output hides, for when the length comes back", async () => {
		const { plans } = mount()

		playhead().currentTime = 60
		fireEvent.click(screen.getByRole("tab", { name: "Text" }))
		fireEvent.click(screen.getByRole("button", { name: "Add text" }))
		await waitFor(() => {
			expect(lastPlanned(plans).text).toMatchObject([{ startSec: 60, endSec: 63 }])
		})

		fireEvent.click(screen.getByRole("tab", { name: "Speed" }))
		fireEvent.click(screen.getByRole("button", { name: "2×" }))
		await waitFor(() => {
			expect(lastPlanned(plans)).toMatchObject({ speed: 2, text: [] })
		})

		fireEvent.click(screen.getByRole("button", { name: "1×" }))
		await waitFor(() => {
			expect(lastPlanned(plans)).toMatchObject({ speed: 1, text: [{ startSec: 60, endSec: 63 }] })
		})
	})

	it("exports the text boxes as planned, cut to the shorter output", async () => {
		const { exports } = mount()

		playhead().currentTime = 49
		fireEvent.click(screen.getByRole("tab", { name: "Text" }))
		fireEvent.click(screen.getByRole("button", { name: "Add text" }))
		fireEvent.click(screen.getByRole("tab", { name: "Speed" }))
		fireEvent.click(screen.getByRole("button", { name: "2×" }))
		fireEvent.click(await within(await openSave()).findByRole("button", { name: "Save" }))

		expect(exports[0]?.recipe.text).toMatchObject([{ startSec: 49, endSec: 50 }])
	})

	it("takes the crop's aspect along when the picture is turned, and back on undo and redo", async () => {
		const { root, plans } = mount()

		fireEvent.click(screen.getByRole("tab", { name: "Crop" }))
		expect(pressedAspects()).toEqual(["Free"])

		fireEvent.click(screen.getByRole("button", { name: "9:16" }))
		expect(pressedAspects()).toEqual(["9:16"])
		fireEvent.click(screen.getByRole("button", { name: "Rotate right" }))
		expect(pressedAspects()).toEqual(["16:9"])

		modKey(root, "z")
		expect(pressedAspects()).toEqual(["9:16"])
		modKey(root, "z")
		expect(pressedAspects()).toEqual(["Free"])
		modKey(root, "z", true)
		expect(pressedAspects()).toEqual(["9:16"])

		// 3:4 is no preset of the panel's: locked, with none pressed.
		fireEvent.click(screen.getByRole("button", { name: "4:3" }))
		fireEvent.click(screen.getByRole("button", { name: "Rotate left" }))
		expect(pressedAspects()).toEqual([])
		fireEvent.click(screen.getByRole("button", { name: "Rotate left" }))
		expect(pressedAspects()).toEqual(["4:3"])

		fireEvent.click(screen.getByRole("button", { name: "Revert" }))
		expect(pressedAspects()).toEqual(["Free"])
		modKey(root, "z")
		expect(pressedAspects()).toEqual(["4:3"])
		await waitFor(() => {
			expect(lastPlanned(plans).rotate).toBe(180)
		})
	})

	it("never plans again for a step that changes the aspect alone", async () => {
		const { plans } = mount()

		fireEvent.click(screen.getByRole("tab", { name: "Crop" }))
		fireEvent.click(screen.getByRole("button", { name: "9:16" }))
		await waitFor(() => {
			expect(lastPlanned(plans).crop).not.toBeNull()
		})

		const planned = plans.length

		fireEvent.click(screen.getByRole("button", { name: "Free" }))
		expect(pressedAspects()).toEqual(["Free"])
		await new Promise(resolve => setTimeout(resolve, 250))
		expect(plans).toHaveLength(planned)
	})

	it("leaves a key pressed in the Save popover to the popover", async () => {
		const { root, plans, exports } = mount()

		playhead().currentTime = 10
		fireEvent.keyDown(root, { key: "i", code: "KeyI" })
		playhead().currentTime = 20
		fireEvent.keyDown(root, { key: "o", code: "KeyO" })
		fireEvent.click(screen.getByRole("tab", { name: "Audio" }))
		fireEvent.click(screen.getByRole("switch", { name: "Mute" }))
		await waitFor(() => {
			expect(lastPlanned(plans).audio.mute).toBe(true)
		})

		const chip = within(await openSave()).getByRole("button", { name: "Medium" })

		chip.focus()
		fireEvent.keyDown(chip, { key: "Backspace", code: "Backspace" })
		modKey(chip, "z")
		expect(screen.getByRole("button", { name: "Undo" })).toHaveProperty("disabled", false)
		expect(screen.queryByRole("button", { name: /^Restore/ })).toBeNull()

		// The browser's own Save page as stays shut, and nothing is saved.
		const save = new KeyboardEvent("keydown", {
			key: "S",
			code: "KeyS",
			shiftKey: true,
			ctrlKey: !mac,
			metaKey: mac,
			bubbles: true,
			cancelable: true
		})

		act(() => {
			chip.dispatchEvent(save)
		})
		expect(save.defaultPrevented).toBe(true)
		expect(exports).toHaveLength(0)
		expect(lastPlanned(plans)).toMatchObject({ keep: [{ start: 0, end: 100 }], audio: { mute: true } })
	})

	it("leaves a key pressed in the changed-elsewhere question to the question", async () => {
		const { exports } = mount()

		trimAFrame()
		fireEvent.click(await within(await openSave()).findByRole("button", { name: "Save" }))
		await act(async () => {
			exports[0]?.settle({ status: "remoteChanged", currentUuid: "newer" })
			await Promise.resolve()
		})

		modKey(within(await screen.findByRole("alertdialog")).getByRole("button", { name: /copy/i }), "z")

		expect(screen.getByRole("slider", { name: "Start of part 1", hidden: true }).getAttribute("aria-valuetext")).toBe("00:00.04")
	})

	it("keeps a selection made at either end inside the video", async () => {
		const { root, plans } = mount()

		playhead().currentTime = 100
		fireEvent.keyDown(root, { key: "i", code: "KeyI" })
		fireEvent.keyDown(root, { key: "Delete", code: "Delete" })
		await waitFor(() => {
			expect(lastPlanned(plans).keep).toEqual([{ start: 0, end: 99.9 }])
		})

		playhead().currentTime = 0
		fireEvent.keyDown(root, { key: "o", code: "KeyO" })
		fireEvent.keyDown(root, { key: "Delete", code: "Delete" })
		await waitFor(() => {
			expect(lastPlanned(plans).keep).toEqual([{ start: 0.1, end: 99.9 }])
		})
	})

	it("summarises the plan in the Save popover, targets in the plan's order", async () => {
		mount({
			info: { hasLocation: true },
			planFor: () => ({
				mode: "transcode",
				dropped: ["subtitles", "chapters", "location"],
				hdr: "toSdr",
				targets: ["copy", "inPlace"],
				unavailable: ["resize"],
				estimateBytes: 120 * 1024 * 1024,
				estimateSeconds: 185
			})
		})

		trimAFrame()

		const popover = await openSave()

		await within(popover).findByText("Re-encode")
		expect(within(popover).getByText(/about 3 min/)).toBeTruthy()
		expect(within(popover).getByText("Subtitles and chapters removed")).toBeTruthy()
		expect(within(popover).getByText("Location removed")).toBeTruthy()
		expect(within(popover).getByText("HDR will be converted to SDR")).toBeTruthy()
		expect(within(popover).getByText("Versions are off: Save replaces the original for good.")).toBeTruthy()
		expect(within(popover).getByRole("button", { name: "1080p" })).toHaveProperty("disabled", true)
		expect(within(popover).getByRole("button", { name: "Original" })).toHaveProperty("disabled", false)
		expect(within(popover).getByText("Remove location")).toBeTruthy()

		const actions = within(popover)
			.getAllByRole("button")
			.map(button => button.textContent)
			.filter(text => text === "Save" || text === "Save as copy")

		expect(actions).toEqual(["Save as copy", "Save"])
	})

	it("calls a fast save fast and keeps the previous version", async () => {
		mount()

		trimAFrame()

		const popover = await openSave()

		await within(popover).findByText("Fast – no re-encode")
		expect(within(popover).getByText("Previous version kept in Versions")).toBeTruthy()
	})

	it("shows where a fast cut snaps and makes it precise on request", async () => {
		const { plans } = mount({
			planFor: recipe => (recipe.precise ? { mode: "transcode", snapped: [] } : { snapped: [{ requested: 10, actual: 12.1 }] })
		})

		const chip = await screen.findByText("Snaps 2.1 s later")

		expect(chip).toBeTruthy()
		expect(document.querySelector("[data-snap-ghost]")).not.toBeNull()

		fireEvent.click(screen.getByRole("button", { name: "Make precise" }))

		await waitFor(() => {
			expect(lastPlanned(plans).precise).toBe(true)
		})
		await waitFor(() => {
			expect(screen.queryByText("Snaps 2.1 s later")).toBeNull()
		})
	})

	it("disables what this browser cannot save, saying why", async () => {
		mount({ planFor: () => ({ unavailable: ["adjust", "text"] }) })

		await waitFor(() => {
			expect(screen.getByRole("tab", { name: "Adjust" })).toBeTruthy()
		})
		fireEvent.click(screen.getByRole("tab", { name: "Adjust" }))
		await screen.findByText("Not available in this browser")

		const panel = screen.getByRole("tabpanel")

		const sliders = panel.querySelectorAll('[data-slot="slider"]')

		expect(sliders.length).toBeGreaterThan(0)

		for (const slider of sliders) {
			expect(slider.hasAttribute("data-disabled")).toBe(true)
		}

		fireEvent.click(screen.getByRole("tab", { name: "Text" }))
		expect(screen.getByRole("button", { name: "Add text" })).toHaveProperty("disabled", true)
	})

	it("says that colour work saves an HDR video as SDR", async () => {
		mount({ info: { transfer: "hlg", bitDepth: 10 }, planFor: () => ({ hdr: "toSdr" }) })

		fireEvent.click(screen.getByRole("tab", { name: "Adjust" }))

		expect(await screen.findByText("Color changes save this HDR video as SDR.")).toBeTruthy()
	})

	it("offers to export without audio when only the sound blocks the save", async () => {
		const { plans } = mount({
			planFor: recipe => (recipe.audio.mute ? {} : { blockers: ["audioCodec"], mutingUnblocks: true })
		})

		trimAFrame()

		const popover = await openSave()

		expect(await within(popover).findByText("This browser can't re-encode this video's sound.")).toBeTruthy()
		expect(within(popover).getByRole("button", { name: "Save" })).toHaveProperty("disabled", true)

		fireEvent.click(within(popover).getByRole("button", { name: "Export without audio" }))

		await waitFor(() => {
			expect(lastPlanned(plans).audio.mute).toBe(true)
		})
		await waitFor(() => {
			expect(within(popover).getByRole("button", { name: "Save" })).toHaveProperty("disabled", false)
		})
	})

	it("blocks a save the picture cannot be re-encoded for, without a way out through the sound", async () => {
		mount({ planFor: () => ({ blockers: ["crop"], mutingUnblocks: false }) })

		trimAFrame()

		const popover = await openSave()

		expect(await within(popover).findByText("This browser can't re-encode the picture, which these edits need.")).toBeTruthy()
		expect(within(popover).queryByRole("button", { name: "Export without audio" })).toBeNull()
	})

	it("words a refused save and offers Retry only where it can help", async () => {
		const { exports, client } = mount()

		trimAFrame()
		fireEvent.click(await within(await openSave()).findByRole("button", { name: "Save" }))

		await act(async () => {
			exports[0]?.settle({ status: "refused", reason: "quota" })
			await Promise.resolve()
		})

		expect(screen.getByText("Not enough storage left for the saved video.")).toBeTruthy()

		fireEvent.click(screen.getByRole("button", { name: "Retry" }))
		expect(client.exportVideo).toHaveBeenCalledTimes(2)

		await act(async () => {
			exports[1]?.settle({ status: "refused", reason: "codec" })
			await Promise.resolve()
		})

		expect(screen.getByText("This video's format can't be saved in this browser.")).toBeTruthy()
		expect(screen.queryByRole("button", { name: "Retry" })).toBeNull()
	})

	it("asks when the file changed elsewhere before the save, and saves a copy on request", async () => {
		const { exports, onSaveSettled } = mount()

		trimAFrame()
		fireEvent.click(await within(await openSave()).findByRole("button", { name: "Save" }))

		await act(async () => {
			exports[0]?.settle({ status: "remoteChanged", currentUuid: "newer" })
			await Promise.resolve()
		})

		expect(onSaveSettled).toHaveBeenCalledWith(null, "inPlace")

		const dialog = await screen.findByRole("alertdialog")

		fireEvent.click(within(dialog).getByRole("button", { name: /copy/i }))

		expect(exports[1]?.target).toBe("copy")
		expect(screen.queryByRole("alertdialog")).toBeNull()
	})

	it("opens the Save popover when Save mine as a copy cannot start, offline", async () => {
		const { exports, client } = mount()

		trimAFrame()
		fireEvent.click(await within(await openSave()).findByRole("button", { name: "Save" }))

		// The connection drops while the dialog comes up.
		state.online = false
		await act(async () => {
			exports[0]?.settle({ status: "remoteChanged", currentUuid: "newer" })
			await Promise.resolve()
		})

		const dialog = await screen.findByRole("alertdialog")

		fireEvent.click(within(dialog).getByRole("button", { name: /copy/i }))

		expect(client.exportVideo).toHaveBeenCalledTimes(1)
		expect(screen.queryByRole("alertdialog")).toBeNull()
		expect(await screen.findByRole("dialog")).toBeTruthy()
	})

	it("keeps a failure shown and opens the Save popover when Retry comes before the plan for new edits", async () => {
		const { exports, client } = mount()

		trimAFrame()
		fireEvent.click(await within(await openSave()).findByRole("button", { name: "Save" }))

		await act(async () => {
			exports[0]?.settle({ status: "error", code: "uploadFailed" })
			await Promise.resolve()
		})

		// A nudge: the plan for these edits is not in yet.
		trimAFrame()
		fireEvent.click(screen.getByRole("button", { name: "Retry" }))

		expect(client.exportVideo).toHaveBeenCalledTimes(1)
		expect(screen.getByText("The video couldn't be saved.")).toBeTruthy()
		expect(await screen.findByRole("dialog")).toBeTruthy()
	})

	it("shows the export's progress and continues it in the background", async () => {
		const { exports, onExit, onDirtyChange } = mount()

		trimAFrame()

		const popover = await openSave()
		const save = await within(popover).findByRole("button", { name: "Save" })

		fireEvent.click(save)

		const running = exports[0]

		expect(running?.target).toBe("inPlace")
		expect(running?.recipe.keep[0]?.start).toBeCloseTo(0.04)

		act(() => {
			running?.progress({ fraction: 0.54, bytesWritten: 1000, etaSeconds: 180 })
		})

		expect(screen.getByText(/Exporting… 54%/)).toBeTruthy()
		expect(screen.getByText(/about 3 min/)).toBeTruthy()

		fireEvent.click(screen.getByRole("button", { name: "Continue in background" }))

		expect(running?.detachToTransfer).toHaveBeenCalledTimes(1)
		expect(onExit).toHaveBeenCalledTimes(1)
		expect(onDirtyChange).toHaveBeenLastCalledWith(false)

		await act(async () => {
			running?.settle({ status: "done", item: ITEM })
			await Promise.resolve()
		})

		expect(toast.success).toHaveBeenCalledWith("Saved clip.mp4")
	})

	it("keeps the edits of a save that failed in the background, on its row and its toast", async () => {
		const { exports } = mount({ transferId: "row" })

		trimAFrame()
		fireEvent.click(await within(await openSave()).findByRole("button", { name: "Save" }))
		fireEvent.click(screen.getByRole("button", { name: "Continue in background" }))
		useTransfersStore.setState({ transfers: [makeTransfer({ id: "row", status: "error" })] })
		await act(async () => {
			exports[0]?.settle({ status: "error", code: "uploadFailed" })
			await Promise.resolve()
		})

		expect(useTransfersStore.getState().transfers[0]?.retry).toMatchObject({
			kind: "videoExport",
			request: { item: ITEM, name: "clip.mp4", recipe: exports[0]?.recipe, target: "inPlace" }
		})
		expect(toast.error).toHaveBeenCalledTimes(1)
		expect(toast.error.mock.lastCall).toMatchObject([
			"clip.mp4 couldn't be saved.",
			{ description: "Uploading the saved video failed.", action: { label: "Try again" }, cancel: { label: "Open in editor" } }
		])
	})

	it("keeps a text box the output hides with the save sent to the background, and in the editor opened from it", async () => {
		const first = mount({ transferId: "row" })

		playhead().currentTime = 60
		fireEvent.click(screen.getByRole("tab", { name: "Text" }))
		fireEvent.click(screen.getByRole("button", { name: "Add text" }))
		fireEvent.click(screen.getByRole("tab", { name: "Speed" }))
		fireEvent.click(screen.getByRole("button", { name: "2×" }))
		fireEvent.click(await within(await openSave()).findByRole("button", { name: "Save" }))
		fireEvent.click(screen.getByRole("button", { name: "Continue in background" }))
		useTransfersStore.setState({ transfers: [makeTransfer({ id: "row", status: "error" })] })
		await act(async () => {
			first.exports[0]?.settle({ status: "error", code: "uploadFailed" })
			await Promise.resolve()
		})

		const retry = useTransfersStore.getState().transfers[0]?.retry

		if (retry?.kind !== "videoExport") {
			throw new Error("the save was not kept")
		}

		expect(first.exports[0]?.recipe).toMatchObject({ speed: 2, text: [] })
		expect(retry.request.recipe).toMatchObject({ speed: 2, text: [{ startSec: 60, endSec: 63 }] })

		first.view.unmount()

		const { plans } = mount({ initialRecipe: retry.request.recipe })

		await waitFor(() => {
			expect(lastPlanned(plans)).toMatchObject({ speed: 2, text: [] })
		})

		fireEvent.click(screen.getByRole("tab", { name: "Speed" }))
		fireEvent.click(screen.getByRole("button", { name: "1×" }))
		await waitFor(() => {
			expect(lastPlanned(plans)).toMatchObject({ speed: 1, text: [{ startSec: 60, endSec: 63 }] })
		})
	})

	it("leaves a failure in the editor to its own Retry", async () => {
		const { exports } = mount({ transferId: "row" })

		trimAFrame()
		fireEvent.click(await within(await openSave()).findByRole("button", { name: "Save" }))
		useTransfersStore.setState({ transfers: [makeTransfer({ id: "row", status: "error" })] })
		await act(async () => {
			exports[0]?.settle({ status: "error", code: "uploadFailed" })
			await Promise.resolve()
		})

		expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy()
		expect(useTransfersStore.getState().transfers[0]?.retry).toBeUndefined()
		expect(toast.error).not.toHaveBeenCalled()
	})

	it("hands a finished save to the overlay and leaves", async () => {
		const { exports, onExit, onSaveSettled } = mount()

		trimAFrame()

		const popover = await openSave()

		fireEvent.click(await within(popover).findByRole("button", { name: "Save as copy" }))

		await act(async () => {
			exports[0]?.settle({ status: "done", item: COPY })
			await Promise.resolve()
		})

		expect(onSaveSettled).toHaveBeenCalledWith(COPY, "copy")
		expect(onExit).toHaveBeenCalledTimes(1)
		expect(toast.success).toHaveBeenCalledWith("Saved a copy of clip.mp4")
	})

	it("cancels an export and retries a failed one with the same edits", async () => {
		const { exports, client } = mount()

		trimAFrame()

		const popover = await openSave()

		fireEvent.click(await within(popover).findByRole("button", { name: "Save" }))
		fireEvent.click(screen.getByRole("button", { name: "Cancel export" }))

		await waitFor(() => {
			expect(screen.queryByText(/Exporting…/)).toBeNull()
		})
		expect(exports[0]?.cancel).toHaveBeenCalledTimes(1)

		fireEvent.click(await within(await openSave()).findByRole("button", { name: "Save" }))

		await act(async () => {
			exports[1]?.settle({ status: "error", code: "uploadFailed" })
			await Promise.resolve()
		})

		expect(screen.getByText("The video couldn't be saved.")).toBeTruthy()

		fireEvent.click(screen.getByRole("button", { name: "Retry" }))

		expect(client.exportVideo).toHaveBeenCalledTimes(3)
		expect(exports[2]?.recipe).toBe(exports[1]?.recipe)
		expect(exports[2]?.target).toBe("inPlace")
	})

	it("cannot save offline", async () => {
		state.online = false
		mount()

		trimAFrame()

		const popover = await openSave()
		const save = await within(popover).findByRole("button", { name: "Save" })

		expect(save).toHaveProperty("disabled", true)
		expect(within(popover).getByText(/offline/i)).toBeTruthy()
	})

	it("opens the Save popover for the overlay's Mod+S once there is something to save", async () => {
		const { commandsRef } = mount()

		act(() => {
			commandsRef.current?.openSave()
		})
		expect(screen.queryByRole("dialog")).toBeNull()

		trimAFrame()
		act(() => {
			commandsRef.current?.openSave()
		})

		expect(await screen.findByRole("dialog")).toBeTruthy()
	})

	it("exports the copy of the file the overlay names, which its props may not say yet", async () => {
		const { commandsRef, client, plans } = mount()
		const placed = { type: "file", data: { uuid: "video-1", parent: "elsewhere" } } as unknown as DriveItem

		trimAFrame()
		await waitFor(() => {
			expect(lastPlanned(plans).keep[0]?.start).toBeCloseTo(0.04)
		})
		await act(async () => {
			await new Promise(resolve => setTimeout(resolve, 0))
			commandsRef.current?.saveCopy(placed)
		})

		expect(client.exportVideo).toHaveBeenCalledExactlyOnceWith(expect.anything(), "copy", expect.anything(), placed)
	})

	it("saves a copy straight from Mod+Shift+S only when the popover has nothing to say", async () => {
		const { root, plans, exports } = mount()

		trimAFrame()
		await waitFor(() => {
			expect(lastPlanned(plans).keep[0]?.start).toBeCloseTo(0.04)
		})
		await new Promise(resolve => setTimeout(resolve, 0))

		modKey(root, "s", true)

		expect(exports[0]?.target).toBe("copy")
		expect(screen.queryByRole("dialog")).toBeNull()
	})

	it("opens the Save popover on Mod+Shift+S, Save as copy focused, when the save converts HDR", async () => {
		const { root, plans, exports } = mount({ planFor: () => ({ hdr: "toSdr" }) })

		trimAFrame()
		await waitFor(() => {
			expect(lastPlanned(plans).keep[0]?.start).toBeCloseTo(0.04)
		})
		await new Promise(resolve => setTimeout(resolve, 0))

		modKey(root, "s", true)

		const popover = await screen.findByRole("dialog")

		expect(exports).toHaveLength(0)
		await waitFor(() => {
			expect(document.activeElement).toBe(within(popover).getByRole("button", { name: "Save as copy" }))
		})
		expect(within(popover).getByText("HDR will be converted to SDR")).toBeTruthy()
	})

	it("says when the save could not be worked out and asks again on Retry", async () => {
		const { client } = mount()
		let fail = true

		client.plan.mockImplementation(() => (fail ? Promise.reject(new Error("probe gone")) : Promise.resolve(FAKE_PLAN)))
		trimAFrame()

		const popover = await openSave()

		await within(popover).findByText("Couldn't work out the save.")
		expect(within(popover).queryByText("Fast – no re-encode")).toBeNull()

		fail = false
		fireEvent.click(within(popover).getByRole("button", { name: "Retry" }))

		await within(popover).findByText("Fast – no re-encode")
		expect(within(popover).queryByText("Couldn't work out the save.")).toBeNull()
	})

	it("works the save out again once the file is renamed elsewhere", async () => {
		const { client, element, view } = mount()

		await waitFor(() => {
			expect(client.plan).toHaveBeenCalledTimes(1)
		})

		const renamed = { ...ITEM }

		client.plan.mockResolvedValue({ ...FAKE_PLAN, mode: "transcode" })
		view.rerender(cloneElement(element, { item: renamed, name: "clip.mkv" }))
		trimAFrame()

		const popover = await openSave()

		await within(popover).findByText("Re-encode")
		expect(client.plan.mock.lastCall?.[1]).toBe(renamed)

		// Another object of the same file under its name asks nothing.
		const asked = client.plan.mock.calls.length

		view.rerender(cloneElement(element, { item: { ...ITEM }, name: "clip.mkv" }))
		expect(within(popover).queryByText("Working out the save…")).toBeNull()
		expect(client.plan).toHaveBeenCalledTimes(asked)
	})

	it("shows the summary as worked out again after each edit, never the previous one", async () => {
		const { plans } = mount({ planFor: recipe => (recipe.keep[0]?.start === 0 ? {} : { mode: "transcode" }) })

		trimAFrame()

		const popover = await openSave()

		await within(popover).findByText("Re-encode")

		fireEvent.keyDown(startHandle(), { key: "Home" })

		expect(within(popover).getByText("Working out the save…")).toBeTruthy()
		expect(within(popover).queryByText("Re-encode")).toBeNull()
		await waitFor(() => {
			expect(lastPlanned(plans).keep[0]?.start).toBe(0)
		})
	})

	it("moves focus to Continue in background as an export starts, and to Retry when it fails", async () => {
		const { exports } = mount()

		trimAFrame()
		fireEvent.click(await within(await openSave()).findByRole("button", { name: "Save" }))

		await waitFor(() => {
			expect(document.activeElement).toBe(screen.getByRole("button", { name: "Continue in background" }))
		})
		expect(screen.getByRole("progressbar", { name: "Export progress" })).toBeTruthy()

		await act(async () => {
			exports[0]?.settle({ status: "error", code: "stalled" })
			await Promise.resolve()
		})

		expect(screen.getByText("The export stopped making progress.")).toBeTruthy()
		await waitFor(() => {
			expect(document.activeElement).toBe(screen.getByRole("button", { name: "Retry" }))
		})

		fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))

		await waitFor(() => {
			expect(document.activeElement).toBe(screen.getAllByRole("button", { name: "Save" })[0])
		})
	})

	it("keeps a failed export's Retry off while offline", async () => {
		const { exports, client } = mount()

		trimAFrame()
		fireEvent.click(await within(await openSave()).findByRole("button", { name: "Save" }))

		// The connection went while it ran; the failure's render reads it.
		state.online = false

		await act(async () => {
			exports[0]?.settle({ status: "error", code: "workerLost" })
			await Promise.resolve()
		})

		const retry = screen.getByRole("button", { name: "Retry" })

		expect(screen.getByText("The export stopped unexpectedly.")).toBeTruthy()
		expect(retry.getAttribute("aria-disabled")).toBe("true")
		fireEvent.click(retry)
		expect(client.exportVideo).toHaveBeenCalledTimes(1)
		// The failure stays on screen to retry later.
		expect(screen.getByText("The export stopped unexpectedly.")).toBeTruthy()
	})

	it("draws the filter thumbnails with one call per settled frame", async () => {
		const { client } = mount()

		fireEvent.click(screen.getByRole("tab", { name: "Adjust" }))

		await waitFor(() => {
			expect(client.filterThumbnails).toHaveBeenCalledTimes(1)
		})
		expect(client.filterThumbnails.mock.calls[0]?.[2]).toEqual([null, ...FILTER_PRESETS.map(preset => preset.id)])
		expect(client.frameAt).not.toHaveBeenCalled()
	})

	it("asks for no thumbnails while an export holds the decoder, and asks once it ends", async () => {
		const { client, setDecodingSuspended } = mount()

		act(() => {
			setDecodingSuspended(true)
		})
		fireEvent.click(screen.getByRole("tab", { name: "Adjust" }))
		await new Promise(resolve => setTimeout(resolve, 0))
		expect(client.filterThumbnails).not.toHaveBeenCalled()

		act(() => {
			setDecodingSuspended(false)
		})

		await waitFor(() => {
			expect(client.filterThumbnails).toHaveBeenCalledTimes(1)
		})
	})

	it("keeps a trim handle moved from the keyboard in the zoomed view", async () => {
		mount()

		for (let index = 0; index < 4; index++) {
			fireEvent.click(screen.getByRole("button", { name: "Zoom in" }))
		}

		const end = screen.getByRole("slider", { name: "End of part 1" })

		// Zoomed in at the start: the end is out of view, and out of the tab order.
		expect(end.className).toContain("not-focus:hidden")

		const start = startHandle()

		start.focus()
		fireEvent.keyDown(start, { key: "End" })

		await waitFor(() => {
			expect(startHandle().className).not.toContain("not-focus:hidden")
		})
		expect(startHandle().getAttribute("aria-valuetext")).toBe("01:39.90")
	})

	it("removes a selected section and restores it from the Trim tab", async () => {
		const { root, plans } = mount()

		await waitFor(() => {
			expect(plans.length).toBeGreaterThan(0)
		})

		const video = document.querySelector("video")

		if (video === null) {
			throw new Error("no video")
		}

		video.currentTime = 10
		fireEvent.keyDown(root, { key: "i", code: "KeyI" })
		video.currentTime = 20
		fireEvent.keyDown(root, { key: "o", code: "KeyO" })
		fireEvent.keyDown(root, { key: "Delete", code: "Delete" })

		await waitFor(() => {
			expect(lastPlanned(plans).keep).toEqual([
				{ start: 0, end: 10 },
				{ start: 20, end: 100 }
			])
		})

		fireEvent.click(screen.getByRole("button", { name: "Restore 00:10.00 to 00:20.00" }))

		await waitFor(() => {
			expect(lastPlanned(plans).keep).toEqual([{ start: 0, end: 100 }])
		})
	})

	it("keeps the split markers through a removal, its undo and a revert", async () => {
		const { root, plans } = mount()

		await waitFor(() => {
			expect(plans.length).toBeGreaterThan(0)
		})

		const video = document.querySelector("video")
		const track = screen.getByRole("group", { name: "Timeline" })

		if (video === null) {
			throw new Error("no video")
		}

		// 1000 px for the clip's 100 s: a click at x is at x / 10 s.
		vi.spyOn(track, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1000, 80))

		const clickPart = (clientX: number): void => {
			fireEvent.pointerDown(track, { pointerId: 1, pointerType: "mouse", button: 0, clientX })
			fireEvent.pointerUp(track, { pointerId: 1, pointerType: "mouse", button: 0, clientX })
		}
		const remove = (): void => {
			fireEvent.keyDown(root, { key: "Delete", code: "Delete" })
		}

		for (const time of [10, 20, 30]) {
			video.currentTime = time
			fireEvent.keyDown(root, { key: "s", code: "KeyS" })
		}

		clickPart(150)
		remove()
		await waitFor(() => {
			expect(lastPlanned(plans).keep).toEqual([
				{ start: 0, end: 10 },
				{ start: 20, end: 100 }
			])
		})

		// Undone, the part is one click away again.
		modKey(root, "z")
		await waitFor(() => {
			expect(lastPlanned(plans).keep).toEqual([{ start: 0, end: 100 }])
		})
		clickPart(150)
		remove()
		await waitFor(() => {
			expect(lastPlanned(plans).keep).toEqual([
				{ start: 0, end: 10 },
				{ start: 20, end: 100 }
			])
		})

		// Revert, then Undo: the cut is back with the splits that bound the next part.
		fireEvent.click(screen.getByRole("button", { name: "Revert" }))
		await waitFor(() => {
			expect(lastPlanned(plans).keep).toEqual([{ start: 0, end: 100 }])
		})
		modKey(root, "z")
		await waitFor(() => {
			expect(lastPlanned(plans).keep).toEqual([
				{ start: 0, end: 10 },
				{ start: 20, end: 100 }
			])
		})
		clickPart(250)
		remove()
		await waitFor(() => {
			expect(lastPlanned(plans).keep).toEqual([
				{ start: 0, end: 10 },
				{ start: 30, end: 100 }
			])
		})
	})
})

describe("VideoEditor saving a frame", () => {
	beforeEach(() => {
		// jsdom encodes no canvas: the still is any JPEG blob.
		vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (callback: BlobCallback) {
			callback(new Blob(["jpeg"], { type: "image/jpeg" }))
		})
	})

	async function saveFrame(outcome: VideoFrameSaveOutcome | Error): Promise<void> {
		const { onSaveFrame } = mount()

		onSaveFrame.mockImplementationOnce(() => (outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome)))
		fireEvent.click(screen.getByRole("button", { name: "Save frame as image" }))
		await waitFor(() => {
			expect(onSaveFrame).toHaveBeenCalledTimes(1)
		})
		await act(async () => {
			await Promise.resolve()
		})
	}

	it("says the saved still's name", async () => {
		await saveFrame({ status: "success", name: "clip (edited).jpg" })

		await waitFor(() => {
			expect(toast.success).toHaveBeenCalledWith("Saved clip (edited).jpg")
		})
		expect(toast.error).not.toHaveBeenCalled()
	})

	it("says why the SDK refused the still", async () => {
		await saveFrame({
			status: "error",
			dto: { species: "sdk", message: "upload failed", label: "upload failed", serverMessage: "Your storage is full" }
		})

		await waitFor(() => {
			expect(toast.error).toHaveBeenCalledWith("Your storage is full")
		})
	})

	it("says the frame could not be saved when there is nothing to save it beside", async () => {
		await saveFrame({ status: "unavailable" })

		await waitFor(() => {
			expect(toast.error).toHaveBeenCalledWith("The frame couldn't be saved.")
		})
	})

	it("takes the still on its own lane, once per press while one is in flight", async () => {
		const { client, onSaveFrame } = mount()
		const upload = Promise.withResolvers<VideoFrameSaveOutcome>()

		onSaveFrame.mockImplementationOnce(() => upload.promise)

		const button = screen.getByRole("button", { name: "Save frame as image" })

		fireEvent.click(button)
		fireEvent.click(button)
		await waitFor(() => {
			expect(onSaveFrame).toHaveBeenCalledTimes(1)
		})

		expect(client.stillAt).toHaveBeenCalledTimes(1)
		expect(client.stillAt).toHaveBeenCalledWith(expect.any(Number), expect.anything(), 1920)
		expect(button).toHaveProperty("disabled", true)

		await act(async () => {
			upload.resolve({ status: "success", name: "clip (edited).jpg" })
			await upload.promise
		})

		await waitFor(() => {
			expect(button).toHaveProperty("disabled", false)
		})
		expect(toast.success).toHaveBeenCalledWith("Saved clip (edited).jpg")
		expect(toast.error).not.toHaveBeenCalled()
	})

	it("stays silent when the still was superseded or the decoder taken", async () => {
		const { client, onSaveFrame } = mount()

		client.stillAt.mockRejectedValueOnce(new DOMException("superseded", "AbortError"))
		fireEvent.click(screen.getByRole("button", { name: "Save frame as image" }))

		await waitFor(() => {
			expect(client.stillAt).toHaveBeenCalledTimes(1)
		})
		await act(async () => {
			await Promise.resolve()
		})
		await waitFor(() => {
			expect(screen.getByRole("button", { name: "Save frame as image" })).toHaveProperty("disabled", false)
		})
		expect(onSaveFrame).not.toHaveBeenCalled()
		expect(toast.error).not.toHaveBeenCalled()
	})

	it("closes the still's bitmap when encoding it fails", async () => {
		const { client, onSaveFrame } = mount()
		const bitmap = { width: 160, height: 90, close: vi.fn() }

		client.stillAt.mockResolvedValueOnce(bitmap)
		vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (callback: BlobCallback) {
			callback(null)
		})
		fireEvent.click(screen.getByRole("button", { name: "Save frame as image" }))

		await waitFor(() => {
			expect(toast.error).toHaveBeenCalledWith("The frame couldn't be saved.")
		})
		expect(bitmap.close).toHaveBeenCalledTimes(1)
		expect(onSaveFrame).not.toHaveBeenCalled()
	})

	it("says the frame could not be saved when saving it threw", async () => {
		await saveFrame(new Error("listing the directory failed"))

		await waitFor(() => {
			expect(toast.error).toHaveBeenCalledWith("The frame couldn't be saved.")
		})
	})
})
