import { platformTextDecoder, type PlatformTextDecoder } from "./bytes"
import { normalizeLanguage } from "./videos/languages"
import { MAX_SUBTITLE_CHARS } from "./videos/subtitles/cues"

// How a text file's bytes become text, and whether they can be written back unchanged.

type TextDecoderLike = PlatformTextDecoder

// "convert": shown read-only; only an explicit conversion makes it UTF-8.
export type TextWritable = "yes" | "convert"

export interface DecodedText {
	text: string
	// Canonical WHATWG name of the encoding used ("utf-32le"/"utf-32be" for the two the platform cannot decode).
	encoding: string
	// A byte order mark was found and is not part of `text`.
	bom: boolean
	// false when the encoding was assumed (legacy fallback, a guess, a forced label, malformed Unicode).
	confident: boolean
	// Whether encoding `text` back with `encoding` gives the original bytes.
	writable: TextWritable
	// Some input became U+FFFD.
	lossy: boolean
}

export interface DecodeTextOptions {
	// Forced label (a manual choice); skips detection.
	encoding?: string | null
	// A detector's label, used when the bytes are not Unicode.
	guess?: string | null
	// BCP 47 tag, 639 code or English name: picks the legacy codepage when there is no guess.
	languageHint?: string | null
	// The bytes are a prefix of the file: a sequence cut at the end is not an error.
	prefix?: boolean
}

// The script or region an encoding is for; the app names it in the UI language.
export const ENCODING_FAMILIES = [
	"unicode",
	"centralEuropean",
	"cyrillic",
	"westernEuropean",
	"greek",
	"turkish",
	"hebrew",
	"arabic",
	"baltic",
	"vietnamese",
	"thai",
	"chineseSimplified",
	"chineseTraditional",
	"japanese",
	"korean",
	"nordic"
] as const

export type EncodingFamily = (typeof ENCODING_FAMILIES)[number]

export interface TextEncodingEntry {
	// WHATWG name.
	readonly label: string
	readonly family: EncodingFamily
	// The technical name ("Windows-1251", "UTF-16 LE"), the same in every language.
	readonly short: string
}

// The encodings the subtitle picker offers.
export const SUBTITLE_ENCODINGS: readonly TextEncodingEntry[] = [
	{ label: "utf-8", family: "unicode", short: "UTF-8" },
	{ label: "utf-16le", family: "unicode", short: "UTF-16 LE" },
	{ label: "utf-16be", family: "unicode", short: "UTF-16 BE" },
	{ label: "windows-1250", family: "centralEuropean", short: "Windows-1250" },
	{ label: "windows-1251", family: "cyrillic", short: "Windows-1251" },
	{ label: "windows-1252", family: "westernEuropean", short: "Windows-1252" },
	{ label: "windows-1253", family: "greek", short: "Windows-1253" },
	{ label: "windows-1254", family: "turkish", short: "Windows-1254" },
	{ label: "windows-1255", family: "hebrew", short: "Windows-1255" },
	{ label: "windows-1256", family: "arabic", short: "Windows-1256" },
	{ label: "windows-1257", family: "baltic", short: "Windows-1257" },
	{ label: "windows-1258", family: "vietnamese", short: "Windows-1258" },
	{ label: "windows-874", family: "thai", short: "Windows-874" },
	{ label: "koi8-r", family: "cyrillic", short: "KOI8-R" },
	{ label: "gb18030", family: "chineseSimplified", short: "GB18030" },
	{ label: "big5", family: "chineseTraditional", short: "Big5" },
	{ label: "shift_jis", family: "japanese", short: "Shift JIS" },
	{ label: "euc-jp", family: "japanese", short: "EUC-JP" },
	{ label: "euc-kr", family: "korean", short: "EUC-KR" }
]

// Every encoding a text file may be read with.
export const TEXT_ENCODINGS: readonly TextEncodingEntry[] = [
	...SUBTITLE_ENCODINGS,
	{ label: "koi8-u", family: "cyrillic", short: "KOI8-U" },
	{ label: "ibm866", family: "cyrillic", short: "IBM 866" },
	{ label: "iso-8859-2", family: "centralEuropean", short: "ISO 8859-2" },
	{ label: "iso-8859-4", family: "baltic", short: "ISO 8859-4" },
	{ label: "iso-8859-5", family: "cyrillic", short: "ISO 8859-5" },
	{ label: "iso-8859-6", family: "arabic", short: "ISO 8859-6" },
	{ label: "iso-8859-7", family: "greek", short: "ISO 8859-7" },
	{ label: "iso-8859-8", family: "hebrew", short: "ISO 8859-8" },
	{ label: "iso-8859-10", family: "nordic", short: "ISO 8859-10" },
	{ label: "iso-8859-13", family: "baltic", short: "ISO 8859-13" },
	{ label: "iso-8859-15", family: "westernEuropean", short: "ISO 8859-15" },
	{ label: "macintosh", family: "westernEuropean", short: "Mac OS Roman" }
]

