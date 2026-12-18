// LibreOffice's list number formats (style:num-format, ODF Part 3 §19.500) that ST_NumberFormat has no exact
// counterpart for, drawn as LibreOffice draws them (i18npool DefaultNumberingProvider). The ODT translator writes
// such a level as <w:numFmt w:val="{word}" w:format="{key}"/>: Word, which reads w:format only with "custom",
// draws its nearest format; this layout draws the sequence. Each key is LibreOffice's own identifier of the
// format (what it writes as style:num-format), except the Latin letters, whose style:num-format is "a" or "A"
// without style:num-letter-sync (§19.501): those continue past z as aa, ab, ac, where Word's letters repeat.

export interface LibreOfficeFormat {
	// The w:numFmt value Word draws instead.
	readonly word: string
	// The style:num-format it is written back as.
	readonly odf: string
	readonly label: (value: number) => string
}

// Beyond this, a repeated letter is no longer readable (as formats.ts MAX_REPEATS).
const MAX_REPEATS = 30

function table(...codes: number[]): readonly string[] {
	return codes.map(code => String.fromCodePoint(code))
}

function range(first: number, last: number, ...skip: number[]): readonly string[] {
	const out: string[] = []

	for (let code = first; code <= last; code++) if (!skip.includes(code)) out.push(String.fromCodePoint(code))

	return out
}

// 1 a, 26 z, 27 aa, 28 ab: bijective base n (lcl_formatChars); `capital` draws the first letter (lcl_formatChars2).
function bijective(value: number, small: readonly string[], capital: readonly string[] = small): string {
	if (value < 1 || small.length === 0) return String(value)

	let out = ""
	let n = value - 1

	for (;;) {
		if (n < small.length) return (capital[n] ?? "") + out

		out = (small[n % small.length] ?? "") + out
		n = Math.floor((n - small.length) / small.length)
	}
}

// 1 a, 26 z, 27 aa, 28 bb: the letter repeated (lcl_formatChars1); `capital` draws the first (lcl_formatChars3).
function repeated(value: number, small: readonly string[], capital: readonly string[] = small): string {
	if (value < 1 || small.length === 0) return String(value)

	const index = (value - 1) % small.length
	const count = Math.floor((value - 1) / small.length) + 1

	return count > MAX_REPEATS ? String(value) : (capital[index] ?? "") + (small[index] ?? "").repeat(count - 1)
}

function digits(value: number, zero: number): string {
	return String(value).replace(/[0-9]/gu, digit => String.fromCodePoint(zero + Number(digit)))
}

// Greek numerals, 1..9999 (gr_smallNum): units, tens and hundreds by letter, a left keraia before each thousand,
// stigma (6) as sigma tau.
const STIGMA = "ϛ"

function greekBelowMyriad(value: number, letters: readonly string[]): string {
	let out = ""

	for (let v = value, place = 0; v > 0; v = Math.floor(v / 10), place++) {
		const digit = v % 10

		if (digit === 0) continue

		const sign = letters[digit - 1 + 9 * (place % 3)] ?? ""

		out = (sign === STIGMA ? `${letters[19] ?? ""}${letters[20] ?? ""}` : sign) + out

		if (place > 2) out = `͵${out}`
	}

	return out
}

// Above 9999 in myriads (lcl_formatCharsGR): M per power, the multiplier, a dot, the rest.
function greek(value: number, letters: readonly string[]): string {
	if (value < 1) return String(value)

	let out = ""
	let n = value

	for (let divisor = 10000 * 10000, power = 2; divisor > 1; divisor /= 10000, power--) {
		if (n > divisor - 1) {
			out += "Μ".repeat(power) + greekBelowMyriad(Math.floor(n / divisor), letters)
			n %= divisor

			if (n > 0) out += "."
		}
	}

	return out + greekBelowMyriad(n, letters)
}

