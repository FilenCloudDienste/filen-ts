/* eslint-disable react-refresh/only-export-components */
import * as React from "react"
import { DEFAULT_THEME_SETTING, isThemeSetting, type ThemeSetting } from "@filen/shared"
import { OUTSIDE_OVERLAYS, useAction } from "@/lib/keymap/useAction"
import { syncTitleBarStyle } from "@/lib/desktop"

export type Theme = ThemeSetting
type ResolvedTheme = "dark" | "light"

interface ThemeProviderState {
	theme: Theme
	// The look shown: re-renders its readers when the system's scheme changes, which resolveTheme(theme) in a render cannot.
	resolvedTheme: ResolvedTheme
	setTheme: (theme: Theme) => void
	toggleTheme: () => void
}

const COLOR_SCHEME_QUERY = "(prefers-color-scheme: dark)"

// --canvas in src/index.css as sRGB, for <meta name="theme-color"> (browser chrome, the installed window's title
// bar). public/theme.js, index.html and public/site.webmanifest carry the same values before the bundle loads.
export const THEME_COLORS: Readonly<Record<ResolvedTheme, string>> = { light: "#e6e6e6", dark: "#070707" }
const STORAGE_KEY = "theme"

const ThemeProviderContext = React.createContext<ThemeProviderState | undefined>(undefined)

function getSystemTheme(): ResolvedTheme {
	if (window.matchMedia(COLOR_SCHEME_QUERY).matches) {
		return "dark"
	}

	return "light"
}

export function resolveTheme(theme: Theme): ResolvedTheme {
	return theme === "system" ? getSystemTheme() : theme
}

// The other look than the one shown. When that is the system's own, the setting goes back to following the system,
// so toggling twice returns to where it started.
export function toggledTheme(current: Theme, system: ResolvedTheme): Theme {
	const shown = current === "system" ? system : current
	const next = shown === "dark" ? "light" : "dark"

	return next === system ? "system" : next
}

function disableTransitionsTemporarily() {
	const style = document.createElement("style")
	style.appendChild(document.createTextNode("*,*::before,*::after{-webkit-transition:none!important;transition:none!important}"))
	document.head.appendChild(style)

	return () => {
		window.getComputedStyle(document.body)
		requestAnimationFrame(() => {
			requestAnimationFrame(() => {
				style.remove()
			})
		})
	}
}

export function syncThemeColor(resolvedTheme: ResolvedTheme): void {
	document.querySelector('meta[name="theme-color"]')?.setAttribute("content", THEME_COLORS[resolvedTheme])
}

function applyTheme(nextTheme: Theme) {
	const root = document.documentElement
	const resolvedTheme = resolveTheme(nextTheme)
	const restoreTransitions = disableTransitionsTemporarily()

	root.classList.remove("light", "dark")
	root.classList.add(resolvedTheme)
	syncThemeColor(resolvedTheme)
	syncTitleBarStyle()
	restoreTransitions()
}

// Site data can be blocked for the origin, and this provider renders above BootGate, which routes that case to
// /no-opfs: reading falls back to the default and writing is best effort, as in public/theme.js.
export function readStoredTheme(): Theme {
	try {
		const storedTheme = localStorage.getItem(STORAGE_KEY)

		if (isThemeSetting(storedTheme)) {
			return storedTheme
		}
	} catch {
		// Storage unavailable: the default applies.
	}

	return DEFAULT_THEME_SETTING
}

export function storeTheme(theme: Theme): void {
	try {
		localStorage.setItem(STORAGE_KEY, theme)
	} catch {
		// Storage unavailable or full: the theme applies for this page only.
	}
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
	const [theme, setThemeState] = React.useState<Theme>(readStoredTheme)
	const [systemTheme, setSystemTheme] = React.useState<ResolvedTheme>(getSystemTheme)
	const resolvedTheme = theme === "system" ? systemTheme : theme

	const setTheme = (nextTheme: Theme) => {
		storeTheme(nextTheme)
		setThemeState(nextTheme)
	}

	const toggleTheme = () => {
		setTheme(toggledTheme(theme, getSystemTheme()))
	}

	React.useEffect(() => {
		applyTheme(theme)

		const mediaQuery = window.matchMedia(COLOR_SCHEME_QUERY)
		// Followed under an explicit theme too, for the way back to the system's.
		const handleChange = () => {
			// Before the readers render, so that they find the new CSS variables.
			if (theme === "system") {
				applyTheme(theme)
			}

			setSystemTheme(getSystemTheme())
		}

		mediaQuery.addEventListener("change", handleChange)

		return () => {
			mediaQuery.removeEventListener("change", handleChange)
		}
	}, [theme])

	// "app.toggleTheme" (default combo "d"): modifier-held presses and editable-target focus
	// (input/textarea/select/contenteditable/ARIA textbox roles) are excluded by react-hotkeys-hook's
	// combo-matching and `enableOnFormTags`/`enableOnContentEditable` defaults (both false), and
	// `ignoreEventWhen` drops key-repeat and a letter typed on a select trigger (a button to
	// react-hotkeys-hook). Combo-matching alone does NOT cover a
	// READ-ONLY surface with focus (e.g. the preview overlay's rendered-markdown or read-only-CodeMirror
	// panes: neither is a form tag, and neither sets `contenteditable`), so this provider — mounted above
	// the whole app, outside the drive feature's own isDialogOpen chain — additionally stands down under
	// any open dialog or menu (OUTSIDE_OVERLAYS, the shared Base UI signal in dialogGuard.ts), which
	// catches the preview overlay the same way it catches every other dialog.
	useAction(
		"app.toggleTheme",
		() => {
			toggleTheme()
		},
		OUTSIDE_OVERLAYS
	)
	// A choice rather than a flip, so a key always lands on the same theme; unassigned until a user binds them.
	useAction(
		"app.themeLight",
		() => {
			setTheme("light")
		},
		OUTSIDE_OVERLAYS
	)
	useAction(
		"app.themeDark",
		() => {
			setTheme("dark")
		},
		OUTSIDE_OVERLAYS
	)
	useAction(
		"app.themeSystem",
		() => {
			setTheme("system")
		},
		OUTSIDE_OVERLAYS
	)

	React.useEffect(() => {
		const handleStorageChange = (event: StorageEvent) => {
			// Keyed on the name alone: reading `localStorage` itself throws when site data is blocked.
			if (event.key !== STORAGE_KEY) {
				return
			}

			if (isThemeSetting(event.newValue)) {
				setThemeState(event.newValue)
				return
			}

			setThemeState(DEFAULT_THEME_SETTING)
		}

		window.addEventListener("storage", handleStorageChange)

		return () => {
			window.removeEventListener("storage", handleStorageChange)
		}
	}, [])

	return <ThemeProviderContext.Provider value={{ theme, resolvedTheme, setTheme, toggleTheme }}>{children}</ThemeProviderContext.Provider>
}

export const useTheme = () => {
	const context = React.useContext(ThemeProviderContext)

	if (context === undefined) {
		throw new Error("useTheme must be used within a ThemeProvider")
	}

	return context
}
