import { generalSwitches, hasSwitch, parseFieldCode, switchOf, type FieldCode } from "../../docx/fields/code"
import { escapeAttribute, escapeText } from "../../xml/index"

// WordprocessingML fields (ECMA-376 Part 1 §17.16.5) as the OpenDocument text fields that mean the same (ODF 1.3 Part 3
// §7): a caption number as a sequence, a cross-reference as a bookmark reference, a date or time with its picture as a
// data style, document statistics and properties as their own fields. Each keeps the result Word showed as its content.
// A field whose switches ODF has no form for stays its shown text (the converter counts it).

// What written fields need from the rest of the package: the sequences they count (text:sequence-decls), data styles
// for date-time pictures (their style names), and which metadata properties meta.xml holds (by element name).
export interface OdfFieldSink {
	sequence(name: string): void
	dataStyle(picture: string, kind: "date" | "time"): string
	holds(property: string): boolean
}

type Kind = "date" | "time"

// Fields the package's metadata holds (Part 3 §7.5), by Word's field type and DOCPROPERTY's built-in names.
const METADATA: Readonly<Record<string, string>> = {
	AUTHOR: "text:initial-creator",
	LASTSAVEDBY: "text:creator",
	TITLE: "text:title",
	SUBJECT: "text:subject",
	KEYWORDS: "text:keywords",
	COMMENTS: "text:description",
	USERNAME: "text:author-name"
}

const DOCUMENT_PROPERTIES: Readonly<Record<string, string>> = {
	title: "text:title",
	subject: "text:subject",
	author: "text:initial-creator",
	keywords: "text:keywords",
	comments: "text:description",
	lastsavedby: "text:creator"
}

// The meta.xml properties (Part 3 §4.3) a metadata field needs to show its value (LibreOffice shows who last saved
// only beside when). A field whose properties the package does not hold, and text:author-name (the user's name where
// the file is opened), is fixed (Part 3 §19.817) to keep the result Word showed.
const PROPERTIES: Readonly<Record<string, readonly string[]>> = {
	"text:initial-creator": ["meta:initial-creator"],
	"text:creator": ["dc:creator", "dc:date"],
	"text:title": ["dc:title"],
	"text:subject": ["dc:subject"],
	"text:keywords": ["meta:keyword"],
	"text:description": ["dc:description"],
	"text:creation-date": ["meta:creation-date"],
	"text:modification-date": ["dc:date"],
	"text:print-date": ["meta:print-date"]
}

const DATES: Readonly<Record<string, { readonly element: string; readonly kind: Kind }>> = {
	DATE: { element: "text:date", kind: "date" },
	TIME: { element: "text:time", kind: "time" },
	CREATEDATE: { element: "text:creation-date", kind: "date" },
	SAVEDATE: { element: "text:modification-date", kind: "date" },
	PRINTDATE: { element: "text:print-date", kind: "date" }
}

// NUMCHARS counts characters without spaces, which no ODF statistic field does (text:character-count counts them).
const STATISTICS: Readonly<Record<string, string>> = {
	NUMWORDS: "text:word-count"
}

// SEQ's \* number formats (§17.16.4.3) as style:num-format.
const SEQUENCE_FORMATS: Readonly<Record<string, string>> = {
	ARABIC: "1",
	ALPHABETIC: "A",
	alphabetic: "a",
	ROMAN: "I",
	roman: "i"
}

// \* switches that only say how the result is formatted, which the field's own run formatting already shows.
const FORMATTING = new Set(["MERGEFORMAT", "CHARFORMAT"])

// A sequence (an SEQ identifier) as text:formula names it: letters, combining marks, digits and underscores (Word's identifiers).
const SEQUENCE_NAME = /^[\p{L}_][\p{L}\p{M}\p{N}_]*$/u

function onlyFormatting(code: FieldCode, allowed: ReadonlySet<string> = FORMATTING): boolean {
	return generalSwitches(code).every(name => allowed.has(name.toUpperCase()))
}

// Whether every switch is one of `names` (letters in either case; \* as onlyFormatting reads it).
function switchesWithin(code: FieldCode, names: string): boolean {
	return code.switches.every(item => item.name === "*" || names.includes(item.name.toLowerCase()))
}

