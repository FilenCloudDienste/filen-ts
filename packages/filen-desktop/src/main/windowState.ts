import { type } from "arktype"
import type { DesktopPlatform } from "@filen/shared/desktop"
import { type AtomicFile, errorCode, readStoreFile } from "./atomicFile.ts"
import { serialQueue } from "../shared/serial.ts"

export interface Rect {
	x: number
	y: number
	width: number
	height: number
}

// The window's normal (not maximized, not fullscreen) bounds and whether it was maximized over them.
export interface SavedWindowState extends Rect {
	maximized: boolean
}

// Where a new window goes: no x/y means centred by the OS on the primary display.
export interface WindowPlacement {
	x?: number
	y?: number
	width: number
	height: number
	maximized: boolean
}

export interface WindowSnapshot {
	normalBounds: Rect
	maximized: boolean
	fullScreen: boolean
	minimized: boolean
}

export const WINDOW_STATE_FILE = "windowState.json"
// The 3.x client's file, imported once.
export const LEGACY_WINDOW_STATE_FILE = "windowState.v1.json"
export const WINDOW_STATE_SAVE_DELAY_MS = 500
export const DEFAULT_WINDOW_SIZE = { width: 1280, height: 800 } as const
export const MIN_WINDOW_SIZE = { width: 800, height: 560 } as const

const windowStateSchema = type({
	x: "number.integer",
	y: "number.integer",
	width: "number.integer > 0",
	height: "number.integer > 0",
	maximized: "boolean"
})

const legacyWindowStateSchema = windowStateSchema.merge({ fullscreen: "boolean" })

function parseJson(data: string | null): unknown {
	if (data === null) {
		return undefined
	}

	try {
		return JSON.parse(data)
	} catch {
		return undefined
	}
}

// Unknown keys are ignored; a missing, unparsable or invalid file is null.
export function parseWindowState(data: string | null): SavedWindowState | null {
	const parsed = windowStateSchema(parseJson(data))

	if (parsed instanceof type.errors) {
		return null
	}

	return { x: parsed.x, y: parsed.y, width: parsed.width, height: parsed.height, maximized: parsed.maximized }
}

// A 3.x window saved maximized or fullscreen comes back maximized, its bounds taken as the normal bounds; fullscreen is
// never restored.
export function parseLegacyWindowState(data: string | null): SavedWindowState | null {
	const parsed = legacyWindowStateSchema(parseJson(data))

	if (parsed instanceof type.errors) {
		return null
	}

	return {
		x: parsed.x,
		y: parsed.y,
		width: parsed.width,
		height: parsed.height,
		maximized: parsed.maximized || parsed.fullscreen
	}
}

function fit(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(value, max))
}

function fitSize(width: number, height: number, area: Rect): { width: number; height: number } {
	return { width: fit(width, MIN_WINDOW_SIZE.width, area.width), height: fit(height, MIN_WINDOW_SIZE.height, area.height) }
}

export function overlaps(rect: Rect, area: Rect): boolean {
	return (
		Math.min(rect.x + rect.width, area.x + area.width) > Math.max(rect.x, area.x) &&
		Math.min(rect.y + rect.height, area.y + area.height) > Math.max(rect.y, area.y)
	)
}

// `matchingWorkArea` is the work area of the display nearest the saved rect. A rect on no display (one that is gone)
// opens centred on the primary display at a size that fits it.
export function placeWindow(saved: SavedWindowState | null, matchingWorkArea: Rect | null, primaryWorkArea: Rect): WindowPlacement {
	if (saved === null) {
		return { ...fitSize(DEFAULT_WINDOW_SIZE.width, DEFAULT_WINDOW_SIZE.height, primaryWorkArea), maximized: false }
	}

	if (matchingWorkArea === null || !overlaps(saved, matchingWorkArea)) {
		return { ...fitSize(saved.width, saved.height, primaryWorkArea), maximized: saved.maximized }
	}

	const area = matchingWorkArea
	const { width, height } = fitSize(saved.width, saved.height, area)

	return {
		x: fit(saved.x, area.x, area.x + area.width - width),
		y: fit(saved.y, area.y, area.y + area.height - height),
		width,
		height,
		maximized: saved.maximized
	}
}

// What the window needs once it is ready to show, before show(). Windows can scale a window created on a display with
// another DPI than the primary one, so its bounds are applied once more there; a centred window is left where the OS put
// it. Maximizing over the restored bounds keeps them as the normal bounds underneath.
export function readyToShowActions(
	placement: WindowPlacement,
	actual: Rect,
	platform: DesktopPlatform
): { setBounds: Rect | null; maximize: boolean } {
	const { x, y, width, height } = placement
	const moved =
		platform === "win32" &&
		x !== undefined &&
		y !== undefined &&
		(actual.x !== x || actual.y !== y || actual.width !== width || actual.height !== height)

	return { setBounds: moved ? { x, y, width, height } : null, maximize: placement.maximized }
}

// Null while fullscreen or minimized: what is saved stays (the bounds from before).
export function captureState(snapshot: WindowSnapshot): SavedWindowState | null {
	if (snapshot.fullScreen || snapshot.minimized) {
		return null
	}

	const { x, y, width, height } = snapshot.normalBounds

	return { x, y, width, height, maximized: snapshot.maximized }
}

