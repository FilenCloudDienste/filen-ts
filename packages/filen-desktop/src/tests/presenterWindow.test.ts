import { EventEmitter } from "node:events"
import { setImmediate as immediate } from "node:timers/promises"
import { describe, expect, it, vi } from "vitest"
import { createPresenterView, type NotesWindow, presenterPlacement, presenterWindowOptions } from "../main/presenterWindow.ts"
import type { Rect } from "../main/windowState.ts"

const LAPTOP = { id: 1, internal: true, workArea: { x: 0, y: 25, width: 1440, height: 875 } }
const PROJECTOR = { id: 2, internal: false, workArea: { x: 1440, y: 0, width: 1920, height: 1080 } }
const SECOND = { id: 3, internal: false, workArea: { x: 3360, y: 0, width: 1920, height: 1080 } }
const HOME: Rect = { x: 100, y: 100, width: 1280, height: 720 }

describe("presenterPlacement", () => {
	it("leaves one display alone", () => {
		expect(presenterPlacement([LAPTOP], 1, 1)).toBeNull()
		expect(presenterPlacement([PROJECTOR], 2, 2)).toBeNull()
		expect(presenterPlacement([], 1, 1)).toBeNull()
	})

	it("puts the notes on the laptop and the slides on the projector, wherever the window is and whichever is primary", () => {
		for (const displays of [
			[LAPTOP, PROJECTOR],
			[PROJECTOR, LAPTOP]
		]) {
			for (const primary of [1, 2]) {
				for (const current of [1, 2]) {
					expect(presenterPlacement(displays, primary, current)).toEqual({
						presenter: LAPTOP.workArea,
						audience: PROJECTOR.workArea
					})
				}
			}
		}
	})

	it("keeps the notes where the window is with external displays only", () => {
		expect(presenterPlacement([PROJECTOR, SECOND], 2, 2)).toEqual({ presenter: PROJECTOR.workArea, audience: SECOND.workArea })
		expect(presenterPlacement([PROJECTOR, SECOND], 2, 3)).toEqual({ presenter: SECOND.workArea, audience: PROJECTOR.workArea })
	})

	it("shows the slides on the external display the window is on, else on one that is not the primary", () => {
		expect(presenterPlacement([LAPTOP, PROJECTOR, SECOND], 1, 3)?.audience).toEqual(SECOND.workArea)
		expect(presenterPlacement([LAPTOP, PROJECTOR, SECOND], 2, 1)?.audience).toEqual(SECOND.workArea)
	})
})

describe("presenterWindowOptions", () => {
	it("is a plain sandboxed window without the preload bridge", () => {
		const options = presenterWindowOptions("rgb(7, 7, 7)", false, HOME)

		expect(options).toMatchObject({ ...HOME, frame: true, titleBarStyle: "default", autoHideMenuBar: true })
		// Hidden in a full screen of its own on a lock, it would leave an empty Space on macOS.
		expect(options.fullscreenable).toBe(false)
		expect(options.webPreferences).toEqual({
			sandbox: true,
			contextIsolation: true,
			nodeIntegration: false,
			webSecurity: true,
			spellcheck: false,
			devTools: false
		})
	})

	it("leaves the place the page asked for with one display", () => {
		expect(presenterWindowOptions("rgb(7, 7, 7)", false, null)).not.toHaveProperty("x")
	})
})

// The app's window as Electron's behaves: bounds only out of full screen, which it leaves with an event.
class FakeWindow extends EventEmitter {
	bounds = HOME
	normal = HOME
	fullScreen = false
	maximized = false
	minimized = false
	visible = true
	destroyed = false
	// The scale of the display at an x, all the same but on Windows.
	scaleAt = (_x: number) => 1
	readonly calls: string[] = []

