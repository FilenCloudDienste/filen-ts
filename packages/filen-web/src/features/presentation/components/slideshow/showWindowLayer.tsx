import type { WindowLayerSurface } from "@/lib/desktop"
import { useWindowLayer } from "@/lib/useWindowLayer"

const SHOW_SURFACE: WindowLayerSurface = { background: "black", dark: true }

// The running show's black cover is a full-window layer of its own over the preview's: in a window (a browsed show) the
// window buttons sit on black too, and on the preview's surface again once the show ends. Rendered in the cover, before
// the presenter's layer, so a same-window presenter opening with the show stays on top.
export function ShowWindowLayer(): null {
	useWindowLayer(SHOW_SURFACE)

	return null
}
