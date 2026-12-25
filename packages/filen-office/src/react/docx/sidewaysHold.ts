// What keeps a view where it is sideways: a press on it or a drag of a touch handle. The caret one leaves may be away
// from the pointer (at the end of a short line pressed beside it), and what it changes elsewhere.
export class SidewaysHold {
	private owner: object | undefined

	get held(): boolean {
		return this.owner !== undefined
	}

	// Until `owner` lets go; the last one to hold counts.
	hold(owner: object): void {
		this.owner = owner
	}

	// Held through the frame that follows, with what the release itself changed (a timer runs after all its callbacks).
	letGo(owner: object): void {
		requestAnimationFrame(() =>
			setTimeout(() => {
				if (this.owner === owner) this.owner = undefined
			}, 0)
		)
	}

	// While pointer `pointer`, pressed now, is down.
	press(pointer: number): void {
		const owner = {}
		// Anywhere, and first: objects follow their drags on the window, and may keep the event from going on.
		const release = (event: PointerEvent): void => {
			if (event.pointerId !== pointer) return

			window.removeEventListener("pointerup", release, true)
			window.removeEventListener("pointercancel", release, true)
			this.letGo(owner)
		}

		this.hold(owner)
		window.addEventListener("pointerup", release, true)
		window.addEventListener("pointercancel", release, true)
	}
}
