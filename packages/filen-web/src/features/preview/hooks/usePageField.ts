import { useRef, useState, type RefCallback } from "react"

export interface PageField {
	readonly ref: RefCallback<HTMLInputElement>
	// Asked for while it is not on screen: whatever hides it (a ribbon's tab, a ribbon showing tabs only) shows it.
	readonly requested: boolean
	// Focuses the field, now or as soon as it mounts.
	readonly focus: () => void
}

// The command bar's page number field, for a viewer's Go to Page key.
export function usePageField(): PageField {
	const inputRef = useRef<HTMLInputElement | null>(null)
	const [requested, setRequested] = useState(false)

	return {
		ref: input => {
			inputRef.current = input

			if (input !== null && requested) {
				setRequested(false)
				input.focus({ preventScroll: true })
			}
		},
		requested,
		focus: () => {
			if (inputRef.current === null) {
				setRequested(true)
			} else {
				inputRef.current.focus()
			}
		}
	}
}
