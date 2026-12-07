// At most `perWindow` lines per `windowMs`. The returned check answers whether a line may be written; the lines held
// back are counted and reported with `heldBack` once their window ends, by one timer that runs only while something is
// held back.
export function createLogCap(perWindow: number, windowMs: number, heldBack: (count: number) => void): (now: number) => boolean {
	let since = Number.NEGATIVE_INFINITY
	let used = 0
	let held = 0
	let flush: ReturnType<typeof setTimeout> | null = null

	function report(): void {
		flush = null

		if (held > 0) {
			heldBack(held)
			held = 0
		}
	}

	return now => {
		if (now - since >= windowMs) {
			since = now
			used = 0
		}

		if (used < perWindow) {
			used++

			return true
		}

		held++
		flush ??= setTimeout(report, Math.max(0, since + windowMs - now))

		return false
	}
}

// The head of an id for a log line: enough to match lines up, never a usable token.
export function logId(id: string): string {
	return id.slice(0, 8)
}

// The line a limiter writes for the lines it held back.
export function heldBackLine(what: string, count: number): string {
	return `${what}: +${String(count)} more held back`
}