// A sequence field (§17.16.5.60 SEQ): its identifier and number format; undefined for what ODF cannot count the same.
function sequenceOf(code: FieldCode): { readonly name: string; readonly format: string; readonly repeat: boolean } | undefined {
	const name = code.args[0]

	// \h hides it, \r resets it, \s numbers per heading level, a bookmark repeats the number there: none has a
	// text:sequence form here.
	if (name === undefined || code.args.length > 1 || !SEQUENCE_NAME.test(name) || !switchesWithin(code, "c")) return undefined

	let format = "1"

	for (const value of generalSwitches(code)) {
		const known = SEQUENCE_FORMATS[value]

		if (known !== undefined) format = known
		else if (!FORMATTING.has(value.toUpperCase())) return undefined
	}

	return { name, format, repeat: hasSwitch(code, "c") }
}

// text:reference-format for REF's and PAGEREF's switches (§17.16.5.52, §17.16.5.46; Part 3 §19.871).
function referenceFormat(code: FieldCode): string | undefined {
	const page = code.type === "PAGEREF"
	// \h makes the result a link to the bookmark, which a text:bookmark-ref is in LibreOffice: nothing to write.
	const own = code.switches.filter(item => item.name !== "*" && item.name.toLowerCase() !== "h").map(item => item.name.toLowerCase())

	if (own.length === 0) return page ? "page" : "text"
	if (own.length > 1) return undefined

	switch (own[0]) {
		case "p":
			return "direction"
		case "n":
			return page ? undefined : "number-no-superior"
		case "r":
			return page ? undefined : "number"
		case "w":
			return page ? undefined : "number-all-superior"
		default:
			return undefined
	}
}

function dateKind(code: FieldCode): Kind | undefined {
	return DATES[code.type]?.kind
}

// Whether `instruction` is a field written here as an ODF field (TOC aside: a table of contents is a block).
export function odfFieldKept(instruction: string): boolean {
	const code = parseFieldCode(instruction.trim())

	if (code.type === "SEQ") return sequenceOf(code) !== undefined

	if (code.type === "REF" || code.type === "PAGEREF")
		return code.args.length === 1 && onlyFormatting(code) && referenceFormat(code) !== undefined

	const kind = dateKind(code)

	if (kind !== undefined) {
		// \h and \s (Hijri, Saka) and \l (the last format used) have no data style form.
		if (code.args.length > 0 || !switchesWithin(code, "@") || !onlyFormatting(code)) return false

		const picture = switchOf(code, "@")?.arg

		return picture === undefined || pictureParts(picture, kind) !== undefined
	}

	if (STATISTICS[code.type] !== undefined)
		return code.args.length === 0 && code.switches.every(item => item.name === "*") && onlyFormatting(code)

	if (METADATA[code.type] !== undefined)
		return code.args.length === 0 && code.switches.every(item => item.name === "*") && onlyFormatting(code)

	// TEMPLATE stays its shown text: the written package names no template.
	if (code.type === "FILENAME") return code.args.length === 0 && switchesWithin(code, "p") && onlyFormatting(code)

	if (code.type === "DOCPROPERTY")
		return (
			code.args.length === 1 &&
			DOCUMENT_PROPERTIES[(code.args[0] ?? "").toLowerCase()] !== undefined &&
			code.switches.every(item => item.name === "*") &&
			onlyFormatting(code)
		)

	return false
}