	getNormalBounds = () => this.normal
	isDestroyed = () => this.destroyed
	isFullScreen = () => this.fullScreen
	isMaximized = () => this.maximized
	isMinimized = () => this.minimized
	isVisible = () => this.visible
	setBounds = (bounds: Partial<Rect>) => {
		if (this.fullScreen) {
			throw new Error("bounds set in full screen")
		}

		const next = { ...this.bounds, ...bounds }
		// Windows scales a window that comes to a display with another DPI, over the bounds just set.
		const scale = this.scaleAt(next.x) / this.scaleAt(this.bounds.x)

		this.bounds = { ...next, width: next.width * scale, height: next.height * scale }
		this.normal = this.bounds
	}
	setSize = (width: number, height: number) => {
		this.setBounds({ width, height })
	}
	center = () => {
		this.calls.push("center")
	}
	maximize = () => {
		this.maximized = true
		this.visible = true
	}
	unmaximize = () => {
		this.maximized = false
	}
	setFullScreen = (on: boolean) => {
		this.calls.push(`fullScreen ${String(on)}`)

		if (on) {
			this.fullScreen = true
		}
	}
	// Full screen of the user's own; Electron emits it once the window is in it.
	async enterFullScreen(): Promise<void> {
		this.fullScreen = true
		this.emit("enter-full-screen")
		await immediate()
	}
	// The page's: Windows is in full screen before the page's event, macOS after its transition.
	async enterPageFullScreen(first: "window" | "page"): Promise<void> {
		if (first === "page") {
			this.emit("enter-html-full-screen")
			await immediate()
		}

		this.fullScreen = true
		this.emit("enter-full-screen")

		if (first === "window") {
			this.emit("enter-html-full-screen")
		}

		await immediate()
	}
	leaveFullScreen(): void {
		this.fullScreen = false
		this.emit("leave-full-screen")
	}
}

class FakeNotes extends EventEmitter {
	readonly webContents = new EventEmitter()
	visible = true
	destroyed = false
	bounds: Partial<Rect> | null = null

	isDestroyed = () => this.destroyed
	hide = () => {
		this.visible = false
	}
	showInactive = () => {
		this.visible = true
	}
	setBounds = (bounds: Partial<Rect>) => {
		this.bounds = bounds
	}
	destroy = () => {
		if (!this.destroyed) {
			this.destroyed = true
			this.emit("closed")
		}
	}
	close = this.destroy
}

type Notes = NotesWindow & FakeNotes

function setup(options: { displays?: (typeof LAPTOP)[] } = {}) {
	const window = new FakeWindow()
	const state = { locked: false, displays: options.displays ?? [LAPTOP, PROJECTOR] }
	const changed = vi.fn()
	const view = createPresenterView<Notes>({
		window: window as never,
		locked: () => state.locked,
		placement: () => presenterPlacement(state.displays, 1, 1),
		options: bounds => presenterWindowOptions("rgb(7, 7, 7)", false, bounds),
		workAreaNear: bounds => (state.displays.find(display => bounds.x >= display.workArea.x) ?? LAPTOP).workArea,
		primaryWorkArea: () => LAPTOP.workArea,
		changed
	})
	const open = (): FakeNotes => {
		const notes = new FakeNotes()

		expect(view.open().action).toBe("allow")
		view.created(notes as unknown as Notes)

		return notes
	}

	return { window, state, view, open, changed }
}

