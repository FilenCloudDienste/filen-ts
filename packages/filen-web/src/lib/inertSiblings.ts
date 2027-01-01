// Makes everything beside `kept` in its parent inert, what is added there later included, until released: no focus, no
// clicks and no keys reach it. Only what this set inert is restored.
export function inertSiblings(kept: Element): () => void {
	const parent = kept.parentElement

	if (parent === null) {
		return () => undefined
	}

	const made: Element[] = []
	const block = (element: Element): void => {
		if (element !== kept && !element.hasAttribute("inert")) {
			element.setAttribute("inert", "")
			made.push(element)
		}
	}

	for (const child of parent.children) {
		block(child)
	}

	const observer = new MutationObserver(records => {
		for (const record of records) {
			for (const node of record.addedNodes) {
				if (node instanceof Element) {
					block(node)
				}
			}
		}
	})

	observer.observe(parent, { childList: true })

	return () => {
		observer.disconnect()

		for (const element of made) {
			element.removeAttribute("inert")
		}
	}
}
