import { isMacPlatform, matchesCombo, type ChordEvent } from "@filen/shared/keymap"
import { liveActionIds } from "@/lib/keymap/liveActions"
import { comboFor, currentKeymapRecord } from "@/lib/keymap/registry"

// Whether a key that also types a character (Option+T on a Mac) is a shortcut: any the user bound themselves, or a
// default whose action would run with focus where it is. For a surface that takes typing without being a text field,
// where the page's own listeners hear the key too.
export function isShortcutKey(event: ChordEvent): boolean {
	const mac = isMacPlatform()
	const bound = (combo: string): boolean => matchesCombo(event, combo, mac)

	return (
		Object.values(currentKeymapRecord().overrides).some(bound) || liveActionIds(document.activeElement).some(id => bound(comboFor(id)))
	)
}
