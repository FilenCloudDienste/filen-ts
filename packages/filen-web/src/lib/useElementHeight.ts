import { useLayoutEffect, useState } from "react"

interface Measured {
	element: HTMLElement
	height: number
}

// The element's border-box height, 0 while there is no element. Read once as it attaches, before the first paint, then
// kept by an observer: width changes never re-render, nor does an observation that leaves the height as it was.
export function useElementHeight(element: HTMLElement | null): number {
	const [measured, setMeasured] = useState<Measured | null>(null)

	useLayoutEffect(() => {
		if (element === null) {
			return
		}

		const target = element

		function apply(height: number): void {
			setMeasured(prev => (prev?.element === target && prev.height === height ? prev : { element: target, height }))
		}

		apply(target.getBoundingClientRect().height)

		const observer = new ResizeObserver(entries => {
			const height = entries[0]?.borderBoxSize[0]?.blockSize

			if (height !== undefined) {
				apply(height)
			}
		})

		observer.observe(target)

		return () => {
			observer.disconnect()
			// Holds no detached element once it goes.
			setMeasured(null)
		}
	}, [element])

	return measured?.element === element ? measured.height : 0
}
