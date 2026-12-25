import { XlsxReadError } from "../read/errors"
import { BANG, bytesAre, LT, nameEnd, Scanner, SLASH } from "../read/scan"

// Excel writes a line break in the text of a legacy drawing's shape as HTML's "<br>", which nothing closes: the part is
// then not XML. Each such break of a VML part closed ("<br/>"); the same array when there is none.
export function closeBreaks(bytes: Uint8Array): Uint8Array {
	const scanner = new Scanner(bytes, "")
	// The ">" of each break nothing closes.
	const open: number[] = []

	try {
		for (let at = bytes.indexOf(LT); at >= 0; at = bytes.indexOf(LT, at)) {
			if (bytes[at + 1] === BANG) {
				at = scanner.markupEnd(at)
			} else if (isBreak(bytes, at + 1)) {
				at = scanner.tagEnd(at)

				if (!scanner.selfClosing && !closed(bytes, at)) open.push(at - 1)
			} else {
				at++
			}
		}
	} catch (error) {
		// Markup that never ends: the parser says where.
		if (error instanceof XlsxReadError) return bytes

		throw error
	}

	if (open.length === 0) return bytes

	const out = new Uint8Array(bytes.length + open.length)
	let from = 0

	open.forEach((end, k) => {
		out.set(bytes.subarray(from, end), from + k)
		out[end + k] = SLASH
		from = end
	})
	out.set(bytes.subarray(from), from + open.length)

	return out
}

function isBreak(bytes: Uint8Array, name: number): boolean {
	return bytes[name] === 98 && bytesAre(bytes, name, nameEnd(bytes, name), "br")
}

// Whether the next tag from `at` on is "</br>".
function closed(bytes: Uint8Array, at: number): boolean {
	const next = bytes.indexOf(LT, at)

	return next >= 0 && bytes[next + 1] === SLASH && isBreak(bytes, next + 2)
}
