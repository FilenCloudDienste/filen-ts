// Focus back on `owner`, the element that takes the show's keys, once the control that had it went away or was disabled:
// focus then falls on the body or the dialog around the show, whose keys are not the show's (a disabled button still has
// it here, the browser blurs it later). Focus anywhere else, as in a menu or a confirmation over the show, stays.
export function reclaimFocus(owner: HTMLElement | null): void {
	if (owner === null) return

	const active = owner.ownerDocument.activeElement
	const lost = active === null || (active !== owner && active.contains(owner)) || (owner.contains(active) && active.matches(":disabled"))

	if (lost) owner.focus({ preventScroll: true })
}
