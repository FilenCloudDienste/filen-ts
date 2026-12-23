import type { DesktopMountsRole, DesktopNotificationTarget, DesktopSyncHostState } from "@filen/shared/desktop"

// Main's notifications: how each is built and how long it is kept, and what an alert's click opens.

export interface NotificationOptions {
	title: string
	body: string
	silent: boolean
}

// What is used of Electron's Notification.
export interface ShownNotification {
	on(event: "click" | "failed", listener: () => void): unknown
	on(event: "close", listener: (details: { reason?: string }) => void): unknown
	show(): void
	close(): void
}

export interface Notice {
	title: string
	body: string
	// A later one with the same tag replaces it, instead of stacking a burst.
	tag?: string
	onClick?: () => void
	// The system refused to show it, which only Windows and macOS tell: also where the user allows Filen none.
	onFailed?: () => void
}

export interface Notifier {
	// False: this system shows no notifications. True does not mean it was shown (Notice.onFailed).
	notify(notice: Notice): boolean
	held(): number
}

export interface NotifierDeps {
	platform: NodeJS.Platform
	supported(): boolean
	// The notification sound pref.
	sound(): boolean
	create(options: NotificationOptions): ShownNotification
}

// macOS rarely reports a dismissal: past this many the oldest loses its click.
export const HELD_MAX = 50

// Windows: the toast only left the screen and waits in the notification centre, still clickable.
const STILL_CLICKABLE: ReadonlySet<string | undefined> = new Set(["timedOut", "applicationHidden"])

// Linux notification servers read the body (never the title) as markup: unescaped, `<string>` is dropped as an unknown
// tag and a sender's link would be live.
function escapeMarkup(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}

export function createNotifier(deps: NotifierDeps): Notifier {
	// By tag, or by the notification itself. Electron collects one nothing holds, and its click then does nothing.
	const held = new Map<string | ShownNotification, ShownNotification>()

	return {
		notify: ({ title, body, tag, onClick, onFailed }) => {
			if (!deps.supported()) {
				return false
			}

			const shown = deps.create({ title, body: deps.platform === "linux" ? escapeMarkup(body) : body, silent: !deps.sound() })
			const key = tag ?? shown
			const forget = () => {
				if (held.get(key) === shown) {
					held.delete(key)
				}
			}

			held.get(key)?.close()
			held.delete(key)
			held.set(key, shown)

			for (const oldest of held.keys()) {
				if (held.size <= HELD_MAX) {
					break
				}

				held.delete(oldest)
			}

			shown.on("click", () => {
				forget()
				onClick?.()
			})
			shown.on("failed", () => {
				forget()
				onFailed?.()
			})
			shown.on("close", ({ reason }) => {
				if (!STILL_CLICKABLE.has(reason)) {
					forget()
				}
			})
			shown.show()

			return true
		},
		held: () => held.size
	}
}

export type AlertTarget = DesktopNotificationTarget | { kind: "syncPair"; pairId: string }

// The first failed role's page, which says why; null without a failed role. Bare /mounts would reopen the last page
// used, maybe a healthy role's.
export function mountsAlertOpens(roles: readonly DesktopMountsRole[]): AlertTarget | null {
	const [role] = roles

	return role === undefined ? null : { kind: "mounts", role }
}

// The pair that asked last; Sync itself, which says why, when the host failed or no pair asked.
export function syncAlertOpens(host: DesktopSyncHostState, attentionPair: string | null): AlertTarget {
	return host.state === "failed" || attentionPair === null ? { kind: "sync" } : { kind: "syncPair", pairId: attentionPair }
}
