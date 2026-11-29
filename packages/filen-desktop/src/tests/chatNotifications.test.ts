import { describe, expect, it } from "vitest"
import { DESKTOP_SHELL_BORROWED_STRINGS } from "@filen/shared/desktopShellStrings"
import { notificationOpens, notificationsConfig, notificationTag, showsNotification } from "../main/chatNotifications.ts"

const ON = { chatNotifications: true, contactNotifications: true }
const english = (key: keyof typeof DESKTOP_SHELL_BORROWED_STRINGS) => DESKTOP_SHELL_BORROWED_STRINGS[key].english
const CHAT = { kind: "chat", chat: "c1" } as const
const REQUEST = { kind: "contactRequest", uuid: "r1" } as const

describe("notificationsConfig", () => {
	it("follows the prefs with the shell's labels, and is off while locked", () => {
		expect(notificationsConfig({ chatNotifications: true, contactNotifications: false }, false, english)).toEqual({
			chat: true,
			contact: false,
			labels: {
				undecryptableChat: "Encrypted conversation",
				soloFallback: "Just you",
				undecryptableMessage: "Message could not be decrypted",
				contactRequestTitle: "New contact request"
			}
		})
		expect(notificationsConfig(ON, true, english)).toMatchObject({ chat: false, contact: false })
	})
})

describe("showsNotification", () => {
	it("shows one only while no window is focused, the app is unlocked and its kind is on", () => {
		expect(showsNotification(CHAT, ON, false, false)).toBe(true)
		expect(showsNotification(CHAT, ON, false, true)).toBe(false)
		expect(showsNotification(CHAT, ON, true, false)).toBe(false)
		expect(showsNotification(CHAT, { ...ON, chatNotifications: false }, false, false)).toBe(false)
		expect(showsNotification(REQUEST, { ...ON, chatNotifications: false }, false, false)).toBe(true)
		expect(showsNotification(REQUEST, { ...ON, contactNotifications: false }, false, false)).toBe(false)
	})
})

describe("notification targets", () => {
	it("tags one per chat or request, as the page did, and opens the chat or the requests", () => {
		expect(notificationTag(CHAT)).toBe("c1")
		expect(notificationTag(REQUEST)).toBe("contact-request-r1")
		expect(notificationOpens(CHAT)).toEqual({ kind: "chat", chat: "c1" })
		expect(notificationOpens(REQUEST)).toEqual({ kind: "contactRequests" })
	})
})