const KNOWN_LABELS: ReadonlySet<string> = new Set(TEXT_ENCODINGS.map(encoding => encoding.label))

// Names a detector may give that TEXT_ENCODINGS lists under another label which reads the same bytes the same way
// (GB18030 is a superset of GBK).
const LABEL_ALIASES: ReadonlyMap<string, string> = new Map([["gbk", "gb18030"]])

// The TEXT_ENCODINGS label for an encoding's WHATWG name (a detector's answer), or null when it lists none.
export function textEncodingLabel(name: string): string | null {
	const lowered = name.toLowerCase()
	const label = LABEL_ALIASES.get(lowered) ?? lowered

	return KNOWN_LABELS.has(label) ? label : null
}

// Legacy encodings with multi-byte sequences: never written back as-is.
const MULTI_BYTE_LEGACY: ReadonlySet<string> = new Set(["gb18030", "gbk", "big5", "shift_jis", "euc-jp", "euc-kr", "iso-2022-jp"])

// Whether `encoding` (a WHATWG name) is a legacy encoding whose characters take more than one byte.
export function isMultiByteLegacy(encoding: string): boolean {
	return MULTI_BYTE_LEGACY.has(encoding)
}

// A Map, so a language code never resolves an inherited object key.
const LEGACY_BY_LANGUAGE: ReadonlyMap<string, string> = new Map([
	["ru", "windows-1251"],
	["uk", "windows-1251"],
	["bg", "windows-1251"],
	["sr", "windows-1251"],
	["mk", "windows-1251"],
	["be", "windows-1251"],
	["kk", "windows-1251"],
	["mn", "windows-1251"],
	["el", "windows-1253"],
	["tr", "windows-1254"],
	["az", "windows-1254"],
	["he", "windows-1255"],
	["yi", "windows-1255"],
	["ar", "windows-1256"],
	["fa", "windows-1256"],
	["ur", "windows-1256"],
	["et", "windows-1257"],
	["lv", "windows-1257"],
	["lt", "windows-1257"],
	["pl", "windows-1250"],
	["cs", "windows-1250"],
	["sk", "windows-1250"],
	["hu", "windows-1250"],
	["hr", "windows-1250"],
	["sl", "windows-1250"],
	["ro", "windows-1250"],
	["sq", "windows-1250"],
	["bs", "windows-1250"],
	["vi", "windows-1258"],
	["th", "windows-874"],
	["zh", "gb18030"],
	["yue", "big5"],
	["ja", "shift_jis"],
	["ko", "euc-kr"]
])

const TRADITIONAL_HINT = /traditional|(?:^|[-_ (])(?:tw|hk|mo|hant)(?:$|[-_ )])/
// A stated Simplified script wins over the region ("zh-Hans-HK").
const SIMPLIFIED_HINT = /(?:^|[-_ (])hans(?:$|[-_ )])/

// Legacy codepage most likely for a language hint (BCP 47 tag, 639 code or English name); windows-1252 when unknown.
export function legacyEncodingForLanguage(hint: string | null | undefined): string {
	if (hint === null || hint === undefined || hint.length > 64) {
		return "windows-1252"
	}

	const lowered = hint.trim().toLowerCase()

	if (lowered === "zht" || lowered === "cht") {
		return "big5"
	}

	const lang = normalizeLanguage(lowered)

	if (lang === "zh" && TRADITIONAL_HINT.test(lowered) && !SIMPLIFIED_HINT.test(lowered)) {
		return "big5"
	}

	if (lang === "sr" && /(?:^|[-_ (])latn(?:$|[-_ )])|latin/.test(lowered)) {
		return "windows-1250"
	}

	return lang === null ? "windows-1252" : (LEGACY_BY_LANGUAGE.get(lang) ?? "windows-1252")
}

