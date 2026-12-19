// vite/macro-frame-plugin.ts: the macro sandbox's two scripts, by path from the app's origin.
declare module "virtual:macro-frame" {
	export const MACRO_FRAME_SCRIPT: string
	export const MACRO_ENGINE_SCRIPT: string
}

// The sandbox's global lockdown, @filen/office core/macros/lang/globals.ts, which the plugin's builds of the frame's
// script and the worker's prelude resolve this name to. It exists only there: the app's own bundle never imports it.
declare module "virtual:macro-lockdown" {
	export function lockDownGlobals(scope: object, options?: { readonly webRtc?: boolean }): string[]
}
