import type { PDFDocument, PDFObject } from "mupdf"
import { deref, MAX_DEPTH, numOf, shallowCopy } from "./objects"

// Copies of values inside one document that can be changed without touching the original. MuPDF changes an annotation's
// direct dictionaries (/BS, /MK) and its appearance streams in place, so a copied annotation shares neither.

// `value` with own copies of its direct arrays and dictionaries, all the way down; indirect references are shared.
export function copyDirect(doc: PDFDocument, value: PDFObject, depth = 0): PDFObject {
	if (value.isIndirect() || depth > MAX_DEPTH) return value

	if (value.isArray()) {
		const copy = doc.newArray()

		value.forEach(entry => {
			copy.push(copyDirect(doc, entry, depth + 1))
		})

		return copy
	}

	if (value.isDictionary()) {
		const copy = doc.newDictionary()

		value.forEach((entry, key) => {
			if (typeof key === "string") copy.put(key, copyDirect(doc, entry, depth + 1))
		})

		return copy
	}

	return value
}

// A copy of an appearance stream (its data as stored, filters kept), made once per stream in `streams`.
function copyStream(doc: PDFDocument, stream: PDFObject, streams: Map<number, PDFObject>): PDFObject {
	const num = numOf(stream)
	const known = num === null ? undefined : streams.get(num)

	if (known !== undefined) return known

	const data = stream.readRawStream()

	try {
		const copy = doc.addRawStream(data, copyDirect(doc, shallowCopy(doc, stream, new Set(["Length"]))))

		if (num !== null) streams.set(num, copy)

		return copy
	} finally {
		data.destroy()
	}
}

// An /AP dictionary with copies of its appearance streams, those of its state dictionaries included.
function copyAppearances(doc: PDFDocument, value: PDFObject, streams: Map<number, PDFObject>, depth = 0): PDFObject {
	const dict = deref(value)

	if (!dict.isDictionary() || depth > 1) return copyDirect(doc, value)

	const copy = doc.newDictionary()

	// A stream is one only through its reference (MuPDF keeps the data in the xref entry, not the dictionary).
	dict.forEach((entry, key) => {
		if (typeof key === "string")
			copy.put(key, entry.isStream() ? copyStream(doc, entry, streams) : copyAppearances(doc, entry, streams, depth + 1))
	})

	return copy
}

// A copy of annotation `source` without the keys in `skip`: an edit of either leaves the other as it is. `streams`: the
// appearance streams copied so far by object number (annotations of a page sharing one share its copy too).
export function copyAnnotation(doc: PDFDocument, source: PDFObject, skip: ReadonlySet<string>, streams: Map<number, PDFObject>): PDFObject {
	const copy = doc.newDictionary()

	source.forEach((value, key) => {
		if (typeof key !== "string" || skip.has(key)) return

		copy.put(key, key === "AP" ? copyAppearances(doc, value, streams) : copyDirect(doc, key === "BS" ? deref(value) : value))
	})

	return copy
}