function decoderFor(label: string, fatal: boolean): TextDecoderLike | null {
	try {
		// ignoreBOM: a mark is stripped here, by bytes; a second U+FEFF is text.
		return platformTextDecoder(label, { fatal, ignoreBOM: true })
	} catch {
		return null
	}
}

// null when the label is unknown, or (strict) the bytes are malformed. A prefix leaves a cut sequence undecoded.
function decodeWith(label: string, bytes: Uint8Array, strict: boolean, prefix: boolean): { text: string; encoding: string } | null {
	const decoder = decoderFor(label, strict)

	if (decoder === null) {
		return null
	}

	try {
		return { text: decoder.decode(bytes, { stream: prefix }), encoding: decoder.encoding }
	} catch {
		return null
	}
}

export type Bom = { label: "utf-8" | "utf-16le" | "utf-16be" | "utf-32le" | "utf-32be"; length: number }

// The byte order mark the bytes start with. UTF-32 LE is checked before UTF-16 LE: its mark starts with UTF-16 LE's.
export function readBom(bytes: Uint8Array): Bom | null {
	const [b0, b1, b2, b3] = bytes

	if (b0 === 0xef && b1 === 0xbb && b2 === 0xbf) {
		return { label: "utf-8", length: 3 }
	}

	if (b0 === 0xff && b1 === 0xfe && b2 === 0 && b3 === 0) {
		return { label: "utf-32le", length: 4 }
	}

	if (b0 === 0 && b1 === 0 && b2 === 0xfe && b3 === 0xff) {
		return { label: "utf-32be", length: 4 }
	}

	if (b0 === 0xff && b1 === 0xfe) {
		return { label: "utf-16le", length: 2 }
	}

	if (b0 === 0xfe && b1 === 0xff) {
		return { label: "utf-16be", length: 2 }
	}

	return null
}

// UTF-16 without a BOM: ASCII-heavy text leaves every other byte zero.
function sniffUtf16(bytes: Uint8Array): "utf-16le" | "utf-16be" | null {
	const sample = Math.min(bytes.length, 512) & ~1

	if (sample < 16) {
		return null
	}

	let even = 0
	let odd = 0

	for (let i = 0; i < sample; i += 2) {
		if (bytes[i] === 0) {
			even++
		}

		if (bytes[i + 1] === 0) {
			odd++
		}
	}

	const half = sample / 2

	if (odd > half * 0.3 && even <= half * 0.05) {
		return "utf-16le"
	}

	if (even > half * 0.3 && odd <= half * 0.05) {
		return "utf-16be"
	}

	return null
}

// UTF-16 that is text for certain: a strict decode (no unpaired surrogate; a cut last unit only in a prefix) holding no
// NUL, which text never does. Null otherwise: what the sniff took for UTF-16 may be a binary with alternating zeros.
function strictUtf16(label: string, bytes: Uint8Array, prefix: boolean): { text: string; encoding: string } | null {
	const strict = decodeWith(label, bytes, true, prefix)

	return strict === null || strict.text.includes("\0") ? null : strict
}

const UTF32_CHUNK = 1 << 16

// The platform has no UTF-32 decoder: code points become UTF-16 units, decoded by the platform per chunk.
export function decodeUtf32(bytes: Uint8Array, littleEndian: boolean, prefix: boolean): { text: string; lossy: boolean } {
	const whole = bytes.length & ~3
	const view = new DataView(bytes.buffer, bytes.byteOffset, whole)
	const units = new Uint16Array(Math.min(whole / 2, UTF32_CHUNK * 2))
	// A cut last unit is an error unless the bytes are a prefix.
	const truncated = !prefix && whole !== bytes.length
	let text = ""
	let lossy = truncated

	for (let chunk = 0; chunk < whole; chunk += UTF32_CHUNK * 4) {
		const end = Math.min(whole, chunk + UTF32_CHUNK * 4)
		let length = 0

		for (let offset = chunk; offset < end; offset += 4) {
			const point = view.getUint32(offset, littleEndian)

			if (point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) {
				units[length++] = 0xfffd
				lossy = true
			} else if (point > 0xffff) {
				units[length++] = 0xd800 + ((point - 0x10000) >> 10)
				units[length++] = 0xdc00 + ((point - 0x10000) & 0x3ff)
			} else {
				units[length++] = point
			}
		}

		const unitBytes = new Uint8Array(units.buffer, 0, length * 2)

		text += decodeWith("utf-16le", unitBytes, false, false)?.text ?? ""
	}

	return { text: truncated ? text + "\ufffd" : text, lossy }
}

