import type { DesktopAssistant, DesktopBridge, DesktopPlatform } from "@filen/shared/desktop"

// The one reader of window.desktop. The preload defines it before any page script runs, so it never
// appears or disappears mid-session and is read once. Modules reporting to the shell (unloadGuard, the
// audio store, the keymap) also load in DOM-less tests, where there is no window.
const bridge = typeof window === "undefined" ? undefined : window.desktop

// CSS keys the desktop window chrome off these attributes (index.css), so layouts need no JS for them:
// data-desktop is the platform, data-window-fullscreen marks native fullscreen (no traffic lights), and
// data-window-border asks for the page-drawn border on a Windows 10 window that is not maximized or snapped.
if (bridge !== undefined) {
	const root = document.documentElement

	root.dataset["desktop"] = bridge.platform

	bridge.onWindowState(state => {
		root.toggleAttribute("data-window-fullscreen", state.fullScreen)
		root.toggleAttribute("data-window-border", state.drawsBorder && !state.maximized && !state.fullScreen && !state.snapped)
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

// The window chrome's surface while a full-window layer (a preview, an editor) covers the shell: the layer's background
// token, or plain black. `dark: true` resolves it in the dark tokens (a dark layer stays dark under a light app);
// `dark: false` follows the app theme, it is not a light override. `headerHeight`: the layer's top bar in px
// (LAYER_HEADER_HEIGHT when absent); on Windows and Linux the controls overlay grows to it, so the window buttons centre
// on the header's line.
export interface WindowLayerSurface {
	readonly background: "--background" | "--canvas" | "black"
	readonly dark: boolean
	readonly headerHeight?: number | undefined
}

// The layers' h-14 header.
export const LAYER_HEADER_HEIGHT = 56

export interface WindowLayer {
	update(surface: WindowLayerSurface): void
	remove(): void
}

// Open layers in stacking order; the last one owns the chrome.
const windowLayers: { surface: WindowLayerSurface }[] = []

// macOS: the layer state main last heard. A reloaded or crash-recovered page has no layer, so main hears that first.
let windowLayerOpenSent = false

if (bridge?.platform === "darwin") {
	bridge.setWindowLayerOpen(false)
}

function applyWindowLayers(): void {
	if (bridge === undefined) {
		return
	}

	if (bridge.platform !== "darwin") {
		syncTitleBarColors()

		return
	}

	const open = windowLayers.length > 0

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
// a layer below it leaves the chrome alone. Removing twice counts once; layers may be removed in any order.
export function pushWindowLayer(surface: WindowLayerSurface): WindowLayer {
	if (bridge === undefined) {
		return noWindowLayer
	}

	const entry = { surface }

	windowLayers.push(entry)
	applyWindowLayers()

	return {
		update: next => {
			if (
				!windowLayers.includes(entry) ||
				(next.background === entry.surface.background &&
					next.dark === entry.surface.dark &&
					next.headerHeight === entry.surface.headerHeight)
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
// keep them on the colours and header height of the top full-window layer, or the shell's canvas and strip while none
// is open.
export function syncTitleBarColors(): void {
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

	const surface = windowLayers.at(-1)?.surface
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
		layerHeight: surface === undefined ? null : (surface.headerHeight ?? LAYER_HEADER_HEIGHT)
	}

	probe?.remove()

	const sent = JSON.stringify(style)

	if (sent === sentTitleBarStyle) {
		return
	}

	sentTitleBarStyle = sent
	bridge.setTitleBarColors(style)
}
