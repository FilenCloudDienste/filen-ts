import type { DesktopAssistant, DesktopBridge, DesktopPlatform } from "@filen/shared/desktop"

// The one reader of window.desktop. The preload defines it before any page script runs, so it never
// appears or disappears mid-session and is read once. Modules reporting to the shell (unloadGuard, the
// audio store, the keymap) also load in DOM-less tests, where there is no window.
const bridge = typeof window === "undefined" ? undefined : window.desktop

// CSS keys the desktop window chrome off these attributes (index.css), so layouts need no JS for them:
// data-desktop is the platform, data-window-fullscreen marks native fullscreen (no traffic lights), and
// data-window-border asks for the page-drawn border on a Windows 10 window that is not maximized or snapped. On macOS
// --window-zoom is the page zoom, by which the insets clearing the traffic lights (fixed in DIP) shrink and grow.
if (bridge !== undefined) {
	const root = document.documentElement
	const darwin = bridge.platform === "darwin"
	let zoom = ""

	root.dataset["desktop"] = bridge.platform

	bridge.onWindowState(state => {
		root.toggleAttribute("data-window-fullscreen", state.fullScreen)
		root.toggleAttribute("data-window-border", state.drawsBorder && !state.maximized && !state.fullScreen && !state.snapped)

		const nextZoom = String(state.zoomFactor)

		if (darwin && nextZoom !== zoom && Number.isFinite(state.zoomFactor) && state.zoomFactor > 0) {
			zoom = nextZoom
			root.style.setProperty("--window-zoom", nextZoom)
		}
	})
}

export function desktopBridge(): DesktopBridge | undefined {
	return bridge
}

// Whether this page runs inside the desktop app, without handing out the bridge: code that may not reach the
// bridge's controls (the assistant) asks this.
export function isDesktopApp(): boolean {
	return bridge !== undefined
}

// The assistant's native engine only (model files and AssistantModel requests), the one part of the bridge the
// assistant's runtime may reach.
export function desktopAssistant(): DesktopAssistant | undefined {
	return bridge?.assistant
}

export function desktopPlatform(): DesktopPlatform | undefined {
	return bridge?.platform
}

let foregroundRenderingHolds = 0

const noRelease = (): void => undefined

// Keeps the desktop window rendering at full rate while hidden or occluded until the returned release is called (a
// video export must not slow to background-throttled timers). Nothing in a browser. Releasing twice counts once.
export function holdForegroundRendering(): () => void {
	if (bridge === undefined) {
		return noRelease
	}

	const app = bridge.app
	let released = false

	foregroundRenderingHolds += 1
	app.setForegroundRenderingHolds(foregroundRenderingHolds)

	return () => {
		if (released) {
			return
		}

		released = true
		foregroundRenderingHolds -= 1
		app.setForegroundRenderingHolds(foregroundRenderingHolds)
	}
}

let playbackHolds = 0

// Tells the shell that media plays until the returned release is called, so a hidden window's page is not dropped
// mid-playback. Holders overlap (a video starts while the audio player pauses): the shell hears only the first hold and
// the last release. Nothing in a browser. Releasing twice counts once.
export function holdPageForPlayback(): () => void {
	if (bridge === undefined) {
		return noRelease
	}

	const app = bridge.app
	let released = false

	playbackHolds += 1

	if (playbackHolds === 1) {
		app.setAudioPlaying(true)
	}

	return () => {
		if (released) {
			return
		}

		released = true
		playbackHolds -= 1

		if (playbackHolds === 0) {
			app.setAudioPlaying(false)
		}
	}
}

// The window chrome's surface while a full-window layer (a preview, an editor) covers the shell: the layer's background
// token, or plain black. `dark: true` resolves it in the dark tokens (a dark layer stays dark under a light app);
// `dark: false` follows the app theme, it is not a light override. On Windows and Linux the controls overlay grows to
// the layer's h-14 header while one is open, so the window buttons centre on the header's line.
export interface WindowLayerSurface {
	readonly background: "--background" | "--canvas" | "black"
	readonly dark: boolean
}

export interface WindowLayer {
	update(surface: WindowLayerSurface): void
	remove(): void
}

// A screen over everything that keeps the shell's chrome (the lock screen, the sign-out wipe): while it is the top
// layer the window buttons, their strip and the macOS lights are the shell's, and the layer under it takes them back
// once it closes. It stays above every full-window layer, whichever opened first.
export const SHELL_CHROME = "shell"

export type WindowLayerChrome = WindowLayerSurface | typeof SHELL_CHROME

// Open layers in stacking order, shell-chrome screens last; the last one owns the chrome.
const windowLayers: { surface: WindowLayerChrome }[] = []

// The surface that owns the chrome; undefined while no layer is open or a shell-chrome screen is on top.
function chromeSurface(): WindowLayerSurface | undefined {
	const surface = windowLayers.at(-1)?.surface

	return surface === SHELL_CHROME ? undefined : surface
}

// macOS: the layer state main last heard. A reloaded or crash-recovered page has no layer, so main hears that first.
let windowLayerOpenSent = false

if (bridge?.platform === "darwin") {
	bridge.setWindowLayerOpen(false)
}

