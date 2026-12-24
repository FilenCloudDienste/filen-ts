// Values RTF encodes as numbers: list number formats (\levelnfcN) and dates (DTTM).

// ST_NumberFormat (ECMA-376 Part 1 §17.18.59) for \levelnfcN, by the meaning the RTF specification gives each
// code; codes without a WordprocessingML format read as decimal.
const NUMBER_FORMATS: readonly string[] = [
	"decimal",
	"upperRoman",
	"lowerRoman",
	"upperLetter",
	"lowerLetter",
	"ordinal",
	"cardinalText",
	"ordinalText",
	"hex",
	"chicago",
	"ideographDigital",
	"japaneseCounting",
	"aiueo",
	"iroha",
	"decimalFullWidth",
	"decimalHalfWidth",
	"japaneseLegal",
	"japaneseDigitalTenThousand",
	"decimalEnclosedCircle",
	"decimalFullWidth2",
	"aiueoFullWidth",
	"irohaFullWidth",
	"decimalZero",
	"bullet",
	"ganada",
	"chosung",
	"decimalEnclosedFullstop",
	"decimalEnclosedParen",
	"decimalEnclosedCircleChinese",
	"ideographEnclosedCircle",
	"ideographTraditional",
	"ideographZodiac",
	"ideographZodiacTraditional",
	"taiwaneseCounting",
	"ideographLegalTraditional",
	"taiwaneseCountingThousand",
	"taiwaneseDigital",
	"chineseCounting",
	"chineseLegalSimplified",
	"chineseCountingThousand",
	"decimal",
	"koreanDigital",
	"koreanCounting",
	"koreanLegal",
	"koreanDigital2",
	"hebrew1",
	"arabicAlpha",
	"hebrew2",
	"arabicAbjad",
	"hindiVowels",
	"hindiConsonants",
	"hindiNumbers",
	"hindiCounting",
	"thaiLetters",
	"thaiNumbers",
	"thaiCounting",
	"vietnameseCounting",
	"numberInDash",
	"russianLower",
	"russianUpper"
]

export function numberFormat(nfc: number): string {
	if (nfc === 255) return "none"

	return NUMBER_FORMATS[nfc] ?? "decimal"
}

// A DTTM (\revdttmN, \atndate): minutes in bits 0-5, hours 6-10, day 11-15, month 16-19, years since 1900
// 20-28. Undefined for 0 or fields out of range.
export function dttm(value: number): string | undefined {
	if (!Number.isFinite(value) || value === 0) return undefined

	const minute = value & 0x3f
	const hour = (value >>> 6) & 0x1f
	const day = (value >>> 11) & 0x1f
	const month = (value >>> 16) & 0xf
	const year = ((value >>> 20) & 0x1ff) + 1900

	return isoTime(year, month, day, hour, minute, 0)
}

// An information date (\creatim...), [year, month, day, hour, minute, second]: a month or day the source leaves out
// (or writes as 0) is the first.
export function infoDate(date: readonly number[]): string | undefined {
	const [year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0] = date

	return isoTime(year, month || 1, day || 1, hour, minute, second)
}

// An ISO 8601 UTC time, undefined for fields that form no date between the years 1 and 9999.
function isoTime(year: number, month: number, day: number, hour: number, minute: number, second: number): string | undefined {
	if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > monthDays(year, month)) return undefined
	if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return undefined

	const pad = (value: number, width = 2): string => String(value).padStart(width, "0")

	return `${pad(year, 4)}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}Z`
}

function monthDays(year: number, month: number): number {
	if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28

	return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31
}
