import type { DesktopNotificationTarget, DesktopPrefs } from "@filen/shared/desktop"
import type { DesktopShellBorrowedStringKey } from "@filen/shared/desktopShellStrings"
import type { NativeNotificationsConfig, NativeNotificationTarget } from "../shared/nativeProtocol.ts"

// Main's half of the chat and contact notifications the native host raises: what the host is told to raise, and
// whether one it raised is shown now.

type NotificationPrefs = Pick<DesktopPrefs, "chatNotifications" | "contactNotifications">

// Both off while the app is locked: a notification would show what the lock hides.
export function notificationsConfig(
	prefs: NotificationPrefs,
	locked: boolean,
	text: (key: DesktopShellBorrowedStringKey) => string
): NativeNotificationsConfig {
	return {
		chat: !locked && prefs.chatNotifications,
		contact: !locked && prefs.contactNotifications,
		labels: {
			undecryptableChat: text("shellChatUndecryptable"),
			soloFallback: text("shellChatJustYou"),
			undecryptableMessage: text("shellChatMessageUndecryptable"),
			contactRequestTitle: text("shellContactRequestTitle")
		}
	}
}

// Shown only while the user is elsewhere (no window of the app focused), that kind's pref on and the app unlocked,
// checked again as it arrives: the pref or the lock may have changed while it crossed.
export function showsNotification(target: NativeNotificationTarget, prefs: NotificationPrefs, locked: boolean, focused: boolean): boolean {
	return !locked && !focused && (target.kind === "chat" ? prefs.chatNotifications : prefs.contactNotifications)
}

// A new notification for the same chat or request replaces the one shown, instead of stacking a burst.
export function notificationTag(target: NativeNotificationTarget): string {
	return target.kind === "chat" ? target.chat : `contact-request-${target.uuid}`
}

export function notificationOpens(target: NativeNotificationTarget): DesktopNotificationTarget {
	return target.kind === "chat" ? { kind: "chat", chat: target.chat } : { kind: "contactRequests" }
}