describe("presenter view", () => {
	it("opens the notes on the laptop, moves the window to the projector and back once they are gone", () => {
		const { window, view, open, changed } = setup()

		expect(view.open()).toMatchObject({ action: "allow", overrideBrowserWindowOptions: LAPTOP.workArea })
		expect(view.savedState()).toBeUndefined()

		const notes = open()

		expect(notes.bounds).toEqual(LAPTOP.workArea)
		expect(window.bounds).toEqual(PROJECTOR.workArea)
		expect(view.savedState()).toEqual({ ...HOME, maximized: false })
		expect(changed).toHaveBeenLastCalledWith(notes)

		notes.close()

		expect(window.bounds).toEqual(HOME)
		expect(view.savedState()).toBeUndefined()
		expect(view.window()).toBeNull()
		expect(changed).toHaveBeenLastCalledWith(null)
	})

	it("gives the window its size on displays with different scales", () => {
		for (const [laptop, projector] of [
			[1.5, 1],
			[1, 2]
		] as const) {
			const { window, open } = setup()

			window.scaleAt = x => (x >= PROJECTOR.workArea.x ? projector : laptop)

			const notes = open()

			expect(window.bounds).toEqual(PROJECTOR.workArea)

			notes.close()
			expect(window.bounds).toEqual(HOME)
		}
	})

	it("moves nothing with one display", () => {
		const { window, view, open } = setup({ displays: [LAPTOP] })
		const notes = open()

		expect(notes.bounds).toBeNull()
		expect(window.bounds).toEqual(HOME)
		expect(view.savedState()).toBeUndefined()

		notes.close()
		expect(window.bounds).toEqual(HOME)
	})

	it("comes back only after the show's full screen", () => {
		const { window, view, open } = setup()
		const notes = open()

		window.fullScreen = true
		notes.close()
		expect(window.bounds).toEqual(PROJECTOR.workArea)
		expect(view.savedState()).toEqual({ ...HOME, maximized: false })

		window.leaveFullScreen()
		expect(window.bounds).toEqual(HOME)
		expect(view.savedState()).toBeUndefined()
	})

	it("keeps a maximized window maximized over its own bounds", () => {
		const { window, view, open } = setup()

		window.maximized = true

		const notes = open()

		expect(window.maximized).toBe(false)
		expect(window.bounds).toEqual(PROJECTOR.workArea)
		expect(view.savedState()).toEqual({ ...HOME, maximized: true })

		notes.close()
		expect(window.normal).toEqual(HOME)
		expect(window.maximized).toBe(true)
	})

	it("takes a full screen window out of it to move, and back into it", async () => {
		const { window, view, open } = setup()

		await window.enterFullScreen()

		const notes = open()

		expect(window.calls).toEqual(["fullScreen false"])
		expect(window.bounds).toEqual(HOME)
		// What is saved stays, as for any window in full screen.
		expect(view.savedState()).toBeNull()

		window.leaveFullScreen()
		expect(window.bounds).toEqual(PROJECTOR.workArea)

		notes.close()
		expect(window.normal).toEqual(HOME)
		expect(window.calls).toEqual(["fullScreen false", "fullScreen true"])
	})

	it("does not take up the page's own full screen again, which ended with the move", async () => {
		for (const first of ["window", "page"] as const) {
			const { window, view, open } = setup()

			await window.enterPageFullScreen(first)

			const notes = open()

			expect(window.calls).toEqual(["fullScreen false"])
			window.leaveFullScreen()
			window.emit("leave-html-full-screen")
			expect(window.bounds).toEqual(PROJECTOR.workArea)
			expect(view.savedState()).toEqual({ ...HOME, maximized: false })

			notes.close()
			expect(window.bounds).toEqual(HOME)
			expect(window.calls).toEqual(["fullScreen false"])
		}
	})

	it("maximizes a window again that left the page's full screen maximized", async () => {
		const { window, open } = setup()

		await window.enterPageFullScreen("window")

		const notes = open()

		window.maximized = true
		window.leaveFullScreen()
		expect(window.maximized).toBe(false)

		notes.close()
		expect(window.normal).toEqual(HOME)
		expect(window.maximized).toBe(true)
	})

	it("goes back into the window's own full screen when the page had its own within it", async () => {
		const { window, open } = setup()

		await window.enterFullScreen()
		window.emit("enter-html-full-screen")

		const notes = open()

		window.leaveFullScreen()
		window.emit("leave-html-full-screen")
		notes.close()

		expect(window.calls).toEqual(["fullScreen false", "fullScreen true"])
	})

	it("closes with a window that hides, which neither shows nor goes full screen for it", async () => {
		const { window, view, open } = setup()

		window.maximized = true

		const notes = open()

		window.visible = false
		view.hiding()

		expect(notes.destroyed).toBe(true)
		expect(window.bounds).toEqual(HOME)
		expect(window.visible).toBe(false)
		expect(view.savedState()).toEqual({ ...HOME, maximized: true })

		window.visible = true
		window.emit("show")
		expect(window.maximized).toBe(true)
		expect(view.savedState()).toBeUndefined()

		const full = setup()

		await full.window.enterFullScreen()
		full.open()
		full.window.leaveFullScreen()
		full.view.hiding()
		expect(full.window.calls).toEqual(["fullScreen false"])
	})

	it("centres the window when its display is gone", () => {
		const { window, open, state } = setup()

		window.normal = { x: -2000, y: 0, width: 1280, height: 720 }

		const notes = open()

		state.displays = [LAPTOP]
		notes.close()

		expect(window.calls).toEqual(["center"])
		expect(window.bounds).toMatchObject({ width: 1280, height: 720 })
	})

	it("goes with its page, and leaves a destroyed window alone", () => {
		const { window, view, open } = setup()
		const notes = open()

		window.destroyed = true
		view.gone()

		expect(notes.destroyed).toBe(true)
		expect(window.bounds).toEqual(PROJECTOR.workArea)
	})

	it("hides the notes while the app is locked and opens none", () => {
		const { state, view, open } = setup()
		const notes = open()

		state.locked = true
		view.lockChanged()
		view.lockChanged()
		expect(notes.visible).toBe(false)
		expect(view.open()).toEqual({ action: "deny" })

		state.locked = false
		view.lockChanged()
		expect(notes.visible).toBe(true)
	})

	it("refuses every navigation in the notes' window", () => {
		const notes = setup().open()
		const preventDefault = vi.fn()

		notes.webContents.emit("will-navigate", { preventDefault })
		expect(preventDefault).toHaveBeenCalledOnce()
	})
})