// Windows and Linux: the shell's own strip height (index.css --shell-strip-height), the controls overlay's height while
// no layer is open and 0 while the overlay is hidden (fullscreen). It holds still while a layer is open, whose taller
// row would otherwise re-lay out the hidden shell, and show it at the layer's row height on close until main has put
// the row back: it follows the overlay again from the first geometry change after the last layer closed.
const controlsOverlay = bridge === undefined || bridge.platform === "darwin" ? undefined : navigator.windowControlsOverlay
let shellStripHeight = 0
let sentShellStripHeight = ""

function syncShellStripHeight(): void {
	if (controlsOverlay === undefined) {
		return
	}

	const visible = controlsOverlay.visible

	if (visible && chromeSurface() === undefined) {
		shellStripHeight = controlsOverlay.getTitlebarAreaRect().height
	}

	const height = `${String(visible ? shellStripHeight : 0)}px`

	if (height !== sentShellStripHeight) {
		sentShellStripHeight = height
		document.documentElement.style.setProperty("--shell-strip-height", height)
	}
}

if (controlsOverlay !== undefined) {
	let zoomFactor: number | undefined

	controlsOverlay.addEventListener("geometrychange", syncShellStripHeight)
	syncShellStripHeight()

	// The strip keeps its DIP height across a zoom change, so its CSS height changes without a geometry change.
	bridge?.onWindowState(state => {
		if (state.zoomFactor !== zoomFactor) {
			zoomFactor = state.zoomFactor
			syncShellStripHeight()
		}
	})
}

function applyWindowLayers(): void {
	if (bridge === undefined) {
		return
	}

	if (bridge.platform !== "darwin") {
		syncTitleBarStyle()

		return
	}

	const open = chromeSurface() !== undefined

	if (open !== windowLayerOpenSent) {
		windowLayerOpenSent = open
		bridge.setWindowLayerOpen(open)
	}
}

const noWindowLayer: WindowLayer = {
	update: () => undefined,
	remove: () => undefined
}

// Declares a full-window layer for the window chrome until removed. Only the top layer counts, so changing or removing
// a layer below it leaves the chrome alone. Removing twice counts once; layers may be removed in any order. A layer
// opening under a shell-chrome screen goes below it. A shell-chrome screen never updates.
export function pushWindowLayer(surface: WindowLayerChrome): WindowLayer {
	if (bridge === undefined) {
		return noWindowLayer
	}

	const entry = { surface }
	const cover = surface === SHELL_CHROME ? -1 : windowLayers.findIndex(layer => layer.surface === SHELL_CHROME)

	if (cover === -1) {
		windowLayers.push(entry)
		applyWindowLayers()
	} else {
		windowLayers.splice(cover, 0, entry)
	}

	return {
		update: next => {
			const current = entry.surface

			if (
				!windowLayers.includes(entry) ||
				current === SHELL_CHROME ||
				(next.background === current.background && next.dark === current.dark)
			) {
				return
			}

			entry.surface = next

			if (windowLayers.at(-1) === entry) {
				applyWindowLayers()
			}
		},
		remove: () => {
			const index = windowLayers.indexOf(entry)

			if (index === -1) {
				return
			}

			windowLayers.splice(index, 1)

			if (index === windowLayers.length) {
				applyWindowLayers()
			}
		}
	}
}

// The theme tokens are oklch() and some are translucent, which window chrome cannot take: resolve each token to
// opaque rgb by painting one pixel over the canvas colour.
function resolveColor(context: CanvasRenderingContext2D, styles: CSSStyleDeclaration, token: string): string {
	context.fillStyle = styles.getPropertyValue("--canvas").trim()
	context.fillRect(0, 0, 1, 1)
	context.fillStyle = styles.getPropertyValue(token).trim()
	context.fillRect(0, 0, 1, 1)

	return `rgb(${Array.from(context.getImageData(0, 0, 1, 1).data.subarray(0, 3)).join(", ")})`
}

let titleBarContext: CanvasRenderingContext2D | null | undefined

// The style last sent, so a sync that resolves the same one sends nothing.
let sentTitleBarStyle = ""

// Windows and Linux draw minimize/maximize/close over the top band, and Windows 11 a border around the window;
// keep them on the colours of the top full-window layer and as tall as its header, or on the shell's canvas and strip
// while none is open.
export function syncTitleBarStyle(): void {
	if (bridge === undefined || bridge.platform === "darwin") {
		return
	}

	if (titleBarContext === undefined) {
		const canvas = document.createElement("canvas")

		canvas.width = 1
		canvas.height = 1
		titleBarContext = canvas.getContext("2d", { willReadFrequently: true })
	}

	if (titleBarContext === null) {
		return
	}

	const surface = chromeSurface()
	const root = document.documentElement
	// A dark layer under a light theme reads the dark tokens from a probe element in the .dark scope.
	const probe = surface?.dark === true && !root.classList.contains("dark") ? document.createElement("div") : null

	if (probe !== null) {
		probe.className = "dark"
		probe.hidden = true
		document.body.append(probe)
	}

	const styles = getComputedStyle(probe ?? root)
	const style = {
		color: surface?.background === "black" ? "rgb(0, 0, 0)" : resolveColor(titleBarContext, styles, surface?.background ?? "--canvas"),
		symbolColor: resolveColor(titleBarContext, styles, "--muted-foreground"),
		border: resolveColor(titleBarContext, styles, "--shell-border"),
		layerOpen: surface !== undefined
	}

	probe?.remove()

	const sent = JSON.stringify(style)

	if (sent === sentTitleBarStyle) {
		return
	}

	sentTitleBarStyle = sent
	bridge.setTitleBarStyle(style)
}
