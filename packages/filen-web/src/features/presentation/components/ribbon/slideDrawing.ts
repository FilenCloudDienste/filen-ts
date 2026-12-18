// One drawing tool on the slide at a time: the Shapes gallery's drawing tools and the motion-path tools (and Edit
// Points) each mount a layer over the slide, so starting one ends the other.

let owner: (() => void) | undefined

// Makes `reset` the active tool's reset, ending the previous tool.
export function claimSlideDrawing(reset: () => void): void {
	if (owner === reset) return

	const previous = owner

	owner = reset
	previous?.()
}
