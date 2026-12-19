// An xf record's apply* attributes as written, with quotePrefix and pivotButton (§18.8.45): bits of XlsxXf flags.
export const XfApply = {
	NUMBER_FORMAT: 1 << 0,
	FONT: 1 << 1,
	FILL: 1 << 2,
	BORDER: 1 << 3,
	ALIGNMENT: 1 << 4,
	PROTECTION: 1 << 5,
	QUOTE_PREFIX: 1 << 6,
	PIVOT_BUTTON: 1 << 7
} as const

// The six parts a format is made of (every apply* bit). In a cellStyleXfs record a set bit is a part the cell style
// includes, as Excel reads an absent apply* attribute there.
export const XF_APPLY_PARTS = XfApply.NUMBER_FORMAT | XfApply.FONT | XfApply.FILL | XfApply.BORDER | XfApply.ALIGNMENT | XfApply.PROTECTION
