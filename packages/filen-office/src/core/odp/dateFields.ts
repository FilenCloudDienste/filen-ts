import { dataStyleMarkup } from "../convert/text/odtFields"
import type { OdfDataStyle } from "../odf/index"
import { own } from "../tables"

// The date and time field types (ST_TextField "datetime1" to "datetime13", presentation/text/fields.ts) as the data styles
// ODF fields name (ODF 1.3 Part 3 §16.29.11 number:date-style, §16.29.19 number:time-style).

const DATE_ITEMS: ReadonlySet<string> = new Set(["number:day", "number:day-of-week", "number:month", "number:year"])

// The type nearest what a text:date or text:time (`element`) shows through its data style: its own numeric short form
// (datetime1, datetime10) where the style is absent, the language's own, or numeric too.
export function dateFieldType(element: "text:date" | "text:time", style: OdfDataStyle | undefined): string {
	const plain = element === "text:time" ? "datetime10" : "datetime1"

	if (style === undefined || (style.kind !== "date" && style.kind !== "time")) return plain
	if (style.attributes.get("number:format-source") === "language") return plain

	const names = style.parts.map(part => part.name)
	const seconds = names.includes("number:seconds")

	if (names.includes("number:hours")) {
		if (names.some(name => DATE_ITEMS.has(name))) return seconds ? "datetime9" : "datetime8"
		if (names.includes("number:am-pm")) return seconds ? "datetime13" : "datetime12"

		return seconds ? "datetime11" : "datetime10"
	}

	const at = names.indexOf("number:month")
	const month = style.parts[at]?.attributes

	if (month?.get("number:textual") !== "true") return plain
	if (names.includes("number:day-of-week")) return "datetime2"

	const long = month.get("number:style") === "long"
	const day = names.indexOf("number:day")

	if (day < 0) return long ? "datetime6" : "datetime7"
	if (!long) return "datetime5"

	return day < at ? "datetime3" : "datetime4"
}

// Each type's form as a date-time picture. LibreOffice Impress keeps a field's format only where its data style is part
// for part one of its own (measured, 25.8: any other shows as its short date or time), whose order it takes from the
// field's language: those are used where one reads back as the type.
const PICTURES: Readonly<Record<string, string>> = {
	datetime1: "dd.MM.yyyy",
	datetime2: "dddd, d. MMMM yyyy",
	datetime3: "d. MMMM yyyy",
	datetime4: "MMMM d, yyyy",
	datetime5: "d. MMM yyyy",
	datetime6: "MMMM yy",
	datetime7: "MMM yy",
	datetime8: "M/d/yyyy h:mm AM/PM",
	datetime9: "M/d/yyyy h:mm:ss AM/PM",
	datetime10: "H:m",
	datetime11: "H:m:s",
	datetime12: "h:mAM/PM",
	datetime13: "h:m:sAM/PM"
}

// The data style of a field of `type`, by the name it is given; undefined for a type without a format of its own.
export function dateFieldStyle(type: string): ((name: string) => string) | undefined {
	const picture = own(PICTURES, type)

	return picture === undefined
		? undefined
		: name => dataStyleMarkup(name, picture, /^datetime1[0-3]$/u.test(type) ? "time" : "date") ?? ""
}
