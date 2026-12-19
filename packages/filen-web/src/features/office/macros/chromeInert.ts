// The editor's chrome made inert for a macro run (the run controller's setChromeInert): every child of the editor's
// root but the run overlay (and a layer that holds it, marked data-macro-run-host: a slide show over the editor) takes
// no focus, clicks or keys, so the ribbon's capture-phase KeyTips (which open only over a ribbon outside an inert
// subtree) and its buttons run nothing while the macro runs. Set at the run's start, before the overlay renders; only
// what this set is restored.

const made = new WeakMap<HTMLElement, Element[]>()

const OVERLAY = "[data-slot='macro-run-overlay'], [data-macro-run-host]"

export function setMacroChromeInert(root: HTMLElement | null, inert: boolean): void {
	if (root === null) {
		return
	}

	if (!inert) {
		for (const element of made.get(root) ?? []) {
			element.removeAttribute("inert")
		}

		made.delete(root)

		return
	}

	const set = made.get(root) ?? []

	for (const child of root.children) {
		if (!child.matches(OVERLAY) && !child.hasAttribute("inert")) {
			child.setAttribute("inert", "")
			set.push(child)
		}
	}

	made.set(root, set)
}
