// Insert ▸ Icons: which icons a search lists, what each is called, and an icon's SVG as a workbook picture takes it.

// The most icons the picker draws at once: a search narrows the set.
export const MAX_LISTED_ICONS = 240

// The size an inserted icon's SVG gives itself (px): Excel inserts icons an inch square.
export const ICON_SIZE = 96

// "ArrowBigDown" as "Arrow big down".
export function iconLabel(name: string): string {
	const words = name
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/([A-Za-z])(\d)/g, "$1 $2")
		.toLowerCase()

	return words.charAt(0).toUpperCase() + words.slice(1)
}

// The icons whose name holds every word of the query (any case), in the set's order.
export function matchingIcons<T extends string>(names: readonly T[], query: string): T[] {
	const words = query
		.toLowerCase()
		.split(/\s+/)
		.filter(word => word !== "")

	if (words.length === 0) return [...names]

	return names.filter(name => {
		const label = iconLabel(name).toLowerCase()
		const compact = name.toLowerCase()

		return words.every(word => label.includes(word) || compact.includes(word))
	})
}

// A drawn icon as a standalone SVG: black strokes, its own namespace and size, no page classes.
export function iconSvg(drawn: SVGSVGElement): string {
	const copy = drawn.cloneNode(true) as SVGSVGElement

	copy.removeAttribute("class")
	copy.removeAttribute("aria-hidden")
	copy.setAttribute("xmlns", "http://www.w3.org/2000/svg")
	copy.setAttribute("width", String(ICON_SIZE))
	copy.setAttribute("height", String(ICON_SIZE))

	for (const element of [copy, ...copy.querySelectorAll("*")]) {
		for (const name of ["stroke", "fill"]) if (element.getAttribute(name) === "currentColor") element.setAttribute(name, "#000000")
	}

	return new XMLSerializer().serializeToString(copy)
}
