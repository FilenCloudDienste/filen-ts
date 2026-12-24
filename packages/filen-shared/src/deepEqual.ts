// Structural equality of plain data (JSON values, undefined fields included). A part both sides share by reference is
// not walked.
export function deepEqual(a: unknown, b: unknown): boolean {
	if (a === b) {
		return true
	}

	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) {
		return false
	}

	const aRecord = a as Record<string, unknown>
	const bRecord = b as Record<string, unknown>
	const keys = Object.keys(aRecord)

	if (keys.length !== Object.keys(bRecord).length) {
		return false
	}

	for (const key of keys) {
		if (!Object.hasOwn(bRecord, key) || !deepEqual(aRecord[key], bRecord[key])) {
			return false
		}
	}

	return true
}
