// The latest request per owner: an older one still waiting for its target gives way, so two quick key presses never
// end with focus pulled back to the first one's row.
const latest = new WeakMap<object, number>()

// Focuses what `find` returns once there is something: a row scrolled into a virtualized list's window mounts on a
// later frame, so it is looked for again for up to `framesLeft` frames. `owner` (the list's element) scopes the
// request: a newer one for the same owner cancels this one. `fallback` is asked once the frames are spent.
export function focusWhenMounted(
	owner: object,
	find: () => HTMLElement | null | undefined,
	framesLeft: number,
	options: { preventScroll?: boolean; fallback?: () => HTMLElement | null | undefined } = {}
): void {
	const { preventScroll = false, fallback } = options
	const request = (latest.get(owner) ?? 0) + 1

	latest.set(owner, request)

	const attempt = (left: number): void => {
		if (latest.get(owner) !== request) {
			return
		}

		const target = find() ?? (left > 0 ? undefined : fallback?.())

		if (target !== null && target !== undefined) {
			target.focus({ preventScroll })
		} else if (left > 0) {
			requestAnimationFrame(() => {
				attempt(left - 1)
			})
		}
	}

	attempt(framesLeft)
}
