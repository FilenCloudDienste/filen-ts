import { contrastRatio } from "@filen/office/core/presentation"

// The app's surfaces documents' styles are listed on, as sRGB: light's white, and dark's --popover (src/index.css),
// the lighter of its pane and menu.
const LIGHT_SURFACE = "FFFFFF"
const DARK_SURFACE = "222222"
// WCAG's floor for large text and graphics; the one for body text would drop most mid-tones.
const MIN_CONTRAST = 3
const FOREGROUND = "var(--foreground)"

// A document's text colour ("#RRGGBB") as CSS for text on the app's own surfaces: the app's text colour in a theme
// whose surfaces it is hard to read on. The theme's color-scheme picks the side, so nothing renders again when it
// changes.
export function legibleColor(color: string): string {
	const hex = color.slice(1)
	const light = contrastRatio(hex, LIGHT_SURFACE) >= MIN_CONTRAST
	const dark = contrastRatio(hex, DARK_SURFACE) >= MIN_CONTRAST

	return light && dark ? color : `light-dark(${light ? color : FOREGROUND}, ${dark ? color : FOREGROUND})`
}
