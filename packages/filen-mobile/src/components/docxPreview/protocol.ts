/**
 * WebView -> native load status of the .docx viewer.
 *
 * No DOM or native imports, so both sides share one definition and it is testable in node.
 */

// Key-tagged like the console proxy's envelope so one `onMessage` demultiplexes both.
export const DOCX_STATUS_KEY = "__filenDocxStatus"

const DOCX_STATUSES = ["booted", "ready", "failed"] as const

/**
 * `booted`: the page is alive and starts loading. `ready`: the document is rendered and hardened.
 * `failed`: it could not be read or rendered; the reason goes to the log only.
 */
export type DocxStatus = (typeof DOCX_STATUSES)[number]

/**
 * Native side. Returns the status, or null for anything outside the closed set: the WebView is the
 * untrusted side of this bridge.
 */
export function parseDocxStatusMessage(parsed: unknown): DocxStatus | null {
	if (typeof parsed !== "object" || parsed === null || !(DOCX_STATUS_KEY in parsed)) {
		return null
	}

	const value = parsed[DOCX_STATUS_KEY]

	return DOCX_STATUSES.find(status => status === value) ?? null
}