// The ODF field `instruction` is (one odfFieldKept accepts), holding `shown` (the result Word showed) as its text.
export function odfFieldMarkup(instruction: string, shown: string, sink: OdfFieldSink): string | undefined {
	if (!odfFieldKept(instruction)) return undefined

	const code = parseFieldCode(instruction.trim())
	const text = escapeText(shown)

	if (code.type === "SEQ") {
		const sequence = sequenceOf(code)

		if (sequence === undefined) return undefined

		sink.sequence(sequence.name)

		const formula = `ooow:${sequence.name}${sequence.repeat ? "" : "+1"}`

		return `<text:sequence text:name="${escapeAttribute(sequence.name)}" text:formula="${escapeAttribute(formula)}" style:num-format="${sequence.format}">${text}</text:sequence>`
	}

	if (code.type === "REF" || code.type === "PAGEREF") {
		const format = referenceFormat(code)

		return `<text:bookmark-ref text:reference-format="${format ?? "text"}" text:ref-name="${escapeAttribute(code.args[0] ?? "")}">${text}</text:bookmark-ref>`
	}

	const date = DATES[code.type]

	if (date !== undefined) {
		const picture = switchOf(code, "@")?.arg
		const style = picture === undefined ? undefined : sink.dataStyle(picture, date.kind)

		return `<${date.element}${fixed(date.element, sink)}${style === undefined ? "" : ` style:data-style-name="${escapeAttribute(style)}"`}>${text}</${date.element}>`
	}

	const statistic = STATISTICS[code.type]

	if (statistic !== undefined) return `<${statistic} style:num-format="1">${text}</${statistic}>`

	const metadata =
		METADATA[code.type] ?? (code.type === "DOCPROPERTY" ? DOCUMENT_PROPERTIES[(code.args[0] ?? "").toLowerCase()] : undefined)

	if (metadata !== undefined) return `<${metadata}${fixed(metadata, sink)}>${text}</${metadata}>`

	return `<text:file-name text:display="${hasSwitch(code, "p") ? "full" : "name-and-extension"}">${text}</text:file-name>`
}

// text:fixed for a field showing metadata the package does not hold (text:date and text:time show the clock: never).
function fixed(element: string, sink: OdfFieldSink): string {
	if (element === "text:date" || element === "text:time") return ""

	const properties = PROPERTIES[element]

	return properties !== undefined && properties.every(property => sink.holds(property)) ? "" : ' text:fixed="true"'
}

// ---- date-time pictures (§17.16.4.1) as data styles (Part 3 §16.29.11 number:date-style, §16.29.19 number:time-style)

type PicturePart =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "element"; readonly markup: string; readonly date: boolean }

const AM_PM = /^(?:am\/pm|a\/p)/iu

// A data style holds no two number:text in a row (Part 3 §16.29.11, §16.29.19): adjacent literals join into one.
function pushText(parts: PicturePart[], text: string): void {
	const last = parts.at(-1)

	if (last?.kind === "text") parts[parts.length - 1] = { kind: "text", text: last.text + text }
	else parts.push({ kind: "text", text })
}

// A picture's items as data style elements; undefined for an item none expresses (an era, a calendar's year...), a
// date item in a time-only field, or a picture of literals only.
export function pictureParts(picture: string, kind: Kind): readonly PicturePart[] | undefined {
	const parts: PicturePart[] = []
	let twelve = false

	for (let at = 0; at < picture.length;) {
		const char = picture[at] ?? ""

		if (char === "'") {
			const end = picture.indexOf("'", at + 1)
			const literal = end < 0 ? picture.slice(at + 1) : picture.slice(at + 1, end)

			pushText(parts, literal === "" ? "'" : literal)
			at = end < 0 ? picture.length : end + 1

			continue
		}

		const ampm = AM_PM.exec(picture.slice(at))

		if (ampm !== null) {
			parts.push({ kind: "element", markup: "<number:am-pm/>", date: false })
			twelve = true
			at += ampm[0].length

			continue
		}

		let run = 1

		while (picture[at + run] === char) run++

		const long = ' number:style="long"'
		let markup: string | undefined
		let date = true

		// M and m differ by case; d, y and s are read in either.
		switch (char) {
			case "d":
			case "D":
				markup =
					run >= 4
						? `<number:day-of-week${long}/>`
						: run === 3
							? "<number:day-of-week/>"
							: `<number:day${run === 2 ? long : ""}/>`
				break
			case "M":
				markup =
					run >= 4
						? `<number:month number:textual="true"${long}/>`
						: run === 3
							? '<number:month number:textual="true"/>'
							: `<number:month${run === 2 ? long : ""}/>`
				break
			case "y":
			case "Y":
				markup = run >= 3 ? `<number:year${long}/>` : "<number:year/>"
				break
			case "h":
			case "H":
				markup = `<number:hours${run >= 2 ? long : ""}/>`
				date = false
				if (char === "h") twelve = true
				break
			case "m":
				markup = `<number:minutes${run >= 2 ? long : ""}/>`
				date = false
				break
			case "s":
			case "S":
				markup = `<number:seconds${run >= 2 ? long : ""}/>`
				date = false
				break
			default:
				// Era and calendar items have no data style form here; other characters are literal.
				if (/[gebB]/u.test(char)) return undefined

				pushText(parts, picture.slice(at, at + run))
				at += run

				continue
		}

		if (kind === "time" && date) return undefined

		parts.push({ kind: "element", markup, date })
		at += run
	}

	// "h" without AM/PM: a 12-hour clock ODF shows only beside number:am-pm.
	if (twelve && !parts.some(part => part.kind === "element" && part.markup === "<number:am-pm/>")) return undefined

	// A data style holds at least one date or time item.
	if (!parts.some(part => part.kind === "element")) return undefined

	return parts
}

