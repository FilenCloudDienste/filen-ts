import { useId, useInsertionEffect, useRef, type RefObject } from "react"
import type { Dialog as DialogPrimitive } from "@base-ui/react/dialog"

// Where the focus goes when a dialog closes. React's autoFocus moves the focus into a dialog before Base UI notes what
// had it, so Base UI remembers a field that goes with the dialog, and the focus ends on the page body or on the trigger
// of some earlier menu. Insertion effects run before autoFocus.

type FinalFocus = DialogPrimitive.Popup.Props["finalFocus"]
type FinalFocusFunction = Extract<FinalFocus, (...args: never) => unknown>

interface Opener {
	readonly element: HTMLElement
	// The selection in it: Safari puts the caret of some editors at the start when they get the focus back.
	readonly range: Range | null
}

// The openers of the dialogs shown, by their popup's data-focus-return.
const openers = new Map<string, RefObject<Opener | null>>()

function currentOpener(): Opener | null {
	const { activeElement } = document

	if (!(activeElement instanceof HTMLElement) || activeElement === document.body) return null

	const selection = activeElement.isContentEditable ? document.getSelection() : null

	return { element: activeElement, range: selection !== null && selection.rangeCount > 0 ? selection.getRangeAt(0).cloneRange() : null }
}

// Rendered in a dialog's popup.
function DialogOpenerNote({ id, openerRef }: { id: string; openerRef: RefObject<Opener | null> }): null {
	useInsertionEffect(() => {
		openerRef.current = currentOpener()
		openers.set(id, openerRef)

		return () => {
			openers.delete(id)
		}
	}, [id, openerRef])

	return null
}

// Gives the focus back unless something has it. A dialog that has it and followed this one gives it back in its stead:
// its own opener went with this one.
function giveBack(opener: Opener, focusVisible: boolean): void {
	const { activeElement } = document

	if (activeElement === null || activeElement === document.body) {
		const { element, range } = opener

		element.focus({ preventScroll: true, ...(focusVisible ? { focusVisible } : {}) })

		if (range !== null && element.contains(range.commonAncestorContainer)) {
			const selection = document.getSelection()

			selection?.removeAllRanges()
			selection?.addRange(range)
		}

		return
	}

	const next = openers.get(activeElement.closest<HTMLElement>("[data-focus-return]")?.dataset["focusReturn"] ?? "")

	if (next !== undefined && next.current?.element.isConnected !== true) next.current = opener
}

interface FocusReturn {
	openerRef: RefObject<Opener | null>
	// The popup's data-focus-return.
	id: string
	finalFocus: FinalFocusFunction
}

// `own`: the dialog's own rule. Where it asks for the default, the opener is that.
function useFocusReturn(own: FinalFocus): FocusReturn {
	const openerRef = useRef<Opener | null>(null)
	const id = useId()

	return {
		openerRef,
		id,
		finalFocus: closeType => {
			const wanted = typeof own === "function" ? (own(closeType) ?? null) : typeof own === "object" ? (own?.current ?? null) : own

			if (wanted === false || wanted instanceof HTMLElement) return wanted

			const { activeElement, body } = document
			const opener = openerRef.current

			// Base UI's own choice is right for a menu's item, gone with its menu.
			if (opener?.element.isConnected !== true)
				return activeElement === null || activeElement === body || activeElement.closest(`[data-focus-return="${id}"]`) !== null

			// Not left to Base UI, which would take the focus from what mounts focused in this very commit, and give that of an
			// element outside the tab order to its first control.
			queueMicrotask(() => {
				giveBack(opener, closeType === "keyboard")
			})

			return false
		}
	}
}

export { DialogOpenerNote, useFocusReturn }
