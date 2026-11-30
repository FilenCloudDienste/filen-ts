import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	captureState,
	loadWindowState,
	parseLegacyWindowState,
	parseWindowState,
	placeWindow,
	readyToShowActions,
	type SavedWindowState
} from "../main/windowState.ts"
import { initialColors, windowOptions } from "../main/window.ts"
import { memoryFile } from "./fileFakes.ts"

const primary = { x: 0, y: 0, width: 1920, height: 1040 }
const colors = initialColors(true)
const a: SavedWindowState = { x: 10, y: 20, width: 900, height: 600, maximized: false }
const b: SavedWindowState = { x: 30, y: 40, width: 1000, height: 700, maximized: true }
const legacyNormal = JSON.stringify({ width: 1100, height: 720, x: 100, y: 80, fullscreen: false, maximized: false })

function stateBuffer(state: SavedWindowState): Buffer {
	return Buffer.from(JSON.stringify(state))
}

describe("parseWindowState", () => {
	it("reads a valid file", () => {
		expect(parseWindowState(JSON.stringify({ x: -1200, y: 40, width: 1000, height: 700, maximized: true }))).toEqual({
			x: -1200,
			y: 40,
			width: 1000,
			height: 700,
			maximized: true
		})
	})

	it("rejects missing, unparsable, non-integer and non-positive sizes", () => {
		for (const data of [
			null,
			"{",
			"[]",
			"null",
			JSON.stringify({ x: 0, y: 0, width: 0, height: 700, maximized: false }),
			JSON.stringify({ x: 0.5, y: 0, width: 900, height: 700, maximized: false })
		]) {
			expect(parseWindowState(data)).toBeNull()
		}
	})

	it("ignores unknown keys", () => {
		expect(parseWindowState(JSON.stringify({ ...a, fullscreen: true }))).toEqual(a)
	})
})

describe("parseLegacyWindowState", () => {
	it("imports 3.x normal bounds as not maximized", () => {
		expect(parseLegacyWindowState(legacyNormal)).toEqual({ x: 100, y: 80, width: 1100, height: 720, maximized: false })
	})

	it("imports a 3.x file saved maximized as maximized, its bounds as the normal bounds", () => {
		expect(
			parseLegacyWindowState(JSON.stringify({ width: 1920, height: 1040, x: 0, y: 0, fullscreen: false, maximized: true }))
		).toEqual({ x: 0, y: 0, width: 1920, height: 1040, maximized: true })
	})

	it("imports a 3.x file saved fullscreen as maximized, never fullscreen", () => {
		expect(
			parseLegacyWindowState(JSON.stringify({ width: 1920, height: 1080, x: 0, y: 0, fullscreen: true, maximized: false }))
		).toEqual({ x: 0, y: 0, width: 1920, height: 1080, maximized: true })
	})

	it("places an imported maximized window on its display", () => {
		const imported = parseLegacyWindowState(
			JSON.stringify({ width: 1920, height: 1080, x: 0, y: 0, fullscreen: true, maximized: false })
		)

		expect(placeWindow(imported, primary, primary)).toEqual({ x: 0, y: 0, width: 1920, height: 1040, maximized: true })
	})

	it("rejects an invalid 3.x file", () => {
		expect(parseLegacyWindowState(null)).toBeNull()
		expect(parseLegacyWindowState("{")).toBeNull()
		expect(parseLegacyWindowState(JSON.stringify({ width: 1100, height: 720, x: 100, y: 80, maximized: false }))).toBeNull()
	})
})

describe("placeWindow", () => {
	it("opens 1280x800 centred without a saved state", () => {
		expect(placeWindow(null, null, primary)).toEqual({ width: 1280, height: 800, maximized: false })
	})

	it("restores a rect that lies on its display, maximized flag included", () => {
		const saved = { x: 200, y: 100, width: 1000, height: 700, maximized: true }

		expect(placeWindow(saved, primary, primary)).toEqual(saved)
	})

	it("clamps size to the work area and shifts the rect inside it", () => {
		expect(placeWindow({ x: -300, y: 900, width: 2500, height: 600, maximized: false }, primary, primary)).toEqual({
			x: 0,
			y: 440,
			width: 1920,
			height: 600,
			maximized: false
		})
	})

	it("never goes below the minimum size", () => {
		expect(placeWindow({ x: 0, y: 0, width: 300, height: 200, maximized: false }, primary, primary)).toMatchObject({
			width: 800,
			height: 560
		})
	})

	it("centres on the primary display when the saved rect touches no work area", () => {
		expect(placeWindow({ x: 3000, y: 100, width: 1000, height: 700, maximized: false }, primary, primary)).toEqual({
			width: 1000,
			height: 700,
			maximized: false
		})
	})

	it("centres on the primary display, fitted to it, when no display matches", () => {
		expect(placeWindow({ x: -2500, y: 0, width: 2400, height: 1300, maximized: true }, null, primary)).toEqual({
			width: 1920,
			height: 1040,
			maximized: true
		})
	})
})

