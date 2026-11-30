// The Window Controls Overlay API (Chromium): the title bar area beside the window buttons. Present on the desktop
// shell's Windows/Linux window, which draws its buttons over the page; absent on macOS and in other browsers.
declare global {
	interface WindowControlsOverlay extends EventTarget {
		readonly visible: boolean
		getTitlebarAreaRect(): DOMRect
	}

	// Optional, as it is absent outside Chromium. Drop this declaration once lib.dom ships the API, which would
	// otherwise clash with it.
	interface Navigator {
		readonly windowControlsOverlay?: WindowControlsOverlay
	}
}

export {}
