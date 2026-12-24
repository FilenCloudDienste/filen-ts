// OpenType layout tables for the PDF font tests: a GSUB or GPOS built of given lookups, put into a real font.

// A GSUB (or GPOS) whose `feature` (DFLT and latn) runs the given lookups in order, each [type, its one subtable's
// bytes, its lookup flag].
export function gsubTable(
	lookups: readonly (readonly [number, (lookupIndex: number) => number[], number?])[],
	feature = "ccmp"
): Uint8Array {
	const out: number[] = []
	const u16 = (...values: number[]): void => {
		for (const value of values) out.push((value >>> 8) & 0xff, value & 0xff)
	}
	const set = (offset: number, value: number): void => {
		out[offset] = (value >>> 8) & 0xff
		out[offset + 1] = value & 0xff
	}
	const tag = (value: string): void => {
		for (let k = 0; k < 4; k++) out.push(value.charCodeAt(k))
	}

	u16(1, 0, 0, 0, 0)
	set(4, out.length)
	u16(2)
	tag("DFLT")
	u16(14)
	tag("latn")
	u16(14)
	u16(4, 0)
	u16(0, 0xffff, 1, 0)
	set(6, out.length)
	u16(1)
	tag(feature)
	u16(8)
	u16(0, lookups.length, ...lookups.map((_, k) => k))
	set(8, out.length)

	const lookupList = out.length

	u16(lookups.length, ...lookups.map(() => 0))
	lookups.forEach(([type, subtable, flag = 0], k) => {
		set(lookupList + 2 + k * 2, out.length - lookupList)
		u16(type, flag, 1, 8)
		out.push(...subtable(k))
	})

	return Uint8Array.from(out)
}

export function words(...values: number[]): number[] {
	return values.flatMap(value => [(value >>> 8) & 0xff, value & 0xff])
}

// MultipleSubst format 1: `glyph` becomes `count` times `by` (itself).
export function multiply(glyph: number, count: number, by = glyph): () => number[] {
	return () => words(1, 8, 1, 14, 1, 1, glyph, count, ...new Array<number>(count).fill(by))
}

// SequenceContext format 3 matching `glyph`, running the given lookup `records` times at it (itself: recursion).
export function recurse(glyph: number, records: number): (self: number) => number[] {
	return self => words(3, 1, records, 6 + 2 + records * 4, ...new Array<number>(records).fill(0).flatMap(() => [0, self]), 1, 1, glyph)
}

// SingleSubst format 2 of one glyph.
export function substitute(glyph: number, by: number): () => number[] {
	return () => words(2, 8, 1, by, 1, 1, glyph)
}

// LigatureSubst format 1 of one ligature.
export function ligate(components: readonly number[], ligature: number): () => number[] {
	return () => words(1, 8, 1, 14, 1, 1, components[0] ?? 0, 1, 4, ligature, components.length, ...components.slice(1))
}

// GDEF 1.0 with only a GlyphClassDef: the class of each listed glyph.
export function gdefTable(classes: readonly (readonly [glyph: number, glyphClass: number])[]): Uint8Array {
	const ranges = [...classes].sort(([a], [b]) => a - b).flatMap(([glyph, glyphClass]) => [glyph, glyph, glyphClass])

	return Uint8Array.from(words(1, 0, 12, 0, 0, 0, 2, classes.length, ...ranges))
}

// MarkBasePos (one anchor) or MarkLigPos (an anchor per component) format 1 of one mark and one base glyph. The mark's
// anchor is its origin, so it is drawn at the anchor it attaches to.
export function attachMark(
	type: 4 | 5,
	mark: number,
	base: number,
	anchors: readonly (readonly [x: number, y: number])[]
): readonly [number, () => number[]] {
	const markArray = [1, 0, 6, 1, 0, 0]
	const offsets = anchors.map((_, k) => 2 + anchors.length * 2 + k * 6)
	const attach = [anchors.length, ...offsets, ...anchors.flatMap(([x, y]) => [1, x, y])]

	return [
		type,
		() =>
			words(
				1,
				12,
				18,
				1,
				24,
				24 + markArray.length * 2,
				1,
				1,
				mark,
				1,
				1,
				base,
				...markArray,
				...(type === 5 ? [1, 4] : []),
				...attach
			)
	]
}

export function directoryRecord(bytes: Uint8Array, tag: string): number {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

	for (let t = 0; t < view.getUint16(4); t++) {
		const record = 12 + t * 16

		if (String.fromCharCode(...bytes.subarray(record, record + 4)) === tag) return record
	}

	throw new Error(`No ${tag}`)
}

// A font with its `tag` table replaced (the new table appended, its directory record pointed at it).
export function withTable(font: Uint8Array, tag: string, table: Uint8Array): Uint8Array {
	const start = (font.length + 3) & ~3
	const out = new Uint8Array(start + table.length)

	out.set(font)
	out.set(table, start)

	const view = new DataView(out.buffer)
	const record = directoryRecord(out, tag)

	view.setUint32(record + 8, start)
	view.setUint32(record + 12, table.length)

	return out
}
