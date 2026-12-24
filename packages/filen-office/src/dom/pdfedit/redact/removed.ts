import type * as Mupdf from "mupdf"

const KEPT_KEYS: ReadonlySet<string> = new Set(["Type", "Subtype"])

// Empties an indirect dictionary the document no longer shows, all but its /Type and /Subtype. Whatever still refers to
// it (a structure tree's object reference, an object stream packed with dead objects) then carries nothing. The object
// itself stays a valid dictionary, and what it referred to is left alone: an appearance stream may be shared.
export function emptyRemoved(object: Mupdf.PDFObject): void {
	if (!object.isIndirect() || !object.isDictionary() || object.isStream()) return

	const keys: string[] = []

	object.forEach((_, key) => {
		if (typeof key === "string" && !KEPT_KEYS.has(key)) keys.push(key)
	})

	for (const key of keys) object.delete(key)
}