function serialize(state: SavedWindowState): string {
	return JSON.stringify({ x: state.x, y: state.y, width: state.width, height: state.height, maximized: state.maximized })
}

export interface WindowStateStore {
	// The newest state known (captured, staged or saved), written or not.
	current(): SavedWindowState | null
	// Debounced by WINDOW_STATE_SAVE_DELAY_MS: `capture` runs once, when the delay ends (or at saveNow(null) / unsaved),
	// so a burst of moves costs a timer reset each. It answers null while fullscreen or minimized, or once the window is
	// gone: what is saved then stays.
	record(capture: () => SavedWindowState | null): void
	// Pending without a timer (quit); null clears nothing.
	stage(state: SavedWindowState | null): void
	// Writes `state`, or the pending one when null, at once. Failures are warned, never thrown.
	saveNow(state: SavedWindowState | null): Promise<void>
	// The final hand-off at exit: the newest state when the file may not hold it yet (pending, in flight or failed), for
	// the caller to write synchronously. It seals the store: every later call, and every write still queued, does
	// nothing. A write already in progress cannot be stopped. Unlike the store's own writes it never rereads or sets
	// aside a file the startup read could not read: window state holds nothing worth keeping.
	unsaved(): Buffer | null
}

// Read once at startup and served from memory. The 3.x file is imported only while the new file is absent (never over
// one that could not be read or is invalid), written before this resolves, then removed (after the first write that
// succeeds, when the import's own failed).
export async function loadWindowState(file: AtomicFile, legacy: AtomicFile, warn: (message: string) => void): Promise<WindowStateStore> {
	let absent = false
	const stored = await readStoreFile(
		file,
		data => {
			absent = data === null

			return parseWindowState(data)
		},
		null,
		"window state",
		warn
	)
	const serial = serialQueue()
	let latest = stored.value
	let lastWritten = stored.value === null ? null : serialize(stored.value)
	let pending: SavedWindowState | null = null
	let pendingCapture: (() => SavedWindowState | null) | null = null
	let timer: ReturnType<typeof setTimeout> | undefined
	let legacyLeft = false
	let closed = false

	function clearTimer(): void {
		if (timer !== undefined) {
			clearTimeout(timer)
			timer = undefined
		}
	}

	async function removeLegacy(): Promise<void> {
		legacyLeft = false
		await legacy.remove().catch((error: unknown) => {
			warn(`3.x window state not removed: ${errorCode(error)}`)
		})
	}

	// The pending state, a pending capture winning over a staged state unless it answers null.
	function takePending(): SavedWindowState | null {
		const capture = pendingCapture
		let state = pending

		pending = null
		pendingCapture = null

		if (capture !== null) {
			try {
				state = capture() ?? state
			} catch (error) {
				warn(`window state not captured: ${errorCode(error)}`)
			}
		}

		if (state !== null) {
			latest = state
		}

		return state
	}

	// Resolves true once the file holds `state`.
	function persist(state: SavedWindowState): Promise<boolean> {
		const data = serialize(state)

		return serial(async () => {
			// Sealed at the exit hand-off: nothing is reread, set aside or written past it.
			if (closed) {
				return false
			}

			const reread = await stored.beforeWrite()

			if (reread !== null) {
				lastWritten = serialize(reread)
			}

			if (data !== lastWritten) {
				try {
					await file.write(Buffer.from(data))
					lastWritten = data
				} catch (error) {
					warn(`window state not saved: ${errorCode(error)}`)

					return false
				}
			}

			if (legacyLeft) {
				await removeLegacy()
			}

			return true
		})
	}

	function flush(): void {
		timer = undefined

		const state = takePending()

		if (state !== null) {
			void persist(state)
		}
	}

	if (absent) {
		let legacyData: Buffer | null = null
		let legacyRead = true

		try {
			legacyData = await legacy.read()
		} catch (error) {
			legacyRead = false
			warn(`3.x window state unreadable, left in place: ${errorCode(error)}`)
		}

		if (legacyRead && legacyData !== null) {
			const imported = parseLegacyWindowState(legacyData.toString("utf8"))

			if (imported === null) {
				await removeLegacy()
			} else {
				latest = imported
				// Kept when its write fails: removed by the first write that succeeds, else imported again next launch.
				legacyLeft = true
				await persist(imported)
			}
		}
	}

	return {
		current: () => latest,
		record: capture => {
			if (closed) {
				return
			}

			pendingCapture = capture
			clearTimer()
			timer = setTimeout(flush, WINDOW_STATE_SAVE_DELAY_MS)
		},
		stage: state => {
			if (closed) {
				return
			}

			clearTimer()

			if (state !== null) {
				latest = state
				pending = state
				pendingCapture = null
			}
		},
		saveNow: async state => {
			if (closed) {
				return
			}

			clearTimer()

			let next = state

			if (next === null) {
				next = takePending()
			} else {
				latest = next
				pending = null
				pendingCapture = null
			}

			if (next !== null) {
				await persist(next)
			}
		},
		unsaved: () => {
			if (closed) {
				return null
			}

			clearTimer()
			takePending()
			closed = true

			const data = latest === null ? null : serialize(latest)

			return data === null || data === lastWritten ? null : Buffer.from(data)
		}
	}
}
