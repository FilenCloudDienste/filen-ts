// Property names of a declaration list as CSS reads it: a line break ends a string (a bad string), so the
// next ";" outside a string starts a new declaration.
export function cssProperties(css: string): string[] {
	const names: string[] = []
	let quote = ""
	let start = 0

	for (let at = 0; at <= css.length; at++) {
		const char = css[at] ?? ";"

		if (quote !== "") {
			if (char === "\\") at++
			else if (char === quote || char === "\n" || char === "\r" || char === "\f") quote = ""
		} else if (char === '"' || char === "'") {
			quote = char
		} else if (char === ";") {
			const name = css.slice(start, at).split(":")[0]?.trim() ?? ""

			if (name !== "") names.push(name)

			start = at + 1
		}
	}

	return names
}
