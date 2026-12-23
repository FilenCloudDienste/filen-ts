import { classifyNavigation } from "./navigation.ts"

// Electron grants every permission unless told otherwise; only what the web app uses is allowed, and only to
// the app itself: clipboard (copy, paste), fullscreen (video), persistent storage (OPFS), wake lock (media),
// and fileSystem (the save picker downloads use). Notifications are main's and the native host's, never the page's.
// The microphone (Record Slide Show) is "media" for audio alone; the web build's Permissions-Policy must allow it too.
const ALLOWED = new Set<string>([
	"clipboard-read",
	"clipboard-sanitized-write",
	"fullscreen",
	"persistent-storage",
	"screen-wake-lock",
	"fileSystem"
])

// `mediaTypes`: what a "media" request or check is for. Without one, or with anything but audio, it is refused.
export function isPermissionAllowed(
	permission: string,
	requestingUrl: string,
	appOrigin: string,
	mediaTypes: readonly (string | undefined)[] = []
): boolean {
	const allowed = permission === "media" ? mediaTypes.length === 1 && mediaTypes[0] === "audio" : ALLOWED.has(permission)

	return allowed && classifyNavigation(requestingUrl, appOrigin) === "inApp"
}

// `askForMicrophone` (macOS only) asks the system. Electron lets the page record while macOS's prompt is still open, so
// the page's answer waits for the user's; once they have decided, it comes back without a prompt.
export function answerPermissionRequest(
	permission: string,
	details: { readonly requestingUrl: string; readonly mediaTypes?: readonly string[] },
	appOrigin: string,
	askForMicrophone: (() => Promise<boolean>) | undefined,
	callback: (allowed: boolean) => void
): void {
	const allowed = isPermissionAllowed(permission, details.requestingUrl, appOrigin, details.mediaTypes)

	if (!allowed || permission !== "media" || askForMicrophone === undefined) {
		callback(allowed)

		return
	}

	void askForMicrophone().then(callback, () => {
		callback(false)
	})
}
