import { useRef, type KeyboardEvent } from "react"
import { typeAheadBuffering, typeAheadCharacter, typeAheadIndex } from "@/features/drive/lib/listbox"

// Type-ahead for a listbox (the drive listing, the photos grid, a public directory, the Offline section), its items
// named by `nameOf`: the returned function takes a keydown and, when it is type-ahead's, cancels it, stops it short of
// every document-wide shortcut (a bare letter a user bound, the theme's D) and returns the index to move the cursor to,
// -1 when no name matches. null when the key is not type-ahead's. The prefix lives in refs: only the keydown reads it,
// and nothing renders from it.
export function useListboxTypeAhead<T>(
	nameOf: (item: T) => string
): (event: KeyboardEvent<HTMLElement>, items: readonly T[], activeIndex: number) => number | null {
	const text = useRef("")
	const at = useRef(0)

	return (event, items, activeIndex) => {
		const now = Date.now()
		const buffering = typeAheadBuffering(text.current, at.current, now)
		const character = typeAheadCharacter(event, buffering)

		if (character === null) {
			return null
		}

		event.preventDefault()
		event.stopPropagation()

		text.current = buffering ? text.current + character : character
		at.current = now

		return typeAheadIndex(items, nameOf, activeIndex, text.current, !buffering)
	}
}
