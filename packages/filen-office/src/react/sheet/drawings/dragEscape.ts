import { isImeKeydown } from "@filen/shared/keymap"
import { useEffect, useEffectEvent, type RefObject } from "react"

// Escape cancels the drag of an object or a control wherever the keys are: a drag leaves the focus where it was, so
// that an entry open in the formula bar or a panel's field stays open. Heard on the window first, so the field, and what
// closes on Escape around the sheet, hear nothing of it. `dragRef` is the one under way (`element` holds its pointer);
// `cancelled` puts back what it moved.
export function useDragEscape(dragRef: RefObject<{ readonly element: Element } | null>, cancelled: () => void): void {
	const keyDown = useEffectEvent((event: KeyboardEvent): void => {
		const current = dragRef.current

		if (current === null || event.key !== "Escape" || isImeKeydown(event)) return

		dragRef.current = null
		cancelled()

		// An element taken out meanwhile gave its pointer up: that drag was over already, and the key is not its.
		if (!current.element.isConnected) return

		event.preventDefault()
		event.stopPropagation()
	})

	useEffect(() => {
		const listener = (event: KeyboardEvent): void => {
			keyDown(event)
		}

		window.addEventListener("keydown", listener, true)

		return () => {
			window.removeEventListener("keydown", listener, true)
		}
	}, [])
}
