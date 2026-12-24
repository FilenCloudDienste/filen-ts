import { BreakType, FieldCharType, Item, RevisionView, TRANSPARENT, type StoryPart } from "../model/index"

// What source items [first, last) of `part` read as in the final view, as rangeText reads the document (content
// kept as its bytes: a locked block); a ruby as its base text.
export function sourceText(part: StoryPart, first: number, last: number): string {
	let out = ""
	// From inside a paragraph, the next one starts a new line.
	let paragraphs = part.kinds[first] === Item.Paragraph || part.kinds[first] === Item.Table ? 0 : 1
	let depth = 0
	let code = 0
	const codes: number[] = []

	for (let item = first; item < last;) {
		const kind = part.kinds[item] ?? 0

		if (part.hidden(item, RevisionView.Final)) {
			item = part.end(item)

			continue
		}

		switch (kind) {
			case Item.FieldChar: {
				const type = part.fieldCharType(item)

				if (type === FieldCharType.Begin) {
					codes.push(code)
					code = ++depth
				} else if (type === FieldCharType.Separate) code = codes[codes.length - 1] ?? 0
				else if (type === FieldCharType.End && depth > 0) {
					depth--
					code = codes.pop() ?? 0
				}

				break
			}
			case Item.Text:
				if (code === 0) out += part.text(item)

				break
			case Item.Tab:
			case Item.PositionalTab:
				if (code === 0) out += "\t"

				break
			case Item.Break:
				if (code === 0 && part.breakType(item) === BreakType.TextWrapping) out += "\n"

				break
			case Item.CarriageReturn:
				if (code === 0) out += "\n"

				break
			case Item.NoBreakHyphen:
				if (code === 0) out += "‑"

				break
			case Item.Symbol: {
				const char = part.aux[item] ?? -1

				if (code === 0 && char > 0 && char <= 0x10ffff) out += String.fromCodePoint(char)

				break
			}
			case Item.Paragraph:
				if (paragraphs++ > 0) out += "\n"

				break
		}

		item =
			TRANSPARENT[kind] === 1 ||
			kind === Item.Paragraph ||
			kind === Item.Table ||
			kind === Item.Row ||
			kind === Item.Cell ||
			kind === Item.Ruby ||
			kind === Item.RubyBase
				? item + 1
				: part.end(item)
	}

	return out
}
