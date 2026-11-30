import { type } from "arktype"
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

function overlaps(rect: Rect, area: Rect): boolean {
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
	// The newest state known, written or not.
	current(): SavedWindowState | null
	// Debounced by WINDOW_STATE_SAVE_DELAY_MS; null (a fullscreen or minimized capture) is a no-op.
	record(state: SavedWindowState | null): void
	// Pending without a timer (quit); null clears nothing.
	stage(state: SavedWindowState | null): void
	// Writes `state`, or the pending one when null, at once. Failures are warned, never thrown.
	saveNow(state: SavedWindowState | null): Promise<void>
	// The newest state when the file does not hold it yet (pending, in flight or failed), once, for a synchronous write
	// at exit.
	unsaved(): Buffer | null
}

// Read once at startup and served from memory. The 3.x file is imported only while the new file is absent (never over
// one that could not be read or is invalid), written before this resolves, then removed.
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
	let timer: ReturnType<typeof setTimeout> | undefined

	function clearTimer(): void {
		if (timer !== undefined) {
			clearTimeout(timer)
			timer = undefined
		}
	}

	// Resolves true once the file holds `state`.
	function persist(state: SavedWindowState): Promise<boolean> {
		const data = serialize(state)

		return serial(async () => {
			const reread = await stored.beforeWrite()

			if (reread !== null) {
				lastWritten = serialize(reread)
			}

			if (data === lastWritten) {
				return true
			}

			try {
				await file.write(Buffer.from(data))
				lastWritten = data

				return true
			} catch (error) {
				warn(`window state not saved: ${errorCode(error)}`)

				return false
			}
		})
	}

	function flush(): void {
		timer = undefined

		const state = pending

		pending = null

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
			let done = true

			if (imported !== null) {
				latest = imported
				done = await persist(imported)
			}

			if (done) {
				await legacy.remove().catch((error: unknown) => {
					warn(`3.x window state not removed: ${errorCode(error)}`)
				})
			}
		}
	}

	return {
		current: () => latest,
		record: state => {
			if (state === null) {
				return
			}

			latest = state
			pending = state
			clearTimer()
			timer = setTimeout(flush, WINDOW_STATE_SAVE_DELAY_MS)
		},
		stage: state => {
			clearTimer()

			if (state !== null) {
				latest = state
				pending = state
			}
		},
		saveNow: async state => {
			clearTimer()

			const next = state ?? pending

			pending = null

			if (next !== null) {
				latest = next
				await persist(next)
			}
		},
		unsaved: () => {
			clearTimer()

			pending = null

			// The newest state: pending, in flight or not written for a failure.
			const data = latest === null ? null : serialize(latest)

			if (data === null || data === lastWritten) {
				return null
			}

			// The caller writes it now: asking again answers null.
			lastWritten = data

			return Buffer.from(data)
		}
	}
}
