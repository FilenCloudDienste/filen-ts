import type { DesktopOpenAttentionKind } from "@filen/shared/desktop"
import type { shellPlural, shellText } from "../shellStrings.ts"

// The OS notifications open-in-app raises for edits that need the user: gathered for 10 s, at most one a minute, shown
// with or without a window. A click opens the window on the Needs attention group.

export const ALERT_BATCH_MS = 10_000
export const ALERT_GAP_MS = 60_000

export interface OpenInAppAlerts {
	// `copyName`: the name an edited copy went up as (editedCopy only).
	raise(kind: DesktopOpenAttentionKind, name: string, copyName?: string | null): void
	// Drops what is gathered and its timer (sign-out); later raises work as before.
	stop(): void
}

export interface OpenInAppAlertsDeps {
	notify(title: string, body: string, onClick: () => void): void
	// The notification's click: the window, on the Needs attention group.
	open(): void
	now(): number
	setTimer(run: () => void, ms: number): () => void
	text: typeof shellText
	plural: typeof shellPlural
}

interface Raised {
	kind: DesktopOpenAttentionKind
	name: string
	copyName: string | null
}

export function createOpenInAppAlerts(deps: OpenInAppAlertsDeps): OpenInAppAlerts {
	const pending: Raised[] = []
	let cancel: (() => void) | null = null
	let lastShown: number | null = null

	function flush(): void {
		cancel = null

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
		// The edits that went up as copies first, then those that wait for the user.
		const body =
			pending.length === 1 && first?.kind === "editedCopy" && first.copyName !== null
				? deps.text("shellOpenInAppEditedCopyBody", { name: first.name, copyName: first.copyName })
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
		raise: (kind, name, copyName = null) => {
			pending.push({ kind, name, copyName })
			cancel ??= deps.setTimer(flush, ALERT_BATCH_MS)
		},
		stop: () => {
			cancel?.()
			cancel = null
			pending.length = 0
		}
	}
}
