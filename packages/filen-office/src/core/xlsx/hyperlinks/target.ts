const CELLS = "\\$?[A-Za-z]{1,3}\\$?\\d{1,7}(?::\\$?[A-Za-z]{1,3}\\$?\\d{1,7})?"
const AXES = "\\$?[A-Za-z]{1,3}:\\$?[A-Za-z]{1,3}|\\$?\\d{1,7}:\\$?\\d{1,7}"
// A defined name without a ".", which a file's name has.
const NAME = "(?:_xlnm\\.)?[\\p{L}_\\\\][\\p{L}\\p{N}_\\\\]*"
// Cells ("B4"), or cells, whole columns or rows or a name on a sheet ("Two!B4", "'My Sheet'!A1:B2", "Two!B:B",
// "Two!Rates"): no sheet name holds the characters an address has.
const REFERENCE = new RegExp(`^(?:${CELLS}|[^:\\\\/?*[\\]]+!(?:${CELLS}|${AXES}|${NAME}))$`, "u")
const WHOLE_AXES = new RegExp(`^(?:${AXES})$`)

// The place in the workbook a link names: its location, or where it has none the "#" target of its relationship, as some
// writers give it. Undefined for neither.
export function placeOf(target: string | undefined, location: string | null | undefined): string | undefined {
	return location ?? (target?.startsWith("#") === true ? target.slice(1) : undefined)
}

// Whether a link's relationship goes somewhere else than the workbook, the link's location then being a fragment of its
// target. It does not where the relationship is missing, its target is a "#" of its own, or the target is a
// reference: some writers give a link inside the workbook a relationship with the location's text, which stays as written
// when an edit moves the location. Nor does one that repeats the location ("Rates" and "Rates"), unless that is an
// address.
export function leavesWorkbook(target: string | undefined, location: string): target is string {
	if (target === undefined || target === "" || target.startsWith("#") || REFERENCE.test(target)) return false

	return target !== location.replace(/^#/, "") || (/[:/\\]/.test(target) && !WHOLE_AXES.test(target))
}