const LATIN_SMALL = range(0x61, 0x7a)
const LATIN_CAPITAL = range(0x41, 0x5a)
const GREEK_SMALL = table(
	0x3b1,
	0x3b2,
	0x3b3,
	0x3b4,
	0x3b5,
	0x3db,
	0x3b6,
	0x3b7,
	0x3b8,
	0x3b9,
	0x3ba,
	0x3bb,
	0x3bc,
	0x3bd,
	0x3be,
	0x3bf,
	0x3c0,
	0x3df,
	0x3c1,
	0x3c3,
	0x3c4,
	0x3c5,
	0x3c6,
	0x3c7,
	0x3c8,
	0x3c9,
	0x3e1
)
const GREEK_CAPITAL = table(
	0x391,
	0x392,
	0x393,
	0x394,
	0x395,
	0x3db,
	0x396,
	0x397,
	0x398,
	0x399,
	0x39a,
	0x39b,
	0x39c,
	0x39d,
	0x39e,
	0x39f,
	0x3a0,
	0x3df,
	0x3a1,
	0x3a3,
	0x3a4,
	0x3a5,
	0x3a6,
	0x3a7,
	0x3a8,
	0x3a9,
	0x3e0
)

// Cyrillic alphabets: small letters; capitals are 0x20 below (the extra letters 0x50 below).
function capitals(small: readonly string[]): readonly string[] {
	return small.map(letter => {
		const code = letter.codePointAt(0) ?? 0

		return String.fromCodePoint(code >= 0x450 && code <= 0x45f ? code - 0x50 : code === 0x491 ? 0x490 : code - 0x20)
	})
}

const CYRILLIC: readonly (readonly [string, readonly string[]])[] = [
	["bg", range(0x430, 0x44f, 0x439, 0x44b, 0x44c, 0x44d)],
	["ru", range(0x430, 0x44f, 0x439, 0x44a, 0x44c)],
	[
		"sr",
		table(
			0x430,
			0x431,
			0x432,
			0x433,
			0x434,
			0x452,
			0x435,
			0x436,
			0x437,
			0x438,
			0x458,
			0x43a,
			0x43b,
			0x459,
			0x43c,
			0x43d,
			0x45a,
			0x43e,
			0x43f,
			0x440,
			0x441,
			0x442,
			0x45b,
			0x443,
			0x444,
			0x445,
			0x446,
			0x447,
			0x45f,
			0x448
		)
	],
	[
		"uk",
		table(
			0x430,
			0x431,
			0x432,
			0x433,
			0x491,
			0x434,
			0x435,
			0x454,
			0x436,
			0x437,
			0x438,
			0x456,
			0x457,
			0x439,
			0x43a,
			0x43b,
			0x43c,
			0x43d,
			0x43e,
			0x43f,
			0x440,
			0x441,
			0x442,
			0x443,
			0x444,
			0x445,
			0x446,
			0x447,
			0x448,
			0x449,
			0x44c,
			0x44e,
			0x44f
		)
	]
]