describe("readyToShowActions", () => {
	it("a maximized window reopens maximized with its normal bounds", () => {
		const saved = { x: 200, y: 100, width: 1000, height: 700, maximized: true }
		const placement = placeWindow(saved, primary, primary)

		expect(windowOptions("win32", colors, "/p.cjs", false, "4.0.0", false, placement)).toMatchObject({
			x: 200,
			y: 100,
			width: 1000,
			height: 700
		})
		expect(readyToShowActions(placement, { x: 200, y: 100, width: 1000, height: 700 }, "win32")).toEqual({
			setBounds: null,
			maximize: true
		})
	})

	it("re-applies the bounds once on Windows when a mixed-DPI display moved them", () => {
		expect(
			readyToShowActions(
				{ x: 2000, y: 100, width: 1000, height: 700, maximized: false },
				{ x: 2000, y: 100, width: 1500, height: 1050 },
				"win32"
			)
		).toEqual({ setBounds: { x: 2000, y: 100, width: 1000, height: 700 }, maximize: false })
	})

	it("never moves a centred window or one on macOS/Linux", () => {
		expect(
			readyToShowActions({ width: 1280, height: 800, maximized: false }, { x: 1, y: 2, width: 3, height: 4 }, "win32").setBounds
		).toBeNull()
		expect(
			readyToShowActions({ x: 0, y: 0, width: 900, height: 600, maximized: false }, { x: 5, y: 5, width: 900, height: 600 }, "darwin")
				.setBounds
		).toBeNull()
		expect(
			readyToShowActions({ x: 0, y: 0, width: 900, height: 600, maximized: false }, { x: 5, y: 5, width: 900, height: 600 }, "linux")
				.setBounds
		).toBeNull()
	})
})

describe("captureState", () => {
	const normalBounds = { x: 10, y: 20, width: 900, height: 600 }

	it("keeps normal bounds and maximized", () => {
		expect(captureState({ normalBounds, maximized: true, fullScreen: false, minimized: false })).toEqual({
			...normalBounds,
			maximized: true
		})
	})

	it("saves nothing while fullscreen or minimized", () => {
		expect(captureState({ normalBounds, maximized: false, fullScreen: true, minimized: false })).toBeNull()
		expect(captureState({ normalBounds, maximized: false, fullScreen: false, minimized: true })).toBeNull()
	})
})