const ERROR_SCAN_BYTES = 1 << 20

// Over 1 MiB from the first non-ASCII byte: valid multi-byte sequences and bytes that start no valid sequence. A
// prefix's cut tail is neither.
function scanUtf8(bytes: Uint8Array, prefix: boolean): { multibyte: number; invalid: number } {
	let i = 0

	while (i < bytes.length && (bytes[i] ?? 0) < 0x80) {
		i++
	}

	const end = Math.min(bytes.length, i + ERROR_SCAN_BYTES)
	const cut = prefix || end < bytes.length
	let multibyte = 0
	let invalid = 0

	while (i < end) {
		const lead = bytes[i] ?? 0

		if (lead < 0x80) {
			i++
			continue
		}

		const length = lead >= 0xc2 && lead <= 0xdf ? 2 : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xf0 && lead <= 0xf4 ? 4 : 0

		if (length === 0) {
			invalid++
			i++
			continue
		}

		if (i + length > end) {
			if (!cut) {
				invalid++
			}

			break
		}

		const second = bytes[i + 1] ?? 0
		const low = lead === 0xe0 ? 0xa0 : lead === 0xf0 ? 0x90 : 0x80
		const high = lead === 0xed ? 0x9f : lead === 0xf4 ? 0x8f : 0xbf
		let valid = second >= low && second <= high

		for (let k = 2; valid && k < length; k++) {
			const next = bytes[i + k] ?? 0

			valid = next >= 0x80 && next <= 0xbf
		}

		if (valid) {
			multibyte++
			i += length
		} else {
			invalid++
			i++
		}
	}

	return { multibyte, invalid }
}

// UTF-8 with a few stray bytes: valid multi-byte sequences outnumber the errors, which stay within
// max(8, multibyte / 16).
function mostlyUtf8(bytes: Uint8Array, prefix: boolean): boolean {
	const { multibyte, invalid } = scanUtf8(bytes, prefix)

	return invalid <= multibyte && invalid <= Math.max(8, multibyte / 16)
}

function isSingleByte(encoding: string): boolean {
	return !encoding.startsWith("utf-") && !MULTI_BYTE_LEGACY.has(encoding)
}

// Decoded with a codepage that is not Unicode: writable only from a single-byte one that lost nothing, without a UTF-8
// mark (a mark of another encoding would not be written back).
function legacy(text: string, encoding: string, bom: boolean): DecodedText {
	const lossy = text.includes("\ufffd")

	return { text, encoding, bom, confident: false, writable: !lossy && !bom && isSingleByte(encoding) ? "yes" : "convert", lossy }
}

function unicode(text: string, encoding: string, bom: boolean, strict: boolean): DecodedText {
	return { text, encoding, bom, confident: strict, writable: strict ? "yes" : "convert", lossy: !strict }
}

type Unicode = { decoded: DecodedText } | { body: Uint8Array; bom: boolean }

// BOM, then the UTF-16 sniff, then strict UTF-8, then UTF-8 with a few errors. Otherwise the body for a legacy codepage.
// Sniffed UTF-16 that is not text for certain (strictUtf16) still reads as UTF-16, but lossy: never editable as is.
function decodeUnicode(bytes: Uint8Array, prefix: boolean): Unicode {
	const bom = readBom(bytes)
	const body = bom === null ? bytes : bytes.subarray(bom.length)

	if (bom !== null && bom.label.startsWith("utf-32")) {
		const { text, lossy } = decodeUtf32(body, bom.label === "utf-32le", prefix)

		return { decoded: unicode(text, bom.label, true, !lossy) }
	}

	if (bom !== null && bom.label !== "utf-8") {
		const strict = decodeWith(bom.label, body, true, prefix)

		// The BOM promised UTF-16 but the payload is malformed: what decodes, flagged.
		return {
			decoded:
				strict === null
					? unicode(decodeWith(bom.label, body, false, prefix)?.text ?? "", bom.label, true, false)
					: unicode(strict.text, bom.label, true, true)
		}
	}

	const utf16 = bom === null ? sniffUtf16(bytes) : null

	if (utf16 !== null) {
		const strict = strictUtf16(utf16, bytes, prefix)

		return {
			decoded:
				strict === null
					? unicode(decodeWith(utf16, bytes, false, prefix)?.text ?? "", utf16, false, false)
					: unicode(strict.text, utf16, false, true)
		}
	}

	const strict = decodeWith("utf-8", body, true, prefix)

	if (strict !== null) {
		return { decoded: unicode(strict.text, "utf-8", bom !== null, true) }
	}

	if (mostlyUtf8(body, prefix)) {
		return { decoded: unicode(decodeWith("utf-8", body, false, prefix)?.text ?? "", "utf-8", bom !== null, false) }
	}

	return { body, bom: bom !== null }
}