// Alphabets numbered bijectively (CHARS_*), each with the format Word draws instead.
const ALPHABETS: readonly (readonly [readonly string[], string])[] = [
	[table(0xe01, 0xe02, 0xe04, ...range(0xe07, 0xe2e).map(letter => letter.codePointAt(0) ?? 0)), "thaiLetters"],
	[
		table(
			0x5d0,
			0x5d1,
			0x5d2,
			0x5d3,
			0x5d4,
			0x5d5,
			0x5d6,
			0x5d7,
			0x5d8,
			0x5d9,
			0x5db,
			0x5dc,
			0x5de,
			0x5e0,
			0x5e1,
			0x5e2,
			0x5e4,
			0x5e6,
			0x5e7,
			0x5e8,
			0x5e9,
			0x5ea
		),
		"hebrew2"
	],
	[
		table(
			0x623,
			0x628,
			0x62a,
			0x62b,
			0x62c,
			0x62d,
			0x62e,
			0x62f,
			0x630,
			0x631,
			0x632,
			0x633,
			0x634,
			0x635,
			0x636,
			0x637,
			0x638,
			0x639,
			0x63a,
			0x641,
			0x642,
			0x643,
			0x644,
			0x645,
			0x646,
			0x647,
			0x648,
			0x649
		),
		"arabicAlpha"
	],
	[
		table(
			0x627,
			0x628,
			0x62c,
			0x62f,
			0x647,
			0x648,
			0x632,
			0x62d,
			0x637,
			0x64a,
			0x643,
			0x644,
			0x645,
			0x646,
			0x633,
			0x639,
			0x641,
			0x635,
			0x642,
			0x631,
			0x634,
			0x62a,
			0x62b,
			0x62e,
			0x630,
			0x636,
			0x638,
			0x63a
		),
		"arabicAbjad"
	],
	[
		table(
			0x622,
			0x628,
			0x67e,
			0x62a,
			0x62b,
			0x62c,
			0x686,
			0x62d,
			0x62e,
			0x62f,
			0x630,
			0x631,
			0x632,
			0x698,
			0x633,
			0x634,
			0x635,
			0x636,
			0x637,
			0x638,
			0x639,
			0x640,
			0x641,
			0x642,
			0x6a9,
			0x6af,
			0x644,
			0x645,
			0x646,
			0x648,
			0x647,
			0x6cc
		),
		"decimal"
	],
	[
		table(
			0x915,
			0x916,
			0x917,
			0x918,
			0x919,
			0x91a,
			0x91b,
			0x91c,
			0x91d,
			0x91e,
			0x91f,
			0x920,
			0x921,
			0x922,
			0x923,
			0x924,
			0x925,
			0x926,
			0x927,
			0x928,
			0x92a,
			0x92b,
			0x92c,
			0x92d,
			0x92e,
			0x92f,
			0x930,
			0x932,
			0x935,
			0x936,
			0x937,
			0x938,
			0x939
		),
		"decimal"
	],
	[table(...range(0x1780, 0x179c).map(letter => letter.codePointAt(0) ?? 0), 0x179f, 0x17a0, 0x17a1, 0x17a2), "decimal"],
	[
		table(
			0xe81,
			0xe82,
			0xe84,
			0xe87,
			0xe88,
			0xe8a,
			0xe8d,
			0xe94,
			0xe95,
			0xe96,
			0xe97,
			0xe99,
			0xe9a,
			0xe9b,
			0xe9c,
			0xe9d,
			0xe9e,
			0xe9f,
			0xea1,
			0xea2,
			0xea3,
			0xea5,
			0xea7,
			0xeaa,
			0xeab,
			0xead,
			0xeae,
			0xeaf,
			0xeae,
			0xedc,
			0xedd
		),
		"decimal"
	],
	[range(0x1000, 0x1021, 0x1009), "decimal"],
	[
		table(
			0xf40,
			0xf41,
			0xf42,
			0xf44,
			0xf45,
			0xf46,
			0xf47,
			0xf49,
			0xf4f,
			0xf50,
			0xf51,
			0xf53,
			0xf54,
			0xf55,
			0xf56,
			0xf58,
			0xf59,
			0xf5a,
			0xf5b,
			0xf5d,
			0xf5e,
			0xf5f,
			0xf60,
			0xf61,
			0xf62,
			0xf63,
			0xf64,
			0xf66,
			0xf67,
			0xf68
		),
		"decimal"
	]
]

// The w:format of "a" and "A" without style:num-letter-sync.
export const LATIN_SMALL_SEQUENCE = "a, b, .., aa, ab, ..."
export const LATIN_CAPITAL_SEQUENCE = "A, B, .., AA, AB, ..."

function alphabetKey(letters: readonly string[]): string {
	return `${letters.slice(0, 3).join(", ")}, ...`
}

// The repeated Cyrillic keys (a, b, .., aa, bb): small, then capital.
function repeatedKeys(language: string, small: readonly string[]): readonly [string, string] {
	const [a = "", b = ""] = small
	const [A = "", B = ""] = capitals(small)

	return [`${a}, ${b}, .., ${a}${a}, ${b}${b}, ... (${language})`, `${A}, ${B}, .., ${A}${a}, ${B}${b}, ... (${language})`]
}

