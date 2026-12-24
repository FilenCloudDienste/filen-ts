import { useEffect, useState } from "react"

// Whether the element's content is taller than its box, measured while `enabled` (the last answer is kept while it
// isn't). A resize of the box catches most changes; `content` stands for what is in it, for one that leaves the box as
// it is (capped, or clamped to a number of lines).
export function useOverflowsY(element: HTMLElement | null, content: unknown, enabled = true): boolean {
	const [overflows, setOverflows] = useState(false)

	useEffect(() => {
		if (!element || !enabled || typeof ResizeObserver === "undefined") {
			return
		}

		const observer = new ResizeObserver(() => {
			setOverflows(element.scrollHeight > element.clientHeight)
		})

		observer.observe(element)

		return () => {
			observer.disconnect()
		}
	}, [element, content, enabled])

	return overflows
}