describe("loadWindowState", () => {
	beforeEach(() => {
		vi.useFakeTimers()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it("imports the 3.x file once, writes the new file before resolving, removes the old one", async () => {
		const file = memoryFile()
		const legacy = memoryFile(Buffer.from(legacyNormal))
		const store = await loadWindowState(file, legacy, () => undefined)

		expect(store.current()).toEqual({ x: 100, y: 80, width: 1100, height: 720, maximized: false })
		expect(JSON.parse(file.text() ?? "")).toEqual({ x: 100, y: 80, width: 1100, height: 720, maximized: false })
		expect(legacy.data).toBeNull()
	})

	it("ignores the 3.x file when the new one exists", async () => {
		const file = memoryFile(stateBuffer(a))
		const legacy = memoryFile(Buffer.from(legacyNormal))
		const store = await loadWindowState(file, legacy, () => undefined)

		expect(store.current()).toEqual(a)
		expect(file.writes).toBe(0)
		expect(legacy.text()).toBe(legacyNormal)
	})

	it("never imports the 3.x file over a new file that could not be read", async () => {
		const file = memoryFile()
		const denied = Object.assign(new Error("EACCES"), { code: "EACCES" })

		file.read = () => Promise.reject(denied)

		const legacy = memoryFile(Buffer.from(legacyNormal))
		const warn = vi.fn()
		const store = await loadWindowState(file, legacy, warn)

		expect(store.current()).toBeNull()
		expect(legacy.text()).toBe(legacyNormal)
		expect(file.writes).toBe(0)
		expect(warn).toHaveBeenCalled()
	})

	it("never imports the 3.x file over an invalid new file", async () => {
		const file = memoryFile(Buffer.from("{"))
		const legacy = memoryFile(Buffer.from(legacyNormal))
		const store = await loadWindowState(file, legacy, () => undefined)

		expect(store.current()).toBeNull()
		expect(legacy.text()).toBe(legacyNormal)
		expect(file.writes).toBe(0)
	})

	it("removes an invalid 3.x file without importing it", async () => {
		const file = memoryFile()
		const legacy = memoryFile(Buffer.from(JSON.stringify({ width: "big" })))
		const store = await loadWindowState(file, legacy, () => undefined)

		expect(store.current()).toBeNull()
		expect(legacy.data).toBeNull()
		expect(file.writes).toBe(0)
	})

	it("leaves a 3.x file that could not be read in place", async () => {
		const file = memoryFile()
		const legacy = memoryFile(Buffer.from(legacyNormal))

		legacy.read = () => Promise.reject(Object.assign(new Error("EIO"), { code: "EIO" }))

		const warn = vi.fn()
		const store = await loadWindowState(file, legacy, warn)

		expect(store.current()).toBeNull()
		expect(legacy.text()).toBe(legacyNormal)
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("EIO"))
	})

	it("keeps the 3.x file when its import could not be written", async () => {
		const file = memoryFile()

		file.write = () => Promise.reject(Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }))

		const legacy = memoryFile(Buffer.from(legacyNormal))
		const warn = vi.fn()
		const store = await loadWindowState(file, legacy, warn)

		expect(store.current()).toEqual({ x: 100, y: 80, width: 1100, height: 720, maximized: false })
		expect(legacy.text()).toBe(legacyNormal)
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("ENOSPC"))
	})

	it("debounces records by 500 ms and skips unchanged states", async () => {
		const file = memoryFile()
		const store = await loadWindowState(file, memoryFile(), () => undefined)

		store.record(() => a)
		await vi.advanceTimersByTimeAsync(300)
		store.record(() => b)
		await vi.advanceTimersByTimeAsync(499)
		expect(file.writes).toBe(0)
		await vi.advanceTimersByTimeAsync(1)
		expect(file.writes).toBe(1)
		expect(JSON.parse(file.text() ?? "")).toEqual(b)

		store.record(() => b)
		await vi.advanceTimersByTimeAsync(500)
		expect(file.writes).toBe(1)
		expect(store.current()).toEqual(b)
	})

	it("keeps the saved state when the capture answers null (fullscreen or minimized)", async () => {
		const file = memoryFile()
		const store = await loadWindowState(file, memoryFile(), () => undefined)

		store.record(() => a)
		await vi.advanceTimersByTimeAsync(500)
		expect(file.writes).toBe(1)

		store.record(() => null)
		await vi.advanceTimersByTimeAsync(500)
		expect(file.writes).toBe(1)
		expect(store.current()).toEqual(a)
	})

	it("saveNow writes at once and cancels the pending debounce", async () => {
		const file = memoryFile()
		const store = await loadWindowState(file, memoryFile(), () => undefined)

		store.record(() => a)
		await store.saveNow(b)
		expect(file.writes).toBe(1)
		expect(JSON.parse(file.text() ?? "")).toEqual(b)

		await vi.advanceTimersByTimeAsync(500)
		expect(file.writes).toBe(1)
		expect(store.current()).toEqual(b)
	})

	it("saveNow(null) flushes a pending record", async () => {
		const file = memoryFile()
		const store = await loadWindowState(file, memoryFile(), () => undefined)

		store.record(() => a)
		await store.saveNow(null)
		expect(JSON.parse(file.text() ?? "")).toEqual(a)
	})

	it("warns on a failed write and never throws to the caller", async () => {
		const file = memoryFile()
		const warn = vi.fn()
		const store = await loadWindowState(file, memoryFile(), warn)

		file.write = () => Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" }))

		await expect(store.saveNow(a)).resolves.toBeUndefined()
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("EACCES"))
		expect(store.current()).toEqual(a)
		expect(store.unsaved()).toEqual(stateBuffer(a))
	})

	it("adopts the reread file and skips an identical write", async () => {
		const file = memoryFile()
		const setAside = vi.fn(() => Promise.resolve())
		let reads = 0

		file.read = () =>
			++reads === 1 ? Promise.reject(Object.assign(new Error("EBUSY"), { code: "EBUSY" })) : Promise.resolve(stateBuffer(a))
		file.setAside = setAside

		const store = await loadWindowState(file, memoryFile(), () => undefined)

		await store.saveNow(a)
		expect(reads).toBe(2)
		expect(file.writes).toBe(0)
		expect(setAside).not.toHaveBeenCalled()
	})

	it("stage sets the pending state without a timer and unsaved returns it once", async () => {
		const file = memoryFile()
		const store = await loadWindowState(file, memoryFile(), () => undefined)

		store.stage(a)
		await vi.advanceTimersByTimeAsync(500)
		expect(file.writes).toBe(0)
		expect(store.unsaved()).toEqual(stateBuffer(a))
		expect(store.unsaved()).toBeNull()
	})

	it("stage cancels a pending debounce", async () => {
		const file = memoryFile()
		const store = await loadWindowState(file, memoryFile(), () => undefined)

		store.record(() => a)
		store.stage(null)
		await vi.advanceTimersByTimeAsync(500)
		expect(file.writes).toBe(0)
		expect(store.unsaved()).toEqual(stateBuffer(a))
	})

	it("unsaved is null when the newest state is already written", async () => {
		const file = memoryFile()
		const store = await loadWindowState(file, memoryFile(), () => undefined)

		await store.saveNow(a)
		expect(store.unsaved()).toBeNull()
	})

	it("unsaved returns a write still in flight", async () => {
		const file = memoryFile()
		const store = await loadWindowState(file, memoryFile(), () => undefined)
		let release = () => undefined as void

		file.write = data =>
			new Promise<void>(resolve => {
				release = () => {
					file.data = data
					resolve()
				}
			})

		const saving = store.saveNow(a)

		await vi.advanceTimersByTimeAsync(0)
		expect(store.unsaved()).toEqual(stateBuffer(a))
		release()
		await saving
	})

	it("sets a still unreadable file aside, then writes", async () => {
		const file = memoryFile()
		const setAside = vi.fn(() => Promise.resolve())

		file.read = () => Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" }))
		file.setAside = setAside

		const store = await loadWindowState(file, memoryFile(), () => undefined)

		await store.saveNow(a)
		expect(setAside).toHaveBeenCalledTimes(1)
		expect(file.writes).toBe(1)
		expect(JSON.parse(file.text() ?? "")).toEqual(a)
	})

	it("captures once, when the debounce ends", async () => {
		const file = memoryFile()
		const store = await loadWindowState(file, memoryFile(), () => undefined)
		const capture = vi.fn(() => a)

		for (let event = 0; event < 20; event++) {
			store.record(capture)
		}

		expect(capture).not.toHaveBeenCalled()
		await vi.advanceTimersByTimeAsync(500)
		expect(capture).toHaveBeenCalledTimes(1)
		expect(JSON.parse(file.text() ?? "")).toEqual(a)
	})

	it("warns on a capture that throws and keeps what is saved", async () => {
		const file = memoryFile()
		const warn = vi.fn()
		const store = await loadWindowState(file, memoryFile(), warn)

		await store.saveNow(a)
		store.record(() => {
			throw new TypeError("Object has been destroyed")
		})
		await vi.advanceTimersByTimeAsync(500)
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("TypeError"))
		expect(file.writes).toBe(1)
		expect(store.current()).toEqual(a)
	})

	it("unsaved runs a pending capture", async () => {
		const store = await loadWindowState(memoryFile(), memoryFile(), () => undefined)

		store.record(() => b)
		expect(store.unsaved()).toEqual(stateBuffer(b))
	})

	it("seals the store at unsaved: queued and later writes never land", async () => {
		const file = memoryFile()
		const store = await loadWindowState(file, memoryFile(), () => undefined)
		const write = file.write.bind(file)
		let release = () => undefined as void

		file.write = data =>
			new Promise<void>(resolve => {
				release = () => {
					void write(data).then(resolve)
				}
			})

		store.record(() => a)
		await vi.advanceTimersByTimeAsync(500)

		const queued = store.saveNow(b)

		store.stage(a)
		expect(store.unsaved()).toEqual(stateBuffer(a))
		file.data = stateBuffer(a)
		file.write = write
		release()
		await queued
		await vi.advanceTimersByTimeAsync(0)
		expect(JSON.parse(file.text() ?? "")).toEqual(a)

		store.record(() => b)
		await store.saveNow(b)
		await vi.advanceTimersByTimeAsync(500)
		expect(JSON.parse(file.text() ?? "")).toEqual(a)
		expect(store.unsaved()).toBeNull()
	})

	it("removes a 3.x file kept by a failed import after the next write succeeds", async () => {
		const file = memoryFile()
		const write = file.write.bind(file)

		file.write = () => Promise.reject(Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }))

		const legacy = memoryFile(Buffer.from(legacyNormal))
		const store = await loadWindowState(file, legacy, () => undefined)

		expect(legacy.data).not.toBeNull()
		file.write = write
		await store.saveNow(a)
		expect(legacy.data).toBeNull()
	})
})
