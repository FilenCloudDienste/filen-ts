// Whether nothing holds focus: the element that had it was just removed, which leaves it on the body. Read it in the
// effect of the commit that removed the element: the dialog around the view takes lost focus right after.
export function focusLost(): boolean {
	return document.activeElement === null || document.activeElement === document.body
}