// Forced label, BOM, UTF-16 sniff, strict UTF-8, UTF-8 with a few errors, the guess, the language's codepage,
// windows-1252.
export function decodeTextBytes(bytes: Uint8Array, options?: DecodeTextOptions): DecodedText {
	const prefix = options?.prefix === true
	const forced = options?.encoding?.toLowerCase()

	if (forced !== undefined && KNOWN_LABELS.has(forced)) {
		const bom = readBom(bytes)
		// A mark of another encoding is a marker, not text.
		const body = bom === null ? bytes : bytes.subarray(bom.length)
		const decoded = decodeWith(forced, body, false, prefix)

		if (decoded !== null) {
			const lossy = decoded.text.includes("\ufffd")
			// A stripped mark of another encoding would not be written back.
			const writable =
				!lossy && !MULTI_BYTE_LEGACY.has(decoded.encoding) && (bom === null || bom.label === decoded.encoding) ? "yes" : "convert"

			return { text: decoded.text, encoding: decoded.encoding, bom: bom !== null, confident: false, writable, lossy }
		}
	}

	const result = decodeUnicode(bytes, prefix)

	if ("decoded" in result) {
		return result.decoded
	}

	for (const label of [options?.guess, legacyEncodingForLanguage(options?.languageHint), "windows-1252"]) {
		const decoded = label === null || label === undefined ? null : decodeWith(label, result.body, false, prefix)

		if (decoded !== null) {
			return legacy(decoded.text, decoded.encoding, result.bom)
		}
	}

	return legacy("", "windows-1252", result.bom)
}

// The bytes read as Unicode (BOM, UTF-16 sniff, strict UTF-8, UTF-8 with a few errors), or null when they are not: a
// legacy codepage then has to be picked (decodeTextBytes with that `encoding`). One decode either way.
export function decodeUnicodeText(bytes: Uint8Array, options?: { prefix?: boolean }): DecodedText | null {
	const result = decodeUnicode(bytes, options?.prefix === true)

	return "decoded" in result ? result.decoded : null
}

// A NUL byte near the start marks a binary file, unless a BOM or the UTF-16 sniff (confirmed by a strict decode of the
// same bytes) says the zeros are Unicode.
const BINARY_PROBE_BYTES = 8192

export function looksLikeText(bytes: Uint8Array): boolean {
	const bom = readBom(bytes)

	if (bom !== null && bom.label !== "utf-8") {
		return true
	}

	const head = bytes.subarray(0, BINARY_PROBE_BYTES)
	const utf16 = sniffUtf16(head)

	if (utf16 !== null && strictUtf16(utf16, head, true) !== null) {
		return true
	}

	return !bytes.subarray(0, BINARY_PROBE_BYTES).includes(0)
}

// Whether a save (encodeTextBytes in the same encoding, its mark kept) writes the text back as the bytes it came from.
export function editableAsIs(decoded: DecodedText): boolean {
	return decoded.writable === "yes"
}

// Where a save meets a character the file's encoding cannot hold: 1-based line and column (UTF-16 units).
export interface Unencodable {
	line: number
	column: number
	char: string
}

export type EncodedText = { bytes: Uint8Array } | { unencodable: Unencodable }

// Character code → byte for a single-byte codepage, from its own decoder; built once per label.
const singleByteTables = new Map<string, Map<number, number>>()

function singleByteTable(encoding: string): Map<number, number> | null {
	const cached = singleByteTables.get(encoding)

	if (cached !== undefined) {
		return cached
	}

	const decoded = decodeWith(
		encoding,
		Uint8Array.from({ length: 256 }, (_, byte) => byte),
		false,
		false
	)

	if (decoded === null || decoded.text.length !== 256) {
		return null
	}

	const table = new Map<number, number>()

	for (let byte = 0; byte < 256; byte++) {
		const code = decoded.text.charCodeAt(byte)

		if (code !== 0xfffd && !table.has(code)) {
			table.set(code, byte)
		}
	}

	singleByteTables.set(encoding, table)

	return table
}

