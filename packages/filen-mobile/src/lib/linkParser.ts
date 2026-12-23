import { LINK_START_REGEX, LINK_TAIL_REGEX, TRAILING_PUNCT, PRIVATE_HOST } from "@/constants"

function countChar(s: string, char: string): number {
	let count = 0

	for (let i = s.indexOf(char); i !== -1; i = s.indexOf(char, i + 1)) {
		count++
	}

	return count
}

export function trimUnbalanced(s: string, open: string, close: string): string {
	if (!s.endsWith(close)) {
		return s
	}

	let end = s.length
	let unbalanced = countChar(s, close) - countChar(s, open)

	while (unbalanced > 0 && s[end - 1] === close) {
		end--
		unbalanced--
	}

	return s.slice(0, end)
}

function trimTrailingPunct(s: string): string {
	let end = s.length

	while (end > 0 && TRAILING_PUNCT.includes(s.charAt(end - 1))) {
		end--
	}

	return s.slice(0, end)
}

function isLetter(code: number): boolean {
	const lower = code | 0x20

	return lower >= 0x61 && lower <= 0x7a
}

function isLabelChar(code: number): boolean {
	return isLetter(code) || (code >= 0x30 && code <= 0x39) || code === 0x2d
}

// Reads the dotted labels from `start` once. `hostEnd` is the end of the last top-level domain (two or more letters)
// with at least two labels before it, or -1; `scannedEnd` is where the labels stop.
function scanBareHost(text: string, start: number): { hostEnd: number; scannedEnd: number } {
	let hostEnd = -1
	let labels = 1
	let pos = start

	for (;;) {
		while (isLabelChar(text.charCodeAt(pos))) {
			pos++
		}

		if (text[pos] !== "." || !isLabelChar(text.charCodeAt(pos + 1))) {
			return { hostEnd, scannedEnd: pos }
		}

		pos++
		labels++

		const labelStart = pos

		while (isLetter(text.charCodeAt(pos))) {
			pos++
		}

		if (labels > 2 && pos - labelStart >= 2) {
			hostEnd = pos
		}
	}
}

export type ParsedLink = {
	url: string
	start: number
	end: number
}

export function extractLinks(text: string): ParsedLink[] {
	const links: ParsedLink[] = []
	// Up to here no later label can start a bare host: the first one read the same labels and decided for all.
	let scannedEnd = 0

	LINK_START_REGEX.lastIndex = 0

	for (let match = LINK_START_REGEX.exec(text); match; match = LINK_START_REGEX.exec(text)) {
		const start = match.index
		let raw = match[1]

		if (raw === undefined) {
			if (start < scannedEnd) {
				continue
			}

			const host = scanBareHost(text, start)

			scannedEnd = host.scannedEnd

			if (host.hostEnd === -1) {
				continue
			}

			let end = host.hostEnd

			if (text[end] === "/") {
				LINK_TAIL_REGEX.lastIndex = end
				LINK_TAIL_REGEX.test(text)

				end = LINK_TAIL_REGEX.lastIndex
			}

			LINK_START_REGEX.lastIndex = end

			raw = text.slice(start, end)
		}

		raw = trimTrailingPunct(raw)
		raw = trimUnbalanced(raw, "(", ")")
		raw = trimUnbalanced(raw, "[", "]")
		raw = trimUnbalanced(raw, "{", "}")

		if (raw.length < 4) {
			continue
		}

		const url = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`

		links.push({
			url,
			start,
			end: start + raw.length
		})
	}

	return links
}

export function safeParseUrl(raw: string): URL | null {
	try {
		const u = new URL(raw.trim())

		if (u.protocol !== "https:") {
			return null
		}

		if (u.username || u.password) {
			return null
		}

		const hostname = u.hostname.replace(/^\[|\]$/g, "")

		if (PRIVATE_HOST.some(p => p.test(hostname))) {
			return null
		}

		return u
	} catch {
		return null
	}
}
