export interface ByteRange {
	start: number
	end: number
	// `bytes=N-`: the client asked for everything from N on, so a shorter answer is still a valid one.
	openEnded: boolean
	// `bytes=-N`: the last N bytes, which the client wants whole (a trailing index).
	suffix: boolean
}

// Parse a single-range `bytes=` header against the known total; null = unsatisfiable/absent. A last-byte-pos
// past the end is clamped to the last byte (RFC 9110 §14.1.2), as is a suffix longer than the file: only a
// first-byte-pos at or past the end is unsatisfiable.
export function parseRange(header: string, total: number): ByteRange | null {
	const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
	if (match === null) {
		return null
	}
	const startStr = match[1] ?? ""
	const endStr = match[2] ?? ""
	if (startStr === "" && endStr === "") {
		return null
	}
	let start: number
	let end: number
	if (startStr === "") {
		const suffix = Number(endStr)
		if (suffix <= 0) {
			return null
		}
		start = Math.max(0, total - suffix)
		end = total - 1
	} else {
		start = Number(startStr)
		end = endStr === "" ? total - 1 : Math.min(Number(endStr), total - 1)
	}
	if (!Number.isFinite(start) || start >= total || end < start) {
		return null
	}
	return { start, end, openEnded: startStr !== "" && endStr === "", suffix: startStr === "" }
}

// Whether a Range header is one well-formed single byte range (RFC 9110 §14.1.2): `bytes=<first>-[<last>]` with
// first ≤ last, or `bytes=-<n>`, the unit matched case-insensitively (§14.1). Anything else (multi-range, `bytes=-`,
// `bytes=5-3`, other units) is ignored by a server, which then answers 200 with the whole representation.
// Satisfiability is parseRange's job; parseRange matches the unit in lowercase only.
export function isSingleRangeSyntax(header: string): boolean {
	const match = /^bytes=(\d+-\d*|-\d+)$/i.exec(header.trim())

	if (match === null) {
		return false
	}

	const [first, last] = (match[1] ?? "").split("-")

	return first === "" || last === "" || Number(first) <= Number(last)
}