const FORMATS: ReadonlyMap<string, LibreOfficeFormat> = (() => {
	const formats = new Map<string, LibreOfficeFormat>()
	const add = (key: string, word: string, label: (value: number) => string, odf: string = key): void => {
		formats.set(key, { word, odf, label })
	}

	add(LATIN_SMALL_SEQUENCE, "lowerLetter", value => bijective(value, LATIN_SMALL), "a")
	add(LATIN_CAPITAL_SEQUENCE, "upperLetter", value => bijective(value, LATIN_CAPITAL), "A")

	for (const [language, small] of CYRILLIC) {
		const capital = capitals(small)
		const [a = "", b = ""] = small
		const [A = "", B = ""] = capital

		add(`${a}, ${b}, .., ${a}${a}, ${a}${b}, ... (${language})`, "russianLower", value => bijective(value, small))
		add(`${A}, ${B}, .., ${A}${a}, ${A}${b}, ... (${language})`, "russianUpper", value => bijective(value, small, capital))
		const [repeatedSmall, repeatedCapital] = repeatedKeys(language, small)

		add(repeatedSmall, "russianLower", value => repeated(value, small))
		add(repeatedCapital, "russianUpper", value => repeated(value, small, capital))
	}

	add(`${GREEK_SMALL[0] ?? ""}, ${GREEK_SMALL[1] ?? ""}, ... (gr)`, "decimal", value => greek(value, GREEK_SMALL))
	add(`${GREEK_CAPITAL[0] ?? ""}, ${GREEK_CAPITAL[1] ?? ""}, ... (gr)`, "decimal", value => greek(value, GREEK_CAPITAL))

	for (const [letters, word] of ALPHABETS) add(alphabetKey(letters), word, value => bijective(value, letters))

	// Native digits (NUMBER_ARABIC_INDIC, NUMBER_EAST_ARABIC_INDIC, NUMBER_INDIC_DEVANAGARI). Devanagari digits are Word's
	// hindiNumbers, which lists.ts LIST_FORMATS writes without w:format; kept here for w:format written before.
	for (const [zero, word] of [
		[0x660, "decimal"],
		[0x6f0, "decimal"],
		[0x966, "hindiNumbers"]
	] as const)
		add(`${digits(1, zero)}, ${digits(2, zero)}, ${digits(3, zero)}, ...`, word, value => digits(value, zero))

	// Zero padded to three to five digits: also Word's own custom formats (w:val="custom").
	for (const width of [3, 4, 5]) {
		add([1, 2, 3].map(value => String(value).padStart(width, "0")).join(", ") + ", ...", "custom", value =>
			String(value).padStart(width, "0")
		)
	}

	return formats
})()

// The LibreOffice format a w:numFmt/@w:format names, if any.
export function libreOfficeFormat(key: string | undefined): LibreOfficeFormat | undefined {
	return key === undefined ? undefined : FORMATS.get(key)
}

// The sequence a w:numFmt with no ODF format of its own is written as: the one drawing Word's labels where LibreOffice
// has it, else the one LibreOffice's DOCX import maps the format to (writerfilter ConversionHelper::ConvertNumberingType).
// Word repeats the letter past the last one (aa, bb). Russian: the repeated CHARS_CYRILLIC_*_LETTER_N_RU, not the
// bijective CHARS_CYRILLIC_*_LETTER_RU LibreOffice imports. Arabic, Hebrew, Thai: LibreOffice has only the bijective
// alphabets (CHARS_ARABIC, CHARS_HEBREW, CHARS_THAI, ...), so labels past the last letter continue aa, ab.
const WORD_SEQUENCES: ReadonlyMap<string, LibreOfficeFormat> = (() => {
	const sequences = new Map<string, LibreOfficeFormat>()
	const russian = CYRILLIC.find(([language]) => language === "ru")?.[1] ?? []
	const [small, capital] = repeatedKeys("ru", russian)
	const keys = [...ALPHABETS.filter(([, word]) => word !== "decimal").map(([letters]) => alphabetKey(letters)), small, capital]

	for (const key of keys) {
		const format = FORMATS.get(key)

		if (format !== undefined && !sequences.has(format.word)) sequences.set(format.word, format)
	}

	return sequences
})()

// The LibreOffice sequence a w:numFmt is written to ODF as, when its own format has no style:num-format.
export function wordFormatSequence(word: string): LibreOfficeFormat | undefined {
	return WORD_SEQUENCES.get(word)
}
