import { canonicalKey, formatChord, isImeKeydown, tokenOfCode, typedWithAltGraph } from "@filen/shared/keymap"

const MODIFIERS = new Set<string>(["shift", "alt", "ctrl", "control", "meta", "mod"])

// Turns a recorded key set (event.code tokens, the vocabulary of @filen/shared/keymap — "meta", "shift", "s", "slash",
// …) into a storable combo string in that model's canonical spelling, or null while the user is still only holding
// modifiers.
//
// The platform-primary modifier folds to `mod`, the portable token every shipped default uses, so a
// binding recorded on one OS keeps working on another. A REAL ctrl chord on a mac is preserved as
// `ctrl` — there it is a distinct key from Command, not a spelling of it. `meta` survives the fold only
// off mac (where it is the Windows/Super key, a distinct modifier from the primary one) — dropping it
// would silently save a weaker binding than the one recorded.
//
// `isMac` is a parameter rather than a call to isMacPlatform(): the fold has to match what
// react-hotkeys-hook itself resolves `mod` to, and passing it in keeps this function testable
// without touching globals.
export function normalizeRecordedCombo(keys: Iterable<string>, isMac: boolean): string | null {
	const primary = isMac ? "meta" : "ctrl"
	const present = new Set<string>()
	let key: string | null = null

	for (const raw of keys) {
		const token = raw.toLowerCase()

		if (!MODIFIERS.has(token)) {
			key = canonicalKey(token)
			continue
		}

		present.add(token === "control" ? "ctrl" : token)
	}

	if (key === null) {
		return null
	}

	return formatChord({
		mod: present.has(primary) || present.has("mod"),
		meta: primary !== "meta" && present.has("meta"),
		ctrl: primary !== "ctrl" && present.has("ctrl"),
		alt: present.has("alt"),
		shift: present.has("shift"),
		key
	})
}

// The chord a keydown completes, or null: a modifier alone, or a character typed with AltGr, which no shortcut fires on.
// The modifiers are the event's own flags, so one released before the key leaves no trace.
function chordOfKeydown(event: KeyboardEvent, isMac: boolean): string | null {
	if (typedWithAltGraph(event, isMac)) {
		return null
	}

	const pressed = [
		...(event.metaKey ? ["meta"] : []),
		...(event.ctrlKey ? ["ctrl"] : []),
		...(event.altKey ? ["alt"] : []),
		...(event.shiftKey ? ["shift"] : []),
		tokenOfCode(event.code)
	]

	return normalizeRecordedCombo(pressed, isMac)
}

// Takes a key from everything else until it is released: its autorepeat would dismiss the dialog (Escape) or type into
// the search field, and its keyup would press the focused button (Space, in Firefox even after a cancelled keydown).
export function takeKeydown(event: KeyboardEvent): void {
	const { code } = event

	event.preventDefault()
	event.stopImmediatePropagation()

	const release = (): void => {
		window.removeEventListener("keydown", onKeyDown, true)
		window.removeEventListener("keyup", onKeyUp, true)
	}
	const onKeyDown = (next: KeyboardEvent): void => {
		if (!next.repeat) {
			// A keyup may never come (macOS sends none for a key released while Command is held).
			release()
		} else if (next.code === code) {
			next.preventDefault()
			next.stopImmediatePropagation()
		}
	}
	// Not stopped: react-hotkeys-hook tracks the keys held by their keyups.
	const onKeyUp = (next: KeyboardEvent): void => {
		if (next.code === code) {
			next.preventDefault()
			release()
		}
	}

	window.addEventListener("keydown", onKeyDown, true)
	window.addEventListener("keyup", onKeyUp, true)
}

// A keydown while a chord is recorded: the chord it completes, or null. Taken either way, as a modifier alone (Alt
// focuses the browser's menu on Windows) or a repeat has a default too; only Tab, which keeps moving the focus, an input
// method's key and one without a code are left alone. Escape never gets here: it cancels (shortcutsList.tsx).
export function recordKeydown(event: KeyboardEvent, isMac: boolean): string | null {
	if (event.key === "Tab" || !event.code || isImeKeydown(event)) {
		return null
	}

	const chord = event.repeat ? null : chordOfKeydown(event, isMac)

	if (chord === null) {
		event.preventDefault()
		event.stopImmediatePropagation()
	} else {
		takeKeydown(event)
	}

	return chord
}
