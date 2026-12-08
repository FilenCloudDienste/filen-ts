import { takeTap } from "@/modules/filen-home-screen"

// What a pinned shortcut opens. Its string form is the shortcut's id in the launcher: changing it breaks
// shortcuts users already pinned.
export type HomeScreenTarget = {
	kind: "note" | "chat" | "directory"
	uuid: string
}

const TARGET_REGEX = /^(note|chat|directory):([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i

export function targetId({ kind, uuid }: HomeScreenTarget): string {
	return `${kind}:${uuid}`
}

export function parseTargetId(id: string): HomeScreenTarget | null {
	const match = TARGET_REGEX.exec(id)

	if (!match?.[1] || !match[2]) {
		return null
	}

	return {
		kind: match[1] as HomeScreenTarget["kind"],
		uuid: match[2]
	}
}

export function targetPathname({ kind, uuid }: HomeScreenTarget): `/note/${string}` | `/chat/${string}` | `/tabs/drive/${string}` {
	switch (kind) {
		case "note": {
			return `/note/${uuid}`
		}

		case "chat": {
			return `/chat/${uuid}`
		}

		case "directory": {
			return `/tabs/drive/${uuid}`
		}
	}
}

// Long enough to start the app and unlock it. A tap older than this was abandoned (the user left at the unlock
// prompt), and opening it later, from the normal launcher icon, would be a surprise.
export const TAP_TTL_MS = 2 * 60 * 1000

/**
 * The last tapped shortcut's target, once (reading it clears it), if it was tapped less than TAP_TTL_MS ago, and
 * when that time runs out (a Date.now() value).
 */
export function takeTappedTarget(): { target: HomeScreenTarget; expiresAt: number } | null {
	const tap = takeTap()

	if (!tap || tap.ageMs > TAP_TTL_MS) {
		return null
	}

	const target = parseTargetId(tap.target)

	return target ? { target, expiresAt: Date.now() + TAP_TTL_MS - tap.ageMs } : null
}
