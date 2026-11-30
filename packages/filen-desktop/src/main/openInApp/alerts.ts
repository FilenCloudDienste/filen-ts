import type { DesktopOpenAttentionKind } from "@filen/shared/desktop"
import type { DesktopShellStringKey } from "@filen/shared/desktopShellStrings"
import type { shellPlural, shellText } from "../shellStrings.ts"

// The OS notifications open-in-app raises for edits that need the user: gathered for 10 s, at most one a minute, shown
// with or without a window. A click opens the window on the Needs attention group. Only the signed-in account's edits
// are told, and while the app is locked the body names no file (decided when it is shown: the lock can come meanwhile).

export const ALERT_BATCH_MS = 10_000
export const ALERT_GAP_MS = 60_000

export interface OpenInAppAlerts {
	// `copyName`: the name an edited copy went up as (editedCopy only).
	raise(userId: string, kind: DesktopOpenAttentionKind, name: string, copyName?: string | null): void
	// The signed-in account (null: none): what was gathered for any other is dropped.
	account(userId: string | null): void
	// Drops what is gathered and its timer (sign-out); later raises work as before.
	stop(): void
}

export interface OpenInAppAlertsDeps {
	notify(title: string, body: string, onClick: () => void): void
	// The notification's click: the window, on the Needs attention group.
	open(): void
	// The app lock: while locked a notification names nothing.
	locked(): boolean
	now(): number
	setTimer(run: () => void, ms: number): () => void
	text: typeof shellText
	plural: typeof shellPlural
}

// One edit that needs the user, worded as its Needs attention entry.
const SINGLE_BODIES = {
	fileGone: "shellOpenInAppFileGoneBody",
	parentGone: "shellOpenInAppParentGoneBody",
	storageFull: "shellOpenInAppStorageFullBody",
	refused: "shellOpenInAppRefusedBody",
	unreadable: "shellOpenInAppUnreadableBody",
	copyMissing: "shellOpenInAppCopyMissingBody"
} as const satisfies Partial<Record<DesktopOpenAttentionKind, DesktopShellStringKey>>

function singleBody(kind: DesktopOpenAttentionKind): DesktopShellStringKey | null {
	return kind in SINGLE_BODIES ? SINGLE_BODIES[kind as keyof typeof SINGLE_BODIES] : null
}

interface Raised {
	userId: string
	kind: DesktopOpenAttentionKind
	name: string
	copyName: string | null
}

export function createOpenInAppAlerts(deps: OpenInAppAlertsDeps): OpenInAppAlerts {
	const pending: Raised[] = []
	let cancel: (() => void) | null = null
	let lastShown: number | null = null
	let account: string | null = null

	// Drops what was gathered for another account than the signed-in one.
	function keepAccount(): void {
		const kept = pending.filter(raised => raised.userId === account)

		pending.length = 0
		pending.push(...kept)
	}

	function flush(): void {
		cancel = null
		keepAccount()

		if (pending.length === 0) {
			return
		}

		const now = deps.now()

		if (lastShown !== null && now - lastShown < ALERT_GAP_MS) {
			cancel = deps.setTimer(flush, lastShown + ALERT_GAP_MS - now)

			return
		}

		const [first] = pending
		const copies = pending.filter(raised => raised.kind === "editedCopy").length
		const unsaved = pending.length - copies
		// One edit alone is named, never while the app is locked.
		const named = pending.length === 1 && !deps.locked()
		// The edits that went up as copies first, then those that wait for the user.
		const single = named && first !== undefined ? singleBody(first.kind) : null
		const body =
			named && first?.kind === "editedCopy" && first.copyName !== null
				? deps.text("shellOpenInAppEditedCopyBody", { name: first.name, copyName: first.copyName })
				: single !== null && first !== undefined
					? deps.text(single, { name: first.name })
					: [
							...(copies > 0 ? [deps.plural("shellOpenInAppEditedCopiesBody", copies)] : []),
							...(unsaved > 0 ? [deps.plural("shellOpenInAppAttentionBody", unsaved)] : [])
						].join(" ")

		lastShown = now
		pending.length = 0
		deps.notify(deps.text("shellOpenInAppAttentionTitle"), body, () => {
			deps.open()
		})
	}

	return {
		raise: (userId, kind, name, copyName = null) => {
			pending.push({ userId, kind, name, copyName })
			cancel ??= deps.setTimer(flush, ALERT_BATCH_MS)
		},
		account: userId => {
			account = userId
			keepAccount()
		},
		stop: () => {
			cancel?.()
			cancel = null
			pending.length = 0
		}
	}
}
