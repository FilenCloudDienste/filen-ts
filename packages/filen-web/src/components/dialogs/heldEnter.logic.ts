import type { KeyboardEvent } from "react"

// The shared dialogs give the focus back to, or keep it on, the control that submitted. A key still held down from
// that press repeats, and each repeat would confirm again: a refused action after every refusal, or the prompt the
// press itself opened. Only a new press counts. A textarea keeps its repeated line breaks.
export function ignoreHeldEnter(event: KeyboardEvent<HTMLElement>): void {
	if (event.repeat && event.key === "Enter" && !(event.target instanceof HTMLTextAreaElement)) {
		event.preventDefault()
	}
}
