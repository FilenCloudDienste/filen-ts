import type { ChordEvent } from "@filen/shared/keymap"

// What the physical A key types on a layout for Latin letters, which has its own "a".
const LATIN_KEY = /^[\x20-\x7e\p{Script=Latin}]$/u

// Whether a key pressed with the platform's primary modifier is Select All's: the key that types "a", or the
// physical A key on a layout without Latin letters (Cyrillic, Greek, Hebrew, Arabic). On AZERTY that key types
// "q", on the one-handed Dvorak layouts "-" or "7", and is not.
export function isSelectAllKey(event: Pick<ChordEvent, "key" | "code" | "altKey" | "shiftKey">): boolean {
	if (event.altKey || event.shiftKey) return false

	return event.key.toLowerCase() === "a" || (event.code === "KeyA" && !LATIN_KEY.test(event.key))
}
