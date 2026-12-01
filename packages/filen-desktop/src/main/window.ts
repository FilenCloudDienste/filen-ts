import type { BrowserWindowConstructorOptions } from "electron"
import { type } from "arktype"
import type { DesktopPlatform, TitleBarColors, TitleBarStyle } from "@filen/shared/desktop"
import { FILE_PROVIDER_ARG, VERSION_ARG_PREFIX } from "../shared/channels.ts"
import { MIN_WINDOW_SIZE, type WindowPlacement } from "./windowState.ts"

// filen-web's --canvas, --muted-foreground and --shell-border (blended over the canvas) in rgb, so the window paints
// the right colours before the page does; the page then keeps them in sync with its theme (syncTitleBarStyle).
export function initialColors(dark: boolean): TitleBarColors {
	return dark
		? { color: "rgb(7, 7, 7)", symbolColor: "rgb(161, 161, 161)", border: "rgb(24, 24, 24)" }
		: { color: "rgb(230, 230, 230)", symbolColor: "rgb(99, 99, 99)", border: "rgb(202, 202, 202)" }
}

// What the page may send: the opaque rgb() form syncTitleBarStyle writes (and initialColors uses), channels 0-255,
// so setTitleBarOverlay and setAccentColor never get a value they throw on.
const rgbColor = /^rgb\((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d), (25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d), (25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\)$/

// The web reserves this band through env(titlebar-area-height) on Windows and Linux.
export const TITLE_BAR_OVERLAY_HEIGHT = 30

// A full-window layer's header in CSS px (filen-web's h-14).
export const LAYER_HEADER_HEIGHT = 56

// The overlay at Chromium's 500% zoom limit.
const MAX_LAYER_ROW_HEIGHT = LAYER_HEADER_HEIGHT * 5

export const titleBarStyleSchema = type({ color: rgbColor, symbolColor: rgbColor, border: rgbColor, layerOpen: "boolean" })

// The overlay height is in DIP and the header in CSS px, so the row follows the page zoom. It never drops below the
// shell's strip, which keeps the caption buttons' hit target at low zoom.
export function layerRowHeight(zoomFactor: number): number {
	const height = Math.round(LAYER_HEADER_HEIGHT * zoomFactor)

	return Number.isFinite(height) ? Math.min(MAX_LAYER_ROW_HEIGHT, Math.max(TITLE_BAR_OVERLAY_HEIGHT, height)) : LAYER_HEADER_HEIGHT
}

// The overlay for a page style at a zoom factor: the controls on the layer's colours and as tall as its header, back
// to the strip height once no layer is open.
export function titleBarOverlayOf(style: TitleBarStyle, zoomFactor: number): { color: string; symbolColor: string; height: number } {
	return {
		color: style.color,
		symbolColor: style.symbolColor,
		height: style.layerOpen ? layerRowHeight(zoomFactor) : TITLE_BAR_OVERLAY_HEIGHT
	}
}

// Windows 11 (build 22000) rounds and borders frameless windows itself; Windows 10 draws neither, and rounding there
// would need a transparent window, which loses edge resizing and maximize. So Windows 10 gets a page-drawn border.
export function drawsOwnBorder(platform: DesktopPlatform, systemVersion: string): boolean {
	return platform === "win32" && Number(systemVersion.split(".")[2] ?? 0) < 22000
}

// macOS: the lights sit centred over the web's icon rail (iconRail.tsx), their top level with the panels' top edge.
// They keep this place at any page zoom: the web's insets around them never drop below their DIP size (index.css,
// --window-zoom).
export const TRAFFIC_LIGHT_POSITION = { x: 10, y: 8 }

// The lights' height in DIP.
const TRAFFIC_LIGHT_HEIGHT = 14

// While a full-window layer is open the lights centre vertically on its 56 px header (y 21 at 100%), which is in CSS
// px, so they follow the page zoom.
export function trafficLightPosition(layerOpen: boolean, zoomFactor: number): { x: number; y: number } {
	if (!layerOpen) {
		return TRAFFIC_LIGHT_POSITION
	}

	const y = Math.round((LAYER_HEADER_HEIGHT * zoomFactor - TRAFFIC_LIGHT_HEIGHT) / 2)

	return { x: TRAFFIC_LIGHT_POSITION.x, y: Number.isFinite(y) ? Math.max(0, y) : (LAYER_HEADER_HEIGHT - TRAFFIC_LIGHT_HEIGHT) / 2 }
}

export function windowOptions(
	platform: DesktopPlatform,
	colors: TitleBarColors,
	preload: string,
	devTools: boolean,
	version: string,
	fileProvider: boolean,
	placement: WindowPlacement
): BrowserWindowConstructorOptions {
	return {
		...(placement.x === undefined ? {} : { x: placement.x }),
		...(placement.y === undefined ? {} : { y: placement.y }),
		width: placement.width,
		height: placement.height,
		minWidth: MIN_WINDOW_SIZE.width,
		minHeight: MIN_WINDOW_SIZE.height,
		show: false,
		title: "Filen",
		backgroundColor: colors.color,
		titleBarStyle: "hidden",
		...(platform === "darwin"
			? { trafficLightPosition: TRAFFIC_LIGHT_POSITION }
			: { titleBarOverlay: { color: colors.color, symbolColor: colors.symbolColor, height: TITLE_BAR_OVERLAY_HEIGHT } }),
		...(platform === "win32" ? { accentColor: colors.border } : {}),
		webPreferences: {
			preload,
			sandbox: true,
			contextIsolation: true,
			nodeIntegration: false,
			webSecurity: true,
			spellcheck: false,
			devTools,
			additionalArguments: [`${VERSION_ARG_PREFIX}${version}`, ...(fileProvider ? [FILE_PROVIDER_ARG] : [])]
		}
	}
}
