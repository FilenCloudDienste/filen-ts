import { useEffect, useEffectEvent, useRef } from "react"
import { pushWindowLayer, SHELL_CHROME, type WindowLayer, type WindowLayerChrome } from "@/lib/desktop"

// Declares a full-window layer for the window chrome while mounted with a surface (null = no layer; SHELL_CHROME = a
// screen that keeps the shell's chrome). The layer keeps its stacking place when the surface changes; only opening and
// closing push and remove it. One call per full-window surface: a mode change (viewing to editing) goes through the
// surface argument, never a nested call, since a child and parent mounting in the same commit push in child-first
// effect order. A surface that opens later over another (a slide show over its preview) is a layer of its own. The
// kind is fixed for the mount: a call never switches between a surface and SHELL_CHROME.
export function useWindowLayer(surface: WindowLayerChrome | null): void {
	const layer = useRef<WindowLayer | null>(null)
	const open = surface !== null
	const layerSurface = surface === SHELL_CHROME ? null : surface
	const background = layerSurface?.background
	const dark = layerSurface?.dark
	const push = useEffectEvent(() => (surface === null ? null : pushWindowLayer(surface)))

	useEffect(() => {
		const pushed = push()

		if (pushed === null) {
			return
		}

		layer.current = pushed

		return () => {
			pushed.remove()
			layer.current = null
		}
	}, [open])

	useEffect(() => {
		if (background === undefined || dark === undefined) {
			return
		}

		layer.current?.update({ background, dark })
	}, [background, dark])
}