function unencodableAt(text: string, index: number): { unencodable: Unencodable } {
	let line = 1
	let lineStart = 0

	for (let i = 0; i < index; i++) {
		const code = text.charCodeAt(i)

		if (code === 10 || (code === 13 && text.charCodeAt(i + 1) !== 10)) {
			line++
			lineStart = i + 1
		}
	}

	return { unencodable: { line, column: index - lineStart + 1, char: String.fromCodePoint(text.codePointAt(index) ?? 0xfffd) } }
}

function encodeUtf16(text: string, littleEndian: boolean): Uint8Array {
	const bytes = new Uint8Array(text.length * 2)
	const view = new DataView(bytes.buffer)

	for (let i = 0; i < text.length; i++) {
		view.setUint16(i * 2, text.charCodeAt(i), littleEndian)
	}

	return bytes
}

function encodeUtf32(text: string, littleEndian: boolean): Uint8Array {
	let points = 0

	for (let i = 0; i < text.length; i++, points++) {
		const code = text.charCodeAt(i)

		if (code >= 0xd800 && code <= 0xdbff && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
			i++
		}
	}

	const bytes = new Uint8Array(points * 4)
	const view = new DataView(bytes.buffer)
	let offset = 0

	for (const char of text) {
		view.setUint32(offset, char.codePointAt(0) ?? 0xfffd, littleEndian)
		offset += 4
	}

	return bytes
}

// The inverse of decodeTextBytes for every encoding it reads as writable "yes": UTF-8, UTF-16, UTF-32 and the
// single-byte codepages. A byte order mark is the text's leading U+FEFF. A character the codepage has no byte for is
// reported, never replaced. Throws for an encoding that is never written (multi-byte legacy).
export function encodeTextBytes(text: string, encoding: string): EncodedText {
	switch (encoding) {
		case "utf-8":
			return { bytes: new TextEncoder().encode(text) }
		case "utf-16le":
		case "utf-16be":
			return { bytes: encodeUtf16(text, encoding === "utf-16le") }
		case "utf-32le":
		case "utf-32be":
			return { bytes: encodeUtf32(text, encoding === "utf-32le") }
	}

	const table = isSingleByte(encoding) ? singleByteTable(encoding) : null

	if (table === null) {
		throw new Error(`encodeTextBytes: ${encoding} is never written`)
	}

	const bytes = new Uint8Array(text.length)

	for (let i = 0; i < text.length; i++) {
		const byte = table.get(text.charCodeAt(i))

		if (byte === undefined) {
			return unencodableAt(text, i)
		}

		bytes[i] = byte
	}

	return { bytes }
}

export type LineEnding = "lf" | "crlf" | "cr"

// Enough of a file to tell its line ending; the rest is not scanned.
const LINE_ENDING_PROBE = 1 << 20

// The most used ending in the probe; a file with none (one line) is LF.
export function detectLineEnding(text: string): LineEnding {
	let lf = 0
	let crlf = 0
	let cr = 0
	const end = Math.min(text.length, LINE_ENDING_PROBE)

	for (let index = 0; index < end; index++) {
		const code = text.charCodeAt(index)

		if (code === 13) {
			if (text.charCodeAt(index + 1) === 10) {
				crlf++
				index++
			} else {
				cr++
			}
		} else if (code === 10) {
			lf++
		}
	}

	if (crlf > lf && crlf >= cr) {
		return "crlf"
	}

	return cr > lf && cr > crlf ? "cr" : "lf"
}

export function lineBreak(ending: LineEnding): string {
	return ending === "crlf" ? "\r\n" : ending === "cr" ? "\r" : "\n"
}

export interface DecodeSubtitleOptions {
	// Language of the track (sidecar name token), picks the legacy codepage fallback.
	languageHint?: string | null
	// Manual picker choice (a label from `SUBTITLE_ENCODINGS`); skips detection.
	encoding?: string | null
}

// decodeTextBytes within the subtitle cap. null when the bytes exceed 8 MiB.
export function decodeSubtitleBytes(bytes: Uint8Array, options: DecodeSubtitleOptions = {}): DecodedText | null {
	if (bytes.length > MAX_SUBTITLE_CHARS) {
		return null
	}

	return decodeTextBytes(bytes, options)
}
