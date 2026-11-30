import type { ReactElement } from "react"
import { desktopPlatform } from "@/lib/desktop"

// The bridge never appears or disappears mid-session. macOS keeps its traffic lights and shows no band.
const PLATFORM = desktopPlatform()
const SHOWS_WORDMARK = PLATFORM === "win32" || PLATFORM === "linux"

// The band the desktop shell's window-controls overlay reserves on Windows and Linux (titlebar-area-height); 0 in a
// browser, on macOS and in fullscreen. It drags the window. The wordmark is decorative: the window title already names
// the app for assistive tech.
export function TitleStrip(): ReactElement {
	return (
		<div className="flex h-[env(titlebar-area-height,0px)] shrink-0 items-center overflow-hidden ps-3 app-region-drag">
			{SHOWS_WORDMARK ? (
				<span
					aria-hidden="true"
					className="text-xs font-medium text-muted-foreground select-none"
				>
					Filen
				</span>
			) : null}
		</div>
	)
}