// A data style for `picture` named `name` (pictureParts accepts the picture).
export function dataStyleMarkup(name: string, picture: string, kind: Kind): string | undefined {
	const parts = pictureParts(picture, kind)

	if (parts === undefined) return undefined

	const element = kind === "time" ? "number:time-style" : "number:date-style"
	let inner = ""

	for (const part of parts) inner += part.kind === "text" ? `<number:text>${escapeText(part.text)}</number:text>` : part.markup

	return `<${element} style:name="${escapeAttribute(name)}">${inner}</${element}>`
}

// ---- tables of contents (§17.16.5.68 TOC; Part 3 §8.3 text:table-of-content)

export interface OdfToc {
	// Outline levels 1 to `levels` (\o, else every level with \u).
	readonly levels: number
	readonly hyperlinks: boolean
	// Levels whose entries show no page number (\n).
	readonly omit: readonly [number, number] | undefined
}

function levelRange(value: string | undefined): readonly [number, number] | undefined {
	if (value === undefined) return [1, 9]

	const match = /^\s*(\d)\s*(?:-\s*(\d)\s*)?$/u.exec(value)

	if (match === null) return undefined

	const from = Number(match[1])
	const to = match[2] === undefined ? from : Number(match[2])

	return from >= 1 && to >= from && to <= 9 ? [from, to] : undefined
}

// A TOC field as a table of contents built from outline levels; undefined for one ODF builds otherwise or not at all
// (from style names \t, captions \c \a, entry fields \f \l, a bookmark's range \b, levels not starting at 1).
export function odfToc(instruction: string): OdfToc | undefined {
	const code = parseFieldCode(instruction.trim())

	if (code.type !== "TOC" || code.args.length > 0 || !switchesWithin(code, "ohnuzwxp") || !onlyFormatting(code)) return undefined

	const o = switchOf(code, "o")
	const headings = o === undefined ? undefined : levelRange(o.arg)

	if (o !== undefined && (headings === undefined || headings[0] !== 1)) return undefined
	if (headings === undefined && !hasSwitch(code, "u")) return undefined

	const n = switchOf(code, "n")
	const omit = n === undefined ? undefined : levelRange(n.arg)

	if (n !== undefined && omit === undefined) return undefined

	return { levels: headings?.[1] ?? 9, hyperlinks: hasSwitch(code, "h"), omit }
}

// The start of a text:table-of-content as LibreOffice writes one (its index body follows): `entryStyle` names the
// paragraph style of a level's entries.
export function odfTocStart(toc: OdfToc, name: string, entryStyle: (level: number) => string): string {
	let templates = ""

	for (let level = 1; level <= toc.levels; level++) {
		const numbered = toc.omit === undefined || level < toc.omit[0] || level > toc.omit[1]

		templates +=
			`<text:table-of-content-entry-template text:outline-level="${String(level)}" text:style-name="${escapeAttribute(entryStyle(level))}">` +
			(toc.hyperlinks ? "<text:index-entry-link-start/>" : "") +
			"<text:index-entry-chapter/><text:index-entry-text/>" +
			(numbered ? '<text:index-entry-tab-stop style:type="right" style:leader-char="."/><text:index-entry-page-number/>' : "") +
			(toc.hyperlinks ? "<text:index-entry-link-end/>" : "") +
			"</text:table-of-content-entry-template>"
	}

	return (
		`<text:table-of-content text:name="${escapeAttribute(name)}">` +
		`<text:table-of-content-source text:outline-level="${String(toc.levels)}" text:use-outline-level="true" text:use-index-marks="false">` +
		`${templates}</text:table-of-content-source><text:index-body>`
	)
}

export const ODF_TOC_END = "</text:index-body></text:table-of-content>"
