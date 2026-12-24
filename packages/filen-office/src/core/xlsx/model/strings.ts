import { escapeAttribute } from "../../xml/index"
import type { XlsxSheetStrings } from "./types"

// A sheet's own strings (inline strings, formula string results, errors, dates as written), each once.
export class SheetStrings implements XlsxSheetStrings {
	private readonly list: string[] = []
	private readonly index = new Map<string, number>()
	private chars = 0

	get length(): number {
		return this.list.length
	}

	text(index: number): string {
		return this.list[index] ?? ""
	}

	intern(text: string): number {
		let index = this.index.get(text)

		if (index === undefined) {
			index = this.list.length
			this.list.push(text)
			this.index.set(text, index)
			this.chars += text.length
		}

		return index
	}

	estimateBytes(): number {
		return this.chars * 2 + this.list.length * 48
	}
}

// Text as Excel shows it: the ST_Xstring escapes _xHHHH_ (ECMA-376 Part 1 §22.9.2.19) decoded; "_x005F_" escapes
// the underscore of a literal "_xHHHH_". Stored text keeps the escapes as written.
export function decodeXstring(text: string): string {
	if (text.indexOf("_x") < 0) return text

	return text.replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
}

// Text from the user as the model keeps it (ST_Xstring, ECMA-376 Part 1 §22.9.2.19): a control character XML
// cannot hold (but tab, line feed and carriage return), U+FFFE, U+FFFF and a lone surrogate as _xHHHH_, and a
// literal "_xHHHH_" with its underscore escaped, so it reads back as typed.
export function encodeXstring(text: string): string {
	let out = ""
	let from = 0

	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i)
		let escape = false

		if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0xfffe || code === 0xffff) {
			escape = true
		} else if (code >= 0xd800 && code <= 0xdbff) {
			const next = text.charCodeAt(i + 1)

			if (next >= 0xdc00 && next <= 0xdfff) {
				i++

				continue
			}

			escape = true
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			escape = true
		} else if (code === 0x5f && /^_x[0-9A-Fa-f]{4}_/.test(text.slice(i, i + 7))) {
			out += `${text.slice(from, i)}_x005F_`
			from = i + 1

			continue
		}

		if (escape) {
			out += `${text.slice(from, i)}_x${code.toString(16).toUpperCase().padStart(4, "0")}_`
			from = i + 1
		}
	}

	return from === 0 ? text : out + text.slice(from)
}

// Text as the value of an ST_Xstring attribute, decodeXstring's inverse: a line break as Excel writes it, _x000a_.
export function xstringAttribute(text: string): string {
	return escapeAttribute(encodeXstring(text).replace(/\n/g, "_x000a_"))
}
