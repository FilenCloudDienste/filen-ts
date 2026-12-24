import { useState } from "react"

// What a dialog opened with a value (null while closed) draws: the value, then through its exit animation the one it
// opened with, dropped by `closed` once that ends (onOpenChangeComplete). `opening` counts the openings, as the
// content's key: opened again before it is gone, it starts afresh. A closing dialog's controls still take clicks and
// Enter, so its actions check the value itself.
export function useKeptWhileClosing<T>(value: T | null): {
	readonly kept: T | null
	readonly opening: number
	readonly closed: () => void
} {
	const open = value !== null
	const [last, setLast] = useState({ open, value, opening: 0 })

	if (open !== last.open) {
		setLast(open ? { open, value, opening: last.opening + 1 } : { ...last, open })
	}

	return {
		kept: value ?? last.value,
		opening: last.opening,
		closed: () => {
			setLast(current => (current.open ? current : { ...current, value: null }))
		}
	}
}
