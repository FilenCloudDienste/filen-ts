// Focuses what `find` returns once there is something: a row scrolled into a virtualized list's window mounts on a
// later frame, so it is looked for again for up to `framesLeft` frames.
export function focusWhenMounted(find: () => HTMLElement | null | undefined, framesLeft: number): void {
	const target = find()

	if (target !== null && target !== undefined) {
		target.focus()
	} else if (framesLeft > 0) {
		requestAnimationFrame(() => {
			focusWhenMounted(find, framesLeft - 1)
		})
	}
}
